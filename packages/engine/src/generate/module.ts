// `omg gen <media>` and `omg models`: one way to generate, whoever does it. A model is an entry that `provides` the
// media (a plugin's, later the engine's own), named `<plugin>/<model>`; or, while it is set up, one of the old app's,
// named `<provider>/<id>` and run through the legacy bridge. `gen` picks the entry, and does --save-as and
// --transparent itself, so providers only make the file. See docs/plugins.zh-CN.md, 生成.
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { CallResult, EntryDescriptor } from "@omg/protocol";
import { Type, type Static } from "typebox";
import type { EntryCatalog } from "../catalog.ts";
import type { Config, ConfigKey } from "../config.ts";
import { defineEntry, type CallContext, type Cost, type Entry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import { cutoutFile, describeCutout, ON_MAGENTA } from "../image/module.ts";
import type { EngineModule } from "../module.ts";
import { codexFound, codexImageEntry, type CodexImageOptions } from "./codex-image.ts";
import { findProject, projectRoot } from "../project/module.ts";

export const GEN_MEDIA = ["image", "video", "3d", "audio"] as const;
export type GenMedia = (typeof GEN_MEDIA)[number];

/** The old app's tool for each kind; it goes with the bridge. */
const LEGACY: Record<GenMedia, string> = { image: "legacy_generate_image", video: "legacy_generate_video", "3d": "legacy_generate_3d_asset", audio: "legacy_generate_audio" };
const LEGACY_MODELS = "legacy_inspect_media_models";

export interface Model {
  /** What --model takes. */
  name: string;
  label?: string;
  description?: string;
  /** Who runs it: a plugin (or the engine) by its entry, or the old app. */
  via: "entry" | "legacy";
  /** The entry that runs it. */
  entry: string;
  aspectRatios?: string[];
  default?: boolean;
}

type Properties = Record<string, { enum?: unknown[]; const?: unknown; default?: unknown; description?: string; anyOf?: { const?: unknown }[] }>;
const propertiesOf = (descriptor: EntryDescriptor) => ((descriptor.input as { properties?: Properties }).properties ?? {}) as Properties;
const choices = (property: Properties[string] | undefined): string[] | undefined => {
  const values = property?.enum ?? property?.anyOf?.map((option) => option.const) ?? (property?.const === undefined ? undefined : [property.const]);
  return values?.every((value) => typeof value === "string") ? (values as string[]) : undefined;
};

/** The models entries that provide `media` offer: each value of their `model` enum, or the entry itself. */
export function entryModels(catalog: EntryCatalog, media: GenMedia): Model[] {
  return catalog
    .document()
    .entries.filter((entry) => entry.provides === media)
    .flatMap((entry) => {
      const properties = propertiesOf(entry);
      const owner = entry.command[0]!;
      const ids = choices(properties.model) ?? [entry.command.slice(1).join("-")];
      const aspectRatios = choices(properties.aspectRatio);
      return ids.map((id) => ({ name: `${owner}/${id}`, via: "entry" as const, entry: entry.name, ...(entry.summary ? { description: entry.summary } : {}), ...(aspectRatios ? { aspectRatios } : {}) }));
    });
}

interface LegacyList {
  effective?: { provider: string; id: string; name?: string } | null;
  models?: { provider: string; id: string; name?: string; aspectRatios?: string[]; aspectRatiosByResolution?: Record<string, string[]> }[];
}

/** The old app's models for `media`, its default first; none when it isn't set up or can't say here. */
async function legacyModels(catalog: EntryCatalog, media: GenMedia, context: CallContext): Promise<{ models: Model[]; problem?: string }> {
  const entry = catalog.get(LEGACY_MODELS);
  if (!entry || !catalog.get(LEGACY[media])) return { models: [] };
  try {
    const list = JSON.parse((await entry.run({ media, alternatives: true }, context)).text) as LegacyList;
    const all = [...(list.effective ? [list.effective] : []), ...(list.models ?? [])];
    const seen = new Set<string>();
    const models: Model[] = [];
    for (const model of all) {
      const name = `${model.provider}/${model.id}`;
      if (seen.has(name)) continue;
      seen.add(name);
      const detail = model as NonNullable<LegacyList["models"]>[number];
      const ratios = detail.aspectRatios ?? [...new Set(Object.values(detail.aspectRatiosByResolution ?? {}).flat())];
      models.push({ name, ...(model.name ? { label: model.name } : {}), via: "legacy", entry: LEGACY[media], ...(ratios.length ? { aspectRatios: ratios } : {}), ...(list.effective && model === list.effective ? { default: true } : {}) });
    }
    return { models };
  } catch (cause) {
    return { models: [], problem: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** Without a setting or the old app: Codex Image when there is a Codex, else the first. */
const preferred = (own: Model[], codex: boolean) => (codex ? own.find((model) => model.name === CODEX_IMAGE) : undefined) ?? own[0];
const CODEX_IMAGE = "codex/codex-image";

interface Choice {
  model: string;
  via: "entry" | "legacy";
  entry: Entry;
  /** The model id the entry's `model` input takes, when it has one. */
  id?: string;
}

/** Which entry runs `model` (or the default) for `media`. */
function choose(catalog: EntryCatalog, config: Config, media: GenMedia, model: string | undefined, codex: boolean): Choice {
  const asked = model ?? config.get(`gen.${media}` as ConfigKey).value;
  const own = entryModels(catalog, media);
  const legacy = catalog.get(LEGACY[media]);
  const pick = (found: Model): Choice => {
    const entry = catalog.get(found.entry)!;
    const id = choices(propertiesOf(entry.descriptor).model) ? found.name.slice(found.name.indexOf("/") + 1) : undefined;
    return { model: found.name, via: "entry", entry, ...(id ? { id } : {}) };
  };
  if (asked) {
    const found = own.find((candidate) => candidate.name === asked);
    if (found) return pick(found);
    // The old app's names are its provider and id; it says itself whether it knows them.
    if (legacy && asked.includes("/")) return { model: asked, via: "legacy", entry: legacy };
    const names = own.map((candidate) => candidate.name);
    throw new EngineError("not_found", `No ${media} model ${asked}${model ? "" : ` (set as gen.${media})`}.${names.length ? ` Models: ${names.join(", ")}.` : ""}`, { next: `omg models ${media}` });
  }
  // The old app's default while it is set up: what people chose there.
  if (legacy) return { model: "", via: "legacy", entry: legacy };
  const first = preferred(own, codex);
  if (first) return pick(first);
  throw new EngineError("unavailable", `Nothing here makes ${media === "3d" ? "3D models" : media} yet. A plugin that provides ${media} adds its models.`, { next: "omg plugin add <folder | owner/repo>" });
}

const input = (media: GenMedia) =>
  Type.Object({
    prompt: media === "3d" ? Type.Optional(Type.String({ minLength: 1, description: "What to make" })) : Type.String({ minLength: 1, description: "What to make" }),
    model: Type.Optional(Type.String({ minLength: 1, description: `The model, as \`omg models ${media}\` names it; the default when left out` })),
    ...(media === "image" || media === "video" ? { aspectRatio: Type.Optional(Type.String({ minLength: 1, description: "Width to height, e.g. 16:9, if the model takes one" })) } : {}),
    ...(media !== "audio" ? { resolution: Type.Optional(Type.String({ minLength: 1, description: "e.g. 1K or 720p, if the model takes one" })) } : {}),
    ...(media === "video" || media === "audio" ? { seconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "How long, if the model takes it" })) } : {}),
    ...(media === "audio" ? { kind: Type.Optional(Type.Union([Type.Literal("speech"), Type.Literal("sound-effect"), Type.Literal("music")], { description: "Picks the default model for it" })) } : {}),
    images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Reference pictures in the project" })),
    options: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The model's own inputs, beyond these, as `omg models` and the model's command list them" })),
    saveAs: Type.Optional(Type.String({ minLength: 1, description: "Also copy the result to this path in the project, e.g. assets/player.png" })),
    ...(media === "image" ? { transparent: Type.Boolean({ default: false, description: "Draw on a plain magenta background and remove it on this computer, for a sprite with transparency" }) } : {}),
  });
type GenInput = Static<ReturnType<typeof input>> & { aspectRatio?: string; resolution?: string; seconds?: number; kind?: string; transparent?: boolean };

/** What the old app's tool takes, from `gen`'s input. */
function legacyInput(media: GenMedia, model: string, value: GenInput): Record<string, unknown> {
  const ref = model ? { provider: model.slice(0, model.indexOf("/")), id: model.slice(model.indexOf("/") + 1) } : undefined;
  const images = value.images ?? [];
  const common = { ...(value.prompt ? { prompt: value.prompt } : {}), ...(value.saveAs ? { saveAs: value.saveAs } : {}) };
  const given = <T>(key: string, item: T | undefined) => (item === undefined ? {} : { [key]: item });
  const shaped =
    media === "image"
      ? { ...given("imageModel", ref), ...given("aspectRatio", value.aspectRatio), ...given("resolution", value.resolution), ...(images.length ? { imagePaths: images } : {}), ...(value.transparent ? { transparent: true } : {}) }
      : media === "video"
        ? { ...given("model", ref), ...given("aspectRatio", value.aspectRatio), ...given("resolution", value.resolution), ...given("duration", value.seconds === undefined ? undefined : Math.round(value.seconds)), ...given("imagePath", images[0]) }
        : media === "3d"
          ? { ...given("model", ref), operation: images.length ? "image" : "text", ...(images.length === 1 ? { imagePath: images[0] } : images.length ? { imagePaths: images } : {}) }
          : { ...given("model", ref), ...given("kind", value.kind), ...given("durationSeconds", value.seconds) };
  return { ...common, ...shaped, ...value.options };
}

/** What the entry takes, from `gen`'s input; says which asked-for setting the model has no place for. */
function entryInput(choice: Choice, value: GenInput): Record<string, unknown> {
  const properties = propertiesOf(choice.entry.descriptor);
  const asked: Record<string, unknown> = { prompt: value.prompt, aspectRatio: value.aspectRatio, resolution: value.resolution, seconds: value.seconds, images: value.images };
  const result: Record<string, unknown> = choice.id ? { model: choice.id } : {};
  for (const [key, item] of Object.entries(asked)) {
    if (item === undefined) continue;
    if (!(key in properties)) throw new EngineError("invalid_input", `${choice.model} takes no ${key === "aspectRatio" ? "aspect ratio" : key}.`, { next: `omg ${choice.entry.descriptor.command.join(" ")} --help` });
    result[key] = item;
  }
  if (value.transparent && typeof result.prompt === "string") result.prompt = `${result.prompt.trim().replace(/[.\s]*$/, ".")} ${ON_MAGENTA}`;
  return { ...result, ...value.options };
}

/** Copies `source` to `saveAs` in the project, keeping its real extension. */
async function copyInto(source: string, saveAs: string, cwd: string, root: string): Promise<string> {
  let target = path.resolve(cwd, saveAs);
  if (!target.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `--save-as must be inside the project (${root}); the result is at ${path.relative(cwd, source)}.`);
  const extension = path.extname(source);
  const named = path.extname(target);
  if (named.toLowerCase() !== extension.toLowerCase()) target = `${target.slice(0, target.length - named.length)}${extension}`;
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  return target;
}

/** --save-as and --transparent for an entry's result: the first file is what it made. Never fails a paid call. */
async function finish(result: CallResult, value: GenInput, context: CallContext): Promise<CallResult> {
  const made = result.files?.[0];
  if (!value.saveAs && !value.transparent) return result;
  const cwd = context.cwd ?? process.cwd();
  if (!made) return { ...result, text: `${result.text}\nThe model named no file, so ${value.transparent ? "the background was not removed" : `nothing was copied to ${value.saveAs}`}.` };
  const root = await projectRoot(cwd);
  const lines = [result.text];
  const files = [...(result.files ?? [])];
  if (value.transparent) {
    const target = value.saveAs ? path.resolve(cwd, value.saveAs) : path.join(path.dirname(made), `${path.basename(made, path.extname(made))}-cutout.png`);
    if (!target.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `--save-as must be inside the project (${root}); the result is at ${path.relative(cwd, made)}.`);
    try {
      const done = await cutoutFile(made, target);
      lines.push(describeCutout(done, cwd));
      files.push(done.file);
      return { ...result, text: lines.join("\n"), files };
    } catch (cause) {
      lines.push(`The background was not removed: ${cause instanceof Error ? cause.message : String(cause)}`);
      if (!value.saveAs) return { ...result, text: lines.join("\n") };
    }
  }
  const copy = await copyInto(made, value.saveAs!, cwd, root);
  const note = path.extname(copy) !== path.extname(path.resolve(cwd, value.saveAs!)) ? ` (the file is ${path.extname(made)})` : "";
  lines.push(`Copied to ${path.relative(cwd, copy)}${note}.`);
  files.push(copy);
  return { ...result, text: lines.join("\n"), files };
}

const MEDIA_WORD: Record<GenMedia, string> = { image: "an image", video: "a video", "3d": "a 3D model", audio: "a sound, music or speech" };

export interface GenerateOptions {
  /** How Codex Image runs Codex (tests use a fake one). */
  codex?: CodexImageOptions;
}

export function generateModule(options: GenerateOptions = {}): EngineModule {
  return ({ catalog, config }) => {
    const codex = codexFound(options.codex ?? {});
    const prepare = (media: GenMedia, value: GenInput) => {
      const choice = choose(catalog, config, media, value.model, codex);
      const call = choice.via === "legacy" ? legacyInput(media, choice.model, value) : entryInput(choice, value);
      catalog.validate(choice.entry, call);
      return { choice, call };
    };
    catalog.register(
      codexImageEntry(options.codex),
      ...GEN_MEDIA.map((media) =>
        defineEntry({
          name: `gen_${media}`,
          command: ["gen", media],
          summary: `Make ${MEDIA_WORD[media]} with a model, into the project`,
          description: `Runs the model --model names (\`omg models ${media}\` lists them), or the default: the gen.${media} setting, else the one set in the OhMyGame app. The file goes in the project; --save-as also copies it where the game wants it.${media === "image" ? " --transparent removes a plain background on this computer, for sprites." : ""} Settings the model doesn't take are refused, not ignored; --options passes its own.`,
          risk: "paid",
          scope: "project",
          positional: ["prompt"],
          input: input(media),
          async cost(value, context) {
            const { choice, call } = prepare(media, value as GenInput);
            if (choice.via === "legacy") return choice.entry.cost?.(call, context);
            if (choice.entry.cost) return choice.entry.cost(call, context);
            const owner = choice.model.slice(0, choice.model.indexOf("/"));
            return { model: choice.model, free: false, note: `The ${owner} plugin runs it on your ${owner} account; OhMyGame doesn't know the price.` } satisfies Cost;
          },
          async run(value, context) {
            const { choice, call } = prepare(media, value as GenInput);
            const result = await choice.entry.run(call, context);
            if (choice.via === "legacy") return result;
            return finish({ ...result, data: { ...(result.data as object | undefined), model: choice.model } }, value as GenInput, context);
          },
        }),
      ),
      defineEntry({
        name: "models",
        command: ["models"],
        summary: "List the models `omg gen` can use, and which one it uses by default",
        description: "Models come from plugins that provide them and, while it is set up, the OhMyGame app. Use a name with `omg gen <media> --model <name>`, or make it the default with `omg config set gen.<media> <name>`.",
        risk: "read",
        scope: "global",
        positional: ["media"],
        input: Type.Object({
          media: Type.Optional(Type.Union(GEN_MEDIA.map((media) => Type.Literal(media)), { description: "Only this kind; all when left out" })),
        }),
        async run(value, context) {
          const lists = [];
          // The old app knows its models per project.
          const inProject = !!context.cwd && !!(await findProject(context.cwd));
          for (const media of value.media ? [value.media] : GEN_MEDIA) {
            const own = entryModels(catalog, media);
            const legacy = inProject ? await legacyModels(catalog, media, context) : { models: [] as Model[], ...(catalog.get(LEGACY[media]) ? { problem: "The OhMyGame app's models show in a project folder." } : {}) };
            const configured = config.get(`gen.${media}` as ConfigKey).value;
            const models = [...own, ...legacy.models.filter((model) => !own.some((item) => item.name === model.name))].map((model) => ({ ...model, default: configured ? model.name === configured : !!model.default }));
            const first = !configured && !models.some((model) => model.default) && !catalog.get(LEGACY[media]) ? preferred(models, codex) : undefined;
            if (first) first.default = true;
            lists.push({ media, models, ...(legacy.problem ? { problem: legacy.problem } : {}) });
          }
          const text = lists
            .map(({ media, models, problem }) =>
              [
                `${media}:`,
                ...(models.length ? models.map((model) => `  ${model.name}${model.label ? `  ${model.label}` : ""}${model.via === "legacy" ? "  (OhMyGame app)" : ""}${model.default ? "  (default)" : ""}`) : ["  none"]),
                ...(problem ? [`  ${problem}`] : []),
              ].join("\n"),
            )
            .join("\n");
          return { text, data: { media: lists } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
