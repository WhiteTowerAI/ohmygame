// Pure ordering, grouping, and preview-slicing helpers for the main sidebar (`ui.sidebar`).
// Kept free of DOM/engine imports so both the web UI and unit tests share one source of truth.

export type SidebarEntryKind = "builtin" | "plugin";

/** Every entry, in the kept `ui.sidebar` order, hidden ones included. */
export function arrange<T extends { id: string }>(all: readonly T[], value: string): (T & { hidden: boolean })[] {
  const tokens = value
    .split(",")
    .map((each) => each.trim())
    .filter(Boolean);
  const hidden = new Set(tokens.filter((each) => each.startsWith("-")).map((each) => each.slice(1)));
  const order = tokens.map((each) => each.replace(/^-/, ""));
  const placed = order.flatMap((id) => all.filter((entry) => entry.id === id));
  const rest = all.filter((entry) => !order.includes(entry.id));
  return [...placed, ...rest].map((entry) => ({
    ...entry,
    hidden: hidden.has(entry.id),
  }));
}

/** Splits arranged sidebar entries into fixed primary navigation and scrollable plugin apps while preserving each group's relative order. */
export function splitSidebarEntries<T extends { kind: SidebarEntryKind }>(entries: readonly T[]): { core: T[]; apps: T[] } {
  const core: T[] = [];
  const apps: T[] = [];
  for (const entry of entries) {
    if (entry.kind === "builtin") core.push(entry);
    else apps.push(entry);
  }
  return { core, apps };
}

/** Returns the visible preview slice of plugin apps, appending an active out-of-preview app without altering saved order. */
export function visibleSidebarApps<T extends { id: string }>(apps: readonly T[], limit: number, activeId?: string): { shown: T[]; overflowCount: number } {
  if (limit <= 0 || apps.length <= limit) return { shown: [...apps], overflowCount: 0 };
  const head = apps.slice(0, limit);
  const activeOutside = activeId ? apps.slice(limit).find((entry) => entry.id === activeId) : undefined;
  const shown = activeOutside ? [...head, activeOutside] : head;
  return { shown, overflowCount: Math.max(0, apps.length - shown.length) };
}
