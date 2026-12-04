import type { AssetCanvasDocument } from "../shared/contracts.js";
import { isAssetCanvasDocument, withoutContentNodeSizes } from "../shared/asset-canvas.js";
import { normalizeLegacyCharacterModes } from "../shared/canvas-character-tools.js";
import { migrateSavedNodes } from "../shared/canvas-preset-fields.js";
import { applyCanvasOps, canvasDiffOps, type CanvasOp } from "../shared/canvas-core/ops.js";
import type { CanvasBoardStore } from "./canvas-board-store.js";
import { workspaceVersion } from "./workspace-version.js";

// compat: since beta.6.1, remove from beta.8 and 2027-01-05. The old board editor kept edits it couldn't save in this browser.
/**
 * Puts the edits the old board editor kept in this browser for a board, and couldn't save, onto the board as one
 * change, then forgets them. Each edit applies where the board still allows it; one to a node that has gone since
 * is left out. A draft it can't read stays where it is.
 */
export function importOldCanvasDraft(projectId: string, boardId: string, store: CanvasBoardStore): void {
  const version = workspaceVersion(projectId);
  const key = `canvas-board:${projectId}:${boardId}${version === "0" ? "" : `:${version}`}`;
  let base: AssetCanvasDocument, local: AssetCanvasDocument;
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as { base: AssetCanvasDocument; local: AssetCanvasDocument } | null;
    if (!stored) return;
    // A draft may predate the current node types; drafts saved as version 1 hold the same board.
    const current = (canvas: AssetCanvasDocument) => withoutContentNodeSizes(normalizeLegacyCharacterModes(migrateSavedNodes({ ...canvas, version: 2 as const })));
    base = current(stored.base); local = current(stored.local);
  } catch { return; }
  if (!isAssetCanvasDocument(base) || !isAssetCanvasDocument(local)) return;
  let board = store.state().board;
  const kept: CanvasOp[] = [];
  // What the draft added goes after what the board has now; its place in the draft's list means nothing here.
  for (const { index: _index, ...op } of canvasDiffOps(base, local) as (CanvasOp & { index?: number })[]) {
    try { board = applyCanvasOps(board, [op as CanvasOp]).board; kept.push(op as CanvasOp); } catch { /* What it changes has changed on disk since. */ }
  }
  if (kept.length) store.apply(kept);
  try { localStorage.removeItem(key); } catch { /* Without browser storage there was no draft to read. */ }
}
