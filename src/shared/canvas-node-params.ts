import { AUDIO_SETTING_KEYS, audioSettings } from "./audio.js";
import type { AudioNodeParams, ImageModelParams, ImageNodeParams, Model3DOptions } from "./contracts.js";

// A generation or text node keeps what it asks its model for in `data.params`:
// the settings every model of its kind has, and an image model's own.

/** The settings an image node has for every model, which an image model can't use as names for its own. */
export const IMAGE_NODE_PARAM_NAMES: readonly string[] = ["resolution", "aspectRatio"];
/** The 3D options a 3D node keeps among its params, which the provider gets as `options`. */
const MODEL_3D_OPTION_KEYS: readonly string[] = ["pose", "textureModel", "textureQuality", "rigModel", "rigType", "animateInPlace"];

/** An image node's settings for its model alone. */
export function imageModelParams(params: ImageNodeParams): ImageModelParams {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !IMAGE_NODE_PARAM_NAMES.includes(key)));
}

/** An audio node's settings, from the fields the editor keeps them in. */
export function audioNodeParams(data: AudioNodeParams): AudioNodeParams {
  return {
    ...audioSettings(data),
    ...(data.durationSeconds !== undefined ? { durationSeconds: data.durationSeconds } : {}),
    ...(data.loop !== undefined ? { loop: data.loop } : {}),
    ...(data.instrumental !== undefined ? { instrumental: data.instrumental } : {}),
  };
}

/** A 3D node's options, in the order it keeps them, or nothing when it has none. */
export function model3DOptions(params: Model3DOptions): Model3DOptions | undefined {
  const entries = Object.entries(params).filter(([key]) => MODEL_3D_OPTION_KEYS.includes(key));
  return entries.length ? Object.fromEntries(entries) as Model3DOptions : undefined;
}

// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Settings saved at the top of a node's data before
// they moved into `params`. Each list is in the order they move, so a node asks its model for the same request.
const LEGACY_PARAMS: Readonly<Record<string, readonly string[]>> = {
  text: ["reasoningLevel", "nativeReasoningLevel"],
  image: ["resolution", "aspectRatio", "modelParams"],
  video: ["resolution", "aspectRatio", "duration"],
  audio: [...AUDIO_SETTING_KEYS, "durationSeconds", "loop", "instrumental"],
  "model-3d": ["targetPolycount", "texture", "pbr", "options"],
  "animate-3d": ["heightMeters", "options"],
};
/** Keys whose object value spreads into params rather than keeping its name. */
const SPREAD = new Set(["modelParams", "options"]);

type NodeRecord = { id?: unknown; type: string; data: Record<string, unknown> };
const legacy = (node: unknown): node is NodeRecord => {
  const { type, data } = (node ?? {}) as { type?: unknown; data?: unknown };
  return typeof type === "string" && Boolean(data && typeof data === "object" && LEGACY_PARAMS[type]?.some((key) => key in data));
};

/** Moves settings a node kept at the top of its data into `params`; the ids of the nodes it moved them for. */
export function migrateNodeParams<T>(value: T): { value: T; migrated: string[] } {
  const nodes = value && typeof value === "object" ? (value as { nodes?: unknown }).nodes : undefined;
  if (!Array.isArray(nodes) || !nodes.some(legacy)) return { value, migrated: [] };
  const migrated: string[] = [];
  return {
    value: { ...value, nodes: nodes.map((node: unknown) => {
      if (!legacy(node)) return node;
      migrated.push(String(node.id));
      const data = { ...node.data }, moved: Record<string, unknown> = {};
      for (const key of LEGACY_PARAMS[node.type]!) {
        if (!(key in data)) continue;
        const setting = data[key];
        if (!SPREAD.has(key)) moved[key] = setting;
        // A setting of the node's kind keeps its value; a model's own of the same name can't replace it.
        else if (setting && typeof setting === "object" && !Array.isArray(setting)) for (const [name, value] of Object.entries(setting)) { if (!(name in moved)) moved[name] = value; }
        // A malformed value stays where it was, so the board is still refused rather than losing it.
        else continue;
        delete data[key];
      }
      const current = data.params && typeof data.params === "object" ? data.params : {};
      return { ...node, data: { ...data, params: { ...moved, ...current } } };
    }) },
    migrated,
  };
}
