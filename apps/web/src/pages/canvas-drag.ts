// Pure geometry and cloning helpers for canvas drag interaction: alignment guide snapping during single-node drag,
// reparenting nodes dragged into or out of groups, expanding ancestor groups bottom-up, and Option/Alt-drag cloning.
import type { CanvasNode, CanvasTable } from "@omg/protocol";

/** Minimum flow-space drag distance (px) before Option/Alt-drag commits a duplicate instead of cancelling. */
export const ALT_COPY_MIN_DISTANCE = 8;

const STRIPPED_CLONE_DATA_KEYS = new Set([
  "id",
  "jobId",
  "status",
  "error",
  "startedAt",
  "by",
]);

export interface CloneNodeOptions {
  /** Fresh node id for the `canvas_edit` `add` op; omitted when the engine should mint one. */
  id?: string;
  /** Parent group id for the cloned node (omit for top-level placement). */
  parentId?: string;
  /** Table title, columns & rows when cloning a `table` node so `canvas_edit` creates an independent table copy. */
  table?: Pick<CanvasTable, "title" | "columns" | "rows">;
  /** Optional node-reference remapper (e.g. preserving internal wires inside a duplicated group); returning undefined drops the ref. */
  remapNodeRef?: (nodeId: string) => string | undefined;
}

export interface DuplicateNodeEdit {
  op: "add";
  id?: string;
  type: string;
  position: { x: number; y: number };
  width?: number;
  height?: number;
  parentId?: string;
  title?: string;
  description?: string;
  columns?: CanvasTable["columns"];
  rows?: CanvasTable["rows"];
  data: Record<string, unknown>;
}

/**
 * Recursively copies `value`, rewriting every `{ type: "node", nodeId }` reference via `remapNodeRef`
 * and dropping references when `remapNodeRef` is omitted or returns `undefined`.
 */
export function remapNodeRefs<T>(
  value: T,
  remapNodeRef?: (nodeId: string) => string | undefined,
): T {
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.map(walk).filter((entry) => entry !== undefined);
    }
    if (!item || typeof item !== "object") return item;
    const record = item as Record<string, unknown>;
    if (record.type === "node" && typeof record.nodeId === "string") {
      const mapped = remapNodeRef?.(record.nodeId);
      return mapped ? { ...record, nodeId: mapped } : undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const next = walk(entry);
      if (next !== undefined) out[key] = next;
    }
    return out;
  };
  return walk(value) as T;
}

/**
 * Builds a clean `canvas_edit` `add` payload for duplicating `node` at `position`.
 * Preserves authored fields (`type`, `title`, `description`, `width`, `height`, `data.text`, `data.prompt`,
 * `data.model`, `data.params`, `data.assetId`, library refs, table `title`/`columns`/`rows`, etc.) while
 * stripping runtime/transient fields (`id`, `jobId`, `status`, `error`, `startedAt`, `by`) and dropping
 * external `{ type: "node", nodeId }` links (including `data.source`) unless remapped via `options.remapNodeRef`.
 */
export function cloneNodeForDuplicate(
  node: CanvasNode,
  position: { x: number; y: number },
  options: CloneNodeOptions = {},
): DuplicateNodeEdit {
  const data: Record<string, unknown> = {};
  const rawData = node.data && typeof node.data === "object" ? node.data : {};
  for (const [key, value] of Object.entries(rawData)) {
    if (STRIPPED_CLONE_DATA_KEYS.has(key)) continue;
    if (node.type === "table" && key === "tableId") continue;
    if (value === undefined) continue;
    const cloned = remapNodeRefs(structuredClone(value), options.remapNodeRef);
    if (cloned !== undefined) data[key] = cloned;
  }
  const title = node.title || (node.type === "table" ? options.table?.title : undefined);
  return {
    op: "add",
    ...(options.id ? { id: options.id } : {}),
    type: node.type,
    position: { x: Math.round(position.x), y: Math.round(position.y) },
    ...(title ? { title } : {}),
    ...(node.description ? { description: node.description } : {}),
    ...(node.width !== undefined ? { width: node.width } : {}),
    ...(node.height !== undefined ? { height: node.height } : {}),
    ...(options.parentId ? { parentId: options.parentId } : {}),
    ...(node.type === "table" && options.table
      ? {
          columns: structuredClone(options.table.columns),
          rows: structuredClone(options.table.rows),
        }
      : {}),
    data,
  };
}

export interface DragNode {
  id: string;
  type: string;
  parentId: string | null;
  position: { x: number; y: number };
  width: number;
  height: number;
}

export interface DragEdit {
  op: "update";
  id: string;
  parentId?: string | null;
  position: { x: number; y: number };
  width?: number;
  height?: number;
}

// Matches `packages/engine/src/canvas/edit.ts` group creation padding and bounds.
export const GROUP_EXPAND_PAD = 40;
export const GROUP_EXPAND_TOP_PAD = 60;
export const MAX_GROUP_SIZE = 4096;
/** Snap distance in flow-space pixels when aligning a dragged node against siblings. */
export const SNAP_THRESHOLD = 6;

export interface AlignmentGuide {
  axis: "vertical" | "horizontal";
  /** Flow coordinate (`x` for vertical guides, `y` for horizontal guides). */
  position: number;
  /** Span start along the orthogonal axis in flow coordinates. */
  from: number;
  /** Span end along the orthogonal axis in flow coordinates. */
  to: number;
}

export interface AlignmentSnap {
  /** Snapped position in the dragged node's own coordinate space (relative to parentId when grouped). */
  position: { x: number; y: number };
  guides: AlignmentGuide[];
}

function lineageOf(byId: ReadonlyMap<string, DragNode>, id: string) {
  let x = 0;
  let y = 0;
  let depth = 0;
  const ancestors = new Set<string>();
  const seen = new Set<string>();
  for (let cursor = byId.get(id); cursor && !seen.has(cursor.id); cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined) {
    seen.add(cursor.id);
    x += cursor.position.x;
    y += cursor.position.y;
    if (cursor.id !== id) {
      ancestors.add(cursor.id);
      depth++;
    }
  }
  return { x, y, depth, ancestors };
}

function mergeGuides(guides: AlignmentGuide[]): AlignmentGuide[] {
  const merged: AlignmentGuide[] = [];
  for (const guide of guides) {
    const existing = merged.find((item) => item.axis === guide.axis && Math.abs(item.position - guide.position) < 0.5);
    if (existing) {
      existing.from = Math.min(existing.from, guide.from);
      existing.to = Math.max(existing.to, guide.to);
    } else {
      merged.push({ ...guide });
    }
  }
  return merged;
}

interface CandidateBox {
  left: number;
  centerX: number;
  right: number;
  top: number;
  centerY: number;
  bottom: number;
}

/** Precomputed sibling bounds and parent offset for one single-node drag session (reused across pointermove frames). */
export interface SnapContext {
  activeId: string;
  parentX: number;
  parentY: number;
  candidates: readonly CandidateBox[];
}

/**
 * Precomputes sibling alignment boxes and the dragged node's parent-group flow offset once per drag start,
 * avoiding `Map`/`Set` lineage allocations on every `pointermove` frame.
 */
export function prepareSnapContext(activeId: string, allNodes: readonly DragNode[]): SnapContext {
  const byId = new Map(allNodes.map((node) => [node.id, node]));
  const active = byId.get(activeId);
  const activeLineage = lineageOf(byId, activeId);
  const parentX = active ? activeLineage.x - active.position.x : 0;
  const parentY = active ? activeLineage.y - active.position.y : 0;

  const candidates: CandidateBox[] = [];
  for (const candidate of allNodes) {
    if (candidate.id === activeId || activeLineage.ancestors.has(candidate.id)) continue;
    const info = lineageOf(byId, candidate.id);
    if (info.ancestors.has(activeId)) continue;
    if (candidate.width <= 0 || candidate.height <= 0) continue;
    candidates.push({
      left: info.x,
      centerX: info.x + candidate.width / 2,
      right: info.x + candidate.width,
      top: info.y,
      centerY: info.y + candidate.height / 2,
      bottom: info.y + candidate.height,
    });
  }

  return { activeId, parentX, parentY, candidates };
}

/** Snaps `active` against precomputed sibling bounds in `context` with zero `Map`/`Set` allocations per frame. */
export function snapNodeWithContext(active: DragNode, context: SnapContext, threshold = SNAP_THRESHOLD): AlignmentSnap {
  const activeLeft = context.parentX + active.position.x;
  const activeTop = context.parentY + active.position.y;
  const activeCenterX = activeLeft + active.width / 2;
  const activeCenterY = activeTop + active.height / 2;
  const activeRight = activeLeft + active.width;
  const activeBottom = activeTop + active.height;
  const activeXAnchors = [activeLeft, activeCenterX, activeRight] as const;
  const activeYAnchors = [activeTop, activeCenterY, activeBottom] as const;

  let bestDx = 0;
  let bestXDist = threshold + 1;
  let bestXOrtho = Infinity;
  let bestDy = 0;
  let bestYDist = threshold + 1;
  let bestYOrtho = Infinity;

  for (const box of context.candidates) {
    const xAnchors = [box.left, box.centerX, box.right] as const;
    const orthoY = Math.abs(activeCenterY - box.centerY);
    for (let index = 0; index < 3; index++) {
      const delta = xAnchors[index]! - activeXAnchors[index]!;
      const dist = Math.abs(delta);
      if (dist <= threshold && (dist < bestXDist || (dist === bestXDist && orthoY < bestXOrtho))) {
        bestDx = delta;
        bestXDist = dist;
        bestXOrtho = orthoY;
      }
    }
    const yAnchors = [box.top, box.centerY, box.bottom] as const;
    const orthoX = Math.abs(activeCenterX - box.centerX);
    for (let index = 0; index < 3; index++) {
      const delta = yAnchors[index]! - activeYAnchors[index]!;
      const dist = Math.abs(delta);
      if (dist <= threshold && (dist < bestYDist || (dist === bestYDist && orthoX < bestYOrtho))) {
        bestDy = delta;
        bestYDist = dist;
        bestYOrtho = orthoX;
      }
    }
  }

  const snappedLeft = activeLeft + bestDx;
  const snappedTop = activeTop + bestDy;
  const snappedXAnchors = [snappedLeft, snappedLeft + active.width / 2, snappedLeft + active.width] as const;
  const snappedYAnchors = [snappedTop, snappedTop + active.height / 2, snappedTop + active.height] as const;
  const snappedBottom = snappedTop + active.height;
  const snappedRight = snappedLeft + active.width;

  const rawGuides: AlignmentGuide[] = [];
  for (const box of context.candidates) {
    const xAnchors = [box.left, box.centerX, box.right] as const;
    for (let index = 0; index < 3; index++) {
      if (Math.abs(snappedXAnchors[index]! - xAnchors[index]!) < 0.5) {
        rawGuides.push({
          axis: "vertical",
          position: xAnchors[index]!,
          from: Math.min(snappedTop, box.top),
          to: Math.max(snappedBottom, box.bottom),
        });
      }
    }
    const yAnchors = [box.top, box.centerY, box.bottom] as const;
    for (let index = 0; index < 3; index++) {
      if (Math.abs(snappedYAnchors[index]! - yAnchors[index]!) < 0.5) {
        rawGuides.push({
          axis: "horizontal",
          position: yAnchors[index]!,
          from: Math.min(snappedLeft, box.left),
          to: Math.max(snappedRight, box.right),
        });
      }
    }
  }

  return {
    position: {
      x: bestXDist <= threshold ? active.position.x + bestDx : active.position.x,
      y: bestYDist <= threshold ? active.position.y + bestDy : active.position.y,
    },
    guides: mergeGuides(rawGuides),
  };
}

/** Distributes requested growth across opposing edges without exceeding `MAX_GROUP_SIZE`. */
function clampExpansion(currentSize: number, expandBefore: number, expandAfter: number): { before: number; after: number } {
  const budget = Math.max(0, MAX_GROUP_SIZE - currentSize);
  const total = expandBefore + expandAfter;
  if (total <= budget) return { before: expandBefore, after: expandAfter };
  if (total === 0) return { before: 0, after: 0 };
  const before = Math.round((budget * expandBefore) / total);
  return { before, after: budget - before };
}

/**
 * Plans atomic `canvas_edit` updates after dragging `movedIds`: saves positions, reparents nodes
 * whose centers landed inside a different group, and grows overflowing groups bottom-up so nested
 * ancestors always expand to enclose expanded children.
 */
export function planDragEdits(allNodes: readonly DragNode[], movedIds: ReadonlySet<string>): DragEdit[] {
  if (!movedIds.size) return [];
  const before = new Map(allNodes.map((node) => [node.id, node]));
  const lineage = (id: string) => lineageOf(before, id);

  const state = new Map<string, DragNode>(
    allNodes.map((node) => [
      node.id,
      {
        id: node.id,
        type: node.type,
        parentId: node.parentId,
        position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
        width: Math.round(node.width),
        height: Math.round(node.height),
      },
    ]),
  );

  const pending = new Map<string, DragEdit>();
  const patchNode = (id: string, fields: Omit<DragEdit, "op" | "id">) => {
    pending.set(id, { ...(pending.get(id) ?? { op: "update", id }), ...fields });
  };

  const groups = allNodes.filter((node) => node.type === "group" && !movedIds.has(node.id));
  const dirtyGroups = new Set<string>();
  const triggerIds = new Set<string>(movedIds);

  for (const id of movedIds) {
    const raw = before.get(id);
    const current = state.get(id);
    if (!raw || !current) continue;
    if (raw.parentId && movedIds.has(raw.parentId)) {
      patchNode(id, { position: current.position });
      continue;
    }
    const abs = lineage(id);
    const cx = abs.x + raw.width / 2;
    const cy = abs.y + raw.height / 2;
    let targetGroup: { id: string; x: number; y: number } | undefined;
    let bestDepth = -1;
    for (const group of groups) {
      if (group.id === id) continue;
      const g = lineage(group.id);
      if (g.ancestors.has(id)) continue;
      if (cx >= g.x && cx <= g.x + group.width && cy >= g.y && cy <= g.y + group.height && g.depth >= bestDepth) {
        bestDepth = g.depth;
        targetGroup = { id: group.id, x: g.x, y: g.y };
      }
    }
    const nextParentId = targetGroup?.id ?? null;
    if (nextParentId !== raw.parentId) {
      const parentAbs = targetGroup ?? { x: 0, y: 0 };
      const nextPos = { x: Math.round(abs.x - parentAbs.x), y: Math.round(abs.y - parentAbs.y) };
      current.parentId = nextParentId;
      current.position = nextPos;
      patchNode(id, { parentId: nextParentId, position: nextPos });
    } else {
      patchNode(id, { position: current.position });
    }
    if (nextParentId) dirtyGroups.add(nextParentId);
  }

  const depthOf = (id: string): number => {
    let depth = 0;
    const seen = new Set<string>([id]);
    for (let cursor = state.get(id)?.parentId; cursor && !seen.has(cursor); cursor = state.get(cursor)?.parentId) {
      seen.add(cursor);
      depth++;
    }
    return depth;
  };

  // Process deepest groups first so inner expansions propagate upward without skipping ancestors.
  const processed = new Set<string>();
  while (dirtyGroups.size) {
    let groupId: string | undefined;
    let maxDepth = -1;
    for (const candidate of dirtyGroups) {
      const depth = depthOf(candidate);
      if (depth > maxDepth) {
        maxDepth = depth;
        groupId = candidate;
      }
    }
    dirtyGroups.delete(groupId!);
    processed.add(groupId!);
    const group = state.get(groupId!);
    if (!group || group.type !== "group") continue;

    let expandLeft = 0;
    let expandTop = 0;
    let expandRight = 0;
    let expandBottom = 0;
    for (const child of state.values()) {
      if (child.parentId !== groupId || !triggerIds.has(child.id)) continue;
      if (child.position.x < 0) expandLeft = Math.max(expandLeft, -child.position.x + GROUP_EXPAND_PAD);
      if (child.position.y < 0) expandTop = Math.max(expandTop, -child.position.y + GROUP_EXPAND_TOP_PAD);
      const overRight = child.position.x + child.width - group.width;
      if (overRight > 0) expandRight = Math.max(expandRight, overRight + GROUP_EXPAND_PAD);
      const overBottom = child.position.y + child.height - group.height;
      if (overBottom > 0) expandBottom = Math.max(expandBottom, overBottom + GROUP_EXPAND_PAD);
    }

    const horiz = clampExpansion(group.width, expandLeft, expandRight);
    const vert = clampExpansion(group.height, expandTop, expandBottom);
    if (horiz.before === 0 && horiz.after === 0 && vert.before === 0 && vert.after === 0) continue;

    group.position = { x: group.position.x - horiz.before, y: group.position.y - vert.before };
    group.width += horiz.before + horiz.after;
    group.height += vert.before + vert.after;
    patchNode(groupId!, { position: group.position, width: group.width, height: group.height });

    if (horiz.before > 0 || vert.before > 0) {
      for (const child of state.values()) {
        if (child.parentId !== groupId) continue;
        child.position = { x: child.position.x + horiz.before, y: child.position.y + vert.before };
        patchNode(child.id, { position: child.position });
      }
    }
    if (group.parentId && !processed.has(group.parentId)) {
      triggerIds.add(groupId!);
      dirtyGroups.add(group.parentId);
    }
  }

  return [...pending.values()];
}
