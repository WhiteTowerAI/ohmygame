import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AssetCanvasEditorLayout, ProjectState } from "../shared/contracts.js";
import { replaceFile } from "./replace-file.js";

export type CanvasView = AssetCanvasEditorLayout["viewport"];
type CanvasViews = { version: 1; boards: Record<string, CanvasView> };

/**
 * Where each board was last shown on this computer, kept with the project's app data rather than in its files,
 * so moving the view changes nothing in the project. A board without one is fitted to its nodes when it opens.
 */
const FILE = "canvas-views.json";

function isView(value: unknown): value is CanvasView {
  const view = value as CanvasView;
  return typeof view === "object" && view !== null && [view.x, view.y, view.zoom].every(Number.isFinite) && view.zoom > 0;
}

/** The stored views, or nothing when the file is missing; `undefined` when it can't be read, so it is never replaced. */
async function readViews(storagePath: string): Promise<CanvasViews | undefined> {
  let text: string;
  try { text = await readFile(path.join(storagePath, FILE), "utf8"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, boards: {} };
    return undefined;
  }
  try {
    const value = JSON.parse(text) as CanvasViews;
    if (value?.version !== 1 || typeof value.boards !== "object" || value.boards === null) return undefined;
    return { version: 1, boards: Object.fromEntries(Object.entries(value.boards).filter(([, view]) => isView(view))) };
  } catch { return undefined; }
}

/** The project's records folder, where this computer keeps what isn't the project's. */
export const canvasViewStorage = (project: Pick<ProjectState, "workspacePath" | "storagePath">) => project.storagePath ?? path.dirname(project.workspacePath);

export async function readCanvasView(storagePath: string, boardId: string): Promise<CanvasView | undefined> {
  return (await readViews(storagePath))?.boards[boardId];
}

/** Saves a board's view, or forgets it with `undefined`. Callers hold the canvas lock. */
export async function saveCanvasView(storagePath: string, boardId: string, view: CanvasView | undefined): Promise<void> {
  const views = await readViews(storagePath);
  // A file this version can't read is left as it is; the view is only a convenience.
  if (!views || JSON.stringify(views.boards[boardId]) === JSON.stringify(view)) return;
  if (view && isView(view)) views.boards[boardId] = { x: view.x, y: view.y, zoom: view.zoom };
  else delete views.boards[boardId];
  await mkdir(storagePath, { recursive: true });
  const file = path.join(storagePath, FILE), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(views)}\n`);
    await replaceFile(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
