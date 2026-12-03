import { combineAssetCanvasPrompt, effectLibraryPrompt } from "./asset-canvas.js";
import { migrateLegacyAudioNodes } from "./audio-legacy.js";
import { migrateNodeParams } from "./canvas-node-params.js";
import { resolveContinuousActionPrompt } from "./canvas-character-tools.js";
import { CANVAS_IMAGE_PRESETS, canvasImagePresetPrompt, type CanvasImagePreset, type CanvasMaterialStyle } from "./canvas-image-presets.js";

// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Image nodes saved with a preset's settings, which
// generation expanded into the prompt. They open with that prompt, so the node holds what its model is asked.

const PRESET_FIELDS = ["presetId", "promptExpanded", "materialStyle", "effectBasePrompt", "effectColor", "effectRhythm", "actionDescription"] as const;

type PresetData = {
  prompt?: string;
  promptSource?: { type: "node"; nodeId: string };
  images?: unknown[];
  presetId?: CanvasImagePreset;
  promptExpanded?: boolean;
  materialStyle?: CanvasMaterialStyle;
  effectBasePrompt?: string;
  effectColor?: Parameters<typeof effectLibraryPrompt>[1];
  effectRhythm?: Parameters<typeof effectLibraryPrompt>[2];
  actionDescription?: string;
};
type NodeRecord = { id?: unknown; type: string; data: Record<string, unknown> };
const oneOf = (value: unknown, options: readonly unknown[]) => value === undefined || options.includes(value);
const optionalString = (value: unknown) => value === undefined || typeof value === "string";
/** A node with preset settings this version can expand; anything malformed stays, so the board is still refused. */
const presetNode = (node: unknown): node is NodeRecord => {
  const { type, data } = (node ?? {}) as { type?: unknown; data?: Record<string, unknown> };
  return type === "image" && Boolean(data && typeof data === "object" && PRESET_FIELDS.some((field) => field in data))
    && typeof data!.prompt === "string" && optionalString(data!.effectBasePrompt) && optionalString(data!.actionDescription)
    && oneOf(data!.presetId, CANVAS_IMAGE_PRESETS) && oneOf(data!.materialStyle, ["pixel", "general"]) && oneOf(data!.promptExpanded, [true, false])
    && oneOf(data!.effectColor, ["original", "ice-blue", "electric-purple", "toxic-green", "gold"]) && oneOf(data!.effectRhythm, ["sample", "quick", "extended"]);
};
/** Whether the preset wraps the linked text, so the prompt can't hold the preset without it. */
const wrapsLinkedText = (data: PresetData) => Boolean(data.presetId && data.presetId !== "free" && !data.promptExpanded && data.effectBasePrompt === undefined);

/** The nodes whose text a board's preset nodes wrap, which migration takes into their prompt. */
export function presetLinkedNodeIds(value: unknown): string[] {
  const nodes = (value as { nodes?: unknown })?.nodes;
  return Array.isArray(nodes) ? nodes.filter(presetNode).flatMap((node) => {
    const data = node.data as PresetData;
    return wrapsLinkedText(data) && data.promptSource ? [data.promptSource.nodeId] : [];
  }) : [];
}

/**
 * Expands the preset settings image nodes kept into their prompt, as generation built it. A preset that wrapped
 * the linked text takes it in and drops the link; `linkedText` gives the text a node reads, or `undefined` when
 * it can't be read here, which keeps the link in front of the expanded prompt. Returns the ids of the nodes
 * changed and of those whose link became part of the prompt.
 */
export function migratePresetFields<T>(value: T, linkedText: (nodeId: string) => string | undefined): { value: T; migrated: string[]; baked: string[] } {
  const nodes = value && typeof value === "object" ? (value as { nodes?: unknown }).nodes : undefined;
  if (!Array.isArray(nodes) || !nodes.some(presetNode)) return { value, migrated: [], baked: [] };
  const migrated: string[] = [], baked: string[] = [];
  const next = nodes.map((node: unknown) => {
    if (!presetNode(node)) return node;
    const data = node.data as PresetData & Record<string, unknown>;
    const local = effectLibraryPrompt(data.effectBasePrompt, data.effectColor, data.effectRhythm, data.prompt!);
    // An action entered beside the template took the place of its placeholder.
    const action = (text: string) => data.presetId === "continuous-sequence" && data.actionDescription?.trim() ? resolveContinuousActionPrompt(text, data.actionDescription) : text;
    let prompt: string, link = data.promptSource;
    if (!wrapsLinkedText(data)) prompt = action(local.trim());
    else {
      const text = link ? linkedText(link.nodeId) : undefined;
      const subject = action(combineAssetCanvasPrompt(text, local));
      prompt = subject ? canvasImagePresetPrompt(data.presetId, subject, data.materialStyle, data.images?.length ?? 0) : "";
      if (link && text !== undefined) { baked.push(String(node.id)); link = undefined; }
    }
    const rest = Object.fromEntries(Object.entries(data).filter(([key]) => key !== "promptSource" && !(PRESET_FIELDS as readonly string[]).includes(key)));
    migrated.push(String(node.id));
    // An effect sheet asked for a transparent background.
    return { ...node, data: { ...rest, prompt, ...(link ? { promptSource: link } : {}), ...(data.effectBasePrompt !== undefined ? { transparentBackground: true } : {}) } };
  });
  return { value: { ...value, nodes: next }, migrated, baked };
}

// compat: since beta.5.13, remove from beta.7 and 2027-01-05. Asset presets and earlier Home templates saved
// fields only their editor read: upload slots with an example picture, a reskin's two slots, pixel densities,
// guide notes it showed read-only, and example prompts. Presets are gone; the nodes open as ordinary ones.

const TEMPLATE_FIELDS = ["sourceInput", "sourceInputLabel", "exampleImage", "quickReskinMode", "pixelStyle"] as const;
const PIXEL_LEVEL_TITLES: Record<string, string> = { coarse: "Coarse Pixels", classic: "Classic Pixels", detailed: "Fine Pixels" };
/** Instructions that made a text node a template's read-only guide; its text was saved beside them. */
const templateGuide = (instruction: unknown) => typeof instruction === "string"
  && ["pixel-asset-template", "asset-canvas-template", "effect-library"].some((prefix) => instruction.startsWith(prefix));

/**
 * Turns the template fields nodes kept into ordinary nodes: a filled upload slot is the image it holds, an
 * empty one an image node to generate, a density group is titled after its density, and a guide is a text
 * note. Returns the ids of the nodes changed.
 */
export function migrateTemplateFields<T>(value: T): { value: T; migrated: string[] } {
  const nodes = value && typeof value === "object" ? (value as { nodes?: unknown }).nodes : undefined;
  if (!Array.isArray(nodes)) return { value, migrated: [] };
  const migrated: string[] = [];
  const next = nodes.map((node: unknown) => {
    const record = node as NodeRecord & { title?: unknown };
    const data = record?.data;
    if (!data || typeof data !== "object") return node;
    const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !(TEMPLATE_FIELDS as readonly string[]).includes(key)));
    const changed = TEMPLATE_FIELDS.some((field) => field in data);
    if (record.type === "image" && data.sourceInput === true) {
      migrated.push(String(record.id));
      const label = typeof data.sourceInputLabel === "string" && data.sourceInputLabel.trim() && record.title === undefined ? { title: data.sourceInputLabel.trim() } : {};
      if (typeof data.assetId === "string") {
        const { data: _data, ...shell } = record;
        return { ...shell, ...label, type: "asset", data: { assetId: data.assetId, mediaType: "image" } };
      }
      return { ...record, ...label, data: rest };
    }
    if (record.type === "group" && "pixelStyle" in data) {
      migrated.push(String(record.id));
      const level = PIXEL_LEVEL_TITLES[String(data.pixelStyle)];
      return { ...record, ...(level && record.title === undefined ? { title: level } : {}), data: rest };
    }
    if (record.type === "text" && templateGuide(data.instruction)) {
      migrated.push(String(record.id));
      return { ...record, data: { ...data, instruction: "" } };
    }
    if (record.type === "asset" && "examplePrompt" in data) {
      migrated.push(String(record.id));
      const { examplePrompt: _prompt, ...kept } = data;
      return { ...record, data: kept };
    }
    if (!changed) return node;
    migrated.push(String(record.id));
    return { ...record, data: rest };
  });
  return migrated.length ? { value: { ...value, nodes: next }, migrated } : { value, migrated };
}

/** Linked text from the nodes of one payload: a text node's text; other kinds aren't known here. */
export const textNodeText = (value: unknown) => (nodeId: string): string | undefined => {
  const nodes = (value as { nodes?: unknown })?.nodes;
  const node = Array.isArray(nodes) ? nodes.find((candidate) => candidate?.id === nodeId) : undefined;
  return node?.type === "text" && typeof node.data?.text === "string" ? node.data.text : undefined;
};

/**
 * Nodes an earlier version saved, in the current shape: old audio nodes, settings into params, presets into
 * prompts, template fields into ordinary nodes. A preset reads linked text from the text nodes beside it.
 */
export function migrateSavedNodes<T>(value: T): T {
  const nodes = migrateNodeParams(migrateLegacyAudioNodes(value).value).value;
  return migrateTemplateFields(migratePresetFields(nodes, textNodeText(nodes)).value).value;
}
