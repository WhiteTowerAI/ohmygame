import { Errors } from "typebox/value";
import type { AssetCanvasEdge, AssetCanvasNode } from "../contracts.js";
import { ASSET_CANVAS_SCHEMA } from "../asset-canvas-schema.js";
import { validateAssetCanvasDocument } from "../asset-canvas.js";
import { boardContentValidator } from "../canvas-validators.js";
import { canvasNodeLayout } from "../canvas-node-layout.js";
import { sameJson } from "../same-json.js";

/** A board as its file stores it: each node with its place, without this computer's view. */
export interface CanvasBoardContent {
  id: string;
  version: 2;
  viewport: { width: number; height: number };
  nodes: AssetCanvasNode[];
  edges: AssetCanvasEdge[];
}

/**
 * One change to a board. Moving, resizing, grouping and choosing a node's current version are updates
 * (`position`, `width`/`height`, `parentId`, `data.assetId`); connecting is adding an edge.
 *
 * `patch` is a JSON Merge Patch (RFC 7396) of the node without its `id` and `type`: objects merge key by key,
 * `null` removes a key, anything else replaces it.
 */
export type CanvasOp =
  | { op: "add-node"; node: AssetCanvasNode; index?: number }
  | { op: "update-node"; id: string; patch: Record<string, unknown> }
  | { op: "remove-node"; id: string }
  | { op: "add-edge"; edge: AssetCanvasEdge; index?: number }
  | { op: "remove-edge"; id: string };

export const MAX_CANVAS_OPS = 500;

const id = { type: "string", minLength: 1, maxLength: 120 } as const;
const index = { type: "integer", minimum: 0 } as const;
const object = { type: "object", required: ["id"], properties: { id } } as const;
const op = (name: string, properties: object, required: string[]) =>
  ({ type: "object", additionalProperties: false, required: ["op", ...required], properties: { op: { const: name }, ...properties } });
/** The shape of a list of operations; what they add is checked against the board when they are applied. */
export const CANVAS_OPS_SCHEMA = {
  type: "array", minItems: 1, maxItems: MAX_CANVAS_OPS,
  items: {
    oneOf: [
      op("add-node", { node: object, index }, ["node"]),
      op("update-node", { id, patch: { type: "object" } }, ["id", "patch"]),
      op("remove-node", { id }, ["id"]),
      op("add-edge", { edge: object, index }, ["edge"]),
      op("remove-edge", { id }, ["id"]),
    ],
  },
} as const;

/** `conflict`: the operation names a node or edge the board doesn't have, or already has. */
export class CanvasOpError extends Error {
  constructor(message: string, readonly conflict = false) { super(message); }
}

/**
 * Applies operations in order to a copy of a board and checks the result once, so a list may pass through
 * states that aren't valid, such as removing a node before the references to it. `inverse` undoes them.
 * Without `check`, as while building a list, the result is left unchecked.
 */
export function applyCanvasOps(board: CanvasBoardContent, ops: readonly CanvasOp[], { check = true } = {}): { board: CanvasBoardContent; inverse: CanvasOp[] } {
  const nodes = [...board.nodes], edges = [...board.edges], inverse: CanvasOp[] = [];
  const find = <T extends { id: string }>(items: T[], kind: string, itemId: string) => {
    const at = items.findIndex((item) => item.id === itemId);
    if (at < 0) throw new CanvasOpError(`The board has no ${kind} ${itemId}`, true);
    return at;
  };
  const add = <T extends { id: string }>(items: T[], kind: string, item: T, at = items.length) => {
    if (items.some((existing) => existing.id === item.id)) throw new CanvasOpError(`The board already has ${kind} ${item.id}`, true);
    items.splice(Math.min(at, items.length), 0, item);
  };
  for (const change of ops) {
    if (change.op === "add-node") { add(nodes, "node", change.node, change.index); inverse.push({ op: "remove-node", id: change.node.id }); }
    else if (change.op === "remove-node") { const at = find(nodes, "node", change.id); inverse.push({ op: "add-node", node: nodes.splice(at, 1)[0]!, index: at }); }
    else if (change.op === "add-edge") { add(edges, "edge", change.edge, change.index); inverse.push({ op: "remove-edge", id: change.edge.id }); }
    else if (change.op === "remove-edge") { const at = find(edges, "edge", change.id); inverse.push({ op: "add-edge", edge: edges.splice(at, 1)[0]!, index: at }); }
    else {
      const at = find(nodes, "node", change.id);
      if (!isObject(change.patch) || "id" in change.patch || "type" in change.patch) throw new CanvasOpError(`Node ${change.id}: a patch is an object that doesn't change id or type`);
      const [node, undo] = mergePatch(nodes[at] as unknown as Record<string, unknown>, change.patch);
      nodes[at] = node as unknown as AssetCanvasNode;
      inverse.push({ op: "update-node", id: change.id, patch: undo });
    }
  }
  const next = { ...board, nodes, edges }, issue = check ? canvasBoardIssue(next) : undefined;
  if (issue) throw new CanvasOpError(issue);
  return { board: next, inverse: inverse.reverse() };
}

/** Why a board can't be saved, or undefined when it can; a problem in a node names the node. */
export function canvasBoardIssue({ id: _id, ...content }: CanvasBoardContent): string | undefined {
  const where = (pointer: string) => pointer.replace(/^\/nodes\/(\d+)(\/|$)/, (_match, at: string, rest: string) => `Node ${content.nodes[Number(at)]?.id ?? at}${rest ? ` ${rest}` : ""}`) || "/";
  if (!boardContentValidator.Check(content)) {
    // Each node type's schema is an "else" branch, which adds a line saying only that the node didn't match.
    const issues = [...Errors(ASSET_CANVAS_SCHEMA, content)], specific = issues.filter((issue) => !issue.message.includes('"else"'));
    return (specific.length ? specific : issues).slice(0, 3).map((issue) => `${where(issue.instancePath)}: ${issue.message}`).join("; ");
  }
  const layout = Object.fromEntries(content.nodes.map((node) => [node.id, canvasNodeLayout(node)]));
  try { validateAssetCanvasDocument({ ...content, editorLayout: { version: 1, nodes: layout, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" } }); }
  catch (cause) { return cause instanceof Error ? cause.message : String(cause); }
  return undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The operations that turn one board into another, so an editor can make a change with the same rules it always
 * used and send only what changed. Nodes added go where `after` has them; an edge or a node that changed type is
 * removed and added again.
 */
export function canvasDiffOps(before: Pick<CanvasBoardContent, "nodes" | "edges">, after: Pick<CanvasBoardContent, "nodes" | "edges">): CanvasOp[] {
  const ops: CanvasOp[] = [], updates: CanvasOp[] = [], added: CanvasOp[] = [];
  const old = new Map(before.nodes.map((node) => [node.id, node])), next = new Map(after.nodes.map((node) => [node.id, node]));
  const oldEdges = new Map(before.edges.map((edge) => [edge.id, edge])), nextEdges = new Map(after.edges.map((edge) => [edge.id, edge]));
  const changedEdge = (id: string) => !sameJson(oldEdges.get(id), nextEdges.get(id));
  for (const edge of before.edges) if (changedEdge(edge.id)) ops.push({ op: "remove-edge", id: edge.id });
  for (const node of before.nodes) if (next.get(node.id)?.type !== node.type) ops.push({ op: "remove-node", id: node.id });
  for (const [index, node] of after.nodes.entries()) {
    const previous = old.get(node.id);
    if (previous?.type !== node.type) { added.push({ op: "add-node", node, index }); continue; }
    const { id: _id, type: _type, ...from } = previous, { id: _nextId, type: _nextType, ...to } = node;
    const patch = mergePatchBetween(from, to);
    if (patch) updates.push({ op: "update-node", id: node.id, patch });
  }
  ops.push(...added, ...updates);
  for (const edge of after.edges) if (changedEdge(edge.id)) ops.push({ op: "add-edge", edge });
  return ops;
}

/** The JSON Merge Patch that turns `from` into `to`, or undefined when they are the same; lists are replaced whole. */
function mergePatchBetween(from: Record<string, unknown>, to: Record<string, unknown>): Record<string, unknown> | undefined {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(from)) if (!Object.hasOwn(to, key) || to[key] === undefined) { if (from[key] !== undefined) patch[key] = null; }
  for (const [key, value] of Object.entries(to)) {
    if (value === undefined) continue;
    const previous = from[key];
    if (isObject(previous) && isObject(value)) { const inner = mergePatchBetween(previous, value); if (inner) patch[key] = inner; }
    else if (!sameJson(previous, value)) patch[key] = value;
  }
  return Object.keys(patch).length ? patch : undefined;
}


/** The patched value, and the patch that turns it back. */
export function mergePatch(target: Record<string, unknown> | undefined, patch: Record<string, unknown>): [Record<string, unknown>, Record<string, unknown>] {
  const value: Record<string, unknown> = { ...target }, undo: Record<string, unknown> = {};
  for (const [key, change] of Object.entries(patch)) {
    if (key === "__proto__") throw new CanvasOpError("A patch can't set __proto__");
    const before = target && Object.hasOwn(target, key) ? target[key] : undefined;
    if (change === null) {
      if (before === undefined) continue;
      delete value[key];
      undo[key] = before;
    } else if (isObject(change)) {
      const [next, back] = mergePatch(isObject(before) ? before : undefined, change);
      value[key] = next;
      undo[key] = isObject(before) ? back : before ?? null;
    } else {
      value[key] = change;
      undo[key] = before ?? null;
    }
  }
  return [value, undo];
}
