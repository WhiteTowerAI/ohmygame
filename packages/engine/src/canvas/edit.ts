// What `canvas edit` does to a board, as the OhMyGame app does it (src/daemon/canvas-edit.ts and
// src/shared/canvas-core/ in that repository): edits an agent can write become node and data changes on the
// board as its file stores it, all applied or none. Connecting is a data reference on the node that reads; the
// board's `edges` (lines the old app drew) go only when disconnected or with their nodes.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CanvasTable } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { isReservedProjectPath } from "../project/paths.ts";
import { changeTable, isTable, newTable, tableFromDelimited } from "./table.ts";

export type Json = Record<string, any>;

export interface Board {
  id?: string;
  version: number;
  viewport?: { width: number; height: number };
  nodes: Json[];
  edges: Json[];
  [key: string]: unknown;
}

export const NODE_TYPES = ["text", "image", "video", "audio", "model-3d", "animate-3d", "asset", "file", "document", "table", "group", "plugin"] as const;

/** Sizes of the only nodes whose size people set; the rest size to their content. */
export const RESIZABLE: Record<string, { width: number; height: number }> = {
  text: { width: 300, height: 190 },
  document: { width: 360, height: 330 },
  table: { width: 640, height: 360 },
  group: { width: 500, height: 400 },
};

export interface Edit {
  op: "add" | "update" | "remove" | "group" | "connect" | "disconnect" | "table" | "restore";
  [key: string]: any;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string) => new EngineError("invalid_input", message);

/** Validates `{ x, y }` coordinates with finite numbers. */
function validatePosition(raw: unknown): { x: number; y: number } {
  if (!isObject(raw) || typeof raw.x !== "number" || !Number.isFinite(raw.x) || typeof raw.y !== "number" || !Number.isFinite(raw.y)) {
    throw fail("position needs finite numeric x and y coordinates");
  }
  return { x: raw.x, y: raw.y };
}

const ATOMIC_DATA_KEYS = new Set(["source", "promptSource", "model"]);

/**
 * Reverts only the fields that changed between `before` and `expected` onto `current`, preserving concurrent
 * edits to unrelated keys (such as `data.assetId` written by a generation after a title rename).
 */
function revertRecord(current: Json, expected: Json, before: Json, scope: "node" | "data" | "references" | "container" = "node"): Json {
  const next: Json = structuredClone(current);
  const keys = new Set([...Object.keys(expected), ...Object.keys(before)]);
  for (const key of keys) {
    if (isDeepStrictEqual(before[key], expected[key])) continue;
    const existed = Object.hasOwn(before, key);
    const present = Object.hasOwn(next, key);
    // Structured references and model selectors are atomic values, not mergeable containers.
    const atomic = (scope === "data" && ATOMIC_DATA_KEYS.has(key)) || scope === "references";
    // A container created or removed by this edit (or concurrently removed) may hold other editors' fields.
    const prior = existed ? before[key] : {};
    const applied = Object.hasOwn(expected, key) ? expected[key] : {};
    const currentValue = present ? next[key] : {};
    if (!atomic && isObject(prior) && isObject(applied) && isObject(currentValue)) {
      const childScope = scope === "node" && key === "data" ? "data" : scope === "data" && (key === "referenceMentions" || key === "inputs") ? "references" : "container";
      const restored = revertRecord(currentValue, applied, prior, childScope);
      const keepEmpty = existed && (present || !Object.hasOwn(expected, key));
      if (keepEmpty || Object.keys(restored).length) next[key] = restored;
      else delete next[key];
    } else if (existed) {
      next[key] = structuredClone(prior);
    } else {
      delete next[key];
    }
  }
  return next;
}

/** Validates and normalizes a document node's project-relative file path. */
function validateDocumentPath(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : "";
  if (
    !trimmed ||
    /^[a-z]:/i.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.split("/").some((segment) => segment === "..")
  ) {
    throw fail("A document node needs a project file path (e.g. docs/design.md)");
  }
  const docPath = path.posix.normalize(trimmed).replace(/\/+$/, "");
  if (!docPath || docPath === "." || docPath.startsWith("/") || docPath === ".." || docPath.startsWith("../")) {
    throw fail("A document node needs a project file path (e.g. docs/design.md)");
  }
  if (isReservedProjectPath(docPath)) {
    throw fail(`A document node can't reference ${docPath.split("/")[0]!}`);
  }
  return docPath;
}

/** Ensures parent groups precede their children in `nodes` (as the editor draws parents first), preserving relative order when valid. */
function ensureParentsFirst(nodes: Json[]): void {
  const index = new Map(nodes.map((item, at) => [item.id as string, at]));
  const needsOrder = nodes.some((item, at) => typeof item.parentId === "string" && (index.get(item.parentId) ?? -1) > at);
  if (!needsOrder) return;
  const byId = new Map(nodes.map((item) => [item.id as string, item]));
  const ordered: Json[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (item: Json) => {
    const id = item.id as string;
    if (state.get(id)) return;
    state.set(id, "visiting");
    if (typeof item.parentId === "string") {
      const parent = byId.get(item.parentId);
      if (parent) visit(parent);
    }
    state.set(id, "done");
    ordered.push(item);
  };
  for (const item of nodes) visit(item);
  nodes.splice(0, nodes.length, ...ordered);
}

/** RFC 7396: objects merge key by key, null removes a key, anything else replaces. */
export function mergePatch(target: Json | undefined, patch: Json): Json {
  const value: Json = { ...target };
  for (const [key, change] of Object.entries(patch)) {
    if (key === "__proto__") throw fail("A patch can't set __proto__");
    if (change === null) delete value[key];
    else if (isObject(change)) value[key] = mergePatch(isObject(value[key]) ? value[key] : undefined, change);
    else value[key] = change;
  }
  return value;
}

/** A new node's data before what the edit gives. */
export function defaults(type: string): Json {
  if (type === "image") return { prompt: "", params: { resolution: "1K", aspectRatio: "1:1" }, images: [] };
  if (type === "video") return { prompt: "", params: { resolution: "720p", aspectRatio: "adaptive", duration: 6 }, references: [] };
  if (type === "audio") return { prompt: "" };
  if (type === "model-3d") return { params: { targetPolycount: 30000, texture: true, pbr: false }, images: [] };
  if (type === "text") return { text: "", instruction: "" };
  if (type === "animate-3d") return { params: { heightMeters: 1.8 }, actionIds: [] };
  if (type === "plugin") return { params: {}, inputs: {} };
  return {};
}

/** Where node `to` reads node `from`: a data field, or `inputs.<id>` of a plugin node; undefined when it can't. */
function readsAs(from: Json, to: Json, input?: string): string | undefined {
  const media = from.type === "asset" ? from.data.mediaType : from.type;
  const text = from.type === "text" || from.type === "document";
  const image = media === "image";
  const model = media === "model" || media === "model-3d" || media === "animate-3d";
  if (to.type === "plugin") return input && `inputs.${input}`;
  if (to.type === "text" || to.type === "document") return text || image ? "references" : undefined;
  if (text && ["image", "video", "audio", "model-3d"].includes(to.type)) return "promptSource";
  if (to.type === "image") return image ? "images" : undefined;
  if (to.type === "model-3d") return image ? "images" : model ? "source" : undefined;
  if (to.type === "animate-3d") return model ? "source" : undefined;
  if (to.type === "video") return image || media === "video" || media === "audio" ? "references" : undefined;
  return undefined;
}

const sameNode = (reference: unknown, nodeId: string) => isObject(reference) && reference.type === "node" && reference.nodeId === nodeId;

/** The data patch that makes `to` read `from`; undefined when it already does. */
function withSource(to: Json, from: Json, field: string): Json | undefined {
  const reference = { type: "node", nodeId: from.id };
  const data = to.data as Json;
  if (field === "promptSource" || field === "source") return sameNode(data[field], from.id) ? undefined : { [field]: reference };
  const key = field.startsWith("inputs.") ? field.slice(7) : undefined;
  const list: unknown[] = (key ? data.inputs?.[key] : data[field]) ?? [];
  if (list.some((item) => sameNode(item, from.id))) return undefined;
  return key ? { inputs: { [key]: [...list, reference] } } : { [field]: [...list, reference] };
}

/** The data patch that drops what a node reads from `nodeId`; undefined when it reads nothing from it. */
export function withoutSource(node: Json, nodeId: string): Json | undefined {
  const data = node.data as Json;
  const patch: Json = {};
  for (const key of ["promptSource", "source"]) if (sameNode(data[key], nodeId)) patch[key] = null;
  for (const key of ["images", "references"]) {
    const list = data[key];
    if (Array.isArray(list) && list.some((reference) => sameNode(reference, nodeId))) patch[key] = list.filter((reference) => !sameNode(reference, nodeId));
  }
  for (const key of ["inputs", "referenceMentions"]) {
    const changed: Json = {};
    for (const [name, value] of Object.entries((data[key] as Json | undefined) ?? {})) {
      if (Array.isArray(value) && value.some((reference) => sameNode(reference, nodeId))) changed[name] = value.filter((reference) => !sameNode(reference, nodeId));
      else if (sameNode(value, nodeId)) changed[name] = null;
    }
    if (Object.keys(changed).length) patch[key] = changed;
  }
  return Object.keys(patch).length ? patch : undefined;
}

/** The nodes a node reads, each once. */
export function sourceIds(node: Json): string[] {
  const data = (node.data ?? {}) as Json;
  const references = [...(Array.isArray(data.images) ? data.images : []), ...(Array.isArray(data.references) ? data.references : []), data.promptSource, data.source, ...(node.type === "plugin" && isObject(data.inputs) ? Object.values(data.inputs).flat() : [])];
  return [...new Set(references.flatMap((reference) => (isObject(reference) && reference.type === "node" && typeof reference.nodeId === "string" ? [reference.nodeId as string] : [])))];
}

const ORIGIN_X = 96;
const ORIGIN_Y = 96;
const COL_STEP = 480;
const ROW_GAP = 48;
const COL_GAP = 48;
const MAX_ROOT_ROWS = 3;

export const nodeExtent = (node: Json, defaultHeight = 420) => ({ width: node.width ?? RESIZABLE[node.type]?.width ?? 340, height: node.height ?? RESIZABLE[node.type]?.height ?? defaultHeight });

function absoluteOf(nodes: Json[], current: Json | undefined, seen = new Set<string>()): { x: number; y: number } {
  if (!current) return { x: 0, y: 0 };
  const x = Number(current.position?.x) || 0;
  const y = Number(current.position?.y) || 0;
  if (!current.parentId || seen.has(current.id)) return { x, y };
  seen.add(current.id);
  const parent = absoluteOf(nodes, nodes.find((candidate) => candidate.id === current.parentId), seen);
  return { x: x + parent.x, y: y + parent.y };
}

function freeYInColumn(colX: number, idealY: number, size: { width: number; height: number }, boxes: { x: number; y: number; width: number; height: number }[]): number {
  const columnBoxes = boxes
    .filter((box) => colX < box.x + box.width + COL_GAP && colX + size.width + COL_GAP > box.x)
    .sort((one, other) => one.y - other.y);
  let y = idealY;
  for (const box of columnBoxes) {
    if (y + size.height + ROW_GAP <= box.y) break;
    if (y < box.y + box.height + ROW_GAP) y = box.y + box.height + ROW_GAP;
  }
  return Math.round(y);
}

/**
 * Where a new node goes: for top-level nodes, right of upstream sources (stacked cleanly in that column) or stacked
 * into root columns of up to three; for children of a group (`parentId`), stacked into non-overlapping columns from `(40, 60)`.
 */
export function nextPlace(nodes: Json[], options: { type?: string; sources?: string[]; width?: number; height?: number; parentId?: string } = {}): { x: number; y: number } {
  const size = nodeExtent({ type: options.type ?? "image", ...(options.width !== undefined ? { width: options.width } : {}), ...(options.height !== undefined ? { height: options.height } : {}) }, 320);
  const boxes = nodes
    .filter((node) => (options.parentId ? node.parentId === options.parentId : !node.parentId))
    .map((node) => ({ x: Number(node.position?.x) || 0, y: Number(node.position?.y) || 0, ...nodeExtent(node, 320) }));

  if (!options.parentId) {
    const sourceList = [...new Set(options.sources ?? [])]
      .map((id) => nodes.find((candidate) => candidate.id === id))
      .filter((candidate): candidate is Json => Boolean(candidate));

    if (sourceList.length) {
      const upstream = sourceList.map((source) => ({ ...absoluteOf(nodes, source), ...nodeExtent(source, 320) }));
      const colX = Math.round(Math.max(...upstream.map((box) => Math.max(box.x + COL_STEP, box.x + box.width + 120))));
      const idealY = Math.round(Math.min(...upstream.map((box) => box.y)));
      return { x: colX, y: freeYInColumn(colX, idealY, size, boxes) };
    }
  }

  const originX = options.parentId ? 40 : ORIGIN_X;
  const originY = options.parentId ? 60 : ORIGIN_Y;
  for (let col = 0; ; col++) {
    const colX = originX + col * COL_STEP;
    const inColumn = boxes.filter((box) => Math.abs(box.x - colX) < COL_STEP / 2);
    if (inColumn.length < MAX_ROOT_ROWS) return { x: colX, y: freeYInColumn(colX, originY, size, boxes) };
  }
}

/**
 * The free place nearest `point` for a node of `type`, on a 40-pixel grid: not over the board's other top-level nodes
 * nor the `taken` boxes, with a gap. `point` itself when nothing is near.
 */
export function openSpot(nodes: Json[], point: { x: number; y: number }, type: string, taken: { x: number; y: number; width: number; height: number }[] = []): { x: number; y: number } {
  const gap = 24;
  const size = nodeExtent({ type });
  const boxes = [...nodes.filter((node) => !node.parentId).map((node) => ({ x: Number(node.position?.x) || 0, y: Number(node.position?.y) || 0, ...nodeExtent(node) })), ...taken];
  const free = (x: number, y: number) => boxes.every((box) => x + size.width + gap <= box.x || box.x + box.width + gap <= x || y + size.height + gap <= box.y || box.y + box.height + gap <= y);
  const candidates: { x: number; y: number; distance: number }[] = [];
  for (let dy = -40; dy <= 40; dy++) for (let dx = -40; dx <= 40; dx++) candidates.push({ x: point.x + dx * 40, y: point.y + dy * 40, distance: Math.hypot(dx, dy) });
  const spot = candidates.sort((one, other) => one.distance - other.distance).find((candidate) => free(candidate.x, candidate.y));
  return spot ? { x: spot.x, y: spot.y } : point;
}

/** Why the board can't be saved, or undefined. The app's own rules for what ties nodes together. */
export function boardIssue(board: Board): string | undefined {
  const ids = new Set<string>();
  for (const node of board.nodes) {
    if (ids.has(node.id)) return `Two nodes are called ${node.id}`;
    ids.add(node.id);
  }
  const byId = new Map(board.nodes.map((node) => [node.id as string, node]));
  for (const node of board.nodes) {
    if (!RESIZABLE[node.type] && (node.width !== undefined || node.height !== undefined))
      return `Node ${node.id}: ${node.type} nodes size to their content; remove its width/height (only ${Object.keys(RESIZABLE).join(", ")} nodes are resizable)`;
    if (node.type === "group" && (!node.width || !node.height)) return `Group ${node.id} needs a width and height`;
    for (const side of ["width", "height"] as const)
      if (node[side] !== undefined && (typeof node[side] !== "number" || !Number.isFinite(node[side]) || node[side] < 100 || node[side] > 4096)) return `Node ${node.id}: its ${side} is 100 to 4096`;
    const seen = new Set([node.id]);
    for (let parent = node.parentId; parent; parent = byId.get(parent)?.parentId) {
      if (byId.get(parent)?.type !== "group" || seen.has(parent)) return `Node ${node.id} has an invalid parent group`;
      seen.add(parent);
    }
    for (const source of sourceIds(node)) if (!byId.has(source) || source === node.id) return `Node ${node.id} reads node ${source}, which isn't on the board`;
  }
  for (const edge of board.edges) if (!ids.has(edge.source) || !ids.has(edge.target)) return `Line ${edge.id} joins a node that isn't on the board`;
  return undefined;
}

export interface Prepared {
  board: Board;
  added: string[];
  /** Tables to write with the board, whole: the new table nodes' and the changed ones'. */
  tables: CanvasTable[];
}

/**
 * Applies `edits` to a copy of `board`, all or none. `media` records a project file (asset nodes) and says what it is.
 */
export async function applyEdits(board: Board, edits: Edit[], media: (file: string) => Promise<{ assetId: string; mediaType: string }>, readTable: (id: string) => Promise<CanvasTable | undefined> = async () => undefined): Promise<Prepared> {
  const nodes: Json[] = structuredClone(board.nodes);
  let edges: Json[] = structuredClone(board.edges);
  const added: string[] = [];
  const autoPlaced = new Set<string>();
  let needsSettle = false;
  const tables = new Map<string, CanvasTable>();
  const node = (id: unknown) => {
    const found = nodes.find((candidate) => candidate.id === id);
    if (!found) throw fail(`The board has no node ${String(id)}`);
    return found;
  };
  const absolute = (current: Json | undefined): { x: number; y: number } => absoluteOf(nodes, current);
  /** Places top-level auto-placed nodes in topological dependency order so `add` + `connect` batches flow left-to-right. */
  const settleAutoPlaced = () => {
    if (!needsSettle) return;
    needsSettle = false;
    const pending = nodes.filter((candidate) => autoPlaced.has(candidate.id) && !candidate.parentId);
    if (!pending.length) return;
    const pendingIds = new Set(pending.map((candidate) => candidate.id as string));
    const fixed = nodes.filter((candidate) => !pendingIds.has(candidate.id));
    const ordered: Json[] = [];
    const state = new Map<string, "visiting" | "done">();
    const visit = (candidate: Json) => {
      if (state.get(candidate.id)) return;
      state.set(candidate.id, "visiting");
      for (const source of sourceIds(candidate)) {
        if (!pendingIds.has(source)) continue;
        const upstream = pending.find((item) => item.id === source);
        if (upstream) visit(upstream);
      }
      state.set(candidate.id, "done");
      ordered.push(candidate);
    };
    for (const candidate of pending) visit(candidate);
    const placed = [...fixed];
    for (const candidate of ordered) {
      candidate.position = nextPlace(placed, {
        type: candidate.type,
        sources: sourceIds(candidate),
        ...(candidate.width !== undefined ? { width: candidate.width } : {}),
        ...(candidate.height !== undefined ? { height: candidate.height } : {}),
      });
      placed.push(candidate);
    }
  };
  const within = (point: { x: number; y: number }, parentId?: string | null) => {
    const origin = parentId ? absolute(node(parentId)) : { x: 0, y: 0 };
    return { x: point.x - origin.x, y: point.y - origin.y };
  };
  const newId = (type: string, wanted?: unknown) => {
    if (wanted !== undefined && (typeof wanted !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(wanted))) throw fail(`Node id ${String(wanted)} must be letters, digits, _ and -`);
    if (wanted && nodes.some((candidate) => candidate.id === wanted)) throw fail(`The board already has a node ${wanted}`);
    return wanted ?? `${type}-${randomUUID().slice(0, 8)}`;
  };
  const update = (id: string, patch: Json) => {
    const at = nodes.findIndex((candidate) => candidate.id === id);
    nodes[at] = mergePatch(nodes[at], patch);
  };
  /** Resolves `{ type: "library", path }` reference entries sequentially so asset registry writes never race. */
  const resolveReferences = async (type: string, data: Json): Promise<Json> => {
    const field = type === "video" ? "references" : type === "image" || type === "model-3d" ? "images" : undefined;
    if (!field || !Array.isArray(data[field])) return data;
    const list = data[field] as unknown[];
    if (!list.some((item) => isObject(item) && item.type === "library" && typeof item.path === "string" && typeof item.assetId !== "string")) return data;
    const resolved: unknown[] = [];
    for (const item of list) {
      if (!isObject(item) || item.type !== "library" || typeof item.path !== "string" || typeof item.assetId === "string") {
        resolved.push(item);
        continue;
      }
      const asset = await media(item.path);
      const allowed = type === "video" ? asset.mediaType === "image" || asset.mediaType === "video" || asset.mediaType === "audio" : asset.mediaType === "image";
      if (!allowed) throw fail(type === "video" ? `${item.path} isn't a picture, video or audio file` : `${item.path} isn't a picture`);
      resolved.push({ type: "library", assetId: asset.assetId });
    }
    return { ...data, [field]: resolved };
  };

  for (const edit of edits) {
    if (edit.op === "add") {
      if (!NODE_TYPES.includes(edit.type)) throw fail(`A node's type is one of ${NODE_TYPES.join(", ")}`);
      const id = newId(edit.type, edit.id);
      if (edit.data !== undefined && !isObject(edit.data)) throw fail("data must be an object");
      if (edit.title !== undefined && typeof edit.title !== "string") throw fail("title must be text");
      if (edit.description !== undefined && typeof edit.description !== "string") throw fail("description must be text");
      if (edit.parentId !== undefined && typeof edit.parentId !== "string") throw fail("parentId must be a group id");
      const explicitPos = edit.position !== undefined ? validatePosition(edit.position) : undefined;
      const base = defaults(edit.type);
      if (isObject(edit.data) && isObject(edit.data.params) && isObject(base.params)) base.params = {};
      let data = await resolveReferences(edit.type, mergePatch(base, isObject(edit.data) ? edit.data : {}));
      if (edit.path && edit.type === "asset") data = { ...data, ...(await media(edit.path)) };
      else if (edit.path && (edit.type === "file" || edit.type === "document")) data = { ...data, path: edit.path };
      else if (edit.path) throw fail(`Only asset, file and document nodes take a path; give a ${edit.type} node's inputs with connect`);
      if (edit.type === "document") {
        data = { ...data, path: validateDocumentPath(data.path) };
      }
      if (edit.markdown !== undefined) throw fail("Document nodes reference project Markdown files; edit the Markdown file directly instead of passing markdown");
      if (edit.type === "table" && data.tableId === undefined) {
        const table = changeTable(newTable(randomUUID(), String(edit.title ?? "").trim().slice(0, 200) || "Untitled table"), { columns: edit.columns, rows: edit.rows });
        tables.set(table.id, table);
        data = { ...data, tableId: table.id };
      } else if (edit.columns !== undefined || edit.rows !== undefined) throw fail("Only a new table node takes columns and rows; change an existing one's with the table edit");
      if (edit.type === "group" && data.name === undefined) data = { ...data, name: edit.title ?? "Group" };
      if (edit.parentId) node(edit.parentId);
      const fresh: Json = {
        id,
        type: edit.type,
        position:
          explicitPos ??
          nextPlace(nodes, {
            type: edit.type,
            ...(edit.parentId ? { parentId: edit.parentId } : { sources: sourceIds({ type: edit.type, data }) }),
            ...(edit.width !== undefined ? { width: edit.width } : {}),
            ...(edit.height !== undefined ? { height: edit.height } : {}),
          }),
        ...(edit.type === "group" ? RESIZABLE.group : {}),
        ...(edit.width !== undefined ? { width: edit.width } : {}),
        ...(edit.height !== undefined ? { height: edit.height } : {}),
        ...(edit.parentId ? { parentId: edit.parentId } : {}),
        ...(edit.title ? { title: edit.title } : {}),
        ...(edit.description ? { description: edit.description } : {}),
        data,
      };
      if (!explicitPos && !edit.parentId) {
        autoPlaced.add(id);
        if (sourceIds({ type: edit.type, data }).some((source) => !nodes.some((candidate) => candidate.id === source))) needsSettle = true;
      }
      nodes.push(fresh);
      added.push(id);
    } else if (edit.op === "update") {
      if (typeof edit.id !== "string") throw fail("update needs a node id");
      const current = node(edit.id);
      const { op: _op, id: _id, ...fields } = edit;
      for (const key of Object.keys(fields)) if (!["title", "description", "data", "position", "width", "height", "parentId"].includes(key)) throw fail(`update doesn't change ${key}`);
      if ("data" in fields && !isObject(fields.data)) throw fail("data must be an object");
      if ("title" in fields && fields.title !== null && typeof fields.title !== "string") throw fail("title must be text or null");
      if ("description" in fields && fields.description !== null && typeof fields.description !== "string") throw fail("description must be text or null");
      if ("parentId" in fields && fields.parentId !== null && typeof fields.parentId !== "string") throw fail("parentId must be a group id or null");
      const patch: Json = { ...fields };
      if ("position" in fields) patch.position = validatePosition(fields.position);
      if (isObject(patch.data)) {
        patch.data = await resolveReferences(current.type, patch.data);
        if (current.type === "document" && "path" in patch.data) {
          patch.data = { ...patch.data, path: validateDocumentPath(patch.data.path) };
        }
      }
      const reparented = edit.parentId !== undefined && edit.parentId !== (current.parentId ?? null);
      if (reparented) {
        if (edit.parentId) node(edit.parentId);
        // Into or out of a group, a node stays where it is on screen unless the edit places it.
        if (!edit.position) patch.position = within(absolute(current), edit.parentId);
      }
      if (edit.position !== undefined || reparented) autoPlaced.delete(edit.id);
      update(edit.id, patch);
      if (reparented && edit.parentId) ensureParentsFirst(nodes);
    } else if (edit.op === "remove") {
      if (typeof edit.id !== "string") throw fail("remove needs a node id");
      const current = node(edit.id);
      autoPlaced.delete(edit.id);
      for (const reader of nodes) {
        const patch = withoutSource(reader, edit.id);
        if (patch) update(reader.id, { data: patch });
      }
      edges = edges.filter((edge) => edge.source !== edit.id && edge.target !== edit.id);
      // What was in a removed group stays, where it was on screen.
      for (const child of nodes.filter((candidate) => candidate.parentId === edit.id)) update(child.id, { parentId: current.parentId ?? null, position: within(absolute(child), current.parentId) });
      nodes.splice(nodes.indexOf(nodes.find((candidate) => candidate.id === edit.id)!), 1);
    } else if (edit.op === "group") {
      if (!Array.isArray(edit.ids) || !edit.ids.length || !edit.ids.every((id) => typeof id === "string") || typeof edit.name !== "string") throw fail("group takes ids and a name");
      if ((edit.ids as string[]).some((id) => autoPlaced.has(id))) settleAutoPlaced();
      const members = (edit.ids as string[]).map(node);
      const parentId = members[0]!.parentId;
      if (members.some((member) => member.parentId !== parentId)) throw fail("Nodes in a group are all in the same group, or none, before they are grouped");
      const corners = members.map((member) => ({ ...absolute(member), ...nodeExtent(member) }));
      const left = Math.min(...corners.map((corner) => corner.x)) - 40;
      const top = Math.min(...corners.map((corner) => corner.y)) - 60;
      const width = Math.max(...corners.map((corner) => corner.x + corner.width)) + 40 - left;
      const height = Math.max(...corners.map((corner) => corner.y + corner.height)) + 40 - top;
      const groupId = newId("group", edit.id);
      // A group comes before what it holds, as the editor draws parents first.
      const at = Math.min(...members.map((member) => nodes.indexOf(member)));
      nodes.splice(at, 0, { id: groupId, type: "group", position: within({ x: left, y: top }, parentId), width: Math.min(4096, Math.max(100, width)), height: Math.min(4096, Math.max(100, height)), ...(parentId ? { parentId } : {}), data: { name: edit.name } });
      for (const [index, member] of members.entries()) {
        autoPlaced.delete(member.id);
        update(member.id, { parentId: groupId, position: { x: corners[index]!.x - left, y: corners[index]!.y - top } });
      }
      added.push(groupId);
    } else if (edit.op === "connect" || edit.op === "disconnect") {
      if (typeof edit.from !== "string" || typeof edit.to !== "string") throw fail(`${edit.op} takes from and to node ids`);
      const from = node(edit.from);
      const to = node(edit.to);
      if (edit.op === "disconnect") {
        // A line the old app drew between them goes too: it reads nothing, and only this takes it away.
        const drawn = edges.filter((edge) => edge.source === from.id && edge.target === to.id);
        edges = edges.filter((edge) => !drawn.includes(edge));
        const patch = withoutSource(to, from.id);
        if (patch) update(to.id, { data: patch });
        else if (!drawn.length) throw fail(`Node ${to.id} doesn't read node ${from.id}`);
        continue;
      }
      const field = readsAs(from, to, edit.input);
      if (!field) throw fail(to.type === "plugin" ? `Name the input of plugin node ${to.id} to connect ${from.id} to` : `A ${to.type} node can't read a ${from.type === "asset" ? `${from.data.mediaType} asset` : from.type} node`);
      const patch = withSource(to, from, field);
      if (patch) {
        update(to.id, { data: patch });
        if (autoPlaced.has(to.id)) needsSettle = true;
      }
    } else if (edit.op === "table") {
      if (typeof edit.id !== "string") throw fail("table needs a node id");
      const current = node(edit.id);
      const tableId = current.data?.tableId;
      if (current.type !== "table" || typeof tableId !== "string" || !/^[\w-]{1,100}$/.test(tableId)) throw fail(`Node ${String(edit.id)} isn't a table node`);
      if (edit.title === undefined && edit.columns === undefined && edit.rows === undefined && edit.csv === undefined) throw fail("table takes a title, columns, rows, csv or some of them");
      if (edit.csv !== undefined && (typeof edit.csv !== "string" || edit.columns !== undefined || edit.rows !== undefined)) throw fail("table's csv is text, given instead of columns and rows");
      // A CSV or a TSV (a tab in its first line): its first row the column titles, as importing one makes.
      const sheet = typeof edit.csv === "string" ? tableFromDelimited(edit.csv, edit.csv.split("\n", 1)[0]!.includes("\t") ? "\t" : ",") : { columns: edit.columns, rows: edit.rows };
      const before = tables.get(tableId) ?? (await readTable(tableId)) ?? newTable(tableId, String(current.title ?? "Untitled table"));
      const table = changeTable(before, { title: edit.title, ...sheet });
      tables.set(tableId, table);
      if (edit.title !== undefined) update(current.id, { title: table.title });
    } else if (edit.op === "restore") {
      // As `reverseEdits` gives it: whole nodes, lines, documents and tables put back as they were.
      // When `expected` is present and a node diverged concurrently (e.g. an agent generated `assetId` after a title edit),
      // revert only the fields that this edit actually changed so concurrent work is preserved.
      const ids = (value: unknown) => Array.isArray(value) && value.every((id) => typeof id === "string");
      if (
        (edit.remove !== undefined && !ids(edit.remove)) ||
        (edit.order !== undefined && !ids(edit.order)) ||
        !Array.isArray(edit.nodes ?? []) ||
        (edit.edges !== undefined && !Array.isArray(edit.edges)) ||
        (edit.expected !== undefined && !isObject(edit.expected))
      )
        throw fail("restore takes what canvas edit gave back as undo");
      const expectedMap = isObject(edit.expected) ? edit.expected : undefined;
      for (const id of (edit.remove ?? []) as string[]) nodes.splice(nodes.indexOf(node(id)), 1);
      for (const saved of (edit.nodes ?? []) as unknown[]) {
        if (!isObject(saved) || typeof saved.id !== "string" || typeof saved.type !== "string" || !isObject(saved.data)) throw fail("restore's nodes are whole nodes");
        validatePosition(saved.position);
        const at = nodes.findIndex((candidate) => candidate.id === saved.id);
        if (at < 0) {
          nodes.push(structuredClone(saved));
        } else {
          const expected = expectedMap && isObject(expectedMap[saved.id]) ? expectedMap[saved.id] : undefined;
          const restored = expected && !isDeepStrictEqual(nodes[at], expected) ? revertRecord(nodes[at]!, expected, saved) : structuredClone(saved);
          nodes.splice(at, 1, restored);
        }
      }
      if (edit.edges) edges = structuredClone(edit.edges as Json[]);
      if (edit.order) {
        const order = edit.order as string[];
        if (order.length !== nodes.length || new Set(order).size !== order.length || !nodes.every((candidate) => order.includes(candidate.id))) throw fail("restore's order names each node on the board once");
        nodes.sort((one, other) => order.indexOf(one.id) - order.indexOf(other.id));
      }
      for (const table of (edit.tables ?? []) as unknown[]) {
        if (!isTable(table)) throw fail("restore's tables are whole tables");
        tables.set(table.id, structuredClone(table));
      }
    } else throw fail(`Unknown edit ${String(edit.op)}`);
  }
  settleAutoPlaced();
  const next = { ...board, nodes, edges };
  const issue = boardIssue(next);
  if (issue) throw fail(issue);
  return { board: next, added, tables: [...tables.values()] };
}

/** The tables a change rewrote, as they were before it; new ones aren't here. */
export interface Previous {
  tables: CanvasTable[];
}

/**
 * The edit that changes `after` back into `before`: a restore with the nodes the change removed or changed as they
 * were, the ones it added to remove, the nodes' order and lines when they changed, and the tables it
 * rewrote. None when nothing changed. Applying it gives the one that redoes the change.
 */
export function reverseEdits(before: Board, after: Board, previous: Previous): Edit[] {
  const now = new Map(after.nodes.map((node) => [node.id as string, node]));
  const was = new Set(before.nodes.map((node) => node.id as string));
  const nodes = before.nodes.filter((node) => !isDeepStrictEqual(node, now.get(node.id)));
  const remove = after.nodes.filter((node) => !was.has(node.id)).map((node) => node.id as string);
  const order = before.nodes.map((node) => node.id as string);
  const reordered = !isDeepStrictEqual(order, after.nodes.map((node) => node.id));
  const lines = !isDeepStrictEqual(before.edges, after.edges);
  if (!nodes.length && !remove.length && !reordered && !lines && !previous.tables.length) return [];
  const expected: Record<string, Json> = {};
  for (const node of nodes) {
    const afterNode = now.get(node.id);
    if (afterNode) expected[node.id] = structuredClone(afterNode);
  }
  return [
    {
      op: "restore",
      nodes,
      ...(Object.keys(expected).length ? { expected } : {}),
      ...(remove.length ? { remove } : {}),
      ...(reordered ? { order } : {}),
      ...(lines ? { edges: before.edges } : {}),
      ...(previous.tables.length ? { tables: previous.tables } : {}),
    },
  ];
}
