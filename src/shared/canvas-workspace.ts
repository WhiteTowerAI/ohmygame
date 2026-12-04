import type { CanvasTable } from "./canvas-table.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { AssetCanvasDocument, AssetCanvasNode } from "./contracts.js";
import { createAssetCanvasDocument, isAssetCanvasDocument } from "./asset-canvas.js";
import type { CanvasMarkdownDocument } from "./canvas-document.js";
import type { CanvasAssetCatalogEntry, UnavailableCanvasAsset } from "./canvas-assets.js";
import { ASSET_CANVAS_SCHEMA, ASSET_CANVAS_EDITOR_LAYOUT_SCHEMA } from "./asset-canvas-schema.js";
import type { CanvasOp } from "./canvas-core/ops.js";

export type CanvasSyncScope = "workspace" | "board" | "jobs";
/** Operations applied to a board, taking it from revision `from` to `revision`; `batch` is what the client that sent them called them. */
export interface CanvasOpsEvent { boardId: string; from: string; revision: string; ops: readonly CanvasOp[]; batch?: string }
export type CanvasBoard = AssetCanvasDocument & { id: string };
export interface CanvasBoardDetail { board: CanvasBoard; revision: string }
/** One of a node's versions: what a successful run made. The node's `assetId` is its current one. */
export interface CanvasNodeVersion { jobId: string; assetId: string; createdAt: string; by?: "agent" }
export interface CanvasWorkspaceIndex {
  version: 1;
  mainDocumentId?: string;
  boards: Array<{ id: string; name: string }>;
  documents: Array<{ id: string; title: string }>;
  tables?: Array<{ id: string; title: string }>;
}
export interface CanvasWorkspaceDetail extends Omit<CanvasWorkspaceIndex, "documents" | "tables"> {
  revision?: string;
  documents: Array<CanvasMarkdownDocument & { revision: string; source: string; main: boolean }>;
  tables?: Array<CanvasTable & { revision: string; source: string }>;
  tableIssues?: Array<{ id: string; title: string; source: string; message: string }>;
  assets: CanvasAssetCatalogEntry[];
  unavailableAssets?: UnavailableCanvasAsset[];
  documentIssues?: Array<{ id: string; title: string; source: string; message: string }>;
}
const id = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,100}$" });
export const CANVAS_INDEX_SCHEMA = Type.Object({
  version: Type.Literal(1), mainDocumentId: Type.Optional(id),
  boards: Type.Array(Type.Object({ id, name: Type.String({ minLength: 1, maxLength: 120 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 100 }),
  documents: Type.Array(Type.Object({ id, title: Type.String({ maxLength: 200 }) }, { additionalProperties: false }), { maxItems: 200 }),
  tables: Type.Optional(Type.Array(Type.Object({ id, title: Type.String({ maxLength: 200 }) }, { additionalProperties: false }), { maxItems: 200 })),
}, { additionalProperties: false });
export const CANVAS_BOARD_SCHEMA = { ...ASSET_CANVAS_SCHEMA, required: [...ASSET_CANVAS_SCHEMA.required, "id"], properties: { ...ASSET_CANVAS_SCHEMA.properties, id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,100}$" } } };
export const CANVAS_LAYOUT_SCHEMA = ASSET_CANVAS_EDITOR_LAYOUT_SCHEMA;
export const canvasBoardPath = (id: string) => `canvas/boards/${id}.json`;
export function fitCanvasLayout(nodes: readonly Pick<AssetCanvasNode, "id">[], layout: AssetCanvasDocument["editorLayout"]): AssetCanvasDocument["editorLayout"] {
  const positions: AssetCanvasDocument["editorLayout"]["nodes"] = Object.assign(Object.create(null), Object.fromEntries(nodes.filter((node) => Object.hasOwn(layout.nodes, node.id)).map((node) => [node.id, layout.nodes[node.id]!])));
  const right = Math.max(-464, ...Object.values(positions).map((position) => position.x));
  let added = 0;
  for (const node of nodes) if (!positions[node.id]) positions[node.id] = { x: right + 560 + Math.floor(added / 3) * 560, y: 96 + (added++ % 3) * 480 };
  return { ...layout, nodes: positions };
}
export function isCanvasIndex(value: unknown): value is CanvasWorkspaceIndex {
  if (!Check(CANVAS_INDEX_SCHEMA, value)) return false;
  const index = value as CanvasWorkspaceIndex;
  return new Set((index.tables ?? []).map((table) => table.id)).size === (index.tables ?? []).length && new Set(index.boards.map((board) => board.id)).size === index.boards.length && new Set(index.documents.map((document) => document.id)).size === index.documents.length && (!index.mainDocumentId || index.documents.some((document) => document.id === index.mainDocumentId));
}
export function isCanvasBoard(value: unknown): value is CanvasBoard {
  if (!value || typeof value !== "object") return false;
  const { id: boardId, ...canvas } = value as CanvasBoard;
  return typeof boardId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(boardId) && isAssetCanvasDocument(canvas);
}
export function createCanvasBoard(id = crypto.randomUUID()): CanvasBoard { return { ...createAssetCanvasDocument(), id }; }
