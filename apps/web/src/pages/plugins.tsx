// Plugins (/plugins, /plugins/<name>): OhMyGame's page (plugins.tsx, plugin-discover.tsx, plugin-store.tsx) over
// `omg plugin list --all`, `add`, `update`, `remove` and `config`. Discover lists every plugin that comes with OhMyGame in
// OhMyGame's groups, by the categories a manifest names (a plugin with keys and no category is an AI model); Installed
// lists what's installed beside the open one's page. Add takes a folder or a GitHub repository and shows what the
// plugin reaches and keeps before it installs, as `omg plugin add` does without --yes. Keys are typed here instead of
// in a shell, so they stay out of its history; on a paired phone the page only shows, since a key shouldn't cross the
// network. A plugin's tile shows its icon (`icon` in its manifest), or the name's first letter, as OhMyGame's does for
// a plugin without one. Mine, as OhMyGame's: the plugins this person makes (plugin projects, and plugins linked with
// `omg plugin dev`), and Create with AI, which makes a plugin project. Try it, as OhMyGame's examples: a plugin's `try`
// requests, one put in a new chat's box in a project the person picks.
import { type FormEvent, Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { keep, kept } from "../kept.ts";
import { ConfirmRequired } from "@omg/client";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine, isGameProject, isLocal, onNewEvents, pluginSecretTitle, pluginTitle, projectDisplayName, projectKind } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { within } from "../paths.ts";
import { Check, ChevronLeft, ChevronRight, CirclePlus, Code, FolderOpen, FolderPlus, Globe2, MoreHorizontal, Play, RefreshCw, Search, SlidersHorizontal, Sparkles, Spinner, Star, Terminal, Trash2, TriangleAlert, X } from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { PageFrame, PageHeader, ProjectCover, projectPath, refreshProjects, useProjects, useSidebarLayout } from "../shell.tsx";
import type { Project } from "../engine.ts";
import { startFromTemplate, startProject } from "./new-game.tsx";
import { PluginLogsDialog, PluginSkillDialog, PluginSourcesDialog, UninstallPluginDialog } from "./plugin-dialogs.tsx";
import { ProviderCard } from "./providers.tsx";
import { EditableRow, Group, Row } from "./settings-shared.tsx";
import { createPortal } from "react-dom";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SearchInput, SegmentedControl, Skeleton, Switch, Tabs, Tooltip, useConfirm, useModal } from "../ui/index.ts";

interface Entry {
  name: string;
  command: string[];
  summary: string;
  risk: string;
}

/** A page a plugin adds, and where it shows. */
interface PageFact {
  id: string;
  place: "sidebar" | "settings" | "project" | "home";
  title?: Words;
}

interface Installed {
  id?: string;
  name: string;
  displayName?: Words;
  /** Its icon, as a data: URL. */
  icon?: string;
  version: string;
  source: string;
  description?: Words;
  about?: Words;
  homepage?: string;
  categories?: string[];
  network?: string[];
  /** Programs on this computer it starts (Godot). */
  programs?: string[];
  pages?: PageFact[];
  skills?: string[];
  /** The person let it use their AI (`plugin_ai`). */
  ai?: true;
  /** Entry names; their commands come from the catalog. */
  entries: string[];
  templates?: { name: string; title: Words }[];
  keys: Record<string, boolean>;
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  /** Where each key is sent, and nowhere else. */
  keyHosts: Record<string, string[]>;
  uses?: Used[];
  problems: string[];
  /** A newer version that comes with this version of OhMyGame. */
  update?: string;
  /** Linked from a folder with `omg plugin dev`: this person is making it. */
  dev?: boolean;
  /** Turned off by the user (`omg plugin enable --no-enabled`): kept on disk with its keys and data, not loaded. */
  disabled?: boolean;
  /** Runtime error logs recorded since OhMyGame started. */
  errorCount?: number;
  /** Running engine-managed background processes (`host.process`). */
  runningProcesses?: number;
  /** Part of OhMyGame (an agent, a company's models): installed from the start, and nothing removes it. */
  builtIn?: true;
  /** What it makes for `omg gen`: a model service. */
  provides?: string[];
  /** The agents it adds to chats. */
  agents?: string[];
  try?: Words[];
}

/** Text, or language → text with "en" among them, as a manifest's `try`. */

/** What `omg plugin update` would change, from its preview. */
interface Update {
  name: string;
  from: string;
  to: string;
  secrets: string[];
  /** Keys it had, sent to more hosts: key → the new ones. */
  keyHosts: Record<string, string[]>;
  programs: string[];
  uses: string[];
}

/** An entry a plugin calls: its command, when this engine has it. */
export interface Used {
  name: string;
  command?: string;
  /** It has the person's agent answer or work: the plugin needs their yes once. */
  ai?: true;
}

/** What a plugin's AsksList shows for the entries it calls. */
export const usedCommands = (uses: Used[] | undefined) => (uses ?? []).map((each) => (each.command ? `omg ${each.command}` : each.name));
/** It calls an entry that has the person's agent answer or work. */
export const usesAi = (uses: Used[] | undefined) => (uses ?? []).some((each) => each.ai);

/** A plugin that comes with OhMyGame, or one in the plugin index, that isn't installed. */
interface Available {
  id?: string;
  name: string;
  /** What `plugin add` installs: the name for one that comes with OhMyGame, `<owner>/<name>` from the index. */
  source?: string;
  repository?: string;
  /** Whether it has code that runs on this computer; one that comes with OhMyGame is taken to. */
  code?: boolean;
  displayName?: Words;
  icon?: string;
  version: string;
  description: Words;
  about?: Words;
  homepage?: string;
  categories?: string[];
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  uses?: Used[];
  programs: { name: string; about: Words; found: boolean }[];
  templates?: { name: string; title: Words }[];
  pages?: PageFact[];
  skills?: string[];
  agents?: string[];
  try?: Words[];
  stars?: number;
}

/** A plugin in the plugin index, as `plugin market` lists it. */
interface Indexed {
  id: string;
  name: string;
  displayName?: Words;
  icon?: string;
  version: string;
  repository: string;
  description: Words;
  about?: Words;
  homepage?: string;
  categories?: string[];
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  uses: Used[];
  programs?: string[];
  pages?: PageFact[];
  templates?: { name: string; title: Words }[];
  skills?: string[];
  agents?: string[];
  try?: Words[];
  installed?: string;
  stars?: number;
}

/** An index plugin as Discover's dialog shows it: the programs it runs are named, not looked for. */
const fromIndex = (plugin: Indexed): Available => ({
  ...plugin,
  source: `market:${plugin.id}`,
  programs: (plugin.programs ?? []).map((name) => ({ name, about: "", found: true })),
});

interface Preview {
  name: string;
  displayName?: Words;
  version: string;
  description: Words;
  source: string;
  replaces?: string;
  programs?: string[];
  keyNotes: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  uses?: Used[];
  code: boolean;
  templates?: { name: string; title: Words }[];
}

/** One card on Discover: installed or not. */
type Listed = Facts & { name: string; title: string; icon?: string; description: string; installed?: Installed; available?: Available };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const titleOf = pluginTitle;
const needsKey = (plugin: Installed) => Object.values(plugin.keys).some((set) => !set);
/** Built-in, bundled, or official OhMyGame market plugins don't need red third-party code warnings. */
const isOfficial = (source: string | undefined, name: string, builtIn?: boolean) => Boolean(builtIn || !source || source === name || source.replace(/^market:/, "").startsWith("ohmygame/"));

function discoverStatus(plugin: Installed): { label: string; tone?: "accent" | "danger"; check?: boolean } {
  if (plugin.disabled) return { label: t("plugins.disabled") };
  if (plugin.problems.length) return { label: t("plugins.problem"), tone: "danger" };
  if (plugin.update) return { label: t("plugins.updateAvailable"), tone: "accent" };
  return { label: t("plugins.installedTab"), check: true };
}

/**
 * Discover's groups, as OhMyGame's (plugin-discover.tsx): what a plugin is (an engine, an agent, a model service, or a
 * tool), then inside a group what it is for. A model service is in Gateways when it is one and under each kind it
 * makes; a tool under each category it names. The sections are general on purpose, not today's plugins.
 */
const GROUPS = [
  { id: "engine", sections: [] },
  { id: "agents", sections: [] },
  { id: "models", sections: ["gateway", "image", "video", "audio", "3d"] },
  { id: "create", sections: ["art", "3d", "audio", "video", "design", "story", "templates"] },
  { id: "ship", sections: ["testing", "publishing", "online"] },
  { id: "connect", sections: ["workflow", "integration"] },
  { id: "more", sections: ["theme", "learning"] },
] as const satisfies readonly { id: string; sections: readonly string[] }[];
type Group = (typeof GROUPS)[number]["id"];
/** All, Featured, a group, or one of its sections (`<group>:<section>`). */
type Shelf = "all" | "featured" | Group | `${Group}:${string}`;

interface MarketMeta {
  featured: string[];
  saved?: boolean;
  error?: string;
  stars: Record<string, number>;
}

const EMPTY_MARKET: MarketMeta = { featured: [], stars: {} };

const KNOWN_PLUGIN_CATEGORIES = new Set(["engine", "gateway", "art", "3d", "audio", "video", "design", "story", "templates", "testing", "publishing", "online", "workflow", "integration", "agent", "theme", "learning"]);

export interface PluginSearchable {
  id?: string;
  name: string;
  title?: string;
  displayName?: Words;
  description?: Words;
  source?: string;
  repository?: string;
  categories?: string[];
}

/** Flattens a localized `Words` value across every locale so English queries still match on localized UIs. */
const everyWord = (value: Words | undefined) => (value === undefined ? "" : typeof value === "string" ? value : Object.values(value).join(" "));

/** Matches a plugin search query against id, name, title/description, repository/source, and categories. */
export function matchesPluginQuery(plugin: PluginSearchable, query: string): boolean {
  const words = query.trim().toLowerCase();
  if (!words) return true;
  const marketId = plugin.source?.startsWith("market:") ? plugin.source.slice("market:".length) : undefined;
  const githubSource = plugin.source && GITHUB_PLUGIN_SOURCE.test(plugin.source) ? plugin.source : undefined;
  const sourceOwner = marketId?.includes("/")
    ? marketId.split("/")[0]
    : githubSource
      ? githubSource.split("/")[0]
      : undefined;
  const repoOwner = plugin.repository?.includes("/") ? plugin.repository.split("/")[0] : undefined;
  const categoryTerms = (plugin.categories ?? []).flatMap((category) => (KNOWN_PLUGIN_CATEGORIES.has(category) ? [category, t(`plugins.categories.${category}`)] : [category]));
  const haystack = [
    plugin.id,
    marketId,
    githubSource,
    plugin.name,
    plugin.title,
    everyWord(plugin.displayName),
    everyWord(plugin.description),
    plugin.repository,
    repoOwner,
    sourceOwner,
    ...categoryTerms,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(words);
}

/** What places a plugin on Discover. */
interface Facts {
  categories?: string[];
  keys: number;
  provides?: string[];
  agents?: string[];
}

const KINDS = ["image", "video", "audio", "3d"];
const toolGroup = (categories: string[]) => GROUPS.find((group) => group.id !== "models" && (group.sections as readonly string[]).some((section) => categories.includes(section)))?.id;

/** A plugin's group: one that says it is an engine, one that adds agents, one that makes media, or a tool by its category. */
function groupOf(plugin: Facts): Group {
  const categories = plugin.categories ?? [];
  if (categories.includes("engine")) return "engine";
  if (plugin.agents?.length || categories.includes("agent")) return "agents";
  if (plugin.provides?.length || categories.includes("gateway")) return "models";
  // One in the index says neither what it makes nor what it is for, only that it takes a key: a model service.
  if (plugin.keys && !toolGroup(categories)) return "models";
  return toolGroup(categories) ?? "more";
}

/** The sections of its group a plugin is in; a model service in the index makes the kinds its categories name. */
function sectionsOf(plugin: Facts, group: Group): string[] {
  const categories = plugin.categories ?? [];
  if (group !== "models") return (GROUPS.find((each) => each.id === group)!.sections as readonly string[]).filter((section) => categories.includes(section));
  const kinds = plugin.provides?.length ? plugin.provides : categories.map((category) => (category === "art" ? "image" : category)).filter((kind) => KINDS.includes(kind));
  return [...(categories.includes("gateway") ? ["gateway"] : []), ...KINDS.filter((kind) => kinds.includes(kind))];
}

const groupLabel = (group: Group) => t(`plugins.groups.${group}`);
const sectionLabel = (group: Group, section: string) => (group === "models" && section !== "gateway" ? t(`settings.providerKinds.${section}`) : t(`plugins.categories.${section}`));

/** Discover's All shows this many of a group, and the group the rest. */
const SHELF = 6;


type Tab = "discover" | "installed" | "mine";
type Viewing = { kind: "available"; plugin: Available } | { kind: "installed"; name: string };

const tabFromQuery = (): Tab | undefined => {
  const value = new URLSearchParams(location.search).get("tab");
  return value === "discover" || value === "installed" || value === "mine" ? value : undefined;
};

function updatePermissionLines(changes: Update): string[] {
  return [
    ...(changes.secrets.length ? [t("plugins.updateKeys", { keys: changes.secrets.join(", ") })] : []),
    ...Object.entries(changes.keyHosts).map(([key, hosts]) => t("plugins.updateKeyHosts", { key, hosts: hosts.join(", ") })),
    ...(changes.programs.length ? [t("plugins.updateRuns", { programs: changes.programs.join(", ") })] : []),
    ...(changes.uses.length ? [t("plugins.updateUses", { entries: changes.uses.join(", ") })] : []),
  ];
}

const GITHUB_PLUGIN_SOURCE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:@.+)?$/;
const isCustomPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  !plugin.builtIn && !plugin.dev && plugin.source !== plugin.name && !plugin.source.startsWith("market:");
const isGitHubPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  isCustomPluginSource(plugin) && GITHUB_PLUGIN_SOURCE.test(plugin.source);
const isLocalFolderPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  isCustomPluginSource(plugin) && !GITHUB_PLUGIN_SOURCE.test(plugin.source);

type UpdateOutcome = "updated" | "up-to-date" | "cancelled";

/** Runs `plugin_update` for one plugin or all updatable plugins, previewing version and permission diffs before confirming. */
async function runPluginUpdate(target: Installed | Installed[], confirm: ReturnType<typeof useConfirm>[0]): Promise<UpdateOutcome> {
  const all = Array.isArray(target);
  const input = all ? {} : { name: target.name };
  let pending: Update[] | undefined;
  try {
    await engine.run("plugin_update", input);
  } catch (cause) {
    if (!(cause instanceof ConfirmRequired)) throw cause;
    pending = (cause.confirm.data as { updates?: Update[] }).updates;
  }
  if (!pending?.length) return "up-to-date";
  const labelOf = (name: string) => {
    const found = all ? target.find((each) => each.name === name) : target;
    return found ? titleOf(found) : name;
  };
  const single = pending.length === 1 ? pending[0]! : undefined;
  const lines = single
    ? [...updatePermissionLines(single), t("plugins.updateKeeps")]
    : [
        ...pending.flatMap((changes) => [
          `${labelOf(changes.name)} ${changes.from} → ${changes.to}`,
          ...updatePermissionLines(changes),
        ]),
        t("plugins.updateAllKeeps"),
      ];
  const title = single
    ? t("plugins.updateTitle", { name: labelOf(single.name), from: single.from, to: single.to })
    : t("plugins.updateAllTitle", { count: pending.length });
  const description = lines.map((line, index) => (
    <span key={`${index}:${line}`} className="plugin-update-line">
      {line}
    </span>
  ));
  if (!(await confirm({ title, description, confirmLabel: single ? t("plugins.update") : t("plugins.updateAll") }))) return "cancelled";
  await engine.run("plugin_update", input, { yes: true });
  return "updated";
}

function PluginCardSkeleton({ meta = false }: { meta?: boolean }) {
  return (
    <div className="plugin-card plugin-card-skeleton">
      <Skeleton width={44} height={44} radius={12} />
      <span className="plugin-card-text">
        <Skeleton width="45%" height={16} />
        <Skeleton width={meta ? "90%" : "85%"} height={14} />
        <Skeleton width={meta ? "68%" : "60%"} height={14} />
        {meta ? <Skeleton width="36%" height={12} /> : null}
      </span>
    </div>
  );
}

export function Plugins({ selected }: { selected?: string }) {
  // What was read last shows at once (kept.ts) while it is read again.
  const [plugins, setPlugins] = useState(() => kept<Installed[]>("plugins"));
  const [available, setAvailable] = useState(() => kept<Available[]>("plugins:available") ?? []);
  const [entries, setEntries] = useState(() => kept<Map<string, Entry>>("plugins:entries") ?? new Map<string, Entry>());
  const [market, setMarket] = useState(() => kept<MarketMeta>("plugins:market") ?? EMPTY_MARKET);
  const [failed, setFailed] = useState<string>();
  const [adding, setAdding] = useState<"github" | "folder">();
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<Tab>(() => (selected ? "installed" : (tabFromQuery() ?? "discover")));
  const projects = useProjects();
  const [shelf, setShelf] = useState<Shelf>("all");
  const [query, setQuery] = useState("");
  const [viewing, setViewing] = useState<Viewing>();
  const [togglingPlugin, setTogglingPlugin] = useState<string>();
  const [updatingPlugin, setUpdatingPlugin] = useState<string>();
  const [updatingAll, setUpdatingAll] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const { narrow } = useSidebarLayout();
  const local = isLocal();

  const load = useCallback(async (refreshMarket = false) => {
    try {
      // The plugin index can be off or out of reach: Discover still lists what comes with OhMyGame,
      // while surfacing any index error or offline cached copy. When forcing a refresh, read the market first
      // so `plugin_list` sees newly available updates from the refreshed index.
      const fetchMarket = () =>
        engine
          .run("plugin_market", refreshMarket ? { refresh: true } : {})
          .then((result) => ({ ok: true as const, data: result.data as { plugins?: Indexed[]; featured?: string[]; saved?: boolean } }))
          .catch((cause: unknown) => ({ ok: false as const, error: failure(cause) }));
      const [listed, catalog, marketResult] = refreshMarket
        ? await (async () => {
            const fresh = await fetchMarket();
            const [list, cat] = await Promise.all([engine.run("plugin_list", { all: true }), engine.catalog()]);
            return [list, cat, fresh] as const;
          })()
        : await Promise.all([engine.run("plugin_list", { all: true }), engine.catalog(), fetchMarket()]);
      setEntries(keep("plugins:entries", new Map((catalog.entries as Entry[]).map((entry) => [entry.name, entry]))));
      const data = listed.data as { plugins: Installed[]; available?: Available[] };
      const names = new Set(data.plugins.map((plugin) => plugin.name));
      const marketPlugins = marketResult.ok ? (marketResult.data.plugins ?? []) : [];
      const indexed = marketPlugins.filter((plugin) => !names.has(plugin.name)).map(fromIndex);
      const stars: Record<string, number> = {};
      for (const item of marketPlugins) {
        if (typeof item.stars === "number") {
          stars[item.id] = item.stars;
          stars[item.name] = item.stars;
        }
      }
      setMarket(
        keep("plugins:market", {
          featured: marketResult.ok ? (marketResult.data.featured ?? []) : [],
          saved: marketResult.ok ? marketResult.data.saved : undefined,
          error: marketResult.ok ? undefined : marketResult.error,
          stars,
        }),
      );
      setPlugins(keep("plugins", data.plugins));
      setAvailable(keep("plugins:available", [...(data.available ?? []), ...indexed]));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      setRefreshing(false);
    }
  }, [load]);
  useEffect(() => void load(), [load]);
  // A plugin linked with `omg plugin dev` loaded again, or one of its background processes started/exited.
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type === "plugin.changed") void load();
        else if (event.type === "plugin.event" && (event.data as { event?: string })?.event === "process.changed") void load();
      }),
    [load],
  );
  useEffect(() => {
    if (selected) {
      setTab("installed");
      return;
    }
    const requested = tabFromQuery();
    if (requested) {
      setTab(requested);
      history.replaceState(null, "", location.pathname);
    }
  }, [selected]);

  const words = query.trim().toLowerCase();
  const matches = (plugin: PluginSearchable) => matchesPluginQuery(plugin, query);
  const updates = (plugins ?? []).filter((plugin) => plugin.update);
  const listed: Listed[] = [
    ...(plugins ?? []).map((plugin) => ({ name: plugin.name, title: titleOf(plugin), icon: plugin.icon, description: plugin.description ? wordsIn(plugin.description) : "", categories: plugin.categories, keys: Object.keys(plugin.keys).length, provides: plugin.provides, agents: plugin.agents, installed: plugin })),
    ...available.map((plugin) => ({ name: plugin.name, title: titleOf(plugin), icon: plugin.icon, description: wordsIn(plugin.description), categories: plugin.categories, keys: Object.keys(plugin.keyNotes).length, available: plugin })),
  ].sort((left, right) => left.title.localeCompare(right.title));

  const updateAll = async () => {
    setUpdatingAll(true);
    setFailed(undefined);
    try {
      if ((await runPluginUpdate(plugins ?? [], confirm)) === "updated") await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdatingAll(false);
    }
  };
  const updatePlugin = async (plugin: Installed) => {
    setUpdatingPlugin(plugin.name);
    setFailed(undefined);
    try {
      if ((await runPluginUpdate(plugin, confirm)) === "updated") await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdatingPlugin(undefined);
    }
  };
  const togglePlugin = async (name: string, enabled: boolean) => {
    setTogglingPlugin(name);
    setFailed(undefined);
    try {
      await engine.run("plugin_enable", { name, enabled }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setTogglingPlugin(undefined);
  };
  const openDiscoverPlugin = (plugin: Listed) => setViewing(plugin.installed ? { kind: "installed", name: plugin.name } : { kind: "available", plugin: plugin.available! });

  // Discover state & visible card order (shared by the grid and the modal's prev/next buttons).
  const discoverView = (() => {
    const shown = listed.filter((row) => matches(row.installed ?? row.available ?? row));
    const featuredIds = new Set(market.featured.map((id) => id.toLowerCase()));
    const isFeatured = (plugin: Listed) => {
      if (!featuredIds.size) return false;
      const source = (plugin.available?.source ?? plugin.installed?.source ?? "").replace(/^market:/, "").toLowerCase();
      return featuredIds.has(source) || featuredIds.has(plugin.name.toLowerCase());
    };
    const featuredRows = (rows = shown) => rows.filter(isFeatured);
    const hasFeatured = featuredRows(listed).length > 0;
    const inGroup = (group: Group, rows = shown) => rows.filter((plugin) => groupOf(plugin) === group);
    // In a kind's section, the gateways come after the companies' own (as OhMyGame's).
    const gateway = (plugin: Listed) => (plugin.categories?.includes("gateway") ? 1 : 0);
    const inSection = (group: Group, section: string, rows = shown) =>
      inGroup(group, rows)
        .filter((plugin) => sectionsOf(plugin, group).includes(section))
        .sort((left, right) => (section === "gateway" ? 0 : gateway(left) - gateway(right)));
    // The side list leaves out what nothing is in; a search greys what it left empty.
    const present = GROUPS.filter((group) => inGroup(group.id, listed).length);
    const sectionsHere = (group: Group) => (GROUPS.find((each) => each.id === group)!.sections as readonly string[]).filter((section) => inSection(group, section, listed).length);
    const count = (id: Shelf) => {
      if (id === "all") return shown.length;
      if (id === "featured") return featuredRows().length;
      const [group, section] = id.split(":") as [Group, string | undefined];
      return (section ? inSection(group, section) : inGroup(group)).length;
    };
    const resolvedShelf: Shelf = shelf === "featured" && !hasFeatured ? "all" : shelf;
    // Searching inside a narrow category falls back to All when that category has no matches but others do.
    const activeShelf: Shelf = words && count(resolvedShelf) === 0 && shown.length > 0 ? "all" : resolvedShelf;
    const [picked, pickedSection] = activeShelf.split(":") as [Shelf, string | undefined];
    // What the main column shows: Featured + a few of each group for All, Featured alone, a group's sections, or one section.
    const blocks: { id: string; title: string; plugins: Listed[]; more?: Shelf }[] =
      picked === "all"
        ? [
            ...(hasFeatured && !words ? [{ id: "featured", title: t("plugins.groups.featured"), plugins: featuredRows(), more: "featured" as Shelf }] : []),
            ...present.map((group) => ({ id: group.id, title: groupLabel(group.id), plugins: inGroup(group.id), more: group.id })),
          ]
        : picked === "featured"
          ? [{ id: "featured", title: t("plugins.groups.featured"), plugins: featuredRows() }]
          : pickedSection
            ? [{ id: activeShelf, title: sectionLabel(picked as Group, pickedSection), plugins: inSection(picked as Group, pickedSection) }]
            : sectionsHere(picked as Group).length > 1
              ? [
                  // A group lists each plugin once, in the first of its sections it is in: a gateway under Gateways only.
                  ...((seen) =>
                    sectionsHere(picked as Group).map((section) => ({
                      id: `${picked}:${section}`,
                      title: sectionLabel(picked as Group, section),
                      plugins: inSection(picked as Group, section).filter((plugin) => !seen.has(plugin.name) && seen.add(plugin.name)),
                    })))(new Set<string>()),
                  // What names none of the group's sections.
                  { id: `${picked}:`, title: t("plugins.groups.more"), plugins: inGroup(picked as Group).filter((plugin) => !sectionsOf(plugin, picked as Group).length) },
                ]
              : [{ id: picked, title: groupLabel(picked as Group), plugins: inGroup(picked as Group) }];
    const sections = blocks.filter((block) => block.plugins.length);
    const seenOrder = new Set<string>();
    const order: Listed[] = [];
    for (const block of sections) {
      const cards = picked === "all" && !words ? block.plugins.slice(0, SHELF) : block.plugins;
      for (const plugin of cards) {
        if (!seenOrder.has(plugin.name)) {
          seenOrder.add(plugin.name);
          order.push(plugin);
        }
      }
    }
    return { hasFeatured, present, sectionsHere, count, activeShelf, picked, sections, order };
  })();

  // Discover, as OhMyGame's: All has Featured (when the index names any) and a few of each group with the way into
  // the rest; a group lists its sections, and the side list opens the picked group to them.
  const discover = () => {
    const { hasFeatured, present, sectionsHere, count, activeShelf, picked, sections } = discoverView;
    const item = (id: Shelf, label: string, nested = false, within = false) => (
      <button key={id} type="button" className="plugins-rail-item" data-nested={nested || undefined} data-within={within || undefined} disabled={!count(id)} aria-current={id === activeShelf ? "true" : undefined} onClick={() => setShelf(id)}>
        <span className="plugins-rail-label">{label}</span>
        <span className="plugins-rail-count">{count(id)}</span>
      </button>
    );
    const marketNotice = market.error || market.saved ? (
      <Alert
        tone={market.error ? "danger" : "info"}
        title={market.error ? t("plugins.marketFailed") : t("plugins.marketSaved")}
        action={
          <>
            <Button size="sm" variant="secondary" disabled={refreshing} onClick={() => void refresh()}>
              {t("common.retry")}
            </Button>
            {local ? (
              <Button size="sm" variant="ghost" onClick={() => navigate("/settings/network")}>
                {t("plugins.networkSettings")}
              </Button>
            ) : null}
          </>
        }
      >
        {market.error ?? t("plugins.marketSavedHint")}
      </Alert>
    ) : null;
    return (
      <div className="plugins-browse">
        <nav className="plugins-rail" aria-label={t("plugins.categoriesLabel")}>
          {item("all", t("plugins.groups.all"))}
          {hasFeatured ? item("featured", t("plugins.groups.featured")) : null}
          {present.map((group) => {
            const own = sectionsHere(group.id);
            const opened = own.length > 1 && picked === group.id;
            return (
              <Fragment key={group.id}>
                {item(group.id, groupLabel(group.id), false, opened && activeShelf !== group.id)}
                {opened ? (
                  <div className="plugins-rail-sections" role="group" aria-label={groupLabel(group.id)}>
                    {own.map((section) => item(`${group.id}:${section}`, sectionLabel(group.id, section), true))}
                  </div>
                ) : null}
              </Fragment>
            );
          })}
        </nav>
        <div className="plugins-browse-main">
          {marketNotice}
          {sections.length ? (
            sections.map((block) => {
              const cards = picked === "all" && !words ? block.plugins.slice(0, SHELF) : block.plugins;
              return (
                <section key={block.id} className="plugins-section" aria-label={block.title}>
                  <div className="plugins-section-head">
                    <h2>{block.title}</h2>
                    {block.more && cards.length < block.plugins.length ? (
                      <Button variant="ghost" size="sm" onClick={() => setShelf(block.more!)}>
                        {t("plugins.showAll", { count: block.plugins.length })}
                      </Button>
                    ) : null}
                  </div>
                  <div className="plugins-grid">
                    {cards.map((plugin) => {
                      const status = plugin.installed ? discoverStatus(plugin.installed) : undefined;
                      const source = plugin.available?.source ?? plugin.installed?.source ?? plugin.name;
                      const external = !isOfficial(source, plugin.name, plugin.installed?.builtIn);
                      const owner = external
                        ? (plugin.available?.repository?.split("/")[0] ?? (source.replace(/^market:/, "").includes("/") ? source.replace(/^market:/, "").split("/")[0] : undefined))
                        : undefined;
                      const stars = external
                        ? (plugin.available?.stars ?? market.stars[source.replace(/^market:/, "")] ?? market.stars[plugin.name])
                        : undefined;
                      return (
                        <article key={plugin.available?.source ?? plugin.name} className="plugin-card">
                          <button className="plugin-card-link" type="button" onClick={() => openDiscoverPlugin(plugin)}>
                            <PluginTile slug={plugin.name} name={plugin.title} icon={plugin.icon} />
                            <span className="plugin-card-text">
                              <strong>
                                <span className="plugin-card-name">{plugin.title}</span>
                                {status ? (
                                  <span className={`plugin-card-status${status.tone ? ` is-${status.tone}` : ""}`}>
                                    {status.check ? <Check size="xs" aria-hidden="true" /> : null}
                                    {status.label}
                                  </span>
                                ) : null}
                              </strong>
                              <small>{plugin.description}</small>
                              {owner || typeof stars === "number" ? (
                                <span className="plugin-card-meta">
                                  {owner ? <span className="plugin-card-author">{owner}</span> : null}
                                  {typeof stars === "number" ? (
                                    <span className="plugin-card-stars">
                                      <Star size="xs" aria-hidden="true" />
                                      {stars.toLocaleString()}
                                    </span>
                                  ) : null}
                                </span>
                              ) : null}
                            </span>
                          </button>
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })
          ) : (
            <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} />
          )}
        </div>
      </div>
    );
  };

  // Installed: Updates first, then each group, beside the open plugin's page.
  const installed = () => {
    const shown = (plugins ?? []).filter(matches).sort((left, right) => titleOf(left).localeCompare(titleOf(right)));
    const open = plugins?.find((plugin) => plugin.name === selected) ?? (narrow ? undefined : shown[0]);
    if (!plugins?.length) return <Empty fill art={<GameIcon name="puzzle-01" tone="neutral" size={40} />} title={t("plugins.noneInstalled")} action={<Button onClick={() => setTab("discover")}>{t("plugins.discoverTab")}</Button>} />;
    if (!shown.length) return <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} />;
    const groups = [
      { id: "updates", title: t("plugins.groupUpdates"), plugins: shown.filter((plugin) => plugin.update) },
      ...GROUPS.map((group) => ({
        id: group.id,
        title: t(`plugins.groups.${group.id}`),
        plugins: shown.filter((plugin) => !plugin.update && groupOf({ ...plugin, keys: Object.keys(plugin.keys).length }) === group.id),
      })),
    ].filter((group) => group.plugins.length);
    return (
      <div className="installed-plugins" data-compact={narrow || undefined}>
        <aside className="installed-plugin-inventory scroll-on-hover" aria-label={t("plugins.installedTab")} hidden={narrow && !!open}>
          {groups.map((group) => (
            <section key={group.id} className="installed-plugin-group" aria-label={group.title}>
              <div className="installed-plugin-group-head">
                <h2>{group.title}</h2>
                {group.id === "updates" && group.plugins.length > 1 && !words && local ? (
                  <Button size="sm" variant="ghost" disabled={updatingAll} icon={updatingAll ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void updateAll()}>
                    {t("plugins.updateAll")}
                  </Button>
                ) : null}
              </div>
              <ul className="installed-plugin-list">
                {group.plugins.map((plugin) => (
                  <li key={plugin.name} className={`installed-plugin-row${plugin.disabled ? " is-disabled" : ""}`}>
                    <button type="button" className="installed-plugin-open" aria-current={plugin === open ? "true" : undefined} onClick={() => navigate(`/plugins/${encodeURIComponent(plugin.name)}`)}>
                      <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} />
                      <span className="installed-plugin-label">
                        <span className="installed-plugin-title">
                          <span className="installed-plugin-identity">
                            <span className="installed-plugin-name">{titleOf(plugin)}</span>
                          </span>
                          {plugin.problems.length ? (
                            <span className="plugin-mark-quiet is-danger">{t("plugins.problem")}</span>
                          ) : plugin.update ? (
                            <span className="plugin-mark-quiet is-accent">v{plugin.update}</span>
                          ) : plugin.runningProcesses ? (
                            <span className="plugin-mark-quiet is-success">{t("plugins.processRunningCount", { count: plugin.runningProcesses })}</span>
                          ) : plugin.disabled && !local ? (
                            <span className="plugin-mark-quiet">{t("plugins.disabled")}</span>
                          ) : null}
                        </span>
                        {plugin.description ? (
                          <span className="installed-plugin-meta">
                            <span className="discover-row-text">{wordsIn(plugin.description)}</span>
                          </span>
                        ) : null}
                      </span>
                    </button>
                    {local && plugin.update ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(updatingPlugin) || updatingAll}
                        icon={updatingPlugin === plugin.name ? <Spinner size="sm" /> : undefined}
                        onClick={() => void updatePlugin(plugin)}
                      >
                        {t("plugins.update")}
                      </Button>
                    ) : local && !plugin.builtIn ? (
                      <Switch
                        size="sm"
                        checked={!plugin.disabled}
                        disabled={togglingPlugin === plugin.name}
                        label={t("plugins.enableLabel", { name: titleOf(plugin) })}
                        onChange={(on) => void togglePlugin(plugin.name, on)}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </aside>
        <section className="installed-plugin-editor" aria-label={t("plugins.detail")} hidden={!open}>
          {narrow && open ? (
            <IconButton size="sm" label={t("plugins.installedTab")} onClick={() => navigate("/plugins")}>
              <ChevronLeft size="md" />
            </IconButton>
          ) : null}
          {open ? (
            <div className="installed-plugin-document scroll-on-hover">
              <PluginPage
                key={open.name}
                plugin={open}
                entries={open.entries.flatMap((name) => entries.get(name) ?? [])}
                projects={projects ?? []}
                stars={market.stars[open.source.replace(/^market:/, "")] ?? market.stars[open.name]}
                local={local}
                onChanged={() => load()}
              />
            </div>
          ) : null}
        </section>
      </div>
    );
  };

  // Mine: plugin projects, each as the plugin it makes once linked, then plugins linked from elsewhere.
  const [creating, setCreating] = useState(false);
  const [adopting, setAdopting] = useState<string>();
  const create = async () => {
    setCreating(true);
    try {
      await startProject("plugin", projects ?? []);
    } catch (cause) {
      setFailed(failure(cause));
      setCreating(false);
    }
  };
  const openInStudio = async (name: string, action: "fork" | "adopt") => {
    setAdopting(name);
    setFailed(undefined);
    try {
      const result = await engine.run("plugin_studio", { source: name, action });
      const data = result.data as { projectName: string };
      await refreshProjects();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setFailed(failure(cause));
      setAdopting(undefined);
    }
  };
  const mine = () => {
    const made = (projects ?? []).filter((project) => projectKind(project) === "plugin" && !project.missing);
    const linkedTo = (project: Project) => plugins?.find((plugin) => plugin.dev && within(project.root, plugin.source) !== undefined);
    const rows = [
      ...made.map((project) => {
        const plugin = linkedTo(project);
        const info = project.pluginInfo;
        const title = plugin ? pluginTitle(plugin) : projectDisplayName(project);
        const slug = plugin?.name ?? info?.name ?? project.name;
        const icon = plugin?.icon ?? info?.icon;
        const about = plugin?.description ? wordsIn(plugin.description) : info?.description ? wordsIn(info.description) : t("plugins.pluginProject");
        const status = plugin ? t("pluginBuilder.scopeGlobal") : t("pluginBuilder.scopeStudio");
        return { key: project.root, slug, title, icon, about, status, externalDev: false, open: () => navigate(projectPath(project)) };
      }),
      ...(plugins ?? [])
        .filter((plugin) => plugin.dev && !made.some((project) => linkedTo(project) === plugin))
        .map((plugin) => ({
          key: plugin.name,
          slug: plugin.name,
          title: titleOf(plugin),
          icon: plugin.icon,
          about: plugin.description ? wordsIn(plugin.description) : t("plugins.inDevelopment"),
          status: undefined as string | undefined,
          externalDev: true,
          open: () => (local ? void openInStudio(plugin.name, "adopt") : navigate(`/plugins/${encodeURIComponent(plugin.name)}`)),
        })),
    ].filter((row) => matches({ name: `${row.slug} ${row.title}`, description: row.about }));
    const createButton = (
      <Button icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating || !local} onClick={() => void create()}>
        {t("plugins.createWithAi")}
      </Button>
    );
    if (!rows.length) return words ? <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} /> : <Empty fill art={<GameIcon name="puzzle-01" tone="neutral" size={40} />} title={t("plugins.noneMine")} action={local ? createButton : undefined} />;
    return (
      <div className="plugins-browse-main plugins-mine">
        <section className="plugins-section" aria-label={t("plugins.mineTab")}>
          <div className="plugins-section-head">
            <h2>{t("plugins.mineTab")}</h2>
            {local ? createButton : null}
          </div>
          <div className="plugins-grid">
            {rows.map((row) => (
              <article key={row.key} className="plugin-card">
                <button className="plugin-card-link" type="button" onClick={row.open}>
                  <PluginTile slug={row.slug} name={row.title} icon={row.icon} />
                  <span className="plugin-card-text">
                    <strong>
                      <span className="plugin-card-name">{row.title}</span>
                      {row.externalDev ? (
                        <span className="plugin-card-status">{adopting === row.slug ? t("plugins.openingStudio") : t("plugins.openInStudio")}</span>
                      ) : row.status ? (
                        <span className="plugin-card-status">{row.status}</span>
                      ) : null}
                    </strong>
                    <small>{row.about}</small>
                  </span>
                </button>
              </article>
            ))}
          </div>
        </section>
      </div>
    );
  };

  return (
    <PageFrame active="plugins">
      <section className={`plugins-page page-wide${tab === "installed" && plugins?.length ? " is-split" : ""}`}>
        <PageHeader
          title={t("plugins.title")}
          lead={
            <Tabs<Tab>
              variant="pills"
              label={t("plugins.title")}
              value={tab}
              onChange={(next) => {
                setTab(next);
                setQuery("");
                if (next === "discover" && selected) navigate("/plugins");
              }}
              tabs={[
                { value: "discover", label: t("plugins.discoverTab") },
                { value: "installed", label: t("plugins.installedTab"), attention: updates.length ? t("plugins.updatesAvailable") : undefined },
                { value: "mine", label: t("plugins.mineTab") },
              ]}
            />
          }
          actions={
            <div className="plugins-toolbar">
              <SearchInput value={query} onChange={setQuery} placeholder={t(tab === "installed" ? "plugins.searchInstalled" : tab === "mine" ? "plugins.searchMine" : "plugins.search")} label={t("plugins.searchLabel")} />
              <IconButton label={t("plugins.refresh")} disabled={refreshing} onClick={() => void refresh()}>
                {refreshing ? <Spinner size="sm" /> : <RefreshCw size="sm" />}
              </IconButton>
              {local ? (
                <IconButton label={t("plugins.sourcesTitle")} onClick={() => setSourcesOpen(true)}>
                  <SlidersHorizontal size="sm" />
                </IconButton>
              ) : null}
              {local ? (
                <DropdownMenu
                  placement="bottom-end"
                  items={[
                    { label: t("plugins.createWithAi"), icon: <Sparkles size="sm" />, disabled: creating, onSelect: () => void create() },
                    "separator",
                    { label: t("plugins.addFromGitHub"), icon: <Globe2 size="sm" />, onSelect: () => setAdding("github") },
                    { label: t("plugins.addFromFolder"), icon: <FolderOpen size="sm" />, onSelect: () => setAdding("folder") },
                  ]}
                  trigger={(props) => (
                    <Button {...props} variant="primary" icon={<CirclePlus size="sm" />}>
                      {t("plugins.add")}
                    </Button>
                  )}
                />
              ) : null}
            </div>
          }
        />
        {failed && plugins ? <Alert tone="danger" title={failed} /> : null}
        {!local ? <p className="plugins-note">{t("plugins.onComputer")}</p> : null}
        <div className="plugins-panel" role="tabpanel" aria-label={t(`plugins.${tab}Tab`)}>
          {!plugins ? (
            failed ? (
              <Empty fill tone="error" title={t("plugins.loadFailed")} description={failed} action={<Button onClick={() => void load()}>{t("common.retry")}</Button>} />
            ) : tab === "discover" ? (
              // Match Discover's rail + section heading + grid layout on first load so content doesn't jump.
              <div className="plugins-browse" aria-busy="true" aria-label={t("common.loading")}>
                <div className="plugins-rail plugins-rail-skeleton" aria-hidden="true">
                  {Array.from({ length: 6 }, (_, index) => (
                    <span key={index} className="ui-skeleton plugins-rail-skeleton-item" />
                  ))}
                </div>
                <div className="plugins-browse-main">
                  <div className="plugins-section-head" aria-hidden="true">
                    <Skeleton width={120} height={18} />
                  </div>
                  <div className="plugins-grid">
                    {Array.from({ length: 6 }, (_, index) => (
                      <PluginCardSkeleton key={index} meta />
                    ))}
                  </div>
                </div>
              </div>
            ) : tab === "installed" ? (
              // Match Installed's split master-detail workspace on first load.
              <div className="installed-plugin-workspace" aria-busy="true" aria-label={t("common.loading")}>
                <div className="installed-plugins">
                  <div className="installed-plugin-inventory" aria-hidden="true">
                    {Array.from({ length: 5 }, (_, index) => (
                      <div key={index} className="plugins-installed-skeleton-row">
                        <Skeleton width={32} height={32} radius={8} />
                        <span className="plugins-installed-skeleton-copy">
                          <Skeleton width="55%" height={14} />
                          <Skeleton width="35%" height={11} />
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="installed-plugin-editor">
                    <div className="installed-plugin-document plugins-installed-skeleton-detail" aria-hidden="true">
                      <div className="plugins-installed-skeleton-head">
                        <Skeleton width={48} height={48} radius={12} />
                        <span className="plugins-installed-skeleton-copy">
                          <Skeleton width={180} height={20} />
                          <Skeleton width={280} height={14} />
                        </span>
                      </div>
                      <Skeleton width="100%" height={120} radius={12} />
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              // The cards' shapes, the first time (Mine tab).
              <div className="plugins-grid" aria-busy="true" aria-label={t("common.loading")}>
                {Array.from({ length: 6 }, (_, index) => (
                  <PluginCardSkeleton key={index} />
                ))}
              </div>
            )
          ) : tab === "discover" ? (
            discover()
          ) : tab === "mine" ? (
            mine()
          ) : (
            <div className="installed-plugin-workspace">{installed()}</div>
          )}
        </div>
      </section>
      {viewing ? (() => {
        const currentName = viewing.kind === "installed" ? viewing.name : viewing.plugin.name;
        const idx = discoverView.order.findIndex((each) => each.name === currentName);
        const hasNav = discoverView.order.length > 1 && idx >= 0;
        const onPrev = idx > 0 ? () => openDiscoverPlugin(discoverView.order[idx - 1]!) : undefined;
        const onNext = idx >= 0 && idx < discoverView.order.length - 1 ? () => openDiscoverPlugin(discoverView.order[idx + 1]!) : undefined;
        if (viewing.kind === "available") {
          return (
            <AvailableDialog
              plugin={viewing.plugin}
              local={local}
              hasNav={hasNav}
              onPrev={onPrev}
              onNext={onNext}
              onClose={() => setViewing(undefined)}
              onAdded={async (name) => {
                await load();
                setViewing({ kind: "installed", name });
              }}
            />
          );
        }
        const opened = plugins?.find((plugin) => plugin.name === viewing.name);
        if (!opened) return null;
        return (
          <ModalPanel label={titleOf(opened)} hasNav={hasNav} onPrev={onPrev} onNext={onNext} onClose={() => setViewing(undefined)}>
            <PluginPage
              key={opened.name}
              plugin={opened}
              entries={opened.entries.flatMap((name) => entries.get(name) ?? [])}
              projects={projects ?? []}
              stars={market.stars[opened.source.replace(/^market:/, "")] ?? market.stars[opened.name]}
              local={local}
              inDiscover
              onChanged={() => load()}
              onRemoved={() => setViewing(undefined)}
            />
          </ModalPanel>
        );
      })() : null}
      {adding ? (
        <AddPlugin
          from={adding}
          onClose={() => setAdding(undefined)}
          onAdded={async (name) => {
            setAdding(undefined);
            await load();
            navigate(`/plugins/${encodeURIComponent(name)}`);
          }}
        />
      ) : null}
      {sourcesOpen ? <PluginSourcesDialog onClose={() => setSourcesOpen(false)} onSaved={refresh} /> : null}
      {confirmDialog}
    </PageFrame>
  );
}

/** What a plugin adds, as OhMyGame's PluginAddsList: its commands, templates and panel. */
function AddsList({
  entries,
  templates,
  pages,
  skills,
  agents,
  name,
  onTemplate,
  templateBusy,
  onSkill,
  openAgent = false,
}: {
  entries: Entry[];
  templates?: { name: string; title: Words }[];
  pages?: PageFact[];
  skills?: string[];
  agents?: string[];
  name: string;
  onTemplate?: (name: string) => void;
  templateBusy?: string;
  onSkill?: (skill: string) => void;
  openAgent?: boolean;
}) {
  const allPaid = entries.length > 1 && entries.every((entry) => entry.risk === "paid");
  const rows: [string, ReactNode][] = [
    ...(entries.length
      ? [
          [
            t("plugins.addsCommand"),
            // Each a chip with its own name; the whole command and what it does are its tip. Paid once if all are.
            <span key="commands" className="plugin-capability-items">
              {entries.map((entry) => (
                <Tooltip
                  key={entry.name}
                  content={
                    <>
                      <code>omg {entry.command.join(" ")}</code>
                      <br />
                      {entry.summary}
                      {entry.risk === "paid" ? ` · ${t("plugins.paid")}` : ""}
                    </>
                  }
                >
                  <code tabIndex={0}>
                    {entry.command.slice(1).join(" ") || entry.command.join(" ")}
                    {entry.risk === "paid" && !allPaid ? ` · ${t("plugins.paid")}` : ""}
                  </code>
                </Tooltip>
              ))}
              {allPaid ? <span className="plugin-mark-quiet">{t("plugins.allPaid")}</span> : null}
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(templates?.length
      ? [
          [
            t("plugins.addsTemplate"),
            templates.map((template) =>
              onTemplate ? (
                <div key={template.name} className="plugin-template-row">
                  <span>{wordsIn(template.title)}</span>
                  <Button size="sm" variant="ghost" disabled={templateBusy !== undefined} icon={templateBusy === template.name ? <Spinner size="sm" /> : <Play size="sm" />} onClick={() => onTemplate(template.name)}>
                    {t("plugins.useTemplate")}
                  </Button>
                </div>
              ) : (
                <div key={template.name}>{wordsIn(template.title)}</div>
              ),
            ),
          ] as [string, ReactNode],
        ]
      : []),
    ...(pages?.length
      ? [
          [
            t("plugins.addsPanel"),
            pages.map((page) => (
              <div key={page.id}>
                {page.title ? wordsIn(page.title) : name}
                <span className="plugin-mark-quiet">{t(`plugins.place.${page.place}`)}</span>
              </div>
            )),
          ] as [string, ReactNode],
        ]
      : []),
    ...(skills?.length
      ? [
          [
            t("plugins.addsSkill"),
            <span key="skills" className="plugin-capability-items">
              {skills.map((skill) =>
                onSkill ? (
                  <button key={skill} type="button" className="plugin-skill-chip" onClick={() => onSkill(skill)}>
                    <code>{skill}</code>
                  </button>
                ) : (
                  <code key={skill}>{skill}</code>
                ),
              )}
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(agents?.length
      ? [
          [
            t("plugins.addsAgent"),
            <div key="agent" className="plugin-agent">
              <span>{t("plugins.agentHint", { name })}</span>
              {openAgent ? (
                <Button size="sm" variant="ghost" onClick={() => navigate(agents.length === 1 ? `/settings/agents/${encodeURIComponent(agents[0]!)}` : "/settings/agents")}>
                  {t("plugins.agentOpen")}
                </Button>
              ) : null}
            </div>,
          ] as [string, ReactNode],
        ]
      : []),
  ];
  if (!rows.length) return null;
  return (
    <section className="plugins-section" aria-label={t("plugins.adds")}>
      <h2>{t("plugins.adds")}</h2>
      <ul className="plugin-store-adds">
        {rows.map(([kind, items]) => (
          <li key={kind}>
            <span>{kind}</span>
            <div>{items}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One engine-managed background process (`omg plugin processes`). */
interface ManagedProcessRow {
  plugin: string;
  id: string;
  program: string;
  status: "running" | "exited";
  pid?: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  stopped?: boolean;
  project?: string;
  logs: string[];
}

/** Running and recently exited background processes started by `plugin`, with logs and a stop button. */
export function PluginProcessesSection({ plugin, local }: { plugin: string; local: boolean }) {
  const [rows, setRows] = useState<ManagedProcessRow[]>([]);
  const [stopping, setStopping] = useState<string>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    if (!local) return;
    try {
      const result = await engine.run("plugin_processes", { plugin });
      setRows(((result.data as { processes?: ManagedProcessRow[] })?.processes ?? []).slice());
      setFailed(undefined);
    } catch {
      setRows([]);
    }
  }, [local, plugin]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!local) return;
    return onNewEvents((event) => {
      if (event.type === "plugin.changed") void load();
      else if (event.type === "plugin.event") {
        const data = event.data as { event?: string; plugin?: string };
        if (data.event === "process.changed" && (!data.plugin || data.plugin === plugin)) void load();
      }
    });
  }, [load, local, plugin]);

  if (!local || !rows.length) return null;

  const keyOf = (row: ManagedProcessRow) => `${row.project ?? ""}:${row.id}`;
  const stop = async (row: ManagedProcessRow) => {
    const key = keyOf(row);
    setStopping(key);
    setFailed(undefined);
    try {
      await engine.run("plugin_process_stop", { plugin, id: row.id, ...(row.project ? { project: row.project } : { global: true }) });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setStopping(undefined);
    }
  };

  return (
    <section className="plugins-section" aria-label={t("plugins.processes")}>
      <h2>{t("plugins.processes")}</h2>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <ul className="plugin-processes-list">
        {rows.map((row) => {
          const key = keyOf(row);
          const open = Boolean(expanded[key]);
          const crashed = row.status === "exited" && !row.stopped && Boolean(row.signal || (row.exitCode !== null && row.exitCode !== undefined && row.exitCode !== 0));
          const scopeLabel = row.project ? row.project.split(/[\\/]/).filter(Boolean).pop() ?? row.project : t("plugins.processGlobal");
          const stateLabel =
            row.status === "running"
              ? `${t("plugins.processRunning")}${row.pid ? ` · pid ${row.pid}` : ""}`
              : row.stopped
                ? t("plugins.processStopped")
                : t("plugins.processExited", { detail: row.signal ?? String(row.exitCode ?? 0) });
          return (
            <li key={key} className="plugin-process-row">
              <div className="plugin-process-head">
                <span className="plugin-process-meta">
                  <span className={`plugin-process-dot${row.status === "running" ? " is-running" : crashed ? " is-failed" : ""}`} aria-hidden="true" />
                  <strong>{row.id}</strong>
                  <code>{row.program}</code>
                  <span className="plugin-mark-quiet">{stateLabel}</span>
                  <span className="plugin-mark-quiet">{scopeLabel}</span>
                </span>
                <span className="plugin-process-actions">
                  {row.logs.length ? (
                    <Button size="sm" variant="ghost" onClick={() => setExpanded((prev) => ({ ...prev, [key]: !open }))}>
                      {open ? t("plugins.processHideLogs") : t("plugins.processShowLogs")}
                    </Button>
                  ) : null}
                  {row.status === "running" ? (
                    <Button size="sm" variant="danger" disabled={stopping === key} icon={stopping === key ? <Spinner size="sm" /> : <X size="sm" />} onClick={() => void stop(row)}>
                      {t("plugins.processStop")}
                    </Button>
                  ) : null}
                </span>
              </div>
              {open && row.logs.length ? <pre className="plugin-process-logs">{row.logs.join("\n")}</pre> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What a key is, and the only hosts it is sent to. */
export const keyNote = (plugin: { keyNotes: Record<string, Words>; keyHosts?: Record<string, string[]> }, key: string) =>
  [plugin.keyNotes[key] ? wordsIn(plugin.keyNotes[key]) : "", plugin.keyHosts?.[key]?.length ? t("plugins.keyHosts", { hosts: plugin.keyHosts[key].join(", ") }) : ""].filter(Boolean).join(" · ");

/** What a plugin asks for, as OhMyGame's PluginCapabilityList: its own code first (which can use the internet), then programs. */
export function AsksList({ code, programs, uses, ai = false, official = false }: { code: boolean; programs: string[]; uses: string[]; ai?: boolean; official?: boolean }) {
  const rows = [
    ...(code ? [{ key: "native", icon: official ? <Code size={15} /> : <TriangleAlert size={15} />, label: t("plugins.capNative"), danger: !official }] : []),
    ...(ai ? [{ key: "ai", icon: <Sparkles size={15} />, label: t("plugins.capAi") }] : []),
    ...(programs.length ? [{ key: "processes", icon: <Terminal size={15} />, label: t("plugins.capProcesses"), items: programs }] : []),
    ...(uses.length ? [{ key: "uses", icon: <Code size={15} />, label: t("plugins.capUses"), items: uses }] : []),
    ...(code ? [{ key: "network", icon: <Globe2 size={15} />, label: t("plugins.capNetwork") }] : []),
  ];
  if (!rows.length) return null;
  return (
    <section className="plugins-section" aria-label={t("plugins.asksFor")}>
      <h2>{t("plugins.asksFor")}</h2>
      <ul className="plugin-capability-list">
        {rows.map((row) => (
          <li key={row.key} className={row.danger ? "is-danger" : undefined}>
            <span className="plugin-capability-icon" aria-hidden="true">
              {row.icon}
            </span>
            <span className="plugin-capability-text">
              <span>{row.label}</span>
              {row.items ? (
                <span className="plugin-capability-items">
                  {row.items.map((item) => (
                    <code key={item}>{item}</code>
                  ))}
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Multi-sentence overview for complex plugins, shown at the top of the About tab when declared in `omg-plugin.json`. */
function PluginAbout({ about }: { about?: Words }) {
  if (!about) return null;
  const paragraphs = wordsIn(about)
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  if (!paragraphs.length) return null;
  return (
    <div className="plugin-about">
      {paragraphs.map((paragraph, index) => (
        <p key={index}>{paragraph}</p>
      ))}
    </div>
  );
}

/** Validated https homepage link (`https://www.godotengine.org/docs` → `godotengine.org`), omitted when it duplicates `repository`. */
function homepageLink(url: string | undefined, repository?: string): { href: string; label: string } | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" || !parsed.hostname) return undefined;
    const label = parsed.hostname.replace(/^www\./, "");
    if (repository && label.toLowerCase() === "github.com" && parsed.pathname.replace(/^\/+|\/+$/g, "").toLowerCase() === repository.toLowerCase()) return undefined;
    return { href: parsed.href, label };
  } catch {
    return undefined;
  }
}

/** The side card: where it's from, what it's for, its version, homepage, and GitHub stars when known. */
function Information({ source, repository, homepage, name, facts, version, stars }: { source: string; repository?: string; homepage?: string; name: string; facts: Facts; version: string; stars?: number }) {
  const group = groupOf(facts);
  const sections = sectionsOf(facts, group);
  // Where Discover lists it: its group, and the sections in it.
  const shown = [groupLabel(group), ...sections.map((section) => sectionLabel(group, section))];
  const link = homepageLink(homepage, repository);
  return (
    <aside className="plugin-side" aria-label={t("plugins.information")}>
      <h2>{t("plugins.information")}</h2>
      <dl className="plugin-props">
        <dt>{t("plugins.source")}</dt>
        <dd>
          {source === name ? (
            t("plugins.bundled")
          ) : repository ? (
            <a href={`https://github.com/${repository}`} title={`https://github.com/${repository}`} target="_blank" rel="noreferrer">
              {repository}
            </a>
          ) : (
            source.replace(/^market:/, "")
          )}
        </dd>
        {link ? (
          <>
            <dt>{t("plugins.homepage")}</dt>
            <dd>
              <a href={link.href} title={link.href} target="_blank" rel="noreferrer">
                {link.label}
              </a>
            </dd>
          </>
        ) : null}
        {shown.length ? (
          <>
            <dt>{t("plugins.categoriesLabel")}</dt>
            <dd>{shown.join("\u00a0· ")}</dd>
          </>
        ) : null}
        <dt>{t("plugins.version")}</dt>
        <dd className="plugins-mono">v{version}</dd>
        {typeof stars === "number" ? (
          <>
            <dt>{t("plugins.stars")}</dt>
            <dd className="plugin-stars">
              <Star size="sm" aria-hidden="true" />
              <span>{stars.toLocaleString()}</span>
            </dd>
          </>
        ) : null}
      </dl>
    </aside>
  );
}

/** One installed plugin, as OhMyGame's: its head with the update, enable toggle and ⋯, About and Settings (its keys), and Information. */
function PluginPage({ plugin, entries, projects, stars, local, inDiscover = false, onChanged, onRemoved }: { plugin: Installed; entries: Entry[]; projects: Project[]; stars?: number; local: boolean; inDiscover?: boolean; onChanged: () => Promise<void>; onRemoved?: () => void }) {
  const [confirm, confirmDialog] = useConfirm();
  const [failed, setFailed] = useState<string>();
  const [toggling, setToggling] = useState(false);
  const [templateBusy, setTemplateBusy] = useState<string>();
  const [removing, setRemoving] = useState(false);
  const [forking, setForking] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [skillPreview, setSkillPreview] = useState<string>();
  const keys = Object.keys(plugin.keys);
  // A model service is set up as a provider: its Settings are the provider's page, the same as Settings › Providers.
  const service = Boolean(plugin.provides?.length);
  // Using the person's AI and where its programs are, too.
  const options = usesAi(plugin.uses) || Boolean(plugin.ai) || Boolean(plugin.programs?.length);
  const settings = keys.length > 0 || service || options;
  const [tab, setTab] = useState<"about" | "settings">("about");
  const [trying, setTrying] = useState<string>();
  const tries = (plugin.try ?? []).map(wordsIn).filter(Boolean);
  const devProject = plugin.dev ? projects.find((project) => projectKind(project) === "plugin" && !project.missing && within(project.root, plugin.source) !== undefined) : undefined;
  const errorCount = plugin.errorCount ?? 0;

  const openStudio = async (action: "fork" | "adopt") => {
    setForking(true);
    setFailed(undefined);
    try {
      const result = await engine.run("plugin_studio", { source: plugin.name, action });
      const data = result.data as { projectName: string };
      await refreshProjects();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setFailed(failure(cause));
      setForking(false);
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    setToggling(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_enable", { name: plugin.name, enabled }, { yes: true });
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setToggling(false);
  };
  const openFolder = async () => {
    setFailed(undefined);
    try {
      await engine.run("plugin_open", { name: plugin.name });
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const useTemplate = async (templateName: string) => {
    setTemplateBusy(templateName);
    setFailed(undefined);
    try {
      await startFromTemplate(templateName, projects);
    } catch (cause) {
      setFailed(failure(cause));
      setTemplateBusy(undefined);
    }
  };
  // Its keys, as fields; a model service's are on its provider's page, unless it isn't one here.
  const keysSection = keys.length ? (
    <section className="plugins-section">
      <h2>{t("plugins.keys")}</h2>
      {keys.map((key) => (
        <KeyField key={key} plugin={plugin.name} name={key} title={plugin.keyTitles?.[key] ? wordsIn(plugin.keyTitles[key]) : undefined} note={keyNote(plugin, key)} set={plugin.keys[key]!} local={local} onChanged={onChanged} />
      ))}
      <p className="plugins-note">{t("plugins.keyKept")}</p>
    </section>
  ) : null;
  const [updating, setUpdating] = useState(false);
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    setNotice(undefined);
  }, [plugin.name, plugin.version]);
  // What changes shows before it does, as `omg plugin update` without --yes.
  const update = async () => {
    setUpdating(true);
    setFailed(undefined);
    setNotice(undefined);
    try {
      const outcome = await runPluginUpdate(plugin, confirm);
      if (outcome === "updated") await onChanged();
      else if (outcome === "up-to-date") {
        await onChanged();
        setNotice(t("plugins.upToDate", { version: plugin.version }));
      }
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdating(false);
    }
  };
  const updateFromFolder = async () => {
    setUpdating(true);
    setFailed(undefined);
    setNotice(undefined);
    try {
      let next: Preview | undefined;
      try {
        await engine.run("plugin_add", { source: plugin.source });
      } catch (cause) {
        if (!(cause instanceof ConfirmRequired)) throw cause;
        next = cause.confirm.data as Preview;
      }
      if (!next) return;
      const lines = [
        next.version !== plugin.version
          ? t("plugins.updateFromFolderVersion", { from: plugin.version, to: next.version })
          : t("plugins.updateFromFolderSame", { version: next.version, folder: plugin.source }),
        t("plugins.updateKeeps"),
      ];
      const ok = await confirm({
        title: t("plugins.updateFromFolderTitle", { name: titleOf(plugin) }),
        description: lines.map((line, index) => (
          <span key={`${index}:${line}`} className="plugin-update-line">
            {line}
          </span>
        )),
        confirmLabel: t("plugins.update"),
      });
      if (!ok) return;
      await engine.run("plugin_add", { source: plugin.source }, { yes: true });
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdating(false);
    }
  };
  const githubUpdatable = !plugin.update && isGitHubPluginSource(plugin);
  const folderUpdatable = isLocalFolderPluginSource(plugin);
  return (
    <div className="plugin-page">
      <header className="plugin-head">
        <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} size="lg" />
        <div>
          <h1>
            <span>{titleOf(plugin)}</span>
            {inDiscover ? (
              <span className="plugin-installed-pill">
                <Check size="xs" aria-hidden="true" />
                {t("plugins.installedTab")}
              </span>
            ) : null}
          </h1>
          {plugin.description ? <p>{wordsIn(plugin.description)}</p> : null}
        </div>
        {local ? (
          <div className="plugin-head-actions">
            {plugin.update ? (
              <Button variant="primary" icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} disabled={updating} onClick={() => void update()}>
                {t("plugins.updateTo", { version: plugin.update })}
              </Button>
            ) : null}
            {tries.length && !plugin.disabled && !plugin.problems.length ? (
              <Button variant={plugin.update ? "secondary" : "primary"} icon={<Play size="sm" />} aria-haspopup="dialog" onClick={() => setTrying(tries[0])}>
                {t("plugins.tryNow")}
              </Button>
            ) : null}
            {devProject ? (
              <Button variant="secondary" icon={<Sparkles size="sm" />} onClick={() => navigate(projectPath(devProject))}>
                {t("plugins.editWithAi")}
              </Button>
            ) : plugin.dev ? (
              <Button variant="secondary" disabled={forking} icon={forking ? <Spinner size="sm" /> : <Sparkles size="sm" />} onClick={() => void openStudio("adopt")}>
                {t("plugins.openInStudio")}
              </Button>
            ) : null}
            {errorCount > 0 && !plugin.builtIn ? (
              <Button size="sm" variant="ghost" className="plugin-error-button" icon={<TriangleAlert size="sm" />} onClick={() => setLogsOpen(true)}>
                {t("plugins.logsCount", { count: errorCount })}
              </Button>
            ) : null}
            {plugin.builtIn ? null : (
              <Switch checked={!plugin.disabled} disabled={toggling} label={t("plugins.enableLabel", { name: titleOf(plugin) })} onChange={(on) => void toggleEnabled(on)} />
            )}
            <DropdownMenu
              placement="bottom-end"
              items={[
                ...(!devProject ? [{ label: t("plugins.forkToStudio"), icon: <Sparkles size="sm" />, disabled: forking, onSelect: () => void openStudio("fork") }] : []),
                ...(!plugin.builtIn
                  ? [
                      ...(githubUpdatable ? [{ label: t("plugins.checkForUpdates"), icon: <RefreshCw size="sm" />, disabled: updating, onSelect: () => void update() }] : []),
                      ...(folderUpdatable ? [{ label: t("plugins.updateFromFolder"), icon: <RefreshCw size="sm" />, disabled: updating, onSelect: () => void updateFromFolder() }] : []),
                      ...(githubUpdatable || folderUpdatable ? (["separator"] as const) : []),
                      { label: errorCount > 0 ? t("plugins.logsCount", { count: errorCount }) : t("plugins.viewLogs"), icon: <Terminal size="sm" />, onSelect: () => setLogsOpen(true) },
                      { label: t("plugins.openFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder() },
                      "separator" as const,
                      { label: t("plugins.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => setRemoving(true) },
                    ]
                  : []),
              ]}
              trigger={(props) => (
                <IconButton {...props} label={t("plugins.moreActionsFor", { name: titleOf(plugin) })}>
                  <MoreHorizontal size="md" />
                </IconButton>
              )}
            />
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {notice ? <Alert tone="info" title={notice} /> : null}
      {plugin.disabled ? <Alert tone="info" title={t("plugins.disabledNotice")} /> : null}
      {plugin.problems.length ? (
        <Alert
          tone="danger"
          title={t("plugins.problems")}
          action={
            local && !plugin.builtIn ? (
              <Button size="sm" variant="secondary" icon={<Terminal size="sm" />} onClick={() => setLogsOpen(true)}>
                {t("plugins.viewLogs")}
              </Button>
            ) : undefined
          }
        >
          {plugin.problems.map((problem) => (
            <div key={problem}>{problem}</div>
          ))}
        </Alert>
      ) : null}
      <div className="plugin-layout">
        <div className="plugin-main">
          {settings ? (
            <Tabs<"about" | "settings">
              variant="pills"
              label={plugin.name}
              value={tab}
              onChange={setTab}
              tabs={[
                { value: "about", label: t("plugins.about") },
                { value: "settings", label: t("plugins.settings"), attention: needsKey(plugin) ? t("plugins.needsKey") : undefined },
              ]}
            />
          ) : null}
          <div className="plugin-tab" role="tabpanel" aria-label={t("plugins.about")} hidden={tab !== "about"}>
            <PluginAbout about={plugin.about} />
            {!plugin.builtIn && !plugin.disabled ? <PluginProcessesSection plugin={plugin.name} local={local} /> : null}
            <TryList tries={tries} onTry={plugin.disabled || plugin.problems.length ? undefined : setTrying} />
            <AddsList
              entries={entries}
              templates={plugin.templates}
              pages={plugin.pages}
              skills={plugin.skills}
              name={titleOf(plugin)}
              agents={plugin.agents}
              openAgent
              onTemplate={local && !plugin.disabled ? (name) => void useTemplate(name) : undefined}
              templateBusy={templateBusy}
              onSkill={!plugin.disabled ? (skill) => setSkillPreview(skill) : undefined}
            />
            <AsksList code={plugin.entries.length > 0} programs={plugin.programs ?? []} uses={usedCommands(plugin.uses)} ai={usesAi(plugin.uses)} official={isOfficial(plugin.source, plugin.name, plugin.builtIn)} />
          </div>
          {settings ? (
            <div className="plugin-tab plugin-settings" role="tabpanel" aria-label={t("plugins.settings")} hidden={tab !== "settings"}>
              {service ? <ProviderCard plugin={plugin.name} fallback={keysSection} onChanged={onChanged} /> : keysSection}
              {options ? <PluginOptions plugin={plugin} local={local} onChanged={onChanged} /> : null}
            </div>
          ) : null}
        </div>
        <Information source={plugin.source} homepage={plugin.homepage} name={plugin.name} facts={{ ...plugin, keys: keys.length }} version={plugin.version} stars={stars} />
      </div>
      {trying ? <TryProject label={t("plugins.tryName", { name: titleOf(plugin) })} description={t("plugins.promptAdded")} words={trying} query={{ try: trying }} onClose={() => setTrying(undefined)} /> : null}
      {logsOpen ? (
        <PluginLogsDialog
          plugin={plugin.name}
          title={titleOf(plugin)}
          onClose={() => setLogsOpen(false)}
          onFixWithAi={devProject ? (prompt) => navigate(`${projectPath(devProject)}?${new URLSearchParams({ try: prompt })}`) : undefined}
          onChanged={() => void onChanged()}
        />
      ) : null}
      {skillPreview ? <PluginSkillDialog plugin={plugin.name} skill={skillPreview} onClose={() => setSkillPreview(undefined)} /> : null}
      {removing ? (
        <UninstallPluginDialog
          plugin={{ name: plugin.name, title: titleOf(plugin) }}
          onClose={() => setRemoving(false)}
          onRemoved={async () => {
            setRemoving(false);
            if (onRemoved) onRemoved();
            else navigate("/plugins");
            await onChanged();
          }}
        />
      ) : null}
      {confirmDialog}
    </div>
  );
}

/** Where `plugin_program` finds one of a plugin's programs, and where the person said it is. */
interface ProgramPlace {
  name: string;
  about: Words;
  found: string | null;
  set: string | null;
}

/** What a plugin may do on this computer: use the person's AI, and run its programs from where they are. */
export function PluginOptions({ plugin, local, onChanged }: { plugin: Pick<Installed, "name" | "uses" | "ai" | "programs">; local: boolean; onChanged: () => Promise<void> }) {
  const [programs, setPrograms] = useState<ProgramPlace[]>();
  const [failed, setFailed] = useState<string>();
  const load = useCallback(
    () =>
      engine.run("plugin_program", { plugin: plugin.name }).then(
        (result) => setPrograms((result.data as { programs: ProgramPlace[] }).programs),
        (cause: unknown) => setFailed(failure(cause)),
      ),
    [plugin.name],
  );
  useEffect(() => void load(), [load]);
  const change = async (work: () => Promise<unknown>) => {
    setFailed(undefined);
    try {
      await work();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  return (
    <>
      {usesAi(plugin.uses) || plugin.ai ? (
        <Group title={t("plugins.ai")}>
          <Row title={t("plugins.aiUse")} description={t("plugins.aiHint")}>
            <Switch checked={Boolean(plugin.ai)} label={t("plugins.aiUse")} disabled={!local} onChange={(on) => void change(async () => (await engine.run("plugin_ai", { plugin: plugin.name, allow: on }), await onChanged()))} />
          </Row>
        </Group>
      ) : null}
      {programs?.length ? (
        <Group title={t("plugins.programs")}>
          {programs.map((program) => (
            <EditableRow
              key={program.name}
              title={program.name}
              description={wordsIn(program.about)}
              value={program.set ?? undefined}
              defaultValue={program.found ?? undefined}
              emptyLabel={!program.found ? t("plugins.programNotFound") : undefined}
              editable={local && isLocal()}
              placeholder={`/usr/local/bin/${program.name}`}
              onSave={(next) => change(async () => (await engine.run("plugin_program", next ? { plugin: plugin.name, program: program.name, path: next } : { plugin: plugin.name, program: program.name }), await load()))}
            />
          ))}
        </Group>
      ) : null}
      {failed ? <Alert tone="danger" title={failed} /> : null}
    </>
  );
}

/** A plugin's `try` requests, as OhMyGame's examples; `onTry` absent: calm static previews rather than disabled buttons. */
function TryList({ tries, onTry }: { tries: string[]; onTry?: (words: string) => void }) {
  if (!tries.length) return null;
  return (
    <section className="plugins-section" aria-label={t("plugins.tryIt")}>
      <h2>{t("plugins.tryIt")}</h2>
      <div className="plugin-prompt-list">
        {tries.map((words) =>
          onTry ? (
            <button type="button" key={words} className="plugin-prompt" onClick={() => onTry(words)}>
              <span>{words}</span>
              <ChevronRight size="xs" aria-hidden="true" />
            </button>
          ) : (
            <div key={words} className="plugin-prompt is-preview">
              {words}
            </div>
          ),
        )}
      </div>
    </section>
  );
}

/**
 * Where to start a new chat, as OhMyGame's: a project (or a new one). Trying a plugin puts its words in the chat's box
 * (`query.try`); making a Skill starts the chat asking for one (`query.skill`).
 */
export function TryProject({ label, description, words, query: start, exclude, onClose }: { label: string; description: string; words?: string; query: Record<string, string>; exclude?: ReadonlySet<string>; onClose: () => void }) {
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState(false);
  const [failed, setFailed] = useState<string>();
  const wanted = query.trim().toLowerCase();
  // Games to try it in: plugin and skill studios make plugins/skills, not games.
  const shown = (projects ?? []).filter((project) => !project.missing && isGameProject(project) && !exclude?.has(project.root) && (!wanted || projectDisplayName(project).toLowerCase().includes(wanted) || project.name.toLowerCase().includes(wanted)));
  const fresh = async () => {
    setStarting(true);
    try {
      await startProject("web", projects ?? [], start);
    } catch (cause) {
      setFailed(failure(cause));
      setStarting(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      className="plugin-try"
      title={t("plugins.chooseProject")}
      description={description}
      footer={
        <Button icon={starting ? <Spinner size="sm" /> : <FolderPlus size="sm" />} disabled={starting} onClick={() => void fresh()}>
          {t("plugins.tryNewProject")}
        </Button>
      }
    >
      <div className="plugin-try-body" aria-label={label}>
        {words ? <blockquote className="plugin-try-words">{words}</blockquote> : null}
        <SearchInput value={query} onChange={setQuery} placeholder={t("projects.search")} label={t("projects.search")} />
        {failed ? <Alert tone="danger" title={failed} /> : null}
        <div className="plugin-try-projects">
          {!projects ? <Loading /> : null}
          {shown.map((project) => (
            <button key={project.root} type="button" className="plugin-try-project" onClick={() => navigate(`${projectPath(project)}?${new URLSearchParams(start)}`)}>
              <ProjectCover project={project} className="plugin-try-project-cover" iconSize={14} mark />
              <span>{projectDisplayName(project)}</span>
              <ChevronRight size="sm" />
            </button>
          ))}
          {projects && !shown.length ? <p className="plugins-note">{t("plugins.noMatchingProjects")}</p> : null}
        </div>
      </div>
    </Dialog>
  );
}

/** True when the archive-verified `plugin_add` preview matches every version and permission `AvailableDialog` already displayed. */
function previewMatchesAvailable(preview: Preview | undefined, shown: Available): boolean {
  if (!preview || preview.version !== shown.version || preview.replaces) return false;
  if (preview.code && shown.code === false) return false;
  const shownPrograms = new Set(shown.programs.map((program) => program.name));
  if ((preview.programs ?? []).some((program) => !shownPrograms.has(program))) return false;
  const shownUses = new Set((shown.uses ?? []).map((used) => used.name));
  if ((preview.uses ?? []).some((used) => !shownUses.has(used.name))) return false;
  for (const [key, hosts] of Object.entries(preview.keyHosts ?? {})) {
    const allowed = shown.keyHosts[key];
    if (!allowed) return false;
    const allowedSet = new Set(allowed);
    if (hosts.some((host) => !allowedSet.has(host))) return false;
  }
  return true;
}

/** A plugin that comes with OhMyGame and isn't installed, over Discover as OhMyGame's plugin dialog: what it is, adds and asks for, and Install. */
function AvailableDialog({ plugin, local, hasNav, onPrev, onNext, onClose, onAdded }: { plugin: Available; local: boolean; hasNav?: boolean; onPrev?: () => void; onNext?: () => void; onClose: () => void; onAdded: (name: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();
  const missing = plugin.programs.filter((program) => !program.found).map((program) => program.name);
  const install = async () => {
    setBusy(true);
    setFailed(undefined);
    const source = plugin.source ?? plugin.name;
    try {
      // Preview the actual archive manifest first so stale or altered index metadata can never bypass permission review.
      try {
        await engine.run("plugin_add", { source });
      } catch (cause) {
        if (!(cause instanceof ConfirmRequired)) throw cause;
        const preview = cause.confirm.data as Preview | undefined;
        if (!previewMatchesAvailable(preview, plugin)) {
          const ok = await confirm({
            title: `${preview ? titleOf(preview) : titleOf(plugin)} ${preview?.version ?? plugin.version}`,
            description: cause.confirm.text,
            confirmLabel: preview?.replaces ? t("plugins.replace", { version: preview.replaces }) : t("plugins.install"),
          });
          if (!ok) {
            setBusy(false);
            return;
          }
        }
        await engine.run("plugin_add", { source }, { yes: true });
      }
      await onAdded(plugin.name);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  return (
    <ModalPanel label={titleOf(plugin)} hasNav={hasNav} onPrev={onPrev} onNext={onNext} onClose={onClose}>
      <div className="plugin-page">
        <header className="plugin-head">
          <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} size="lg" />
          <div>
            <h1>
              <span>{titleOf(plugin)}</span>
            </h1>
            <p>{wordsIn(plugin.description)}</p>
          </div>
          {local ? (
            <div className="plugin-head-actions">
              <Button variant="primary" icon={busy ? <Spinner size="sm" /> : <CirclePlus size="sm" />} disabled={busy} onClick={() => void install()}>
                {t("plugins.install")}
              </Button>
            </div>
          ) : null}
        </header>
        {failed ? <Alert tone="danger" title={failed} /> : null}
        {missing.length ? <Alert tone="info" title={t("plugins.needsProgram", { name: missing.join(", ") })}>{plugin.programs.filter((program) => !program.found).map((program) => wordsIn(program.about)).join(" ")}</Alert> : null}
        <div className="plugin-layout">
          <div className="plugin-main">
            <PluginAbout about={plugin.about} />
            {plugin.try?.length ? (
              <>
                <TryList tries={plugin.try.map(wordsIn).filter(Boolean)} />
                <p className="plugins-note">{t("plugins.enableToTry")}</p>
              </>
            ) : null}
            <AddsList entries={[]} templates={plugin.templates} pages={plugin.pages} skills={plugin.skills} agents={plugin.agents} name={titleOf(plugin)} />
            <AsksList code={plugin.code ?? true} programs={plugin.programs.map((program) => program.name)} uses={usedCommands(plugin.uses)} ai={usesAi(plugin.uses)} official={isOfficial(plugin.source, plugin.name)} />
            {Object.keys(plugin.keyNotes).length ? (
              <section className="plugins-section" aria-label={t("plugins.keys")}>
                <h2>{t("plugins.keys")}</h2>
                <dl className="plugin-props">
                  {Object.keys(plugin.keyNotes).map((key) => (
                    <Fragment key={key}>
                      <dt className={plugin.keyTitles?.[key] ? undefined : "plugins-mono"}>{pluginSecretTitle(plugin, key)}</dt>
                      <dd>{keyNote(plugin, key)}</dd>
                    </Fragment>
                  ))}
                </dl>
              </section>
            ) : null}
            <p className="plugins-note">{t("plugins.codeWarning")}</p>
          </div>
          <Information source={plugin.source ?? plugin.name} repository={plugin.repository} homepage={plugin.homepage} name={plugin.name} facts={{ categories: plugin.categories, keys: Object.keys(plugin.keyNotes).length }} version={plugin.version} stars={plugin.stars} />
        </div>
      </div>
      {confirmDialog}
    </ModalPanel>
  );
}

/** OhMyGame's DiscoverDialog: a plugin's page over Discover, closed by its corner, Escape or a click beside it. */
export function ModalPanel({ label, hasNav = false, onPrev, onNext, onClose, children }: { label: string; hasNav?: boolean; onPrev?: () => void; onNext?: () => void; onClose: () => void; children: ReactNode }) {
  const panel = useModal(true, onClose);
  useEffect(() => {
    if (!hasNav) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      if (event.key === "ArrowLeft" && onPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === "ArrowRight" && onNext) {
        event.preventDefault();
        onNext();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasNav, onPrev, onNext]);
  return createPortal(
    <div className="ui-backdrop discover-dialog-backdrop" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panel} className="discover-dialog" role="dialog" aria-modal="true" aria-label={label}>
        <div className="discover-dialog-controls">
          {hasNav ? (
            <>
              <IconButton size="sm" className="discover-dialog-nav" label={t("plugins.previous")} disabled={!onPrev} onClick={onPrev}>
                <ChevronLeft size="sm" />
              </IconButton>
              <IconButton size="sm" className="discover-dialog-nav" label={t("plugins.next")} disabled={!onNext} onClick={onNext}>
                <ChevronRight size="sm" />
              </IconButton>
            </>
          ) : null}
          <IconButton size="sm" label={t("common.close")} onClick={onClose}>
            <X size="sm" />
          </IconButton>
        </div>
        <div className="discover-dialog-body scroll-on-hover" tabIndex={-1} data-modal-initial-focus>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A key: set or not; typed here and kept by the engine, never shown again. */
export function KeyField({ plugin, name, title, note, set, local, onChanged }: { plugin: string; name: string; title?: string; note: string; set: boolean; local: boolean; onChanged: () => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState<string>();
  const savedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);
  const save = async (next: string) => {
    setBusy(true);
    setFailed(undefined);
    if (next) setValue("");
    try {
      await engine.run("plugin_config", { plugin, key: name, value: next });
      await onChanged();
      if (next) {
        setSaved(true);
        window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(() => setSaved(false), 1800);
      } else setSaved(false);
    } catch (cause) {
      if (next) setValue(next);
      setFailed(failure(cause));
    }
    setBusy(false);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) void save(value.trim());
  };
  const state = set ? t("plugins.keySet") : t("plugins.keyNotSet");
  if (!local)
    return (
      <dl className="plugin-props">
        <dt className={title ? undefined : "plugins-mono"}>{title ?? name}</dt>
        <dd>{state}</dd>
      </dl>
    );
  return (
    <form className="plugin-key" onSubmit={submit}>
      <Field
        label={
          <span className="plugin-key-label">
            <span className={title ? undefined : "plugins-mono"}>{title ?? name}</span>
            <span className={`plugin-key-badge${set ? " is-set" : ""}`}>{state}</span>
          </span>
        }
        hint={note}
        error={failed}
      >
        {(field) => (
          <div className="plugin-key-row">
            <Input
              {...field}
              type="password"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                if (saved) setSaved(false);
              }}
              placeholder={set ? t("plugins.keyReplace") : t("plugins.keyPlaceholder")}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
            <Button type="submit" disabled={busy || (!value.trim() && !saved)} icon={saved ? <Check size="sm" /> : undefined}>
              {saved ? t("plugins.saved") : t("plugins.save")}
            </Button>
            {set ? (
              <Button variant="ghost" disabled={busy} onClick={() => void save("")}>
                {t("plugins.clearKey")}
              </Button>
            ) : null}
          </div>
        )}
      </Field>
    </form>
  );
}

/** Add a plugin from GitHub or a local folder: what it would reach and keep, then install (or link in dev mode). */
function AddPlugin({ from, onClose, onAdded }: { from: "github" | "folder"; onClose: () => void; onAdded: (name: string) => Promise<void> }) {
  const [source, setSource] = useState("");
  const [mode, setMode] = useState<"copy" | "dev">("copy");
  // Snapshot of the exact source and mode that was previewed, so confirmation always matches the preview.
  const [chosen, setChosen] = useState<{ source: string; dev: boolean }>({ source: "", dev: false });
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const desktop = inShell();
  const isFolder = from === "folder";

  const pickFolder = async () => {
    try {
      const picked = (await shellInvoke("pick_folder", { initial: source.trim() || null })) as string | null;
      if (picked) setSource(picked);
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const review = async (target: string, dev: boolean) => {
    setBusy(target);
    setFailed(undefined);
    try {
      await (dev ? engine.run("plugin_dev", { folder: target }) : engine.run("plugin_add", { source: target }));
    } catch (cause) {
      if (cause instanceof ConfirmRequired) {
        setChosen({ source: target, dev });
        setPreview(cause.confirm.data as Preview);
      } else setFailed(failure(cause));
    }
    setBusy(undefined);
  };
  const install = async () => {
    setBusy(chosen.source);
    setFailed(undefined);
    try {
      const added = (await (chosen.dev ? engine.run("plugin_dev", { folder: chosen.source }, { yes: true }) : engine.run("plugin_add", { source: chosen.source }, { yes: true }))).data as { name: string };
      await onAdded(added.name);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(undefined);
    }
  };
  const spinner = busy !== undefined ? <Spinner size="md" aria-hidden="true" /> : undefined;
  const typed = source.trim();
  const keys = Object.keys(preview?.keyNotes ?? {});
  return (
    <Dialog
      open
      onClose={() => busy === undefined && onClose()}
      size="sm"
      title={preview ? `${titleOf(preview)} ${preview.version}` : t(isFolder ? "plugins.addFolderTitle" : "plugins.addGitHubTitle")}
      description={preview ? wordsIn(preview.description) : undefined}
      footer={
        <>
          <Button variant="ghost" disabled={busy !== undefined} onClick={preview ? () => (setPreview(undefined), setFailed(undefined)) : onClose}>
            {preview ? t("plugins.back") : t("common.cancel")}
          </Button>
          {preview ? (
            <Button variant="primary" disabled={busy !== undefined} icon={spinner} onClick={() => void install()}>
              {chosen.dev ? t("plugins.linkDev") : preview.replaces ? t("plugins.replace", { version: preview.replaces }) : t("plugins.install")}
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="add-plugin" disabled={busy !== undefined || !typed} icon={busy === typed && typed ? spinner : undefined}>
              {t("plugins.review")}
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        <div className="plugin-add-review">
          <dl className="plugin-props">
            <dt>{t("plugins.source")}</dt>
            <dd>{preview.source === preview.name ? t("plugins.bundled") : preview.source}</dd>
            {preview.programs?.length ? (
              <>
                <dt>{t("plugins.runs")}</dt>
                <dd>{preview.programs.join(", ")}</dd>
              </>
            ) : null}
            {preview.uses?.length ? (
              <>
                <dt>{t("plugins.calls")}</dt>
                <dd>{usedCommands(preview.uses).join(", ")}</dd>
              </>
            ) : null}
            <dt>{t("plugins.keys")}</dt>
            <dd>{keys.length ? keys.map((key) => <div key={key}><span className="plugins-mono">{key}</span> · {keyNote(preview, key)}</div>) : t("plugins.noKeys")}</dd>
            {preview.templates?.length ? (
              <>
                <dt>{t("plugins.templates")}</dt>
                <dd>{preview.templates.map((template) => wordsIn(template.title)).join(", ")}</dd>
              </>
            ) : null}
          </dl>
          <p className="plugins-note">{chosen.dev ? t("plugins.devModeNotice") : preview.code ? t("plugins.codeWarning") : t("plugins.noCode")}</p>
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </div>
      ) : (
        <form
          id="add-plugin"
          className="plugin-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (typed) void review(typed, isFolder && mode === "dev");
          }}
        >
          <Field
            label={t(isFolder ? "plugins.folderPath" : "plugins.githubRepo")}
            hint={isFolder ? undefined : t("plugins.githubRepoHint")}
            error={failed}
          >
            {(field) => (
              <div className="plugin-add-source-row">
                <Input
                  {...field}
                  value={source}
                  onChange={(event) => setSource(event.target.value)}
                  placeholder={isFolder ? t("plugins.folderPathPlaceholder") : "https://github.com/owner/repo"}
                  spellCheck={false}
                  disabled={busy !== undefined}
                />
                {isFolder && desktop ? (
                  <Button variant="secondary" icon={<FolderOpen size="sm" />} disabled={busy !== undefined} onClick={() => void pickFolder()}>
                    {t("plugins.chooseFolder")}
                  </Button>
                ) : null}
              </div>
            )}
          </Field>
          {isFolder ? (
            <Field label={t("plugins.installMode")} hint={t(mode === "dev" ? "plugins.installModeDevHint" : "plugins.installModeCopyHint")}>
              {() => (
                <SegmentedControl<"copy" | "dev">
                  label={t("plugins.installMode")}
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "copy", label: t("plugins.installModeCopy") },
                    { value: "dev", label: t("plugins.installModeDev") },
                  ]}
                />
              )}
            </Field>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}
