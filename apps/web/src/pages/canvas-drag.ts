// Pure geometry for canvas drag completion: reparents nodes dragged into or out of groups and
// expands ancestor groups bottom-up when moved children overflow an edge.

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
  const lineage = (id: string) => {
    let x = 0;
    let y = 0;
    let depth = 0;
    const ancestors = new Set<string>();
    const seen = new Set<string>();
    for (let cursor = before.get(id); cursor && !seen.has(cursor.id); cursor = cursor.parentId ? before.get(cursor.parentId) : undefined) {
      seen.add(cursor.id);
      x += cursor.position.x;
      y += cursor.position.y;
      if (cursor.id !== id) {
        ancestors.add(cursor.id);
        depth++;
      }
    }
    return { x, y, depth, ancestors };
  };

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
