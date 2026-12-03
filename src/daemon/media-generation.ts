import { readFile } from "node:fs/promises";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import sharp from "sharp";
import type { AssetCanvasNode, AssetCanvasReference, AssetCanvasTextReference, ProjectState, PromptImage, RunToolRequest, RunVideoToolRequest, ToolId, ToolRun, ToolRunFile } from "../shared/contracts.js";
import { audioSettings } from "../shared/audio.js";
import { combineAssetCanvasPrompt, effectLibraryPrompt } from "../shared/asset-canvas.js";
import { canvasImagePresetPrompt } from "../shared/canvas-image-presets.js";
import { resolveContinuousActionPrompt } from "../shared/canvas-character-tools.js";
import { buildModel3DToolRequest } from "../shared/generation-config.js";
import { imageModelParams, model3DOptions } from "../shared/canvas-node-params.js";
import { resolveVideoMentions } from "../shared/video-references.js";
import { addCanvasAsset } from "./canvas-assets.js";
import { CanvasError } from "./canvas-files.js";
import type { ProjectManager } from "./projects.js";
import type { ToolRunner } from "./tools.js";
import { getWorkspaceMedia } from "./workspace.js";

// What every caller asks a generator for is built here, from files in the
// project, and what it makes is saved here: canvas nodes and the agent's direct
// tools send the same request for the same settings and keep the result the
// same way.

/** A request whose input pictures are project files, by workspace-relative path. */
export type MediaRecipe =
  | { toolId: "generate-image"; request: Extract<RunToolRequest, { prompt: string; imageModel?: unknown }>; images?: readonly string[] }
  | { toolId: "image-to-3d"; request: Omit<Extract<RunToolRequest, { targetPolycount?: number }>, "images">; images?: readonly string[] }
  | { toolId: "remove-image-background"; request: Omit<Extract<RunToolRequest, { image: PromptImage }>, "image">; images: readonly [string] }
  | { toolId: Exclude<ToolId, "generate-image" | "image-to-3d" | "remove-image-background">; request: RunToolRequest; images?: undefined };

/** The generation nodes on a canvas: each makes media with one of the app's generators. */
export type MediaNodeType = "image" | "video" | "model-3d" | "animate-3d" | "audio";
export type MediaNode = Extract<AssetCanvasNode, { type: MediaNodeType }>;
/** A media node's settings, without its output. */
export type MediaNodeData<T extends MediaNodeType> = Omit<Extract<AssetCanvasNode, { type: T }>["data"], "assetId">;
/** Where on the canvas a media tool puts its node: a board, an existing node, and a label. */
export type CanvasTarget = { boardId?: string; nodeId?: string; title?: string };
/** A node's settings from a tool's call: `reference` names an input file as the node keeps it; `current` is the node being regenerated. */
export type MediaNodeSettings<T extends MediaNodeType> = (reference: (file: string) => Promise<AssetCanvasReference>, current?: MediaNodeData<T>) => Promise<MediaNodeData<T>>;

/**
 * What a node's settings ask its generator for. `path` gives the project file
 * an input reference names; `linked` the text a prompt source adds, such as a
 * Text node's.
 */
export async function nodeRecipe(
  node: MediaNode,
  path: (reference: AssetCanvasReference) => string,
  linked: (source: AssetCanvasTextReference | undefined) => Promise<string | undefined>,
): Promise<MediaRecipe> {
  if (node.type === "image" && node.data.backgroundRemoval) {
    if (node.data.images.length !== 1 || !node.data.model) throw new CanvasError("Choose one source image and a background removal provider");
    return { toolId: "remove-image-background", request: { model: node.data.model }, images: [path(node.data.images[0]!)] };
  }
  if (node.type === "animate-3d") {
    if (!node.data.source || !node.data.actionIds.length) throw new CanvasError("Choose a source model and animation actions first");
    return { toolId: "animate-3d", request: { model: node.data.model, options: model3DOptions(node.data.params), path: path(node.data.source), actionIds: node.data.actionIds, heightMeters: node.data.params.heightMeters } };
  }
  if (node.type === "model-3d") {
    const operation = node.data.operation ?? "image";
    if (operation === "image" && !node.data.images.length) throw new CanvasError("Add a reference image before generating");
    const text = await linked(node.data.promptSource);
    const prompt = combineAssetCanvasPrompt(text, node.data.prompt ?? "");
    const options = model3DOptions(node.data.params);
    return { toolId: "image-to-3d", request: { ...buildModel3DToolRequest({ ...node.data.params, model: node.data.model }, operation), operation, ...(prompt ? { prompt } : {}), ...(node.data.source ? { sourcePath: path(node.data.source) } : {}), ...(options ? { options } : {}) }, images: node.data.images.map(path) };
  }
  if (node.type === "audio") {
    const linkedText = await linked(node.data.promptSource);
    const prompt = combineAssetCanvasPrompt(linkedText, node.data.prompt);
    if (!prompt) throw new CanvasError("Add a prompt before generating audio");
    const params = node.data.params ?? {};
    return { toolId: "generate-audio", request: {
      ...audioSettings(params), prompt,
      ...(node.data.kind ? { kind: node.data.kind } : {}),
      ...(node.data.model ? { model: node.data.model } : {}),
      ...(params.durationSeconds !== undefined ? { durationSeconds: params.durationSeconds } : {}),
      ...(params.loop !== undefined ? { loop: params.loop } : {}),
      ...(params.instrumental !== undefined ? { instrumental: params.instrumental } : {}),
    } };
  }
  if (node.type !== "image" && node.type !== "video") throw new CanvasError("Unsupported generation node");
  const text = await linked(node.data.promptSource);
  const effect = node.type === "image" && node.data.effectBasePrompt !== undefined;
  const localPrompt = node.type === "image"
    ? effectLibraryPrompt(node.data.effectBasePrompt, node.data.effectColor, node.data.effectRhythm, node.data.prompt)
    : node.data.prompt;
  const prompt = combineAssetCanvasPrompt(text, localPrompt);
  if (!prompt && (node.type !== "image" || !node.data.images.length)) throw new CanvasError("Add a prompt or reference image before generating");
  if (node.type === "image") {
    let imagePrompt = prompt;
    if (node.data.presetId === "continuous-sequence" && node.data.actionDescription !== undefined) {
      try { imagePrompt = resolveContinuousActionPrompt(prompt, node.data.actionDescription); }
      catch (cause) { throw new CanvasError(cause instanceof Error ? cause.message : String(cause)); }
    }
    if (node.data.presetId === "continuous-sequence" && imagePrompt.includes("{USER_ACTION}")) throw new CanvasError("Enter an action description before generating");
    if (node.data.quickReskinMode === "person-clothing" && node.data.images.length !== 2) throw new CanvasError("Quick reskin requires a person image and a clothing image");
    if (node.data.presetId === "quick-reskin" && !node.data.quickReskinMode && node.data.images.length !== 1) throw new CanvasError("Quick reskin requires one source image");
    const generatedPrompt = imagePrompt ? ((effect || node.data.promptExpanded) ? imagePrompt : canvasImagePresetPrompt(node.data.presetId, imagePrompt, node.data.materialStyle, node.data.images.length)) : "";
    const own = imageModelParams(node.data.params);
    return { toolId: "generate-image", request: { prompt: generatedPrompt, resolution: node.data.params.resolution, aspectRatio: node.data.params.aspectRatio, ...(node.data.model ? { imageModel: node.data.model } : {}), ...(node.data.model && Object.keys(own).length ? { params: own } : {}), ...(effect ? { transparentBackground: true } : {}) }, images: node.data.images.map(path) };
  }
  const references = node.data.references.map((reference) => ({ type: "image" as const, path: path(reference) }));
  let resolvedPrompt: string;
  try { resolvedPrompt = resolveVideoMentions(prompt, node.data.references, node.data.referenceMentions); }
  catch (cause) { throw new CanvasError(cause instanceof Error ? cause.message : String(cause)); }
  const { resolution, aspectRatio, duration } = node.data.params;
  return { toolId: "generate-video", request: { prompt: resolvedPrompt, model: node.data.model, resolution, aspectRatio, duration, references, ...(node.data.referenceMode ? { referenceMode: node.data.referenceMode } : {}) } };
}

const STILL_IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** The request for a recipe, with its pictures read in. */
export async function mediaRequest(workspace: string, recipe: MediaRecipe): Promise<{ toolId: ToolId; request: RunToolRequest }> {
  const images = await Promise.all((recipe.images ?? []).map((file) => referenceImage(workspace, file, recipe.toolId === "image-to-3d")));
  if (recipe.toolId === "remove-image-background") return { toolId: recipe.toolId, request: { ...recipe.request, image: images[0]! } };
  // Keys stay in the order canvas nodes always sent them: reusing a node's output compares a hash of its request.
  if (recipe.toolId === "image-to-3d") return { toolId: recipe.toolId, request: { images, ...recipe.request } };
  if (recipe.toolId === "generate-image") return { toolId: recipe.toolId, request: { ...recipe.request, ...(recipe.images ? { images } : {}) } };
  if (recipe.toolId === "generate-video") {
    for (const reference of (recipe.request as RunVideoToolRequest).references ?? []) {
      if ((await projectMedia(workspace, reference.path)).mediaType !== "image") throw new CanvasError("Video generation currently accepts image references only");
    }
  }
  return { toolId: recipe.toolId, request: recipe.request };
}

/** A picture to send: generators take still PNG, JPEG or WebP, and 3D generators PNG or JPEG. */
async function referenceImage(workspace: string, file: string, model3d: boolean): Promise<PromptImage> {
  const source = await projectMedia(workspace, file);
  if (!STILL_IMAGES.has(source.contentType)) throw new CanvasError(model3d ? "3D generation requires PNG, JPEG or WebP reference images" : "Reference images must be PNG, JPEG, WebP or GIF");
  const bytes = await readFile(source.absolutePath);
  // An animated GIF, such as a sprite, is sent as its first frame.
  if (source.contentType === "image/gif") {
    const png = await sharp(bytes, { animated: false }).png().toBuffer().catch(() => { throw new CanvasError("Could not read the GIF reference image"); });
    return { mediaType: "image/png", data: png.toString("base64") };
  }
  if (model3d && source.contentType === "image/webp") {
    const png = await convertToPng(bytes.toString("base64"), source.contentType);
    if (!png) throw new CanvasError("Could not convert the WebP reference image to PNG");
    return { mediaType: "image/png", data: png.data };
  }
  return { mediaType: source.contentType as PromptImage["mediaType"], data: bytes.toString("base64") };
}

/** A project file to send, or a request error naming it, such as when it was removed. */
function projectMedia(workspace: string, file: string): ReturnType<typeof getWorkspaceMedia> {
  return getWorkspaceMedia(workspace, file).catch((cause: unknown) => { throw new CanvasError(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`); });
}

/**
 * Saves what a run made into the project's media and records it: its name
 * from the prompt, the prompt (as generated, when plugins changed it), and
 * what it knows of a sound or a 3D model, with a 3D model's preview.
 */
export async function saveGeneratedMedia(
  project: ProjectState,
  projects: Pick<ProjectManager, "addMedia">,
  tools: Pick<ToolRunner, "file">,
  run: ToolRun,
  prompt?: string,
  signal?: AbortSignal,
): Promise<{ id: string; path: string; output: ToolRunFile }> {
  const output = run.files.find((file) => file.role === "audio") ?? run.files[0];
  const content = output && await tools.file(run.id, output.name);
  if (!output || !content) throw new CanvasError("Generation returned no file", 502);
  signal?.throwIfAborted();
  const recorded = (run.prompt ?? prompt)?.trim();
  const { id, asset } = await addCanvasAsset(project, projects, output.title ?? output.name, { bytes: content.bytes }, {
    origin: "generated",
    ...(recorded ? { prompt: recorded } : {}),
    ...(output.audio ? { audio: output.audio } : {}),
    ...(output.model3d ? { model3d: output.model3d } : {}),
    ...(content.preview ? { preview: { bytes: content.preview.bytes, extension: content.preview.mediaType === "image/png" ? "png" : "jpg" } } : {}),
  });
  output.assetId = id;
  return { id, path: asset.path, output };
}
