// Pure ordering helpers for the left project rail and Quick access sidebar.
// Sidebar navigation keeps stable spatial positions (pinned order, then newly added first + manual drag order)
// rather than reshuffling on `lastUsedAt`, so icon muscle memory never jumps when switching or editing projects.

export interface OrderableProject {
  root: string;
  addedAt?: string;
}

/** Splits projects into pinned (stable user order) and unpinned (newly added first by `addedAt`, then manual drag order). */
export function splitOrderedProjects<T extends OrderableProject>(
  items: readonly T[],
  pinnedRoots: readonly string[],
  orderRoots: readonly string[],
): { pinned: T[]; recent: T[] } {
  const byRoot = new Map(items.map((project) => [project.root, project]));
  const pinnedSet = new Set<string>();
  const pinned: T[] = [];
  for (const root of pinnedRoots) {
    const project = byRoot.get(root);
    if (project) {
      pinned.push(project);
      pinnedSet.add(root);
    }
  }
  const orderIndex = new Map(orderRoots.map((root, index) => [root, index]));
  const fresh: T[] = [];
  const ordered: T[] = [];
  for (const project of items) {
    if (pinnedSet.has(project.root)) continue;
    if (orderIndex.has(project.root)) ordered.push(project);
    else fresh.push(project);
  }
  fresh.sort((a, b) => (b.addedAt ?? "").localeCompare(a.addedAt ?? "") || a.root.localeCompare(b.root));
  ordered.sort((a, b) => (orderIndex.get(a.root) ?? 0) - (orderIndex.get(b.root) ?? 0));
  return { pinned, recent: [...fresh, ...ordered] };
}

/**
 * Truncates unpinned projects to Quick access's configured `limit` without moving slots `0..slots-1`,
 * while keeping out-of-limit projects with active attention (`working`, `waiting`, `unread`, or open) visible at the end.
 */
export function visibleUnpinnedProjects<T extends { root: string }>(
  unpinned: readonly T[],
  pinnedCount: number,
  limit: number,
  keepVisible?: ReadonlySet<string>,
): T[] {
  if (limit <= 0) return [...unpinned];
  const slots = Math.max(0, limit - pinnedCount);
  const head = unpinned.slice(0, slots);
  if (!keepVisible?.size) return head;
  const extra = unpinned.slice(slots).filter((project) => keepVisible.has(project.root));
  return extra.length ? [...head, ...extra] : head;
}

/** Minimal `scrollTop` needed to reveal an item inside a vertically scrollable list while preserving its block padding. */
export function revealScrollTop(
  scrollTop: number,
  containerTop: number,
  containerBottom: number,
  itemTop: number,
  itemBottom: number,
  padTop = 0,
  padBottom = 0,
): number {
  const viewTop = containerTop + padTop;
  const viewBottom = containerBottom - padBottom;
  if (itemTop < viewTop) return Math.max(0, scrollTop - (viewTop - itemTop));
  if (itemBottom > viewBottom) return scrollTop + (itemBottom - viewBottom);
  return scrollTop;
}

/** Picks the most recently visited workspace among `items` (falling back to the first item). */
export function latestWorkspace<T extends { root: string }>(
  items: readonly T[],
  recentRoots: readonly string[],
): T | undefined {
  if (!items.length) return undefined;
  const byRoot = new Map(items.map((item) => [item.root, item] as const));
  for (const root of recentRoots) {
    const match = byRoot.get(root);
    if (match) return match;
  }
  return items[0];
}
