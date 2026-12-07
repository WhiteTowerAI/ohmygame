// compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-03-07. Two series and 90 days after the first release; the date moves to 90 days after it really ships, with import-app.ts.
// Canvas files as the OhMyGame app wrote them before it updated them on opening a project (beta.9 still does): a
// version 1 board, whose nodes' places were in .ohmygame/canvas/editor/<id>.json, and .ohmygame/assets.json version 1, records
// by path, with the canvas's media named in .ohmygame/canvas/assets.json. Next reads them as version 2 and writes that with its
// next change; the old files are only read.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { CANVAS_FOLDER, readJson, type Asset } from "../canvas/store.ts";
import type { Board, Json } from "../canvas/edit.ts";

/**
 * The app kept the canvas in the project's own `canvas/`, among the game's files (shared with the game, and in the
 * way of a game's folder of that name). It moves into .ohmygame once, the first time the canvas is read: only a
 * folder with the app's index, and only while .ohmygame has no canvas yet.
 */
export async function moveOldCanvas(root: string): Promise<void> {
  const old = path.join(root, "canvas");
  const now = path.join(root, CANVAS_FOLDER);
  if (existsSync(now) || !existsSync(path.join(old, "index.json"))) return;
  const index = await readJson(path.join(old, "index.json")).catch(() => undefined);
  // The app's index exactly, beside its boards: a game's own canvas/ stays where it is.
  if (!isRecord(index) || index.version !== 1 || !Array.isArray(index.documents) || !Array.isArray(index.boards) || !index.boards.length) return;
  if (!index.boards.every((board) => isRecord(board) && typeof board.id === "string") || !existsSync(path.join(old, "boards"))) return;
  await mkdir(path.dirname(now), { recursive: true });
  // Two reads at once: one moves it, the other finds it moved.
  await rename(old, now).catch((cause: unknown) => {
    if (!existsSync(now)) throw cause;
  });
}

/**
 * A checkpoint file in the canvas's old folder that is now in .ohmygame/canvas: undo and redo leave it, since the canvas moved and
 * checkpoints don't cover .ohmygame. Writing it back would start a stray canvas/ among the game's files.
 */
export const movedCanvasFile = (root: string, file: string) =>
  file.startsWith("canvas/") && !existsSync(path.join(root, "canvas")) && existsSync(path.join(root, CANVAS_FOLDER, file.slice("canvas/".length)));

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A version 1 board as version 2: each node at the place its layout file gave it, the rest beside them as the app placed them. */
export async function boardFromV1(root: string, id: string, board: Record<string, unknown>): Promise<Board> {
  const name = `.ohmygame/canvas/editor/${id}.json`;
  let layout: unknown;
  try {
    layout = await readJson(path.join(root, name));
  } catch {
    layout = null;
  }
  const places = layout === undefined ? {} : isRecord(layout) && isRecord(layout.nodes) ? layout.nodes : undefined;
  if (!places || !Array.isArray(board.nodes) || !board.nodes.every((node) => isRecord(node) && typeof node.id === "string"))
    throw new EngineError("conflict", `.ohmygame/canvas/boards/${id}.json is from an older OhMyGame and ${name} can't be read, so both were left as they are.`);
  const placed = (node: Json) => {
    const place = places[node.id as string];
    return isRecord(place) && typeof place.x === "number" && typeof place.y === "number" ? { x: place.x, y: place.y } : undefined;
  };
  const right = Math.max(-464, ...(board.nodes as Json[]).flatMap((node) => placed(node)?.x ?? []));
  let added = 0;
  const nodes = (board.nodes as Json[]).map((node) => {
    const { id: nodeId, type, position: _position, ...rest } = node;
    const position = placed(node) ?? { x: right + 560 + Math.floor(added / 3) * 560, y: 96 + (added++ % 3) * 480 };
    return { id: nodeId, type, position, ...rest };
  });
  return { ...board, version: 2, nodes, edges: Array.isArray(board.edges) ? (board.edges as Json[]) : [] };
}

const ORIGINS = ["generated", "uploaded", "workspace", "builtin", "unknown"];

/** A path's record keeps one id from read to read until Next writes version 2. */
const idFor = (assetPath: string) => {
  const hex = createHash("sha256").update(assetPath).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Version 1 asset records (`records`, undefined when the project has none) and .ohmygame/canvas/assets.json as version 2's
 * assets; undefined when either isn't what that version wrote.
 */
export async function assetsFromV1(root: string, records: unknown): Promise<Record<string, Asset> | undefined> {
  let manifest: unknown;
  try {
    manifest = await readJson(path.join(root, CANVAS_FOLDER, "assets.json"));
  } catch {
    return undefined;
  }
  if (records === undefined && manifest === undefined) return {};
  const fields = ["prompts", "previews", "origins", "purposes", "sources", "axes"] as const;
  const old = records === undefined ? {} : isRecord(records) && records.version === 1 ? records : undefined;
  if (!old || fields.some((field) => old[field] !== undefined && (!isRecord(old[field]) || !Object.values(old[field]).every((value) => typeof value === "string" && value)))) return undefined;
  if (manifest !== undefined && !(isRecord(manifest) && manifest.version === 1 && isRecord(manifest.assets) && Object.values(manifest.assets).every((asset) => isRecord(asset) && typeof asset.path === "string"))) return undefined;
  const by = (field: (typeof fields)[number]) => (old[field] ?? {}) as Record<string, string>;

  const assets: Record<string, Asset> = {};
  for (const [id, { libraryAssetId: _, ...asset }] of Object.entries((manifest as { assets?: Record<string, Asset> } | undefined)?.assets ?? {})) assets[id] = { ...asset, name: typeof asset.name === "string" ? asset.name : path.posix.basename(asset.path) };
  for (const assetPath of new Set(fields.flatMap((field) => Object.keys(by(field))))) {
    const recorded = Object.values(assets).filter((asset) => asset.path === assetPath);
    if (!recorded.length) recorded.push((assets[idFor(assetPath)] = { name: path.posix.basename(assetPath) || assetPath, path: assetPath }));
    for (const asset of recorded) {
      if (!asset.prompt && by("prompts")[assetPath]?.trim()) asset.prompt = by("prompts")[assetPath];
      if (by("previews")[assetPath]) asset.preview = by("previews")[assetPath];
      if (ORIGINS.includes(by("origins")[assetPath] ?? "")) asset.origin = by("origins")[assetPath] as Asset["origin"];
      if (by("purposes")[assetPath]) asset.purpose = by("purposes")[assetPath];
      if (by("sources")[assetPath]) asset.source = by("sources")[assetPath];
      if (by("axes")[assetPath]) asset.model3d = { ...(asset.model3d as object | undefined), forwardAxis: (asset.model3d as { forwardAxis?: string } | undefined)?.forwardAxis ?? by("axes")[assetPath] };
    }
  }
  for (const asset of Object.values(assets)) asset.name = [...asset.name].slice(0, 200).join("");
  return assets;
}
