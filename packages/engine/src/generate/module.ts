// `omg gen <media>` and `omg models`: one way to generate, whoever does it. A model is an entry that `provides` the
// media (a plugin's, or the engine's own), named `<plugin>/<model>`. `gen` picks the entry and does --save-as
// itself, so providers only make the file. See docs/plugins.md, Generation.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { CallResult, CanvasChangedEvent, EntryDescriptor } from "@omg/protocol";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { EntryCatalog } from "../core/catalog.ts";
import type { Config, ConfigKey } from "../core/config.ts";
import { defineEntry, type CallContext, type Cost, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { hashFile, mapConcurrent } from "../core/files.ts";
import { userPathRead } from "../core/process.ts";
import { readPicture } from "../image/picture.ts";
import type { EngineModule, ModuleContext } from "../core/module.ts";
import { antigravityFound, antigravityImageEntry, type AntigravityImageOptions } from "./antigravity-image.ts";
import { codexFound, codexImageEntry, type CodexImageOptions } from "./codex-image.ts";
import { CODEX_INSTALL } from "../chat/codex.ts";
import { changeSettings, findProject, PROJECT_FILE, projectRoot, projectSetting } from "../project/module.ts";
import { assetKind } from "../project/contents.ts";
import { assertProjectOutput, canonicalCwd, chatOwnerProjectSync } from "../project/paths.ts";
import { chooseBoard, finishRun, IO_CONCURRENCY, type JobReconcileContext, NODE_TYPE, readAssets, readBoard, readIndex, readJobs, recordNodeFailure, startRun, type Asset, type NodeRun } from "../canvas/store.ts";
import { insideProjectFile } from "../project/edit.ts";
import { sourceIds, type Board, type Json } from "../canvas/edit.ts";
import { relativePath } from "../core/relative.ts";
import { disabledProviderOwners } from "../providers/module.ts";
import { OHMYGAME_PROVIDER, readDisabledProviders, readHiddenModels } from "../providers/custom.ts";
import { isOwnModel, recentRelayErrors, relayCatalogFor } from "../gateway/module.ts";
import { GEN_MEDIA, type GenMedia, recordMediaUsage } from "./usage.ts";

export { GEN_MEDIA, type GenMedia };
/** Reserved value for `gen.<media>` (and project `gen.<media>`) that turns off default generation. */
export const MEDIA_OFF = "off";
const isMediaOff = (value: string | undefined) => value?.trim().toLowerCase() === MEDIA_OFF;
const MEDIA_TITLE: Record<GenMedia, string> = { image: "Image", video: "Video", "3d": "3D", audio: "Audio" };

export interface Model {
  /** What --model takes. */
  name: string;
  label?: string;
  /** Optional per-model secondary label from `properties.model.anyOf[].description` (for example an endpoint or variant). */
  detail?: string;
  description?: string;
  /** The entry that runs it. */
  entry: string;
  /** What can be set for it beyond the prompt and reference media (aspectRatio, seconds, its own inputs), as JSON Schema. */
  settings: Properties;
  /** Maximum reference images the model accepts (0 when it takes none; undefined when unbounded). */
  maxImages?: number;
  /** Maximum reference videos the model accepts (video models only; 0 when unsupported, undefined when unbounded). */
  maxVideos?: number;
  /** Maximum reference audio clips the model accepts (video models only; 0 when unsupported, undefined when unbounded). */
  maxAudios?: number;
  default?: boolean;
}

type Properties = Record<string, { enum?: unknown[]; const?: unknown; default?: unknown; description?: string; anyOf?: { const?: unknown; title?: string; description?: string }[]; required?: boolean }>;
type SchemaBranch = { properties?: Record<string, Properties[string] | false>; required?: string[]; not?: { required?: string[] } };
type Input = { properties?: Properties; required?: string[]; allOf?: { if?: { properties?: Record<string, { const?: unknown; enum?: unknown[] }> }; then?: SchemaBranch; else?: SchemaBranch }[] };
/**
 * An entry's inputs as model `id` takes them: its properties, with what an `allOf` part whose `if` names that model
 * adds, requires, or forbids (`{ if: { properties: { model: { const: "fast" } } }, then: { properties: { seconds: { maximum: 10 } } }, else: { not: { required: ["background"] } } }`).
 */
function inputsOf(descriptor: EntryDescriptor, id?: string): Properties {
  const input = descriptor.input as Input;
  const properties = { ...input.properties };
  const required = new Set(input.required ?? []);
  const apply = (branch: SchemaBranch | undefined) => {
    if (!branch) return;
    for (const key of branch.not?.required ?? []) {
      delete properties[key];
      required.delete(key);
    }
    for (const [key, value] of Object.entries(branch.properties ?? {})) {
      if (value === false) {
        delete properties[key];
        required.delete(key);
      } else {
        properties[key] = { ...properties[key], ...value };
      }
    }
    for (const key of branch.required ?? []) required.add(key);
  };
  for (const part of input.allOf ?? []) {
    const when = part.if?.properties;
    if (!when || Object.keys(when).join() !== "model" || id === undefined) continue;
    const matches = when.model!.const === undefined ? Boolean(when.model!.enum?.includes(id)) : when.model!.const === id;
    apply(matches ? part.then : part.else);
  }
  for (const key of required) {
    if (key in properties) properties[key] = { ...properties[key], required: true };
  }
  return properties;
}
/** What a model has set by `gen` itself, not shown as its settings. */
const GIVEN = new Set(["prompt", "model", "images", "videos", "audios"]);
const maxOf = (property: Properties[string] | undefined): number | undefined => {
  const limit = property as { maxItems?: number } | undefined;
  return limit ? (typeof limit.maxItems === "number" ? limit.maxItems : undefined) : 0;
};
const literalValues = (property: Properties[string] | undefined): unknown[] | undefined =>
  property?.enum ?? property?.anyOf?.map((option) => option.const) ?? (property?.const === undefined ? undefined : [property.const]);
const choices = (property: Properties[string] | undefined): string[] | undefined => {
  const values = literalValues(property);
  return values?.length && values.every((value) => typeof value === "string") ? (values as string[]) : undefined;
};
const numericChoices = (property: Properties[string] | undefined): number[] | undefined => {
  const values = literalValues(property);
  return values?.length && values.every((value) => typeof value === "number") ? (values as number[]) : undefined;
};

/**
 * The models entries that provide `media` offer: each value of their `model` enum, or the entry itself. A model's
 * name for people is its option's `title` (`anyOf: [{ const, title }]`).
 */
export function entryModels(catalog: EntryCatalog, media: GenMedia): Model[] {
  return catalog
    .document()
    .entries.filter((entry) => entry.provides === media)
    .flatMap((entry) => {
      const properties = inputsOf(entry);
      const owner = entry.command[0]!;
      const values = literalValues(properties.model);
      const named = values?.length && values.every((value) => typeof value === "string") ? (values as string[]) : undefined;
      const ids = named ?? (values?.length === 0 ? [] : [entry.command.slice(1).join("-")]);
      const titles = new Map(properties.model?.anyOf?.map((option) => [option.const, option.title]));
      const details = new Map(
        properties.model?.anyOf
          ?.filter((option): option is { const: unknown; description: string } => typeof option.description === "string" && option.description.trim().length > 0)
          .map((option) => [option.const, option.description.trim()]),
      );
      if (properties.model?.const !== undefined && typeof (properties.model as { title?: unknown }).title === "string") {
        titles.set(properties.model.const, (properties.model as { title: string }).title);
      }
      return ids.map((id) => {
        const allInputs = inputsOf(entry, named ? id : undefined);
        const maxImages = maxOf(allInputs.images);
        const maxVideos = media === "video" ? maxOf(allInputs.videos) : undefined;
        const maxAudios = media === "video" ? maxOf(allInputs.audios) : undefined;
        const settings = Object.fromEntries(Object.entries(allInputs).filter(([key]) => !GIVEN.has(key)));
        const detail = details.get(id);
        return {
          name: `${owner}/${id}`,
          ...(titles.get(id) ? { label: titles.get(id) } : {}),
          ...(detail ? { detail } : {}),
          entry: entry.name,
          ...(entry.summary ? { description: entry.summary } : {}),
          settings,
          ...(maxImages !== undefined ? { maxImages } : {}),
          ...(maxVideos !== undefined ? { maxVideos } : {}),
          ...(maxAudios !== undefined ? { maxAudios } : {}),
        };
      });
    });
}

/** The old app's names for models Next runs itself; canvas files keep the old app's, so both apps know them. */
const ALIASES: Record<string, string> = { "codex-cli/codex-image": "codex/codex-image" };
const own = (name: string) => ALIASES[name] ?? name;
/** How a canvas node names a model: `{ provider, id }`, as the old app does. */
export function nodeModel(name: string): { provider: string; id: string } {
  const old = Object.entries(ALIASES).find(([, next]) => next === name)?.[0] ?? name;
  return { provider: old.slice(0, old.indexOf("/")), id: old.slice(old.indexOf("/") + 1) };
}

const CODEX_IMAGE = "codex/codex-image";
const ANTIGRAVITY_IMAGE = "antigravity/antigravity-image";
/**
 * The order models are listed in, whose first is the default when none is set: what costs nothing extra (Codex
 * Image, then Antigravity Image), then OhMyGame's account, then the person's own keys in the order their plugins came.
 */
const rank = (model: Model) => (model.name === CODEX_IMAGE ? 0 : model.name === ANTIGRAVITY_IMAGE ? 1 : model.name.startsWith("ohmygame/") ? 2 : 3);

/** A default set for `media`: the project's (`"gen"` in ohmygame.json) over this computer's (gen.<media>). */
interface Chosen {
  name: string;
  /** Where it is set, for a message when it isn't a model there is. */
  from: string;
  project: boolean;
}

/** The project's own defaults, `{ "gen": { "image": "<model>" } }` in ohmygame.json. */
async function projectDefaults(root: string | undefined): Promise<Partial<Record<GenMedia, string>>> {
  const gen = root ? await projectSetting(root, "gen") : undefined;
  if (!gen || typeof gen !== "object" || Array.isArray(gen)) return {};
  return Object.fromEntries(Object.entries(gen).filter(([media, name]) => (GEN_MEDIA as readonly string[]).includes(media) && typeof name === "string" && name));
}

async function chosenDefault(config: Config, media: GenMedia, cwd: string | undefined): Promise<Chosen | undefined> {
  const root = await findProject(cwd ?? process.cwd()).catch(() => undefined);
  const project = (await projectDefaults(root))[media];
  if (project) return { name: project, from: `gen.${media} in ${PROJECT_FILE}`, project: true };
  const set = config.get(`gen.${media}` as ConfigKey).value;
  return set ? { name: set, from: `gen.${media}`, project: false } : undefined;
}

interface Choice {
  model: string;
  entry: Entry;
  /** The model id the entry's `model` input takes, when it has one. */
  id?: string;
}

function extractFailureMeta(
  cause: unknown,
  home?: string,
): { errorCode?: string; errorMeta?: import("@omg/protocol").ChatErrorDiagnostics["meta"] } {
  if (!(cause instanceof EngineError)) return {};
  const errorCode = cause.reason ?? cause.provider?.code ?? (cause.code === "auth_required" ? "authentication_required" : undefined);
  const recent =
    home && (cause.provider?.model || cause.provider?.requestId)
      ? recentRelayErrors(home).match(cause.provider?.model, cause.provider?.requestId)
      : undefined;
  const errorMeta = recent?.meta;
  return {
    ...(errorCode ? { errorCode } : {}),
    ...(errorMeta && Object.keys(errorMeta).length ? { errorMeta } : {}),
  };
}

/** Which entry runs `model` (or the default set) for `media`, from `ours`, the models there are. */
function choose(
  catalog: EntryCatalog,
  ours: Model[],
  media: GenMedia,
  model: string | undefined,
  set: Chosen | undefined,
  home?: string,
  signedIn?: boolean,
): Choice {
  if (!model && isMediaOff(set?.name)) {
    const where = set!.project ? "Project Settings → Models" : "Settings → Providers";
    const next = set!.project ? `omg project models ${media} --clear` : `omg config unset gen.${media}`;
    throw new EngineError("unavailable", `${MEDIA_TITLE[media]} generation is turned off (${set!.from} is off). Choose a model in ${where} or pass --model.`, { next });
  }
  const named = model ?? set?.name;
  const asked = named && own(named);
  const pick = (found: Model): Choice => {
    const entry = catalog.get(found.entry)!;
    const id = choices(inputsOf(entry.descriptor).model) ? found.name.slice(found.name.indexOf("/") + 1) : undefined;
    return { model: found.name, entry, ...(id ? { id } : {}) };
  };
  if (asked) {
    // A model's own name without its plugin, when only one plugin has it: agents often leave the plugin out.
    const alone = asked.includes("/") ? [] : ours.filter((candidate) => candidate.name.endsWith(`/${asked}`));
    const found = ours.find((candidate) => candidate.name === asked) ?? (alone.length === 1 ? alone[0] : undefined);
    if (found) return pick(found);
    // Explicit `ohmygame/*` model missing or unroutable: surface a structured error rather than falling back to a BYOK paid provider.
    if (isOwnModel(asked) && home) {
      if (readDisabledProviders(home).has(OHMYGAME_PROVIDER)) {
        throw new EngineError("unavailable", `OhMyGame is disabled in Settings → Providers, so ${asked} cannot run.`, {
          reason: "provider_disabled",
          next: "omg provider enable ohmygame",
          retryable: false,
        });
      }
      if (signedIn === false) {
        throw new EngineError("auth_required", `Sign in to OhMyGame to use ${asked}.`, {
          reason: "authentication_required",
          next: "omg account login",
          retryable: false,
        });
      }
      const relay = relayCatalogFor(home);
      const spec = relay?.findModel(asked);
      if (spec) {
        if (!spec.entitled) {
          const hasPlan = Boolean(relay?.snapshot().currentPlanKey);
          throw new EngineError(
            "failed",
            hasPlan
              ? `${asked} is not included in your current OhMyGame subscription.`
              : `An OhMyGame subscription is required to use ${asked}.`,
            {
              reason: hasPlan ? "subscription_model_unavailable" : "subscription_required",
              next: "omg account plans",
              retryable: false,
            },
          );
        }
        if (!spec.routable) {
          throw new EngineError("unavailable", `${asked} is temporarily unavailable upstream. Your subscription is active; try again or switch models.`, {
            reason: "model_temporarily_unavailable",
            retryable: true,
          });
        }
      } else if (relay) {
        const hasPlan = Boolean(relay.snapshot().currentPlanKey);
        if (hasPlan) {
          throw new EngineError("not_found", `${asked} was not found in OhMyGame's model catalog.`, {
            reason: "model_not_found",
            next: `omg models ${media}`,
            retryable: false,
          });
        }
        throw new EngineError("failed", `An OhMyGame subscription is required to use ${asked}.`, {
          reason: "subscription_required",
          next: "omg account plans",
          retryable: false,
        });
      }
    }
    const names = ours.map((candidate) => candidate.name);
    throw new EngineError("not_found", `No ${media} model ${asked}${model ? "" : ` (set as ${set!.from})`}.${names.length ? ` Models: ${names.join(", ")}.` : ""}`, { next: `omg models ${media}` });
  }
  if (ours[0]) return pick(ours[0]);
  // Signed in to OhMyGame, there are pictures and 3D from the account.
  const signIn =
    media === "image"
      ? ` Sign in to OhMyGame (\`omg account login\`) for its models, connect an image provider in Settings → Providers (\`omg provider key <provider> <key>\`), or install Codex (\`${CODEX_INSTALL.command}\`) to draw with your Codex sign-in.`
      : media === "3d"
        ? " Sign in to OhMyGame (`omg account login`) for its models, or connect a 3D provider in Settings → Providers (`omg provider key <provider> <key>`)."
        : ` Connect a provider that makes ${media} in Settings → Providers (\`omg provider key <provider> <key>\`).`;
  throw new EngineError("unavailable", `Nothing here makes ${media === "3d" ? "3D models" : media === "image" ? "images" : media} yet.${signIn}`, { next: media === "image" || media === "3d" ? "omg account login" : "omg provider key <provider> <key>" });
}

const input = (media: GenMedia) =>
  Type.Object({
    prompt: media === "3d" ? Type.Optional(Type.String({ minLength: 1, description: "What to make" })) : Type.String({ minLength: 1, description: "What to make" }),
    model: Type.Optional(Type.String({ minLength: 1, description: `The model, as \`omg models ${media}\` names it; the default when left out` })),
    ...(media === "image" || media === "video" ? { aspectRatio: Type.Optional(Type.String({ minLength: 1, description: "Width to height, e.g. 16:9, if the model takes one" })) } : {}),
    ...(media !== "audio" ? { resolution: Type.Optional(Type.String({ minLength: 1, description: "e.g. 1K or 720p, if the model takes one" })) } : {}),
    ...(media === "video" || media === "audio" ? { seconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "How long, if the model takes it" })) } : {}),
    images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Reference pictures in the project" })),
    ...(media === "video"
      ? {
          videos: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Reference videos in the project" })),
          audios: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Reference audio clips in the project" })),
        }
      : {}),
    options: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The model's own inputs, beyond these, as `omg models` and the model's command list them" })),
    saveAs: Type.Optional(Type.String({ minLength: 1, description: "Also copy the result to this path in the project, e.g. assets/player.png" })),
    board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The canvas board it goes on; the first when left out" })),
    node: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Make a new version of this canvas node instead of adding a node" })),
    title: Type.Optional(Type.String({ maxLength: 200, description: "The canvas node's title" })),
  });
type GenInput = Static<ReturnType<typeof input>> & { aspectRatio?: string; resolution?: string; seconds?: number; videos?: string[]; audios?: string[] };

/** The node a run puts its file on, and what the canvas shows meanwhile. */
interface Placing {
  /** The node's own settings stay as they are (`canvas gen` runs what is on the node). */
  keep?: boolean;
  /** Deterministic input fingerprint recorded on `JobRecord.upstream` for deduplicating retries. */
  upstream?: Record<string, string>;
  /** Fail the run if the output cannot be persisted onto its canvas node (used by `canvas_gen` so downstream nodes never read stale files). */
  strictCanvas?: boolean;
}

/** The effective `<owner>/<model>` identity that will actually be billed and run. */
function effectiveModel(choice: Choice, call: Record<string, unknown>): string {
  const properties = inputsOf(choice.entry.descriptor, choice.id);
  if ("other" in properties && typeof call.other === "string" && call.other.trim()) {
    return `${choice.entry.descriptor.command[0]!}/${call.other.trim()}`;
  }
  return choice.model;
}

/** A one-use approval must never become a saved canvas parameter or change the output fingerprint. */
function modelSettings(choice: Choice, values: Record<string, unknown> | undefined) {
  if (choice.entry.descriptor.name !== "ohmygame_video" || !values || !("replaceSubmission" in values)) return values;
  const { replaceSubmission: _approval, ...settings } = values;
  return settings;
}

/** What the entry takes, from `gen`'s input; says which asked-for setting the model has no place for. */
function entryInput(choice: Choice, value: GenInput): Record<string, unknown> {
  if (value.options && "model" in value.options && value.options.model !== undefined) {
    throw new EngineError("invalid_input", "Pass --model instead of options.model.");
  }
  const properties = inputsOf(choice.entry.descriptor, choice.id);
  const asked: Record<string, unknown> = { prompt: value.prompt, aspectRatio: value.aspectRatio, resolution: value.resolution, seconds: value.seconds, images: value.images, videos: value.videos, audios: value.audios };
  const result: Record<string, unknown> = choice.id ? { model: choice.id } : {};
  // A catalog refresh can change the default format without changing the model. Fingerprint what will be generated.
  if (choice.entry.descriptor.name === "ohmygame_audio" && value.options?.format === undefined && properties.format?.default !== undefined) {
    result.format = properties.format.default;
  }
  for (const [key, item] of Object.entries(asked)) {
    if (item === undefined) continue;
    const what = key === "aspectRatio" ? "aspect ratio" : key;
    const next = { next: `omg ${choice.entry.descriptor.command.join(" ")} --help` };
    if (!(key in properties) || ((key === "images" || key === "videos" || key === "audios") && maxOf(properties[key]) === 0))
      throw new EngineError("invalid_input", `${choice.model} takes no ${what}.`, next);
    // Said here, with what it does take, so a second try can get it right.
    const allowed = choices(properties[key]);
    if (allowed && typeof item === "string" && !allowed.includes(item)) throw new EngineError("invalid_input", `${choice.model} takes ${what} ${allowed.join(", ")}, not ${item}.`, next);
    result[key] = item;
  }
  return { ...value.options, ...result };
}

/** Copies `source` to `saveAs` in the project, keeping its real extension. */
async function copyInto(source: string, saveAs: string, cwd: string, root: string): Promise<{ file: string; base: string }> {
  const base = await canonicalCwd(cwd);
  let target = path.resolve(base, saveAs);
  const extension = path.extname(source);
  const named = path.extname(target);
  if (named.toLowerCase() !== extension.toLowerCase()) target = `${target.slice(0, target.length - named.length)}${extension}`;
  await assertProjectOutput(root, target, "--save-as");
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  return { file: target, base };
}

/**
 * --save-as for an entry's result: the first file is what it made. Never fails a paid call.
 * `file` is what the canvas node shows.
 */
async function finish(result: CallResult, value: GenInput, context: CallContext): Promise<CallResult & { file?: string }> {
  const made = result.files?.[0];
  if (!value.saveAs) return { ...result, ...(made ? { file: made } : {}) };
  const cwd = context.cwd ?? process.cwd();
  if (!made) return { ...result, text: `${result.text}\nThe model named no file, so nothing was copied to ${value.saveAs}.` };
  try {
    const { file: copy, base } = await copyInto(made, value.saveAs, cwd, await projectRoot(cwd));
    const note = path.extname(copy) !== path.extname(path.resolve(base, value.saveAs)) ? ` (the file is ${path.extname(made)})` : "";
    return { ...result, text: `${result.text}\nCopied to ${relativePath(base, copy)}${note}.`, files: [...(result.files ?? []), copy], file: made };
  } catch (cause) {
    return { ...result, text: `${result.text}\nCould not copy to ${value.saveAs}: ${message(cause)}`, file: made };
  }
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Runs an entry's model with the canvas following along, as the app's media tools do: the node (a new one, or
 * `value.node`) shows as generating, then the file is its new version. A canvas that can't be written doesn't stop
 * the generation; the result says so.
 */
async function runOnCanvas(
  media: GenMedia,
  choice: Choice,
  call: Record<string, unknown>,
  value: GenInput,
  context: CallContext,
  publish: ModuleContext["publish"],
  placing: Placing = {},
  reconcile?: JobReconcileContext,
): Promise<CallResult> {
  const cwd = context.cwd ?? process.cwd();
  const root = await projectRoot(cwd);
  const notifyCanvas = (boardId: string) => publish("canvas.changed", { project: root, board: boardId } satisfies CanvasChangedEvent);
  const params = { ...modelSettings(choice, value.options), ...(value.aspectRatio ? { aspectRatio: value.aspectRatio } : {}), ...(value.resolution ? { resolution: value.resolution } : {}), ...(value.seconds ? { duration: value.seconds } : {}) };
  const settings = placing.keep ? {} : { ...(value.prompt ? { prompt: value.prompt } : {}), model: nodeModel(choice.model), ...(Object.keys(params).length ? { params } : {}) };
  const upstream =
    placing.upstream ??
    (await computeNodeFingerprint(root, media, choice, call, value).then(
      (computed) => computed.upstream,
      () => undefined,
    ));
  let run: NodeRun | undefined;
  let note = "";
  const endRun = async (outcome: Parameters<typeof finishRun>[1]) => {
    if (!run) return;
    await finishRun(run, outcome);
    notifyCanvas(run.boardId);
  };
  try {
    run = await startRun(
      root,
      {
        ...(value.board ? { board: value.board } : {}),
        ...(value.node ? { node: value.node } : {}),
        ...(value.title ? { title: value.title } : {}),
        ...(context.jobId ? { jobId: context.jobId } : {}),
        ...(reconcile ? { reconcile } : {}),
        ...(upstream ? { upstream } : {}),
        ...(!placing.keep && value.images?.length ? { images: value.images, cwd } : {}),
        ...(!placing.keep && value.videos?.length ? { videos: value.videos, cwd } : {}),
        ...(!placing.keep && value.audios?.length ? { audios: value.audios, cwd } : {}),
      },
      NODE_TYPE[media],
      settings,
      value.prompt ?? "",
      context.chat ? "agent" : undefined,
    );
  } catch (cause) {
    // Asked for a node that isn't there, or is busy: nothing is spent.
    if (value.node || value.board) throw cause;
    note = `\nNot put on the canvas: ${message(cause)}`;
  }
  if (run) notifyCanvas(run.boardId);
  let result: CallResult & { file?: string };
  const startedAt = Date.now();
  try {
    const cancelReason = () => (context.signal.reason instanceof EngineError ? context.signal.reason : new EngineError("cancelled", "Cancelled"));
    if (context.signal.aborted) throw cancelReason();
    const rawResult = await choice.entry.run(call, context);
    if (context.signal.aborted) throw cancelReason();
    result = await finish(rawResult, value, context);
  } catch (cause) {
    await endRun({ error: message(cause), ...extractFailureMeta(cause, context.home), cancelled: context.signal.aborted }).catch(() => {});
    throw cause;
  }
  const billed = effectiveModel(choice, call);
  recordMediaUsage(context.home, { project: chatOwnerProjectSync(cwd), media, model: billed, durationMs: Date.now() - startedAt });
  if (run) {
    if (!result.file) {
      await endRun({ error: "The model named no file" }).catch(() => {});
      if (placing.strictCanvas) throw new EngineError("failed", "The model named no file");
    } else {
      try {
        await endRun({ file: result.file, prompt: value.prompt ?? "" });
      } catch (cause) {
        await endRun({ error: `Generated ${relativePath(root, result.file)}, but could not attach it to canvas: ${message(cause)}` }).catch(() => {});
        if (placing.strictCanvas) {
          throw new EngineError("failed", `Generated ${relativePath(root, result.file)}, but could not attach it to canvas node ${run.nodeId}: ${message(cause)}`);
        }
        note = `\nNot put on the canvas: ${message(cause)}`;
      }
    }
  }
  const { file: _file, ...rest } = result;
  // What the picture is, so the agent needn't open it to check its size or background: each check is another request.
  if (media === "image") note = (await describePicture(rest.files?.at(-1), context.cwd ?? process.cwd())) + note;
  return { ...rest, text: rest.text + note, data: { ...(rest.data as object | undefined), model: billed, ...(run ? { board: run.boardId, node: run.nodeId } : {}) } };
}

/** "\nassets/ship.png: 1254 × 1254 PNG, transparent background", or nothing for a picture this can't read. */
async function describePicture(file: string | undefined, cwd: string): Promise<string> {
  if (!file) return "";
  try {
    const picture = await readPicture(file);
    let transparent = false;
    for (let index = 3; index < picture.data.length; index += 4) {
      if (picture.data[index]! < 255) {
        transparent = true;
        break;
      }
    }
    const kind = path.extname(file).slice(1).toUpperCase() || "picture";
    return `\n${relativePath(cwd, file)}: ${picture.width} × ${picture.height} ${kind}, ${transparent ? "transparent background" : "no transparency"}.`;
  } catch {
    return "";
  }
}

/** The kind of media each node type makes. */
const NODE_MEDIA: Record<string, GenMedia> = { image: "image", video: "video", audio: "audio", "model-3d": "3d" };

/** The nodes a node reads (its text, its pictures, its source model) and the ones drawn into it with a line, each once. */
function upstream(board: Board, id: string): string[] {
  const node = board.nodes.find((candidate) => candidate.id === id);
  const read = node ? sourceIds(node) : [];
  const drawn = (board.edges as Json[]).flatMap((edge) => (edge.target === id && typeof edge.source === "string" ? [edge.source as string] : []));
  return [...new Set([...read, ...drawn])].filter((source) => source !== id);
}

/** The chosen nodes each chosen node waits for; refuses nodes that wait for each other. */
function runOrder(board: Board, ids: string[]): Map<string, string[]> {
  const chosen = new Set(ids);
  const waits = new Map(ids.map((id) => [id, upstream(board, id).filter((source) => chosen.has(source))]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") throw new EngineError("invalid_input", `Nodes ${path.slice(path.indexOf(id)).join(", ")} read each other, so none can run first. Remove one of their lines.`);
    state.set(id, "visiting");
    for (const source of waits.get(id)!) visit(source, [...path, id]);
    state.set(id, "done");
  };
  for (const id of ids) visit(id, []);
  return waits;
}

/** At most this many of a batch's nodes run at once; models take few calls together. */
const AT_ONCE = 3;

/** A node not run because one it reads failed. */
class Skipped extends Error {
  readonly dependencies?: string[];
  constructor(message: string, dependencies?: string[]) {
    super(message);
    this.dependencies = dependencies;
  }
}

/** Stable JSON serialization with sorted object keys for deterministic input fingerprinting. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([one], [other]) => one.localeCompare(other));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/**
 * Computes a deterministic `JobRecord.upstream` fingerprint covering model, prompt, params, and SHA-256 digests of
 * all resolved upstream input files on disk.
 */
async function computeNodeFingerprint(
  root: string,
  media: GenMedia,
  choice: Choice,
  call: Record<string, unknown>,
  asked: GenInput,
): Promise<{ fingerprint: string; upstream: Record<string, string> }> {
  const sourceFile = typeof asked.options?.source === "string" ? asked.options.source : undefined;
  const maskFile = typeof asked.options?.mask === "string" ? asked.options.mask : undefined;
  const rawPaths = [
    ...(asked.images ?? []),
    ...(asked.videos ?? []),
    ...(asked.audios ?? []),
    ...(sourceFile ? [sourceFile] : []),
    ...(maskFile ? [maskFile] : []),
  ];
  const uniquePaths = [...new Set(rawPaths.map((item) => item.replace(/\\/g, "/")))].sort();
  const fileHashes: Record<string, string> = {};
  const billed = effectiveModel(choice, call);
  const upstream: Record<string, string> = { model: billed };
  const digests = await mapConcurrent(uniquePaths, IO_CONCURRENCY, async (relPath) => {
    const full = path.resolve(root, relPath);
    const inside = path.relative(root, full);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return { relPath, digest: "outside", inside: false };
    const digest = await hashFile(full).catch(() => "missing");
    return { relPath, digest, inside: true };
  });
  for (const { relPath, digest, inside } of digests) {
    fileHashes[relPath] = digest;
    if (inside) upstream[`file:${relPath}`] = digest;
  }
  const fingerprint = createHash("sha256")
    .update(canonicalJson({ media, model: billed, call: modelSettings(choice, call), files: fileHashes }))
    .digest("hex");
  upstream.fingerprint = fingerprint;
  return { fingerprint, upstream };
}

interface ActiveNodeRun {
  fingerprint: string;
  promise: Promise<CallResult>;
  controller: AbortController;
  waiters: number;
}

/** Attaches a caller's `signal` to a shared in-flight node run; aborts the underlying run only when every waiter aborts. */
function attachNodeRun(entry: ActiveNodeRun, signal: AbortSignal): Promise<CallResult> {
  if (signal.aborted) return Promise.reject(new EngineError("cancelled", "Cancelled"));
  entry.waiters++;
  return new Promise<CallResult>((resolve, reject) => {
    let settled = false;
    const detach = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      entry.waiters--;
      return true;
    };
    const onAbort = () => {
      if (!detach()) return;
      if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
      reject(new EngineError("cancelled", "Cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (detach()) resolve(value);
      },
      (cause) => {
        if (detach()) reject(cause);
      },
    );
  });
}

/**
 * Returns the project-relative path of the node's latest succeeded output if its recorded `upstream.fingerprint`
 * matches `fingerprint`, it is still the node's active asset, and the file still exists on disk.
 */
async function findReusableNodeRun(
  root: string,
  boardId: string,
  nodeId: string,
  node: Json,
  assets: Record<string, Asset>,
  fingerprint: string,
): Promise<string | undefined> {
  const jobs = await readJobs(root);
  const succeeded = jobs.filter((job) => job.status === "succeeded" && job.context?.boardId === boardId && job.context?.nodeId === nodeId);
  if (!succeeded.length) return undefined;
  const latestAt = succeeded[0]!.createdAt;
  const latest = succeeded.find((job) => job.createdAt === latestAt && job.run?.files?.[0]?.assetId === node.data?.assetId) ?? succeeded[0]!;
  if (latest.upstream?.fingerprint !== fingerprint) return undefined;
  const out = latest.run?.files?.[0];
  if (!out || typeof out.assetId !== "string" || typeof out.path !== "string") return undefined;
  if (node.data?.assetId !== out.assetId) return undefined;
  const filePath = assets[out.assetId]?.path ?? out.path;
  const full = path.resolve(root, filePath);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  const info = await stat(full).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  return rel.split(path.sep).join("/");
}

/**
 * A canvas node's run, as `gen` takes it: its prompt with the text it reads, its pictures, model and settings.
 * `lenient` leaves out pictures not made yet, for telling the cost before what makes them has run.
 */
async function nodeRequest(root: string, board: Board, node: Json, assets: Record<string, Asset>, lenient = false): Promise<GenInput> {
  const data = (node.data ?? {}) as Json;
  const byId = new Map(board.nodes.map((candidate) => [candidate.id as string, candidate]));
  let linked: string | undefined;
  const source = data.promptSource as Json | undefined;
  if (source?.type === "node") {
    const from = byId.get(source.nodeId);
    if (from?.type === "text") linked = String(from.data?.text ?? "");
    else if (from?.type === "document" && typeof from.data?.path === "string") {
      const checked = await insideProjectFile(root, from.data.path, false).catch(() => undefined);
      linked = checked ? await readFile(checked.full, "utf8").catch(() => undefined) : undefined;
    }
  }
  const prompt = [linked, typeof data.prompt === "string" ? data.prompt : ""].map((part) => part?.trim()).filter(Boolean).join("\n\n");
  const references = (node.type === "video" ? data.references : data.images) as Json[] | undefined;
  const images: string[] = [];
  const videos: string[] = [];
  const audios: string[] = [];
  const refKind = (reference: Json, asset: Asset): "image" | "video" | "audio" => {
    if (reference.type === "node") {
      const from = byId.get(reference.nodeId);
      const media = from?.type === "asset" ? from.data?.mediaType : from?.type;
      if (media === "video" || media === "audio" || media === "image") return media;
    }
    const detected = assetKind(asset.path);
    return detected === "video" || detected === "audio" ? detected : "image";
  };
  for (const reference of references ?? []) {
    const assetId = reference.type === "library" ? reference.assetId : byId.get(reference.nodeId)?.data?.assetId;
    const asset = typeof assetId === "string" ? assets[assetId] : undefined;
    if (!asset) {
      if (lenient) continue;
      if (reference.type === "library") throw new EngineError("not_found", `Node ${String(node.id)} references a missing file. Remove or replace that reference.`);
      throw new EngineError("conflict", `Node ${String(node.id)} reads a node with nothing made yet. Generate that one first.`);
    }
    const kind = node.type === "video" ? refKind(reference, asset) : "image";
    if (kind === "video") videos.push(asset.path);
    else if (kind === "audio") audios.push(asset.path);
    else images.push(asset.path);
  }
  const modelSource = data.source as Json | undefined;
  let sourceFile: string | undefined;
  if (modelSource && (modelSource.type === "node" || modelSource.type === "library")) {
    const assetId = modelSource.type === "library" ? modelSource.assetId : byId.get(modelSource.nodeId)?.data?.assetId;
    const asset = typeof assetId === "string" ? assets[assetId] : undefined;
    if (asset) sourceFile = asset.path;
    else if (!lenient) {
      if (modelSource.type === "library") throw new EngineError("not_found", `Node ${String(node.id)} references a missing file. Remove or replace that source model.`);
      throw new EngineError("conflict", `Node ${String(node.id)} reads a node with nothing made yet. Generate that one first.`);
    }
  }
  const params = (data.params ?? {}) as Json;
  // The model's own inputs are kept beside the ones every model may have, by their names.
  const options = {
    ...Object.fromEntries(Object.entries(params).filter(([key]) => !["aspectRatio", "resolution", "duration"].includes(key))),
    ...(sourceFile ? { source: sourceFile } : {}),
  };
  const model = data.model as { provider?: string; id?: string } | undefined;
  return {
    ...(prompt ? { prompt } : {}),
    ...(model?.provider && model.id ? { model: `${model.provider}/${model.id}` } : {}),
    ...(images.length ? { images } : {}),
    ...(videos.length ? { videos } : {}),
    ...(audios.length ? { audios } : {}),
    ...(typeof params.aspectRatio === "string" && params.aspectRatio !== "adaptive" ? { aspectRatio: params.aspectRatio } : {}),
    ...(typeof params.resolution === "string" ? { resolution: params.resolution } : {}),
    ...(typeof params.duration === "number" ? { seconds: params.duration } : {}),
    ...(Object.keys(options).length ? { options } : {}),
  } as GenInput;
}

/** Without the settings a model has no place for: a node keeps them all, a model reads what it takes. */
function fitted(choice: Choice, value: GenInput): GenInput {
  const properties = inputsOf(choice.entry.descriptor, choice.id);
  const fits = (key: string, item: unknown) => key in properties && (key === "images" || Value.Check(properties[key]!, item));
  const kept = { ...value } as Record<string, unknown>;
  if (kept.prompt !== undefined && !("prompt" in properties)) delete kept.prompt;
  // Keep subscription references for entryInput to reject. Never turn an edit into a paid text-only generation.
  if (!isOwnModel(choice.model) && !("images" in properties)) delete kept.images;
  for (const key of ["aspectRatio", "resolution", "seconds"]) if (kept[key] !== undefined && !fits(key, kept[key])) delete kept[key];
  if (value.options) kept.options = Object.fromEntries(Object.entries(value.options).filter(([key, item]) => key !== "model" && fits(key, item)));
  return kept as GenInput;
}

/** A generation goes into a project (its media folder and canvas), never into whatever folder it was asked from. */
async function inProject(cwd: string | undefined): Promise<void> {
  if (!(await findProject(cwd ?? process.cwd()))) throw new EngineError("not_found", "This folder isn't an OhMyGame project, so there's nowhere to put what's made.", { next: "omg init" });
}

const MEDIA_WORD: Record<GenMedia, string> = { image: "an image", video: "a video", "3d": "a 3D model", audio: "a sound, music or speech" };

export interface GenerateOptions {
  /** How Codex Image runs Codex (tests use a fake one). */
  codex?: CodexImageOptions;
  /** How Antigravity Image runs Antigravity CLI (tests use a fake one). */
  antigravity?: AntigravityImageOptions;
}

export function generateModule(options: GenerateOptions = {}): EngineModule {
  return ({ home, catalog, config, publish, account, jobStatus }) => {
    // Looked for each time: CLIs installed while the engine runs count at once.
    const codex = () => codexFound(options.codex ?? {});
    const codexOn = () => codex() && config.get("gen.codex-image").value !== "off";
    const antigravity = () => antigravityFound(options.antigravity ?? {});
    const antigravityOn = () => antigravity() && config.get("gen.antigravity-image").value !== "off";
    // A default or a CLI image switch changed on this computer: pages listing models mark them anew.
    config.onChange((key) => key.startsWith("gen.") && publish("providers.changed", { setting: key }));
    /** The models there are for `media`, in the order the default is taken from. */
    const listed = (media: GenMedia, includeHidden = false) => {
      const disabledOwners = disabledProviderOwners(home, "plugin");
      const hidden = includeHidden ? undefined : readHiddenModels(home);
      return entryModels(catalog, media)
        .filter((model) => {
          if (model.name === CODEX_IMAGE && !codexOn()) return false;
          if (model.name === ANTIGRAVITY_IMAGE && !antigravityOn()) return false;
          const owner = model.name.slice(0, model.name.indexOf("/"));
          if (owner && disabledOwners.has(owner)) return false;
          if (hidden?.has(model.name)) return false;
          return true;
        })
        .sort((one, other) => rank(one) - rank(other));
    };
    const chooseFor = async (media: GenMedia, model: string | undefined, cwd: string | undefined) => {
      await userPathRead();
      const saved = model ? undefined : await chosenDefault(config, media, cwd);
      // Explicit models and saved defaults still resolve even when hidden from pickers; automatic fallback uses visible models.
      const pool = model || saved ? listed(media, true) : listed(media, false);
      return choose(catalog, pool, media, model, saved, home, Boolean(account.user()));
    };
    // Runs on the canvas still writing their records; stopping waits for them, so a cancelled run says so on disk.
    const running = new Set<Promise<unknown>>();
    // Active per-node runs keyed by `<root>\0<boardId>\0<nodeId>` so duplicate identical `canvas_gen` calls attach instead of double-billing.
    const activeNodeRuns = new Map<string, ActiveNodeRun>();
    // Snapshot of the board and per-node resolved model/billing eligibility approved during `canvas_gen.cost`, keyed by the returned `Cost` object (GC-safe).
    const approvedBatches = new WeakMap<Cost, { boardId: string; nodes: Map<string, { model: string; free: boolean }>; free: boolean }>();
    const nodeRunKey = (root: string, boardId: string, nodeId: string) => `${root}\0${boardId}\0${nodeId}`;
    const reconcile: JobReconcileContext = { home, jobStatus };
    const onCanvas = (
      media: GenMedia,
      choice: Choice,
      call: Record<string, unknown>,
      value: GenInput,
      context: CallContext,
      placing: Placing = {},
    ) => {
      const work = runOnCanvas(media, choice, call, value, context, publish, placing, reconcile);
      const settled = work.catch(() => {}).finally(() => running.delete(settled));
      running.add(settled);
      return work;
    };
    const prepare = async (media: GenMedia, value: GenInput, cwd: string | undefined) => {
      const choice = await chooseFor(media, value.model, cwd);
      const call = entryInput(choice, value);
      catalog.validate(choice.entry, call);
      if (value.saveAs) {
        const here = cwd ?? process.cwd();
        const root = await projectRoot(here);
        const base = await canonicalCwd(here);
        await assertProjectOutput(root, path.resolve(base, value.saveAs), "--save-as");
      }
      return { choice, call };
    };
    catalog.register(
      codexImageEntry({ ...options.codex, enabled: () => config.get("gen.codex-image").value !== "off" }),
      antigravityImageEntry({ ...options.antigravity, enabled: () => config.get("gen.antigravity-image").value !== "off" }),
      ...GEN_MEDIA.map((media) =>
        defineEntry({
          name: `gen_${media}`,
          command: ["gen", media],
          summary: `Make ${MEDIA_WORD[media]} with a model, into the project`,
          description: `Runs the model --model names (\`omg models ${media}\` lists them), or the default: the project's (\`omg project models\`), else the gen.${media} setting, else the first model \`omg models ${media}\` lists. The file goes in the project; --save-as also copies it where the game wants it. Settings the model doesn't take are refused, not ignored; --options passes its own.`,
          risk: "paid",
          scope: "project",
          positional: ["prompt"],
          input: input(media),
          async cost(value, context) {
            await inProject(context.cwd);
            const { choice, call } = await prepare(media, value as GenInput, context.cwd);
            if (choice.entry.cost) return choice.entry.cost(call, context);
            return { model: effectiveModel(choice, call), free: false } satisfies Cost;
          },
          async run(value, context) {
            await inProject(context.cwd);
            const { choice, call } = await prepare(media, value as GenInput, context.cwd);
            if (context.approved) {
              const actual = choice.entry.cost
                ? await choice.entry.cost(call, context)
                : ({ model: effectiveModel(choice, call), free: false } satisfies Cost);
              if (!actual || actual.model !== context.approved.model || (context.approved.free && !actual.free)) {
                throw new EngineError(
                  "conflict",
                  `The ${media} model changed from ${context.approved.model}${context.approved.free ? " (free)" : ""} to ${actual?.model ?? effectiveModel(choice, call)} after approval; run it again.`,
                );
              }
            }
            return onCanvas(media, choice, call, value as GenInput, context);
          },
        }),
      ),
      defineEntry({
        name: "canvas_gen",
        command: ["canvas", "gen"],
        summary: "Run canvas nodes: each makes a new version of its file with its prompt, model and inputs",
        description:
          "Runs image, video, audio and 3D nodes as they are on the board; each node's file becomes its new version and the canvas shows them generating. A node that reads another of them (its text, its pictures, a line into it) runs once that one has made its file; the rest run together, a few at a time. Change a node's prompt or model with `omg canvas edit` first. Without --force, a node that is already running or already succeeded with the exact same inputs attaches to or reuses that result instead of running again.",
        risk: "paid",
        scope: "project",
        positional: ["nodes"],
        input: Type.Object({
          nodes: Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 24, uniqueItems: true, description: "The nodes to run" }),
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Their board; the first when left out" })),
          force: Type.Optional(Type.Boolean({ description: "Run again even when a node already succeeded with the same inputs" })),
        }),
        // Asked once for the whole batch: how many runs, on which models.
        async cost(value, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const index = await readIndex(root);
          if (!index) return undefined;
          const boardId = chooseBoard(index, value.board);
          const board = await readBoard(root, boardId);
          const assets = await readAssets(root);
          const force = Boolean(value.force);
          let waits: Map<string, string[]> | undefined;
          try {
            waits = runOrder(board, value.nodes);
          } catch {
            waits = undefined;
          }
          const reusable = new Map<string, Promise<boolean>>();
          const checkReusable = (id: string): Promise<boolean> => {
            if (force) return Promise.resolve(false);
            const known = reusable.get(id);
            if (known) return known;
            const work = (async () => {
              const before = waits?.get(id) ?? [];
              if (before.length && !(await Promise.all(before.map(checkReusable))).every(Boolean)) return false;
              const node = board.nodes.find((candidate) => candidate.id === id);
              const media = node && NODE_MEDIA[node.type];
              if (!media) return false;
              try {
                const request = await nodeRequest(root, board, node, assets, false);
                const choice = await chooseFor(media, request.model, context.cwd);
                const asked = { ...fitted(choice, request), board: boardId, node: id };
                const call = entryInput(choice, asked);
                catalog.validate(choice.entry, call);
                const { fingerprint } = await computeNodeFingerprint(root, media, choice, call, asked);
                if (activeNodeRuns.get(nodeRunKey(root, boardId, id))?.fingerprint === fingerprint) return true;
                return Boolean(await findReusableNodeRun(root, boardId, id, node, assets, fingerprint));
              } catch {
                return false;
              }
            })();
            reusable.set(id, work);
            return work;
          };
          const approvedNodes = new Map<string, { model: string; free: boolean }>();
          const costs = await Promise.all(
            value.nodes.map(async (id) => {
              const node = board.nodes.find((candidate) => candidate.id === id);
              const media = node && NODE_MEDIA[node.type];
              if (!media) return undefined;
              try {
                const request = await nodeRequest(root, board, node, assets, true);
                const choice = await chooseFor(media, request.model, context.cwd);
                const fit = fitted(choice, request);
                const billed = effectiveModel(choice, entryInput(choice, fit));
                if (await checkReusable(id)) {
                  approvedNodes.set(id, { model: billed, free: true });
                  return { model: billed, free: true } satisfies Cost;
                }
                // As the run sends it: without the settings its model has no place for.
                const nodeCost = await catalog.get(`gen_${media}`)?.cost?.(fit, context);
                if (nodeCost) approvedNodes.set(id, { model: billed, free: Boolean(nodeCost.free) });
                return nodeCost;
              } catch {
                return undefined;
              }
            }),
          );
          const known = costs.filter((cost): cost is Cost => !!cost);
          if (!known.length) return undefined;
          const allFree = known.length === value.nodes.length && known.every((cost) => cost.free);
          const models = [...new Set(known.map((cost) => cost.model))];
          const cost: Cost = value.nodes.length === 1 ? { ...known[0]! } : { model: `${value.nodes.length} runs on ${models.join(", ")}`, free: allFree };
          approvedBatches.set(cost, { boardId, nodes: approvedNodes, free: allFree });
          return cost;
        },
        async run(value, context) {
          const approved = context.approved ? approvedBatches.get(context.approved) : undefined;
          const root = await projectRoot(context.cwd ?? process.cwd());
          const index = await readIndex(root);
          if (!index) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
          const boardId = approved ? chooseBoard(index, approved.boardId) : chooseBoard(index, value.board);
          const board = await readBoard(root, boardId);
          for (const id of value.nodes) {
            const node = board.nodes.find((candidate) => candidate.id === id);
            if (!node) throw new EngineError("not_found", `Board ${boardId} has no node ${id}.`);
            if (!NODE_MEDIA[node.type]) throw new EngineError("invalid_input", `Node ${id} is a ${node.type} node, which makes nothing to run.`);
          }
          const force = Boolean(value.force);
          const waits = runOrder(board, value.nodes);
          let free = AT_ONCE;
          const queue: (() => void)[] = [];
          const slot = async <T>(work: () => Promise<T>): Promise<T> => {
            if (free > 0) free--;
            else await new Promise<void>((resolve) => queue.push(resolve));
            try {
              return await work();
            } finally {
              const next = queue.shift();
              if (next) next();
              else free++;
            }
          };
          const formatDone = (done: CallResult) => (done.files ?? []).map((file) => relativePath(root, file)).join(", ") || done.text;
          const runs = new Map<string, Promise<string>>();
          const runNode = (id: string): Promise<string> => {
            const started = runs.get(id);
            if (started) return started;
            const work = (async () => {
              const before = waits.get(id)!;
              const settled = await Promise.allSettled(before.map(runNode));
              const failed = before.filter((_, at) => settled[at]!.status === "rejected");
              if (failed.length) throw new Skipped(`skipped: ${failed.join(", ")} failed`, failed);
              const outcome = await slot(async (): Promise<{ output: string } | { attach: Promise<CallResult> }> => {
                if (context.signal.aborted) throw new EngineError("cancelled", "Cancelled");
                // Re-read the board inside the slot: earlier nodes or edits while queued may have changed or removed this node.
                const now = await readBoard(root, boardId);
                const node = now.nodes.find((candidate) => candidate.id === id);
                if (!node) throw new Skipped("skipped: node was removed while the batch ran");
                // The person said yes (or wasn't asked, it being free) to the models the nodes had when approved/started.
                const was = board.nodes.find((candidate) => candidate.id === id)!;
                if (JSON.stringify(node.data?.model) !== JSON.stringify(was.data?.model)) throw new Skipped("skipped: its model changed while the batch ran; run it again");
                const media = NODE_MEDIA[node.type]!;
                const assets = await readAssets(root);
                let choice: Choice;
                let asked: GenInput;
                let call: Record<string, unknown>;
                try {
                  const request = await nodeRequest(root, now, node, assets);
                  choice = await chooseFor(media, request.model, context.cwd);
                  asked = { ...fitted(choice, request), board: boardId, node: id };
                  call = entryInput(choice, asked);
                  const approvedNode = approved?.nodes.get(id);
                  if (approved && approvedNode && effectiveModel(choice, call) !== approvedNode.model) {
                    throw new Skipped("skipped: its model changed while the batch ran; run it again");
                  }
                  catalog.validate(choice.entry, call);
                } catch (cause) {
                  if (cause instanceof Skipped) throw cause;
                  if (!context.signal.aborted) {
                    const recorded = await recordNodeFailure(root, boardId, node, message(cause), context.jobId, context.chat ? "agent" : undefined, { ...extractFailureMeta(cause, home), reconcile }).catch(() => false);
                    if (recorded) publish("canvas.changed", { project: root, board: boardId } satisfies CanvasChangedEvent);
                  }
                  throw cause;
                }
                const { fingerprint, upstream } = await computeNodeFingerprint(root, media, choice, call, asked);
                const runKey = nodeRunKey(root, boardId, id);
                if (!force) {
                  const active = activeNodeRuns.get(runKey);
                  if (active && active.fingerprint === fingerprint) {
                    const attached = attachNodeRun(active, context.signal);
                    attached.catch(() => {});
                    return { attach: attached };
                  }
                  const reused = await findReusableNodeRun(root, boardId, id, node, assets, fingerprint);
                  if (reused) return { output: reused };
                  const raced = activeNodeRuns.get(runKey);
                  if (raced && raced.fingerprint === fingerprint) {
                    const attached = attachNodeRun(raced, context.signal);
                    attached.catch(() => {});
                    return { attach: attached };
                  }
                }
                // Never run a paid node that wasn't resolved at approval time, or whose per-node/batch approval expected a free/reusable run.
                if (approved) {
                  const approvedNode = approved.nodes.get(id);
                  if (!approvedNode || approvedNode.free || approved.free) {
                    const actualCost = await catalog.get(`gen_${media}`)?.cost?.(asked, context).catch(() => undefined);
                    if (!actualCost?.free) {
                      throw new Skipped(
                        approvedNode
                          ? "skipped: node changed after approval and now requires paid confirmation; run it again"
                          : "skipped: node was not approved for paid generation; run it again",
                      );
                    }
                  }
                }
                if (activeNodeRuns.has(runKey)) throw new EngineError("conflict", `Node ${id} is already generating.`);
                if (context.signal.aborted) throw new EngineError("cancelled", "Cancelled");
                const controller = new AbortController();
                const activeWork = onCanvas(media, choice, call, asked, { ...context, cwd: root, signal: controller.signal }, { keep: true, upstream, strictCanvas: true });
                const entry: ActiveNodeRun = { fingerprint, promise: activeWork, controller, waiters: 0 };
                activeNodeRuns.set(runKey, entry);
                void activeWork.catch(() => {}).finally(() => {
                  if (activeNodeRuns.get(runKey) === entry) activeNodeRuns.delete(runKey);
                });
                return { output: formatDone(await attachNodeRun(entry, context.signal)) };
              });
              if ("attach" in outcome) return formatDone(await outcome.attach);
              return outcome.output;
            })();
            runs.set(id, work);
            return work;
          };
          const settled = await Promise.allSettled(value.nodes.map(runNode));
          const results = settled.map((outcome, at) => {
            const node = value.nodes[at]!;
            if (outcome.status === "fulfilled") return { node, status: "succeeded" as const, file: outcome.value };
            if (outcome.reason instanceof Skipped) {
              return {
                node,
                status: "skipped" as const,
                reason: outcome.reason.message,
                ...(outcome.reason.dependencies?.length ? { dependencies: outcome.reason.dependencies } : {}),
              };
            }
            return { node, status: "failed" as const, error: message(outcome.reason) };
          });
          const lines = results.map((entry) =>
            entry.status === "succeeded"
              ? `${entry.node}: ${entry.file}`
              : entry.status === "skipped"
                ? `${entry.node}: ${entry.reason}`
                : `${entry.node}: failed: ${entry.error}`,
          );
          if (settled.every((outcome) => outcome.status === "rejected")) throw new EngineError("failed", lines.join("\n"));
          return { text: lines.join("\n"), data: { board: boardId, results } };
        },
      }),
      defineEntry({
        name: "models",
        command: ["models"],
        summary: "List the models `omg gen` can use, and which one it uses by default",
        description:
          "Models come from plugins that provide them, your OhMyGame account when you are signed in (pictures included in your subscription), Codex Image while Codex is installed (gen.codex-image off hides it), and Antigravity Image while Antigravity CLI is installed (gen.antigravity-image off hides it). Use a name with `omg gen <media> --model <name>`, or make it the default: `omg project models <media> <name>` for this project, `omg config set gen.<media> <name>` for this computer. With neither, the first listed is the default.",
        risk: "read",
        scope: "global",
        positional: ["media"],
        input: Type.Object({
          media: Type.Optional(Type.Union(GEN_MEDIA.map((media) => Type.Literal(media)), { description: "Only this kind; all when left out" })),
          all: Type.Optional(Type.Boolean({ default: false, description: "Include models hidden in Settings" })),
        }),
        async run(value, context) {
          await userPathRead();
          const lists = [];
          const hidden = value.all ? readHiddenModels(home) : undefined;
          for (const media of value.media ? [value.media] : GEN_MEDIA) {
            const set = await chosenDefault(config, media, context.cwd);
            const off = isMediaOff(set?.name);
            const models = listed(media, Boolean(value.all)).map((model) => ({ ...model, node: nodeModel(model.name), default: !off && !!set && model.name === own(set.name), ...(hidden?.has(model.name) ? { hidden: true } : {}) }));
            if (!set && models.find((model) => !("hidden" in model))) models.find((model) => !("hidden" in model))!.default = true;
            // What it would be without the project's: for "this computer's" in a project's settings.
            const computerValue = config.get(`gen.${media}` as ConfigKey).value;
            const computer = isMediaOff(computerValue) ? MEDIA_OFF : set?.project ? (computerValue ?? models.find((model) => !("hidden" in model))?.name) : off ? MEDIA_OFF : models.find((model) => model.default)?.name;
            lists.push({
              media,
              models,
              ...(off ? { off: true } : {}),
              ...(set?.project ? { project: isMediaOff(set.name) ? MEDIA_OFF : set.name } : {}),
              ...(computer ? { computer: computer === MEDIA_OFF ? MEDIA_OFF : own(computer) } : {}),
            });
          }
          const describeModel = (model: Model & { default?: boolean }, project?: string) => {
            const parts: string[] = [];
            const ratios = choices(model.settings.aspectRatio);
            if (ratios?.length) parts.push(`ratios: ${ratios.join(", ")}`);
            const res = choices(model.settings.resolution);
            if (res?.length) parts.push(`res: ${res.join(", ")}`);
            const secs = numericChoices(model.settings.seconds) ?? choices(model.settings.seconds);
            if (secs?.length) {
              parts.push(`seconds: ${secs.join(", ")}`);
            } else {
              const secSchema = model.settings.seconds as { minimum?: number; maximum?: number } | undefined;
              if (secSchema && (secSchema.minimum !== undefined || secSchema.maximum !== undefined)) {
                parts.push(`seconds: ${secSchema.minimum ?? 1}-${secSchema.maximum ?? "?"}`);
              }
            }
            if (model.entry === "ohmygame_audio") {
              for (const key of ["format", "voice"]) {
                const options = choices(model.settings[key]);
                if (options?.length) parts.push(`${key}: ${options.join(", ")}`);
              }
            }
            if (model.maxImages === 0) parts.push("images: none");
            else if (typeof model.maxImages === "number") parts.push(`images: <=${model.maxImages}`);
            if (typeof model.maxVideos === "number" && model.maxVideos > 0) parts.push(`videos: <=${model.maxVideos}`);
            if (typeof model.maxAudios === "number" && model.maxAudios > 0) parts.push(`audios: <=${model.maxAudios}`);
            const caps = parts.length ? `  [${parts.join("; ")}]` : "";
            const labelPart = model.label ? `  ${model.label}${model.detail ? ` · ${model.detail}` : ""}` : model.detail ? `  ${model.detail}` : "";
            return `  ${model.name}${labelPart}${model.default ? (project ? "  (this project's default)" : "  (default)") : ""}${caps}`;
          };
          const text = lists
            .map(({ media, models, project, off }) =>
              [`${media}:${off ? ` (${project ? "off for this project" : "off"})` : ""}`, ...(models.length ? models.map((model) => describeModel(model, project)) : ["  none"])].join("\n"),
            )
            .join("\n");
          return { text, data: { media: lists, ...(codex() ? { codexImage: codexOn() } : {}), ...(antigravity() ? { antigravityImage: antigravityOn() } : {}) } };
        },
      }),
      defineEntry({
        name: "project_models",
        command: ["project", "models"],
        agents: false,
        summary: "Choose the models `omg gen` uses in this project",
        description: `A project's own default for a kind of media, over this computer's (gen.<media>), kept in ${PROJECT_FILE} so it goes with the project. \`omg project models image openai/gpt-image-2\` sets one, \`omg project models image off\` turns default generation off for this project, \`--clear\` goes back to this computer's (all kinds when no media is named), and with nothing given it lists them. --model on \`omg gen\` still wins.`,
        risk: "write",
        scope: "project",
        positional: ["media", "model"],
        input: Type.Object({
          media: Type.Optional(Type.Union(GEN_MEDIA.map((media) => Type.Literal(media)), { description: "The kind of media" })),
          model: Type.Optional(Type.String({ minLength: 1, description: "The model, as `omg models <media>` names it, or `off` to turn default generation off" })),
          clear: Type.Optional(Type.Boolean({ description: "Go back to this computer's default" })),
        }),
        async run(input, context) {
          await userPathRead();
          const root = await findProject(context.cwd ?? process.cwd());
          if (!root) throw new EngineError("not_found", "This folder isn't an OhMyGame project.", { next: "omg init" });
          if (input.model && !input.media) throw new EngineError("invalid_input", "Name the kind of media before the model: `omg project models image <model>`.");
          if (input.model && input.clear) throw new EngineError("invalid_input", "Give a model or --clear, not both.");
          if (input.model || input.clear) {
            // Checked before it's kept: a default that isn't a model (or `off`) fails every generation later.
            const name = input.model ? (isMediaOff(input.model) ? MEDIA_OFF : choose(catalog, listed(input.media!), input.media!, input.model, undefined).model) : undefined;
            await changeSettings(root, (settings) => {
              const gen = settings.gen && typeof settings.gen === "object" && !Array.isArray(settings.gen) ? { ...(settings.gen as Record<string, unknown>) } : {};
              for (const media of input.media ? [input.media] : GEN_MEDIA) delete gen[media];
              if (input.media && name) gen[input.media] = name;
              if (Object.keys(gen).length) settings.gen = gen;
              else delete settings.gen;
            });
            // Pages listing models (the canvas's) mark the default anew.
            publish("providers.changed", { project: root });
          }
          const chosen = await projectDefaults(root);
          const lines = GEN_MEDIA.map((media) => {
            const computerValue = config.get(`gen.${media}` as ConfigKey).value;
            const computer = isMediaOff(computerValue) ? MEDIA_OFF : (computerValue ?? listed(media)[0]?.name);
            return `${media}: ${chosen[media] ?? `this computer's${computer ? ` (${computer})` : ""}`}`;
          });
          return { text: lines.join("\n"), data: { root, models: chosen } };
        },
      }),
    );
    return {
      stop: async () => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.all(running), new Promise((resolve) => (timer = setTimeout(resolve, 5000)))]);
        clearTimeout(timer);
      },
    };
  };
}
