// Antigravity Image: pictures from the person's own Antigravity CLI (`agy`), powered by Nano Banana on the Google
// account they already signed into. One short-lived `agy -p` run per picture in an empty temp folder, with only
// copies of the supplied reference images staged inside it and without skipping tool permissions, then cleaned up.
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { type AgentInstall, couldNotRun, findProgram, homeDir, isFound } from "../chat/driver.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { envValue, execProgram, killProcessTree, type Message, readRecords, spawnProgram } from "../core/process.ts";
import { isInsidePath } from "../core/relative.ts";
import { pictureType, type PictureType } from "../image/picture.ts";
import { projectRoot } from "../project/module.ts";
import { MAX_PICTURE_BYTES, readReferencePictures, saveGeneratedPicture } from "./codex-image.ts";

const TIMEOUT_MS = 5 * 60_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const MAX_BRAIN_DEPTH = 4;
const MAX_BRAIN_FILES = 200;
const PICTURE_EXT = /\.(?:png|jpe?g|webp)$/i;
const CONVERSATION_ID = /^[A-Za-z0-9_-]+$/;
const AUTH_ERROR = /\b(?:unauthenticated|not logged in|not signed in|sign in|login required|auth(?:entication)? (?:failed|required))\b/i;
const NO_PICTURE = "Antigravity made no picture. Make sure you are signed in (`agy acp --login`) and have quota available.";
/** Aspect ratios Nano Banana handles natively via `image-generator`. */
const RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"] as const;

export const ANTIGRAVITY_INSTALL: AgentInstall = {
  command: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  url: "https://antigravity.google/docs/cli/install",
  signIn: "agy acp --login",
};

export interface AntigravityImageOptions {
  /** The program and its first arguments; `agy` found as the chat plugin finds it by default. */
  command?: string[];
  /** Override for Antigravity's brain directory (`~/.gemini/antigravity-cli/brain` by default; used in tests). */
  brainDir?: string;
}

/** Where Antigravity CLI is: `OMG_ANTIGRAVITY`, PATH, or common user binary locations (`~/.local/bin`). */
export function antigravityPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return findProgram("agy", envValue(env, "OMG_ANTIGRAVITY", platform), [], env, platform);
}

/** True when there is an Antigravity CLI to run. */
export const antigravityFound = (options: AntigravityImageOptions = {}) => Boolean(options.command) || isFound(antigravityPath());

function brainRoot(options: AntigravityImageOptions): string {
  return options.brainDir ?? path.join(homeDir(), ".gemini", "antigravity-cli", "brain");
}

function buildPrompt(prompt: string, aspectRatio: string | undefined, stagedImages: string[]): string {
  // Keep argv single-line so Windows cmd.exe wrappers (.cmd shims) never reject line breaks.
  const clean = prompt.replace(/[\r\n]+/g, " ").trim();
  const rules = [
    "Generate exactly one image using your built-in image-generator subagent (Nano Banana).",
    ...(aspectRatio ? [`Aspect ratio: ${aspectRatio}.`] : []),
    ...(stagedImages.length ? [`Reference images (in order): ${stagedImages.join(", ")}.`] : []),
    "Do not run shell commands, edit files, use external tools, or ask questions.",
    "Reply only with the saved image file path returned by image-generator, or report the failure.",
    `Prompt: ${clean}`,
  ];
  return rules.join(" ");
}

/** Copies verified project reference pictures into the isolated run folder so `agy` never reads the project tree. */
async function stageReferences(files: string[] | undefined, cwd: string, root: string, folder: string): Promise<string[]> {
  const refs = await readReferencePictures(files, cwd, root);
  return Promise.all(
    refs.map(async ({ bytes, type }, index) => {
      const target = path.join(folder, `ref-${index + 1}.${type}`);
      await writeFile(target, bytes);
      return target;
    }),
  );
}

/** Reads one generated picture strictly from this conversation's brain folder, never an arbitrary path. */
async function readGeneratedPicture(root: string, conversationId: string | undefined, response: string): Promise<{ bytes: Buffer; type: PictureType }> {
  if (!conversationId || !CONVERSATION_ID.test(conversationId)) throw new EngineError("failed", NO_PICTURE);
  const folder = await realpath(path.join(root, conversationId)).catch(() => undefined);
  if (!folder) throw new EngineError("failed", NO_PICTURE);

  const tryFile = async (candidate: string): Promise<{ bytes: Buffer; type: PictureType } | undefined> => {
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || !isInsidePath(folder, resolved)) return undefined;
    const info = await stat(resolved).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    if (info.size > MAX_PICTURE_BYTES) throw new EngineError("failed", "Antigravity's picture is too large");
    const bytes = await readFile(resolved).catch(() => undefined);
    if (!bytes || bytes.length > MAX_PICTURE_BYTES) return undefined;
    const type = pictureType(bytes);
    return type ? { bytes, type } : undefined;
  };

  // Prefer an image path named in the final reply (preserving paths with spaces on their own line as well as inline tokens).
  const mentioned: string[] = [];
  for (const line of response.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*]\s+/, "").replace(/^["'`(<]+|["'`>),.;:!?]+$/g, "").trim();
    if (PICTURE_EXT.test(trimmed)) mentioned.push(trimmed);
  }
  for (const raw of response.match(/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp)/gi) ?? []) {
    mentioned.push(raw.replace(/[.,;:!?]+$/, ""));
  }
  for (const cleaned of new Set(mentioned)) {
    const found = await tryFile(path.isAbsolute(cleaned) ? cleaned : path.join(folder, cleaned));
    if (found) return found;
  }

  // Fall back to non-hidden pictures saved inside this conversation's brain folder (including subdirectories, bounded).
  const files: { path: string; name: string; mtimeMs: number }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_BRAIN_DEPTH || files.length >= MAX_BRAIN_FILES) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= MAX_BRAIN_FILES) break;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && PICTURE_EXT.test(entry.name)) {
        const info = await stat(full).catch(() => undefined);
        if (info?.isFile()) files.push({ path: full, name: entry.name, mtimeMs: info.mtimeMs });
      }
    }
  };
  await walk(folder, 0);
  files.sort((a, b) => Number(response.includes(b.name)) - Number(response.includes(a.name)) || b.mtimeMs - a.mtimeMs);
  for (const candidate of files) {
    const found = await tryFile(candidate.path);
    if (found) return found;
  }
  throw new EngineError("failed", NO_PICTURE);
}

/** Runs one isolated `agy -p` call and reads the picture saved for that conversation. */
async function generate(
  command: string[],
  options: AntigravityImageOptions,
  prompt: string,
  aspectRatio: string | undefined,
  images: string[] | undefined,
  cwd: string,
  root: string,
  signal: AbortSignal,
  progress?: (message: string) => void,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "omg-antigravity-image-")));
  let conversationId: string | undefined;
  const [program, ...first] = command;
  try {
    const staged = await stageReferences(images, cwd, root, folder);
    const fullPrompt = buildPrompt(prompt, aspectRatio, staged);
    const args = [...first, "-p", fullPrompt, "--effort", "low", "--output-format", "stream-json", "--sandbox", "--disable-slash-commands", "--print-timeout", `${Math.round(TIMEOUT_MS / 1000)}s`];
    const abort = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
    if (abort.aborted) throw signal.aborted ? new EngineError("cancelled", "Cancelled") : new EngineError("failed", "Antigravity took more than 5 minutes");

    progress?.("Antigravity is preparing");
    const child = spawnProgram(program!, args, { cwd: folder, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stderr = "";
    let result: Message | undefined;
    let settled = false;
    let exited = false;

    const ran = await new Promise<{ code: number | null }>((resolve, reject) => {
      const fail = (cause: EngineError) => {
        if (settled) return;
        settled = true;
        abort.removeEventListener("abort", onAbort);
        reject(cause);
      };
      const onAbort = () => fail(signal.aborted ? new EngineError("cancelled", "Cancelled") : new EngineError("failed", "Antigravity took more than 5 minutes"));
      const remember = (id: unknown) => {
        if (typeof id === "string" && id) conversationId = id;
      };
      abort.addEventListener("abort", onAbort, { once: true });
      child.once("error", (cause) => {
        exited = true;
        fail(new EngineError("failed", couldNotRun("Antigravity CLI", program ?? "agy", cause, ANTIGRAVITY_INSTALL, "OMG_ANTIGRAVITY")));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      readRecords(child.stdout!, (record) => {
        remember(record.conversation_id);
        if (record.event === "step_update") {
          const step = record.step_update as Message | undefined;
          remember(step?.conversation_id);
          if (step?.step_type === "subagent") progress?.("Antigravity is drawing");
        }
        if (record.event === "result" && record.result && typeof record.result === "object") {
          result = record.result as Message;
          remember(result.conversation_id);
        }
      });
      child.once("close", (code) => {
        exited = true;
        if (settled) return;
        settled = true;
        abort.removeEventListener("abort", onAbort);
        resolve({ code });
      });
    }).catch(async (cause) => {
      if (!exited) await killProcessTree(child, { graceMs: 1_500 });
      throw cause;
    });

    const status = typeof result?.status === "string" ? result.status : undefined;
    const errorText = [typeof result?.error === "string" ? result.error : "", stderr.trim()].find(Boolean) ?? "";
    if ((status && status !== "SUCCESS") || (ran.code !== 0 && !status)) {
      if (AUTH_ERROR.test(errorText)) {
        throw new EngineError("auth_required", "Antigravity CLI isn't signed in. Sign in with `agy acp --login` and try again.", { next: ANTIGRAVITY_INSTALL.signIn });
      }
      throw new EngineError("failed", errorText || (status ? `Antigravity couldn't make the picture (${status}).` : "Antigravity stopped before finishing."));
    }
    const response = typeof result?.response === "string" ? result.response : "";
    return await readGeneratedPicture(brainRoot(options), conversationId, response);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 });
    if (conversationId && CONVERSATION_ID.test(conversationId)) {
      const clean = execProgram(program!, [...first, "conversations", "clean", "--yes", conversationId], { cwd: os.tmpdir(), timeout: CLEANUP_TIMEOUT_MS }).catch(() => {});
      if (!signal.aborted) await clean;
    }
  }
}

export function antigravityImageEntry(options: AntigravityImageOptions = {}): Entry {
  return defineEntry({
    name: "antigravity_image",
    command: ["antigravity", "image"],
    summary: "Make a picture with your Antigravity CLI (Nano Banana), on the Google account you already signed into",
    description:
      "Runs Antigravity CLI's built-in Nano Banana image generator in an isolated temp folder without access to project files except copies of --images references. No cost beyond your Antigravity sign-in's quota. Saves under .ohmygame/media/antigravity/.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: Type.Union([Type.Literal("antigravity-image", { title: "Antigravity Image" })], { default: "antigravity-image", description: "Antigravity CLI's built-in Nano Banana image model" }),
      aspectRatio: Type.Optional(Type.Union(RATIOS.map((ratio) => Type.Literal(ratio)), { description: "Width to height, drawn natively by Nano Banana" })),
      images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8, description: "Reference pictures in the project" })),
    }),
    async cost() {
      return { model: "Antigravity Image", free: true };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const { bytes, type } = await generate(
        options.command ?? [antigravityPath()],
        options,
        input.prompt,
        input.aspectRatio,
        input.images,
        cwd,
        root,
        context.signal,
        context.progress,
      );
      const file = await saveGeneratedPicture(root, "antigravity", "antigravity", bytes, type);
      return { text: "Drew it with Antigravity Image:", data: {}, files: [file] };
    },
  });
}
