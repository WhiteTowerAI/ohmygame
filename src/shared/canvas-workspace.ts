import type { CanvasTable } from "./canvas-table.js";
import { Type } from "typebox";
import { canvasNodeLayout } from "./canvas-node-layout.js";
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

function byId<T extends { id: string }>(items: readonly T[]) {
  return new Map(items.map((item) => [item.id, item]));
}

export function mergeCanvasDocument(base: AssetCanvasDocument, local: AssetCanvasDocument, remote: AssetCanvasDocument): AssetCanvasDocument | undefined {
  const serialize = (value: unknown) => JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item);
  const equal = (a: unknown, b: unknown) => serialize(a) === serialize(b);
  const merge = <T>(a: T, b: T, c: T): T | undefined => equal(b, c) || equal(a, c) ? b : equal(a, b) ? c : undefined;
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  /** Two edits of a node's data merged field by field, and its params setting by setting; nothing when both changed one differently. */
  const mergeFields = (before: Record<string, unknown>, ours: Record<string, unknown>, theirs: Record<string, unknown>, nested = false): Record<string, unknown> | undefined => {
    const merged: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(ours), ...Object.keys(theirs)])) {
      const a = before[key], b = ours[key], c = theirs[key];
      if (!nested && key === "params" && isRecord(a) && isRecord(b) && isRecord(c)) {
        const params = mergeFields(a, b, c, true);
        if (!params) return undefined;
        merged[key] = params;
        continue;
      }
      if (!equal(a, b) && !equal(a, c) && !equal(b, c)) return undefined;
      const value = merge(a, b, c);
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  };
  const nodes: AssetCanvasNode[] = [];
  const baseNodes = byId(base.nodes);
  const localNodes = byId(local.nodes);
  const remoteNodes = byId(remote.nodes);
  for (const id of new Set([...localNodes.keys(), ...remoteNodes.keys()])) {
    const before = baseNodes.get(id);
    const ours = localNodes.get(id);
    const theirs = remoteNodes.get(id);
    if (!ours && before) continue;
    if (!theirs && before) { if (!equal(before, ours)) return undefined; continue; }
    if (!ours || !theirs || !before) { if (ours && theirs && !equal(ours, theirs)) return undefined; nodes.push((ours ?? theirs)!); continue; }
    // Adopt an uncontested node as a whole before comparing type-specific fields.
    if (equal(ours, theirs) || equal(before, theirs)) { nodes.push(ours); continue; }
    if (equal(before, ours)) { nodes.push(theirs); continue; }
    if (before.type !== ours.type || ours.type !== theirs.type) return undefined;
    // Relative position and parent form one coordinate space and must merge together.
    const placement = merge(
      { position: before.position, parentId: before.parentId },
      { position: ours.position, parentId: ours.parentId },
      { position: theirs.position, parentId: theirs.parentId },
    );
    if (!placement) return undefined;
    const { position, parentId } = placement;
    const dimensions: { width?: number; height?: number } = {};
    for (const key of ["width", "height"] as const) {
      if (!equal(before[key], ours[key]) && !equal(before[key], theirs[key]) && !equal(ours[key], theirs[key])) return undefined;
      dimensions[key] = merge(before[key], ours[key], theirs[key]);
    }
    const metadata: { title?: string; description?: string } = {};
    for (const key of ["title", "description"] as const) {
      if (!equal(before[key], ours[key]) && !equal(before[key], theirs[key]) && !equal(ours[key], theirs[key])) return undefined;
      metadata[key] = merge(before[key], ours[key], theirs[key]);
    }
    const data = mergeFields(before.data, ours.data, theirs.data);
    if (!data) return undefined;
    const { parentId: _oldParentId, ...withoutParent } = ours;
    nodes.push({ ...withoutParent, ...(parentId ? { parentId } : {}), ...metadata, ...dimensions, position, data } as AssetCanvasNode);
  }
  const edges = [];
  const baseEdges = byId(base.edges);
  const localEdges = byId(local.edges);
  const remoteEdges = byId(remote.edges);
  for (const id of new Set([...localEdges.keys(), ...remoteEdges.keys()])) {
    const before = baseEdges.get(id);
    const ours = localEdges.get(id);
    const theirs = remoteEdges.get(id);
    if (before && !ours) continue;
    if (before && !theirs) { if (!equal(before, ours)) return undefined; continue; }
    const edge = merge(before, ours, theirs);
    if (!edge) return undefined;
    edges.push(edge);
  }
  const viewport = merge(base.viewport, local.viewport, remote.viewport);
  if (!viewport) return undefined;
  const ids = new Set(nodes.map((node) => node.id));
  const cleaned = nodes.map((node) => {
    const data = { ...node.data };
    if ("images" in data) data.images = data.images.filter((ref) => ref.type === "library" || ids.has(ref.nodeId));
    if ("references" in data && data.references) data.references = data.references.filter((ref) => ref.type === "library" || ids.has(ref.nodeId));
    if ("source" in data && data.source?.type === "node" && !ids.has(data.source.nodeId)) delete data.source;
    if ("promptSource" in data && data.promptSource && !ids.has(data.promptSource.nodeId)) delete data.promptSource;
    if (node.type === "plugin") (data as typeof node.data).inputs = Object.fromEntries(Object.entries(node.data.inputs).map(([key, references]) => [key, references.filter((ref) => ref.type === "library" || ids.has(ref.nodeId))]));
    return { ...node, data } as AssetCanvasNode;
  });
  const merged = {
    ...local, nodes: cleaned, edges: edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)), viewport,
    editorLayout: {
      ...local.editorLayout,
      fitView: merge(base.editorLayout.fitView, local.editorLayout.fitView, remote.editorLayout.fitView),
      viewport: merge(base.editorLayout.viewport, local.editorLayout.viewport, remote.editorLayout.viewport) ?? local.editorLayout.viewport,
      nodes: Object.fromEntries(nodes.map((node) => [node.id, canvasNodeLayout(node)])),
    },
  };
  // Independent edits can still conflict through references between nodes.
  return isAssetCanvasDocument(merged) || isCanvasBoard(merged) ? merged : undefined;
}
