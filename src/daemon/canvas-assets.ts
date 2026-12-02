import { stat } from "node:fs/promises";
import path from "node:path";
import type { CanvasAssetCatalogEntry, UnavailableCanvasAsset } from "../shared/canvas-assets.js";
import type { ProjectAsset, ProjectAssets } from "../shared/project-assets.js";
import type { AudioAssetData } from "../shared/audio.js";
import type { ProjectManager } from "./projects.js";
import type { ProjectState } from "../shared/contracts.js";
import { getWorkspaceMedia } from "./workspace.js";
import { projectAssetAt, readProjectAssets, registerProjectAsset } from "./project-assets.js";
import type { ToolMediaFiles } from "./tools.js";
import { readMediaDimensions } from "./media-dimensions.js";
import { CanvasError } from "./canvas-files.js";

/** A project's media file as a tool reads it, with what the project records of a 3D model, such as which way it faces. */
export function projectToolMedia(projects: Pick<ProjectManager, "get">): ToolMediaFiles {
  return async (projectId, filePath) => {
    const project = projects.get(projectId);
    if (!project) throw new Error("Project not found");
    const media = await getWorkspaceMedia(project.workspacePath, filePath);
    const model3d = media.mediaType === "model"
      ? projectAssetAt((await readProjectAssets(project.workspacePath).catch(() => undefined))?.assets ?? {}, media.relativePath)?.[1].model3d
      : undefined;
    return { name: path.basename(media.relativePath), absolutePath: media.absolutePath, mediaType: media.mediaType, contentType: media.contentType, size: media.size, ...(model3d ? { model3d } : {}) };
  };
}

/** Every asset a board names must be recorded; one an older board already named stays editable when its record is gone. */
export function requireCanvasAssets(registry: ProjectAssets, ids: readonly string[], existingIds: readonly string[] = []): void {
  for (const id of new Set(ids)) {
    if (!registry.assets[id] && !existingIds.includes(id)) throw new CanvasError(`Asset ${id} is not recorded in .ohmygame/assets.json`);
  }
}

/** Adds a media file to the project, returning its id. */
export async function addCanvasAsset(
  project: ProjectState,
  projects: Pick<ProjectManager, "addMedia">,
  name: string,
  source: { file: string } | { bytes: Uint8Array },
  details: Pick<ProjectAsset, "description" | "prompt" | "audio" | "model3d"> & { origin?: "generated" | "imported" } = {},
): Promise<{ id: string; asset: ProjectAsset }> {
  const { origin, ...described } = details;
  // Records that can't be read would leave the file unrecorded, so nothing is copied in.
  await readProjectAssets(project.workspacePath);
  const file = await projects.addMedia(project.id, name, source, { origin, ...(described.prompt ? { prompt: described.prompt } : {}), ...(described.audio ? { audio: described.audio as AudioAssetData } : {}) });
  return registerProjectAsset(project.workspacePath, { ...described, name: path.basename(file), path: file });
}

export async function canvasAssetCatalog(workspace: string, registry: ProjectAssets, ids: readonly string[] = Object.keys(registry.assets)): Promise<CanvasAssetCatalogEntry[]> {
  return Promise.all([...new Set(ids)].map(async (id) => {
    const asset = registry.assets[id];
    if (!asset) throw new CanvasError(`Asset ${id} is not recorded in .ohmygame/assets.json`);
    try {
      return await resolveCanvasAsset(workspace, id, asset);
    } catch (cause) { throw new CanvasError(`.ohmygame/assets.json /assets/${id}/path: ${cause instanceof Error ? cause.message : String(cause)}`); }
  }));
}

export async function inspectCanvasAssets(workspace: string, registry: ProjectAssets): Promise<{ assets: CanvasAssetCatalogEntry[]; unavailableAssets: UnavailableCanvasAsset[] }> {
  const results = await Promise.all(Object.entries(registry.assets).map(async ([id, asset]) => {
    try { return { asset: await resolveCanvasAsset(workspace, id, asset) }; }
    catch (cause) {
      const status = (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable";
      return { issue: { ...asset, id, status, message: cause instanceof Error ? cause.message : String(cause) } satisfies UnavailableCanvasAsset };
    }
  }));
  return { assets: results.flatMap((result) => result.asset ? [result.asset] : []), unavailableAssets: results.flatMap((result) => result.issue ? [result.issue] : []) };
}

async function resolveCanvasAsset(workspace: string, id: string, asset: ProjectAsset): Promise<CanvasAssetCatalogEntry> {
  const file = await getWorkspaceMedia(workspace, asset.path), info = await stat(file.absolutePath);
  const dimensions = file.mediaType === "image" || file.mediaType === "video" ? await readMediaDimensions(file.absolutePath) : undefined;
  return { ...asset, id, contentType: file.contentType, mediaType: file.mediaType, size: info.size, createdAt: info.mtime.toISOString(), ...dimensions };
}
