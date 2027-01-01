// OhMyGame media catalog entries (`ohmygame-media` group):
// - `ohmygame_image`: relay image generation & editing respecting per-model aspect ratios, resolutions, and reference limits
// - `ohmygame_video`: extensible relay video generation
// - `ohmygame_audio`: extensible relay audio generation
// - `ohmygame_3d`: Cloud free daily 3D jobs (`/api/v1/cloud/jobs`) with receipt persistence
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RelayModel } from "@omg/protocol";
import { Type } from "typebox";
import type { CloudClient } from "../../account/cloud-client.ts";
import type { AccountState } from "../../account/state.ts";
import { defineEntry, type Entry } from "../../core/entry.ts";
import { classifyDownloadError, type DownloadErrorOptions, EngineError } from "../../core/errors.ts";
import { isTimeoutError, netFetch, readErrorJson, readResponseBytes } from "../../core/network.ts";
import { buildRelayErrorMeta, extractRelayErrorFields, recentRelayErrors, relayError } from "../../gateway/errors.ts";
import { pictureType } from "../../image/picture.ts";
import { projectRoot } from "../../project/module.ts";
import {
  entitled3DModels,
  entitledAudioModels,
  entitledImageModels,
  entitledVideoModels,
} from "../../relay-catalog/project.ts";
import { MAX_PICTURE_BYTES, readReferencePictures, saveGeneratedPicture } from "../codex-image.ts";
import { deleteReceipt, findReceipt, saveReceipt } from "./receipts.ts";

export const OHMYGAME_MEDIA_GROUP = "ohmygame-media";

const DEFAULT_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "16:9": "1536x864",
  "9:16": "864x1536",
  "4:3": "1152x896",
  "3:4": "896x1152",
};

const IMAGE_TIMEOUT_MS = 5 * 60_000;
const VIDEO_POLL_MS = 2_000;
const VIDEO_TIMEOUT_MS = 10 * 60_000;
const AUDIO_TIMEOUT_MS = 3 * 60_000;
const CLOUD_3D_POLL_MS = 2_000;
const CLOUD_3D_TIMEOUT_MS = 10 * 60_000;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_MEDIA_BYTES = 256 * 1024 * 1024;
const RESUME_JOB_HINT = "Run the same request again to resume the existing job.";

export interface RelayInvoker {
  relay(rest: string, init?: RequestInit, signal?: AbortSignal, beforeSend?: () => void): Promise<Response>;
  accountUrl(): string;
}

interface BuildOhMyGameMediaOptions {
  home: string;
  gateway: RelayInvoker;
  cloud: CloudClient;
  accountState?: AccountState;
  models: readonly RelayModel[];
  findModel?: (id: string) => RelayModel | undefined;
}

function assertLiveRoutable(model: string, findModel: (id: string) => RelayModel | undefined): void {
  const spec = findModel(model);
  if (spec && !spec.routable) {
    throw new EngineError("unavailable", `${model} is temporarily unavailable upstream. Your subscription is active; try again or switch models.`, {
      reason: "model_temporarily_unavailable",
      retryable: true,
    });
  }
}

/** Why polling stopped: the person cancelled, or we stopped waiting (the job goes on; the same request picks it up again). */
function stopped(signal: AbortSignal): EngineError {
  return isTimeoutError(signal.reason)
    ? new EngineError("unavailable", "OhMyGame is still working on it. Run the same request again to pick it up.", { retryable: true })
    : new EngineError("cancelled", "Cancelled.");
}

async function waitAbortablePoll(delayMs: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(stopped(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

async function saveGeneratedMediaFile(root: string, kind: "video" | "audio" | "3d", ext: string, bytes: Buffer): Promise<string> {
  const folder = path.join(root, ".ohmygame", "media", "ohmygame");
  await mkdir(folder, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const name = `${kind}-${day}-${randomBytes(5).toString("hex")}.${ext}`;
  const file = path.join(folder, name);
  await writeFile(file, bytes);
  return file;
}

async function readMediaBytes(
  response: Response,
  maxBytes: number,
  label: string,
  options: Omit<DownloadErrorOptions, "target" | "tooLargeMessage">,
): Promise<Buffer> {
  const capLabel = label ? `${label[0]!.toUpperCase()}${label.slice(1)}` : label;
  try {
    const raw = await readResponseBytes(response, maxBytes, capLabel);
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } catch (cause) {
    throw classifyDownloadError(cause, { target: label, ...options });
  }
}

async function downloadMediaUrl(
  url: string,
  maxBytes: number,
  label: string,
  callerSignal: AbortSignal | undefined,
  resumeHint?: string,
): Promise<{ bytes: Buffer; response: Response }> {
  const timeoutSignal = AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS);
  const effective = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await netFetch(url, { signal: effective, redirect: "follow" });
  } catch (cause) {
    throw classifyDownloadError(cause, { target: label, callerSignal, timeoutSignal, resumeHint });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new EngineError("failed", `Couldn't download ${label} (${response.status}).`, {
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  const bytes = await readMediaBytes(response, maxBytes, label, { callerSignal, timeoutSignal, resumeHint });
  return { bytes, response };
}

async function pictureFrom(answer: { data?: { b64_json?: unknown; url?: unknown }[] }, callerSignal: AbortSignal): Promise<Buffer> {
  const first = answer.data?.[0];
  if (typeof first?.b64_json === "string" && first.b64_json) {
    if (first.b64_json.length > Math.ceil(MAX_PICTURE_BYTES / 3) * 4) {
      throw new EngineError("failed", "The picture OhMyGame's relay sent is too large.");
    }
    return Buffer.from(first.b64_json, "base64");
  }
  if (typeof first?.url === "string" && (first.url.startsWith("https://") || first.url.startsWith("http://127.0.0.1") || first.url.startsWith("http://localhost"))) {
    return (await downloadMediaUrl(first.url, MAX_PICTURE_BYTES, "the picture", callerSignal)).bytes;
  }
  throw new EngineError("failed", "OhMyGame's relay answered without a picture.");
}

function attachRelayFailure(
  home: string,
  accountState: AccountState | undefined,
  model: string,
  response: Response,
  answer: unknown,
  accountUrl: string,
): never {
  const retryHeader = response.headers.get("retry-after");
  const error = relayError(response.status, answer, accountUrl, retryHeader, response.headers);
  const fields = extractRelayErrorFields(answer, response.headers);
  const code = error.reason ?? fields.code;
  const meta = buildRelayErrorMeta(code, retryHeader, accountState);
  recentRelayErrors(home).record({
    status: response.status,
    code,
    model,
    requestId: fields.requestId,
    message: error.message,
    ...(meta ? { meta } : {}),
  });
  error.provider = {
    model,
    httpStatus: response.status,
    code: identifier(fields.code),
    type: identifier(fields.type),
    requestId: identifier(fields.requestId),
  };
  throw error;
}

// The same conditions validate paid calls and project each model's settings for Canvas and agents.
// A false property schema forbids that input independently of every other unsupported option.
function modelRule(id: string, properties: Record<string, unknown>, required?: string[]) {
  return {
    if: { properties: { model: { const: id } } },
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema conditional
    then: { properties, ...(required ? { required } : {}) },
  };
}

function choices(values?: (string | number)[]) {
  return values?.length ? { enum: values } : false;
}

function visualOptions(models: readonly RelayModel[], media: "image" | "video") {
  const limits = models.map(({ id, capabilities, modalities }) => ({
    id,
    ratios: capabilities.aspect_ratios ?? [],
    resolutions: capabilities.resolutions ?? [],
    durations: media === "video" ? (capabilities.durations ?? []) : [],
    refs: capabilities.max_reference_images ?? (modalities.input.includes("image") ? (media === "image" ? 8 : 4) : 0),
  }));
  const ratios = [...new Set(limits.flatMap((limit) => limit.ratios))];
  const resolutions = [...new Set(limits.flatMap((limit) => limit.resolutions))];
  const durations = [...new Set(limits.flatMap((limit) => limit.durations))].sort((a, b) => a - b);
  const maxItems = Math.max(...limits.map((limit) => limit.refs));
  return {
    properties: {
      ...(ratios.length ? { aspectRatio: Type.Optional(Type.String({ enum: ratios, description: "Width to height" })) } : {}),
      ...(resolutions.length ? { resolution: Type.Optional(Type.String({ enum: resolutions, description: "Output resolution" })) } : {}),
      ...(durations.length ? { seconds: Type.Optional(Type.Number({ enum: durations })) } : {}),
      ...(maxItems ? {
        images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems, description: "Reference pictures in the project" })),
      } : {}),
    },
    allOf: limits.map((limit) => modelRule(limit.id, {
      aspectRatio: choices(limit.ratios),
      resolution: choices(limit.resolutions),
      seconds: choices(limit.durations),
      images: limit.refs ? { maxItems: limit.refs } : false,
    })),
  };
}

function imageEntry(
  home: string,
  accountState: AccountState | undefined,
  gateway: RelayInvoker,
  models: readonly RelayModel[],
  findModel: (id: string) => RelayModel | undefined,
): Entry {
  const byId = new Map(models.map((model) => [model.id, model]));
  const options = visualOptions(models, "image");
  return defineEntry({
    name: "ohmygame_image",
    command: ["ohmygame", "image"],
    summary: "Make a picture with OhMyGame's models, included in your OhMyGame subscription",
    description:
      "Draws with an image model OhMyGame's relay has for your subscription. Reference pictures (--images) go to its edits API. Saves the picture in the project's .ohmygame/media/ohmygame/.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: Type.Union(
        models.map((model) => Type.Literal(model.id, { title: model.name || model.id })),
        { default: models[0]!.id, description: "The relay's image model" },
      ),
      ...options.properties,
    }, { additionalProperties: false, allOf: options.allOf }),
    async cost(input) {
      const modelId = input.model ?? models[0]!.id;
      const spec = findModel(modelId) ?? byId.get(modelId);
      return { model: modelId, free: spec?.billing_type === "free_daily_credits" };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = input.model ?? models[0]!.id;
      assertLiveRoutable(model, findModel);
      const given = await readReferencePictures(input.images as string[] | undefined, cwd, root);
      const ratio = input.aspectRatio as string | undefined;
      const size = ratio ? (DEFAULT_SIZES[ratio] ?? ratio) : undefined;
      const resolution = input.resolution;
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]);
      context.progress(`${model} is drawing`);
      let response: Response;
      if (given.length) {
        const form = new FormData();
        form.set("model", model);
        form.set("prompt", input.prompt);
        if (size) form.set("size", size);
        if (resolution) form.set("quality", resolution);
        for (const picture of given) {
          form.append(
            "image[]",
            new Blob([picture.bytes], { type: picture.type === "jpg" ? "image/jpeg" : `image/${picture.type}` }),
            path.basename(picture.file),
          );
        }
        response = await gateway.relay("/images/edits", { method: "POST", body: form }, signal);
      } else {
        response = await gateway.relay(
          "/images/generations",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              prompt: input.prompt,
              n: 1,
              ...(size ? { size } : {}),
              ...(resolution ? { resolution } : {}),
            }),
          },
          signal,
        );
      }
      const answer = (await response.json().catch(() => undefined)) as { data?: { b64_json?: unknown; url?: unknown }[]; error?: unknown } | undefined;
      if (!response.ok) attachRelayFailure(home, accountState, model, response, answer, gateway.accountUrl());
      const bytes = await pictureFrom(answer ?? {}, context.signal);
      const type = pictureType(bytes);
      if (!type) throw new EngineError("failed", "OhMyGame's relay sent something that isn't a PNG, JPEG or WebP picture.");
      const file = await saveGeneratedPicture(root, "ohmygame", "image", bytes, type);
      return { text: `Drew it with ${model}, on your OhMyGame subscription:`, data: { model }, files: [file] };
    },
  });
}

// Catalog refreshes can replace an entry while its original POST is still running.
const submittingVideos = new Set<string>();

function unknownVideoSubmission(id: string) {
  return new EngineError("unavailable", "Relay may already have accepted this video. Check your account usage and confirm the job was not accepted before submitting again.", {
    reason: "submission_unknown",
    retryable: false,
    next: `Only after confirmation, repeat the same omg gen video request with --options '{"replaceSubmission":"${id}"}'`,
  });
}

function videoEntry(
  home: string,
  accountState: AccountState | undefined,
  gateway: RelayInvoker,
  cloud: CloudClient,
  models: readonly RelayModel[],
  findModel: (id: string) => RelayModel | undefined,
): Entry {
  const byId = new Map(models.map((model) => [model.id, model]));
  const options = visualOptions(models, "video");
  return defineEntry({
    name: "ohmygame_video",
    command: ["ohmygame", "video"],
    summary: "Make a video with OhMyGame's models, included in your OhMyGame subscription",
    description: "Generates a video clip via OhMyGame's model relay (`/v1/videos`) and saves it in .ohmygame/media/ohmygame/.",
    risk: "paid",
    scope: "project",
    provides: "video",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What happens in the video" }),
      model: Type.Union(
        models.map((model) => Type.Literal(model.id, { title: model.name || model.id })),
        { default: models[0]!.id, description: "The relay's video model" },
      ),
      ...options.properties,
      replaceSubmission: Type.Optional(Type.String({
        minLength: 1,
        description: "Replace this unconfirmed submission only after verifying that Relay did not accept it. A new request may incur a charge.",
      })),
    }, { additionalProperties: false, allOf: options.allOf }),
    async cost(input) {
      const modelId = input.model ?? models[0]!.id;
      const spec = findModel(modelId) ?? byId.get(modelId);
      return { model: modelId, free: spec?.billing_type === "free_daily_credits" };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = input.model ?? models[0]!.id;
      assertLiveRoutable(model, findModel);
      const given = await readReferencePictures(input.images as string[] | undefined, cwd, root);
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)]);

      const scopeCloud = cloud.cloudUrl() ?? "";
      const scopeUser = cloud.userId() ?? "";
      const receiptKey = createHash("sha256")
        .update(
          JSON.stringify({
            cloud: scopeCloud,
            user: scopeUser,
            root,
            model,
            prompt: input.prompt,
            aspectRatio: input.aspectRatio ?? null,
            resolution: input.resolution ?? null,
            seconds: input.seconds ?? null,
            images: given.map((p) => createHash("sha256").update(p.bytes).digest("hex")),
          }),
        )
        .digest("hex");

      interface VideoResponseBody {
        id?: string;
        task_id?: string;
        status?: string;
        url?: string;
        video_url?: string;
        poll_after_ms?: number;
        pollAfterMs?: number;
        data?: { url?: string; b64_json?: string; task_id?: string }[] | { task_id?: string; url?: string };
        error?: { message?: string; code?: string } | string;
        message?: string;
      }

      const downloadDirect = async (urlStr: string, resumeHint?: string): Promise<{ bytes: Buffer; ext: string }> => {
        const { bytes, response } = await downloadMediaUrl(
          urlStr,
          MAX_MEDIA_BYTES,
          "the video",
          context.signal,
          resumeHint,
        );
        const ct = response.headers.get("content-type") ?? "";
        return { bytes, ext: ct.includes("webm") ? "webm" : "mp4" };
      };

      const receipt = findReceipt(home, receiptKey);
      const pending = receipt?.submissionId;
      const key = path.join(home, receiptKey);
      if (submittingVideos.has(key)) {
        throw new EngineError("unavailable", "This video is already being submitted.", { reason: "submission_in_progress", retryable: false });
      }
      if (input.replaceSubmission !== undefined && input.replaceSubmission !== pending) {
        throw new EngineError("invalid_input", "That unconfirmed submission does not match this video request.");
      }
      if (pending && !input.replaceSubmission) throw unknownVideoSubmission(pending);
      let remoteJobId = receipt?.remoteJobId;
      let submissionId: string | undefined;
      let immediateDownloadUrl: string | undefined;
      let directBytes: Buffer | undefined;
      let directExt = "mp4";

      if (!remoteJobId) {
        context.progress(`Submitting ${model} video job`);
        let request: RequestInit;
        if (given.length) {
          const form = new FormData();
          form.set("model", model);
          form.set("prompt", input.prompt);
          if (input.aspectRatio) form.set("aspect_ratio", input.aspectRatio);
          if (input.resolution) form.set("resolution", input.resolution);
          if (input.seconds !== undefined) form.set("seconds", String(input.seconds));
          for (const picture of given) {
            form.append(
              "input_reference",
              new Blob([picture.bytes], { type: picture.type === "jpg" ? "image/jpeg" : `image/${picture.type}` }),
              path.basename(picture.file),
            );
          }
          request = { method: "POST", body: form };
        } else {
          request = {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              prompt: input.prompt,
              ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
              ...(input.resolution ? { resolution: input.resolution } : {}),
              ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
            }),
          };
        }

        submittingVideos.add(key);
        try {
          // Relay has no video idempotency contract. Record intent after the
          // credential lookup and before the first byte can leave the engine.
          const response = await gateway.relay("/videos", request, signal, () => {
            const id = randomUUID();
            saveReceipt(home, { key: receiptKey, kind: "video", submissionId: id, model, createdAt: Date.now() });
            submissionId = id;
          });
          const answer = (await response.json().catch(() => undefined)) as VideoResponseBody | undefined;
          if (!response.ok) {
            if ([400, 401, 402, 403, 404, 413, 415, 422, 429].includes(response.status)) {
              deleteReceipt(home, receiptKey, submissionId!);
              submissionId = undefined;
            }
            attachRelayFailure(home, accountState, model, response, answer, gateway.accountUrl());
          }
          const listData = Array.isArray(answer?.data) ? answer.data[0] : undefined;
          const objData = answer?.data && !Array.isArray(answer.data) ? answer.data : undefined;
          const b64 = listData?.b64_json;
          const immediateUrl = listData?.url ?? objData?.url ?? answer?.video_url ?? answer?.url;
          const status = typeof answer?.status === "string" ? answer.status.toLowerCase() : "";
          const taskId = answer?.id ?? answer?.task_id ?? objData?.task_id ?? listData?.task_id;
          if (typeof taskId === "string" && taskId.trim()) {
            remoteJobId = taskId.trim();
            saveReceipt(home, { key: receiptKey, kind: "video", remoteJobId, model, createdAt: Date.now() });
            submissionId = undefined;
          }
          if (typeof b64 === "string" && b64) {
            directBytes = Buffer.from(b64, "base64");
          } else if (
            typeof immediateUrl === "string" &&
            (immediateUrl.startsWith("https://") || immediateUrl.startsWith("http://127.0.0.1") || immediateUrl.startsWith("http://localhost")) &&
            (!status || status === "completed" || status === "succeeded")
          ) {
            immediateDownloadUrl = immediateUrl;
          } else if (!remoteJobId) {
            throw new EngineError("failed", "OhMyGame's relay answered without a video or task ID.");
          }
        } catch (cause) {
          if (!submissionId) throw cause;
          const error = unknownVideoSubmission(submissionId);
          if (cause instanceof EngineError) error.provider = cause.provider;
          throw error;
        } finally {
          submittingVideos.delete(key);
        }
        if (immediateDownloadUrl) {
          context.progress(`Downloading ${model} video`);
          const downloaded = await downloadDirect(immediateDownloadUrl, remoteJobId ? RESUME_JOB_HINT : undefined);
          directBytes = downloaded.bytes;
          directExt = downloaded.ext;
        }
      } else {
        context.progress(`Resuming ${model} video job ${remoteJobId}`);
      }

      if (!directBytes && remoteJobId) {
        let downloadUrl: string | undefined;
        for (;;) {
          if (signal.aborted) throw stopped(signal);
          const pollRes = await gateway.relay(`/videos/${encodeURIComponent(remoteJobId)}`, { method: "GET" }, signal);
          const pollBody = (await pollRes.json().catch(() => undefined)) as VideoResponseBody | undefined;
          if (!pollRes.ok) attachRelayFailure(home, accountState, model, pollRes, pollBody, gateway.accountUrl());
          const status = (pollBody?.status ?? "").toLowerCase();
          if (status === "completed" || status === "succeeded") {
            const listData = Array.isArray(pollBody?.data) ? pollBody.data[0] : undefined;
            const objData = pollBody?.data && !Array.isArray(pollBody.data) ? pollBody.data : undefined;
            downloadUrl = listData?.url ?? objData?.url ?? pollBody?.video_url ?? pollBody?.url;
            break;
          }
          if (status === "failed" || status === "error" || status === "canceled" || status === "cancelled") {
            deleteReceipt(home, receiptKey, remoteJobId);
            const errMsg =
              (typeof pollBody?.error === "object" && pollBody.error?.message) ||
              (typeof pollBody?.error === "string" ? pollBody.error : undefined) ||
              pollBody?.message ||
              `Video generation ${status}.`;
            throw new EngineError("failed", errMsg, { retryable: false });
          }
          const rawPollMs = pollBody?.pollAfterMs ?? pollBody?.poll_after_ms;
          const delayMs =
            typeof rawPollMs === "number" && Number.isFinite(rawPollMs)
              ? Math.min(Math.max(rawPollMs, 50), 30_000)
              : VIDEO_POLL_MS;
          context.progress(`${model} is generating video (${status || "in_progress"})`);
          await waitAbortablePoll(delayMs, signal);
        }

        context.progress(`Downloading ${model} video`);
        if (
          typeof downloadUrl === "string" &&
          (downloadUrl.startsWith("https://") || downloadUrl.startsWith("http://127.0.0.1") || downloadUrl.startsWith("http://localhost"))
        ) {
          const downloaded = await downloadDirect(downloadUrl, RESUME_JOB_HINT);
          directBytes = downloaded.bytes;
          directExt = downloaded.ext;
        } else {
          const downloadTimeout = AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS);
          const downloadSignal = AbortSignal.any([context.signal, downloadTimeout]);
          const assertSession = cloud.pinSession();
          let contentRes: Response;
          try {
            contentRes = await gateway.relay(`/videos/${encodeURIComponent(remoteJobId)}/content`, { method: "GET" }, downloadSignal);
            if (!contentRes.ok) {
              const errBody = await readErrorJson(contentRes, downloadSignal);
              assertSession();
              attachRelayFailure(home, accountState, model, contentRes, errBody, gateway.accountUrl());
            }
          } catch (cause) {
            throw classifyDownloadError(cause, {
              target: "the video",
              callerSignal: context.signal,
              timeoutSignal: downloadTimeout,
              resumeHint: RESUME_JOB_HINT,
            });
          }
          directBytes = await readMediaBytes(contentRes, MAX_MEDIA_BYTES, "the video", {
            callerSignal: context.signal,
            timeoutSignal: downloadTimeout,
            resumeHint: RESUME_JOB_HINT,
          });
          assertSession();
          const ct = contentRes.headers.get("content-type") ?? "";
          directExt = ct.includes("webm") ? "webm" : "mp4";
        }
      }

      if (!directBytes?.length) {
        const suffix = remoteJobId ? ` ${RESUME_JOB_HINT}` : "";
        throw new EngineError("unavailable", `OhMyGame's relay sent an empty video.${suffix}`, { retryable: true });
      }
      const file = await saveGeneratedMediaFile(root, "video", directExt, directBytes);
      deleteReceipt(home, receiptKey, (remoteJobId ?? submissionId)!);
      return {
        text: `Generated video with ${model}, on your OhMyGame subscription:`,
        data: { model, ...(remoteJobId ? { jobId: remoteJobId } : {}) },
        files: [file],
      };
    },
  });
}

function audioFormat(bytes: Buffer, contentType: string | null): string | undefined {
  const mime = contentType?.split(";")[0]?.trim().toLowerCase();
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") {
    if (bytes.length > 44 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE"
      && bytes.readUInt32LE(4) + 8 === bytes.length) return "wav";
  } else if (mime === "audio/mpeg" || mime === "audio/mp3") {
    if (bytes.length > 10 && (bytes.toString("latin1", 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1]! & 0xe6) === 0xe2))) return "mp3";
  } else if (mime === "audio/ogg" && bytes.length > 27 && bytes.toString("latin1", 0, 4) === "OggS" && bytes[4] === 0 && bytes[26]! > 0) {
    return "ogg";
  }
  return undefined;
}

function audioEntry(
  home: string,
  accountState: AccountState | undefined,
  gateway: RelayInvoker,
  cloud: CloudClient,
  models: readonly RelayModel[],
  findModel: (id: string) => RelayModel | undefined,
): Entry {
  const byId = new Map(models.map((model) => [model.id, model]));
  const formats = [...new Set(models.flatMap((model) => model.capabilities.formats ?? []))];
  const voices = [...new Set(models.flatMap((model) => model.capabilities.voices ?? []))];
  return defineEntry({
    name: "ohmygame_audio",
    command: ["ohmygame", "audio"],
    summary: "Make audio or speech with OhMyGame's models, included in your OhMyGame subscription",
    description: "Generates audio via OhMyGame's model relay and saves it in .ohmygame/media/ohmygame/.",
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to speak or generate" }),
      model: Type.Union(
        models.map((model) => Type.Literal(model.id, { title: model.name || model.id })),
        { default: models[0]!.id, description: "The relay's audio model" },
      ),
      ...(formats.length ? { format: Type.Optional(Type.String({ enum: formats, description: "Audio format" })) } : {}),
      ...(voices.length ? { voice: Type.Optional(Type.String({ enum: voices, description: "Voice preset" })) } : {}),
    }, {
      additionalProperties: false,
      allOf: models.map(({ id, capabilities }) => modelRule(id, {
        format: capabilities.formats?.length ? { enum: capabilities.formats, default: capabilities.formats[0] } : false,
        voice: choices(capabilities.voices),
      }, capabilities.voice_required ? ["voice"] : undefined)),
    }),
    async cost(input) {
      const modelId = input.model ?? models[0]!.id;
      const spec = findModel(modelId) ?? byId.get(modelId);
      return { model: modelId, free: spec?.billing_type === "free_daily_credits" };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = input.model ?? models[0]!.id;
      assertLiveRoutable(model, findModel);
      const format = input.format ?? byId.get(model)?.capabilities.formats?.[0];
      const audioTimeout = AbortSignal.timeout(AUDIO_TIMEOUT_MS);
      const signal = AbortSignal.any([context.signal, audioTimeout]);
      const assertSession = cloud.pinSession();
      context.progress(`${model} is generating audio`);
      const response = await gateway.relay(
        "/audio/speech",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: input.prompt, voice: input.voice, response_format: format }),
        },
        signal,
      );
      if (!response.ok) {
        let answer: unknown;
        try {
          answer = await readErrorJson(response, signal);
        } catch (cause) {
          throw classifyDownloadError(cause, {
            target: "the audio",
            callerSignal: context.signal,
            timeoutSignal: audioTimeout,
          });
        }
        assertSession();
        attachRelayFailure(home, accountState, model, response, answer, gateway.accountUrl());
      }
      const bytes = await readMediaBytes(response, MAX_MEDIA_BYTES, "the audio", {
        callerSignal: context.signal,
        timeoutSignal: audioTimeout,
      });
      assertSession();
      const ext = audioFormat(bytes, response.headers.get("content-type"));
      if (!ext || (format && format !== ext)) {
        throw new EngineError("failed", "OhMyGame's relay sent invalid audio or an unexpected audio format.");
      }
      const file = await saveGeneratedMediaFile(root, "audio", ext, bytes);
      return { text: `Generated audio with ${model}, on your OhMyGame subscription:`, data: { model }, files: [file] };
    },
  });
}

function cloud3DEntry(
  home: string,
  cloud: CloudClient,
  accountState: AccountState | undefined,
  models: readonly RelayModel[],
  findModel: (id: string) => RelayModel | undefined,
): Entry {
  const byId = new Map(models.map((model) => [model.id, model]));
  const limits = models.map(({ id, modalities, capabilities }) => ({
    id,
    text: modalities.input.includes("text"),
    maxImages: modalities.input.includes("image") ? (capabilities.max_reference_images ?? 1) : 0,
  }));
  const maxImages = Math.max(...limits.map((limit) => limit.maxImages));
  const text = limits.some((limit) => limit.text);
  const input = Type.Object({
    model: Type.Union(
      models.map((model) => Type.Literal(model.id, { title: model.name || model.id })),
      { default: models[0]!.id, description: "OhMyGame Cloud 3D model" },
    ),
    ...(text ? { prompt: Type.Optional(Type.String({ pattern: "\\S", maxLength: 2000, description: "What to model" })) } : {}),
    ...(maxImages ? {
      images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: maxImages, description: "PNG or JPEG reference pictures in the project" })),
    } : {}),
    texture: Type.Optional(Type.Boolean({ description: "Whether to generate textures" })),
    pbr: Type.Optional(Type.Boolean({ description: "Whether to generate PBR materials" })),
  }, {
    additionalProperties: false,
    allOf: limits.map((limit) => ({
      if: { properties: { model: { const: limit.id } } },
      // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema conditional
      then: {
        ...(limit.text && limit.maxImages
          ? { anyOf: [{ required: ["prompt"] }, { required: ["images"] }] }
          : { required: [limit.text ? "prompt" : "images"] }),
        properties: { images: { maxItems: limit.maxImages } },
        ...(!limit.text ? { not: { required: ["prompt"] } } : {}),
      },
    })),
  });
  return defineEntry({
    name: "ohmygame_3d",
    command: ["ohmygame", "3d"],
    summary: "Make a 3D model with OhMyGame Cloud using daily credits",
    description: "Use a prompt or PNG/JPEG reference pictures as supported by the model. Saves the mesh in .ohmygame/media/ohmygame/.",
    risk: "paid",
    scope: "project",
    provides: "3d",
    ...(text ? { positional: ["prompt"] } : {}),
    input,
    async cost(input) {
      const modelId = input.model ?? models[0]!.id;
      const spec = findModel(modelId) ?? byId.get(modelId);
      return { model: modelId, free: spec?.billing_type === "free_daily_credits" };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model: string = input.model ?? models[0]!.id;
      assertLiveRoutable(model, findModel);
      const given = await readReferencePictures(input.images as string[] | undefined, cwd, root);
      const prompt = (input.prompt as string | undefined)?.trim();
      const images: { mediaType: "image/png" | "image/jpeg"; data: string }[] = [];
      for (const picture of given) {
        if (picture.type !== "png" && picture.type !== "jpg") {
          throw new EngineError(
            "invalid_input",
            `OhMyGame Cloud 3D requires PNG or JPEG reference images (${picture.file} is ${picture.type.toUpperCase()}).`,
          );
        }
        images.push({
          mediaType: picture.type === "jpg" ? "image/jpeg" : "image/png",
          data: picture.bytes.toString("base64"),
        });
      }
      const slash = model.indexOf("/");
      if (slash <= 0 || slash === model.length - 1) throw new EngineError("invalid_input", "Expected a provider-qualified Cloud 3D model.");
      const provider = model.slice(0, slash);
      const modelId = model.slice(slash + 1);
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(CLOUD_3D_TIMEOUT_MS)]);
      const receiptKey = createHash("sha256")
        .update(
          JSON.stringify({
            cloud: cloud.cloudUrl() ?? "",
            user: cloud.userId() ?? "",
            root,
            provider,
            modelId,
            ...(prompt ? { prompt } : {}),
            // Keep Voxa3D receipt keys stable across the retirement of Rodin's polygon option.
            targetPolycount: null,
            texture: input.texture ?? null,
            pbr: input.pbr ?? null,
            images: given.map((p) => createHash("sha256").update(p.bytes).digest("hex")),
          }),
        )
        .digest("hex");

      const receipt = findReceipt(home, receiptKey);
      let remoteJobId = receipt?.remoteJobId;

      if (!remoteJobId) {
        // Kept before asking, so a retry after a lost answer finds the job it started instead of spending credits twice.
        const pending = { key: receiptKey, kind: "3d" as const, idempotencyKey: receipt?.idempotencyKey ?? `omg3d_${randomUUID()}`, model, createdAt: Date.now() };
        saveReceipt(home, pending);
        context.progress(`Submitting ${model} 3D job`);
        const created = await cloud.createCloudJob(
          {
            provider,
            modelId,
            ...(prompt ? { prompt } : {}),
            ...(images.length ? { images } : {}),
            ...(input.texture !== undefined ? { texture: input.texture } : {}),
            ...(input.pbr !== undefined ? { pbr: input.pbr } : {}),
          },
          { idempotencyKey: pending.idempotencyKey, signal },
        );
        remoteJobId = created.id;
        saveReceipt(home, { ...pending, remoteJobId });
      } else {
        context.progress(`Resuming ${model} 3D job ${remoteJobId}`);
      }
      for (;;) {
        if (signal.aborted) throw stopped(signal);
        const job = await cloud.getCloudJob(remoteJobId, signal);
        if (job.status === "succeeded") break;
        if (job.status === "failed" || job.status === "canceled" || job.status === "cancelled") {
          deleteReceipt(home, receiptKey, remoteJobId);
          throw new EngineError("failed", job.message || `3D generation ${job.status}.`, {
            retryable: false,
          });
        }
        if (job.status === "submission_unknown") {
          const detail = job.message ? ` ${job.message}` : "";
          throw new EngineError(
            "unavailable",
            `3D job ${remoteJobId} submission status is unknown.${detail} Credits remain reserved. Run the same request later to resume this job without submitting another one.`,
            { reason: "submission_unknown", retryable: false },
          );
        }
        const delayMs =
          typeof job.pollAfterMs === "number" && Number.isFinite(job.pollAfterMs)
            ? Math.min(Math.max(job.pollAfterMs, 50), 30_000)
            : CLOUD_3D_POLL_MS;
        context.progress(`${model} is generating 3D (${job.status})`);
        await waitAbortablePoll(delayMs, signal);
      }
      context.progress(`Downloading ${model} 3D model`);
      const raw = await cloud.getCloudJobResult(remoteJobId, {
        signal: context.signal,
        maxBytes: MAX_MEDIA_BYTES,
      });
      const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      const file = await saveGeneratedMediaFile(root, "3d", "glb", bytes);
      deleteReceipt(home, receiptKey, remoteJobId);
      void accountState?.getQuotas({ fresh: true }).catch(() => {});
      return { text: `Generated 3D model with ${model}:`, data: { model, jobId: remoteJobId }, files: [file] };
    },
  });
}

/** Builds all entitled OhMyGame media entries (`image`, `video`, `audio`, `3d`) from the canonical `RelayModel[]` list. */
export function buildOhMyGameMediaEntries(options: BuildOhMyGameMediaOptions): Entry[] {
  const byId = new Map(options.models.map((model) => [model.id, model]));
  const findModel = options.findModel ?? ((id: string) => byId.get(id));
  const images = entitledImageModels(options.models);
  const videos = entitledVideoModels(options.models);
  const audios = entitledAudioModels(options.models);
  const models3D = entitled3DModels(options.models);
  return [
    ...(images.length ? [imageEntry(options.home, options.accountState, options.gateway, images, findModel)] : []),
    ...(videos.length ? [videoEntry(options.home, options.accountState, options.gateway, options.cloud, videos, findModel)] : []),
    ...(audios.length ? [audioEntry(options.home, options.accountState, options.gateway, options.cloud, audios, findModel)] : []),
    ...(models3D.length ? [cloud3DEntry(options.home, options.cloud, options.accountState, models3D, findModel)] : []),
  ];
}
