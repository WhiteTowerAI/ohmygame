import { MODEL_3D_MIN_POLYCOUNT, type Model3DGenerationConfig, type Model3DModel, type Model3DModelRef, type Model3DOperation, type Run3DToolRequest } from "./contracts.js";
import { MODEL3D_CONNECTION_ID, remeshPolycount, remeshPolycountFor } from "./model3d-operations.js";
import { BUILTIN_CLOUD_CATALOG, cloudModelId } from "./cloud-models.js";
import { model3DModel } from "./custom-models.js";
import { isNative3DProvider, MODEL_3D_PRESETS, NATIVE_3D_PROVIDER_NAMES, type Native3DProviderId } from "./model3d-presets.js";

export const DEFAULT_IMAGE_NODE_CONFIG = { resolution: "1K", aspectRatio: "1:1" } as const;
export const DEFAULT_VIDEO_NODE_CONFIG = { resolution: "720p", aspectRatio: "adaptive", duration: 6 } as const;

/** Built-in 3D models. Custom providers add their saved definitions at runtime. */
export const MODEL_3D_MODELS: readonly Model3DModel[] = [
  ...Object.entries(MODEL_3D_PRESETS).flatMap(([provider, models]) => models.map((model) => model3DModel(provider, NATIVE_3D_PROVIDER_NAMES[provider as Native3DProviderId], model))),
  ...BUILTIN_CLOUD_CATALOG.models.filter((model) => model.capability === "3d").map((model) => ({ ...model, providerName: "Hyper3D", maxReferenceImages: model.maxReferenceImages!, polycount: model.polycount! })),
];

export const DEFAULT_MODEL_3D = MODEL_3D_MODELS.find((model) => model.provider === "meshy")!;
export const MODEL_3D_MAX_REFERENCE_IMAGES = Math.max(...MODEL_3D_MODELS.map((model) => model.maxReferenceImages));
export const MODEL_3D_MAX_POLYCOUNT = Math.max(...MODEL_3D_MODELS.map((model) => model.polycount.max));

/** The known 3D model a request or node names, or the default when it names none. Unknown models return undefined. */
export function resolveModel3D(model: unknown, models: readonly Model3DModel[] = MODEL_3D_MODELS): Model3DModel | undefined {
  if (model === undefined) return models[0];
  if (!model || typeof model !== "object") return undefined;
  const { provider, id } = model as Record<string, unknown>;
  if (typeof provider !== "string" || typeof id !== "string") return undefined;
  const canonicalId = cloudModelId(provider, id);
  return models.find((candidate) => candidate.provider === provider && candidate.id === id)
    ?? (canonicalId !== id ? models.find((candidate) => candidate.provider === provider && candidate.id === canonicalId) : undefined);
}

/** Older boards name a geometry version where processing now selects its native connection. */
export function resolveModel3DConnection(ref: Model3DModelRef | undefined, models: readonly Model3DModel[]): Model3DModel | undefined {
  if (!ref) return models[0];
  if (typeof ref.provider !== "string" || typeof ref.id !== "string") return undefined;
  return models.find((model) => model.provider === ref.provider && model.id === ref.id)
    ?? (isNative3DProvider(ref.provider) ? models.find((model) => model.provider === ref.provider && model.id === MODEL3D_CONNECTION_ID) : undefined);
}

/** Meshy rejects animation requests with more library actions than this; larger sets are split across requests. */
export const ANIMATION_ACTIONS_PER_REQUEST = 10;
/** Every request reuses one rig and the results are merged into a single GLB, so this only bounds spend per run. */
export const MAX_ANIMATION_ACTIONS = 30;
export const DEFAULT_CHARACTER_HEIGHT_METERS = 1.7;
/** A game-ready starter set from Meshy's library: Idle, Casual Walk, Run Fast, Regular Jump, Attack, Hit Reaction, Dead. */
export const DEFAULT_ANIMATION_ACTION_IDS: readonly number[] = [0, 30, 16, 466, 4, 178, 8];

export const DEFAULT_MODEL_3D_CONFIG: Model3DGenerationConfig = {
  targetPolycount: DEFAULT_MODEL_3D.polycount.default,
  texture: true,
  pbr: false,
};

export function normalizeModel3DConfig(value: Partial<Model3DGenerationConfig> | undefined, model?: Model3DModel, operation: Model3DOperation = "image"): Model3DGenerationConfig {
  const texture = model?.supportsTexture === false ? false : value?.texture ?? model?.defaults?.texture ?? DEFAULT_MODEL_3D_CONFIG.texture;
  const selected = model ?? resolveModel3D(value?.model);
  const protocol = selected?.protocol ?? (value?.model?.id === MODEL3D_CONNECTION_ID && isNative3DProvider(value.model.provider) ? value.model.provider : undefined);
  const unknownRange = { min: MODEL_3D_MIN_POLYCOUNT, max: MODEL_3D_MAX_POLYCOUNT, default: DEFAULT_MODEL_3D.polycount.default };
  const polycount = operation === "remesh"
    ? selected ? remeshPolycountFor(selected) : protocol ? remeshPolycount(protocol) : value?.model ? unknownRange : remeshPolycount()
    : selected?.polycount ?? (value?.model ? unknownRange : DEFAULT_MODEL_3D.polycount);
  const targetPolycount = value?.targetPolycount;
  return {
    ...(value?.model ? { model: value.model } : {}),
    targetPolycount: Number.isInteger(targetPolycount) && targetPolycount! >= polycount.min && targetPolycount! <= polycount.max ? targetPolycount! : polycount.default,
    texture,
    pbr: texture && model?.supportsPbr !== false ? value?.pbr ?? model?.defaults?.pbr ?? DEFAULT_MODEL_3D_CONFIG.pbr : false,
  };
}

/** A 3D request's settings; its reference images are read in separately. */
export function buildModel3DToolRequest(configValue: Partial<Model3DGenerationConfig>, operation: Model3DOperation = "image"): Omit<Run3DToolRequest, "images"> {
  const config = normalizeModel3DConfig(configValue, undefined, operation);
  return {
    ...(config.model ? { model: config.model } : {}),
    targetPolycount: config.targetPolycount,
    texture: config.texture,
    pbr: config.pbr,
  };
}
