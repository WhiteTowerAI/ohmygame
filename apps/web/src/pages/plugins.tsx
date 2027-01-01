// Plugins (/plugins, /plugins/<name>): unified Plugins workspace over `omg plugin list --all`, `add`, `update`,
// `remove`, `enable`, and `config`. Discover and Mine use a minimal 2-column borderless store list (Discover with
// horizontal category pills, clickable section headings, inline quick actions, and a 2-column hairline-rail detail
// modal); Installed uses a resizable 2-pane split (directory rail with Updates, Added, and a collapsible Built-in
// models & agents section beside the shared About/Settings detail workspace).
import { type CSSProperties, Fragment, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { keepWindowChoice, useWindowChoice } from "../choices.ts";
import { keep, kept } from "../kept.ts";
import { ConfirmRequired } from "@omg/client";
import { pluginCategoryGroup, pluginCategoryName, type PluginCategoryGroup } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { inShell, pickDesktopFolder } from "../appearance.ts";
import { useFileDrop } from "../file-drop.ts";
import { engine, onNewEvents, pluginSecretTitle, pluginTitle, projectDisplayName, projectKind, useCanManageHost } from "../engine.ts";
import { allWords, t, type Words, wordsIn } from "../i18n.ts";
import { cleanTypedPath, shortFolderPath, within } from "../paths.ts";
import {
  ArrowLeftRight,
  ArrowRight,
  Ban,
  Box,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CirclePlus,
  Copy,
  Cpu,
  FolderOpen,
  Globe2,
  type IconComponent,
  Layers3,
  LayoutGrid,
  MoreHorizontal,
  PaintBrush,
  Play,
  RefreshCw,
  Rocket,
  Routing,
  Search,
  SlidersHorizontal,
  Sparkles,
  Spinner,
  Star,
  Terminal,
  Trash2,
  TriangleAlert,
} from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { pluginPagePath } from "../plugin-pages.tsx";
import { aggregateRunStatus, projectRunStatus, studioAttentionTone, useProjectAlerts } from "../run-alerts.ts";
import { follow, PageHeader, projectPath, refreshProjects, useProjects } from "../shell.tsx";
import type { Project } from "../engine.ts";
import { startFromTemplate, startProject } from "./new-game.tsx";
import { classifyPluginStudioLifecycle } from "./project-refresh.ts";
import { PluginLogsDialog, PluginSkillDialog, PluginSourcesDialog, runPluginUpdate, UninstallPluginDialog } from "./plugin-dialogs.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { type PluginEndpointRow, PluginEndpointsSection, type PluginEndpointsSpec } from "./plugin-endpoints.tsx";
import { AsksList, followFromMine, KeyField, keyNote, ModalPanel, PluginOptions, PluginProcessesSection, StudioRunActivity, TryProject, type Used, usedCommands, usesAi } from "./plugin-shared.tsx";
import { GitHubRateLimitNotice, type GitHubRetryError, rateLimitKind } from "./github-rate-limit.tsx";
import { ProviderCard } from "./providers.tsx";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Input, SearchInput, SegmentedControl, Skeleton, Switch, Tabs, Tooltip, useConfirm, useToast } from "../ui/index.ts";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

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
  /** A separate market listing for a folder install. Switching sources requires removal first. */
  officialAlternative?: Indexed;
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
  missingKeys?: string[];
  configured?: boolean;
  optionalKeys?: string[];
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  /** Where each key is sent, and nowhere else. */
  keyHosts: Record<string, string[]>;
  endpointsSpec?: PluginEndpointsSpec;
  endpoints?: PluginEndpointRow[];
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
  /** Shipped as an offline seed with this build of OhMyGame (remains true even after materialized on disk). */
  seeded?: boolean;
  /** Materialized on disk in `<home>/plugins/<name>` (false for dormant built-in seeds). */
  materialized?: boolean;
  /** Official OhMyGame plugin provenance (seed or `market:ohmygame/*`). */
  official?: boolean;
  /** Whether the plugin is currently enabled (orthogonal to materialized/seeded). */
  enabled?: boolean;
  /** Whether this plugin's `minAppVersion` is compatible with this OhMyGame release. */
  compatible?: boolean;
  /** Human-readable reason when `compatible` is false. */
  incompatibilityReason?: string;
  /** Whether this plugin declares executable code (`entries`), even when currently disabled or dormant. */
  code?: boolean;
  /** What it makes for `omg gen`: a model service. */
  provides?: string[];
  /** The agents it adds to chats. */
  agents?: string[];
  try?: Words[];
}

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
  agents?: { id: string; title: string; command: string; args?: string[] }[];
  keyNotes: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  uses?: Used[];
  code: boolean;
  templates?: { name: string; title: Words }[];
  reviewId?: string;
}

/** One item on Discover: installed or not. */
type Listed = Facts & { name: string; title: string; icon?: string; description: string; installed?: Installed; available?: Available };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const titleOf = pluginTitle;
const needsKey = (plugin: Installed) =>
  plugin.configured !== undefined ? !plugin.configured : Object.values(plugin.keys).some((set) => !set);
/** Whether a plugin belongs to the Built-in models & agents section (stays stable when configured/materialized). */
const isBuiltInGroup = (plugin: Pick<Installed, "seeded" | "builtIn">) => Boolean(plugin.seeded ?? plugin.builtIn);
/** Built-in providers stay quiet until the user configures them; non-built-in plugins surface missing keys proactively. */
const needsSetup = (plugin: Installed) => !isBuiltInGroup(plugin) && needsKey(plugin);
/** Built-in, bundled, or official OhMyGame market plugins don't need red third-party code warnings. */
const isOfficial = (source: string | undefined, name: string, builtIn?: boolean, official?: boolean) =>
  official !== undefined ? official : Boolean(builtIn || !source || source === name || source.replace(/^market:/, "").startsWith("ohmygame/"));

/**
 * Creator-first Discover taxonomy: 6 live groups backed by the 15 canonical categories in `@omg/protocol`.
 * Plugins carry 1–3 categories (primary first): `All` deduplicates each plugin to its primary group, while
 * clicking a group or section pill matches every declared category so multi-domain plugins stay discoverable.
 */
const GROUPS = [
  { id: "create", sections: ["art", "3d", "audio", "video", "design", "story"] },
  { id: "engine", sections: [] },
  { id: "ship", sections: ["publishing", "online"] },
  { id: "models", sections: ["gateway", "image", "video", "audio", "3d"] },
  { id: "agents", sections: [] },
  { id: "connect", sections: ["workflow", "testing", "integration"] },
] as const satisfies readonly { id: PluginCategoryGroup; sections: readonly string[] }[];
type GroupId = PluginCategoryGroup | "more";
/** All, Featured, a group, or one of its sections (`<group>:<section>`). */
type Shelf = "all" | "featured" | GroupId | `${GroupId}:${string}`;

const GROUP_ICONS: Record<"all" | "featured" | GroupId, IconComponent> = {
  all: LayoutGrid,
  featured: Sparkles,
  create: PaintBrush,
  engine: Box,
  ship: Rocket,
  models: Cpu,
  agents: Terminal,
  connect: Routing,
  more: Layers3,
};

interface MarketMeta {
  featured: string[];
  saved?: boolean;
  error?: string;
  stars: Record<string, number>;
  repos?: Record<string, string>;
}

const EMPTY_MARKET: MarketMeta = { featured: [], stars: {}, repos: {} };

const MODEL_MEDIA_TAGS = new Set(["art", "3d", "audio", "video"]);

export interface PluginSearchable {
  id?: string;
  name: string;
  title?: string;
  displayName?: Words;
  description?: Words;
  source?: string;
  repository?: string;
  categories?: string[];
  provides?: string[];
  agents?: string[];
}

/** Matches a plugin search query against id, name, title/description, repository/source, categories, groups, and media kinds. */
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
  const facts: Facts = { categories: plugin.categories, keys: 0, provides: plugin.provides, agents: plugin.agents };
  const categoryTerms = (plugin.categories ?? []).flatMap((category) => {
    const name = pluginCategoryName(category);
    return name ? [category, allWords(name)] : [category];
  });
  const provideTerms = (isModelPlugin(facts) ? modelMediaKindsOf(plugin.categories, plugin.provides) : []).flatMap((kind) => [kind, t(`settings.providerKinds.${kind}`)]);
  const groupTerms = groupsOf(facts).flatMap((group) => [group, groupLabel(group)]);
  const haystack = [
    plugin.id,
    marketId,
    githubSource,
    plugin.name,
    plugin.title,
    allWords(plugin.displayName),
    allWords(plugin.description),
    plugin.repository,
    repoOwner,
    sourceOwner,
    ...categoryTerms,
    ...provideTerms,
    ...groupTerms,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(words);
}

/** What places a plugin on Discover. */
export interface Facts {
  categories?: string[];
  keys: number;
  provides?: string[];
  agents?: string[];
}

const KINDS = ["image", "video", "audio", "3d"];

/** Media kinds from `provides` and declared manifest media tags (`art` maps to `image`), ordered canonically. */
function modelMediaKindsOf(categories: readonly string[] | undefined, provides?: readonly string[]): string[] {
  const declared = (categories ?? []).map((category) => (category === "art" ? "image" : category));
  const sources = provides?.length ? [...provides, ...declared] : declared;
  return KINDS.filter((kind) => sources.includes(kind));
}

function isModelPlugin(plugin: Facts): boolean {
  const categories = plugin.categories ?? [];
  if (plugin.provides?.length || categories.includes("model") || categories.includes("gateway")) return true;
  const hasNonModelCategory = categories.some((category) => {
    const group = pluginCategoryGroup(category);
    return group !== undefined && group !== "models";
  });
  return Boolean(plugin.keys && !hasNonModelCategory);
}

/** Every Discover group a plugin belongs to, ordered by manifest `categories` (primary first). */
export function groupsOf(plugin: Facts): PluginCategoryGroup[] {
  const categories = plugin.categories ?? [];
  const model = isModelPlugin(plugin);
  const agent = Boolean(plugin.agents?.length || categories.includes("agent"));
  const groups: PluginCategoryGroup[] = [];
  const add = (group: PluginCategoryGroup | undefined) => {
    if (group && !groups.includes(group)) groups.push(group);
  };
  for (const category of categories) {
    const group = pluginCategoryGroup(category);
    if (!group) continue;
    // AI model plugins use media tags (art/3d/audio/video) as model sub-sections rather than Creative tools.
    add(model && MODEL_MEDIA_TAGS.has(category) ? "models" : group);
  }
  if (agent) add("agents");
  if (model) add("models");
  return groups;
}

/** The primary Discover group for `All` shelves and modal breadcrumbs (`categories[0]` wins). */
export function primaryGroupOf(plugin: Facts): GroupId {
  return groupsOf(plugin)[0] ?? "more";
}

/** The sections of `group` a plugin belongs to, preserving manifest order for non-model groups. */
export function sectionsOf(plugin: Facts, group: GroupId): string[] {
  const categories = plugin.categories ?? [];
  if (group === "models") {
    // Gateways belong under Model gateways (plus any explicitly declared media tag) instead of expanding every
    // `provides` kind into Image/Video/Audio/3D filters.
    if (categories.includes("gateway")) return ["gateway", ...modelMediaKindsOf(categories)];
    return modelMediaKindsOf(categories, plugin.provides);
  }
  const spec = GROUPS.find((each) => each.id === group);
  if (!spec?.sections.length) return [];
  const allowed = new Set<string>(spec.sections);
  const model = isModelPlugin(plugin);
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const category of categories) {
    if (group === "create" && model && MODEL_MEDIA_TAGS.has(category)) continue;
    if (!allowed.has(category) || seen.has(category)) continue;
    seen.add(category);
    matched.push(category);
  }
  return matched;
}

const groupLabel = (group: GroupId) => t(`plugins.groups.${group}`);
const sectionLabel = (group: GroupId, section: string) => {
  if (group === "models" && section !== "gateway") return t(`settings.providerKinds.${section}`);
  const name = pluginCategoryName(section);
  return name ? wordsIn(name) : section;
};

/** Deduplicated category labels shown in the detail Information rail across all groups. */
export function informationCategoriesOf(plugin: Facts): string[] {
  const categories = plugin.categories ?? [];
  const model = isModelPlugin(plugin);
  const agent = Boolean(plugin.agents?.length || categories.includes("agent"));
  const labels: string[] = [];
  const add = (label: string) => {
    if (label && !labels.includes(label)) labels.push(label);
  };
  for (const category of categories) {
    if (model && MODEL_MEDIA_TAGS.has(category)) continue;
    const name = pluginCategoryName(category);
    if (name) add(wordsIn(name));
  }
  if (model) {
    if (!categories.includes("model") && !categories.includes("gateway")) add(groupLabel("models"));
    for (const kind of modelMediaKindsOf(categories, plugin.provides)) add(t(`settings.providerKinds.${kind}`));
  }
  if (agent && !categories.includes("agent")) add(groupLabel("agents"));
  if (!labels.length) add(groupLabel(primaryGroupOf(plugin)));
  return labels;
}

/** Ranks candidate related plugins by shared categories and groups, preserving existing list order on ties. */
export function rankRelatedPlugins<T extends Facts & { name: string }>(viewing: Facts & { name: string }, candidates: readonly T[], limit = 3): T[] {
  const ownCats = new Set(viewing.categories ?? []);
  const ownGroups = new Set(groupsOf(viewing));
  const ownPrimary = primaryGroupOf(viewing);
  return candidates
    .filter((item) => item.name !== viewing.name)
    .map((item, index) => {
      let score = 0;
      for (const category of item.categories ?? []) if (ownCats.has(category)) score += 2;
      for (const group of groupsOf(item)) if (ownGroups.has(group)) score += 1;
      if (primaryGroupOf(item) === ownPrimary) score += 1;
      return { item, score, index };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** Discover's All shows this many of a group before linking into the full group. */
const SHELF = 6;

type Tab = "discover" | "installed" | "mine";
type Viewing = {
  kind: "available" | "installed";
  name: string;
  plugin?: Available;
  initialTab?: "about" | "settings";
};

const DIR_WIDTH_KEY = "ohmygame:plugins-dir-width";
const DIR_WIDTH_DEFAULT = 336;
const DIR_WIDTH_MIN = 240;
const DIR_WIDTH_MAX = 460;
const clampDirWidth = (width: number) => Math.min(DIR_WIDTH_MAX, Math.max(DIR_WIDTH_MIN, Math.round(width)));
const SPLIT_NARROW = "(max-width: 900px)";
function subscribeSplitNarrow(changed: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia(SPLIT_NARROW);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

const tabFromQuery = (): Tab | undefined => {
  const value = new URLSearchParams(location.search).get("tab");
  return value === "discover" || value === "installed" || value === "mine" ? value : undefined;
};

const GITHUB_PLUGIN_SOURCE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:@.+)?$/;
const isCustomPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  !plugin.builtIn && !plugin.dev && plugin.source !== plugin.name && !plugin.source.startsWith("market:");
const isGitHubPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  isCustomPluginSource(plugin) && GITHUB_PLUGIN_SOURCE.test(plugin.source);
const isLocalFolderPluginSource = (plugin: Pick<Installed, "name" | "source" | "builtIn" | "dev">) =>
  isCustomPluginSource(plugin) && !GITHUB_PLUGIN_SOURCE.test(plugin.source);

export function withOfficialAlternatives(installed: Installed[], market: Indexed[]): Installed[] {
  const byId = new Map(market.map((item) => [item.id.toLowerCase(), item]));
  return installed.map((plugin) => {
    const officialAlternative = isLocalFolderPluginSource(plugin) && byId.get(`ohmygame/${plugin.name}`);
    return officialAlternative ? { ...plugin, officialAlternative } : plugin;
  });
}

function confirmExternalPluginStudio(
  confirm: ReturnType<typeof useConfirm>[0],
  name: string,
  action: "fork" | "adopt",
): Promise<boolean> {
  return confirm({
    title: t(action === "fork" ? "plugins.copyToStudioTitle" : "plugins.moveToStudioTitle", { name }),
    description: t(action === "fork" ? "plugins.copyToStudioHint" : "plugins.moveToStudioHint"),
    confirmLabel: t(action === "fork" ? "plugins.copyToStudioAction" : "plugins.moveToStudioAction"),
  });
}

async function openPluginInStudio(name: string, action: "fork" | "adopt", toast: ReturnType<typeof useToast>): Promise<void> {
  const result = await engine.run("plugin_studio", { source: name, action });
  const data = result.data as { projectName: string; linked?: boolean };
  await refreshProjects();
  if (action === "adopt" && data.linked === false) {
    toast({ title: t("plugins.studioPartialLink"), tone: "info" });
  }
  navigate(projectPath({ name: data.projectName }));
}

/** Accurate lifecycle summary for a Plugin Studio row in Plugins › Mine (`global`, `disabled`, `studio`, or `unlinked`). */
function pluginStudioLifecycleText(
  linked: Pick<Installed, "disabled"> | undefined,
  info: Pick<NonNullable<Project["pluginInfo"]>, "linkScope" | "disabled"> | undefined,
): string {
  const state = classifyPluginStudioLifecycle(linked, info);
  return state === "global"
    ? t("plugins.scopeGlobalActive")
    : state === "disabled"
      ? t("plugins.disabled")
      : state === "unlinked"
        ? t("plugins.unlinked")
        : t("plugins.scopeStudioOnly");
}

function PluginRowSkeleton() {
  return (
    <div className="plugins-row plugins-row-skeleton">
      <Skeleton width={48} height={48} radius={12} />
      <span className="plugins-row-body">
        <Skeleton width="42%" height={15} />
        <Skeleton width="86%" height={13} />
      </span>
      <Skeleton width={60} height={28} radius={999} />
    </div>
  );
}

function InstalledSplitSkeleton({ dirWidth, narrow }: { dirWidth: number; narrow: boolean }) {
  return (
    <div className="plugins-installed-split" data-compact={narrow || undefined} style={{ "--plugins-dir-width": `${dirWidth}px` } as CSSProperties} aria-busy="true" aria-label={t("common.loading")}>
      <aside className="plugins-dir" aria-hidden="true">
        <div className="plugins-dir-group">
          <div className="plugins-dir-group-head">
            <Skeleton width={56} height={12} />
          </div>
          <ul className="plugins-dir-list">
            {Array.from({ length: 4 }, (_, index) => (
              <li key={index} className="plugins-dir-row plugins-dir-row-skeleton">
                <div className="plugins-dir-open">
                  <Skeleton width={36} height={36} radius={9} />
                  <span className="plugins-dir-body">
                    <Skeleton width="48%" height={13} />
                    <Skeleton width="82%" height={11} />
                  </span>
                </div>
                <div className="plugins-dir-controls">
                  <Skeleton width={28} height={16} radius={999} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      </aside>
      {!narrow ? <div className="plugins-split-resizer" aria-hidden="true" /> : null}
      {!narrow ? (
        <section className="plugins-reader" aria-hidden="true">
          <div className="plugins-reader-scroll">
            <div className="plugin-page">
              <div className="plugin-head">
                <Skeleton width={48} height={48} radius={12} />
                <div className="plugin-head-copy plugins-skeleton-copy">
                  <Skeleton width="28%" height={22} />
                  <Skeleton width="72%" height={14} />
                </div>
              </div>
              <Skeleton width="100%" height={1} />
              <div className="plugin-layout-m2">
                <div className="plugin-main">
                  <Skeleton width="92%" height={14} />
                  <Skeleton width="84%" height={14} />
                  <Skeleton width="56%" height={14} />
                </div>
                <div className="plugin-side-rail">
                  <Skeleton width="40%" height={12} />
                  <Skeleton width="85%" height={13} />
                  <Skeleton width="70%" height={13} />
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}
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
  const [historyStack, setHistoryStack] = useState<Viewing[]>([]);
  const [builtInExpanded, setBuiltInExpanded] = useState<boolean>();
  const builtInListId = useId();
  const [togglingPlugin, setTogglingPlugin] = useState<string>();
  const [installingPlugin, setInstallingPlugin] = useState<string>();
  const [installReview, setInstallReview] = useState<{ plugin: Available; preview?: Preview; source: string }>();
  const [pendingAction, setPendingAction] = useState<{ kind: "open" | "install"; name: string } | undefined>(() => {
    const params = new URLSearchParams(location.search);
    const install = params.get("install");
    if (install) return { kind: "install", name: install };
    const open = params.get("open");
    return open ? { kind: "open", name: open } : undefined;
  });
  const [updatingPlugin, setUpdatingPlugin] = useState<string>();
  const [updatingAll, setUpdatingAll] = useState(false);
  const [resizingDir, setResizingDir] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const listSeq = useRef(0);
  const marketSeq = useRef(0);
  const latestListRef = useRef<{ plugins: Installed[]; available?: Available[] } | undefined>(undefined);
  const latestMarketRef = useRef<Indexed[]>(kept<Indexed[]>("plugins:market:items") ?? []);
  const narrow = useSyncExternalStore(subscribeSplitNarrow, () => typeof matchMedia === "function" && matchMedia(SPLIT_NARROW).matches);
  const keptDirWidth = Number(useWindowChoice(DIR_WIDTH_KEY));
  const [dirWidth, setDirWidth] = useState(() => (keptDirWidth ? clampDirWidth(keptDirWidth) : DIR_WIDTH_DEFAULT));
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const alerts = useProjectAlerts();
  const local = useCanManageHost();

  const saveDirWidth = useCallback((width: number) => {
    const clamped = clampDirWidth(width);
    setDirWidth(clamped);
    keepWindowChoice(DIR_WIDTH_KEY, clamped === DIR_WIDTH_DEFAULT ? null : String(clamped));
  }, []);

  const startDirResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || narrow) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = dirWidth;
    let latest = startWidth;
    setResizingDir(true);
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampDirWidth(startWidth + (moveEvent.clientX - startX));
      splitRef.current?.style.setProperty("--plugins-dir-width", `${latest}px`);
    };
    const onEnd = (endEvent: PointerEvent) => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      if (handle.hasPointerCapture(endEvent.pointerId)) handle.releasePointerCapture(endEvent.pointerId);
      setResizingDir(false);
      saveDirWidth(latest);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  };

  const load = useCallback(async (refreshMarket = false) => {
    const myListSeq = ++listSeq.current;
    const myMarketSeq = refreshMarket ? ++marketSeq.current : marketSeq.current;
    const applyCombined = (data: { plugins: Installed[]; available?: Available[] }, marketPlugins: Indexed[]) => {
      const names = new Set(data.plugins.map((plugin) => plugin.name));
      const indexed = marketPlugins.filter((plugin) => !names.has(plugin.name)).map(fromIndex);
      setPlugins(keep("plugins", withOfficialAlternatives(data.plugins, marketPlugins)));
      setAvailable(keep("plugins:available", [...(data.available ?? []), ...indexed]));
    };
    const applyMarketResult = (
      marketResult: { ok: true; data: { plugins?: Indexed[]; featured?: string[]; saved?: boolean } } | { ok: false; error: string },
    ) => {
      const marketPlugins = marketResult.ok ? (marketResult.data.plugins ?? []) : [];
      latestMarketRef.current = keep("plugins:market:items", marketPlugins);
      const stars: Record<string, number> = {};
      const repos: Record<string, string> = {};
      for (const item of marketPlugins) {
        if (typeof item.stars === "number") {
          stars[item.id] = item.stars;
          stars[item.name] = item.stars;
        }
        if (item.repository) {
          repos[item.id] = item.repository;
          repos[item.name] = item.repository;
        }
      }
      setMarket(
        keep("plugins:market", {
          featured: marketResult.ok ? (marketResult.data.featured ?? []) : [],
          saved: marketResult.ok ? marketResult.data.saved : undefined,
          error: marketResult.ok ? undefined : marketResult.error,
          stars,
          repos,
        }),
      );
      if (latestListRef.current) applyCombined(latestListRef.current, marketPlugins);
    };

    try {
      const fetchMarket = () =>
        engine
          .run("plugin_market", refreshMarket ? { refresh: true } : {})
          .then((result) => ({ ok: true as const, data: result.data as { plugins?: Indexed[]; featured?: string[]; saved?: boolean } }))
          .catch((cause: unknown) => ({ ok: false as const, error: failure(cause) }));
      if (refreshMarket) {
        const fresh = await fetchMarket();
        if (marketSeq.current !== myMarketSeq) return;
        const [listed, catalog] = await Promise.all([engine.run("plugin_list", { all: true }), engine.catalog()]);
        const data = listed.data as { plugins: Installed[]; available?: Available[] };
        if (listSeq.current <= myListSeq) {
          latestListRef.current = data;
          setEntries(keep("plugins:entries", new Map((catalog.entries as Entry[]).map((entry) => [entry.name, entry]))));
        }
        applyMarketResult(fresh);
        setFailed(undefined);
      } else {
        const passiveMarketSeq = ++marketSeq.current;
        const marketPromise = fetchMarket();
        const [listed, catalog] = await Promise.all([engine.run("plugin_list", { all: true }), engine.catalog()]);
        if (listSeq.current !== myListSeq) return;
        const data = listed.data as { plugins: Installed[]; available?: Available[] };
        latestListRef.current = data;
        setEntries(keep("plugins:entries", new Map((catalog.entries as Entry[]).map((entry) => [entry.name, entry]))));
        // Paint local installed + seed plugins immediately without blocking on remote market network I/O.
        applyCombined(data, latestMarketRef.current);
        setFailed(undefined);
        void marketPromise.then((marketResult) => {
          if (marketSeq.current === passiveMarketSeq) applyMarketResult(marketResult);
        });
      }
    } catch (cause) {
      if (listSeq.current === myListSeq) setFailed(failure(cause));
    }
  }, []);

  const reloadInstalled = useCallback(async () => {
    const seq = ++listSeq.current;
    try {
      const [listed, catalog] = await Promise.all([engine.run("plugin_list", { all: true }), engine.catalog()]);
      if (listSeq.current !== seq) return;
      const data = listed.data as { plugins: Installed[]; available?: Available[] };
      latestListRef.current = data;
      setEntries(keep("plugins:entries", new Map((catalog.entries as Entry[]).map((entry) => [entry.name, entry]))));
      const names = new Set(data.plugins.map((plugin) => plugin.name));
      const marketPlugins = latestMarketRef.current;
      const indexed = marketPlugins.filter((plugin) => !names.has(plugin.name)).map(fromIndex);
      setPlugins(keep("plugins", withOfficialAlternatives(data.plugins, marketPlugins)));
      setAvailable(keep("plugins:available", [...(data.available ?? []), ...indexed]));
      setFailed(undefined);
    } catch (cause) {
      if (listSeq.current === seq) setFailed(failure(cause));
    }
  }, []);

  /** Lightweight refresh for background process status changes (`process.changed`), skipping catalog & market RPCs. */
  const reloadProcessState = useCallback(async () => {
    const seq = ++listSeq.current;
    try {
      const listed = await engine.run("plugin_list", { all: true });
      if (listSeq.current !== seq) return;
      const data = listed.data as { plugins: Installed[]; available?: Available[] };
      latestListRef.current = data;
      const names = new Set(data.plugins.map((plugin) => plugin.name));
      const marketPlugins = latestMarketRef.current;
      const indexed = marketPlugins.filter((plugin) => !names.has(plugin.name)).map(fromIndex);
      setPlugins(keep("plugins", withOfficialAlternatives(data.plugins, marketPlugins)));
      setAvailable(keep("plugins:available", [...(data.available ?? []), ...indexed]));
    } catch {
      // Ignore transient poll errors on process state updates.
    }
  }, []);

  const scheduleInstalled = useCoalescedLoader(reloadInstalled);
  const scheduleProcessState = useCoalescedLoader(reloadProcessState);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  useEffect(() => void load(), [load]);
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type === "plugin.changed") {
          scheduleInstalled();
          void refreshProjects();
        } else if (event.type === "providers.changed") {
          scheduleInstalled();
        } else if (event.type === "plugin.event") {
          const kind = (event.data as { event?: string })?.event;
          if (kind === "process.changed") scheduleProcessState();
          else if (kind === "secret.changed") scheduleInstalled();
        }
      }),
    [scheduleInstalled, scheduleProcessState],
  );

  const lastSelected = useRef(selected);
  const [detailTab, setDetailTab] = useState<{ tab: "about" | "settings"; seq: number }>(() => ({
    tab: selected && new URLSearchParams(location.search).get("tab") === "settings" ? "settings" : "about",
    seq: 0,
  }));

  // Deep link `/plugins/<name>` (and `/plugins/<name>?tab=settings`) selects the plugin directly inside Installed's 2-pane split.
  useEffect(() => {
    const syncDetail = (fromPopstate: boolean) => {
      if (selected) {
        const pathPlugin = location.pathname.startsWith("/plugins/") ? decodeURIComponent(location.pathname.slice("/plugins/".length)) : undefined;
        // Ignore a `popstate` fired while navigating to a different plugin so the destination owns `?tab=settings`.
        if (pathPlugin !== selected) return;
        setTab("installed");
        setViewing(undefined);
        setHistoryStack([]);
        const wantSettings = new URLSearchParams(location.search).get("tab") === "settings";
        if (wantSettings) {
          setDetailTab((prev) => ({ tab: "settings", seq: prev.seq + 1 }));
          history.replaceState(null, "", location.pathname);
        } else if (fromPopstate || lastSelected.current !== selected) {
          setDetailTab((prev) => (prev.tab === "about" ? prev : { tab: "about", seq: prev.seq + 1 }));
        }
        lastSelected.current = selected;
        return;
      }
      if (location.pathname !== "/plugins") return;
      lastSelected.current = undefined;
      setDetailTab((prev) => (prev.tab === "about" ? prev : { tab: "about", seq: prev.seq + 1 }));
      const requested = tabFromQuery();
      if (requested) {
        setTab(requested);
        history.replaceState(null, "", location.pathname);
      }
    };
    syncDetail(false);
    const onPop = () => syncDetail(true);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [selected]);

  const closeModal = useCallback(() => {
    setViewing(undefined);
    setHistoryStack([]);
  }, []);

  const words = query.trim().toLowerCase();
  const matches = (plugin: PluginSearchable) => matchesPluginQuery(plugin, query);
  const updates = (plugins ?? []).filter((plugin) => plugin.update);
  const listed: Listed[] = ([
    ...(plugins ?? []).map((plugin): Listed => ({
      name: plugin.name,
      title: titleOf(plugin),
      icon: plugin.icon,
      description: plugin.description ? wordsIn(plugin.description) : "",
      categories: plugin.categories,
      keys: Object.keys(plugin.keys).length,
      provides: plugin.provides,
      agents: plugin.agents,
      installed: plugin,
    })),
    ...available.map((plugin): Listed => ({
      name: plugin.name,
      title: titleOf(plugin),
      icon: plugin.icon,
      description: wordsIn(plugin.description),
      categories: plugin.categories,
      keys: Object.keys(plugin.keyNotes).length,
      agents: plugin.agents,
      available: plugin,
    })),
  ]).sort((left, right) => {
    const leftStars = left.available?.stars ?? market.stars[left.name] ?? 0;
    const rightStars = right.available?.stars ?? market.stars[right.name] ?? 0;
    const leftOfficial = isOfficial(left.available?.source ?? left.installed?.source, left.name, left.installed?.builtIn, left.installed?.official) ? 0 : 1;
    const rightOfficial = isOfficial(right.available?.source ?? right.installed?.source, right.name, right.installed?.builtIn, right.installed?.official) ? 0 : 1;
    if (leftOfficial !== rightOfficial) return leftOfficial - rightOfficial;
    if (leftStars !== rightStars) return rightStars - leftStars;
    return left.title.localeCompare(right.title);
  });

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

  /** Quick-installs an available plugin directly from Discover, showing a localized permission review dialog before installing. */
  const quickInstall = async (plugin: Available) => {
    setInstallingPlugin(plugin.name);
    setFailed(undefined);
    const source = plugin.source ?? plugin.name;
    try {
      try {
        await engine.run("plugin_add", { source });
        await load();
      } catch (cause) {
        if (!(cause instanceof ConfirmRequired)) throw cause;
        const preview = cause.confirm.data as Preview | undefined;
        setInstallReview({ plugin, preview, source });
      }
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setInstallingPlugin(undefined);
    }
  };

  const openDiscoverPlugin = (plugin: Listed, initialTab?: "about" | "settings", pushHistory = false) => {
    const next: Viewing = plugin.installed
      ? { kind: "installed", name: plugin.name, initialTab }
      : { kind: "available", name: plugin.name, plugin: plugin.available! };
    if (pushHistory && viewing && viewing.name !== next.name) setHistoryStack((prev) => [...prev, viewing]);
    else if (!pushHistory) setHistoryStack([]);
    setViewing(next);
  };

  // Honor `?open=<name>` / `?install=<name>` deep links (e.g. from Home's Engines & Plugins shelf) once listed data arrives.
  useEffect(() => {
    if (!pendingAction || !plugins) return;
    const match = listed.find((each) => each.name === pendingAction.name);
    if (!match) return;
    setPendingAction(undefined);
    if (location.search) history.replaceState(null, "", location.pathname);
    if (pendingAction.kind === "install" && match.available && local) {
      void quickInstall(match.available);
    } else {
      openDiscoverPlugin(match);
    }
  });
  // Discover state & visible row order (shared by the list and the modal's prev/next buttons).
  const discoverView = (() => {
    const shown = listed.filter((row) => matches(row.installed ?? row.available ?? row) || (row.installed?.officialAlternative && matches(row.installed.officialAlternative)));
    const featuredIds = new Set(market.featured.map((id) => id.toLowerCase()));
    const isFeatured = (plugin: Listed) => {
      if (!featuredIds.size) return false;
      const source = (plugin.available?.source ?? plugin.installed?.source ?? "").replace(/^market:/, "").toLowerCase();
      return featuredIds.has(source) || featuredIds.has(plugin.name.toLowerCase());
    };
    const featuredRows = (rows = shown) => rows.filter(isFeatured);
    const hasFeatured = featuredRows(listed).length > 0;
    const inPrimaryGroup = (group: GroupId, rows = shown) => rows.filter((plugin) => primaryGroupOf(plugin) === group);
    const inGroup = (group: GroupId, rows = shown) =>
      rows.filter((plugin) => (group === "more" ? primaryGroupOf(plugin) === "more" : groupsOf(plugin).includes(group)));
    const inSection = (group: GroupId, section: string, rows = shown) =>
      inGroup(group, rows).filter((plugin) => sectionsOf(plugin, group).includes(section));
    const present = GROUPS.filter((group) => inGroup(group.id, listed).length);
    const hasMoreGroup = inPrimaryGroup("more", listed).length > 0;
    const sectionsHere = (group: GroupId) => {
      const spec = GROUPS.find((each) => each.id === group);
      return spec ? (spec.sections as readonly string[]).filter((section) => inSection(group, section, listed).length) : [];
    };
    const count = (id: Shelf) => {
      if (id === "all") return shown.length;
      if (id === "featured") return featuredRows().length;
      const [group, section] = id.split(":") as [GroupId, string | undefined];
      return (section ? inSection(group, section) : inGroup(group)).length;
    };
    const resolvedShelf: Shelf = shelf === "featured" && !hasFeatured ? "all" : shelf === "more" && !hasMoreGroup ? "all" : shelf;
    const activeShelf: Shelf = words && count(resolvedShelf) === 0 && shown.length > 0 ? "all" : resolvedShelf;
    const [picked, pickedSection] = activeShelf.split(":") as [Shelf, string | undefined];
    const blocks: { id: string; title: string; plugins: Listed[]; more?: Shelf }[] =
      picked === "all"
        ? [
            ...(hasFeatured && !words ? [{ id: "featured", title: t("plugins.groups.featured"), plugins: featuredRows(), more: "featured" as Shelf }] : []),
            ...present.map((group) => ({ id: group.id, title: groupLabel(group.id), plugins: inPrimaryGroup(group.id), more: group.id as Shelf })),
            ...(hasMoreGroup ? [{ id: "more", title: groupLabel("more"), plugins: inPrimaryGroup("more"), more: "more" as Shelf }] : []),
          ]
        : picked === "featured"
          ? [{ id: "featured", title: t("plugins.groups.featured"), plugins: featuredRows() }]
          : pickedSection
            ? [{ id: activeShelf, title: sectionLabel(picked as GroupId, pickedSection), plugins: inSection(picked as GroupId, pickedSection) }]
            : sectionsHere(picked as GroupId).length > 1
              ? [
                  ...sectionsHere(picked as GroupId).map((section) => ({
                    id: `${picked}:${section}`,
                    title: sectionLabel(picked as GroupId, section),
                    plugins: inSection(picked as GroupId, section).filter((plugin) => sectionsOf(plugin, picked as GroupId)[0] === section),
                  })),
                  { id: `${picked}:`, title: t("plugins.groups.more"), plugins: inGroup(picked as GroupId).filter((plugin) => !sectionsOf(plugin, picked as GroupId).length) },
                ]
              : [{ id: picked, title: groupLabel(picked as GroupId), plugins: inGroup(picked as GroupId) }];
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
    return { hasFeatured, hasMoreGroup, present, sectionsHere, count, activeShelf, picked, pickedSection, sections, order };
  })();

  // Installed grouped directory: Updates first, then user-added plugins, then collapsible Built-in models & agents.
  const installedView = (() => {
    const shown = (plugins ?? [])
      .filter((plugin) => matches(plugin) || Boolean(plugin.officialAlternative && matches(plugin.officialAlternative)))
      .sort((left, right) => titleOf(left).localeCompare(titleOf(right)));
    const updateList = shown.filter((plugin) => plugin.update);
    const addedList = shown.filter((plugin) => !plugin.update && !isBuiltInGroup(plugin));
    const builtInList = shown.filter((plugin) => !plugin.update && isBuiltInGroup(plugin));
    const order = [...updateList, ...addedList, ...builtInList];
    return { shown, updateList, addedList, builtInList, order };
  })();

  // Discover: clean horizontal category pills + clickable section headings + borderless 2-column store rows.
  const discover = () => {
    const { hasFeatured, hasMoreGroup, present, sectionsHere, count, picked, pickedSection, sections } = discoverView;
    const activeGroup = picked !== "all" && picked !== "featured" ? (picked as GroupId) : undefined;
    const subSections = activeGroup ? sectionsHere(activeGroup) : [];

    const catPill = (id: "all" | "featured" | GroupId, label: string) => {
      const Icon = GROUP_ICONS[id];
      const active = picked === id;
      return (
        <button key={id} type="button" className={`plugins-cat-pill${active ? " is-active" : ""}`} disabled={!count(id)} aria-pressed={active} onClick={() => setShelf(id)}>
          <Icon size="sm" aria-hidden="true" />
          <span>{label}</span>
        </button>
      );
    };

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

    const renderRowMeta = (plugin: Listed) => {
      const inst = plugin.installed;
      if (inst?.problems.length) return <span className="plugins-row-meta is-danger">{t("plugins.problem")}</span>;
      if (inst?.update) return <span className="plugins-row-meta is-accent">v{inst.version} → v{inst.update}</span>;
      if (inst && needsSetup(inst)) return <span className="plugins-row-meta is-warning">{t("plugins.needsKey")}</span>;
      if (inst?.runningProcesses) return <span className="plugins-row-meta is-success">{t("plugins.processRunningCount", { count: inst.runningProcesses })}</span>;
      if (inst?.disabled) return <span className="plugins-row-meta">{t("plugins.disabled")}</span>;
      if (inst?.officialAlternative) {
        return <span className="plugins-row-meta">{t("plugins.folderAndMarket", { local: inst.version, official: inst.officialAlternative.version })}</span>;
      }
      const source = plugin.available?.source ?? inst?.source ?? plugin.name;
      const external = !isOfficial(source, plugin.name, inst?.builtIn, inst?.official);
      if (!external) return null;
      const owner = plugin.available?.repository?.split("/")[0] ?? (source.replace(/^market:/, "").includes("/") ? source.replace(/^market:/, "").split("/")[0] : undefined);
      const stars = plugin.available?.stars ?? market.stars[source.replace(/^market:/, "")] ?? market.stars[plugin.name];
      if (!owner && typeof stars !== "number") return null;
      return (
        <span className="plugins-row-meta">
          {typeof stars === "number" ? (
            <span className="plugins-row-stars">
              <Star size="xs" aria-hidden="true" />
              {stars.toLocaleString()}
            </span>
          ) : null}
          {owner ? <span className="plugins-row-author">{owner}</span> : null}
        </span>
      );
    };

    const renderActionPill = (plugin: Listed) => {
      const inst = plugin.installed;
      const busy = installingPlugin === plugin.name || updatingPlugin === plugin.name || (updatingAll && Boolean(inst?.update));
      if (busy) {
        return (
          <button type="button" className="plugins-action-pill is-open" disabled aria-label={t("common.loading")}>
            <Spinner size="sm" />
          </button>
        );
      }
      if (inst) {
        if (local && inst.update) {
          return (
            <button type="button" className="plugins-action-pill is-update" onClick={() => void updatePlugin(inst)}>
              {t("plugins.update")}
            </button>
          );
        }
        if (local && needsSetup(inst)) {
          return (
            <button type="button" className="plugins-action-pill is-warn" onClick={() => openDiscoverPlugin(plugin, "settings")}>
              {t("plugins.configure")}
            </button>
          );
        }
        return (
          <button type="button" className="plugins-action-pill is-open" onClick={() => openDiscoverPlugin(plugin)}>
            {t("plugins.open")}
          </button>
        );
      }
      if (!local) {
        return (
          <button type="button" className="plugins-action-pill is-open" onClick={() => openDiscoverPlugin(plugin)}>
            {t("plugins.open")}
          </button>
        );
      }
      return (
        <button type="button" className="plugins-action-pill is-get" onClick={() => void quickInstall(plugin.available!)}>
          {t("plugins.install")}
        </button>
      );
    };

    const groupFilter = activeGroup && subSections.length > 1 ? activeGroup : undefined;
    const renderStoreRow = (plugin: Listed) => (
      <article key={plugin.available?.source ?? plugin.name} className="plugins-row">
        <button className="plugins-row-main" type="button" onClick={() => openDiscoverPlugin(plugin)}>
          <PluginTile slug={plugin.name} name={plugin.title} icon={plugin.icon} />
          <span className="plugins-row-body">
            <span className="plugins-row-name">{plugin.title}</span>
            <span className="plugins-row-desc">{plugin.description}</span>
            {renderRowMeta(plugin)}
          </span>
        </button>
        <div className="plugins-row-action">{renderActionPill(plugin)}</div>
      </article>
    );

    return (
      <div className="plugins-discover">
        <nav className="plugins-cats" aria-label={t("plugins.categoriesLabel")}>
          {catPill("all", t("plugins.groups.all"))}
          {hasFeatured ? catPill("featured", t("plugins.groups.featured")) : null}
          {present.map((group) => catPill(group.id, groupLabel(group.id)))}
          {hasMoreGroup ? catPill("more", groupLabel("more")) : null}
        </nav>
        {marketNotice}
        {sections.length ? (
          groupFilter ? (
            <div className="plugins-group-view">
              <div className="plugins-group-bar">
                <h2 className="plugins-section-title">{groupLabel(groupFilter)}</h2>
                <SegmentedControl
                  size="sm"
                  label={groupLabel(groupFilter)}
                  value={pickedSection ?? ""}
                  onChange={(next) => setShelf(next ? `${groupFilter}:${next}` : groupFilter)}
                  options={[
                    { value: "", label: t("plugins.groups.all") },
                    ...subSections.map((section) => ({
                      value: section,
                      label: sectionLabel(groupFilter, section),
                      disabled: !count(`${groupFilter}:${section}`),
                    })),
                  ]}
                />
              </div>
              <div className="plugins-sections-stack">
                {sections.map((block) => (
                  <section key={block.id} className="plugins-section" aria-label={block.title}>
                    {!pickedSection && sections.length > 1 ? <h3 className="plugins-subsection-title">{block.title}</h3> : null}
                    <div className="plugins-store-list">{block.plugins.map(renderStoreRow)}</div>
                  </section>
                ))}
              </div>
            </div>
          ) : (
            <div className="plugins-sections-stack">
              {sections.map((block) => {
                const items = picked === "all" && !words ? block.plugins.slice(0, SHELF) : block.plugins;
                const hasMore = Boolean(block.more && items.length < count(block.more));
                return (
                  <section key={block.id} className="plugins-section" aria-label={block.title}>
                    {hasMore ? (
                      <button type="button" className="plugins-section-link" onClick={() => setShelf(block.more!)}>
                        <span>{block.title}</span>
                        <ChevronRight size="sm" aria-hidden="true" />
                      </button>
                    ) : (
                      <h2 className="plugins-section-title">{block.title}</h2>
                    )}
                    <div className="plugins-store-list">{items.map(renderStoreRow)}</div>
                  </section>
                );
              })}
            </div>
          )
        ) : (
          <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} />
        )}
      </div>
    );
  };

  const repositoryOf = (plugin: Installed): string | undefined => {
    if (plugin.source.startsWith("market:")) {
      const marketId = plugin.source.slice("market:".length);
      return market.repos?.[marketId] ?? market.repos?.[plugin.name];
    }
    if (isGitHubPluginSource(plugin)) return plugin.source.split("@")[0];
    return undefined;
  };

  // Installed: refined 2-pane split (resizable directory rail with Updates, Added, and collapsible Built-ins + shared 2-column detail/settings pane).
  const installed = () => {
    const { shown, updateList, addedList, builtInList, order } = installedView;
    if (!plugins?.length) {
      return <Empty fill art={<GameIcon name="puzzle-01" tone="neutral" size={40} />} title={t("plugins.noneInstalled")} action={<Button onClick={() => setTab("discover")}>{t("plugins.discoverTab")}</Button>} />;
    }
    if (!shown.length) return <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} />;

    const open = (selected ? shown.find((plugin) => plugin.name === selected) : undefined) ?? (narrow ? undefined : order[0]);
    const openInBuiltIn = Boolean(open && builtInList.some((plugin) => plugin.name === open.name));
    const showBuiltIns = Boolean(words) || (builtInExpanded ?? (openInBuiltIn || (addedList.length === 0 && updateList.length === 0)));

    const renderInstalledRow = (plugin: Installed) => {
      const busy = updatingPlugin === plugin.name || (updatingAll && Boolean(plugin.update));
      const active = open?.name === plugin.name;
      const showRowUpdate = local && Boolean(plugin.update);
      return (
        <li key={plugin.name} className={`plugins-dir-row${plugin.disabled ? " is-disabled" : ""}`}>
          <button
            type="button"
            className="plugins-dir-open"
            aria-current={active ? "true" : undefined}
            onClick={() => {
              if (selected !== plugin.name) navigate(`/plugins/${encodeURIComponent(plugin.name)}`);
            }}
          >
            <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} />
            <span className="plugins-dir-body">
              <span className="plugins-dir-title">
                <span className="plugins-dir-name">{titleOf(plugin)}</span>
                {plugin.problems.length ? (
                  <span className="plugins-status-pill is-danger">{t("plugins.problem")}</span>
                ) : !plugin.update && plugin.runningProcesses ? (
                  <span className="plugins-status-pill is-success">{t("plugins.processRunningCount", { count: plugin.runningProcesses })}</span>
                ) : !plugin.update && plugin.disabled && !local ? (
                  <span className="plugins-status-pill">{t("plugins.disabled")}</span>
                ) : null}
              </span>
              {plugin.update ? (
                <span className="plugins-dir-desc is-accent">v{plugin.version} → v{plugin.update}</span>
              ) : plugin.officialAlternative ? (
                <span className="plugins-dir-desc">{t("plugins.folderAndMarket", { local: plugin.version, official: plugin.officialAlternative.version })}</span>
              ) : plugin.description ? (
                <span className="plugins-dir-desc">{wordsIn(plugin.description)}</span>
              ) : null}
            </span>
          </button>
          <div className="plugins-dir-controls">
            {showRowUpdate ? (
              <button type="button" className="plugins-action-pill is-update" disabled={busy || updatingAll} onClick={() => void updatePlugin(plugin)}>
                {busy ? <Spinner size="sm" /> : t("plugins.update")}
              </button>
            ) : local && !plugin.builtIn ? (
              <Switch
                size="sm"
                checked={!plugin.disabled}
                disabled={togglingPlugin === plugin.name}
                label={t("plugins.enableLabel", { name: titleOf(plugin) })}
                onChange={(on) => void togglePlugin(plugin.name, on)}
              />
            ) : null}
          </div>
        </li>
      );
    };

    const openHasRowSwitch = Boolean(open && local && !open.builtIn && !open.update && (!openInBuiltIn || showBuiltIns));

    return (
      <div
        ref={splitRef}
        className={`plugins-installed-split${resizingDir ? " is-resizing" : ""}`}
        data-compact={narrow || undefined}
        style={{ "--plugins-dir-width": `${dirWidth}px` } as CSSProperties}
      >
        <aside className="plugins-dir" aria-label={t("plugins.installedTab")} hidden={narrow && !!open}>
          {updateList.length > 0 ? (
            <section className="plugins-dir-group" aria-label={t("plugins.groupUpdates")}>
              <div className="plugins-dir-group-head">
                <h2>{t("plugins.groupUpdates")}</h2>
                {updateList.length > 1 && !words && local ? (
                  <Button size="sm" variant="ghost" disabled={updatingAll} icon={updatingAll ? <Spinner size="xs" /> : <RefreshCw size="xs" />} onClick={() => void updateAll()}>
                    {t("plugins.updateAll")}
                  </Button>
                ) : null}
              </div>
              <ul className="plugins-dir-list">{updateList.map(renderInstalledRow)}</ul>
            </section>
          ) : null}

          {addedList.length > 0 ? (
            <section className="plugins-dir-group" aria-label={t("plugins.installedAdded")}>
              <div className="plugins-dir-group-head">
                <h2>{t("plugins.installedAdded")}</h2>
              </div>
              <ul className="plugins-dir-list">{addedList.map(renderInstalledRow)}</ul>
            </section>
          ) : null}

          {builtInList.length > 0 ? (
            <section className="plugins-dir-group" aria-label={t("plugins.installedBuiltIn")}>
              <div className="plugins-dir-group-head">
                <button
                  type="button"
                  className="plugins-collapse-toggle"
                  aria-expanded={showBuiltIns}
                  aria-controls={builtInListId}
                  onClick={() => setBuiltInExpanded(!showBuiltIns)}
                >
                  {showBuiltIns ? <ChevronDown size="sm" aria-hidden="true" /> : <ChevronRight size="sm" aria-hidden="true" />}
                  <span>{t("plugins.installedBuiltIn")}</span>
                  <span className="plugins-dir-count">{builtInList.length}</span>
                </button>
              </div>
              {showBuiltIns ? (
                <ul id={builtInListId} className="plugins-dir-list">
                  {builtInList.map(renderInstalledRow)}
                </ul>
              ) : null}
            </section>
          ) : null}
        </aside>
        {!narrow ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("plugins.resizeList")}
            aria-valuemin={DIR_WIDTH_MIN}
            aria-valuemax={DIR_WIDTH_MAX}
            aria-valuenow={dirWidth}
            tabIndex={0}
            className="plugins-split-resizer"
            onPointerDown={startDirResize}
            onDoubleClick={() => saveDirWidth(DIR_WIDTH_DEFAULT)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                saveDirWidth(dirWidth - 16);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                saveDirWidth(dirWidth + 16);
              } else if (event.key === "Home") {
                event.preventDefault();
                saveDirWidth(DIR_WIDTH_DEFAULT);
              }
            }}
          />
        ) : null}
        <section className="plugins-reader" aria-label={t("plugins.detail")} hidden={!open}>
          {narrow && open ? (
            <div className="plugins-reader-narrow-back">
              <IconButton size="sm" label={t("plugins.installedTab")} onClick={() => navigate("/plugins")}>
                <ChevronLeft size="md" />
              </IconButton>
            </div>
          ) : null}
          {open ? (
            <div className="plugins-reader-scroll">
              <PluginPage
                key={open.name}
                plugin={open}
                entries={open.entries.flatMap((name) => entries.get(name) ?? [])}
                projects={projects ?? []}
                stars={market.stars[open.source.replace(/^market:/, "")] ?? market.stars[open.name]}
                repository={repositoryOf(open)}
                local={local}
                initialTab={selected === open.name ? detailTab.tab : "about"}
                initialTabSeq={selected === open.name ? detailTab.seq : 0}
                toggleIn={narrow ? "header" : openHasRowSwitch ? undefined : "rail"}
                toggling={togglingPlugin === open.name}
                onToggle={(enabled) => togglePlugin(open.name, enabled)}
                onChanged={() => load()}
                onRemoved={() => {
                  if (selected) navigate("/plugins");
                }}
              />
            </div>
          ) : null}
        </section>
      </div>
    );
  };

  // Mine: two clear sections — managed Plugin Studios and externally dev-linked folders, aligned with Skills › Mine.
  const [creating, setCreating] = useState(false);
  const [externalBusy, setExternalBusy] = useState<string>();
  const pluginStudios = (projects ?? []).filter((project) => projectKind(project) === "plugin" && !project.missing);
  const mineActivity = aggregateRunStatus(alerts, pluginStudios.map((project) => project.root));
  const create = async () => {
    setCreating(true);
    try {
      await startProject("plugin", projects ?? []);
    } catch (cause) {
      setFailed(failure(cause));
      setCreating(false);
    }
  };
  const openExternalFolder = async (plugin: Installed) => {
    setFailed(undefined);
    try {
      await engine.run("plugin_open", { name: plugin.name });
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const transferExternalPlugin = async (plugin: Installed, action: "fork" | "adopt") => {
    if (!(await confirmExternalPluginStudio(confirm, titleOf(plugin), action))) return;
    setExternalBusy(plugin.name);
    setFailed(undefined);
    try {
      await openPluginInStudio(plugin.name, action, toast);
    } catch (cause) {
      setFailed(failure(cause));
      setExternalBusy(undefined);
    }
  };
  const unlinkExternalPlugin = async (plugin: Installed) => {
    const confirmed = await confirm({
      title: t("plugins.unlinkTitle", { name: titleOf(plugin) }),
      description: t("plugins.unlinkHint"),
      confirmLabel: t("plugins.unlink"),
      danger: true,
    });
    if (!confirmed) return;
    setExternalBusy(plugin.name);
    setFailed(undefined);
    try {
      await engine.run("plugin_remove", { name: plugin.name, keepData: true }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setExternalBusy(undefined);
    }
  };

  const mine = () => {
    const linkedTo = (project: Project) => plugins?.find((plugin) => plugin.dev && within(project.root, plugin.source) !== undefined);
    const studioRows = pluginStudios
      .map((project) => {
        const plugin = linkedTo(project);
        const info = project.pluginInfo;
        const title = plugin ? pluginTitle(plugin) : projectDisplayName(project);
        const slug = plugin?.name ?? info?.name ?? project.name;
        const icon = plugin?.icon ?? info?.icon;
        const about = plugin?.description ? wordsIn(plugin.description) : info?.description ? wordsIn(info.description) : t("plugins.pluginProject");
        const lifecycle = pluginStudioLifecycleText(plugin, info);
        return {
          key: project.root,
          slug,
          title,
          icon,
          about,
          lifecycle,
          runStatus: projectRunStatus(alerts, project.root),
          href: projectPath(project),
          searchable: { name: `${slug} ${title} ${project.name}`, displayName: plugin?.displayName ?? info?.displayName, description: plugin?.description ?? info?.description ?? about },
        };
      })
      .filter((row) => matches(row.searchable));

    const externalDevRows = (plugins ?? [])
      .filter((plugin) => plugin.dev && !pluginStudios.some((project) => linkedTo(project) === plugin))
      .map((plugin) => ({
        key: plugin.name,
        plugin,
        slug: plugin.name,
        title: titleOf(plugin),
        icon: plugin.icon,
        about: plugin.description ? wordsIn(plugin.description) : t("plugins.inDevelopment"),
        lifecycle: plugin.disabled ? t("plugins.disabled") : t("plugins.scopeGlobalActive"),
        sourcePath: plugin.source ? shortFolderPath(plugin.source) : undefined,
        detailHref: `/plugins/${encodeURIComponent(plugin.name)}`,
      }))
      .filter((row) => matches(row.plugin));

    if (!studioRows.length && !externalDevRows.length) {
      return words ? (
        <Empty fill icon={<Search size="md" />} title={t("plugins.noMatch")} />
      ) : (
        <Empty
          fill
          art={<GameIcon name="puzzle-01" tone="neutral" size={40} />}
          title={t("plugins.noneMine")}
          description={t("plugins.studioBannerDescription")}
          action={
            local ? (
              <Button variant="primary" icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating} onClick={() => void create()}>
                {t("plugins.createWithAi")}
              </Button>
            ) : undefined
          }
        />
      );
    }
    return (
      <div className="plugins-mine">
        {studioRows.length || !words ? (
          <section className="plugins-section" aria-label={t("plugins.mineStudios")}>
            <div className="plugins-group-bar">
              <h2 className="plugins-section-title">{t("plugins.mineStudios")}</h2>
              {local ? (
                <Button size="sm" variant="secondary" icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating} onClick={() => void create()}>
                  {t("plugins.createWithAi")}
                </Button>
              ) : null}
            </div>
            {studioRows.length ? (
              <div className="plugins-store-list">
                {studioRows.map((row) => (
                  <article key={row.key} className="plugins-row">
                    <a className="plugins-row-main" href={row.href} onClick={(event) => follow(event, row.href)}>
                      <PluginTile slug={row.slug} name={row.title} icon={row.icon} />
                      <span className="plugins-row-body">
                        <span className="plugins-row-name">{row.title}</span>
                        <span className="plugins-row-desc">{row.about}</span>
                        <span className="plugins-row-meta">
                          {row.runStatus ? (
                            <>
                              <StudioRunActivity status={row.runStatus} />
                              <span className="mine-meta-sep" aria-hidden="true">·</span>
                            </>
                          ) : null}
                          <span className="mine-meta-text">{row.lifecycle}</span>
                        </span>
                      </span>
                    </a>
                    <div className="plugins-row-action">
                      <button type="button" className="plugins-action-pill is-open" onClick={() => navigate(row.href)}>
                        {t("plugins.open")}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {externalDevRows.length ? (
          <section className="plugins-section" aria-label={t("plugins.mineLinked")}>
            <div className="plugins-group-bar">
              <h2 className="plugins-section-title">{t("plugins.mineLinked")}</h2>
            </div>
            <div className="plugins-store-list">
              {externalDevRows.map((row) => {
                const busy = externalBusy === row.plugin.name;
                return (
                  <article key={row.key} className="plugins-row">
                    <a className="plugins-row-main" href={row.detailHref} onClick={(event) => followFromMine(row.detailHref, event)}>
                      <PluginTile slug={row.slug} name={row.title} icon={row.icon} />
                      <span className="plugins-row-body">
                        <span className="plugins-row-name">{row.title}</span>
                        <span className="plugins-row-desc">{row.about}</span>
                        <span className="plugins-row-meta">
                          <span className="mine-meta-text">{row.lifecycle}</span>
                          {row.sourcePath ? (
                            <>
                              <span className="mine-meta-sep" aria-hidden="true">·</span>
                              <span className="mine-meta-path" title={row.plugin.source}>
                                {row.sourcePath}
                              </span>
                            </>
                          ) : null}
                        </span>
                      </span>
                    </a>
                    <div className="plugins-row-action">
                      <button type="button" className="plugins-action-pill is-open" disabled={busy} onClick={() => followFromMine(row.detailHref)}>
                        {t("plugins.view")}
                      </button>
                      {local ? (
                        <DropdownMenu
                          placement="bottom-end"
                          items={[
                            { label: t("plugins.openFolder"), icon: <FolderOpen size="sm" />, disabled: busy, onSelect: () => void openExternalFolder(row.plugin) },
                            { label: t("plugins.copyToStudio"), icon: <Copy size="sm" />, disabled: busy, onSelect: () => void transferExternalPlugin(row.plugin, "fork") },
                            { label: t("plugins.moveToStudio"), icon: <ArrowLeftRight size="sm" />, disabled: busy, onSelect: () => void transferExternalPlugin(row.plugin, "adopt") },
                            "separator",
                            { label: t("plugins.unlink"), icon: <Trash2 size="sm" />, danger: true, disabled: busy, onSelect: () => void unlinkExternalPlugin(row.plugin) },
                          ]}
                          trigger={(props) => (
                            <IconButton {...props} size="sm" label={t("plugins.more", { name: row.title })} disabled={busy}>
                              {busy ? <Spinner size="xs" /> : <MoreHorizontal size="md" />}
                            </IconButton>
                          )}
                        />
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    );
  };

  // Resolve current modal plugin, prev/next stepping, breadcrumb, and Discover-only related plugins.
  const modalElement = (() => {
    if (!viewing) return null;
    const prevInHistory = historyStack[historyStack.length - 1];
    const popHistory = () => {
      if (!prevInHistory) return;
      setHistoryStack((prev) => prev.slice(0, -1));
      setViewing(prevInHistory);
    };
    const prevHistoryTitle = prevInHistory
      ? (() => {
          const foundInstalled = plugins?.find((p) => p.name === prevInHistory.name);
          if (foundInstalled) return titleOf(foundInstalled);
          if (prevInHistory.plugin) return titleOf(prevInHistory.plugin);
          return prevInHistory.name;
        })()
      : undefined;

    const currentInstalled = plugins?.find((p) => p.name === viewing.name);
    const currentAvailable = !currentInstalled ? (viewing.plugin ?? available.find((p) => p.name === viewing.name)) : undefined;
    if (!currentInstalled && !currentAvailable) return null;

    const facts: Facts = currentInstalled
      ? { categories: currentInstalled.categories, keys: Object.keys(currentInstalled.keys).length, provides: currentInstalled.provides, agents: currentInstalled.agents }
      : { categories: currentAvailable!.categories, keys: Object.keys(currentAvailable!.keyNotes).length, agents: currentAvailable!.agents };
    const currentGroup = primaryGroupOf(facts);

    const headerLeft = (
      <div className="discover-dialog-crumb">
        {prevHistoryTitle ? (
          <button type="button" className="discover-dialog-back" onClick={popHistory}>
            <ChevronLeft size="xs" aria-hidden="true" />
            <span>{t("plugins.backToPlugin", { name: prevHistoryTitle })}</span>
          </button>
        ) : null}
        <span>{groupLabel(currentGroup)}</span>
      </div>
    );

    const stepOrder = discoverView.order;
    const idx = stepOrder.findIndex((each) => each.name === viewing.name);
    const hasNav = stepOrder.length > 1 && idx >= 0;
    const stepTo = (targetIndex: number) => {
      const target = stepOrder[targetIndex];
      if (!target) return;
      setHistoryStack([]);
      setViewing(target.installed ? { kind: "installed", name: target.name } : { kind: "available", name: target.name, plugin: target.available! });
    };
    const onPrev = idx > 0 ? () => stepTo(idx - 1) : undefined;
    const onNext = idx >= 0 && idx < stepOrder.length - 1 ? () => stepTo(idx + 1) : undefined;

    const related = rankRelatedPlugins({ ...facts, name: viewing.name }, listed, 3);

    if (currentAvailable) {
      return (
        <AvailableDialog
          plugin={currentAvailable}
          local={local}
          headerLeft={headerLeft}
          hasNav={hasNav}
          onPrev={onPrev}
          onNext={onNext}
          related={related}
          onOpenRelated={(item) => openDiscoverPlugin(item, undefined, true)}
          onClose={closeModal}
          onAdded={async (name) => {
            await load();
            setViewing({ kind: "installed", name });
          }}
        />
      );
    }

    return (
      <ModalPanel label={titleOf(currentInstalled!)} headerLeft={headerLeft} hasNav={hasNav} onPrev={onPrev} onNext={onNext} onClose={closeModal}>
        <PluginPage
          key={`${currentInstalled!.name}:${viewing.initialTab ?? "about"}`}
          plugin={currentInstalled!}
          entries={currentInstalled!.entries.flatMap((name) => entries.get(name) ?? [])}
          projects={projects ?? []}
          stars={market.stars[currentInstalled!.source.replace(/^market:/, "")] ?? market.stars[currentInstalled!.name]}
          repository={repositoryOf(currentInstalled!)}
          local={local}
          initialTab={viewing.initialTab}
          toggleIn="rail"
          toggling={togglingPlugin === currentInstalled!.name}
          onToggle={(enabled) => togglePlugin(currentInstalled!.name, enabled)}
          related={related}
          onOpenRelated={(item) => openDiscoverPlugin(item, undefined, true)}
          onChanged={() => load()}
          onRemoved={closeModal}
        />
      </ModalPanel>
    );
  })();

  const split = tab === "installed" && ((!plugins && !failed) || Boolean(plugins?.length && installedView.shown.length));

  return (
    <>
      <section className={`plugins-page page-wide${split ? " is-split" : ""}`}>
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
                if (selected) navigate("/plugins");
              }}
              tabs={[
                { value: "discover", label: t("plugins.discoverTab") },
                { value: "installed", label: t("plugins.installedTab"), attention: updates.length ? t("plugins.updatesAvailable") : undefined },
                {
                  value: "mine",
                  label: t("plugins.mineTab"),
                  attention: mineActivity ? t(`projectCard.${mineActivity}`) : undefined,
                  attentionTone: studioAttentionTone(mineActivity),
                },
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
            ) : tab === "installed" ? (
              <InstalledSplitSkeleton dirWidth={dirWidth} narrow={narrow} />
            ) : (
              <div className="plugins-discover" aria-busy="true" aria-label={t("common.loading")}>
                {tab === "discover" ? (
                  <div className="plugins-cats" aria-hidden="true">
                    {[62, 86, 82, 92, 74, 70].map((width, index) => (
                      <Skeleton key={index} width={width} height={30} radius={999} />
                    ))}
                  </div>
                ) : null}
                <div className="plugins-store-list" aria-hidden="true">
                  {Array.from({ length: 8 }, (_, index) => (
                    <PluginRowSkeleton key={index} />
                  ))}
                </div>
              </div>
            )
          ) : tab === "discover" ? (
            discover()
          ) : tab === "mine" ? (
            mine()
          ) : (
            installed()
          )}
        </div>
      </section>
      {modalElement}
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
      {installReview ? (
        <InstallReviewDialog
          plugin={installReview.plugin}
          preview={installReview.preview}
          source={installReview.source}
          onClose={() => setInstallReview(undefined)}
          onInstalled={async () => {
            setInstallReview(undefined);
            await load();
          }}
        />
      ) : null}
      {sourcesOpen ? <PluginSourcesDialog onClose={() => setSourcesOpen(false)} onSaved={refresh} /> : null}
      {confirmDialog}
    </>
  );
}

/** Related plugins strip shown at the bottom of Discover detail modals. */
function RelatedPlugins({ items, onOpen }: { items: Listed[]; onOpen: (item: Listed) => void }) {
  if (!items.length) return null;
  return (
    <section className="plugin-related" aria-label={t("plugins.related")}>
      <h3>{t("plugins.related")}</h3>
      <div className="plugin-related-grid">
        {items.map((item) => (
          <button key={item.name} type="button" className="plugin-related-card" onClick={() => onOpen(item)}>
            <PluginTile slug={item.name} name={item.title} icon={item.icon} />
            <span className="plugin-related-copy">
              <span className="plugin-related-name">{item.title}</span>
              <span className="plugin-related-desc">{item.description}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** What a plugin adds: commands, templates, panels, Skills, and agents. */
function AddsList({
  entries,
  templates,
  pages,
  skills,
  agents,
  name,
  onTemplate,
  templateBusy,
  onPage,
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
  onPage?: (page: PageFact) => void;
  onSkill?: (skill: string) => void;
  openAgent?: boolean;
}) {
  const allPaid = entries.length > 1 && entries.every((entry) => entry.risk === "paid");
  const rows: [string, ReactNode][] = [
    ...(templates?.length
      ? [
          [
            t("plugins.addsTemplate"),
            <div key="templates" className="plugin-adds-chips">
              {templates.map((template) =>
                onTemplate ? (
                  <Button key={template.name} size="sm" variant="secondary" className="plugin-adds-template" disabled={templateBusy !== undefined} icon={templateBusy === template.name ? <Spinner size="xs" /> : <Play size="xs" />} onClick={() => onTemplate(template.name)}>
                    {wordsIn(template.title)}
                  </Button>
                ) : (
                  <span key={template.name} className="plugin-adds-chip">
                    {wordsIn(template.title)}
                  </span>
                ),
              )}
            </div>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(pages?.length
      ? [
          [
            t("plugins.addsPanel"),
            <div key="pages" className="plugin-adds-chips">
              {pages.map((page) => {
                const clickable = Boolean(onPage && (page.place === "settings" || page.place === "sidebar"));
                return clickable ? (
                  <button key={page.id} type="button" className="plugin-skill-chip" onClick={() => onPage!(page)}>
                    <span>{page.title ? wordsIn(page.title) : name}</span>
                    <span className="plugin-mark-quiet">{t(`plugins.place.${page.place}`)}</span>
                    <ChevronRight size="xs" aria-hidden="true" />
                  </button>
                ) : (
                  <span key={page.id} className="plugin-adds-chip">
                    {page.title ? wordsIn(page.title) : name}
                    <span className="plugin-mark-quiet">{t(`plugins.place.${page.place}`)}</span>
                  </span>
                );
              })}
            </div>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(skills?.length
      ? [
          [
            t("plugins.addsSkill"),
            <div key="skills" className="plugin-adds-chips">
              {skills.map((skill) =>
                onSkill ? (
                  <button key={skill} type="button" className="plugin-skill-chip" onClick={() => onSkill(skill)}>
                    <code>{skill}</code>
                    <ChevronRight size="xs" aria-hidden="true" />
                  </button>
                ) : (
                  <code key={skill} className="plugin-adds-code">
                    {skill}
                  </code>
                ),
              )}
            </div>,
          ] as [string, ReactNode],
        ]
      : []),
    ...(entries.length
      ? [
          [
            t("plugins.addsCommand"),
            <div key="commands" className="plugin-adds-chips">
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
                  <code tabIndex={0} className="plugin-adds-code">
                    {entry.command.slice(1).join(" ") || entry.command.join(" ")}
                    {entry.risk === "paid" && !allPaid ? ` · ${t("plugins.paid")}` : ""}
                  </code>
                </Tooltip>
              ))}
              {allPaid ? <span className="plugin-mark-quiet">{t("plugins.allPaid")}</span> : null}
            </div>,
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
      <div className="plugin-adds-list">
        {rows.map(([kind, items]) => (
          <div key={kind} className="plugin-adds-row">
            <span className="plugin-adds-label">{kind}</span>
            {items}
          </div>
        ))}
      </div>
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

/** Shortens long local folder paths (`…/parent/folder`) while keeping the full path in `title`. */
function shortenSourcePath(source: string): string {
  if (!source.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(source)) return source;
  const parts = source.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : source;
}

/** Borderless right hairline rail: provenance, metadata, permissions, and direct management actions. */
function InformationRail({
  source,
  repository,
  homepage,
  name,
  facts,
  version,
  stars,
  asks,
  actions,
}: {
  source: string;
  repository?: string;
  homepage?: string;
  name: string;
  facts: Facts;
  version: string;
  stars?: number;
  asks?: ReactNode;
  actions?: ReactNode;
}) {
  const shown = informationCategoriesOf(facts);
  const link = homepageLink(homepage, repository);
  const repoHref = repository ? `https://github.com/${repository}` : undefined;
  const starCount =
    typeof stars === "number" ? (
      <>
        <Star size="sm" aria-hidden="true" />
        <span>{stars.toLocaleString()}</span>
      </>
    ) : undefined;
  const displaySource = source.replace(/^market:/, "");
  const shortSource = shortenSourcePath(displaySource);
  return (
    <aside className="plugin-side-rail" aria-label={t("plugins.information")}>
      <section className="plugin-side-section">
        <h3>{t("plugins.information")}</h3>
        <dl className="plugin-props">
          <dt>{t("plugins.version")}</dt>
          <dd className="plugins-mono">v{version}</dd>
          <dt>{t("plugins.source")}</dt>
          <dd>
            {source === name ? (
              t("plugins.bundled")
            ) : repoHref ? (
              <a href={repoHref} title={repoHref} target="_blank" rel="noreferrer">
                {displaySource}
              </a>
            ) : (
              <span title={shortSource !== displaySource ? displaySource : undefined}>{shortSource}</span>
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
          {starCount ? (
            <>
              <dt>{t("plugins.stars")}</dt>
              <dd className="plugin-stars">
                {repoHref ? (
                  <a href={repoHref} title={t("plugins.starOnGithub")} target="_blank" rel="noreferrer">
                    {starCount}
                  </a>
                ) : (
                  starCount
                )}
              </dd>
            </>
          ) : null}
        </dl>
      </section>
      {asks}
      {actions ? <div className="plugin-side-actions">{actions}</div> : null}
    </aside>
  );
}

/** Installed plugin detail workspace (shared by Installed split pane and Discover modal): header, About/Settings tabs, borderless right rail on About, full width on Settings. */
function PluginPage({
  plugin,
  entries,
  projects,
  stars,
  repository,
  local,
  initialTab = "about",
  initialTabSeq = 0,
  toggleIn,
  toggling,
  onToggle,
  related = [],
  onOpenRelated,
  onChanged,
  onRemoved,
}: {
  plugin: Installed;
  entries: Entry[];
  projects: Project[];
  stars?: number;
  repository?: string;
  local: boolean;
  initialTab?: "about" | "settings";
  initialTabSeq?: number;
  toggleIn?: "header" | "rail";
  toggling: boolean;
  onToggle: (enabled: boolean) => Promise<void>;
  related?: Listed[];
  onOpenRelated?: (item: Listed) => void;
  onChanged: () => Promise<void>;
  onRemoved?: () => void;
}) {
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const [failed, setFailed] = useState<string>();
  const [templateBusy, setTemplateBusy] = useState<string>();
  const [removing, setRemoving] = useState(false);
  const [forking, setForking] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [skillPreview, setSkillPreview] = useState<string>();
  const keys = Object.keys(plugin.keys);
  const service = Boolean(plugin.provides?.length);
  const options = usesAi(plugin.uses) || Boolean(plugin.ai) || Boolean(plugin.programs?.length);
  const settingsPages = (plugin.pages ?? []).filter((page) => page.place === "settings");
  const sidebarPages = (plugin.pages ?? []).filter((page) => page.place === "sidebar");
  const settings = keys.length > 0 || Boolean(plugin.endpointsSpec) || service || options || settingsPages.length > 0;
  const [tab, setTab] = useState<"about" | "settings">(settings && initialTab === "settings" ? "settings" : "about");
  useEffect(() => {
    if (initialTabSeq === 0) return;
    setTab(settings && initialTab === "settings" ? "settings" : "about");
  }, [initialTab, initialTabSeq, settings]);
  const [trying, setTrying] = useState<string>();
  const tries = (plugin.try ?? []).map(wordsIn).filter(Boolean);
  const devProject = plugin.dev ? projects.find((project) => projectKind(project) === "plugin" && !project.missing && within(project.root, plugin.source) !== undefined) : undefined;
  const errorCount = plugin.errorCount ?? 0;

  const openStudio = async (action: "fork" | "adopt") => {
    setForking(true);
    setFailed(undefined);
    try {
      await openPluginInStudio(plugin.name, action, toast);
    } catch (cause) {
      setFailed(failure(cause));
      setForking(false);
    }
  };
  const confirmExternalStudio = async (action: "fork" | "adopt") => {
    if (await confirmExternalPluginStudio(confirm, titleOf(plugin), action)) await openStudio(action);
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
  const [activating, setActivating] = useState(false);
  const [notice, setNotice] = useState<string>();
  const dormantWithKey = Boolean(
    plugin.builtIn && !plugin.agents?.length && (Object.values(plugin.keys).some(Boolean) || Boolean(plugin.endpoints?.length)),
  );
  const activateDormant = async () => {
    setActivating(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_add", { source: plugin.name }, { yes: true });
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setActivating(false);
    }
  };
  useEffect(() => {
    setNotice(undefined);
  }, [plugin.name, plugin.version]);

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
      await engine.run("plugin_add", { source: plugin.source, ...(next.reviewId ? { reviewId: next.reviewId } : {}) }, { yes: true });
      await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdating(false);
    }
  };

  const githubUpdatable = !plugin.update && isGitHubPluginSource(plugin);
  const folderUpdatable = isLocalFolderPluginSource(plugin);

  const railActions = local ? (
    <>
      {devProject ? (
        <Button size="sm" variant="ghost" icon={<Sparkles size="sm" />} onClick={() => navigate(projectPath(devProject))}>
          {t("plugins.editWithAi")}
        </Button>
      ) : plugin.dev ? (
        <>
          <Button size="sm" variant="ghost" disabled={forking} icon={forking ? <Spinner size="sm" /> : <Copy size="sm" />} onClick={() => void confirmExternalStudio("fork")}>
            {t("plugins.copyToStudio")}
          </Button>
          <Button size="sm" variant="ghost" disabled={forking} icon={forking ? <Spinner size="sm" /> : <ArrowLeftRight size="sm" />} onClick={() => void confirmExternalStudio("adopt")}>
            {t("plugins.moveToStudio")}
          </Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" disabled={forking} icon={forking ? <Spinner size="sm" /> : <Sparkles size="sm" />} onClick={() => void openStudio("fork")}>
          {t("plugins.forkToStudio")}
        </Button>
      )}
      {!plugin.builtIn && githubUpdatable ? (
        <Button size="sm" variant="ghost" disabled={updating} icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void update()}>
          {t("plugins.checkForUpdates")}
        </Button>
      ) : null}
      {!plugin.builtIn && folderUpdatable ? (
        <Button size="sm" variant="ghost" disabled={updating} icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void updateFromFolder()}>
          {t("plugins.updateFromFolder")}
        </Button>
      ) : null}
      {!plugin.builtIn ? (
        <>
          {toggleIn === "rail" ? (
            <Button size="sm" variant="ghost" disabled={toggling} icon={toggling ? <Spinner size="sm" /> : plugin.disabled ? <CircleCheck size="sm" /> : <Ban size="sm" />} onClick={() => void onToggle(Boolean(plugin.disabled))}>
              {plugin.disabled ? t("plugins.enable") : t("plugins.disable")}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" className={errorCount > 0 ? "plugin-error-button" : undefined} icon={errorCount > 0 ? <TriangleAlert size="sm" /> : <Terminal size="sm" />} onClick={() => setLogsOpen(true)}>
            {errorCount > 0 ? t("plugins.logsCount", { count: errorCount }) : t("plugins.viewLogs")}
          </Button>
          <Button size="sm" variant="ghost" icon={<FolderOpen size="sm" />} onClick={() => void openFolder()}>
            {t("plugins.openFolder")}
          </Button>
          <Button size="sm" variant="ghost" className="plugin-rail-danger" icon={<Trash2 size="sm" />} onClick={() => setRemoving(true)}>
            {t(plugin.seeded ? "plugins.resetToBuiltIn" : "plugins.remove")}
          </Button>
        </>
      ) : null}
    </>
  ) : null;

  return (
    <div className="plugin-page">
      <header className="plugin-head">
        <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} size="lg" />
        <div className="plugin-head-copy">
          <h1>
            <span>{titleOf(plugin)}</span>
            {plugin.update ? <span className="plugins-status-pill is-accent">v{plugin.version} → v{plugin.update}</span> : null}
          </h1>
          {plugin.description ? <p>{wordsIn(plugin.description)}</p> : null}
        </div>
        {local ? (
          <div className="plugin-head-actions">
            {plugin.update ? (
              <Button variant="primary" icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} disabled={updating} onClick={() => void update()}>
                {t("plugins.updateTo", { version: plugin.update })}
              </Button>
            ) : tries.length && !plugin.disabled && !plugin.problems.length ? (
              <Button variant="primary" icon={<Play size="sm" />} aria-haspopup="dialog" onClick={() => setTrying(tries[0])}>
                {t("plugins.tryNow")}
              </Button>
            ) : null}
            {toggleIn === "header" && !plugin.builtIn ? (
              <Switch checked={!plugin.disabled} disabled={toggling} label={t("plugins.enableLabel", { name: titleOf(plugin) })} onChange={(on) => void onToggle(on)} />
            ) : null}
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {notice ? <Alert tone="info" title={notice} /> : null}
      {plugin.disabled ? (
        <Alert
          tone="info"
          title={t("plugins.disabledNotice")}
          action={
            local && !plugin.builtIn ? (
              <Button size="sm" variant="secondary" disabled={toggling} onClick={() => void onToggle(true)}>
                {t("plugins.reEnable")}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {dormantWithKey ? (
        <Alert
          tone="info"
          title={t("plugins.disabledNotice")}
          action={
            local ? (
              <Button size="sm" variant="secondary" disabled={activating} icon={activating ? <Spinner size={12} /> : undefined} onClick={() => void activateDormant()}>
                {t("plugins.reEnable")}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {plugin.officialAlternative ? (
        <Alert tone="info" title={t("plugins.folderAndMarket", { local: plugin.version, official: plugin.officialAlternative.version })}>
          {t("plugins.switchFromFolder", { id: plugin.officialAlternative.id })}
        </Alert>
      ) : null}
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
      {settings ? (
        <div className="plugins-tabs-bar">
          <Tabs<"about" | "settings">
            label={plugin.name}
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "about", label: t("plugins.about") },
              { value: "settings", label: t("plugins.settings"), attention: needsKey(plugin) ? t("plugins.needsKey") : undefined },
            ]}
          />
        </div>
      ) : (
        <div className="plugins-head-divider" aria-hidden="true" />
      )}
      {tab === "about" ? (
        <>
          <div className="plugin-layout-m2" role="tabpanel" aria-label={t("plugins.about")}>
            <div className="plugin-main">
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
                openAgent={!plugin.disabled}
                onTemplate={local && !plugin.disabled ? (name) => void useTemplate(name) : undefined}
                templateBusy={templateBusy}
                onPage={
                  !plugin.disabled && !plugin.problems.length
                    ? (page) => {
                        if (page.place === "settings") setTab("settings");
                        else if (page.place === "sidebar") navigate(`/plugin/${encodeURIComponent(plugin.name)}/${encodeURIComponent(page.id)}`);
                      }
                    : undefined
                }
                onSkill={!plugin.disabled ? (skill) => setSkillPreview(skill) : undefined}
              />
            </div>
            <InformationRail
              source={plugin.source}
              repository={repository}
              homepage={plugin.homepage}
              name={plugin.name}
              facts={{ ...plugin, keys: keys.length }}
              version={plugin.version}
              stars={stars}
              asks={
                <AsksList
                  compact
                  code={plugin.code ?? plugin.entries.length > 0}
                  programs={plugin.programs ?? []}
                  agents={plugin.agents ?? []}
                  uses={usedCommands(plugin.uses)}
                  ai={usesAi(plugin.uses)}
                  official={isOfficial(plugin.source, plugin.name, plugin.builtIn, plugin.official)}
                />
              }
              actions={railActions}
            />
          </div>
          {related.length && onOpenRelated ? <RelatedPlugins items={related} onOpen={onOpenRelated} /> : null}
        </>
      ) : (
        <div className="plugin-tab plugin-settings" role="tabpanel" aria-label={t("plugins.settings")}>
          {sidebarPages.length > 0 && !plugin.disabled && !plugin.problems.length ? (
            <div className="plugin-settings-links">
              {sidebarPages.map((page) => (
                <Button
                  key={page.id}
                  size="sm"
                  variant="secondary"
                  icon={<ArrowRight size="sm" />}
                  onClick={() => navigate(pluginPagePath({ plugin: plugin.name, id: page.id }))}
                >
                  {t("plugins.openPage", { title: page.title ? wordsIn(page.title) : titleOf(plugin) })}
                </Button>
              ))}
            </div>
          ) : null}
          {service ? <ProviderCard plugin={plugin.name} fallback={keysSection} onChanged={onChanged} /> : keysSection}
          {plugin.endpointsSpec ? (
            <PluginEndpointsSection
              plugin={plugin.name}
              spec={plugin.endpointsSpec}
              endpoints={plugin.endpoints ?? []}
              local={local}
              onChanged={onChanged}
            />
          ) : null}
          {settingsPages.length > 0 ? (
            !plugin.disabled && !plugin.problems.length ? (
              settingsPages.map((page) => (
                <section key={page.id} className="plugins-section">
                  {settingsPages.length > 1 || service || keys.length > 0 || options ? (
                    <h2>{page.title ? wordsIn(page.title) : titleOf(plugin)}</h2>
                  ) : null}
                  <div className="plugin-settings-page">
                    <PluginPanel client={engine} plugin={plugin.name} page={page.id} />
                  </div>
                </section>
              ))
            ) : !service && !keys.length && !options ? (
              plugin.disabled ? (
                <Empty title={t("plugins.disabled")} description={t("plugins.settingsPageDisabled")} />
              ) : (
                <Empty title={t("plugins.problems")} description={plugin.problems[0]} />
              )
            ) : null
          ) : null}
          {options ? <PluginOptions plugin={plugin} local={local} onChanged={onChanged} /> : null}
        </div>
      )}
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
          seeded={Boolean(plugin.seeded)}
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

/** True when the archive-verified `plugin_add` preview matches every version and permission `AvailableDialog` already displayed. */
function previewMatchesAvailable(preview: Preview | undefined, shown: Available): boolean {
  if (!preview || preview.version !== shown.version || preview.replaces) return false;
  if (preview.code && shown.code === false) return false;
  const shownPrograms = new Set(shown.programs.map((program) => program.name));
  if ((preview.programs ?? []).some((program) => !shownPrograms.has(program))) return false;
  const shownAgents = new Set(shown.agents ?? []);
  if ((preview.agents ?? []).some((agent) => !shownAgents.has(agent.id))) return false;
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

/** An uninstalled plugin opened over Discover in the M2 modal: overview, capabilities, permissions, related plugins, and Install. */
function AvailableDialog({
  plugin,
  local,
  headerLeft,
  hasNav,
  onPrev,
  onNext,
  related = [],
  onOpenRelated,
  onClose,
  onAdded,
}: {
  plugin: Available;
  local: boolean;
  headerLeft?: ReactNode;
  hasNav?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  related?: Listed[];
  onOpenRelated?: (item: Listed) => void;
  onClose: () => void;
  onAdded: (name: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [review, setReview] = useState<{ preview?: Preview; source: string }>();
  const missing = plugin.programs.filter((program) => !program.found).map((program) => program.name);
  const install = async () => {
    setBusy(true);
    setFailed(undefined);
    const source = plugin.source ?? plugin.name;
    try {
      try {
        await engine.run("plugin_add", { source });
      } catch (cause) {
        if (!(cause instanceof ConfirmRequired)) throw cause;
        const preview = cause.confirm.data as Preview | undefined;
        if (!previewMatchesAvailable(preview, plugin)) {
          setReview({ preview, source });
          setBusy(false);
          return;
        }
        await engine.run("plugin_add", { source, ...(preview?.reviewId ? { reviewId: preview.reviewId } : {}) }, { yes: true });
      }
      await onAdded(plugin.name);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  return (
    <ModalPanel label={titleOf(plugin)} headerLeft={headerLeft} hasNav={hasNav} onPrev={onPrev} onNext={onNext} onClose={onClose}>
      <div className="plugin-page">
        <header className="plugin-head">
          <PluginTile slug={plugin.name} name={titleOf(plugin)} icon={plugin.icon} size="lg" />
          <div className="plugin-head-copy">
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
        {missing.length ? (
          <Alert tone="info" title={t("plugins.needsProgram", { name: missing.join(", ") })}>
            {plugin.programs
              .filter((program) => !program.found)
              .map((program) => wordsIn(program.about))
              .join(" ")}
          </Alert>
        ) : null}
        <div className="plugins-head-divider" aria-hidden="true" />
        <div className="plugin-layout-m2">
          <div className="plugin-main">
            <PluginAbout about={plugin.about} />
            {plugin.try?.length ? (
              <>
                <TryList tries={plugin.try.map(wordsIn).filter(Boolean)} />
                <p className="plugins-note">{t("plugins.enableToTry")}</p>
              </>
            ) : null}
            <AddsList entries={[]} templates={plugin.templates} pages={plugin.pages} skills={plugin.skills} agents={plugin.agents} name={titleOf(plugin)} />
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
            {plugin.code !== false ? <p className="plugins-note">{t("plugins.codeWarning")}</p> : null}
          </div>
          <InformationRail
            source={plugin.source ?? plugin.name}
            repository={plugin.repository}
            homepage={plugin.homepage}
            name={plugin.name}
            facts={{ categories: plugin.categories, keys: Object.keys(plugin.keyNotes).length, agents: plugin.agents }}
            version={plugin.version}
            stars={plugin.stars}
            asks={
              <AsksList
                compact
                code={plugin.code ?? true}
                programs={plugin.programs.map((program) => program.name)}
                agents={plugin.agents ?? []}
                uses={usedCommands(plugin.uses)}
                ai={usesAi(plugin.uses)}
                official={isOfficial(plugin.source, plugin.name)}
              />
            }
          />
        </div>
        {related.length && onOpenRelated ? <RelatedPlugins items={related} onOpen={onOpenRelated} /> : null}
      </div>
      {review ? (
        <InstallReviewDialog
          plugin={plugin}
          preview={review.preview}
          source={review.source}
          onClose={() => setReview(undefined)}
          onInstalled={async () => {
            setReview(undefined);
            await onAdded(plugin.name);
          }}
        />
      ) : null}
    </ModalPanel>
  );
}

/** Localized structured permission confirmation dialog for inline Discover installs and manifest mismatch fallbacks. */
function InstallReviewDialog({
  plugin,
  preview,
  source,
  onClose,
  onInstalled,
}: {
  plugin: Available;
  preview?: Preview;
  source: string;
  onClose: () => void;
  onInstalled: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const displayName = preview ? titleOf(preview) : titleOf(plugin);
  const version = preview?.version ?? plugin.version;
  const resolvedSource = preview?.source ?? source;
  const official = isOfficial(resolvedSource, plugin.name);
  const sourceLabel = resolvedSource === plugin.name ? t("plugins.bundled") : resolvedSource.replace(/^market:/, "");
  const code = preview ? preview.code : (plugin.code ?? true);
  const programs = preview?.programs ?? plugin.programs.map((program) => program.name);
  const agents = preview?.agents?.map((agent) => `${agent.title} (${agent.command})`) ?? plugin.agents ?? [];
  const uses = preview?.uses ?? plugin.uses;
  const keyNotes = preview?.keyNotes ?? plugin.keyNotes;
  const keyHosts = preview?.keyHosts ?? plugin.keyHosts;
  const keys = Object.keys(keyNotes);

  const install = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await engine.run("plugin_add", { source, ...(preview?.reviewId ? { reviewId: preview.reviewId } : {}) }, { yes: true });
      await onInstalled();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title={
        <span className="plugin-install-review-head">
          <PluginTile slug={plugin.name} name={displayName} icon={plugin.icon} size="sm" />
          <span className="plugin-install-review-title">
            <span className="plugin-install-review-name">
              <span>{displayName}</span>
              <span className="plugin-install-review-ver">v{version}</span>
            </span>
            <span className="plugin-install-review-source">
              <span className={`plugins-status-pill ${official ? "is-accent" : "is-warning"}`}>{official ? t("plugins.officialSigned") : t("plugins.communityPlugin")}</span>
              <span>{sourceLabel}</span>
            </span>
          </span>
        </span>
      }
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void install()}>
            {preview?.replaces ? t("plugins.replace", { version: preview.replaces }) : t("plugins.install")}
          </Button>
        </>
      }
    >
      <div className="plugin-install-review">
        <div className="plugin-install-review-box">
          {code || programs.length || agents.length || uses?.length ? (
            <AsksList compact code={code} programs={programs} agents={agents} uses={usedCommands(uses)} ai={usesAi(uses)} official={official} />
          ) : (
            <p className="plugins-note">{t("plugins.noCode")}</p>
          )}
          {keys.length ? (
            <div className="plugin-install-review-keys">
              <h4>{t("plugins.keys")}</h4>
              <dl className="plugin-props">
                {keys.map((key) => (
                  <Fragment key={key}>
                    <dt className={plugin.keyTitles?.[key] ? undefined : "plugins-mono"}>{pluginSecretTitle(plugin, key)}</dt>
                    <dd>{keyNote({ keyNotes, keyHosts }, key)}</dd>
                  </Fragment>
                ))}
              </dl>
            </div>
          ) : null}
        </div>
        <p className="plugins-note">{official ? t("plugins.officialTrustNote") : t("plugins.communityTrustNote")}</p>
        {failed ? <Alert tone="danger" title={failed} /> : null}
      </div>
    </Dialog>
  );
}

/** Add a plugin from GitHub or a local folder: what it would reach and keep, then install (or link in dev mode). */
export function AddPlugin({ from, onClose, onAdded }: { from: "github" | "folder"; onClose: () => void; onAdded: (name: string) => Promise<void> }) {
  const [source, setSource] = useState("");
  const [sourcePicked, setSourcePicked] = useState(false);
  const [mode, setMode] = useState<"copy" | "dev">("copy");
  const [chosen, setChosen] = useState<{ source: string; dev: boolean }>({ source: "", dev: false });
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [failed, setFailed] = useState<GitHubRetryError>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const desktop = inShell();
  const isFolder = from === "folder";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useFileDrop(dialogRef, {
    disabled: !isFolder || busy !== undefined || Boolean(preview),
    onHover: () => {},
    onDrop: (entries) => {
      const folder = entries.find((entry) => entry.dir);
      if (folder) {
        setSource(folder.path);
        setSourcePicked(true);
        setFailed(undefined);
      }
    },
  });

  const pickFolder = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const picked = await pickDesktopFolder((sourcePicked ? source : cleanTypedPath(source)) || undefined);
      if (mounted.current && picked) { setSource(picked); setSourcePicked(true); setFailed(undefined); }
    } catch (cause) {
      if (mounted.current) setFailed({ error: cause });
    } finally {
      if (mounted.current) setPicking(false);
    }
  };
  const review = async (target: string, dev: boolean) => {
    setBusy(target);
    setFailed(undefined);
    try {
      const result = await (dev ? engine.run("plugin_dev", { folder: target }) : engine.run("plugin_add", { source: target }));
      const addedName = (result.data as { name?: string } | undefined)?.name;
      if (addedName) {
        await onAdded(addedName);
        return;
      }
    } catch (cause) {
      if (cause instanceof ConfirmRequired) {
        setChosen({ source: target, dev });
        setPreview(cause.confirm.data as Preview);
      } else setFailed({ error: cause, retry: () => void review(target, dev) });
    }
    setBusy(undefined);
  };
  const install = async () => {
    setBusy(chosen.source);
    setFailed(undefined);
    try {
      const added = (
        await (chosen.dev
          ? engine.run("plugin_dev", { folder: chosen.source }, { yes: true })
          : engine.run("plugin_add", { source: chosen.source, ...(preview?.reviewId ? { reviewId: preview.reviewId } : {}) }, { yes: true }))
      ).data as { name: string };
      await onAdded(added.name);
    } catch (cause) {
      setFailed({ error: cause, retry: () => void install() });
      setBusy(undefined);
    }
  };
  const spinner = busy !== undefined ? <Spinner size="md" aria-hidden="true" /> : undefined;
  const typed = !isFolder ? source.trim() : sourcePicked ? source : cleanTypedPath(source);
  const keys = Object.keys(preview?.keyNotes ?? {});
  return (
    <Dialog
      open
      panelRef={dialogRef}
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
            <Button variant="primary" type="submit" form="add-plugin" disabled={busy !== undefined || picking || !typed} icon={busy === typed && typed ? spinner : undefined}>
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
            {preview.agents?.length ? (
              <>
                <dt>{t("plugins.addsAgent")}</dt>
                <dd>{preview.agents.map((agent) => `${agent.title} (${agent.command})`).join(", ")}</dd>
              </>
            ) : null}
            {preview.uses?.length ? (
              <>
                <dt>{t("plugins.calls")}</dt>
                <dd>{usedCommands(preview.uses).join(", ")}</dd>
              </>
            ) : null}
            <dt>{t("plugins.keys")}</dt>
            <dd>
              {keys.length
                ? keys.map((key) => (
                    <div key={key}>
                      <span className="plugins-mono">{key}</span> · {keyNote(preview, key)}
                    </div>
                  ))
                : t("plugins.noKeys")}
            </dd>
            {preview.templates?.length ? (
              <>
                <dt>{t("plugins.templates")}</dt>
                <dd>{preview.templates.map((template) => wordsIn(template.title)).join(", ")}</dd>
              </>
            ) : null}
          </dl>
          <p className="plugins-note">{chosen.dev ? t("plugins.devModeNotice") : preview.code ? t("plugins.codeWarning") : t("plugins.noCode")}</p>
          {failed && rateLimitKind(failed.error) ? <GitHubRateLimitNotice failed={failed} disabled={busy !== undefined} /> : failed ? <Alert tone="danger" title={failure(failed.error)} /> : null}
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
          <Field label={t(isFolder ? "plugins.folderPath" : "plugins.githubRepo")} hint={isFolder ? undefined : t("plugins.githubRepoHint")} error={failed && !rateLimitKind(failed.error) ? failure(failed.error) : undefined}>
            {(field) => (
              <div className="plugin-add-source-row">
                <Input {...field} value={source} onChange={(event) => { setSource(event.target.value); setSourcePicked(false); setFailed(undefined); }} placeholder={isFolder ? t("plugins.folderPathPlaceholder") : "https://github.com/owner/repo"} spellCheck={false} disabled={busy !== undefined} />
                {isFolder && desktop ? (
                  <Button variant="secondary" icon={<FolderOpen size="sm" />} disabled={busy !== undefined || picking} onClick={() => void pickFolder()}>
                    {t("plugins.chooseFolder")}
                  </Button>
                ) : null}
              </div>
            )}
          </Field>
          {failed && rateLimitKind(failed.error) ? <GitHubRateLimitNotice failed={failed} disabled={busy !== undefined} /> : null}
          {isFolder ? (
            <Field label={t("plugins.installMode")} hint={t(mode === "dev" ? "plugins.installModeDevHint" : "plugins.installModeCopyHint")}>
              {() => (
                <SegmentedControl<"copy" | "dev">
                  label={t("plugins.installMode")}
                  value={mode}
                  onChange={setMode}
                  disabled={busy !== undefined}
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
