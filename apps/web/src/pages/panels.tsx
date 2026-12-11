// The panels a project can show and where they are, as OhMyGame's panel layout (panel-layout.tsx,
// workspace-layout.ts). Built-in and plugin panels are in one registry; the layout
// puts them in four areas (left, center, right, bottom), each a group of tabs. Tabs drag to another area, or to a
// side with nothing in it yet; the layout is plain data, kept for each project. On a phone the panels share one area.
import { type CSSProperties, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChatSquare, ChevronDown, ChevronRight, Code2, FileText, GalleryWide, Gamepad2, Globe2, Image, Maximize, Minimize, Plug, Plus, Running, Search, Star, StarBold, X, type IconComponent } from "../icons.ts";
import { t } from "../i18n.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { ContextMenu, Empty, IconButton, Popover, type MenuEntry } from "../ui/index.ts";
import { keepChoice } from "../choices.ts";

export type BuiltIn = "chat" | "game" | "canvas" | "design" | "playtest" | "assets" | "files" | "browser" | "plugin";
/** A built-in panel, a plugin project's own page (`page:<id>`), or an installed plugin's (`plugin:<name>:<page>`). */
export type PanelId = BuiltIn | `page:${string}` | `plugin:${string}`;

export interface PanelDef {
  id: PanelId;
  title: string;
  /** What its tab reads where that isn't its name, as the chat's conversation. */
  heading?: string;
  icon: IconComponent;
  /** A count on its tab. */
  badge?: number;
  /** Its controls, in its area's tab strip while it is in front. */
  toolbar?: ReactNode;
  /** Where it opens when it isn't in the layout, where that isn't homeOf's. */
  home?: AreaId;
  /** Plugin name when this panel belongs to an installed plugin (`plugin:<name>:<page>`). */
  plugin?: string;
  /** Keep the panel mounted while closed (e.g. unsent chat attachments, canvas undo history, or an active recording). */
  keepMounted?: boolean;
  content: () => ReactNode;
}

const BUILT_IN: Record<BuiltIn, { icon: IconComponent; title: () => string }> = {
  chat: { icon: ChatSquare, title: () => t("panels.chat") },
  game: { icon: Gamepad2, title: () => t("panels.game") },
  canvas: { icon: GalleryWide, title: () => t("panels.canvas") },
  design: { icon: FileText, title: () => t("panels.design") },
  playtest: { icon: Running, title: () => t("panels.playtest") },
  assets: { icon: Image, title: () => t("panels.assets") },
  files: { icon: Code2, title: () => t("panels.files") },
  browser: { icon: Globe2, title: () => t("panels.browser") },
  plugin: { icon: Plug, title: () => t("panels.plugin") },
};

export const BUILT_INS = Object.keys(BUILT_IN) as BuiltIn[];
export const isOwnPagePanel = (id: string): id is `page:${string}` => id.startsWith("page:");
export const isPluginPanel = (id: string): id is `plugin:${string}` => id.startsWith("plugin:");

/** A built-in panel, with what it shows and its controls. */
export function builtInPanel(id: BuiltIn, content: () => ReactNode, extra: Pick<PanelDef, "heading" | "badge" | "toolbar" | "keepMounted"> = {}): PanelDef {
  const { icon, title } = BUILT_IN[id];
  return { id, title: title(), icon, content, ...extra };
}

/** Icons made from a plugin's icon or deterministic monogram tile, cached so tabs keep a stable component across renders. */
const pluginIcons = new Map<string, IconComponent>();
function pluginTileIcon(slug: string, title: string, src?: string): IconComponent {
  const key = `${slug}\0${title}\0${src ?? ""}`;
  let icon = pluginIcons.get(key);
  if (!icon) {
    const Icon = () => <PluginTile size="xs" slug={slug} name={title} icon={src} />;
    icon = Icon as unknown as IconComponent;
    if (pluginIcons.size > 200) {
      const oldest = pluginIcons.keys().next().value;
      if (oldest !== undefined) pluginIcons.delete(oldest);
    }
    pluginIcons.set(key, icon);
  }
  return icon;
}

/** A plugin project's own page as a first-class Dock panel (`page:<id>`), keeping its layout slot across manifest renames. */
export function ownPagePanel(
  page: { plugin: string; id: string; title: string; icon?: string },
  content: () => ReactNode,
  extra: Pick<PanelDef, "badge" | "toolbar"> = {},
): PanelDef {
  return { id: `page:${page.id}`, title: page.title, icon: pluginTileIcon(page.plugin, page.title, page.icon), content, ...extra };
}

/** A plugin's project page as a panel (`plugin:<name>:<page>`), under its title, with the plugin's icon or monogram. */
export function pluginPanel(page: { plugin: string; id: string; title: string; icon?: string; area?: AreaId }, content: () => ReactNode): PanelDef {
  return { id: `plugin:${page.plugin}:${page.id}`, plugin: page.plugin, title: page.title, icon: pluginTileIcon(page.plugin, page.title, page.icon), ...(page.area ? { home: page.area } : {}), content };
}

export const ownPageId = (id: `page:${string}`): string => id.slice("page:".length);

/** The plugin and page a plugin panel's id names; its title is the plugin's name until the pages are listed. */
export function pageOfPanel(id: `plugin:${string}`): { plugin: string; id: string; title: string } | undefined {
  const [, plugin, page] = id.split(":");
  return plugin && page ? { plugin, id: page, title: plugin } : undefined;
}

// The layout.

export type AreaId = "left" | "center" | "right" | "bottom";
const AREAS = ["left", "center", "right", "bottom"] as const;
const SIDES = ["left", "right", "bottom"] as const;
type Side = (typeof SIDES)[number];

export interface AreaState {
  panels: PanelId[];
  active?: PanelId;
  /** Width for left and right, height for bottom; kept while the area is empty. */
  size: number;
}
export type Layout = Record<AreaId, AreaState>;

const SIZES: Record<AreaId, number> = { left: 380, center: 0, right: 280, bottom: 240 };
const MIN_SIZE = 200;
const SIDE_MIN = 160;
const CENTER_MIN = 320;
/** The gap between areas, --dock-gap in OhMyGame's panel-layout.css. */
const GAP = 8;

/** Where a panel opens when it isn't in the layout: the chat on the left, the rest in the middle. */
export const homeOf = (id: PanelId): AreaId => (id === "chat" ? "left" : "center");

/** The chat on the left, the game and the canvas in the middle with `front` in front; a plugin project puts its own pages beside the Plugin panel with the first page in front. */
export function defaultLayout(front: PanelId, ownPages: PanelId[] = []): Layout {
  const centerPanels: PanelId[] = front === "plugin" ? [...ownPages, "plugin"] : ["game", "canvas", ...ownPages];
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

/** The panels in sight: each shown area's front tab. */
export function visiblePanels(layout: Layout, maximized?: AreaId): PanelId[] {
  return AREAS.filter((area) => !maximized || area === maximized).flatMap((area) => layout[area].active ?? []);
}

// Each project keeps its layout; one without its own starts from the latest any project kept, each area's front
// tab left to its default.
const LATEST_KEY = "ohmygame:layout";
const VERSION = 1;

function readLayout(key: string): Layout | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as { version?: number; layout?: Layout };
    const layout = saved.layout;
    return saved.version === VERSION && layout && AREAS.every((area) => Array.isArray(layout[area]?.panels) && typeof layout[area].size === "number") ? layout : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this project has kept a layout of its own. */
export const hasOwnLayout = (project: string) => readLayout(`${LATEST_KEY}:${project}`) !== undefined;

/** `made`: the project was just made, so a layout kept for an earlier project in its folder doesn't count. */
export function loadLayout(project: string, fallback: Layout, made = false): Layout {
  const own = made ? undefined : readLayout(`${LATEST_KEY}:${project}`);
  if (own) return own;
  const latest = readLayout(LATEST_KEY);
  // A plugin project's layout isn't a game's, nor a game's a plugin project's: without its Plugin panel it is
  // the chat alone. Plugin panels opened in another project never bleed into a new project's initial workspace.
  if (!latest || fallback.center.panels.includes("plugin") || AREAS.some((area) => latest[area].panels.includes("plugin") || latest[area].panels.some(isOwnPagePanel))) return fallback;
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

export function saveLayout(project: string, layout: Layout): void {
  try {
    const value = JSON.stringify({ version: VERSION, layout });
    keepChoice(`${LATEST_KEY}:${project}`, value);
    keepChoice(LATEST_KEY, value);
  } catch {
    // The layout still works without storage.
  }
}

// Each panel renders once, into a node of its own that moves to whichever area shows it, so moving a panel or
// closing it keeps what it has: a running game, the canvas's place. moveBefore moves a node without reloading the
// iframes in it, where the browser has it.

type MovingParent = Element & { moveBefore?: (node: Node, child: Node | null) => void };

function place(parent: Element, node: Element): void {
  if (node.parentNode === parent) return;
  const { moveBefore } = parent as MovingParent;
  if (moveBefore && node.isConnected && parent.isConnected) {
    try {
      moveBefore.call(parent, node, null);
      return;
    } catch {
      // Appended instead, as where moveBefore is missing.
    }
  }
  parent.append(node);
}

/** Where a moving panel's node waits between areas, in the document so an iframe does not reload mid-move. */
function useParking(): HTMLDivElement {
  const [parking] = useState(() => {
    const lot = document.createElement("div");
    lot.className = "dock-parking";
    lot.setAttribute("aria-hidden", "true");
    lot.inert = true;
    return lot;
  });
  useLayoutEffect(() => {
    document.body.append(parking);
    return () => parking.remove();
  }, [parking]);
  return parking;
}

function PanelMount({ node, parking }: { node: HTMLElement; parking: HTMLElement }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (host.current) place(host.current, node);
    return () => place(parking, node);
  }, [node, parking]);
  return <div ref={host} className="dock-mount" />;
}

const AREA_CLASS: Record<AreaId, string> = { left: "dock-area dock-area-left", center: "dock-area dock-area-center", right: "dock-area dock-area-right", bottom: "dock-area dock-area-bottom" };
const ZONE_CLASS: Record<Side, string> = { left: "dock-zone dock-zone-left", right: "dock-zone dock-zone-right", bottom: "dock-zone dock-zone-bottom" };
const RESIZER_CLASS: Record<Side, string> = { left: "dock-resizer dock-resizer-left", right: "dock-resizer dock-resizer-right", bottom: "dock-resizer dock-resizer-bottom" };
const areaLabel = (area: AreaId) => t(`panels.area.${area}`);

/** On a phone, the panels in one area: the game first, then the chat, then the rest as the layout has them. */
const PHONE_ORDER: PanelId[] = ["game", "chat", "canvas"];

/** `+` menu on a dock tab bar: built-in panels fixed on top, starred project plugins directly below, and remaining plugin panels folded with search and inline starring. */
function DockAddPicker({
  closed,
  starredPlugins,
  onToggleStar,
  onPick,
}: {
  closed: readonly PanelDef[];
  starredPlugins?: ReadonlySet<string>;
  onToggleStar?: (plugin: string, starred: boolean) => void;
  onPick: (id: PanelId) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const builtInClosed = closed.filter((panel) => !panel.plugin);
  const pluginClosed = closed.filter((panel) => Boolean(panel.plugin));

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button.ui-menu-item")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open || !expanded) return;
    if (searchRef.current) searchRef.current.focus();
    else listRef.current?.querySelector<HTMLButtonElement>("button.ui-menu-item")?.focus();
  }, [open, expanded]);

  const closePicker = () => {
    setOpen(false);
    setExpanded(false);
    setQuery("");
  };

  const select = (id: PanelId) => {
    closePicker();
    onPick(id);
  };

  const starredClosed = pluginClosed.filter((panel) => starredPlugins?.has(panel.plugin!));
  const otherClosed = pluginClosed.filter((panel) => !starredPlugins?.has(panel.plugin!));
  const shouldCollapse = otherClosed.length > 0 && (starredClosed.length > 0 || pluginClosed.length > 2);
  const searching = query.trim().toLowerCase();
  const showSearch = (!shouldCollapse || expanded) && pluginClosed.length > 4;
  const shownMore = searching
    ? pluginClosed.filter((panel) => `${panel.title} ${panel.plugin ?? ""}`.toLowerCase().includes(searching))
    : otherClosed;

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const inSearch = event.target === searchRef.current;
    if (inSearch && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button.ui-menu-item") ?? [])];
    if (!items.length) return;
    event.preventDefault();
    if (inSearch) {
      const targetList = listRef.current?.querySelectorAll<HTMLButtonElement>("button.ui-menu-item");
      const target = event.key === "ArrowDown" ? targetList?.[0] ?? items[0] : items[items.length - 1];
      target?.focus();
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (index + 1 + items.length) % items.length
            : (index - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const pluginRow = (panel: PanelDef) => {
    const { id, title, icon: Icon, plugin } = panel;
    const starred = Boolean(plugin && starredPlugins?.has(plugin));
    return (
      <div key={id} className="dock-picker-row">
        <button type="button" role="menuitem" className="ui-menu-item dock-picker-open" onClick={() => select(id)}>
          <span className="ui-menu-icon" aria-hidden="true">
            <Icon size="md" />
          </span>
          <span className="ui-menu-label">{title}</span>
        </button>
        {plugin && onToggleStar ? (
          <button
            type="button"
            className={`dock-picker-star${starred ? " is-starred" : ""}`}
            aria-label={t(starred ? "projectPlugins.unstar" : "projectPlugins.star", { name: title })}
            aria-pressed={starred}
            title={t(starred ? "projectPlugins.unstar" : "projectPlugins.star", { name: title })}
            onClick={(event) => {
              event.stopPropagation();
              onToggleStar(plugin, !starred);
            }}
          >
            {starred ? <StarBold size="sm" /> : <Star size="sm" />}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <IconButton
        ref={triggerRef}
        size="sm"
        className="dock-add"
        label={t("panels.add")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? closePicker() : setOpen(true))}
      >
        <Plus size="md" />
      </IconButton>
      <Popover open={open} onClose={closePicker} anchor={triggerRef} placement="bottom-start" className={`ui-popover-menu dock-picker${showSearch ? " has-search" : ""}`} label={t("panels.add")}>
        <div ref={menuRef} className="ui-menu" role="menu" onKeyDown={onMenuKeyDown}>
          {!searching &&
            builtInClosed.map(({ id, title, icon: Icon }) => (
              <button key={id} type="button" role="menuitem" className="ui-menu-item" onClick={() => select(id)}>
                <span className="ui-menu-icon" aria-hidden="true">
                  <Icon size="md" />
                </span>
                <span className="ui-menu-label">{title}</span>
              </button>
            ))}
          {!searching && builtInClosed.length > 0 && pluginClosed.length > 0 ? <div className="ui-menu-separator" role="separator" /> : null}
          {!searching ? starredClosed.map(pluginRow) : null}
          {shouldCollapse && !expanded ? (
            <button type="button" role="menuitem" className="ui-menu-item dock-picker-more" onClick={() => setExpanded(true)}>
              <span className="ui-menu-icon" aria-hidden="true">
                <Plug size="md" />
              </span>
              <span className="ui-menu-label">{t("panels.morePlugins")}</span>
              <span className="dock-picker-count">{otherClosed.length}</span>
              <ChevronRight size="xs" aria-hidden="true" />
            </button>
          ) : otherClosed.length > 0 || Boolean(searching) ? (
            <>
              {shouldCollapse && expanded && !searching ? (
                <button
                  type="button"
                  role="menuitem"
                  className="ui-menu-item dock-picker-more is-open"
                  onClick={() => {
                    setExpanded(false);
                    setQuery("");
                  }}
                >
                  <span className="ui-menu-icon" aria-hidden="true">
                    <Plug size="md" />
                  </span>
                  <span className="ui-menu-label">{t("panels.fewerPlugins")}</span>
                  <ChevronDown size="xs" aria-hidden="true" />
                </button>
              ) : null}
              {showSearch ? (
                <div className="dock-picker-search">
                  <Search size="sm" aria-hidden="true" />
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("panels.searchPlugins")}
                    aria-label={t("panels.searchPlugins")}
                  />
                </div>
              ) : null}
              <div ref={listRef} className="dock-picker-list">
                {shownMore.length ? shownMore.map(pluginRow) : searching ? <div className="dock-picker-empty">{t("plugins.noMatch")}</div> : null}
              </div>
            </>
          ) : null}
        </div>
      </Popover>
    </>
  );
}

export function Dock({
  layout,
  panels,
  onChange,
  onReset,
  maximized,
  onMaximize,
  phone,
  phoneActive,
  onPhoneSelect,
  starredPlugins,
  onToggleStar,
}: {
  layout: Layout;
  /** Every panel there is; ids in the layout without one are skipped. */
  panels: readonly PanelDef[];
  onChange: (layout: Layout) => void;
  /** Back to the default layout, from a tab's right-click menu. */
  onReset: () => void;
  /** One area filling the dock for a while; it isn't kept. */
  maximized?: AreaId;
  onMaximize: (area: AreaId | undefined) => void;
  phone: boolean;
  phoneActive: PanelId;
  onPhoneSelect: (id: PanelId) => void;
  starredPlugins?: ReadonlySet<string>;
  onToggleStar?: (plugin: string, starred: boolean) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const parking = useParking();
  const nodes = useRef(new Map<PanelId, HTMLDivElement>());
  const nodeOf = (id: PanelId) => {
    let node = nodes.current.get(id);
    if (!node) {
      node = document.createElement("div");
      node.className = "dock-view";
      nodes.current.set(id, node);
    }
    return node;
  };
  const byId = new Map(panels.map((panel) => [panel.id, panel]));
  const shown = (area: AreaId) => layout[area].panels.filter((id) => byId.has(id));
  const closed = panels.filter((panel) => !areaOf(layout, panel.id));
  const [dragging, setDragging] = useState<PanelId>();
  const [target, setTarget] = useState<{ area: AreaId; before?: PanelId }>();
  const resizing = useRef<{ area: Side; bounds: DOMRect; size: number }>(null);

  // An area's front tab, where the layout's isn't one there is.
  const activeOf = (area: AreaId) => {
    const ids = shown(area);
    const active = layout[area].active;
    return active && ids.includes(active) ? active : ids[0];
  };
  const present = SIDES.filter((area) => shown(area).length);
  const max = !phone && maximized && (maximized === "center" || present.includes(maximized)) && present.length ? maximized : undefined;
  const has = (area: AreaId) => (max ? area === max : area === "center" || present.includes(area as Side));
  const phoneIds = [...PHONE_ORDER.filter((id) => byId.has(id) && areaOf(layout, id)), ...AREAS.flatMap(shown).filter((id) => !PHONE_ORDER.includes(id))];
  const phoneFront = phoneIds.includes(phoneActive) ? phoneActive : phoneIds[0];

  // A panel renders once it has been in sight, then stays rendered while it stays in the layout (or asks to stay mounted).
  // Closing Browser, idle Game, Plugin frames, and other unkept panels unmounts them so streams, iframes, and WebGL stop.
  const mounted = useRef(new Set<PanelId>());
  for (const id of mounted.current) {
    const def = byId.get(id);
    if (!def || (!areaOf(layout, id) && !def.keepMounted)) mounted.current.delete(id);
  }
  for (const id of phone ? [phoneFront] : AREAS.filter(has).map(activeOf)) if (id) mounted.current.add(id);
  // Remove detached container nodes after PanelMount's cleanup has run on commit.
  useLayoutEffect(() => {
    for (const [id, node] of nodes.current) {
      if (!mounted.current.has(id)) {
        node.remove();
        nodes.current.delete(id);
      }
    }
  });

  function drop(event: DragEvent, area: AreaId, before?: PanelId) {
    event.preventDefault();
    event.stopPropagation();
    if (dragging) onChange(movePanel(layout, dragging, area, before));
    setDragging(undefined);
    setTarget(undefined);
  }
  function over(event: DragEvent, area: AreaId, before?: PanelId) {
    if (!dragging) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (target?.area !== area || target.before !== before) setTarget({ area, before });
  }

  const sizeOf = (area: Side) => Math.max(area === "bottom" ? MIN_SIZE : SIDE_MIN, layout[area].size);
  function resize(area: Side, event: ReactPointerEvent) {
    const drag = resizing.current;
    if (!drag || drag.area !== area) return;
    const { bounds } = drag;
    const raw = area === "left" ? event.clientX - bounds.left : area === "right" ? bounds.right - event.clientX : bounds.bottom - event.clientY;
    const other = area === "left" ? "right" : area === "right" ? "left" : undefined;
    const limit = area === "bottom" ? bounds.height - 160 - GAP : bounds.width - CENTER_MIN - GAP * 2 - (other && has(other) ? sizeOf(other) : 0);
    drag.size = Math.round(Math.min(limit, Math.max(MIN_SIZE, raw)));
    root.current?.style.setProperty(`--drag-${area}`, `${drag.size}px`);
  }
  function finishResize() {
    const drag = resizing.current;
    if (!drag) return;
    resizing.current = null;
    root.current?.style.removeProperty(`--drag-${drag.area}`);
    document.documentElement.classList.remove("is-resizing-dock");
    if (layout[drag.area].size !== drag.size) onChange({ ...layout, [drag.area]: { ...layout[drag.area], size: drag.size } });
  }
  useEffect(() => () => document.documentElement.classList.remove("is-resizing-dock"), []);
  const tabViewKey = phone ? (phoneFront ?? "") : `${max ?? ""}|${AREAS.map((area) => `${area}:${activeOf(area) ?? ""}:${layout[area].size}`).join("|")}`;
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    for (const tab of container.querySelectorAll<HTMLElement>(".dock-tab.is-active")) {
      const list = tab.closest<HTMLElement>(".dock-tab-list");
      if (!list) continue;
      const listRect = list.getBoundingClientRect();
      const tabRect = tab.getBoundingClientRect();
      if (tabRect.left < listRect.left) list.scrollLeft -= listRect.left - tabRect.left;
      else if (tabRect.right > listRect.right) list.scrollLeft += tabRect.right - listRect.right;
    }
  }, [tabViewKey]);

  const track = (area: "left" | "right") => (has(area) ? `minmax(${SIDE_MIN}px, var(--drag-${area}, ${sizeOf(area)}px))` : "");
  const row = (middle: string) => [has("left") ? "left" : "", middle, has("right") ? "right" : ""].filter(Boolean).join(" ");
  const style: CSSProperties =
    phone || max
      ? { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)", gridTemplateAreas: `"${max ?? "center"}"` }
      : {
          gridTemplateColumns: [track("left"), `minmax(${CENTER_MIN}px, 1fr)`, track("right")].filter(Boolean).join(" "),
          gridTemplateRows: has("bottom") ? `minmax(160px, 1fr) minmax(120px, var(--drag-bottom, ${sizeOf("bottom")}px))` : "minmax(0, 1fr)",
          gridTemplateAreas: has("bottom") ? `"${row("center")}" "${row("bottom")}"` : `"${row("center")}"`,
        };

  const close = (id: PanelId) => onChange(closePanel(layout, id));
  const add = (id: PanelId, area: AreaId) => {
    if (!phone) return onChange(movePanel(layout, id, area));
    onChange(showPanel(layout, id, byId.get(id)?.home));
    onPhoneSelect(id);
  };

  const areaSection = (area: AreaId, ids: PanelId[], active: PanelId | undefined, select: (id: PanelId) => void) => {
    const toggleMax = () => onMaximize(max ? undefined : area);
    const canMax = !phone && present.length > 0;
    const toolbar = active && byId.get(active)?.toolbar;
    return (
      <section key={area} className={`${AREA_CLASS[area]}${target?.area === area && !target.before ? " is-drop" : ""}`} style={{ gridArea: area, display: has(area) || phone ? undefined : "none" }}>
        <div className={`dock-tabs${ids.length === 1 ? " is-single" : ""}`} data-tips-above onDragOver={(event) => over(event, area)} onDrop={(event) => drop(event, area)}>
          <div
            className="dock-tab-list"
            role="tablist"
            aria-label={phone ? undefined : t("panels.areaPanels", { area: areaLabel(area) })}
            onKeyDown={(event) => {
              if (ids.length < 2) return;
              const current = active ? ids.indexOf(active) : 0;
              const next =
                event.key === "ArrowRight"
                  ? (current + 1) % ids.length
                  : event.key === "ArrowLeft"
                    ? (current - 1 + ids.length) % ids.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? ids.length - 1
                        : -1;
              if (next < 0) return;
              event.preventDefault();
              select(ids[next]!);
              event.currentTarget.querySelectorAll<HTMLButtonElement>(".dock-tab-button")[next]?.focus();
            }}
          >
            {ids.map((id) => {
              const panel = byId.get(id)!;
              const { icon: Icon } = panel;
              const label = panel.heading ?? panel.title;
              const others = ids.filter((other) => other !== id);
              const menu: MenuEntry[] = [
                ...(phone ? [] : [...AREAS.filter((to) => to !== area).map((to) => ({ label: t("panels.moveTo", { area: areaLabel(to) }), onSelect: () => onChange(movePanel(layout, id, to)) })), "separator" as const]),
                ...(canMax ? [{ label: t(max ? "panels.restore" : "panels.maximize"), onSelect: toggleMax }] : []),
                { label: t("panels.reset"), onSelect: onReset },
                "separator",
                { label: t("panels.closeTab"), onSelect: () => close(id) },
                ...(others.length ? [{ label: t("panels.closeOthers"), onSelect: () => onChange(others.reduce(closePanel, layout)) }] : []),
              ];
              return (
                <ContextMenu key={id} items={menu}>
                  <div
                    className={`dock-tab${id === active ? " is-active" : ""}${dragging === id ? " is-dragged" : ""}${target?.area === area && target.before === id ? " is-drop-before" : ""}`}
                    draggable={!phone}
                    title={label}
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault();
                    }}
                    // A middle click closes a tab, as in a browser.
                    onAuxClick={(event) => {
                      if (event.button === 1) close(id);
                    }}
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", panel.title);
                      event.dataTransfer.effectAllowed = "move";
                      onMaximize(undefined);
                      setDragging(id);
                    }}
                    onDragEnd={() => {
                      setDragging(undefined);
                      setTarget(undefined);
                    }}
                    onDragOver={(event) => over(event, area, id)}
                    onDrop={(event) => drop(event, area, id)}
                  >
                    <button type="button" role="tab" aria-selected={id === active} tabIndex={id === active ? 0 : -1} className="dock-tab-button" onClick={() => select(id)} onDoubleClick={canMax ? toggleMax : undefined}>
                      <span className="dock-tab-icon" aria-hidden="true">
                        <Icon size="md" />
                      </span>
                      <span className="dock-tab-label">{label}</span>
                      {panel.badge ? <span className="dock-tab-badge">{panel.badge}</span> : null}
                    </button>
                    <button type="button" className="dock-tab-close" aria-label={t("panels.close", { name: label })} onClick={() => close(id)}>
                      <X size="sm" />
                    </button>
                  </div>
                </ContextMenu>
              );
            })}
          </div>
          {closed.length ? (
            <DockAddPicker
              closed={closed}
              starredPlugins={starredPlugins}
              onToggleStar={onToggleStar}
              onPick={(id) => add(id, area)}
            />
          ) : null}
          {/* There even when empty: it takes the room, so Maximize stays at the end, as OhMyGame's. */}
          <div className="dock-toolbar">{toolbar ? <div className="dock-view-toolbar">{toolbar}</div> : null}</div>
          {canMax ? (
            <IconButton size="sm" className="dock-maximize" label={t(max ? "panels.restore" : "panels.maximize")} onClick={toggleMax}>
              {max ? <Minimize size="md" /> : <Maximize size="md" />}
            </IconButton>
          ) : null}
        </div>
        <div className="dock-body" onDragOver={(event) => over(event, area)} onDrop={(event) => drop(event, area)}>
          {ids.map((id) => (
            <div key={id} role="tabpanel" aria-label={byId.get(id)!.title} className="dock-panel" hidden={id !== active}>
              {mounted.current.has(id) ? <PanelMount node={nodeOf(id)} parking={parking} /> : null}
            </div>
          ))}
          {ids.length ? null : <Empty fill title={t("panels.empty")} />}
        </div>
        {area === "center" || phone || max ? null : (
          <div
            className={RESIZER_CLASS[area]}
            role="separator"
            tabIndex={0}
            aria-orientation={area === "bottom" ? "horizontal" : "vertical"}
            aria-label={t("panels.resize", { area: areaLabel(area) })}
            aria-valuenow={sizeOf(area)}
            onPointerDown={(event) => {
              if (!root.current || event.button !== 0) return;
              // A press here doesn't start selecting the text the drag passes over.
              event.preventDefault();
              resizing.current = { area, bounds: root.current.getBoundingClientRect(), size: sizeOf(area) };
              event.currentTarget.setPointerCapture(event.pointerId);
              document.documentElement.classList.add("is-resizing-dock");
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(area, event);
            }}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onLostPointerCapture={finishResize}
            onDoubleClick={() => onChange({ ...layout, [area]: { ...layout[area], size: SIZES[area] } })}
            onKeyDown={(event) => {
              const grow = area === "left" ? "ArrowRight" : area === "right" ? "ArrowLeft" : "ArrowUp";
              const shrink = area === "left" ? "ArrowLeft" : area === "right" ? "ArrowRight" : "ArrowDown";
              if (event.key !== grow && event.key !== shrink) return;
              event.preventDefault();
              const bounds = root.current?.getBoundingClientRect();
              const limit = bounds ? (area === "bottom" ? Math.max(MIN_SIZE, bounds.height - 160) : Math.max(MIN_SIZE, bounds.width - CENTER_MIN)) : 960;
              onChange({ ...layout, [area]: { ...layout[area], size: Math.min(limit, Math.max(MIN_SIZE, sizeOf(area) + (event.key === grow ? 16 : -16))) } });
            }}
          />
        )}
      </section>
    );
  };

  return (
    <div ref={root} className={`dock${dragging ? " is-dragging" : ""}`} style={style}>
      {phone ? areaSection("center", phoneIds, phoneFront, onPhoneSelect) : AREAS.map((area) => areaSection(area, shown(area), activeOf(area), (id) => onChange({ ...layout, [area]: { ...layout[area], active: id } })))}
      {/* While a tab is dragged, each side with nothing in it shows where it would open. */}
      {dragging
        ? SIDES.filter((area) => !has(area)).map((area) => (
            <div key={area} className={`${ZONE_CLASS[area]}${target?.area === area ? " is-drop" : ""}`} onDragOver={(event) => over(event, area)} onDrop={(event) => drop(event, area)}>
              {t("panels.moveTo", { area: areaLabel(area) })}
            </div>
          ))
        : null}
      {panels.filter((panel) => mounted.current.has(panel.id)).map((panel) => createPortal(panel.content(), nodeOf(panel.id), panel.id))}
    </div>
  );
}
