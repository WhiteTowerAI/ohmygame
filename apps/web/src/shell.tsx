// The frame of every page outside a project, as OhMyGame's (app-sidebar.tsx, page-frame.tsx, sidebar-page.tsx):
// the sidebar with the brand, the sections, the projects and the account, then one sheet holding the page.
// Narrow windows (a phone) always get the collapsed column, as there.
import { type CSSProperties, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { BrandLogo } from "./brand/brand-logo.tsx";
import { fileUrl, listProjects, type Project } from "./engine.ts";
import { t } from "./i18n.ts";
import {
  Balloon,
  Book,
  Cat,
  Compass,
  Copy,
  Download,
  FolderWithFiles,
  FolderWithFilesBold,
  Gamepad2,
  GhostSmile,
  type IconComponent,
  Leaf,
  PanelToggle,
  Plug,
  PlugBold,
  Planet,
  Rocket,
} from "./icons.ts";
import { AccountMenu } from "./pages/account.tsx";
import { IconButton, type MenuEntry } from "./ui/index.ts";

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

export function useProjects(): Project[] | undefined {
  const [list, setList] = useState(projects);
  useEffect(() => {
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

export function PageFrame({ active, children }: { active: "projects" | "plugins" | "settings"; children: ReactNode }) {
  const { collapsed, narrow } = useSidebarLayout();
  const list = useProjects();
  return (
    <div className={`page-frame${collapsed ? " is-sidebar-collapsed" : ""}`} style={collapsed ? undefined : ({ "--sidebar-width": "232px" } as CSSProperties)}>
      <nav className="sidebar" aria-label={t("sidebar.mainNavigation")}>
        <div className="sidebar-head">
          <a href="/" className="sidebar-brand" aria-label={t("sidebar.brandHome")} onClick={(event) => follow(event, "/")}>
            {/* Collapsed, the logo stands alone above the project icons, at their size. */}
            <BrandLogo size={collapsed ? 32 : 22} />
            <span>OhMyGame</span>
          </a>
          {collapsed ? null : (
            <IconButton size="sm" label={t("sidebar.collapse")} onClick={() => setCollapsed(true)}>
              <PanelToggle size="md" />
            </IconButton>
          )}
        </div>
        {collapsed && !narrow ? (
          <div className="sidebar-group">
            <SidebarItem icon={<PanelToggle size="md" />} label={t("sidebar.expand")} onClick={() => setCollapsed(false)} />
          </div>
        ) : null}
        <div className="sidebar-group">
          <SidebarItem
            icon={active === "projects" ? <FolderWithFilesBold size="md" /> : <FolderWithFiles size="md" />}
            label={t("sidebar.projects")}
            active={active === "projects"}
            href="/"
          />
          <SidebarItem icon={active === "plugins" ? <PlugBold size="md" /> : <Plug size="md" />} label={t("sidebar.plugins")} active={active === "plugins"} href="/plugins" />
        </div>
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
                      <ProjectCover project={project} className="sidebar-app-cover" iconSize={18} />
                    </a>
                  ) : (
                    <SidebarItem key={project.root} icon={<ProjectCover project={project} className="sidebar-cover" iconSize={12} />} label={project.name} href={projectPath(project)} />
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
        <main className="sidebar-page scroll-on-hover">
          <div className="sidebar-page-inner">{children}</div>
        </main>
      </div>
    </div>
  );
}

function SidebarItem({ icon, label, active = false, href, onClick }: { icon: ReactNode; label: string; active?: boolean; href?: string; onClick?: () => void }) {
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
      <a href={href} className={className} aria-current={active ? "page" : undefined} title={title} onClick={(event) => follow(event, href)}>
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

/**
 * What every project offers wherever it shows (its card, its page's title): the project as a ZIP, as `omg export`
 * packs it (the engine packs it, then the browser saves it), and its folder's path.
 */
export function projectMenu(project: Project): MenuEntry[] {
  return [
    {
      label: t("projectMenu.export"),
      icon: <Download size="sm" />,
      onSelect: () => {
        const link = document.createElement("a");
        link.href = `/v1/project-export?${new URLSearchParams({ root: project.root })}`;
        link.download = `${project.name}.zip`;
        link.click();
      },
    },
    { label: t("projectMenu.copyPath"), icon: <Copy size="sm" />, onSelect: () => void navigator.clipboard?.writeText(project.root) },
  ];
}

const SYMBOLS: IconComponent[] = [Planet, Leaf, GhostSmile, Compass, Cat, Rocket, Gamepad2, Balloon, Book];

/** The project's latest playtest picture, or, before one, an icon on a tone picked by its name, as OhMyGame's placeholder. */
export function ProjectCover({ project, className, iconSize }: { project: Project; className: string; iconSize: number }) {
  const [failed, setFailed] = useState(false);
  const hash = [...project.name].reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) >>> 0, 7);
  const Symbol = SYMBOLS[hash % SYMBOLS.length]!;
  return (
    <span className={className} aria-hidden="true">
      {project.cover && !failed ? (
        <img src={fileUrl(project.root, project.cover)} alt="" draggable={false} onError={() => setFailed(true)} />
      ) : (
        <span className="project-cover-placeholder" style={{ background: `var(--project-cover-bg-${hash % 4})` }}>
          <Symbol size={iconSize} aria-hidden="true" />
        </span>
      )}
    </span>
  );
}
