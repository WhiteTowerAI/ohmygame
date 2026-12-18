// The panels a project can show and where they are, as OhMyGame's panel layout (panel-layout.tsx,
// workspace-layout.ts). Built-in and plugin panels are in one registry; the layout
// puts them in four areas (left, center, right, bottom), each a group of tabs. Tabs drag to another area, or to a
// side with nothing in it yet; the layout is plain data, kept for each project. On a phone the panels share one area.
import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChatSquare, ChevronDown, ChevronRight, Code2, FileText, GalleryWide, Gamepad2, Globe2, Image, Maximize, Minimize, Plug, Plus, Running, Search, Skill, Sparkles, Star, StarBold, X, type IconComponent } from "../icons.ts";
import { t } from "../i18n.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { Button, ContextMenu, DropdownMenu, Empty, IconButton, Popover, Skeleton, type MenuEntry } from "../ui/index.ts";
import { keepChoice, readChoice } from "../choices.ts";
import { ErrorBoundary } from "../error-boundary.tsx";
import { AREAS, areaOf, type AreaId, type BuiltIn, closePanel, type Layout, LAYOUT_VERSION, movePanel, type PanelId, parseLayout, resolveLayout, showPanel, type Side, SIDES, SIZES } from "./panel-layout.ts";

/** Invokes a panel's content factory inside its own ErrorBoundary so synchronous factory throws stay isolated. */
function PanelContent({ render }: { render: () => ReactNode }) {
  return <>{render()}</>;
}

export interface PanelDef {
  id: PanelId;
  title: string;
  /** What its tab reads where that isn't its name, as the chat's conversation. */
  heading?: string;
  /** True while `heading` is still loading, so the tab reserves its slot without flashing a placeholder title. */
  headingLoading?: boolean;
  icon: ReactNode;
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
  skill: { icon: Skill, title: () => t("panels.skill") },
  lab: { icon: Sparkles, title: () => t("panels.lab") },
};

export const BUILT_INS = Object.keys(BUILT_IN) as BuiltIn[];

/** A built-in panel, with what it shows and its controls. */
export function builtInPanel(id: BuiltIn, content: () => ReactNode, extra: Pick<PanelDef, "heading" | "headingLoading" | "badge" | "toolbar" | "keepMounted"> = {}): PanelDef {
  const { icon: Icon, title } = BUILT_IN[id];
  return { id, title: title(), icon: <Icon size="sm" />, content, ...extra };
}

/** A plugin project's own page as a first-class Dock panel (`page:<id>`), keeping its layout slot across manifest renames. */
export function ownPagePanel(
  page: { plugin: string; id: string; title: string; icon?: string },
  content: () => ReactNode,
  extra: Pick<PanelDef, "badge" | "toolbar"> = {},
): PanelDef {
  return { id: `page:${page.id}`, title: page.title, icon: <PluginTile size="xs" slug={page.plugin} name={page.title} icon={page.icon} />, content, ...extra };
}

/** A plugin's project page as a panel (`plugin:<name>:<page>`), under its title, with the plugin's icon or monogram. */
export function pluginPanel(page: { plugin: string; id: string; title: string; icon?: string; area?: AreaId }, content: () => ReactNode): PanelDef {
  return { id: `plugin:${page.plugin}:${page.id}`, plugin: page.plugin, title: page.title, icon: <PluginTile size="xs" slug={page.plugin} name={page.title} icon={page.icon} />, ...(page.area ? { home: page.area } : {}), content };
}

const MIN_SIZE = 200;
const SIDE_MIN = 160;
const CENTER_MIN = 320;
/** How near a crowded tab strip's edge a dragged tab scrolls it, and how far per move. */
const DRAG_EDGE = 32;
const DRAG_SCROLL = 12;
/** The gap between areas, --dock-gap in OhMyGame's panel-layout.css. */
const GAP = 8;

const LATEST_KEY = "ohmygame:layout";
const readLayout = (key: string): Layout | undefined => parseLayout(readChoice(key));

/** Whether this project has kept a layout of its own. */
export const hasOwnLayout = (project: string) => readLayout(`${LATEST_KEY}:${project}`) !== undefined;

/** `made`: the project was just made, so it starts from its clean default layout rather than inheriting another project's. */
export function loadLayout(project: string, fallback: Layout, made = false): Layout {
  return resolveLayout(made ? undefined : readLayout(`${LATEST_KEY}:${project}`), readLayout(LATEST_KEY), fallback, made);
}

export function saveLayout(project: string, layout: Layout): void {
  try {
    const value = JSON.stringify({ version: LAYOUT_VERSION, layout });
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
    const { id, title, icon, plugin } = panel;
    const starred = Boolean(plugin && starredPlugins?.has(plugin));
    return (
      <div key={id} className="dock-picker-row">
        <button type="button" role="menuitem" className="ui-menu-item dock-picker-open" onClick={() => select(id)}>
          <span className="ui-menu-icon" aria-hidden="true">
            {icon}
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
        <Plus size="sm" />
      </IconButton>
      <Popover open={open} onClose={closePicker} anchor={triggerRef} placement="bottom-start" className={`ui-popover-menu dock-picker${showSearch ? " has-search" : ""}`} label={t("panels.add")}>
        <div ref={menuRef} className="ui-menu" role="menu" onKeyDown={onMenuKeyDown}>
          {!searching &&
            builtInClosed.map(({ id, title, icon }) => (
              <button key={id} type="button" role="menuitem" className="ui-menu-item" onClick={() => select(id)}>
                <span className="ui-menu-icon" aria-hidden="true">
                  {icon}
                </span>
                <span className="ui-menu-label">{title}</span>
              </button>
            ))}
          {!searching && builtInClosed.length > 0 && pluginClosed.length > 0 ? <div className="ui-menu-separator" role="separator" /> : null}
          {!searching ? starredClosed.map(pluginRow) : null}
          {shouldCollapse && !expanded ? (
            <button type="button" role="menuitem" className="ui-menu-item dock-picker-more" onClick={() => setExpanded(true)}>
              <span className="ui-menu-icon" aria-hidden="true">
                <Plug size="sm" />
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
                    <Plug size="sm" />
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

/**
 * An area's tab strip: tracks whether its scrollable `.dock-tab-list` overflows (`is-crowded`) and past which edges
 * (`is-scrolled-start` / `is-scrolled-end`) to show edge fades and the compact `▾` all-tabs menu, and keeps the active
 * tab scrolled into view without shifting tab widths.
 */
function DockTabStrip({
  single,
  area,
  resetKey,
  children,
}: {
  single: boolean;
  area: AreaId;
  resetKey: string;
  children: ReactNode;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState("");
  useLayoutEffect(() => {
    const list = strip.current?.querySelector<HTMLElement>(".dock-tab-list");
    if (!list) return;
    const measure = () => {
      const { scrollLeft, scrollWidth, clientWidth } = list;
      const next = `${scrollWidth > clientWidth + 1 ? " is-crowded" : ""}${scrollLeft > 1 ? " is-scrolled-start" : ""}${scrollLeft + clientWidth < scrollWidth - 1 ? " is-scrolled-end" : ""}`;
      setScroll((prev) => (prev === next ? prev : next));
    };
    const activeTab = list.querySelector<HTMLElement>(".dock-tab.is-active");
    if (activeTab) {
      const listRect = list.getBoundingClientRect();
      const tabRect = activeTab.getBoundingClientRect();
      if (tabRect.left < listRect.left) list.scrollLeft -= listRect.left - tabRect.left;
      else if (tabRect.right > listRect.right) list.scrollLeft += tabRect.right - listRect.right;
    }
    measure();
    list.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(list);
    for (const tab of list.querySelectorAll(".dock-tab")) observer?.observe(tab);
    return () => {
      list.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [resetKey]);
  return (
    <div ref={strip} className={`dock-tabs${scroll}${single ? " is-single" : ""}`} data-tips-above data-dock-area={area}>
      {children}
    </div>
  );
}

export function Dock({
  project,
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
  /** Project identifier included in each panel's ErrorBoundary resetKey. */
  project?: string;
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

  const cancelTabDrag = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelTabDrag.current?.(), []);

  function startTabDrag(event: ReactPointerEvent<HTMLDivElement>, id: PanelId, label: string) {
    if (phone || event.button !== 0 || (event.target as Element).closest(".dock-tab-close")) return;
    cancelTabDrag.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    let ghost: HTMLElement | undefined;
    let hoveredTarget: { area: AreaId; before?: PanelId } | undefined;

    const hitDock = (x: number, y: number): { area: AreaId; before?: PanelId } | undefined => {
      const element = document.elementFromPoint(x, y);
      if (!element) return undefined;
      const tab = element.closest<HTMLElement>("[data-dock-tab]");
      if (tab) {
        const area = tab.dataset.dockArea as AreaId | undefined;
        const before = tab.dataset.dockTab as PanelId | undefined;
        if (area && before) return { area, before };
      }
      const zone = element.closest<HTMLElement>("[data-dock-area]");
      const area = zone?.dataset.dockArea as AreaId | undefined;
      return area ? { area } : undefined;
    };

    const suppressClick = (click: MouseEvent) => {
      click.preventDefault();
      click.stopPropagation();
    };

    const cleanup = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKey);
      cancelTabDrag.current = undefined;
      if (!active) return;
      ghost?.remove();
      document.body.style.cursor = "";
      document.documentElement.classList.remove("is-resizing-dock");
      const finalTarget = hoveredTarget;
      setDragging(undefined);
      setTarget(undefined);
      if (commit && finalTarget) onChange(movePanel(layout, id, finalTarget.area, finalTarget.before));
      if (commit) {
        window.addEventListener("click", suppressClick, { capture: true, once: true });
        requestAnimationFrame(() => window.removeEventListener("click", suppressClick, { capture: true }));
      }
    };

    const onMove = (move: PointerEvent) => {
      if (!active) {
        if (Math.hypot(move.clientX - startX, move.clientY - startY) < 5) return;
        active = true;
        onMaximize(undefined);
        setDragging(id);
        document.body.style.cursor = "grabbing";
        document.documentElement.classList.add("is-resizing-dock");
        ghost = document.createElement("div");
        ghost.textContent = label;
        Object.assign(ghost.style, {
          position: "fixed",
          left: "0",
          top: "0",
          zIndex: "9999",
          pointerEvents: "none",
          padding: "5px 10px",
          borderRadius: "8px",
          background: "var(--color-surface-raised)",
          color: "var(--color-text)",
          boxShadow: "var(--shadow-float)",
          fontSize: "var(--text-sm, 12px)",
          fontFamily: "var(--font-sans, system-ui)",
          opacity: "0.94",
          willChange: "transform",
        });
        document.body.append(ghost);
      }
      if (ghost) ghost.style.transform = `translate3d(${Math.round(move.clientX + 12)}px, ${Math.round(move.clientY + 12)}px, 0)`;
      const hovered = document.elementFromPoint(move.clientX, move.clientY);
      const list = hovered?.closest<HTMLElement>(".dock-tab-list");
      if (list && list.scrollWidth > list.clientWidth) {
        const box = list.getBoundingClientRect();
        if (move.clientX < box.left + DRAG_EDGE) list.scrollLeft -= DRAG_SCROLL;
        else if (move.clientX > box.right - DRAG_EDGE) list.scrollLeft += DRAG_SCROLL;
      }
      const next = hitDock(move.clientX, move.clientY);
      if (next?.area !== hoveredTarget?.area || next?.before !== hoveredTarget?.before) {
        hoveredTarget = next;
        setTarget(next);
      }
    };
    const onUp = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onKey = (key: KeyboardEvent) => {
      if (key.key === "Escape") cleanup(false);
    };
    cancelTabDrag.current = onCancel;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKey);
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
    const stripResetKey = `${max ?? ""}|${layout[area].size}|${active ?? ""}|${ids.map((id) => `${id}:${byId.get(id)?.heading ?? byId.get(id)?.title ?? ""}`).join(",")}`;
    return (
      <section key={area} className={`${AREA_CLASS[area]}${target?.area === area && !target.before ? " is-drop" : ""}`} style={{ gridArea: area, display: has(area) || phone ? undefined : "none" }}>
        <DockTabStrip single={ids.length === 1} area={area} resetKey={stripResetKey}>
          <div
            className="dock-tab-list"
            role="tablist"
            aria-label={phone ? undefined : t("panels.areaPanels", { area: areaLabel(area) })}
            onWheel={(event) => {
              // A mouse wheel scrolls a crowded strip sideways.
              const list = event.currentTarget;
              if (!event.deltaX && list.scrollWidth > list.clientWidth) list.scrollLeft += event.deltaY;
            }}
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
                    data-draggable={!phone || undefined}
                    data-dock-area={area}
                    data-dock-tab={id}
                    title={label}
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault();
                    }}
                    // A middle click closes a tab, as in a browser.
                    onAuxClick={(event) => {
                      if (event.button === 1) close(id);
                    }}
                    onPointerDown={(event) => startTabDrag(event, id, label)}
                  >
                    <button type="button" role="tab" aria-selected={id === active} tabIndex={id === active ? 0 : -1} className="dock-tab-button" onClick={() => select(id)} onDoubleClick={canMax ? toggleMax : undefined}>
                      <span className="dock-tab-icon" aria-hidden="true">
                        {panel.icon}
                      </span>
                      <span className="dock-tab-label">{panel.headingLoading ? <Skeleton width="10em" height={14} /> : label}</span>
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
          {ids.length > 1 ? (
            <DropdownMenu
              placement="bottom-start"
              items={ids.map((id) => {
                const panel = byId.get(id)!;
                return { label: panel.heading ?? panel.title, icon: panel.icon, checked: id === active, onSelect: () => select(id) };
              })}
              trigger={(props) => (
                <IconButton {...props} size="sm" className="dock-all" label={t("panels.all")}>
                  <ChevronDown size="sm" />
                </IconButton>
              )}
            />
          ) : null}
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
              {max ? <Minimize size="sm" /> : <Maximize size="sm" />}
            </IconButton>
          ) : null}
        </DockTabStrip>
        <div className="dock-body" data-dock-area={area}>
          {ids.map((id) => (
            <div key={id} role="tabpanel" aria-label={byId.get(id)!.title} className="dock-panel" hidden={id !== active}>
              {mounted.current.has(id) ? <PanelMount node={nodeOf(id)} parking={parking} /> : null}
            </div>
          ))}
          {ids.length ? null : <Empty fill title={t("panels.empty")} action={<Button onClick={onReset}>{t("panels.reset")}</Button>} />}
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
            <div key={area} className={`${ZONE_CLASS[area]}${target?.area === area ? " is-drop" : ""}`} data-dock-area={area}>
              {t("panels.moveTo", { area: areaLabel(area) })}
            </div>
          ))
        : null}
      {panels.filter((panel) => mounted.current.has(panel.id)).map((panel) =>
        createPortal(
          <ErrorBoundary resetKey={`${panel.id}:${project ?? ""}`} label={panel.title}>
            <PanelContent render={panel.content} />
          </ErrorBoundary>,
          nodeOf(panel.id),
          panel.id,
        ),
      )}
    </div>
  );
}
