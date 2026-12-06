// The frame of every page outside a project, as OhMyGame's (app-sidebar.tsx, page-frame.tsx, sidebar-page.tsx):
// the sidebar with the brand, the sections, the projects and the account, then one sheet holding the page.
// Narrow windows (a phone) always get the collapsed column, as there.
import { macWindow } from "./appearance.ts";
import { type CSSProperties, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { openCommandMenu, shortcut } from "./command-menu.tsx";
import { useSidebarEntries } from "./sidebar-entries.tsx";
import { BrandLogo } from "./brand/brand-logo.tsx";
import { projectSymbol, type ProjectRenamedEvent, type ProjectSymbol } from "@omg/protocol";
import { fileUrl, isLocal, listProjects, onEvents, type Project } from "./engine.ts";
import { t } from "./i18n.ts";
import {
  Balloon,
  Book,
  Box,
  Camera,
  Cat,
  CloudSun,
  Compass,
  Crown,
  CupHot,
  Fire,
  Gamepad2,
  GhostSmile,
  Globe2,
  type IconComponent,
  Leaf,
  Lightbulb,
  Moon,
  Music2,
  Palette,
  PanelToggle,
  Search,
  Planet,
  Rocket,
  Star,
  Sun,
  Ufo,
  Umbrella,
} from "./icons.ts";
import { AccountMenu } from "./pages/account.tsx";
import { IconButton, MenuAtPoint, type MenuEntry, useToast } from "./ui/index.ts";

const NARROW = "(max-width: 720px)";
const COLLAPSED_KEY = "ohmygame:sidebar-collapsed";
const preferenceListeners = new Set<() => void>();

function subscribeLayout(changed: () => void): () => void {
  const query = matchMedia(NARROW);
  query.addEventListener("change", changed);
  preferenceListeners.add(changed);
  return () => {
    query.removeEventListener("change", changed);
    preferenceListeners.delete(changed);
  };
}

/** Collapsed by choice, or because the window is narrow. */
export function useSidebarLayout(): { collapsed: boolean; narrow: boolean } {
  const narrow = useSyncExternalStore(subscribeLayout, () => matchMedia(NARROW).matches);
  const chosen = useSyncExternalStore(subscribeLayout, () => localStorage.getItem(COLLAPSED_KEY) === "1");
  return { collapsed: chosen || narrow, narrow };
}

function setCollapsed(collapsed: boolean): void {
  if (collapsed) localStorage.setItem(COLLAPSED_KEY, "1");
  else localStorage.removeItem(COLLAPSED_KEY);
  for (const listener of preferenceListeners) listener();
}

// The projects, shared by the sidebar and the page that lists them, so one request serves both.
let projects: Project[] | undefined;
const projectListeners = new Set<(projects: Project[]) => void>();

export function publishProjects(list: Project[]): void {
  projects = list;
  for (const listener of projectListeners) listener(list);
}

let followingRenames = false;

/** A renamed project (its first message named it, or `omg project rename`): the list updates, and its page follows. */
function followRenames(): void {
  if (followingRenames) return;
  followingRenames = true;
  // Renames from before this page opened are history: the page already shows the names they gave.
  let replaying = true;
  onEvents((event) => {
    if (replaying || event.type !== "project.renamed") return;
    const { from, to } = event.data as ProjectRenamedEvent;
    const nameOf = (root: string) => root.slice(root.lastIndexOf("/") + 1);
    void listProjects().then((list) => {
      publishProjects(list);
      if (decodeURIComponent(location.pathname) !== `/p/${nameOf(from)}`) return;
      history.replaceState(null, "", projectPath({ name: nameOf(to) }));
      dispatchEvent(new PopStateEvent("popstate"));
    }, () => {});
  });
  replaying = false;
}

export function useProjects(): Project[] | undefined {
  const [list, setList] = useState(projects);
  useEffect(() => {
    followRenames();
    projectListeners.add(setList);
    // A failed load leaves the list as it was; the next page tries again. Aborted loads (navigating away) fail too.
    void listProjects().then(publishProjects, () => {});
    return () => void projectListeners.delete(setList);
  }, []);
  return list;
}

export function projectPath(project: { name: string }): string {
  return `/p/${encodeURIComponent(project.name)}`;
}

/** A link inside the page: it navigates in place, unless a modifier asks for a new tab. */
export function follow(event: React.MouseEvent, to: string): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  navigate(to);
}

/** `bare`: the page brings its own scrolling area, as Home does. */
/** `active`: the sidebar's item for this page; a plugin's page is `plugin:<name>:<page>`. */
export function PageFrame({ active, bare = false, children }: { active: "home" | "projects" | "community" | "skills" | "plugins" | "settings" | `plugin:${string}`; bare?: boolean; children: ReactNode }) {
  const { collapsed, narrow } = useSidebarLayout();
  const list = useProjects();
  const mac = macWindow();
  return (
    <div className={`page-frame${collapsed ? " is-sidebar-collapsed" : ""}`} style={collapsed ? undefined : ({ "--sidebar-width": "232px" } as CSSProperties)}>
      <nav className="sidebar" aria-label={t("sidebar.mainNavigation")}>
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
        <div className="sidebar-head">
          <a href="/" className="sidebar-brand" aria-label={t("sidebar.brandHome")} onClick={(event) => follow(event, "/")}>
            {/* Collapsed, the logo stands alone above the project icons, at their size. */}
            <BrandLogo size={collapsed ? 32 : 22} />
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
          <div className="sidebar-group">
            {narrow || mac ? null : <SidebarItem icon={<PanelToggle size="md" />} label={t("sidebar.expand")} onClick={() => setCollapsed(false)} />}
            <SidebarItem icon={<Search size="md" />} label={t("sidebar.search")} onClick={openCommandMenu} />
          </div>
        ) : null}
        <SidebarEntries active={active} />
        {list?.length ? (
          <div className="sidebar-group sidebar-recent">
            {collapsed ? null : (
              <div className="sidebar-label-row">
                <span className="sidebar-label">{t("sidebar.quickAccess")}</span>
              </div>
            )}
            <div className="sidebar-project-list">
              {list
                .filter((project) => !project.missing)
                .slice(0, 8)
                .map((project) =>
                  collapsed ? (
                    <a key={project.root} href={projectPath(project)} className="sidebar-app" aria-label={project.name} title={project.name} onClick={(event) => follow(event, projectPath(project))}>
                      <ProjectCover project={project} className="sidebar-app-cover" iconSize={18} mark />
                    </a>
                  ) : (
                    <SidebarItem key={project.root} icon={<ProjectCover project={project} className="sidebar-cover" iconSize={12} mark />} label={project.name} href={projectPath(project)} />
                  ),
                )}
            </div>
          </div>
        ) : null}
        <span className="sidebar-spacer" />
        <div className="sidebar-group">
          <div className="sidebar-account-row">
            <AccountMenu avatarSize={collapsed ? 28 : 24} />
          </div>
        </div>
      </nav>
      <div className="page-sheet">
        {/* On macOS, the page's top edge drags the window. */}
        {mac ? <div className="window-drag-region" aria-hidden="true" data-tauri-drag-region /> : null}
        {bare ? (
          children
        ) : (
          <main className="sidebar-page scroll-on-hover">
            <div className="sidebar-page-inner">{children}</div>
          </main>
        )}
      </div>
    </div>
  );
}

/** The pages' entries, as kept in Settings › Appearance; right-click one to hide it or to arrange them all. */
function SidebarEntries({ active }: { active: string }) {
  const { entries, save } = useSidebarEntries();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number }>();
  const toast = useToast();
  const items: MenuEntry[] = [
    {
      label: t("sidebar.hideEntry"),
      // Changing the setting is for this computer; a paired phone only looks.
      disabled: !isLocal(),
      onSelect: () => {
        const next = entries.map((entry) => (entry.id === menu?.id ? { ...entry, hidden: true } : entry));
        save(next).catch((cause: unknown) =>
          toast({
            title: t("sidebar.hideFailed"),
            description: (cause as { body?: { message?: string } }).body?.message ?? String(cause),
            tone: "danger",
          }),
        );
      },
    },
    {
      label: t("sidebar.customize"),
      onSelect: () => navigate("/settings/appearance"),
    },
  ];
  return (
    <div
      className="sidebar-group"
      onContextMenu={(event) => {
        const id = (event.target as HTMLElement).closest<HTMLElement>("[data-sidebar-entry]")?.dataset.sidebarEntry;
        if (!id) return;
        event.preventDefault();
        setMenu({ id, x: event.clientX, y: event.clientY });
      }}
    >
      {entries
        .filter((entry) => !entry.hidden)
        .map((entry) => (
          <SidebarItem key={entry.id} entry={entry.id} icon={entry.icon(active === entry.id)} label={entry.label} active={active === entry.id} href={entry.href} />
        ))}
      <MenuAtPoint point={menu} items={items} onClose={() => setMenu(undefined)} />
    </div>
  );
}

function SidebarItem({ icon, label, active = false, href, onClick, entry }: { icon: ReactNode; label: string; active?: boolean; href?: string; onClick?: () => void; entry?: string }) {
  // Collapsed, the label is hidden, so it shows on hover; expanded, a tip would repeat it.
  const title = useSidebarLayout().collapsed ? label : undefined;
  const content = (
    <>
      <span className="sidebar-item-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="sidebar-item-label">{label}</span>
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
export function ProjectCover({ project, className, iconSize, mark = false }: { project: Project; className: string; iconSize: number; mark?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const picture = mark ? project.icon || (project.symbol ? undefined : project.cover) : project.cover;
  return (
    <span className={className} aria-hidden="true">
      {picture && failed !== picture ? (
        <img src={fileUrl(project.root, picture)} alt="" draggable={false} onError={() => setFailed(picture)} />
      ) : (
        <SymbolTile symbol={projectSymbol(project.name, project.symbol)} iconSize={iconSize} />
      )}
    </span>
  );
}
