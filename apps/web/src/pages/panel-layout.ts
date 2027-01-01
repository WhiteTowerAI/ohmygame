// Pure panel layout data and transitions: four areas (left, center, right, bottom) of tabs, kept per project.

export const BUILT_INS = ["chat", "game", "canvas", "design", "playtest", "assets", "files", "plugin", "skill", "lab"] as const;
export type BuiltIn = (typeof BUILT_INS)[number];
const BUILT_IN_IDS = new Set<string>(BUILT_INS);
/** A built-in panel, a plugin project's own page (`page:<id>`), or an installed plugin's (`plugin:<name>:<page>`). */
export type PanelId = BuiltIn | `page:${string}` | `plugin:${string}`;

export const isOwnPagePanel = (id: string): id is `page:${string}` => id.startsWith("page:");
export const isPluginPanel = (id: string): id is `plugin:${string}` => id.startsWith("plugin:");
const isValidPanelId = (id: unknown): id is PanelId => typeof id === "string" && (BUILT_IN_IDS.has(id) || isOwnPagePanel(id) || isPluginPanel(id));
export const ownPageId = (id: `page:${string}`): string => id.slice("page:".length);

/** The plugin and page a plugin panel's id names; its title is the plugin's name until the pages are listed. */
export function pageOfPanel(id: `plugin:${string}`): { plugin: string; id: string; title: string } | undefined {
  const [, plugin, page] = id.split(":");
  return plugin && page ? { plugin, id: page, title: plugin } : undefined;
}

export type AreaId = "left" | "center" | "right" | "bottom";
export const AREAS = ["left", "center", "right", "bottom"] as const;
export const SIDES = ["left", "right", "bottom"] as const;
export type Side = (typeof SIDES)[number];

export interface AreaState {
  panels: PanelId[];
  active?: PanelId;
  /** Width for left and right, height for bottom; kept while the area is empty. */
  size: number;
}
export type Layout = Record<AreaId, AreaState>;

export const SIZES: Record<AreaId, number> = { left: 380, center: 0, right: 280, bottom: 240 };

/** Where a panel opens when it isn't in the layout: the chat on the left, the rest in the middle. */
export const homeOf = (id: PanelId): AreaId => (id === "chat" ? "left" : "center");

/** The chat on the left, and the project's default panels in the middle (`game` + `canvas` for games, `canvas` + `assets` for asset projects, own pages + `plugin` for plugin projects, `skill` + `lab` for skill studios). */
export function defaultLayout(front: PanelId, ownPages: PanelId[] = []): Layout {
  const centerPanels: PanelId[] =
    front === "plugin"
      ? [...ownPages, "plugin"]
      : front === "skill"
        ? ["skill", "lab"]
        : front === "canvas"
          ? ["canvas", "assets"]
          : ["game", "canvas"];
  const active: PanelId = front === "plugin" && ownPages.length ? ownPages[0]! : front;
  return {
    left: { panels: ["chat"], active: "chat", size: SIZES.left },
    center: { panels: centerPanels, active, size: 0 },
    right: { panels: [], size: SIZES.right },
    bottom: { panels: [], size: SIZES.bottom },
  };
}

export function areaOf(layout: Layout, id: PanelId): AreaId | undefined {
  return AREAS.find((area) => layout[area].panels.includes(id));
}

/** Takes `id` out of its area; the tab beside it comes forward. */
export function closePanel(layout: Layout, id: PanelId): Layout {
  const from = areaOf(layout, id);
  if (!from) return layout;
  const { panels, active } = layout[from];
  const index = panels.indexOf(id);
  const rest = panels.filter((panel) => panel !== id);
  return { ...layout, [from]: { ...layout[from], panels: rest, active: active === id ? rest[Math.min(index, rest.length - 1)] : active } };
}

/** Moves `id` into `to`, before `before` or at the end, and brings it forward. */
export function movePanel(layout: Layout, id: PanelId, to: AreaId, before?: PanelId): Layout {
  if (before === id) return layout;
  const next = closePanel(layout, id);
  const panels = [...next[to].panels];
  const index = before ? panels.indexOf(before) : -1;
  panels.splice(index < 0 ? panels.length : index, 0, id);
  return { ...next, [to]: { ...next[to], panels, active: id } };
}

/** Brings `id` forward where it is, or opens it in `home`. */
export function showPanel(layout: Layout, id: PanelId, home = homeOf(id)): Layout {
  const area = areaOf(layout, id);
  return area ? { ...layout, [area]: { ...layout[area], active: id } } : movePanel(layout, id, home);
}

/** Opens `id` where it belongs without taking the place of what is shown, unless it is open already. */
export function addPanel(layout: Layout, id: PanelId): Layout {
  if (areaOf(layout, id)) return layout;
  const home = homeOf(id);
  return { ...layout, [home]: { ...layout[home], panels: [...layout[home].panels, id], active: layout[home].active ?? id } };
}

/**
 * Reconciles `page:<id>` tabs in a Plugin Studio layout against the manifest's current page ids:
 * drops tabs for deleted/renamed pages so ghost tabs never linger, and opens newly declared pages
 * (focusing the first added page when no own page was open yet).
 */
export function reconcileOwnPages(layout: Layout, previousIds: ReadonlySet<string> | undefined, nextIds: readonly string[]): Layout {
  const valid = new Set(nextIds);
  let updated = layout;
  let changed = false;
  for (const area of AREAS) {
    for (const id of updated[area].panels) {
      if (isOwnPagePanel(id) && !valid.has(ownPageId(id))) {
        updated = closePanel(updated, id);
        changed = true;
      }
    }
  }
  if (previousIds) {
    const added = nextIds.filter((id) => !previousIds.has(id)).map((id) => `page:${id}` as const);
    if (added.length) {
      const hadPage = AREAS.some((area) => updated[area].panels.some(isOwnPagePanel));
      for (const id of added) {
        updated = !hadPage && id === added[0] ? showPanel(updated, id) : addPanel(updated, id);
        changed = true;
      }
    }
  }
  return changed ? updated : layout;
}

/** The panels in sight: each shown area's front tab. */
export function visiblePanels(layout: Layout, maximized?: AreaId): PanelId[] {
  return AREAS.filter((area) => !maximized || area === maximized).flatMap((area) => layout[area].active ?? []);
}

export const LAYOUT_VERSION = 1;

export function parseLayout(raw: string | null | undefined): Layout | undefined {
  try {
    const saved = JSON.parse(raw ?? "{}") as { version?: number; layout?: Layout };
    const layout = saved.layout;
    if (saved.version !== LAYOUT_VERSION || !layout || !AREAS.every((area) => Array.isArray(layout[area]?.panels) && typeof layout[area].size === "number")) {
      return undefined;
    }
    // Drop removed/unknown built-in panel ids (e.g. legacy "browser") and repair `active` so saved layouts stay valid.
    const seen = new Set<PanelId>();
    const cleaned = Object.fromEntries(
      AREAS.map((area) => {
        const panels: PanelId[] = [];
        for (const id of layout[area].panels) {
          if (!isValidPanelId(id) || seen.has(id)) continue;
          seen.add(id);
          panels.push(id);
        }
        const active = layout[area].active && panels.includes(layout[area].active) ? layout[area].active : panels[0];
        return [area, { panels, ...(active ? { active } : {}), size: layout[area].size }];
      }),
    ) as Layout;
    return seen.size ? cleaned : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Picks a project's opening layout from its own saved layout, the latest layout saved by any project, and its clean
 * default. `made`: the project was just made, so it starts from its clean default layout rather than inheriting
 * another project's.
 */
export function resolveLayout(own: Layout | undefined, latest: Layout | undefined, fallback: Layout, made = false): Layout {
  if (made) return fallback;
  if (own) return own;
  // A plugin project's layout isn't a game's, nor a game's a plugin project's: without its Plugin panel it is
  // the chat alone. Plugin panels opened in another project never bleed into an imported project's workspace,
  // and a layout missing the project's default front panel (e.g. an assets project's Canvas + Assets layout
  // without Game) falls back to its own clean defaults.
  const hasFront = !fallback.center.active || AREAS.some((area) => latest?.[area].panels.includes(fallback.center.active!));
  const isStudioLayout = (layout: Layout) =>
    AREAS.some((area) => layout[area].panels.some((id) => id === "plugin" || id === "skill" || id === "lab" || isOwnPagePanel(id)));
  if (!latest || !hasFront || isStudioLayout(fallback) || isStudioLayout(latest)) return fallback;
  return Object.fromEntries(
    AREAS.map((area) => {
      const stripped = latest[area].panels.filter((id) => !isPluginPanel(id) && !isOwnPagePanel(id));
      const panels: PanelId[] = area === "center" && !stripped.length ? fallback.center.panels : stripped;
      const front = fallback[area].active;
      const prevActive = latest[area].active;
      const active = front && panels.includes(front) ? front : prevActive && panels.includes(prevActive) ? prevActive : panels[0];
      return [area, { ...latest[area], panels, ...(active ? { active } : {}) }];
    }),
  ) as Layout;
}
