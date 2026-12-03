import { type AudioGenerationRequest, type AudioKind, type AudioModel, type AudioModelCatalog } from "../shared/audio.js";
import type { ImageAspectRatio, ImageModel, ImageResolution, MediaModelUsage, Model3DAnimationAction, Model3DModel, Model3DOperation, Model3DOptions, ModelRef, ProjectState, VideoModel } from "../shared/contracts.js";
import { remeshPolycountFor } from "../shared/model3d-operations.js";
import { ignoredAudioOptions, selectAudioModel } from "./audio-generation.js";
import { ignoredImageOptions, imageDimensionSupport, sameModel, type MediaRequests } from "./media-requests.js";

type Models = {
  image: ImageModel;
  audio: AudioModel;
  video: VideoModel;
};
type MediaKind = keyof Models;
type ProjectDefaults = ProjectState["mediaModelDefaults"];

export const MEDIA_MODEL_QUERY = "inspect_media_models";

const OFF_NAMES: Record<MediaModelUsage, string> = { image: "images", video: "videos", "3d": "3D models", speech: "speech", "sound-effect": "sound effects", music: "music" };
/** Why the agent may not generate a kind, and what to do instead. */
export function generationOffMessage(usage: MediaModelUsage): string {
  return `Generating ${OFF_NAMES[usage]} is turned off in this project's settings, so nothing was generated. Don't retry or switch models: use files already in the project, asset_search when available, or placeholders made in code, and tell the user it is off.`;
}
const PAGE_SIZE = 12;
const ACTION_PAGE_SIZE = 60;

/** 3D models as generation selects them: by operation, and an animation provider's library of moves. */
export type Models3D = {
  /** Connected models that run the operation. */
  models(operation: Model3DOperation): Promise<Model3DModel[]>;
  /** What a request naming this model, or none, runs on: its selection and the connected model that selection resolves to. */
  resolve(operation: Model3DOperation, model?: ModelRef): Promise<{ ref?: ModelRef; model?: Model3DModel }>;
  actions(model: ModelRef | undefined, options: Model3DOptions | undefined, signal?: AbortSignal): Promise<Model3DAnimationAction[]>;
};

function mediaModelRef(model: ModelRef): ModelRef {
  return { provider: model.provider, id: model.id };
}

function matchingModel<T extends ModelRef>(models: readonly T[], ref: ModelRef): T | undefined {
  return models.find((model) => sameModel(model, ref));
}

function imageOptions(model: ImageModel) {
  const dimensions = imageDimensionSupport(model);
  const options: Partial<Record<ImageResolution, ImageAspectRatio[]>> = {};
  for (const { resolution, aspectRatio } of model.generationOptions) {
    const ratios = options[resolution] ??= [];
    if (!ratios.includes(aspectRatio)) ratios.push(aspectRatio);
  }
  return {
    acceptsResolution: dimensions.resolution,
    acceptsAspectRatio: dimensions.aspectRatio,
    ...(dimensions.resolution && dimensions.aspectRatio ? { aspectRatiosByResolution: options }
      : dimensions.resolution ? { resolutions: Object.keys(options) }
      : dimensions.aspectRatio ? { aspectRatios: [...new Set(Object.values(options).flat())] } : {}),
  };
}

function describe3DModel(model: Model3DModel, operation: Model3DOperation) {
  const { min, max, default: fallback } = operation === "remesh" ? remeshPolycountFor(model) : model.polycount;
  return {
    ...mediaModelRef(model), name: model.name.slice(0, 100), operations: model.operations ?? ["image"],
    ...(operation === "image" ? { maxReferenceImages: model.maxReferenceImages, ...(model.referenceImageLabels ? { referenceImageLabels: model.referenceImageLabels } : {}) } : {}),
    // Retexturing keeps the source's geometry, so only generating and remeshing take a face count.
    ...(operation === "animate" ? {} : {
      ...(operation === "retexture" ? {} : { polycount: { min, max, default: fallback } }),
      supportsTexture: model.supportsTexture !== false, supportsPbr: model.supportsTexture !== false && model.supportsPbr !== false,
      ...(model.defaults ? { defaults: model.defaults } : {}),
    }),
  };
}

function describeModel(model: Models[MediaKind], audioCatalog?: AudioModelCatalog) {
  const identity = { ...mediaModelRef(model), name: model.name.slice(0, 100) };
  if ("generationOptions" in model) return {
    ...identity, ...imageOptions(model),
    supportsReferenceImage: model.supportsReferenceImage,
    ...(model.minReferenceImages ? { minReferenceImages: model.minReferenceImages } : {}),
    ...(model.referenceImageLabels ? { referenceImageLabels: model.referenceImageLabels } : {}),
    // Settings of its own, passed as params by key; a select's value is what it sends.
    ...(model.params?.length ? { params: model.params.map(({ key, type, title, description, default: fallback, options, minimum, maximum }) => ({
      key, type, title, ...(description ? { description } : {}), ...(fallback !== undefined ? { default: fallback } : {}),
      ...(options ? { options: options.map((option) => option.value) } : {}), ...(minimum !== undefined ? { minimum } : {}), ...(maximum !== undefined ? { maximum } : {}),
    })) } : {}),
  };
  if ("durations" in model) return {
    ...identity,
    resolutions: model.resolutions, aspectRatios: model.aspectRatios, durationsSeconds: model.durations,
    maxImageReferences: model.maxImageReferences, imageReferenceMode: model.imageReferenceMode,
    imageAspectRatios: model.imageAspectRatios, frameAspectRatios: model.frameAspectRatios,
  };
  const caps = model.capabilities;
  const provider = audioCatalog?.providers.find((item) => item.provider === model.provider);
  return {
    ...identity,
    produces: caps.produces, readsText: !!caps.readsText,
    formats: caps.formats, sampleRates: caps.sampleRates, sampleRatesByFormat: caps.sampleRatesByFormat,
    requiresVoice: !!caps.requiresVoice, hasDefaultVoice: !!provider?.defaultVoiceId, listsVoices: !!provider?.listsVoices,
    speedPercentRange: caps.readsText ? caps.speedRange ?? [-50, 100] : undefined,
    supportsPitch: !!caps.supportsPitch, supportsVolume: !!caps.supportsVolume, supportsStyle: !!caps.supportsStyle,
    supportsSSML: !!caps.supportsSSML, supportsSpeechOptions: !!caps.supportsSpeechOptions,
    supportsLoop: !!caps.supportsLoop, supportsInstrumental: !!caps.supportsInstrumental,
    minDurationSeconds: caps.minDurationSeconds, maxDurationSeconds: caps.maxDurationSeconds, maxTextCharacters: caps.maxTextCharacters,
  };
}

type Selection<T extends ModelRef> = { models: T[]; effective?: T; unavailable?: ModelRef; audioCatalog?: AudioModelCatalog };
/** Reports what generation would use: image and video selection come from the same `MediaRequests` generation resolves through. */
export class AgentMediaModels {
  constructor(
    private readonly requests: MediaRequests,
    private readonly audio: (() => Promise<AudioModelCatalog>) | undefined,
    private readonly defaults: () => ProjectDefaults,
    private readonly models3D?: Models3D,
    private readonly off: (usage: MediaModelUsage) => boolean = () => false,
    /** A saved reference to a vendor that is now a plugin, as generation maps it. */
    private readonly migrateAudio: (model: ModelRef | undefined, kind: AudioKind | undefined) => ModelRef | undefined = (model) => model,
  ) {}

  /** Whether the person turned this kind off for the agent. */
  generationOff(usage: MediaModelUsage): boolean { return this.off(usage); }

  /**
   * Refuses the agent a kind the person turned off. Audio is checked on the model it would run on: the
   * kind asked for when that model makes it, otherwise every kind the model makes.
   */
  async assertOn(usage: MediaModelUsage | { model?: ModelRef; kind?: AudioKind }): Promise<void> {
    if (typeof usage === "string") {
      if (this.off(usage)) throw new Error(generationOffMessage(usage));
      return;
    }
    const catalog = await this.audio?.();
    const model = catalog && selectAudioModel(catalog, this.migrateAudio(usage.model, usage.kind), usage.kind, this.defaults());
    const produces = model?.capabilities.produces ?? [usage.kind ?? "speech"];
    const kinds = usage.kind && produces.includes(usage.kind) ? [usage.kind] : produces;
    const blocked = kinds.find((kind) => this.off(kind));
    if (blocked) throw new Error(`${generationOffMessage(blocked)}${kinds.length > 1 ? " To make another kind this model makes, set kind." : ""}`);
  }

  async #selection<K extends MediaKind>(media: K, kind?: AudioKind, signal?: AbortSignal): Promise<Selection<Models[K]>>;
  async #selection(media: MediaKind, kind?: AudioKind, signal?: AbortSignal): Promise<Selection<Models[MediaKind]>> {
    const defaults = this.defaults();
    if (media === "audio") {
      const audioCatalog = await this.audio?.();
      if (!audioCatalog) return { models: [] };
      return {
        audioCatalog,
        models: audioCatalog.models.filter((model) => kind ? model.capabilities.produces.includes(kind) : model.capabilities.produces.length > 0),
        effective: selectAudioModel(audioCatalog, undefined, kind, defaults),
      };
    }
    const { models, ref, model } = await this.requests.effective(media, defaults?.[media], signal);
    return { models, effective: model, unavailable: model ? undefined : ref };
  }

  async inspect(media: MediaKind, options: { kind?: AudioKind; search?: string; model?: ModelRef; alternatives?: boolean; offset?: number }, signal?: AbortSignal) {
    const usage = media === "audio" ? options.kind ?? "speech" : media;
    if (this.off(usage)) return { effective: null, generationOff: true, note: generationOffMessage(usage) };
    const { models, effective, unavailable, audioCatalog } = await this.#selection(media, options.kind, signal);
    const model = options.model && matchingModel(models, options.model);
    const search = options.search?.trim().toLowerCase();
    const list = options.alternatives || Boolean(search) || options.offset !== undefined;
    const offset = options.offset ?? 0;
    const matches = list ? models.filter((candidate) =>
      !search || [candidate.name, candidate.id, candidate.provider, candidate.providerName].some((value) => value.toLowerCase().includes(search))) : [];
    return {
      effective: effective ? describeModel(effective, audioCatalog) : unavailable ? { ...mediaModelRef(unavailable), unavailable: true } : null,
      ...(options.model ? { model: model ? describeModel(model, audioCatalog) : null } : {}),
      ...(list ? {
        models: matches.slice(offset, offset + PAGE_SIZE).map((candidate) => describeModel(candidate, audioCatalog)),
        ...(matches.length > offset + PAGE_SIZE ? { nextOffset: offset + PAGE_SIZE } : {}),
      } : {}),
    };
  }

  /** The 3D model an operation uses and its limits; for animation, also the moves its library offers for a rig. */
  async inspect3D(operation: Model3DOperation, options: { model?: ModelRef; alternatives?: boolean; rig?: Model3DOptions; search?: string; offset?: number }, signal?: AbortSignal) {
    if (this.off("3d")) return { effective: null, generationOff: true, note: generationOffMessage("3d") };
    if (!this.models3D) throw new Error("3D models can't be inspected here");
    const describe = ({ ref, model }: { ref?: ModelRef; model?: Model3DModel }) =>
      model ? describe3DModel(model, operation) : ref ? { ...mediaModelRef(ref), unavailable: true } : null;
    const [models, effective, named] = await Promise.all([
      this.models3D.models(operation), this.models3D.resolve(operation), options.model && this.models3D.resolve(operation, options.model),
    ]);
    // For animation, search finds moves; for 3D, models.
    const search = options.search?.trim().toLowerCase(), offset = options.offset ?? 0;
    const matches = operation !== "animate" && (options.alternatives || search || options.offset !== undefined)
      ? models.filter((model) => !search || [model.name, model.id, model.provider, model.providerName].some((value) => value.toLowerCase().includes(search)))
      : undefined;
    const result = {
      effective: describe(effective),
      ...(named ? { model: describe(named) } : {}),
      ...(matches ? {
        models: matches.slice(offset, offset + PAGE_SIZE).map((model) => describe3DModel(model, operation)),
        ...(matches.length > offset + PAGE_SIZE ? { nextOffset: offset + PAGE_SIZE } : {}),
      } : operation === "animate" && options.alternatives ? { models: models.slice(0, PAGE_SIZE).map((model) => describe3DModel(model, operation)) } : {}),
    };
    // Moves belong to the provider and rig version, so they are listed for the ones the call names, once one is connected.
    if (operation !== "animate" || !(named ?? effective).model) return result;
    const library = await this.models3D.actions(options.model, options.rig, signal);
    const moves = search ? library.filter((action) => [action.name, action.category, action.subCategory].some((value) => value?.toLowerCase().includes(search))) : library;
    return {
      ...result, actionCount: moves.length,
      actions: moves.slice(offset, offset + ACTION_PAGE_SIZE).map(({ id, name, category }) => ({ id, name, ...(category ? { category } : {}) })),
      ...(moves.length > offset + ACTION_PAGE_SIZE ? { nextOffset: offset + ACTION_PAGE_SIZE } : {}),
    };
  }

  /** Every connected model of a kind, described as `inspect` does, and the one a request without a model uses. */
  async list(media: "image" | "audio", kind?: AudioKind, signal?: AbortSignal) {
    const { models, effective, audioCatalog } = await this.#selection(media, kind, signal);
    return {
      ...(effective ? { default: mediaModelRef(effective) } : {}),
      models: models.map((model) => describeModel(model, audioCatalog)),
    };
  }

  /** Options the model a request resolves to won't apply, found the way generation selects it. Empty when it can't tell. */
  async ignored(media: "image", request: { imageModel?: ModelRef; size?: unknown; resolution?: unknown; aspectRatio?: unknown }, signal?: AbortSignal): Promise<string[]>;
  async ignored(media: "audio", request: AudioGenerationRequest, signal?: AbortSignal): Promise<string[]>;
  async ignored(media: "image" | "audio", request: object, signal?: AbortSignal): Promise<string[]> {
    if (media === "audio") {
      const catalog = await this.audio?.();
      const audio = request as AudioGenerationRequest;
      const model = catalog && selectAudioModel(catalog, audio.model, audio.kind, this.defaults());
      return model ? ignoredAudioOptions(model, audio) : [];
    }
    const image = request as { imageModel?: ModelRef; size?: unknown; resolution?: unknown; aspectRatio?: unknown };
    if (image.size === undefined && image.resolution === undefined && image.aspectRatio === undefined) return [];
    const { models, model: effective } = await this.requests.effective("image", this.defaults()?.image, signal);
    const model = image.imageModel ? matchingModel(models, image.imageModel) : effective;
    return model ? ignoredImageOptions(model, image) : [];
  }
}
