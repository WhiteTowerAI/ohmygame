// The frame of every page outside a project, as OhMyGame's (app-sidebar.tsx, page-frame.tsx, sidebar-page.tsx):
// the sidebar with the brand, the sections, the projects and the account, then one sheet holding the page.
// Narrow windows (a phone) always get the collapsed column, as there.
import { framelessWindow, inShell, macWindow, openInNewWindow, shellInvoke, windowsWindow } from "./appearance.ts";
import { type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { copyText } from "./clipboard.ts";
import { openCommandMenu, shortcut } from "./command-menu.tsx";
import { useFaultyGamesCount } from "./community-faults.tsx";
import { type SidebarEntry, useSidebarEntries } from "./sidebar-entries.tsx";
import { visibleSidebarApps } from "./sidebar-order.ts";
import { BrandLogo } from "./brand/brand-logo.tsx";
import { projectSymbol, type ProjectChangedEvent, type ProjectRenamedEvent, type ProjectSymbol } from "@omg/protocol";
import { fileUrl, isGameProject, listProjects, onNewEvents, onResync, type Project, projectDisplayName, projectKind, useCanManageHost } from "./engine.ts";
import { PluginTile } from "./plugin-tile.tsx";
import { SkillTile } from "./skill-tile.tsx";
import { t } from "./i18n.ts";
import { pathName, samePath, within } from "./paths.ts";
import {
  ArrowUp,
  Balloon,
  Book,
  Box,
  Camera,
  Cat,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CloudSun,
  Compass,
  Crown,
  CupHot,
  ExternalLink,
  EyeOff,
  Fire,
  Gamepad2,
  GhostSmile,
  Globe2,
  type IconComponent,
  Leaf,
  Lightbulb,
  Moon,
  MoreHorizontal,
  Music2,
  Palette,
  PanelToggle,
  Plug,
  Plus,
  Search,
  SlidersHorizontal,
  Planet,
  Rocket,
  Star,
  Sun,
  Ufo,
  Umbrella,
  X,
} from "./icons.ts";
import { AccountMenu } from "./pages/account.tsx";
import { openNewGame } from "./pages/new-game.tsx";
import { ProjectNavList, renameProjectChoices } from "./project-list.tsx";
import { aggregateRunStatus, useProjectAlerts } from "./run-alerts.ts";
import { UpdatePill } from "./update.tsx";
import { ErrorBoundary } from "./error-boundary.tsx";
import { DropdownMenu, IconButton, Loading, MenuAtPoint, type MenuEntry, useToast } from "./ui/index.ts";
import { keepWindowChoice, useWindowChoice } from "./choices.ts";
import { keepLocal, keptLocal } from "./kept.ts";

const NARROW = "(max-width: 720px)";
const COLLAPSED_KEY = "ohmygame:sidebar-collapsed";
const WIDTH_KEY = "ohmygame:sidebar-width";
// Quick access, as OhMyGame's: its heading folds it, its menu picks how many projects it lists.
const QUICK_FOLDED_KEY = "ohmygame:quick-access-folded";
const QUICK_COUNT_KEY = "ohmygame:quick-access-count";
const APPS_FOLDED_KEY = "ohmygame:sidebar-apps-folded";
const APPS_EXPANDED_KEY = "ohmygame:sidebar-apps-expanded";
const QUICK_COUNTS = [5, 8, 12] as const;
const DEFAULT_QUICK_COUNT = 8;
const EXPANDED_APP_PREVIEW = 4;
const COLLAPSED_APP_PREVIEW = 3;
const MIN_WIDTH = 200;
const MAX_WIDTH = 360;
const DEFAULT_WIDTH = 232;
const clampWidth = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
function subscribeNarrow(changed: () => void): () => void {
  const query = matchMedia(NARROW);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

/** Collapsed by choice, or because the window is narrow; expanded, as wide as it was dragged (as OhMyGame's). */
export function useSidebarLayout(): { collapsed: boolean; narrow: boolean; width: number } {
  const narrow = useSyncExternalStore(subscribeNarrow, () => matchMedia(NARROW).matches);
  const chosen = useWindowChoice(COLLAPSED_KEY) === "1";
  const width = clampWidth(Number(useWindowChoice(WIDTH_KEY)) || DEFAULT_WIDTH);
  return { collapsed: chosen || narrow, narrow, width };
}

/** Whether Quick access is folded, and how many projects it lists (0: all). */
function useQuickAccess(): { folded: boolean; count: number } {
  const folded = useWindowChoice(QUICK_FOLDED_KEY) === "1";
  const kept = Number(useWindowChoice(QUICK_COUNT_KEY) ?? DEFAULT_QUICK_COUNT);
  const count = kept === 0 || QUICK_COUNTS.includes(kept as (typeof QUICK_COUNTS)[number]) ? kept : DEFAULT_QUICK_COUNT;
  return { folded, count };
}

/** Whether the sidebar Apps section is folded or expanded past its default preview cap in this window. */
function useSidebarAppsState(): { folded: boolean; expanded: boolean } {
  const folded = useWindowChoice(APPS_FOLDED_KEY) === "1";
  const expanded = useWindowChoice(APPS_EXPANDED_KEY) === "1";
  return { folded, expanded };
}

function setWidth(width: number): void {
  keepWindowChoice(WIDTH_KEY, String(clampWidth(width)));
}

/** The expanded sidebar's right edge, as OhMyGame's: drag or use the arrow keys to resize, double-click to go back. */
function SidebarResizer({ width, frame }: { width: number; frame: RefObject<HTMLDivElement | null> }) {
  const resizing = useRef<{ left: number; width: number } | null>(null);
  useEffect(
    () => () => {
      document.documentElement.classList.remove("is-resizing-sidebar");
      frame.current?.style.removeProperty("--drag-sidebar-width");
    },
    [frame],
  );
  const stop = () => {
    const drag = resizing.current;
    if (!drag) return;
    resizing.current = null;
    document.documentElement.classList.remove("is-resizing-sidebar");
    frame.current?.style.removeProperty("--drag-sidebar-width");
    if (drag.width !== width) setWidth(drag.width);
  };
  return (
    <div
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("sidebar.resize")}
      tabIndex={0}
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || !frame.current) return;
        event.preventDefault();
        resizing.current = { left: frame.current.getBoundingClientRect().left, width };
        event.currentTarget.setPointerCapture(event.pointerId);
        document.documentElement.classList.add("is-resizing-sidebar");
      }}
      onPointerMove={(event) => {
        const drag = resizing.current;
        if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        drag.width = clampWidth(event.clientX - drag.left);
        frame.current?.style.setProperty("--drag-sidebar-width", `${drag.width}px`);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") setWidth(width - 16);
        else if (event.key === "ArrowRight") setWidth(width + 16);
        else return;
        event.preventDefault();
      }}
    />
  );
}

function setCollapsed(collapsed: boolean): void {
  keepWindowChoice(COLLAPSED_KEY, collapsed ? "1" : null);
}

// The projects, shared by the sidebar and the page that lists them, so one request serves both.
const PROJECTS_STALE_MS = 20_000;
let projects: Project[] | undefined;
let projectsError: string | undefined;
let projectsFetchedAt = 0;
const projectListeners = new Set<(state: { projects: Project[] | undefined; error: string | undefined }) => void>();

function notifyProjects(): void {
  const snapshot = { projects, error: projectsError };
  for (const listener of projectListeners) listener(snapshot);
}

const parseProjectCount = (raw: unknown): number | undefined => (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined);

/** Last known count of live non-plugin projects, so Projects reserves matching skeletons on cold reload. */
export const cachedProjectCount = (): number | undefined => keptLocal("project-count", parseProjectCount);

function sameRecord(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameRecord(item, b[index]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return keysA.length === keysB.length && keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameRecord((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** Reuses unchanged project object references (and the list itself when nothing changed) so passive focus refreshes don't re-render trees. */
export function reconcileProjects(previous: Project[] | undefined, next: Project[]): Project[] {
  if (!previous) return next;
  const byRoot = new Map(previous.map((item) => [item.root, item]));
  let unchanged = previous.length === next.length;
  const merged = next.map((item, index) => {
    const kept = byRoot.get(item.root);
    const chosen = kept && sameRecord(kept, item) ? kept : item;
    if (unchanged && previous[index] !== chosen) unchanged = false;
    return chosen;
  });
  return unchanged ? previous : merged;
}

function publishProjects(list: Project[]): void {
  const hadError = projectsError !== undefined;
  const next = reconcileProjects(projects, list);
  projectsError = undefined;
  projectsFetchedAt = Date.now();
  keepLocal("project-count", next.filter((project) => !project.missing && isGameProject(project)).length);
  if (next === projects && !hadError) return;
  projects = next;
  notifyProjects();
}

function publishProjectsError(cause: unknown): void {
  if (projects !== undefined) return;
  projectsError = cause instanceof Error ? cause.message : String(cause);
  notifyProjects();
}

let followingRenames = false;
let projectsSeq = 0;
let loadingProjects: Promise<Project[]> | undefined;

function fetchProjects(): Promise<Project[]> {
  const seq = ++projectsSeq;
  if (projects === undefined && projectsError !== undefined) {
    projectsError = undefined;
    notifyProjects();
  }
  return listProjects().then(
    (list) => {
      if (seq === projectsSeq) publishProjects(list);
      return list;
    },
    (cause) => {
      if (seq === projectsSeq) publishProjectsError(cause);
      throw cause;
    },
  );
}

/** Forces a fresh project list read and publishes it unless superseded by a newer refresh. */
export function refreshProjects(): Promise<Project[] | undefined> {
  loadingProjects = undefined;
  return fetchProjects().catch(() => undefined);
}

/** Ensures the shared project list is loaded and kept in sync with live events. */
export function ensureProjects(): Promise<Project[]> {
  followRenames();
  return projects ? Promise.resolve(projects) : loadProjectsOnce();
}

/** Human-facing display label for a project root from the cached project list, falling back to its folder basename. */
export function projectLabelForRoot(root: string): string {
  const known = projects?.find((item) => item.root === root);
  return known ? projectDisplayName(known) : pathName(root);
}

function loadProjectsOnce(): Promise<Project[]> {
  if (projects !== undefined && Date.now() - projectsFetchedAt < PROJECTS_STALE_MS) return Promise.resolve(projects);
  if (!loadingProjects) {
    const run = fetchProjects().finally(() => {
      if (loadingProjects === run) loadingProjects = undefined;
    });
    loadingProjects = run;
  }
  return loadingProjects;
}

/** Keeps the project list in sync on folder renames (`project.renamed`), `ohmygame.json` or icon/cover edits, and engine resyncs. */
function followRenames(): void {
  if (followingRenames) return;
  followingRenames = true;
  onResync(() => void refreshProjects());
  onNewEvents((event) => {
    if (event.type === "projects.changed") {
      void refreshProjects();
      return;
    }
    if (event.type === "project.changed") {
      const { project: root, files } = event.data as ProjectChangedEvent;
      if (!files.includes("ohmygame.json")) {
        const known = projects?.find((item) => samePath(item.root, root));
        const pictureHit =
          known &&
          [known.icon, known.cover].some((file) => {
            const relative = file ? within(root, file) : undefined;
            return Boolean(relative && files.includes(relative));
          });
        if (!pictureHit) return;
      }
      void refreshProjects();
      return;
    }
    if (event.type !== "project.renamed") return;
    const { from, to } = event.data as ProjectRenamedEvent;
    renameProjectChoices(from, to);
    const seq = ++projectsSeq;
    loadingProjects = undefined;
    const updateRoute = () => {
      if (decodeURIComponent(location.pathname) !== `/p/${pathName(from)}`) return;
      history.replaceState(null, "", projectPath({ name: pathName(to) }));
      dispatchEvent(new PopStateEvent("popstate"));
    };
    void listProjects().then((list) => {
      if (seq === projectsSeq) publishProjects(list);
      updateRoute();
    }, updateRoute);
  });
}

export function useProjectsState(): { projects: Project[] | undefined; error: string | undefined; retry: () => void } {
  const [state, setState] = useState(() => ({ projects, error: projectsError }));
  useEffect(() => {
    followRenames();
    projectListeners.add(setState);
    setState((current) => (current.projects === projects && current.error === projectsError ? current : { projects, error: projectsError }));
    void loadProjectsOnce().catch(() => {});
    return () => void projectListeners.delete(setState);
  }, []);
  return { projects: state.projects, error: state.error, retry: () => void refreshProjects() };
}

export function useProjects(): Project[] | undefined {
  return useProjectsState().projects;
}

export function projectPath(project: { name: string }): string {
  return `/p/${encodeURIComponent(project.name)}`;
}

/** A link inside the page: it navigates in place, unless a modifier asks for a new tab. */
export function follow(event: React.MouseEvent, to: string): void {
  if (inShell() && (event.metaKey || event.ctrlKey) && event.button === 0) {
    event.preventDefault();
    void openInNewWindow(to === "/" ? "/?home=1" : to, to === "/" ? { forceNew: true } : undefined);
    return;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  if (location.pathname + location.search + location.hash === to) return;
  navigate(to);
}

export type PageFrameActive = "home" | "projects" | "community" | "skills" | "plugins" | "settings" | `plugin:${string}`;

/** `bare`: the page brings its own scrolling area, as Home does. */
/** `active`: the sidebar's item for this page; a plugin's page is `plugin:<name>:<page>`. */
export function PageFrame({
  active,
  bare = false,
  scrollKey,
  boundaryKey,
  children,
}: {
  active: PageFrameActive;
  bare?: boolean;
  /** Resets the non-bare sheet's scroll position when navigating between distinct pages while keeping the sidebar mounted. */
  scrollKey?: string;
  /** Isolates route render errors and lazy-load suspensions inside `.page-sheet` so the sidebar stays mounted. */
  boundaryKey?: string;
  children: ReactNode;
}) {
  const { collapsed, narrow, width } = useSidebarLayout();
  const frame = useRef<HTMLDivElement>(null);
  const pageScroll = useRef<HTMLElement>(null);
  const sidebarBody = useRef<HTMLDivElement>(null);
  const [bodyScrolled, setBodyScrolled] = useState(false);
  useLayoutEffect(() => {
    if (bare || scrollKey === undefined) return;
    if (pageScroll.current) pageScroll.current.scrollTop = 0;
  }, [bare, scrollKey]);
  const local = useCanManageHost();
  const { entries, core, apps, save } = useSidebarEntries();
  const visibleApps = apps.filter((entry) => !entry.hidden);
  const list = useProjects();
  // Plugin and Skill Studios live in Plugins › Mine and Skills › Mine.
  const quick = list?.filter((project) => !project.missing && isGameProject(project)) ?? [];
  const mac = macWindow();
  const { folded, count } = useQuickAccess();
  const fold = () => keepWindowChoice(QUICK_FOLDED_KEY, folded ? "0" : "1");
  const countMenu: MenuEntry[] = [
    { heading: t("sidebar.quickAccessShown") },
    ...[...QUICK_COUNTS, 0].map((each): MenuEntry => ({
      label: each ? t("sidebar.quickAccessCount", { count: each }) : t("sidebar.quickAccessAll", { count: quick.length }),
      checked: count === each,
      radio: true,
      onSelect: () => keepWindowChoice(QUICK_COUNT_KEY, String(each)),
    })),
  ];
  const sheetContent = bare ? (
    children
  ) : (
    <main ref={pageScroll} className="sidebar-page">
      <div className="sidebar-page-inner">{children}</div>
    </main>
  );
  return (
    <div ref={frame} className={`page-frame${collapsed ? " is-sidebar-collapsed" : ""}`} style={collapsed ? undefined : ({ "--sidebar-width": `var(--drag-sidebar-width, ${width}px)` } as CSSProperties)}>
      <nav className="sidebar" data-tips-right={collapsed ? "" : undefined} aria-label={t("sidebar.mainNavigation")}>
        {/* On macOS the top row is the title bar, as OhMyGame's: the window's controls, then the sidebar toggle at its
            right end; collapsed, it spans the window. It drags the window, except at the toggle. */}
        {mac ? (
          <div className="sidebar-titlebar" data-tauri-drag-region="deep">
            {narrow ? null : (
              <IconButton size="sm" label={collapsed ? t("sidebar.expand") : t("sidebar.collapse")} onClick={() => setCollapsed(!collapsed)}>
                <PanelToggle size="md" />
              </IconButton>
            )}
          </div>
        ) : null}
        {/* On Windows the brand row is the sidebar's part of the title bar. */}
        <div className="sidebar-head" {...(windowsWindow() ? { "data-tauri-drag-region": "deep" } : {})}>
          <a href="/" className="sidebar-brand" aria-label={t("sidebar.brandHome")} title={collapsed ? t("sidebar.brandHome") : undefined} onClick={(event) => follow(event, "/")}>
            {/* Collapsed, the logo stands alone above the project icons, at their size. */}
            <BrandLogo seasonal size={collapsed ? 32 : 22} />
            <span>OhMyGame</span>
          </a>
          {/* Expanded, search is an icon at the brand row's end; collapsed, it heads the icons. */}
          {collapsed ? null : (
            <>
              <IconButton size="sm" label={t("sidebar.search")} title={`${t("sidebar.search")} ${shortcut("k")}`} onClick={openCommandMenu}>
                <Search size="md" />
              </IconButton>
              {mac ? null : (
                <IconButton size="sm" label={t("sidebar.collapse")} onClick={() => setCollapsed(true)}>
                  <PanelToggle size="md" />
                </IconButton>
              )}
            </>
          )}
        </div>
        {collapsed ? (
          <div className="sidebar-group sidebar-collapsed-tools">
            {narrow || mac ? null : <SidebarItem icon={<PanelToggle size="md" />} label={t("sidebar.expand")} onClick={() => setCollapsed(false)} />}
            <SidebarItem icon={<Search size="md" />} label={t("sidebar.search")} onClick={openCommandMenu} />
          </div>
        ) : null}
        <SidebarCoreEntries active={active} entries={entries} core={core} local={local} save={save} />
        <div
          ref={sidebarBody}
          className={`sidebar-body${bodyScrolled ? " is-scrolled" : ""}`}
          onScroll={(event) => {
            const scrolled = event.currentTarget.scrollTop > 2;
            if (scrolled !== bodyScrolled) setBodyScrolled(scrolled);
          }}
        >
          {visibleApps.length ? <SidebarPluginApps active={active} collapsed={collapsed} entries={entries} apps={visibleApps} local={local} save={save} /> : null}
          {quick.length ? (
            <>
              {collapsed ? <div className="sidebar-rail-divider" role="separator" /> : null}
              <div className={`sidebar-group sidebar-recent${folded ? " is-folded" : ""}`}>
                {/* The heading folds the list; collapsed, a bare chevron does the same above the icons. */}
                {collapsed ? (
                  <IconButton size="sm" className="sidebar-recent-fold" label={folded ? t("sidebar.showQuickAccess") : t("sidebar.hideQuickAccess")} aria-expanded={!folded} onClick={fold}>
                    {folded ? <ChevronDown size="sm" /> : <ChevronUp size="sm" />}
                  </IconButton>
                ) : (
                  <div className="sidebar-label-row">
                    <button type="button" className="sidebar-label sidebar-label-fold" aria-expanded={!folded} onClick={fold}>
                      {t("sidebar.quickAccess")}
                      <ChevronRight size="xs" className="sidebar-label-caret" />
                    </button>
                    <div className="sidebar-label-actions">
                      <IconButton size="sm" className="sidebar-project-menu" label={t("sidebar.newProject")} title={`${t("sidebar.newProject")} ${shortcut("n")}`} onClick={() => openNewGame()}>
                        <Plus size="sm" />
                      </IconButton>
                      <DropdownMenu
                        placement="bottom-end"
                        items={countMenu}
                        trigger={(props) => (
                          <IconButton {...props} size="sm" className="sidebar-project-menu" label={t("sidebar.quickAccessMenu")}>
                            <SlidersHorizontal size="sm" />
                          </IconButton>
                        )}
                      />
                    </div>
                  </div>
                )}
                {folded ? null : (
                  <ProjectNavList
                    items={quick}
                    variant={collapsed ? "rail" : "sidebar"}
                    limit={count}
                    scrollContainerRef={sidebarBody}
                  />
                )}
              </div>
            </>
          ) : null}
        </div>
        <div className="sidebar-group sidebar-footer">
          <div className="sidebar-account-row">
            <AccountMenu avatarSize={collapsed ? 28 : 24} iconOnly={collapsed} />
            <UpdatePill />
          </div>
        </div>
      </nav>
      {collapsed ? null : <SidebarResizer width={width} frame={frame} />}
      <div className="page-sheet">
        {/* In the desktop shell, the page's top edge drags the window. */}
        {framelessWindow() ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
        {boundaryKey !== undefined ? (
          <ErrorBoundary resetKey={boundaryKey}>
            <Suspense fallback={<Loading />}>{sheetContent}</Suspense>
          </ErrorBoundary>
        ) : (
          sheetContent
        )}
      </div>
    </div>
  );
}

function hideSidebarEntry(
  entries: readonly SidebarEntry[],
  target: SidebarEntry,
  save: (entries: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => Promise<void>,
  toast: ReturnType<typeof useToast>,
): void {
  const before = entries.map((each) => ({ id: each.id, hidden: each.hidden }));
  const next = before.map((each) => (each.id === target.id ? { ...each, hidden: true } : each));
  save(next).then(
    () =>
      toast({
        title: t("sidebar.entryHidden"),
        description: target.label,
        action: { label: t("sidebar.undo"), onClick: () => void save(before) },
      }),
    (cause: unknown) =>
      toast({
        title: t("sidebar.hideFailed"),
        description: (cause as { body?: { message?: string } }).body?.message ?? String(cause),
        tone: "danger",
      }),
  );
}

function sidebarEntryFromContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  list: readonly SidebarEntry[],
): { entry: SidebarEntry; x: number; y: number } | undefined {
  const id = (event.target as HTMLElement).closest<HTMLElement>("[data-sidebar-entry]")?.dataset.sidebarEntry;
  const found = id ? list.find((entry) => entry.id === id) : undefined;
  if (!found) return undefined;
  event.preventDefault();
  return { entry: found, x: event.clientX, y: event.clientY };
}

/** Fixed built-in primary destinations (monochrome line icons); right-click to hide or customize in Settings. */
function SidebarCoreEntries({
  active,
  entries,
  core,
  local,
  save,
}: {
  active: string;
  entries: SidebarEntry[];
  core: SidebarEntry[];
  local: boolean;
  save: (entries: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => Promise<void>;
}) {
  const faultyGamesCount = useFaultyGamesCount();
  const alerts = useProjectAlerts();
  const projects = useProjects();
  const studioActivityFor = (kind: "skill" | "plugin") =>
    aggregateRunStatus(
      alerts,
      (projects ?? []).filter((project) => !project.missing && projectKind(project) === kind).map((project) => project.root),
    );
  const [menu, setMenu] = useState<{ entry: SidebarEntry; x: number; y: number }>();
  const toast = useToast();
  const visibleCore = core.filter((entry) => !entry.hidden);
  const canHide = local && visibleCore.length > 1;
  const items: MenuEntry[] = menu
    ? [
        ...(inShell()
          ? [
              {
                label: t("projectMenu.openInNewWindow"),
                icon: <ExternalLink size="sm" />,
                onSelect: () => void openInNewWindow(menu.entry.href === "/" ? "/?home=1" : menu.entry.href, { forceNew: true }),
              },
            ]
          : []),
        {
          label: t("sidebar.hideEntry"),
          icon: <EyeOff size="sm" />,
          // Changing the setting is for this computer; always leave at least one primary destination visible.
          disabled: !canHide,
          onSelect: () => hideSidebarEntry(entries, menu.entry, save, toast),
        },
        {
          label: t("sidebar.customize"),
          onSelect: () => navigate("/settings/appearance"),
        },
      ]
    : [];
  return (
    <div
      className="sidebar-group sidebar-core"
      onContextMenu={(event) => {
        const hit = sidebarEntryFromContextMenu(event, visibleCore);
        if (hit) setMenu(hit);
      }}
    >
      {visibleCore.map((entry) => {
        const studioActivity = entry.id === "skills" ? studioActivityFor("skill") : entry.id === "plugins" ? studioActivityFor("plugin") : undefined;
        const communityFault = entry.id === "community" && faultyGamesCount > 0;
        const alertTone = communityFault
          ? "warning"
          : studioActivity === "waiting"
            ? "warning"
            : studioActivity;
        const alertLabel = communityFault
          ? t("community.faultDotLabel")
          : studioActivity
            ? t(`projectCard.${studioActivity}`)
            : undefined;
        return (
          <SidebarItem
            key={entry.id}
            entry={entry.id}
            icon={entry.icon(active === entry.id)}
            label={entry.label}
            active={active === entry.id}
            href={entry.href}
            alertDot={communityFault || Boolean(studioActivity)}
            alertTone={alertTone}
            alertLabel={alertLabel}
          />
        );
      })}
      <MenuAtPoint point={menu ? { x: menu.x, y: menu.y } : undefined} items={items} onClose={() => setMenu(undefined)} />
    </div>
  );
}

/** Installed plugins' full-page apps (`place: "sidebar"`), separated from fixed monochrome nav and sharing scroll with Quick access. */
function SidebarPluginApps({
  active,
  collapsed,
  entries,
  apps,
  local,
  save,
}: {
  active: string;
  collapsed: boolean;
  entries: SidebarEntry[];
  apps: SidebarEntry[];
  local: boolean;
  save: (entries: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => Promise<void>;
}) {
  const { folded, expanded } = useSidebarAppsState();
  const [menu, setMenu] = useState<{ entry: SidebarEntry; x: number; y: number }>();
  const toast = useToast();
  const fold = () => keepWindowChoice(APPS_FOLDED_KEY, folded ? "0" : "1");
  const toggleExpanded = () => keepWindowChoice(APPS_EXPANDED_KEY, expanded ? "0" : "1");
  const hideApp = (target: SidebarEntry) => hideSidebarEntry(entries, target, save, toast);
  const openContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const hit = sidebarEntryFromContextMenu(event, apps);
    if (hit) setMenu(hit);
  };

  const moveAppToTop = (target: SidebarEntry) => {
    const coreList = entries.filter((each) => each.kind === "builtin");
    const appList = entries.filter((each) => each.kind === "plugin");
    const reordered = [target, ...appList.filter((each) => each.id !== target.id)];
    const next = [...coreList, ...reordered].map((each) => ({ id: each.id, hidden: each.hidden }));
    save(next).catch((cause: unknown) =>
      toast({
        title: t("sidebar.reorderFailed"),
        description: (cause as { body?: { message?: string } }).body?.message ?? String(cause),
        tone: "danger",
      }),
    );
  };

  const contextItems: MenuEntry[] = menu
    ? [
        ...(inShell()
          ? [
              {
                label: t("projectMenu.openInNewWindow"),
                icon: <ExternalLink size="sm" />,
                onSelect: () => void openInNewWindow(menu.entry.href, { forceNew: true }),
              },
            ]
          : []),
        ...(local && apps[0]?.id !== menu.entry.id
          ? [
              {
                label: t("sidebar.moveToTop"),
                icon: <ArrowUp size="sm" />,
                onSelect: () => moveAppToTop(menu.entry),
              },
            ]
          : []),
        ...(menu.entry.plugin
          ? [
              {
                label: t("sidebar.pluginDetails"),
                icon: <Plug size="sm" />,
                onSelect: () => navigate(`/plugins/${encodeURIComponent(menu.entry.plugin!)}`),
              },
            ]
          : []),
        "separator",
        {
          label: t("sidebar.hideEntry"),
          icon: <EyeOff size="sm" />,
          disabled: !local,
          onSelect: () => hideApp(menu.entry),
        },
        {
          label: t("sidebar.customize"),
          onSelect: () => navigate("/settings/appearance"),
        },
      ]
    : [];

  if (collapsed) {
    const { shown, overflowCount } = visibleSidebarApps(apps, COLLAPSED_APP_PREVIEW, active);
    const overflowMenu: MenuEntry[] = [
      { heading: t("sidebar.apps") },
      ...apps.map(
        (entry): MenuEntry => ({
          label: entry.label,
          icon: <PluginTile size="xs" slug={entry.plugin} name={entry.label} icon={entry.iconUrl} />,
          checked: active === entry.id,
          radio: true,
          onSelect: () => navigate(entry.href),
        }),
      ),
      "separator",
      {
        label: t("sidebar.customize"),
        onSelect: () => navigate("/settings/appearance"),
      },
    ];
    return (
      <>
        <div className="sidebar-rail-divider" role="separator" />
        <div className="sidebar-group sidebar-apps-rail" onContextMenu={openContextMenu}>
          {shown.map((entry) => {
            const here = active === entry.id;
            return (
              <a
                key={entry.id}
                href={entry.href}
                className={`sidebar-app sidebar-plugin-app${here ? " is-active" : ""}`}
                aria-label={entry.label}
                aria-current={here ? "page" : undefined}
                title={entry.label}
                data-sidebar-entry={entry.id}
                onClick={(event) => follow(event, entry.href)}
              >
                <span className="sidebar-app-cover">
                  <PluginTile size="rail" slug={entry.plugin} name={entry.label} icon={entry.iconUrl} />
                </span>
              </a>
            );
          })}
          {overflowCount > 0 ? (
            <DropdownMenu
              placement="right-start"
              items={overflowMenu}
              trigger={(props) => (
                <button {...props} type="button" className="sidebar-app sidebar-app-more" aria-label={t("sidebar.moreApps")} title={t("sidebar.moreApps")}>
                  <MoreHorizontal size="md" />
                </button>
              )}
            />
          ) : null}
          <MenuAtPoint point={menu ? { x: menu.x, y: menu.y } : undefined} items={contextItems} onClose={() => setMenu(undefined)} />
        </div>
      </>
    );
  }

  const { shown, overflowCount } = visibleSidebarApps(apps, expanded ? 0 : EXPANDED_APP_PREVIEW, active);
  const canToggleOverflow = apps.length > EXPANDED_APP_PREVIEW && (overflowCount > 0 || expanded);
  const headerMenu: MenuEntry[] = [
    ...(apps.length > EXPANDED_APP_PREVIEW
      ? [
          {
            label: expanded ? t("sidebar.showFewerApps") : t("sidebar.showAllApps"),
            onSelect: toggleExpanded,
          },
        ]
      : []),
    {
      label: t("sidebar.customize"),
      onSelect: () => navigate("/settings/appearance"),
    },
  ];
  const hasActiveInsideFolded = folded && apps.some((entry) => entry.id === active);

  return (
    <div className={`sidebar-group sidebar-apps${folded ? " is-folded" : ""}`} onContextMenu={openContextMenu}>
      <div className="sidebar-label-row">
        <button type="button" className={`sidebar-label sidebar-label-fold${hasActiveInsideFolded ? " has-active" : ""}`} aria-expanded={!folded} onClick={fold}>
          {t("sidebar.apps")}
          <ChevronRight size="xs" className="sidebar-label-caret" />
        </button>
        <div className="sidebar-label-actions">
          <DropdownMenu
            placement="bottom-end"
            items={headerMenu}
            trigger={(props) => (
              <IconButton {...props} size="sm" className="sidebar-project-menu" label={t("sidebar.appsMenu")}>
                <MoreHorizontal size="sm" />
              </IconButton>
            )}
          />
        </div>
      </div>
      {folded ? null : (
        <div className="sidebar-apps-list">
          {shown.map((entry) => {
            const here = active === entry.id;
            return (
              <div key={entry.id} className="sidebar-item-wrap" data-sidebar-entry={entry.id}>
                <a href={entry.href} className={`sidebar-item sidebar-app-row${here ? " is-active" : ""}`} aria-current={here ? "page" : undefined} onClick={(event) => follow(event, entry.href)}>
                  <span className="sidebar-item-icon" aria-hidden="true">
                    {entry.icon(here)}
                  </span>
                  <span className="sidebar-item-label">
                    <span className="sidebar-item-label-text">{entry.label}</span>
                  </span>
                </a>
                {local ? (
                  <button
                    type="button"
                    className="sidebar-item-hide"
                    aria-label={`${t("sidebar.hideEntry")}: ${entry.label}`}
                    title={t("sidebar.hideEntry")}
                    onClick={() => hideApp(entry)}
                  >
                    <X size="xs" />
                  </button>
                ) : null}
              </div>
            );
          })}
          {canToggleOverflow ? (
            <button type="button" className="sidebar-item sidebar-apps-toggle" onClick={toggleExpanded}>
              <span className="sidebar-item-icon" aria-hidden="true">
                {expanded ? <ChevronUp size="xs" /> : <MoreHorizontal size="sm" />}
              </span>
              <span className="sidebar-item-label">
                {expanded ? t("sidebar.showFewerApps") : t("sidebar.showMoreApps", { count: overflowCount })}
              </span>
            </button>
          ) : null}
        </div>
      )}
      <MenuAtPoint point={menu ? { x: menu.x, y: menu.y } : undefined} items={contextItems} onClose={() => setMenu(undefined)} />
    </div>
  );
}

function SidebarItem({
  icon,
  label,
  active = false,
  href,
  onClick,
  entry,
  alertDot = false,
  alertTone = "warning",
  alertLabel,
}: {
  icon: ReactNode;
  label: string;
  active?: boolean;
  href?: string;
  onClick?: () => void;
  entry?: string;
  alertDot?: boolean;
  alertTone?: "warning" | "working" | "unread";
  alertLabel?: string;
}) {
  // Collapsed, the label is hidden, so it shows on hover; expanded, a tip would repeat it.
  const { collapsed } = useSidebarLayout();
  const title = collapsed ? label : undefined;
  const dotToneClass = alertTone === "warning" ? "" : ` is-${alertTone}`;
  const content = (
    <>
      <span className="sidebar-item-icon" aria-hidden="true">
        {icon}
        {alertDot && collapsed ? <span className={`sidebar-item-dot is-collapsed${dotToneClass}`} /> : null}
      </span>
      <span className="sidebar-item-label">
        <span className="sidebar-item-label-text">{label}</span>
        {alertDot && !collapsed ? <span className={`sidebar-item-dot${dotToneClass}`} aria-hidden="true" /> : null}
      </span>
      {alertDot && alertLabel ? <span className="visually-hidden"> ({alertLabel})</span> : null}
    </>
  );
  const className = `sidebar-item${active ? " is-active" : ""}`;
  if (href)
    return (
      <a href={href} className={className} aria-current={active ? "page" : undefined} title={title} data-sidebar-entry={entry} onClick={(event) => follow(event, href)}>
        {content}
      </a>
    );
  return (
    <button type="button" className={className} title={title} onClick={onClick}>
      {content}
    </button>
  );
}

/** A page's one row of controls: what it shows on the left, what it does on the right. The sidebar names the page. */
export function PageHeader({ title, lead, actions }: { title: string; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="sidebar-page-header">
      <h1 className="visually-hidden">{title}</h1>
      {lead}
      {actions}
    </header>
  );
}

/** The default icon library (`PROJECT_SYMBOLS`), by the names ohmygame.json saves, as OhMyGame's. */
export const SYMBOL_ICONS: Record<ProjectSymbol, IconComponent> = {
  planet: Planet,
  leaf: Leaf,
  ghost: GhostSmile,
  compass: Compass,
  cat: Cat,
  rocket: Rocket,
  cup: CupHot,
  gamepad: Gamepad2,
  moon: Moon,
  balloon: Balloon,
  book: Book,
  palette: Palette,
  "cloud-sun": CloudSun,
  crown: Crown,
  music: Music2,
  box: Box,
  camera: Camera,
  star: Star,
  ufo: Ufo,
  sun: Sun,
  lightbulb: Lightbulb,
  umbrella: Umbrella,
  globe: Globe2,
  fire: Fire,
};

/** A library icon on its background, as OhMyGame's default template. */
export function SymbolTile({ symbol, iconSize }: { symbol: { icon: ProjectSymbol; tone: number }; iconSize: number }) {
  const Symbol = SYMBOL_ICONS[symbol.icon];
  return (
    <span className="project-cover-placeholder" style={{ background: `var(--project-cover-bg-${symbol.tone})` }}>
      <Symbol size={iconSize} aria-hidden="true" />
    </span>
  );
}

/**
 * The project's cover, or, without one, its library icon (`omg project icon --symbol`, else one picked from its name)
 * as OhMyGame's placeholder. `mark` is for the sidebar: the project's own icon comes first there, as OhMyGame's logo,
 * then a library icon it chose.
 */
export function ProjectCover({ project, className, iconSize, mark = false, lazy = false, priority = false }: { project: Project; className: string; iconSize: number; mark?: boolean; lazy?: boolean; priority?: boolean }) {
  const [failed, setFailed] = useState<string>();
  if (projectKind(project) === "plugin") {
    return (
      <PluginTile
        size={iconSize >= 32 ? "lg" : iconSize >= 18 ? "rail" : "xs"}
        slug={project.pluginInfo?.name ?? project.name}
        name={projectDisplayName(project)}
        icon={project.pluginInfo?.icon}
      />
    );
  }
  if (projectKind(project) === "skill") {
    const info = project.skillInfo;
    const cover = info?.cover ? fileUrl(project.root, info.cover, info.coverVersion) : undefined;
    return (
      <SkillTile
        size={iconSize >= 32 ? "lg" : iconSize >= 18 ? "rail" : "xs"}
        slug={info?.slug ?? project.name}
        name={projectDisplayName(project)}
        cover={cover}
      />
    );
  }
  const usingIcon = mark && Boolean(project.icon);
  const picture = usingIcon ? project.icon : mark && project.symbol ? undefined : project.cover;
  const version = usingIcon ? project.iconVersion : project.coverVersion;
  const src = picture ? fileUrl(project.root, picture, version) : undefined;
  return (
    <span className={className} aria-hidden="true">
      {src && failed !== src ? (
        <img
          src={src}
          alt=""
          loading={lazy ? "lazy" : undefined}
          fetchPriority={priority ? "high" : undefined}
          decoding={lazy ? "async" : undefined}
          draggable={false}
          onError={() => setFailed(src)}
        />
      ) : (
        <SymbolTile symbol={projectSymbol(project.name, project.symbol)} iconSize={iconSize} />
      )}
    </span>
  );
}

/** Surfaces a danger toast with a Copy link action whenever the desktop shell or browser fails to open an external URL. */
export function OpenExternalFailureListener(): null {
  const toast = useToast();
  useEffect(() => {
    const onFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: unknown; error?: unknown }>).detail;
      const url = typeof detail?.url === "string" ? detail.url.trim() : "";
      if (!url) return;
      const error = typeof detail?.error === "string" && detail.error.trim() ? detail.error.trim() : undefined;
      toast({
        title: t("shell.openExternalFailed"),
        description: error ? `${url} — ${error}` : url,
        tone: "danger",
        action: {
          label: t("common.copyLink"),
          onClick: () => {
            void copyText(url).then((copied) => {
              toast({
                title: t(copied ? "common.copied" : "common.copyFailed"),
                ...(copied ? {} : { tone: "danger" as const }),
              });
            });
          },
        },
      });
    };
    addEventListener("omg-open-external-failed", onFailed);
    return () => removeEventListener("omg-open-external-failed", onFailed);
  }, [toast]);
  return null;
}

/**
 * The window's controls on Windows, as OhMyGame's: over the page's top right corner, taking no space, so each page's
 * top row reaches the window's edge (the shell's window has no title bar there). Closing the main window hides it.
 */
export function WindowControls() {
  return windowsWindow() ? <WindowsWindowControls /> : null;
}

function WindowsWindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    // Maximizing or restoring resizes the page, by the buttons, the title bar or Windows' own keys.
    const read = () => void shellInvoke("plugin:window|is_maximized", {}, true).then((value) => setMaximized(value === true), () => undefined);
    read();
    addEventListener("resize", read);
    return () => removeEventListener("resize", read);
  }, []);
  const run = (command: string) => () => void shellInvoke(`plugin:window|${command}`, {}, true).catch(() => undefined);
  const resize = maximized ? t("windowControls.restore") : t("windowControls.maximize");
  return (
    <div className="window-controls">
      <button type="button" aria-label={t("windowControls.minimize")} title={t("windowControls.minimize")} onClick={run("minimize")}>
        <svg className="window-glyph" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M.5 5.5h9" />
        </svg>
      </button>
      <button type="button" aria-label={resize} title={resize} onClick={run("toggle_maximize")}>
        {maximized ? (
          <svg className="window-glyph" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2.5 2.5v-2h7v7h-2" />
            <rect x=".5" y="2.5" width="7" height="7" />
          </svg>
        ) : (
          <svg className="window-glyph" viewBox="0 0 10 10" aria-hidden="true">
            <rect x=".5" y=".5" width="9" height="9" />
          </svg>
        )}
      </button>
      <button type="button" className="window-close" aria-label={t("windowControls.close")} title={t("windowControls.close")} onClick={run("close")}>
        <svg className="window-glyph" viewBox="0 0 10 10" aria-hidden="true">
          <path d="m1 1 8 8m0-8-8 8" />
        </svg>
      </button>
    </div>
  );
}
