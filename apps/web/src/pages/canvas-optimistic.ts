// Lightweight optimistic patcher for local, deterministic canvas edits (version switches, param/model/prompt edits,
// drag/resize updates, connects, disconnects, removals, and table edits) so high-frequency interactions render on
// frame 0 while `canvas_edit` persists in the background.
import type { CanvasBoardData, CanvasNode, CanvasTable } from "@omg/protocol";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const sameNode = (reference: unknown, nodeId: string) => isObject(reference) && reference.type === "node" && reference.nodeId === nodeId;
const UPDATE_FIELDS = new Set(["title", "description", "data", "position", "width", "height", "parentId"]);

/** Orders nodes so parent groups always precede their children (required by React Flow), keeping relative order when already valid. */
export function orderParentsFirst(list: CanvasNode[]): CanvasNode[] {
  const positions = new Map(list.map((node, index) => [node.id, index]));
  const needsOrder = list.some((node, index) => node.parentId !== undefined && (positions.get(node.parentId) ?? -1) > index);
  if (!needsOrder) return list;
  const byId = new Map(list.map((node) => [node.id, node]));
  const ordered: CanvasNode[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (node: CanvasNode) => {
    if (state.get(node.id)) return;
    state.set(node.id, "visiting");
    if (node.parentId) {
      const parent = byId.get(node.parentId);
      if (parent) visit(parent);
    }
    state.set(node.id, "done");
    ordered.push(node);
  };
  for (const node of list) visit(node);
  return ordered;
}

/** RFC 7396 merge patch matching `packages/engine/src/canvas/edit.ts`. */
function mergePatch(target: Json | undefined, patch: Json): Json {
  const value: Json = { ...target };
  for (const [key, change] of Object.entries(patch)) {
    if (key === "__proto__") continue;
    if (change === null) delete value[key];
    else if (isObject(change)) value[key] = mergePatch(isObject(value[key]) ? value[key] : undefined, change);
    else value[key] = Array.isArray(change) ? structuredClone(change) : change;
  }
  return value;
}

function absoluteOf(nodes: readonly CanvasNode[], current: CanvasNode | undefined, seen = new Set<string>()): { x: number; y: number } {
  if (!current) return { x: 0, y: 0 };
  const x = Number(current.position?.x) || 0;
  const y = Number(current.position?.y) || 0;
  if (!current.parentId || seen.has(current.id)) return { x, y };
  seen.add(current.id);
  const parent = absoluteOf(nodes, nodes.find((candidate) => candidate.id === current.parentId), seen);
  return { x: x + parent.x, y: y + parent.y };
}

function within(nodes: readonly CanvasNode[], point: { x: number; y: number }, parentId?: string | null): { x: number; y: number } {
  const origin = parentId ? absoluteOf(nodes, nodes.find((candidate) => candidate.id === parentId)) : { x: 0, y: 0 };
  return { x: point.x - origin.x, y: point.y - origin.y };
}

/** Data field on `toType` that stores a reference from a `fromType` node (an `asset` by its media type), matching the engine's `readsAs`. */
export function readField(fromType: string | undefined, toType: string, input?: string): string | undefined {
  const text = fromType === "text" || fromType === "document";
  const image = fromType === "image";
  const model = fromType === "model" || fromType === "model-3d" || fromType === "animate-3d";
  if (toType === "plugin") return input ? `inputs.${input}` : undefined;
  if (toType === "text" || toType === "document") return text || image ? "references" : undefined;
  if (text && ["image", "video", "audio", "model-3d"].includes(toType)) return "promptSource";
  if (toType === "image") return image ? "images" : undefined;
  if (toType === "model-3d") return image ? "images" : model ? "source" : undefined;
  if (toType === "animate-3d") return model ? "source" : undefined;
  if (toType === "video") return image || fromType === "video" || fromType === "audio" ? "references" : undefined;
  return undefined;
}

function withSource(to: CanvasNode, from: CanvasNode, field: string): Json | undefined {
  const reference = { type: "node", nodeId: from.id };
  const data = to.data;
  if (field === "promptSource" || field === "source") return sameNode(data[field], from.id) ? undefined : { [field]: reference };
  const key = field.startsWith("inputs.") ? field.slice(7) : undefined;
  const raw = key ? (isObject(data.inputs) ? data.inputs[key] : undefined) : data[field];
  const list: unknown[] = Array.isArray(raw) ? raw : [];
  if (list.some((item) => sameNode(item, from.id))) return undefined;
  return key ? { inputs: { [key]: [...list, reference] } } : { [field]: [...list, reference] };
}

function withoutSource(node: CanvasNode, nodeId: string): Json | undefined {
  const data = node.data;
  const patch: Json = {};
  for (const key of ["promptSource", "source"]) if (sameNode(data[key], nodeId)) patch[key] = null;
  for (const key of ["images", "references"]) {
    const list = data[key];
    if (Array.isArray(list) && list.some((reference) => sameNode(reference, nodeId))) patch[key] = list.filter((reference) => !sameNode(reference, nodeId));
  }
  for (const key of ["inputs", "referenceMentions"]) {
    const map = isObject(data[key]) ? data[key] : undefined;
    if (!map) continue;
    const changed: Json = {};
    for (const [name, value] of Object.entries(map)) {
      if (Array.isArray(value) && value.some((reference) => sameNode(reference, nodeId))) changed[name] = value.filter((reference) => !sameNode(reference, nodeId));
      else if (sameNode(value, nodeId)) changed[name] = null;
    }
    if (Object.keys(changed).length) patch[key] = changed;
  }
  return Object.keys(patch).length ? patch : undefined;
}

function hasUnresolvedLibraryPath(type: string, data: Json): boolean {
  const field = type === "video" ? "references" : type === "image" || type === "model-3d" ? "images" : undefined;
  if (!field || !Array.isArray(data[field])) return false;
  return (data[field] as unknown[]).some((item) => isObject(item) && item.type === "library" && typeof item.path === "string" && typeof item.assetId !== "string");
}

function isFullColumns(value: unknown): value is CanvasTable["columns"] {
  return (
    Array.isArray(value) &&
    value.every(
      (column) =>
        isObject(column) &&
        typeof column.id === "string" &&
        typeof column.title === "string" &&
        (column.type === "text" || column.type === "number" || column.type === "boolean"),
    )
  );
}

function isFullRows(value: unknown): value is CanvasTable["rows"] {
  return Array.isArray(value) && value.every((row) => isObject(row) && typeof row.id === "string" && isObject(row.cells));
}

/**
 * Applies a batch of deterministic local edits onto `data` without waiting for `canvas_edit` + `canvas.changed`.
 * Returns `undefined` for server-computed operations (`add`, `group`, `restore`, CSV table imports, uncached asset switches, or invalid targets).
 */
export function applyOptimisticEdits(
  data: CanvasBoardData,
  edits: readonly unknown[],
  knownAssets?: ReadonlyMap<string, CanvasBoardData["assets"][string]>,
): CanvasBoardData | undefined {
  if (!data.board || !edits.length) return undefined;
  // Share untouched node/edge references structurally so `toFlow()` short-circuits on unchanged nodes.
  let nodes: CanvasNode[] = [...data.board.nodes];
  let edges = data.board.edges;
  let assets: CanvasBoardData["assets"] = data.assets;
  let tables: CanvasBoardData["tables"] = data.tables;
  let assetsCopied = false;
  let tablesCopied = false;

  for (const raw of edits) {
    if (!isObject(raw) || typeof raw.op !== "string") return undefined;
    const op = raw.op;
    if (op === "update") {
      if (typeof raw.id !== "string") return undefined;
      const at = nodes.findIndex((candidate) => candidate.id === raw.id);
      if (at < 0) return undefined;
      const current = nodes[at]!;
      const { op: _op, id: _id, ...fields } = raw;
      for (const key of Object.keys(fields)) if (!UPDATE_FIELDS.has(key)) return undefined;
      if (isObject(fields.data)) {
        if (hasUnresolvedLibraryPath(current.type, fields.data)) return undefined;
        if (current.type === "document" && "path" in fields.data) return undefined;
      }
      const patch: Json = { ...fields };
      const reparented = raw.parentId !== undefined && raw.parentId !== (current.parentId ?? null);
      if (reparented) {
        if (raw.parentId !== null && (typeof raw.parentId !== "string" || !nodes.some((candidate) => candidate.id === raw.parentId))) return undefined;
        if (raw.position === undefined) patch.position = within(nodes, absoluteOf(nodes, current), raw.parentId as string | null);
      }
      nodes[at] = mergePatch(current as unknown as Json, patch) as unknown as CanvasNode;
      if (reparented && raw.parentId) nodes = orderParentsFirst(nodes);
      if (isObject(fields.data) && typeof fields.data.assetId === "string") {
        const nextAssetId = fields.data.assetId;
        if (!(nextAssetId in assets)) {
          const cached = knownAssets?.get(nextAssetId);
          if (!cached) return undefined;
          if (!assetsCopied) {
            assets = { ...assets };
            assetsCopied = true;
          }
          assets[nextAssetId] = cached;
        }
      }
    } else if (op === "connect") {
      if (typeof raw.from !== "string" || typeof raw.to !== "string") return undefined;
      const from = nodes.find((candidate) => candidate.id === raw.from);
      const toAt = nodes.findIndex((candidate) => candidate.id === raw.to);
      if (!from || toAt < 0) return undefined;
      const to = nodes[toAt]!;
      const fromType = from.type === "asset" ? (typeof from.data.mediaType === "string" ? from.data.mediaType : undefined) : from.type;
      const field = readField(fromType, to.type, typeof raw.input === "string" ? raw.input : undefined);
      if (!field) return undefined;
      const dataPatch = withSource(to, from, field);
      if (dataPatch) nodes[toAt] = { ...to, data: mergePatch(to.data, dataPatch) };
    } else if (op === "disconnect") {
      if (typeof raw.from !== "string" || typeof raw.to !== "string") return undefined;
      const from = nodes.find((candidate) => candidate.id === raw.from);
      const toAt = nodes.findIndex((candidate) => candidate.id === raw.to);
      if (!from || toAt < 0) return undefined;
      const to = nodes[toAt]!;
      const beforeEdges = edges.length;
      edges = edges.filter((edge) => !(edge.source === from.id && edge.target === to.id));
      const dataPatch = withoutSource(to, from.id);
      if (dataPatch) nodes[toAt] = { ...to, data: mergePatch(to.data, dataPatch) };
      else if (edges.length === beforeEdges) return undefined;
    } else if (op === "remove") {
      if (typeof raw.id !== "string") return undefined;
      const at = nodes.findIndex((candidate) => candidate.id === raw.id);
      if (at < 0) return undefined;
      const current = nodes[at]!;
      for (let index = 0; index < nodes.length; index++) {
        const reader = nodes[index]!;
        const patch = withoutSource(reader, current.id);
        if (patch) nodes[index] = { ...reader, data: mergePatch(reader.data, patch) };
      }
      edges = edges.filter((edge) => edge.source !== current.id && edge.target !== current.id);
      for (let index = 0; index < nodes.length; index++) {
        const child = nodes[index]!;
        if (child.parentId !== current.id) continue;
        nodes[index] = mergePatch(child as unknown as Json, {
          parentId: current.parentId ?? null,
          position: within(nodes, absoluteOf(nodes, child), current.parentId ?? null),
        }) as unknown as CanvasNode;
      }
      nodes.splice(at, 1);
    } else if (op === "table") {
      if (typeof raw.id !== "string" || raw.csv !== undefined) return undefined;
      const at = nodes.findIndex((candidate) => candidate.id === raw.id);
      if (at < 0) return undefined;
      const current = nodes[at]!;
      const tableId = current.type === "table" && typeof current.data.tableId === "string" ? current.data.tableId : undefined;
      if (!tableId || !tables[tableId]) return undefined;
      const nextTable: CanvasTable = { ...tables[tableId]! };
      if (raw.title !== undefined) {
        if (typeof raw.title !== "string") return undefined;
        const title = raw.title.trim().slice(0, 200) || "Untitled table";
        nextTable.title = title;
        nodes[at] = { ...current, title };
      }
      if (raw.columns !== undefined) {
        if (!isFullColumns(raw.columns)) return undefined;
        nextTable.columns = structuredClone(raw.columns);
      }
      if (raw.rows !== undefined) {
        if (!isFullRows(raw.rows)) return undefined;
        nextTable.rows = structuredClone(raw.rows);
      }
      if (!tablesCopied) {
        tables = { ...tables };
        tablesCopied = true;
      }
      tables[tableId] = nextTable;
    } else {
      return undefined;
    }
  }

  return {
    ...data,
    board: { ...data.board, nodes, edges },
    assets,
    tables,
  };
}
