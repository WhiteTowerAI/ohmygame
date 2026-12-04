import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import type { AssetCanvasNode, AssetCanvasNodeType, AssetCanvasPosition } from "../shared/contracts.js";
import { applyCanvasOps, mergePatch, type CanvasBoardContent, type CanvasOp } from "../shared/canvas-core/ops.js";
import { createAssetGenerationNode } from "../shared/asset-canvas.js";
import { RESIZABLE_CANVAS_NODE_SIZES, isResizableCanvasNodeType } from "../shared/canvas-node-layout.js";
import { DEFAULT_CHARACTER_HEIGHT_METERS } from "../shared/generation-config.js";
import { fitCanvasLayout } from "../shared/canvas-workspace.js";
import { createCanvasDocument, type CanvasMarkdownDocument } from "../shared/canvas-document.js";

const NODE_TYPES = ["text", "image", "video", "audio", "model-3d", "animate-3d", "asset", "file", "document", "table", "group", "plugin"] as const;
const id = Type.String({ minLength: 1, maxLength: 120 });
const position = Type.Object({ x: Type.Number(), y: Type.Number() }, { description: "Inside a group, relative to the group." });
const size = Type.Number({ minimum: 100, maximum: 4096 });
const data = Type.Record(Type.String(), Type.Unknown(), { description: "The node's data fields; for update, a JSON Merge Patch: objects merge key by key and null removes a key." });

/** What canvas_edit takes: edits an agent can write without knowing a node's every required field. */
export const CANVAS_EDIT_SCHEMA = Type.Array(Type.Union([
  Type.Object({
    op: Type.Literal("add"), type: Type.Union(NODE_TYPES.map((type) => Type.Literal(type))),
    id: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,100}$", description: "Name the node to refer to it in later edits of the same call; otherwise one is made." })),
    title: Type.Optional(Type.String({ maxLength: 200 })), description: Type.Optional(Type.String({ maxLength: 2000 })),
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: "asset and file nodes: the project file (or, for file, folder) they show." })),
    markdown: Type.Optional(Type.String({ maxLength: 2_000_000, description: "document nodes without data.documentId: the body of a new document, titled by title." })),
    data: Type.Optional(data), position: Type.Optional(position), width: Type.Optional(size), height: Type.Optional(size), parentId: Type.Optional(id),
  }, { additionalProperties: false }),
  Type.Object({
    op: Type.Literal("update"), id,
    title: Type.Optional(Type.Union([Type.String({ maxLength: 200 }), Type.Null()])), description: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
    data: Type.Optional(data), position: Type.Optional(position),
    width: Type.Optional(Type.Union([size, Type.Null()])), height: Type.Optional(Type.Union([size, Type.Null()])),
    parentId: Type.Optional(Type.Union([id, Type.Null()], { description: "Moves the node into a group, or out of its group with null, where it stays on screen." })),
  }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("remove"), id }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("group"), ids: Type.Array(id, { minItems: 1, uniqueItems: true }), name: Type.String({ minLength: 1, maxLength: 120 }), id: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,100}$" })) }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("connect"), from: id, to: id, input: Type.Optional(Type.String({ description: "A plugin node's input to connect to." })) }, { additionalProperties: false }),
  Type.Object({ op: Type.Literal("disconnect"), from: id, to: id }, { additionalProperties: false }),
]), { minItems: 1, maxItems: 200 });
export type CanvasEdit = Static<typeof CANVAS_EDIT_SCHEMA>[number];

export class CanvasEditError extends Error {}

/** The board size a node takes up, for laying out a group around it; media nodes size to their content. */
const extent = (node: AssetCanvasNode) => ({
  width: node.width ?? (isResizableCanvasNodeType(node.type) ? RESIZABLE_CANVAS_NODE_SIZES[node.type].width : 340),
  height: node.height ?? (isResizableCanvasNodeType(node.type) ? RESIZABLE_CANVAS_NODE_SIZES[node.type].height : 420),
});

/** A new node's data before what the edit gives. */
function defaults(type: AssetCanvasNodeType): Record<string, unknown> {
  if (type === "image" || type === "video" || type === "audio" || type === "model-3d") return createAssetGenerationNode(type, { x: 0, y: 0 }).data;
  if (type === "text") return { text: "", instruction: "" };
  if (type === "animate-3d") return { params: { heightMeters: DEFAULT_CHARACTER_HEIGHT_METERS }, actionIds: [] };
  if (type === "plugin") return { params: {}, inputs: {} };
  return {};
}

/** Where a node reads another from, by the two nodes' types; undefined when it can't. */
function readsAs(from: AssetCanvasNode, to: AssetCanvasNode, input?: string): string | undefined {
  const media = from.type === "asset" ? from.data.mediaType : from.type;
  const text = from.type === "text" || from.type === "document", image = media === "image", model = media === "model" || media === "model-3d" || media === "animate-3d";
  if (to.type === "plugin") return input && `inputs.${input}`;
  if (to.type === "text" || to.type === "document") return text || image ? "references" : undefined;
  if (text && (to.type === "image" || to.type === "video" || to.type === "audio" || to.type === "model-3d")) return "promptSource";
  if (to.type === "image") return image ? "images" : undefined;
  if (to.type === "model-3d") return image ? "images" : model ? "source" : undefined;
  if (to.type === "animate-3d") return model ? "source" : undefined;
  if (to.type === "video") return image || media === "video" ? "references" : undefined;
  return undefined;
}

const sameNode = (reference: unknown, nodeId: string) => (reference as { type?: string; nodeId?: string } | undefined)?.type === "node" && (reference as { nodeId: string }).nodeId === nodeId;

/** The data patch that drops what a node reads from `nodeId`, or undefined when it reads nothing from it. */
function withoutSource(node: AssetCanvasNode, nodeId: string): Record<string, unknown> | undefined {
  const data = node.data as Record<string, unknown>, patch: Record<string, unknown> = {};
  for (const key of ["promptSource", "source"]) if (sameNode(data[key], nodeId)) patch[key] = null;
  for (const key of ["images", "references"]) {
    const list = data[key];
    if (Array.isArray(list) && list.some((reference) => sameNode(reference, nodeId))) patch[key] = list.filter((reference) => !sameNode(reference, nodeId));
  }
  for (const key of ["inputs", "referenceMentions"] as const) {
    const entries = data[key] as Record<string, unknown> | undefined, changed: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(entries ?? {})) {
      if (Array.isArray(value) && value.some((reference) => sameNode(reference, nodeId))) changed[name] = value.filter((reference) => !sameNode(reference, nodeId));
      else if (sameNode(value, nodeId)) changed[name] = null;
    }
    if (Object.keys(changed).length) patch[key] = changed;
  }
  return Object.keys(patch).length ? patch : undefined;
}

/**
 * Works out the operations for a call of canvas_edit on the board as it is. `media` records a project file and
 * says what it is. Returns the operations, the IDs of the nodes the call added, by edit, and the new documents
 * their nodes show, for the caller to write once the operations are known to apply.
 */
export async function canvasEditOps(board: CanvasBoardContent, edits: readonly CanvasEdit[], media: (file: string) => Promise<{ assetId: string; mediaType: "image" | "video" | "audio" | "model" }>): Promise<{ ops: CanvasOp[]; added: string[]; documents: CanvasMarkdownDocument[] }> {
  let work = board;
  const ops: CanvasOp[] = [], added: string[] = [], documents: CanvasMarkdownDocument[] = [];
  const push = (...next: CanvasOp[]) => { work = applyCanvasOps(work, next, { check: false }).board; ops.push(...next); };
  const node = (nodeId: string) => {
    const found = work.nodes.find((candidate) => candidate.id === nodeId);
    if (!found) throw new CanvasEditError(`The board has no node ${nodeId}`);
    return found;
  };
  /** Where a node is on the board, outside any group. */
  const absolute = (current: AssetCanvasNode | undefined): AssetCanvasPosition => {
    if (!current) return { x: 0, y: 0 };
    const parent = current.parentId ? absolute(work.nodes.find((candidate) => candidate.id === current.parentId)) : { x: 0, y: 0 };
    return { x: current.position.x + parent.x, y: current.position.y + parent.y };
  };
  const within = (point: AssetCanvasPosition, parentId?: string | null) => {
    const origin = parentId ? absolute(node(parentId)) : { x: 0, y: 0 };
    return { x: point.x - origin.x, y: point.y - origin.y };
  };
  const newId = (type: string, wanted?: string) => {
    if (wanted && work.nodes.some((candidate) => candidate.id === wanted)) throw new CanvasEditError(`The board already has a node ${wanted}`);
    return wanted ?? `${type}-${randomUUID().slice(0, 8)}`;
  };
  for (const edit of edits) {
    if (edit.op === "add") {
      const nodeId = newId(edit.type, edit.id);
      let data = mergePatch(defaults(edit.type), edit.data ?? {})[0];
      if (edit.path && edit.type === "asset") data = { ...data, ...await media(edit.path) };
      else if (edit.path && edit.type === "file") data = { ...data, path: edit.path };
      else if (edit.path) throw new CanvasEditError(`Only asset and file nodes take a path; give a ${edit.type} node's inputs with connect`);
      if (edit.type === "document" && data.documentId === undefined) {
        const document = { ...createCanvasDocument(edit.title?.trim() || "Untitled document"), markdown: edit.markdown ?? "" };
        documents.push(document);
        data = { ...data, documentId: document.id };
      } else if (edit.markdown !== undefined) throw new CanvasEditError("Only a new document node takes markdown; edit an existing document's file");
      if (edit.type === "group" && data.name === undefined) data = { ...data, name: edit.title ?? "Group" };
      if (edit.parentId) node(edit.parentId);
      const size = edit.type === "group" ? RESIZABLE_CANVAS_NODE_SIZES.group : {};
      const fresh = {
        id: nodeId, type: edit.type, position: { x: 0, y: 0 }, ...size,
        ...(edit.width !== undefined ? { width: edit.width } : {}), ...(edit.height !== undefined ? { height: edit.height } : {}),
        ...(edit.parentId ? { parentId: edit.parentId } : {}), ...(edit.title ? { title: edit.title } : {}), ...(edit.description ? { description: edit.description } : {}), data,
      } as unknown as AssetCanvasNode;
      // A node not placed goes beside the others, or at the top of the group it is in.
      fresh.position = edit.position ?? (edit.parentId ? { x: 40, y: 60 } : fitCanvasLayout([...work.nodes.filter((other) => !other.parentId), fresh], { version: 1, nodes: Object.fromEntries(work.nodes.filter((other) => !other.parentId).map((other) => [other.id, other.position])), viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" }).nodes[nodeId]!);
      push({ op: "add-node", node: fresh });
      added.push(nodeId);
    } else if (edit.op === "update") {
      const current = node(edit.id), { op: _op, id: _id, ...fields } = edit, patch: Record<string, unknown> = { ...fields };
      if (edit.parentId !== undefined && edit.parentId !== (current.parentId ?? null)) {
        if (edit.parentId) node(edit.parentId);
        // Moving into or out of a group keeps the node where it is on screen unless the edit places it.
        if (!edit.position) patch.position = within(absolute(current), edit.parentId);
      }
      push({ op: "update-node", id: edit.id, patch });
    } else if (edit.op === "remove") {
      const current = node(edit.id);
      for (const reader of work.nodes) { const patch = withoutSource(reader, edit.id); if (patch) push({ op: "update-node", id: reader.id, patch: { data: patch } }); }
      for (const edge of work.edges.filter((edge) => edge.source === edit.id || edge.target === edit.id)) push({ op: "remove-edge", id: edge.id });
      // What was in a removed group stays, where it was on screen.
      for (const child of work.nodes.filter((candidate) => candidate.parentId === edit.id)) push({ op: "update-node", id: child.id, patch: { parentId: current.parentId ?? null, position: within(absolute(child), current.parentId) } });
      push({ op: "remove-node", id: edit.id });
    } else if (edit.op === "group") {
      const members = edit.ids.map(node), parentId = members[0]!.parentId;
      if (members.some((member) => member.parentId !== parentId)) throw new CanvasEditError("Nodes in a group are all in the same group, or none, before they are grouped");
      const corners = members.map((member) => ({ ...absolute(member), ...extent(member) }));
      const left = Math.min(...corners.map((corner) => corner.x)) - 40, top = Math.min(...corners.map((corner) => corner.y)) - 60;
      const width = Math.max(...corners.map((corner) => corner.x + corner.width)) + 40 - left, height = Math.max(...corners.map((corner) => corner.y + corner.height)) + 40 - top;
      const groupId = newId("group", edit.id);
      // A group comes before what it holds, as the editor draws parents first.
      push({ op: "add-node", index: Math.min(...members.map((member) => work.nodes.indexOf(member))), node: { id: groupId, type: "group", position: within({ x: left, y: top }, parentId), width: Math.min(4096, Math.max(100, width)), height: Math.min(4096, Math.max(100, height)), ...(parentId ? { parentId } : {}), data: { name: edit.name } } });
      for (const [index, member] of members.entries()) push({ op: "update-node", id: member.id, patch: { parentId: groupId, position: { x: corners[index]!.x - left, y: corners[index]!.y - top } } });
      added.push(groupId);
    } else {
      const from = node(edit.from), to = node(edit.to);
      if (edit.op === "disconnect") {
        const patch = withoutSource(to, from.id);
        if (!patch) throw new CanvasEditError(`Node ${to.id} doesn't read node ${from.id}`);
        push({ op: "update-node", id: to.id, patch: { data: patch } });
        continue;
      }
      const field = readsAs(from, to, edit.input);
      if (!field) throw new CanvasEditError(to.type === "plugin" ? `Name the input of plugin node ${to.id} to connect ${from.id} to` : `A ${to.type} node can't read a ${from.type === "asset" ? `${from.data.mediaType} asset` : from.type} node`);
      const reference = { type: "node", nodeId: from.id }, data = to.data as Record<string, unknown>;
      if (field === "promptSource" || field === "source") { push({ op: "update-node", id: to.id, patch: { data: { [field]: reference } } }); continue; }
      const [list, key] = field.startsWith("inputs.") ? [((data.inputs as Record<string, unknown[]>)[field.slice(7)] ?? []), field.slice(7)] : [(data[field] as unknown[] | undefined) ?? [], undefined];
      if (list.some((item) => sameNode(item, from.id))) continue;
      push({ op: "update-node", id: to.id, patch: { data: key ? { inputs: { [key]: [...list, reference] } } : { [field]: [...list, reference] } } });
    }
  }
  return { ops, added, documents };
}
