// The command menu, as OhMyGame's (command-menu.tsx): ⌘K (Ctrl+K elsewhere) or the sidebar's Search lists recent items,
// the open project's panels/chats/files/actions, pages, projects, installed plugins & skills, settings sections and
// global actions; ⌘, opens Settings; ⌘N opens the new project dialog; ⌘[ / ⌘] navigate history Back / Forward.
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "./app.tsx";
import { inShell, openInNewWindow, setAppearance } from "./appearance.ts";
import { keepChoice, readChoice, useChoice } from "./choices.ts";
import { engine, listProjects, type Project, pluginTitle, projectDisplayName, projectKind, skillCoverUrl } from "./engine.ts";
import { t, wordsIn, type Words } from "./i18n.ts";
import { isComposing } from "./keys.ts";
import { CirclePlus, FolderWithFiles, House, Palette, Plug, Skill, UsersGroupRounded, WindowFrame } from "./icons.ts";
import { openNewGame } from "./pages/new-game.tsx";
import { SETTINGS_NAV } from "./pages/settings-shared.tsx";
import { PluginPageIcon, pluginPagePath, pluginSection, usePluginPages } from "./plugin-pages.tsx";
import { recentWorkspaceRoots } from "./preferences.ts";
import { useProjectAlerts } from "./run-alerts.ts";
import { ProjectCover, projectPath } from "./shell.tsx";
import { SkillTile } from "./skill-tile.tsx";
import { type Command, CommandMenu } from "./ui/index.ts";

const OPEN_EVENT = "omg:command-menu";
const RECENTS_KEY = "ohmygame:command-recents";
const MAX_STORED_RECENTS = 12;

interface ListedPlugin {
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
  disabled?: boolean;
  categories?: string[];
}

interface ListedSkill {
  name: string;
  description?: string;
  displayName?: Record<string, string>;
  cover?: string;
  coverVersion?: string;
  scope?: string;
  plugin?: string;
  root?: string;
}

/** Parses persisted recently executed command IDs from a raw UI choice string. */
function parseRecents(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
}

function recordRecent(command: Command): void {
  const next = [command.id, ...parseRecents(readChoice(RECENTS_KEY)).filter((item) => item !== command.id)].slice(0, MAX_STORED_RECENTS);
  keepChoice(RECENTS_KEY, JSON.stringify(next));
}

function allWords(value: Words | Record<string, string> | undefined): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  return Object.values(value).filter(Boolean).join(" ");
}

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

/** Registers page-specific commands (such as an open project's panels, chats, files, and actions) in the global ⌘K command menu while mounted. */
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
  { path: "/", label: () => t("sidebar.home"), keywords: "home 首页", icon: House },
  { path: "/projects", label: () => t("sidebar.projects"), keywords: "projects games 项目 游戏", icon: FolderWithFiles },
  { path: "/community", label: () => t("sidebar.community"), keywords: "community 社区", icon: UsersGroupRounded },
  { path: "/skills", label: () => t("sidebar.skills"), keywords: "skills 技能", icon: Skill },
  { path: "/plugins", label: () => t("sidebar.plugins"), keywords: "plugins 插件", icon: Plug },
];

export function CommandMenuHost() {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [plugins, setPlugins] = useState<ListedPlugin[]>([]);
  const [skills, setSkills] = useState<ListedSkill[]>([]);
  const [sourceTick, setSourceTick] = useState(0);
  const rawRecents = useChoice(RECENTS_KEY);
  const alerts = useProjectAlerts();
  const recentIds = useMemo(() => {
    const commandRecents = parseRecents(rawRecents);
    if (!open) return commandRecents;
    const currentPath = location.pathname.replace(/\/$/, "");
    const activeProject = projects.find((project) => projectPath(project) === currentPath);
    const workspaceRecents = recentWorkspaceRoots()
      .filter((root) => root !== activeProject?.root)
      .slice(0, 4)
      .map((root) => `project-${root}`);
    return [...new Set([...workspaceRecents, ...commandRecents])];
  }, [rawRecents, open, projects]);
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

  // Projects, installed plugins, and installed skills refresh on demand when opening ⌘K.
  useEffect(() => {
    if (!open) return;
    let current = true;
    void listProjects().then((list) => current && setProjects(list.filter((project) => !project.missing)), () => {});
    void engine
      .run("plugin_list", {})
      .then((result) => {
        if (!current) return;
        const listed = (result.data as { plugins?: ListedPlugin[] } | undefined)?.plugins ?? [];
        setPlugins(listed.filter((plugin) => !plugin.disabled));
      })
      .catch(() => {});
    void engine
      .run("skill_list", { everywhere: true })
      .then((result) => {
        if (!current) return;
        const data = result.data as { skills?: ListedSkill[]; projects?: { root: string; skills: ListedSkill[] }[] } | undefined;
        const listed: ListedSkill[] = [
          ...(data?.skills ?? []),
          ...(data?.projects ?? []).flatMap((group) => group.skills.map((skill) => ({ ...skill, root: skill.root ?? group.root }))),
        ];
        const seen = new Set<string>();
        setSkills(
          listed.filter((skill) => {
            const key = `${skill.scope ?? ""}:${skill.plugin ?? ""}:${skill.root ?? ""}:${skill.name}`;
            if (!skill.name || seen.has(key)) return false;
            seen.add(key);
            return true;
          }),
        );
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    const pluginByName = new Map(plugins.map((each) => [each.name, each]));
    if (!open) return [];
    const go = (path: string) => {
      const currentUrl = `${location.pathname}${location.search}`;
      if (currentUrl !== path) navigate(path);
      else dispatchEvent(new PopStateEvent("popstate"));
    };
    const extraCommands = [...extraSources].flatMap((source) => source.current);
    const kindSubtitle = (project: Project): string | undefined => {
      const kind = projectKind(project);
      const base =
        kind === "plugin"
          ? t("projectType.plugin")
          : kind === "skill"
            ? t("projectType.skill")
            : project.name !== projectDisplayName(project)
              ? project.name
              : undefined;
      const status = alerts.waiting.has(project.root)
        ? t("projectCard.waiting")
        : alerts.unread.has(project.root)
          ? t("projectCard.unread")
          : alerts.working.has(project.root)
            ? t("projectCard.working")
            : undefined;
      return [base, status].filter(Boolean).join(" · ") || undefined;
    };

    return [
      ...extraCommands,
      ...PAGES.map(({ path, label, keywords, icon: Icon }) => ({
        id: `page-${path}`,
        group: t("commandMenu.goTo"),
        label: label(),
        keywords: `${path} ${keywords}`,
        icon: <Icon size={16} />,
        run: () => go(path),
        openInNewWindow: () => void openInNewWindow(path === "/" ? "/?home=1" : path, { forceNew: true }),
      })),
      ...sidebarPluginPages.map((page) => {
        const path = pluginPagePath(page);
        return {
          id: `plugin-sidebar-${page.plugin}-${page.id}`,
          group: t("commandMenu.goTo"),
          label: page.title,
          subtitle: page.plugin,
          keywords: `${page.plugin} ${page.id} ${t("commandMenu.keywords.plugin")}`,
          icon: <PluginPageIcon page={page} />,
          run: () => go(path),
          openInNewWindow: () => void openInNewWindow(path, { forceNew: true }),
        };
      }),
      {
        id: "new-project",
        group: t("commandMenu.goTo"),
        label: t("sidebar.newProject"),
        keywords: t("commandMenu.keywords.newProject"),
        icon: <CirclePlus size="md" />,
        shortcut: shortcut("n"),
        run: () => openNewGame(),
      },
      {
        id: "new-window",
        group: t("commandMenu.actions"),
        label: t("commandMenu.newWindow"),
        keywords: t("commandMenu.keywords.newWindow"),
        icon: <WindowFrame size={16} />,
        ...(inShell() ? { shortcut: shortcut("n", true) } : {}),
        run: () => void openInNewWindow("/?home=1", { forceNew: true }),
      },
      ...projects.map((project) => {
        const path = projectPath(project);
        return {
          id: `project-${project.root}`,
          group: t("commandMenu.projects"),
          label: projectDisplayName(project),
          subtitle: kindSubtitle(project),
          keywords: [project.name, project.pluginInfo?.name, project.skillInfo?.name, ...(project.skillInfo?.skills ?? [])].filter(Boolean).join(" "),
          icon: <ProjectCover project={project} className="sidebar-cover" iconSize={12} mark />,
          run: () => go(path),
          openInNewWindow: () => void openInNewWindow(path),
        };
      }),
      ...plugins.map((plugin) => ({
        id: `plugin-detail-${plugin.name}`,
        group: t("commandMenu.plugins"),
        label: pluginTitle(plugin),
        subtitle: plugin.description ? wordsIn(plugin.description) : plugin.name,
        keywords: [plugin.name, allWords(plugin.displayName), ...(plugin.categories ?? []), t("commandMenu.keywords.plugin")].filter(Boolean).join(" "),
        searchOnly: true,
        icon: plugin.icon ? <img src={plugin.icon} alt="" className="plugin-page-icon" /> : <Plug size={16} />,
        run: () => go(`/plugins/${encodeURIComponent(plugin.name)}`),
      })),
      ...skills.map((skill) => {
        const title = (skill.displayName && wordsIn(skill.displayName)) || skill.name;
        const params = new URLSearchParams({ name: skill.name });
        if (skill.scope) params.set("scope", skill.scope);
        if (skill.plugin) params.set("plugin", skill.plugin);
        if (skill.root) params.set("root", skill.root);
        return {
          id: `skill-detail-${skill.scope ?? ""}-${skill.plugin ?? ""}-${skill.root ?? ""}-${skill.name}`,
          group: t("commandMenu.skills"),
          label: title,
          subtitle: skill.plugin ? `${skill.name} · ${skill.plugin}` : title !== skill.name ? skill.name : skill.description,
          keywords: [skill.name, allWords(skill.displayName), skill.plugin, skill.description, t("commandMenu.keywords.skill")].filter(Boolean).join(" "),
          searchOnly: true,
          icon: (
            <SkillTile
              size="xs"
              slug={skill.name}
              name={title}
              cover={skillCoverUrl(skill, skill.root)}
              plugin={
                skill.scope === "plugin" && skill.plugin
                  ? (() => {
                      const owner = pluginByName.get(skill.plugin);
                      return { slug: skill.plugin, name: owner ? pluginTitle(owner) : skill.plugin, icon: owner?.icon };
                    })()
                  : undefined
              }
            />
          ),
          run: () => go(`/skills?${params.toString()}`),
        };
      }),
      ...SETTINGS_NAV.flatMap((group) => group.items).map(({ section, icon: Icon }) => ({
        id: `settings-${section}`,
        group: t("commandMenu.settings"),
        label: t(`settings.nav.${section}`),
        keywords: `${section} settings 设置`,
        icon: <Icon size={16} />,
        ...(section === "general" ? { shortcut: shortcut(",") } : {}),
        run: () => go(`/settings/${section}`),
      })),
      ...settingsPluginPages.map((page) => ({
        id: `plugin-settings-${page.plugin}-${page.id}`,
        group: t("commandMenu.settings"),
        label: page.title,
        subtitle: page.plugin,
        keywords: `${page.plugin} ${page.id} ${t("commandMenu.keywords.plugin")} settings 设置`,
        icon: <PluginPageIcon page={page} />,
        run: () => go(`/settings/${pluginSection(page)}`),
      })),
      {
        id: "toggle-appearance",
        group: t("commandMenu.actions"),
        label: t("commandMenu.toggleAppearance"),
        keywords: t("commandMenu.keywords.toggleAppearance"),
        icon: <Palette size="md" />,
        run: () => setAppearance(document.documentElement.dataset.appearance === "light" ? "dark" : "light"),
      },
    ];
  }, [open, projects, plugins, skills, sidebarPluginPages, settingsPluginPages, sourceTick, alerts]);

  return <CommandMenu open={open} onClose={() => setOpen(false)} commands={commands} recentIds={recentIds} onSelect={recordRecent} />;
}
