// The command menu, as OhMyGame's (command-menu.tsx): ⌘K (Ctrl+K elsewhere) or the sidebar's Search lists the
// open project's panels, pages, projects, settings sections (including installed plugin pages) and a few actions;
// ⌘, opens Settings; ⌘N opens the new project dialog; ⌘[ / ⌘] navigate history Back / Forward.
import { useEffect, useRef, useState } from "react";
import { navigate } from "./app.tsx";
import { setAppearance } from "./appearance.ts";
import { listProjects, type Project, projectDisplayName } from "./engine.ts";
import { t } from "./i18n.ts";
import { isComposing } from "./keys.ts";
import { CirclePlus, FolderWithFiles, House, Palette, Plug, Skill, UsersGroupRounded } from "./icons.ts";
import { openNewGame } from "./pages/new-game.tsx";
import { SETTINGS_NAV } from "./pages/settings-shared.tsx";
import { PluginPageIcon, pluginPagePath, pluginSection, usePluginPages } from "./plugin-pages.tsx";
import { ProjectCover, projectPath } from "./shell.tsx";
import { type Command, CommandMenu } from "./ui/index.ts";

const OPEN_EVENT = "omg:command-menu";

/** Opens the command menu from anywhere, such as the sidebar's Search. */
export function openCommandMenu(): void {
  dispatchEvent(new Event(OPEN_EVENT));
}

export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

/** The platform's modifier before a key, as the menus show shortcuts. */
export function shortcut(key: string, shift = false): string {
  return isMac() ? `${shift ? "⇧" : ""}⌘${key.toUpperCase()}` : `Ctrl+${shift ? "Shift+" : ""}${key.toUpperCase()}`;
}

/** A dialog in the way keeps its keys: the menu waits until it closes rather than open over it. */
const otherModalOpen = () => !!document.querySelector('[aria-modal="true"]:not(.ui-command)');

const isEditable = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) return true;
  return (target as HTMLElement).isContentEditable === true;
};

type CommandSource = { current: readonly Command[] };
const extraSources = new Set<CommandSource>();
const sourceListeners = new Set<() => void>();
const notifySources = () => {
  for (const listener of sourceListeners) listener();
};

/** Registers page-specific commands (such as an open project's panels) in the global ⌘K command menu while mounted. */
export function useCommands(commands: readonly Command[]): void {
  const source = useRef<CommandSource>({ current: commands });
  source.current.current = commands;
  useEffect(() => {
    const entry = source.current;
    extraSources.add(entry);
    notifySources();
    return () => {
      extraSources.delete(entry);
      notifySources();
    };
  }, []);
  useEffect(() => {
    if (sourceListeners.size > 0) notifySources();
  }, [commands]);
}

const PAGES = [
  { path: "/", label: () => t("sidebar.home"), icon: House },
  { path: "/projects", label: () => t("sidebar.projects"), icon: FolderWithFiles },
  { path: "/community", label: () => t("sidebar.community"), icon: UsersGroupRounded },
  { path: "/skills", label: () => t("sidebar.skills"), icon: Skill },
  { path: "/plugins", label: () => t("sidebar.plugins"), icon: Plug },
];

export function CommandMenuHost() {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [, setSourceTick] = useState(0);
  const sidebarPluginPages = usePluginPages("sidebar") ?? [];
  const settingsPluginPages = usePluginPages("settings") ?? [];

  useEffect(() => {
    const show = () => !otherModalOpen() && setOpen(true);
    const onKey = (event: KeyboardEvent) => {
      // Only the platform's modifier: Ctrl+K and Ctrl+N edit text on macOS.
      if (event.defaultPrevented || isComposing(event) || event.altKey || event.shiftKey) return;
      if (!(isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      if (otherModalOpen()) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        setOpen((value) => !value);
      } else if (key === "n") {
        event.preventDefault();
        setOpen(false);
        openNewGame();
      } else if (key === ",") {
        event.preventDefault();
        setOpen(false);
        if (!location.pathname.startsWith("/settings")) navigate("/settings/general");
      } else if ((event.key === "[" || event.key === "]") && !isEditable(event.target) && !document.querySelector('[aria-modal="true"]')) {
        event.preventDefault();
        if (event.key === "[") history.back();
        else history.forward();
      }
    };
    addEventListener(OPEN_EVENT, show);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener(OPEN_EVENT, show);
      removeEventListener("keydown", onKey);
    };
  }, []);

  // Re-render while open if a mounted page updates its registered commands.
  useEffect(() => {
    if (!open) return;
    const bump = () => setSourceTick((tick) => tick + 1);
    sourceListeners.add(bump);
    return () => void sourceListeners.delete(bump);
  }, [open]);

  // The projects are read each time the menu opens, most recently used first.
  useEffect(() => {
    if (!open) return;
    let current = true;
    void listProjects().then((list) => current && setProjects(list.filter((project) => !project.missing)), () => {});
    return () => {
      current = false;
    };
  }, [open]);

  const go = (path: string) => location.pathname !== path && navigate(path);
  const extraCommands = open ? [...extraSources].flatMap((source) => source.current) : [];
  const commands: Command[] = open
    ? [
        ...extraCommands,
        ...PAGES.map(({ path, label, icon: Icon }) => ({ id: `page-${path}`, group: t("commandMenu.goTo"), label: label(), keywords: path, icon: <Icon size={16} />, run: () => go(path) })),
        ...sidebarPluginPages.map((page) => ({
          id: `plugin-sidebar-${page.plugin}-${page.id}`,
          group: t("commandMenu.goTo"),
          label: page.title,
          keywords: `${page.plugin} ${page.id} plugin`,
          icon: <PluginPageIcon page={page} />,
          run: () => go(pluginPagePath(page)),
        })),
        { id: "new-project", group: t("commandMenu.goTo"), label: t("sidebar.newProject"), keywords: "new create", icon: <CirclePlus size="md" />, shortcut: shortcut("n"), run: () => openNewGame() },
        ...projects.map((project) => ({
          id: `project-${project.root}`,
          group: t("commandMenu.projects"),
          label: projectDisplayName(project),
          keywords: [project.name, project.pluginInfo?.name, project.skillInfo?.name, ...(project.skillInfo?.skills ?? [])].filter(Boolean).join(" "),
          icon: <ProjectCover project={project} className="sidebar-cover" iconSize={12} mark />,
          run: () => go(projectPath(project)),
        })),
        ...SETTINGS_NAV.flatMap((group) => group.items).map(({ section, icon: Icon }) => ({
          id: `settings-${section}`,
          group: t("commandMenu.settings"),
          label: t(`settings.nav.${section}`),
          keywords: section,
          icon: <Icon size={16} />,
          ...(section === "general" ? { shortcut: shortcut(",") } : {}),
          run: () => go(`/settings/${section}`),
        })),
        ...settingsPluginPages.map((page) => ({
          id: `plugin-settings-${page.plugin}-${page.id}`,
          group: t("commandMenu.settings"),
          label: page.title,
          keywords: `${page.plugin} ${page.id} plugin settings`,
          icon: <PluginPageIcon page={page} />,
          run: () => go(`/settings/${pluginSection(page)}`),
        })),
        {
          id: "toggle-appearance",
          group: t("commandMenu.actions"),
          label: t("commandMenu.toggleAppearance"),
          keywords: "theme dark light",
          icon: <Palette size="md" />,
          run: () => setAppearance(document.documentElement.dataset.appearance === "light" ? "dark" : "light"),
        },
      ]
    : [];
  return <CommandMenu open={open} onClose={() => setOpen(false)} commands={commands} />;
}
