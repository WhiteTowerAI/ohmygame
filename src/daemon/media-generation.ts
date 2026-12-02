import { readFile } from "node:fs/promises";
import { convertToPng } from "@earendil-works/pi-coding-agent";
import sharp from "sharp";
import type { ProjectState, PromptImage, RunToolRequest, RunVideoToolRequest, ToolId, ToolRun, ToolRunFile } from "../shared/contracts.js";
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
