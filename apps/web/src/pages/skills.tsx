// Skills (/skills): OhMyGame's page (skills.tsx, skill-discover.tsx) over `omg skill list --everywhere`, `show`,
// `enable`, `update` and `remove`. Discover and Mine use a clean 2-column borderless store list; Installed uses
// a modern 2-pane split (336px directory rail with a lightweight inline update strip when updates exist + a full-width
// single-column README-first reader pane with Activation tucked into the underline tabs bar and quiet footer metadata).
import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ConfirmRequired } from "@omg/client";
import { keepWindowChoice, useWindowChoice } from "../choices.ts";
import { keep, kept } from "../kept.ts";
import { navigate } from "../app.tsx";
import { engine, fileUrl, isGameProject, onNewEvents, type Project, projectClient, projectDisplayName, projectKind, skillCoverUrl, useCanManageHost } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { allWords, language, t, type Words, wordsIn } from "../i18n.ts";
import { shortFolderPath, within } from "../paths.ts";
import { ArrowLeftRight, ChevronLeft, ChevronRight, CirclePlus, Copy, ExternalLink, FileText, FolderOpen, Globe2, Monitor, MoreHorizontal, Play, RefreshCw, Search, Skill as SkillMark, Sparkles, Spinner, Trash2 } from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { Markdown } from "../markdown.tsx";
import { aggregateRunStatus, projectRunStatus, studioAttentionTone, useProjectAlerts } from "../run-alerts.ts";
import { follow, PageHeader, projectPath, refreshProjects, useProjects, useSidebarLayout } from "../shell.tsx";
import { SkillTile } from "../skill-tile.tsx";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Loading, SearchInput, SegmentedControl, Select, Skeleton, Switch, Tabs, Tooltip, useConfirm } from "../ui/index.ts";
import { startProject } from "./new-game.tsx";
import { classifySkillStudioLifecycle } from "./project-refresh.ts";
import {
  AddSkill,
  formatSkillDate,
  formatSkillVersion,
  localizedText,
  type Market,
  type MarketCollection,
  MarketCover,
  type MarketReadmeTarget,
  SkillDiscover,
  skillRepoLink,
  type Target,
  useMarketReadme,
} from "./skill-discover.tsx";
import { cleanSkillReadme, stripSkillFrontmatter } from "./skill-docs.ts";
import { SkillPublish } from "./skill-publish.tsx";
import { followFromMine, StudioRunActivity, TryProject } from "./plugin-shared.tsx";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

type Scope = "builtin" | "plugin" | "global" | "project";

interface Skill {
  name: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
  displayVersion?: string;
  scope: Scope;
  plugin?: string;
  folder: string;
  on?: boolean;
  off?: "disabled" | "turned-off" | "shadowed" | "unstarred" | "on-demand";
  mode?: "always" | "on-demand";
  dev?: true;
  agents: string[];
  source?: string;
  id?: string;
  version?: string;
  installedAt?: string;
  update?: string;
  updateDisplayVersion?: string;
  updateAt?: string;
  cover?: string;
  coverVersion?: string;
  size?: number;
  scripts?: boolean;
}

interface Listed {
  skills: Skill[];
  projects: { name: string; title?: string; root: string; skills: Skill[] }[];
}

interface InstalledPack {
  kind: "pack";
  collection: MarketCollection;
  scope: "global" | "project";
  root?: string;
  skills: Skill[];
}

interface InstalledSingle {
  kind: "skill";
  skill: Skill;
  root?: string;
}

type InstalledEntry = InstalledPack | InstalledSingle;

/** The open Skill or Skill pack in Installed. */
type Chosen =
  | { kind: "skill"; name: string; scope: Scope; plugin?: string; root?: string }
  | { kind: "pack"; collectionId: string; scope: "global" | "project"; root?: string };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const marketIdOf = (skill: Skill) => skill.id ?? (skill.source?.startsWith("market:") ? skill.source.slice("market:".length) : undefined);
const sameSkill = (skill: Skill, root: string | undefined, chosen: Chosen | undefined) =>
  chosen?.kind === "skill" && chosen.name === skill.name && chosen.scope === skill.scope && chosen.plugin === skill.plugin && chosen.root === root;
const samePack = (pack: InstalledPack, chosen: Chosen | undefined) =>
  chosen?.kind === "pack" && chosen.collectionId === pack.collection.id && chosen.scope === pack.scope && chosen.root === pack.root;
const isGlobalDisabled = (skill: Pick<Skill, "scope" | "off">) => skill.scope === "global" && skill.off === "disabled";

function confirmExternalSkillStudio(
  confirm: ReturnType<typeof useConfirm>[0],
  name: string,
  action: "copy" | "move",
): Promise<boolean> {
  return confirm({
    title: t(action === "copy" ? "skills.copyToStudioTitle" : "skills.moveToStudioTitle", { name }),
    description: t(action === "copy" ? "skills.copyToStudioHint" : "skills.moveToStudioHint"),
    confirmLabel: t(action === "copy" ? "skills.copyToStudioAction" : "skills.moveToStudioAction"),
  });
}

/** Accurate lifecycle summary for a Skill Studio row in Skills › Mine (count, draft/partial/disabled/activation mode). */
function skillStudioLifecycleText(totalCount: number, linked: readonly Pick<Skill, "scope" | "off" | "mode">[]): string {
  const state = classifySkillStudioLifecycle(totalCount, linked);
  if (state.kind === "partial") return t("skills.linkedPartial", { linked: state.linkedCount, total: state.totalCount });
  const countLabel = state.totalCount > 1 ? t("skillDiscover.count", { count: state.totalCount }) : undefined;
  const label =
    state.kind === "draft"
      ? t("skills.studioDraft")
      : state.kind === "disabled"
        ? t("skills.disabled")
        : state.kind === "partial-disabled"
          ? t("skills.disabledPartial", { count: state.disabledCount })
          : state.kind === "mixed"
            ? t("skills.modeMixed")
            : state.kind === "on-demand"
              ? t("skills.modeOnDemand")
              : t("skills.modeAlways");
  return countLabel ? `${countLabel} · ${label}` : label;
}

type SkillsTab = "discover" | "installed" | "mine";

const skillTabFromQuery = (): SkillsTab | undefined => {
  const value = new URLSearchParams(location.search).get("tab");
  return value === "discover" || value === "installed" || value === "mine" ? value : undefined;
};

const chosenSkillFromQuery = (): Chosen | undefined => {
  const asked = new URLSearchParams(location.search);
  const collection = asked.get("collection");
  const scope = asked.get("scope") as Scope | null;
  if (collection && (scope === "global" || scope === "project")) {
    return { kind: "pack", collectionId: collection, scope, ...(asked.get("root") ? { root: asked.get("root")! } : {}) };
  }
  const name = asked.get("name");
  return name && scope
    ? { kind: "skill", name, scope, ...(asked.get("plugin") ? { plugin: asked.get("plugin")! } : {}), ...(asked.get("root") ? { root: asked.get("root")! } : {}) }
    : undefined;
};

const discoverOpenFromQuery = (): { collection: string } | { skill: string } | undefined => {
  const raw = new URLSearchParams(location.search).get("open");
  if (!raw) return undefined;
  if (raw.startsWith("collection:") && raw.length > "collection:".length) return { collection: raw.slice("collection:".length) };
  if (raw.startsWith("skill:") && raw.length > "skill:".length) return { skill: raw.slice("skill:".length) };
  return undefined;
};

const DIR_WIDTH_DEFAULT = 336;
const DIR_WIDTH_MIN = 240;
const DIR_WIDTH_MAX = 460;
const DIR_WIDTH_KEY = "ohmygame:skills-dir-width";
const clampDirWidth = (next: number) => Math.round(Math.max(DIR_WIDTH_MIN, Math.min(DIR_WIDTH_MAX, next)));

/** Runs `skill_update` as one dependency-aware batch per installation scope, binding preview review tokens and naming locally edited targets. */
async function runSkillUpdates(
  targets: readonly { name: string; label?: string; root?: string; project?: boolean }[],
  prompt: { title: string; confirmLabel: string },
  confirm: ReturnType<typeof useConfirm>[0],
): Promise<boolean> {
  const groups = new Map<string, { root?: string; project?: boolean; names: string[]; labels: Map<string, string> }>();
  for (const item of targets) {
    const key = item.project ? (item.root ?? "project") : "global";
    let group = groups.get(key);
    if (!group) {
      group = { root: item.root, project: item.project, names: [], labels: new Map() };
      groups.set(key, group);
    }
    if (!group.labels.has(item.name)) {
      group.names.push(item.name);
      group.labels.set(item.name, item.label ?? item.name);
    }
  }
  const modifiedNames: string[] = [];
  const pending: { targetInput: { name: string } | { names: string[] }; root?: string; project?: boolean; reviewId?: string }[] = [];
  for (const group of groups.values()) {
    const client = group.root ? projectClient(group.root) : engine;
    const targetInput = group.names.length === 1 ? { name: group.names[0]! } : { names: group.names };
    try {
      await client.run("skill_update", { ...targetInput, ...(group.project ? { project: true } : {}) });
    } catch (cause) {
      if (!(cause instanceof ConfirmRequired)) throw cause;
      const data = cause.confirm.data as { reviewId?: string; updates?: { name?: string; modified?: boolean }[] };
      pending.push({ targetInput, root: group.root, project: group.project, ...(data.reviewId ? { reviewId: data.reviewId } : {}) });
      for (const each of data.updates ?? []) {
        if (each.modified && each.name) modifiedNames.push(group.labels.get(each.name) ?? each.name);
      }
    }
  }
  if (
    modifiedNames.length &&
    !(await confirm({
      title: prompt.title,
      description: targets.length > 1 ? t("skills.updateChangedNamed", { names: modifiedNames.join(", ") }) : t("skills.updateChanged"),
      confirmLabel: prompt.confirmLabel,
    }))
  ) {
    return false;
  }
  for (const batch of pending) {
    const client = batch.root ? projectClient(batch.root) : engine;
    await client.run(
      "skill_update",
      { ...batch.targetInput, ...(batch.project ? { project: true } : {}), ...(batch.reviewId ? { reviewId: batch.reviewId } : {}) },
      { yes: true },
    );
  }
  return true;
}

export function Skills() {
  // What was read last shows at once (kept.ts) while it is read again.
  const [listed, setListed] = useState(() => kept<Listed>("skills"));
  const [plugins, setPlugins] = useState(() => kept<Map<string, { name: Words; icon?: string }>>("skills:plugins") ?? new Map<string, { name: Words; icon?: string }>());
  const pluginMeta = (slug: string) => plugins.get(slug);
  const pluginName = (slug: string) => wordsIn(pluginMeta(slug)?.name ?? slug);
  const [failed, setFailed] = useState<string>();
  const [query, setQuery] = useState("");
  // One named in the address (a chat's "View" or ⌘K) opens on Installed.
  const [chosen, setChosen] = useState<Chosen | undefined>(chosenSkillFromQuery);
  const [projectsOpen, setProjectsOpen] = useState<boolean>();
  const [projectCollapsed, setProjectCollapsed] = useState<Record<string, boolean>>({});
  const [bundledOpen, setBundledOpen] = useState<boolean>();
  const [market, setMarket] = useState(() => kept<Market>("skills:market"));
  const [marketFailed, setMarketFailed] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [updatingAll, setUpdatingAll] = useState(false);
  const [toggling, setToggling] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [externalBusy, setExternalBusy] = useState<string>();
  const keptDirWidth = Number(useWindowChoice(DIR_WIDTH_KEY));
  const [dirWidth, setDirWidth] = useState(() => (keptDirWidth ? clampDirWidth(keptDirWidth) : DIR_WIDTH_DEFAULT));
  const [resizingDir, setResizingDir] = useState(false);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const [confirm, confirmDialog] = useConfirm();
  const alerts = useProjectAlerts();
  const allProjects = useProjects();
  const projectList = useMemo(() => (allProjects ?? []).filter((project) => !project.missing && isGameProject(project)), [allProjects]);
  const skillStudios = useMemo(() => (allProjects ?? []).filter((project) => !project.missing && projectKind(project) === "skill"), [allProjects]);
  const mineActivity = useMemo(() => aggregateRunStatus(alerts, skillStudios.map((studio) => studio.root)), [alerts, skillStudios]);
  const [tab, setTab] = useState<SkillsTab>(() => (chosenSkillFromQuery() ? "installed" : (skillTabFromQuery() ?? "discover")));
  const [discoverOpen, setDiscoverOpen] = useState(discoverOpenFromQuery);
  useEffect(() => {
    const syncFromLocation = () => {
      const next = chosenSkillFromQuery();
      if (next) {
        setQuery("");
        setTab("installed");
        setChosen(next);
        setDiscoverOpen(undefined);
      } else {
        setChosen(undefined);
        setTab(skillTabFromQuery() ?? "discover");
        setDiscoverOpen(discoverOpenFromQuery());
      }
    };
    addEventListener("popstate", syncFromLocation);
    return () => removeEventListener("popstate", syncFromLocation);
  }, []);
  const [adding, setAdding] = useState<"github" | "computer">();
  const local = useCanManageHost();
  const projectsId = useId();
  const bundledId = useId();
  const { narrow } = useSidebarLayout();
  const mountedRef = useRef(true);
  const listSeq = useRef(0);
  const marketSeq = useRef(0);

  const load = useCallback(async (active?: () => boolean) => {
    const seq = ++listSeq.current;
    const stillCurrent = () => seq === listSeq.current && mountedRef.current && (active ? active() : true);
    try {
      const [skills, installed] = await Promise.all([engine.run("skill_list", { everywhere: true }), engine.run("plugin_list", {}).catch(() => undefined)]);
      if (!stillCurrent()) return;
      const data = skills.data as { skills: Skill[]; projects?: Listed["projects"] };
      setListed(keep("skills", { skills: data.skills, projects: data.projects ?? [] }));
      const named = ((installed?.data as { plugins?: { name: string; displayName?: Words; icon?: string }[] } | undefined)?.plugins ?? []).map(
        (plugin) => [plugin.name, { name: plugin.displayName ?? plugin.name, ...(plugin.icon ? { icon: plugin.icon } : {}) }] as const,
      );
      setPlugins(keep("skills:plugins", new Map(named)));
      setFailed(undefined);
    } catch (cause) {
      if (stillCurrent()) setFailed(failure(cause));
    }
  }, []);
  const loadMarket = useCallback(async (refresh = false): Promise<boolean> => {
    const seq = ++marketSeq.current;
    setMarketFailed(undefined);
    try {
      const data = (await engine.run("skill_market", refresh ? { refresh: true } : {})).data as Market;
      if (seq !== marketSeq.current || !mountedRef.current) return false;
      setMarket(keep("skills:market", data));
      return true;
    } catch (cause) {
      if (seq === marketSeq.current && mountedRef.current) setMarketFailed(failure(cause));
      return false;
    }
  }, []);
  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      // Refresh market first so `skill_list` computes update badges against the newly fetched index.
      await loadMarket(true);
      await load();
    } finally {
      setRefreshing(false);
    }
  }, [load, loadMarket]);
  const scheduleLoad = useCoalescedLoader(load);
  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    scheduleLoad();
    // Re-read installed update badges once the market index settles so stale disk caches never hide fresh updates.
    void loadMarket().then((ok) => {
      if (active && ok) scheduleLoad();
    });
    return () => {
      active = false;
      mountedRef.current = false;
      listSeq.current++;
      marketSeq.current++;
    };
  }, [scheduleLoad, loadMarket]);
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type === "skills.changed") scheduleLoad();
      }),
    [scheduleLoad],
  );
  useEffect(() => {
    const requested = skillTabFromQuery();
    if (requested) {
      setTab(requested);
      history.replaceState(null, "", location.pathname);
    }
  }, []);
  const createWithAi = async () => {
    if (creating) return;
    setCreating(true);
    setFailed(undefined);
    try {
      await startProject("skill", allProjects ?? []);
    } catch (cause) {
      setFailed(failure(cause));
      setCreating(false);
    }
  };
  /** Called by AddSkill (from + Add): installs and opens the new Skill in Installed. */
  const addedHere = async (name: string, target: Target) => {
    setAdding(undefined);
    await loadMarket();
    await load();
    setTab("installed");
    setChosen({ kind: "skill", name, scope: target.scope, ...(target.scope === "project" ? { root: target.root } : {}) });
  };
  /** Called by Discover installs: refreshes market & installed state while letting the user keep browsing. */
  const installedFromDiscover = async () => {
    await loadMarket();
    await load();
  };

  const outdatedAll = useMemo(() => {
    const items: { skill: Skill; root?: string; projectName?: string }[] = [];
    for (const skill of listed?.skills ?? []) {
      if (skill.scope === "global" && skill.update) items.push({ skill });
    }
    for (const project of listed?.projects ?? []) {
      for (const skill of project.skills) {
        if (skill.update) items.push({ skill, root: project.root, projectName: projectDisplayName(project) });
      }
    }
    return items;
  }, [listed]);
  const hasUpdates = outdatedAll.length > 0;

  const updateAllOutdated = async () => {
    if (!outdatedAll.length || updatingAll) return;
    setUpdatingAll(true);
    setFailed(undefined);
    try {
      const updated = await runSkillUpdates(
        outdatedAll.map((item) => ({
          name: item.skill.name,
          label: item.projectName ? `${item.skill.name} (${item.projectName})` : item.skill.name,
          root: item.root,
          project: Boolean(item.root),
        })),
        { title: t("skills.updateAllTitle", { count: outdatedAll.length }), confirmLabel: t("skills.updateAll") },
        confirm,
      );
      if (updated) {
        await loadMarket();
        await load();
      }
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdatingAll(false);
    }
  };

  const collectionsBySkill = useMemo(() => {
    const map = new Map<string, MarketCollection>();
    for (const collection of market?.collections ?? []) {
      for (const skillId of collection.skills) map.set(skillId, collection);
    }
    return map;
  }, [market?.collections]);
  const marketSkillById = useMemo(() => new Map((market?.skills ?? []).map((skill) => [skill.id, skill])), [market?.skills]);
  const marketEntryOf = (skill: Skill) => {
    const id = marketIdOf(skill);
    return id ? marketSkillById.get(id) : undefined;
  };
  const coverOf = (skill: Skill, root?: string) => skillCoverUrl(skill, root) ?? marketEntryOf(skill)?.cover;
  const motionOf = (skill: Skill) => marketEntryOf(skill)?.motion;
  const marketReadmeTargetOf = (skill: Skill): MarketReadmeTarget | undefined => {
    const entry = marketEntryOf(skill);
    return entry ? { kind: "skill", id: entry.id, readme: entry.readme, readmes: entry.readmes } : undefined;
  };
  const categoriesOf = (skill: Skill) => (skill.categories?.length ? skill.categories : marketEntryOf(skill)?.categories);
  const displayNameOf = (skill: Skill) => skill.displayName ?? marketEntryOf(skill)?.displayName;
  const summaryMapOf = (skill: Skill) => skill.summary ?? marketEntryOf(skill)?.summary;
  const titleOf = (skill: Skill) => localizedText(displayNameOf(skill), skill.name);
  const summaryOf = (skill: Skill) => localizedText(summaryMapOf(skill), skill.description);
  const packOf = (skill: Skill): MarketCollection | undefined => {
    const id = marketIdOf(skill);
    return id ? collectionsBySkill.get(id) : undefined;
  };
  const packCategoriesOf = (pack: InstalledPack) => {
    const seen = new Set<string>();
    for (const skill of pack.skills) {
      for (const cat of categoriesOf(skill) ?? []) seen.add(cat);
    }
    return [...seen];
  };

  const openFromDiscover = (target: { kind: "pack"; collectionId: string } | { kind: "skill"; name: string }) => {
    setQuery("");
    setTab("installed");
    if (target.kind === "pack") {
      const globalMatch = (listed?.skills ?? []).some((skill) => skill.scope === "global" && packOf(skill)?.id === target.collectionId);
      if (globalMatch) {
        setChosen({ kind: "pack", collectionId: target.collectionId, scope: "global" });
        return;
      }
      const projMatch = (listed?.projects ?? []).find((project) => project.skills.some((skill) => packOf(skill)?.id === target.collectionId));
      if (projMatch) {
        setChosen({ kind: "pack", collectionId: target.collectionId, scope: "project", root: projMatch.root });
        return;
      }
      setChosen({ kind: "pack", collectionId: target.collectionId, scope: "global" });
      return;
    }
    const globalMatch = (listed?.skills ?? []).find((skill) => skill.scope === "global" && skill.name === target.name);
    if (globalMatch) {
      setChosen({ kind: "skill", name: globalMatch.name, scope: "global" });
      return;
    }
    for (const project of listed?.projects ?? []) {
      const match = project.skills.find((skill) => skill.name === target.name);
      if (match) {
        setChosen({ kind: "skill", name: match.name, scope: "project", root: project.root });
        return;
      }
    }
    setChosen({ kind: "skill", name: target.name, scope: "global" });
  };

  const words = query.trim().toLowerCase();
  const matches = (skill: Skill) =>
    !words ||
    `${skill.name} ${skill.description} ${allWords(displayNameOf(skill))} ${allWords(summaryMapOf(skill))} ${skill.plugin ? pluginName(skill.plugin) : ""}`.toLowerCase().includes(words);
  const groupEntries = (skills: Skill[], scope: "global" | "project", root?: string): InstalledEntry[] => {
    const byPack = new Map<string, { collection: MarketCollection; skills: Skill[] }>();
    const singles: InstalledSingle[] = [];
    for (const skill of skills) {
      const collection = packOf(skill);
      if (collection) {
        const held = byPack.get(collection.id) ?? { collection, skills: [] };
        held.skills.push(skill);
        byPack.set(collection.id, held);
      } else if (matches(skill)) {
        singles.push({ kind: "skill", skill, ...(root ? { root } : {}) });
      }
    }
    const packs: InstalledPack[] = [];
    for (const { collection, skills: members } of byPack.values()) {
      const packMatches =
        !words ||
        `${collection.title} ${collection.description} ${allWords(collection.displayName)} ${allWords(collection.summary)}`.toLowerCase().includes(words) ||
        members.some(matches);
      if (!packMatches) continue;
      // Lead skill first, then remaining skills in the collection's own order.
      const order = new Map(collection.skills.map((id, index) => [id, index]));
      const ordered = [...members].sort((a, b) => {
        const aId = marketIdOf(a) ?? "";
        const bId = marketIdOf(b) ?? "";
        if (aId === collection.id) return -1;
        if (bId === collection.id) return 1;
        return (order.get(aId) ?? 999) - (order.get(bId) ?? 999);
      });
      packs.push({ kind: "pack", collection, scope, ...(root ? { root } : {}), skills: ordered });
    }
    return [...packs, ...singles];
  };

  const globalSkills = (listed?.skills ?? []).filter((skill) => skill.scope === "global");
  const globalEntries = groupEntries(globalSkills, "global");
  const projects = (listed?.projects ?? [])
    .map((project) => ({ ...project, entries: groupEntries(project.skills, "project", project.root) }))
    .filter((project) => project.entries.length);
  const projectSkillCount = projects.reduce((sum, project) => sum + project.entries.reduce((acc, entry) => acc + (entry.kind === "pack" ? entry.skills.length : 1), 0), 0);
  const bundled = (listed?.skills ?? []).filter((skill) => (skill.scope === "plugin" || skill.scope === "builtin") && matches(skill));
  // Project-specific Skills and plugin/OhMyGame Skills stay folded by default unless global is empty, search hits them, or one is opened directly.
  const projectsShown = projectsOpen ?? ((globalEntries.length === 0 && projects.length > 0) || (!!words && projects.length > 0) || chosen?.scope === "project");
  const bundledShown = bundledOpen ?? ((globalEntries.length === 0 && projects.length === 0) || (!!words && bundled.length > 0) || (chosen?.kind === "skill" && (chosen.scope === "plugin" || chosen.scope === "builtin")));

  const visibleEntries: InstalledEntry[] = [
    ...globalEntries,
    ...(projectsShown ? projects.flatMap((project) => project.entries) : []),
    ...(bundledShown ? bundled.map((skill): InstalledSingle => ({ kind: "skill", skill })) : []),
  ];
  const allSkills: { skill: Skill; root?: string }[] = [
    ...globalSkills.map((skill) => ({ skill })),
    ...(listed?.projects ?? []).flatMap((project) => project.skills.map((skill) => ({ skill, root: project.root }))),
    ...(listed?.skills ?? []).filter((skill) => skill.scope === "plugin" || skill.scope === "builtin").map((skill) => ({ skill })),
  ];
  const openPack = chosen?.kind === "pack" ? visibleEntries.find((entry): entry is InstalledPack => entry.kind === "pack" && samePack(entry, chosen)) : undefined;
  const openSkill = chosen?.kind === "skill" ? allSkills.find(({ skill, root }) => sameSkill(skill, root, chosen)) : undefined;
  const defaultEntry = narrow ? undefined : visibleEntries[0];
  const open:
    | { kind: "pack"; pack: InstalledPack }
    | { kind: "skill"; skill: Skill; root?: string; fromPack?: InstalledPack }
    | undefined = openPack
    ? { kind: "pack", pack: openPack }
    : openSkill
      ? {
          kind: "skill",
          ...openSkill,
          fromPack: (() => {
            const pack = packOf(openSkill.skill);
            if (!pack) return undefined;
            return visibleEntries.find(
              (entry): entry is InstalledPack => entry.kind === "pack" && entry.collection.id === pack.id && entry.root === openSkill.root && entry.scope === openSkill.skill.scope,
            );
          })(),
        }
      : defaultEntry?.kind === "pack"
        ? { kind: "pack", pack: defaultEntry }
        : defaultEntry?.kind === "skill"
          ? { kind: "skill", skill: defaultEntry.skill, root: defaultEntry.root }
          : undefined;
  const projectOf = (root: string | undefined) => listed?.projects.find((project) => project.root === root)?.name;

  const toggleGlobal = async (key: string, names: string[], enabled: boolean) => {
    setToggling(key);
    setFailed(undefined);
    try {
      for (const name of names) {
        await engine.run("skill_enable", { name, enabled, global: true }, { yes: true });
      }
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setToggling(undefined);
    }
  };

  const packRow = (pack: InstalledPack) => {
    const active = (open?.kind === "pack" && open.pack === pack) || (open?.kind === "skill" && open.fromPack === pack);
    const hasUpdate = pack.skills.some((skill) => skill.update);
    const enabledCount = pack.skills.filter((skill) => !isGlobalDisabled(skill)).length;
    const disabled = pack.scope === "global" && enabledCount === 0;
    const countLabel = pack.scope === "global" && enabledCount > 0 && enabledCount < pack.skills.length ? `${enabledCount}/${pack.skills.length}` : String(pack.skills.length);
    const rowKey = `pack:${pack.root ?? pack.scope}/${pack.collection.id}`;
    const packTitle = localizedText(pack.collection.displayName, pack.collection.title);
    const packDesc = localizedText(pack.collection.summary, pack.collection.description);
    return (
      <li key={rowKey} className={`skills-dir-row${disabled ? " is-disabled" : ""}`}>
        <button
          type="button"
          className="skills-dir-open"
          aria-current={active ? "true" : undefined}
          onClick={() => setChosen({ kind: "pack", collectionId: pack.collection.id, scope: pack.scope, ...(pack.root ? { root: pack.root } : {}) })}
        >
          <SkillTile slug={pack.collection.id} name={packTitle} cover={pack.collection.cover} />
          <span className="skills-dir-label">
            <span className="skills-dir-title">
              <span className="skills-dir-name">{packTitle}</span>
              {hasUpdate ? (
                <span className="skills-pill is-accent">{t("skills.update")}</span>
              ) : (
                <span className="skills-pill is-count" title={t("skillDiscover.count", { count: pack.skills.length })}>
                  <SkillMark size="xs" aria-hidden="true" />
                  {countLabel}
                </span>
              )}
            </span>
            <span className="skills-dir-meta">{packDesc || t("skillDiscover.count", { count: pack.skills.length })}</span>
          </span>
        </button>
        {local && pack.scope === "global" ? (
          <Switch
            size="sm"
            checked={!disabled}
            disabled={toggling !== undefined}
            label={t("skills.enableLabel", { name: packTitle })}
            onChange={(on) =>
              void toggleGlobal(
                rowKey,
                pack.skills.filter((skill) => (on ? isGlobalDisabled(skill) : !isGlobalDisabled(skill))).map((skill) => skill.name),
                on,
              )
            }
          />
        ) : null}
      </li>
    );
  };
  const pluginTileOf = (skill: Skill) => (skill.scope === "plugin" && skill.plugin ? { slug: skill.plugin, name: pluginName(skill.plugin), icon: pluginMeta(skill.plugin)?.icon } : undefined);
  const skillRow = (skill: Skill, root?: string, compact = false) => {
    const disabled = isGlobalDisabled(skill);
    const rowKey = `${root ?? skill.scope}/${skill.plugin ?? ""}/${skill.name}`;
    const skillTitle = titleOf(skill);
    const skillDesc = summaryOf(skill);
    const pluginTile = pluginTileOf(skill);
    const cover = coverOf(skill, root);
    return (
      <li key={rowKey} className={`skills-dir-row${compact ? " is-compact" : ""}${disabled ? " is-disabled" : ""}`}>
        <button
          type="button"
          className="skills-dir-open"
          aria-current={open?.kind === "skill" && open.skill === skill && open.root === root ? "true" : undefined}
          onClick={() => setChosen({ kind: "skill", name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}), ...(root ? { root } : {}) })}
        >
          <SkillTile size={compact ? "sm" : "md"} slug={skill.name} name={skillTitle} cover={cover} plugin={pluginTile} />
          <span className="skills-dir-label">
            <span className="skills-dir-title">
              <span className="skills-dir-name">{skillTitle}</span>
              {skill.update ? (
                <span className="skills-pill is-accent">{t("skills.update")}</span>
              ) : skill.scope === "global" && skill.mode === "on-demand" && !disabled ? (
                <span className="skills-pill">{t("skills.onDemandBadge")}</span>
              ) : disabled && !local ? (
                <span className="skills-pill">{t("skills.disabled")}</span>
              ) : null}
            </span>
            <span className="skills-dir-meta">{skill.scope === "plugin" ? pluginName(skill.plugin!) : skill.scope === "builtin" ? "OhMyGame" : skillDesc || t("skills.noDescription")}</span>
          </span>
        </button>
        {local && skill.scope === "global" ? (
          <Switch
            size="sm"
            checked={!disabled}
            disabled={toggling !== undefined}
            label={t("skills.enableLabel", { name: skillTitle })}
            onChange={(on) => void toggleGlobal(rowKey, [skill.name], on)}
          />
        ) : null}
      </li>
    );
  };
  const renderEntry = (entry: InstalledEntry, compact = false) => (entry.kind === "pack" ? packRow(entry) : skillRow(entry.skill, entry.root, compact));
  const group = (key: string, title: string, rows: ReactNode) => (
    <section key={key} className="skills-dir-group" aria-label={title}>
      <div className="skills-dir-group-head">
        <h2>{title}</h2>
      </div>
      <ul className="skills-dir-list">{rows}</ul>
    </section>
  );

  const splitRef = useRef<HTMLDivElement>(null);
  const saveDirWidth = (next: number) => {
    const clamped = clampDirWidth(next);
    setDirWidth(clamped);
    keepWindowChoice(DIR_WIDTH_KEY, clamped === DIR_WIDTH_DEFAULT ? null : String(clamped));
  };
  const onResizerPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStart.current = { x: event.clientX, width: dirWidth };
    setResizingDir(true);
  };
  const onResizerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    if (!start) return;
    const next = clampDirWidth(start.width + (event.clientX - start.x));
    splitRef.current?.style.setProperty("--skills-dir-width", `${next}px`);
  };
  const onResizerPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    if (!start) return;
    dragStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setResizingDir(false);
    saveDirWidth(start.width + (event.clientX - start.x));
  };

  const installed = () => {
    if (!globalEntries.length && !projects.length && !bundled.length) return words ? <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} /> : <Empty fill art={<GameIcon name="book" tone="neutral" size={40} />} title={t("skills.none")} />;
    return (
      <div
        ref={splitRef}
        className={`skills-installed-split${resizingDir ? " is-resizing" : ""}`}
        style={{ "--skills-dir-width": `${dirWidth}px` } as CSSProperties}
        data-compact={narrow || undefined}
      >
        <aside className="skills-dir" aria-label={t("skills.installedTab")} hidden={narrow && !!open}>
          {local && hasUpdates ? (
            <div className="skills-updates-strip" role="status">
              <span className="skills-updates-label">
                <span className="skills-updates-dot" aria-hidden="true" />
                <span>{t("skills.updatesAvailableCount", { count: outdatedAll.length })}</span>
              </span>
              <Button size="sm" variant="ghost" disabled={updatingAll} icon={updatingAll ? <Spinner size="xs" /> : undefined} onClick={() => void updateAllOutdated()}>
                {t("skills.updateAll")}
              </Button>
            </div>
          ) : null}
          {globalEntries.length ? group("global", t("skills.everyProject"), globalEntries.map((entry) => renderEntry(entry))) : null}
          {projects.length ? (
            <section className="skills-dir-group" aria-labelledby={`${projectsId}-title`}>
              <div className="skills-dir-group-head">
                <button type="button" id={`${projectsId}-title`} className="skills-from-plugins-toggle" aria-expanded={projectsShown} aria-controls={projectsId} onClick={() => setProjectsOpen(!projectsShown)}>
                  <ChevronRight size="xs" className="skills-from-plugins-caret" />
                  {t("skills.projectSkills")}
                  <span>{projectSkillCount}</span>
                </button>
              </div>
              {projectsShown ? (
                <div id={projectsId} className="skills-project-groups">
                  {projects.map((project, index) => {
                    const count = project.entries.reduce((acc, entry) => acc + (entry.kind === "pack" ? entry.skills.length : 1), 0);
                    const hasChosen = chosen?.root === project.root;
                    const defaultCollapsed = index > 0 && !hasChosen;
                    const expanded = Boolean(words) || hasChosen || !(projectCollapsed[project.root] ?? defaultCollapsed);
                    return (
                      <div key={project.root} className="skills-project-subgroup">
                        <button
                          type="button"
                          className="skills-project-toggle"
                          aria-expanded={expanded}
                          onClick={() => setProjectCollapsed((current) => ({ ...current, [project.root]: expanded }))}
                        >
                          <ChevronRight size="xs" className="skills-from-plugins-caret" />
                          <span className="skills-project-toggle-name">{projectDisplayName(project)}</span>
                          <span className="skills-project-toggle-count">{count}</span>
                        </button>
                        {expanded ? <ul className="skills-dir-list">{project.entries.map((entry) => renderEntry(entry, true))}</ul> : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>
          ) : null}
          {bundled.length ? (
            <section className="skills-dir-group" aria-labelledby={`${bundledId}-title`}>
              <div className="skills-dir-group-head">
                <button type="button" id={`${bundledId}-title`} className="skills-from-plugins-toggle" aria-expanded={bundledShown} aria-controls={bundledId} onClick={() => setBundledOpen(!bundledShown)}>
                  <ChevronRight size="xs" className="skills-from-plugins-caret" />
                  {t("skills.bundled")}
                  <span>{bundled.length}</span>
                </button>
              </div>
              {bundledShown ? (
                <div id={bundledId}>
                  <ul className="skills-dir-list">{bundled.map((skill) => skillRow(skill, undefined, true))}</ul>
                </div>
              ) : null}
            </section>
          ) : null}
        </aside>
        {!narrow ? (
          <div
            className="skills-split-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t("skills.resizeList")}
            aria-valuenow={dirWidth}
            aria-valuemin={DIR_WIDTH_MIN}
            aria-valuemax={DIR_WIDTH_MAX}
            tabIndex={0}
            onPointerDown={onResizerPointerDown}
            onPointerMove={onResizerPointerMove}
            onPointerUp={onResizerPointerEnd}
            onPointerCancel={onResizerPointerEnd}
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
        <section className="skills-reader" aria-label={t("skills.detailPane")} hidden={!open}>
          {narrow && open ? (
            <div className="skills-reader-narrow-back">
              <IconButton size="sm" label={t("skills.installedTab")} onClick={() => setChosen(undefined)}>
                <ChevronLeft size="md" />
              </IconButton>
            </div>
          ) : null}
          {open?.kind === "pack" ? (
            <div className="skills-reader-scroll">
              <InstalledCollectionPage
                key={`pack:${open.pack.root ?? open.pack.scope}/${open.pack.collection.id}`}
                pack={open.pack}
                categories={packCategoriesOf(open.pack)}
                projectName={projectOf(open.pack.root)}
                narrow={narrow}
                titleOf={titleOf}
                summaryOf={summaryOf}
                coverOf={(skill) => coverOf(skill, open.pack.root)}
                toggling={toggling !== undefined}
                onToggle={(names, enabled) => toggleGlobal(`pack:${open.pack.collection.id}`, names, enabled)}
                onOpenSkill={(skill) => setChosen({ kind: "skill", name: skill.name, scope: skill.scope, ...(open.pack.root ? { root: open.pack.root } : {}) })}
                onChanged={async () => {
                  await loadMarket();
                  await load();
                }}
                onRemoved={async () => {
                  setChosen(undefined);
                  await loadMarket();
                  await load();
                }}
              />
            </div>
          ) : open?.kind === "skill" ? (
            <div className="skills-reader-scroll">
              <SkillPage
                key={`${open.root ?? open.skill.scope}/${open.skill.plugin ?? ""}/${open.skill.name}`}
                skill={open.skill}
                displayTitle={titleOf(open.skill)}
                displaySummary={summaryOf(open.skill)}
                cover={coverOf(open.skill, open.root)}
                motion={motionOf(open.skill)}
                marketReadmeTarget={marketReadmeTargetOf(open.skill)}
                categories={categoriesOf(open.skill)}
                pluginTile={pluginTileOf(open.skill)}
                marketCategories={market?.categories}
                backToPack={
                  open.fromPack
                    ? {
                        title: localizedText(open.fromPack.collection.displayName, open.fromPack.collection.title),
                        onBack: () => setChosen({ kind: "pack", collectionId: open.fromPack!.collection.id, scope: open.fromPack!.scope, ...(open.fromPack!.root ? { root: open.fromPack!.root } : {}) }),
                      }
                    : undefined
                }
                root={open.root}
                projectName={projectOf(open.root)}
                projects={projectList}
                studios={skillStudios}
                shadowedIn={new Set((listed?.projects ?? []).filter((project) => project.skills.some((each) => each.name === open.skill.name)).map((project) => project.root))}
                beside={(open.root ? listed?.projects.find((project) => project.root === open.root)?.skills : listed?.skills.filter((each) => each.scope === "global")) ?? []}
                usedIn={open.skill.scope === "plugin" ? t("skills.withPlugin", { name: pluginName(open.skill.plugin!) }) : open.skill.scope === "builtin" ? t("skills.withNext") : (projectOf(open.root) ?? t("skills.everyProject"))}
                narrow={narrow}
                toggling={toggling !== undefined}
                onToggleGlobal={open.skill.scope === "global" ? (enabled) => toggleGlobal(`skill:${open.skill.name}`, [open.skill.name], enabled) : undefined}
                onRemoved={async () => {
                  setChosen(open.fromPack ? { kind: "pack", collectionId: open.fromPack.collection.id, scope: open.fromPack.scope, ...(open.fromPack.root ? { root: open.fromPack.root } : {}) } : undefined);
                  await loadMarket();
                  await load();
                }}
                onMoved={async (next) => {
                  setChosen(next);
                  await load();
                }}
                onUpdated={async () => {
                  await loadMarket();
                  await load();
                }}
              />
            </div>
          ) : null}
        </section>
      </div>
    );
  };

  // Mine: two clear sections — managed Skill Studios and externally dev-linked folders, aligned with Plugins › Mine.
  const openExternalFolder = async (skill: Skill) => {
    setFailed(undefined);
    try {
      await engine.run("skill_open", { name: skill.name, scope: "global" });
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const transferExternalSkill = async (skill: Skill, action: "copy" | "move") => {
    if (!(await confirmExternalSkillStudio(confirm, titleOf(skill), action))) return;
    setExternalBusy(skill.name);
    setFailed(undefined);
    try {
      const result = await engine.run("skill_studio", { name: skill.name, scope: "global", action });
      const data = result.data as { projectName: string };
      await refreshProjects();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setFailed(failure(cause));
      setExternalBusy(undefined);
    }
  };
  const unlinkExternalSkill = async (skill: Skill) => {
    const confirmed = await confirm({
      title: t("skills.unlinkTitle", { name: titleOf(skill) }),
      description: t("skills.unlinkHint"),
      confirmLabel: t("skills.unlink"),
      danger: true,
    });
    if (!confirmed) return;
    setExternalBusy(skill.name);
    setFailed(undefined);
    try {
      await engine.run("skill_remove", { name: skill.name }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setExternalBusy(undefined);
    }
  };

  const mine = () => {
    const devSkills = globalSkills.filter((skill) => skill.dev);
    const linkedInStudio = (studio: Project) => devSkills.filter((skill) => skill.source && within(studio.root, skill.source) !== undefined);
    const studioRows = skillStudios
      .map((studio) => {
        const linked = linkedInStudio(studio);
        const info = studio.skillInfo;
        const count = info?.skills.length ?? 0;
        const title = projectDisplayName(studio);
        const about = (info?.summary ? wordsIn(info.summary) : "") || info?.description || t("skills.studioDefaultAbout");
        const cover = info?.cover ? fileUrl(studio.root, info.cover, info.coverVersion) : undefined;
        const searchText = [
          title,
          about,
          studio.name,
          info?.slug,
          info?.name,
          allWords(info?.displayName),
          allWords(info?.summary),
          ...(info?.skills ?? []),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return {
          key: studio.root,
          slug: info?.slug ?? studio.name,
          title,
          about,
          cover,
          lifecycle: skillStudioLifecycleText(count, linked),
          runStatus: projectRunStatus(alerts, studio.root),
          href: projectPath(studio),
          searchText,
        };
      })
      .filter((row) => !words || row.searchText.includes(words));

    const externalDevRows = devSkills
      .filter((skill) => !skillStudios.some((studio) => skill.source && within(studio.root, skill.source) !== undefined))
      .map((skill) => {
        const title = titleOf(skill);
        const about = summaryOf(skill) || t("skills.noDescription");
        const lifecycle = isGlobalDisabled(skill)
          ? t("skills.disabled")
          : skill.mode === "on-demand"
            ? t("skills.modeOnDemand")
            : t("skills.modeAlways");
        const searchText = [title, about, skill.name, skill.description, skill.source, allWords(displayNameOf(skill)), allWords(summaryMapOf(skill))]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return {
          key: `dev:${skill.name}`,
          skill,
          slug: skill.name,
          title,
          about,
          cover: coverOf(skill),
          lifecycle,
          sourcePath: skill.source ? shortFolderPath(skill.source) : undefined,
          detailHref: `/skills?${new URLSearchParams({ name: skill.name, scope: "global" })}`,
          searchText,
        };
      })
      .filter((row) => !words || row.searchText.includes(words));

    const createPrimary = (
      <Button variant="primary" icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating || !local} onClick={() => void createWithAi()}>
        {t("skills.makeWithAi")}
      </Button>
    );
    const createSecondary = (
      <Button variant="secondary" size="sm" icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating || !local} onClick={() => void createWithAi()}>
        {t("skills.makeWithAi")}
      </Button>
    );
    if (!studioRows.length && !externalDevRows.length) {
      return words ? (
        <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} />
      ) : (
        <Empty fill art={<GameIcon name="book" tone="neutral" size={40} />} title={t("skills.noneMine")} action={local ? createPrimary : undefined} />
      );
    }
    return (
      <div className="skills-mine">
        {studioRows.length || !words ? (
          <section className="skills-mine-section" aria-label={t("skills.mineStudios")}>
            <div className="skills-mine-head">
              <h2>{t("skills.mineStudios")}</h2>
              {local ? createSecondary : null}
            </div>
            {studioRows.length ? (
              <div className="skills-store-list" role="list">
                {studioRows.map((row) => (
                  <div key={row.key} className="skills-store-row" role="listitem">
                    <a className="skills-row-main" href={row.href} onClick={(event) => follow(event, row.href)}>
                      <SkillTile slug={row.slug} name={row.title} cover={row.cover} size="lg" />
                      <span className="skills-row-body">
                        <span className="skills-row-title-line">
                          <strong className="skills-row-name">{row.title}</strong>
                        </span>
                        <span className="skills-row-desc">{row.about}</span>
                        <span className="skills-row-meta">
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
                    <div className="skills-row-action">
                      <button type="button" className="skills-action-pill is-open" onClick={() => navigate(row.href)}>
                        {t("skills.open")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {externalDevRows.length ? (
          <section className="skills-mine-section" aria-label={t("skills.mineLinked")}>
            <div className="skills-mine-head">
              <h2>{t("skills.mineLinked")}</h2>
            </div>
            <div className="skills-store-list" role="list">
              {externalDevRows.map((row) => {
                const busy = externalBusy === row.skill.name;
                return (
                  <div key={row.key} className="skills-store-row" role="listitem">
                    <a className="skills-row-main" href={row.detailHref} onClick={(event) => followFromMine(row.detailHref, event)}>
                      <SkillTile slug={row.slug} name={row.title} cover={row.cover} size="lg" />
                      <span className="skills-row-body">
                        <span className="skills-row-title-line">
                          <strong className="skills-row-name">{row.title}</strong>
                        </span>
                        <span className="skills-row-desc">{row.about}</span>
                        <span className="skills-row-meta">
                          <span className="mine-meta-text">{row.lifecycle}</span>
                          {row.sourcePath ? (
                            <>
                              <span className="mine-meta-sep" aria-hidden="true">·</span>
                              <span className="mine-meta-path" title={row.skill.source}>
                                {row.sourcePath}
                              </span>
                            </>
                          ) : null}
                        </span>
                      </span>
                    </a>
                    <div className="skills-row-action">
                      <button type="button" className="skills-action-pill is-open" disabled={busy} onClick={() => followFromMine(row.detailHref)}>
                        {t("skills.view")}
                      </button>
                      {local ? (
                        <DropdownMenu
                          placement="bottom-end"
                          items={[
                            { label: t("skills.showInFolder"), icon: <FolderOpen size="sm" />, disabled: busy, onSelect: () => void openExternalFolder(row.skill) },
                            { label: t("skills.copyToStudio"), icon: <Copy size="sm" />, disabled: busy, onSelect: () => void transferExternalSkill(row.skill, "copy") },
                            { label: t("skills.moveToStudio"), icon: <ArrowLeftRight size="sm" />, disabled: busy, onSelect: () => void transferExternalSkill(row.skill, "move") },
                            "separator",
                            { label: t("skills.unlink"), icon: <Trash2 size="sm" />, danger: true, disabled: busy, onSelect: () => void unlinkExternalSkill(row.skill) },
                          ]}
                          trigger={(props) => (
                            <IconButton {...props} size="sm" label={t("skills.more", { name: row.title })} disabled={busy}>
                              {busy ? <Spinner size="xs" /> : <MoreHorizontal size="md" />}
                            </IconButton>
                          )}
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    );
  };

  const searchPlaceholder =
    tab === "installed" ? t("skills.searchInstalled") : tab === "mine" ? t("skills.searchMine") : t("skills.search");
  const split = tab === "installed" && ((!listed && !failed) || Boolean(listed && (globalEntries.length > 0 || projects.length > 0 || bundled.length > 0)));
  return (
    <>
      <section className={`skills-page plugins-page page-wide${split ? " is-split" : ""}`}>
        <PageHeader
          title={t("skills.title")}
          lead={
            <Tabs<SkillsTab>
              variant="pills"
              label={t("skills.title")}
              value={tab}
              onChange={(next) => {
                setTab(next);
                setQuery("");
              }}
              tabs={[
                { value: "discover", label: t("skills.discoverTab") },
                { value: "installed", label: t("skills.installedTab"), attention: hasUpdates ? t("skills.updatesAvailable") : undefined },
                {
                  value: "mine",
                  label: t("skills.mineTab"),
                  attention: mineActivity ? t(`projectCard.${mineActivity}`) : undefined,
                  attentionTone: studioAttentionTone(mineActivity),
                },
              ]}
            />
          }
          actions={
            <div className="skills-toolbar">
              <SearchInput value={query} onChange={setQuery} placeholder={searchPlaceholder} label={searchPlaceholder} />
              <IconButton label={t("plugins.refresh")} disabled={refreshing} onClick={() => void refreshAll()}>
                {refreshing ? <Spinner size="sm" /> : <RefreshCw size="sm" />}
              </IconButton>
              {local ? (
                <DropdownMenu
                  placement="bottom-end"
                  items={[
                    { label: t("skills.makeWithAi"), icon: <Sparkles size="sm" />, disabled: creating, onSelect: () => void createWithAi() },
                    "separator",
                    { label: t("skills.addFromGitHub"), icon: <Globe2 size="sm" />, onSelect: () => setAdding("github") },
                    { label: t("skills.addFromComputer"), icon: <Monitor size="sm" />, onSelect: () => setAdding("computer") },
                  ]}
                  trigger={(props) => (
                    <Button {...props} variant="primary" icon={<CirclePlus size="sm" />}>
                      {t("skills.add")}
                    </Button>
                  )}
                />
              ) : null}
            </div>
          }
        />
        {tab === "discover" ? (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.discoverTab")}>
            <SkillDiscover
              market={market}
              failed={marketFailed}
              query={query}
              projects={projectList}
              initialOpen={discoverOpen}
              onInitialOpenConsumed={() => {
                setDiscoverOpen(undefined);
                if (new URLSearchParams(location.search).has("open")) history.replaceState(null, "", location.pathname);
              }}
              onRetry={() => void refreshAll()}
              onInstalled={() => installedFromDiscover()}
              onOpenInstalled={openFromDiscover}
            />
          </div>
        ) : tab === "mine" ? (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.mineTab")}>
            {failed ? <Alert tone="danger" title={failed} /> : null}
            {mine()}
          </div>
        ) : (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.installedTab")}>
            {listed ? (
              <>
                {failed ? <Alert tone="danger" title={failed} /> : null}
                {installed()}
              </>
            ) : failed ? (
              <Empty fill tone="error" title={t("skills.loadFailed")} description={failed} action={<Button onClick={() => void load()}>{t("common.retry")}</Button>} />
            ) : (
              <Loading />
            )}
          </div>
        )}
      </section>
      {adding === "github" || adding === "computer" ? <AddSkill from={adding} projects={projectList} onClose={() => setAdding(undefined)} onInstalled={(name, target) => void addedHere(name, target)} /> : null}
      {confirmDialog}
    </>
  );
}

/** Claude-only `.claude/skills` items are read-only here: move, publish, and remove operate on `.agents/skills`. */
const isClaudeOnly = (skill: Skill) => skill.agents.length === 1 && skill.agents[0] === "claude";
/** One the person made or added from their own files, which they may publish: not from the market or someone's GitHub. */
const isOwn = (skill: Skill) => (skill.scope === "global" || skill.scope === "project") && !isClaudeOnly(skill) && !skill.source?.startsWith("market:") && !skill.source?.startsWith("github:");

const githubRepoUrl = (source: string | undefined): string | undefined => {
  const match = source ? /^github:([\w.-]+\/[\w.-]+)/.exec(source) : null;
  return match ? `https://github.com/${match[1]}` : undefined;
};

/** An installed Skill collection in Installed: single-column README-first reader, member list with switches, and quiet footer metadata. */
function InstalledCollectionPage({
  pack,
  categories,
  projectName,
  narrow,
  titleOf,
  summaryOf,
  coverOf,
  toggling,
  onToggle,
  onOpenSkill,
  onChanged,
  onRemoved,
}: {
  pack: InstalledPack;
  categories: string[];
  projectName?: string;
  narrow: boolean;
  titleOf: (skill: Skill) => string;
  summaryOf: (skill: Skill) => string;
  coverOf: (skill: Skill) => string | undefined;
  toggling: boolean;
  onToggle: (names: string[], enabled: boolean) => Promise<void>;
  onOpenSkill: (skill: Skill) => void;
  onChanged: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const [failed, setFailed] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const [section, setSection] = useState<"about" | "skills">("about");
  const [descExpanded, setDescExpanded] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const readme = useMarketReadme({ kind: "collection", id: pack.collection.id, readme: pack.collection.readme, readmes: pack.collection.readmes });
  const local = useCanManageHost();
  const client = useMemo(() => (pack.root ? projectClient(pack.root) : engine), [pack.root]);
  const outdated = pack.skills.filter((skill) => skill.update);
  const usedIn = projectName ?? t("skills.everyProject");
  const allDisabled = pack.scope === "global" && pack.skills.every(isGlobalDisabled);
  const canToggle = local && pack.scope === "global";
  const packTitle = localizedText(pack.collection.displayName, pack.collection.title);
  const packDescription = localizedText(pack.collection.summary, pack.collection.description);
  const repo = skillRepoLink(pack.collection.repository);

  const updateAll = async () => {
    if (!outdated.length) return;
    setUpdating(true);
    setFailed(undefined);
    try {
      const updated = await runSkillUpdates(
        outdated.map((skill) => ({ name: skill.name, root: pack.root, project: pack.scope === "project" })),
        { title: t("skills.updateTitle", { name: packTitle }), confirmLabel: t("skills.update") },
        confirm,
      );
      if (updated) await onChanged();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdating(false);
    }
  };

  const removePack = async () => {
    const confirmed = await confirm({
      title: t("skills.removeTitle", { name: packTitle }),
      description: projectName
        ? t("skills.removePackFromProject", { count: pack.skills.length, project: projectName })
        : t("skills.removePackFromEveryProject", { count: pack.skills.length }),
      confirmLabel: t("skills.remove"),
      danger: true,
    });
    if (!confirmed) return;
    setFailed(undefined);
    try {
      for (const skill of pack.skills) {
        await client.run("skill_remove", { name: skill.name, ...(pack.scope === "project" ? { project: true } : {}) }, { yes: true });
      }
      await onRemoved();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };

  const membersList = (
    <ul className="skills-open-list">
      {pack.skills.map((skill) => {
        const skillDisabled = isGlobalDisabled(skill);
        const memberTitle = titleOf(skill);
        const memberDesc = summaryOf(skill);
        return (
          <li key={skill.name} className={`skills-open-item${skillDisabled ? " is-disabled" : ""}`}>
            <button type="button" className="skills-open-row" onClick={() => onOpenSkill(skill)}>
              <SkillTile slug={skill.name} name={memberTitle} cover={coverOf(skill)} />
              <span className="skills-open-row-text">
                <strong>
                  {memberTitle}
                  {marketIdOf(skill) === pack.collection.id ? <em>{t("skillDiscover.lead")}</em> : null}
                </strong>
                <small>{memberDesc || t("skills.noDescription")}</small>
              </span>
              {skill.update ? <span className="skills-pill is-accent">{t("skills.update")}</span> : null}
              {!canToggle ? <ChevronRight size="sm" className="skills-open-row-go" aria-hidden="true" /> : null}
            </button>
            {canToggle ? (
              <Switch
                size="sm"
                checked={!skillDisabled}
                disabled={toggling}
                label={t("skills.enableLabel", { name: memberTitle })}
                onChange={(on) => void onToggle([skill.name], on)}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  const longPackDesc = packDescription.length > 120;

  return (
    <article className="skills-reader-article">
      <header className="skills-reader-head">
        <SkillTile slug={pack.collection.id} name={packTitle} cover={pack.collection.cover} size="lg" />
        <div className="skills-reader-head-copy">
          <h1>
            <span>{packTitle}</span>
          </h1>
          <div>
            <p className={`skills-reader-desc${longPackDesc && !descExpanded ? " is-clamped" : ""}`}>{packDescription}</p>
            {longPackDesc ? (
              <button type="button" className="skills-desc-toggle" onClick={() => setDescExpanded((v) => !v)}>
                {t(descExpanded ? "skills.showLess" : "skills.showMore")}
              </button>
            ) : null}
          </div>
          <div className="skills-meta-strip">
            <span>{usedIn}</span>
            <span>{t("skills.sourceMarket")}</span>
            <span>{t("skillDiscover.count", { count: pack.skills.length })}</span>
            {repo ? (
              <a href={repo.href} title={repo.href} target="_blank" rel="noreferrer" className="skills-rail-link">
                <span>{repo.label}</span>
                <ExternalLink size="xs" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        </div>
        {local ? (
          <div className="skills-reader-actions">
            {outdated.length ? (
              <Button variant="primary" disabled={updating} icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void updateAll()}>
                {t("skills.update")}
              </Button>
            ) : null}
            {narrow && canToggle ? (
              <Switch
                checked={!allDisabled}
                disabled={toggling}
                label={t("skills.enableLabel", { name: packTitle })}
                onChange={(on) =>
                  void onToggle(
                    pack.skills.filter((skill) => (on ? isGlobalDisabled(skill) : !isGlobalDisabled(skill))).map((skill) => skill.name),
                    on,
                  )
                }
              />
            ) : null}
            <DropdownMenu
              placement="bottom-end"
              items={[{ label: t("skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void removePack() }]}
              trigger={(props) => (
                <IconButton {...props} label={t("skills.more", { name: packTitle })}>
                  <MoreHorizontal size="md" />
                </IconButton>
              )}
            />
          </div>
        ) : null}
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {allDisabled ? (
        <Alert
          tone="info"
          title={t("skills.disabledPackNotice")}
          action={
            canToggle ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={toggling}
                onClick={() => void onToggle(pack.skills.filter(isGlobalDisabled).map((skill) => skill.name), true)}
              >
                {t("skills.reEnable")}
              </Button>
            ) : undefined
          }
        />
      ) : null}

      {readme.text ? (
        <>
          <div className="skills-reader-tabs-bar">
            <Tabs<"about" | "skills">
              variant="underline"
              label={packTitle}
              value={section}
              onChange={setSection}
              tabs={[
                { value: "about", label: t("skills.about") },
                { value: "skills", label: t("skillDiscover.collectionSkills"), count: pack.skills.length },
              ]}
            />
          </div>
          {section === "about" ? (
            <div className="skills-reader-body">
              {pack.collection.cover ? (
                <div className="skills-reader-media">
                  <MarketCover cover={pack.collection.cover} categories={categories} large />
                </div>
              ) : null}
              <div className="skill-markdown">
                <Markdown text={cleanSkillReadme(readme.text)} levels />
              </div>
            </div>
          ) : (
            <div className="skills-reader-body">{membersList}</div>
          )}
        </>
      ) : (
        <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
          <h2>{t("skillDiscover.collectionSkills")}</h2>
          {membersList}
        </section>
      )}
      {confirmDialog}
    </article>
  );
}

/** One Skill in Installed: full-width single-column README-first reader, inline Activation control, full-width Files tab, and quiet footer. */
function SkillPage({
  skill,
  displayTitle,
  displaySummary,
  cover,
  motion,
  marketReadmeTarget,
  categories,
  pluginTile,
  marketCategories,
  backToPack,
  root,
  projectName,
  projects,
  studios,
  shadowedIn,
  usedIn,
  beside,
  narrow,
  toggling,
  onToggleGlobal,
  onRemoved,
  onMoved,
  onUpdated,
}: {
  skill: Skill;
  displayTitle: string;
  displaySummary: string;
  cover?: string;
  motion?: string;
  marketReadmeTarget?: MarketReadmeTarget;
  categories?: readonly string[];
  pluginTile?: { slug: string; name: string; icon?: string };
  marketCategories?: { id: string; name: Record<string, string> }[];
  backToPack?: { title: string; onBack: () => void };
  root?: string;
  projectName?: string;
  projects: Project[];
  studios: Project[];
  shadowedIn: ReadonlySet<string>;
  usedIn: string;
  beside: Skill[];
  narrow: boolean;
  toggling: boolean;
  onToggleGlobal?: (enabled: boolean) => Promise<void>;
  onRemoved: () => Promise<void>;
  onMoved: (next: Chosen) => Promise<void>;
  onUpdated: () => Promise<void>;
}) {
  const [shown, setShown] = useState<{ skill?: Skill; text?: string; readme?: string; readmeFile?: string; files: string[] }>();
  const [failed, setFailed] = useState<string>();
  const [tab, setTab] = useState<"about" | "files">("about");
  const [descExpanded, setDescExpanded] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const [publishing, setPublishing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [trying, setTrying] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [studioBusy, setStudioBusy] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const client = useMemo(() => (root ? projectClient(root) : engine), [root]);
  const local = useCanManageHost();
  const claudeOnly = isClaudeOnly(skill);
  const manageable = local && (skill.scope === "global" || skill.scope === "project");
  const removable = manageable && !claudeOnly;
  const detailed = shown?.skill ?? skill;
  const devStudio = skill.scope === "global" && skill.dev && skill.source ? studios.find((each) => within(each.root, skill.source!) !== undefined) : undefined;
  const externalDev = Boolean(local && skill.scope === "global" && skill.dev && !devStudio);
  const canEditOwnGlobal = local && skill.scope === "global" && isOwn(skill) && !skill.dev;
  const ownBeside = beside.filter((each) => isOwn(each) && each.scope === skill.scope);
  // Drive update availability from the refreshed `skill_list` entry rather than a cached `skill_show` snapshot.
  const availableUpdate = skill.update;
  const tryPrompt = `@${skill.name} `;

  const openInStudio = async (action: "move" | "copy") => {
    setStudioBusy(true);
    setFailed(undefined);
    try {
      const result = await client.run("skill_studio", {
        name: skill.name,
        scope: skill.scope,
        ...(skill.plugin ? { plugin: skill.plugin } : {}),
        action,
      });
      const data = result.data as { projectName: string };
      await refreshProjects();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setFailed(failure(cause));
      setStudioBusy(false);
    }
  };
  const confirmExternalStudio = async (action: "copy" | "move") => {
    if (await confirmExternalSkillStudio(confirm, displayTitle, action)) await openInStudio(action);
  };
  const changeGlobalMode = async (mode: "always" | "on-demand") => {
    setModeBusy(true);
    setFailed(undefined);
    try {
      await engine.run("skill_mode", { name: skill.name, mode });
      await onUpdated();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setModeBusy(false);
    }
  };
  const adoptClaudeToAgents = async () => {
    setStudioBusy(true);
    setFailed(undefined);
    try {
      await client.run("skill_move", { name: skill.name, to: "agents" }, { yes: true });
      await onUpdated();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setStudioBusy(false);
    }
  };

  const locale = language();
  useEffect(() => {
    let current = true;
    client.run("skill_show", { name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}), locale }).then(
      (result) => current && setShown(result.data as { skill?: Skill; text?: string; readme?: string; readmeFile?: string; files: string[] }),
      (cause: unknown) => current && setFailed(failure(cause)),
    );
    return () => {
      current = false;
    };
  }, [client, skill.name, skill.scope, skill.plugin, skill.version, locale]);

  const remove = async () => {
    const project = skill.scope === "project";
    const confirmed = skill.dev
      ? await confirm({
          title: t("skills.unlinkTitle", { name: displayTitle }),
          description: t("skills.unlinkHint"),
          confirmLabel: t("skills.unlink"),
          danger: true,
        })
      : await confirm({
          title: t("skills.removeTitle", { name: skill.name }),
          description: project ? t("skills.removeFromProject", { project: usedIn }) : t("skills.removeFromEveryProject"),
          confirmLabel: t("skills.remove"),
          danger: true,
        });
    if (!confirmed) return;
    try {
      await client.run("skill_remove", { name: skill.name, ...(project ? { project: true } : {}) }, { yes: true });
      await onRemoved();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const share = async () => {
    setFailed(undefined);
    try {
      await client.run("skill_move", { name: skill.name, to: "global" }, { yes: true });
      await onMoved({ kind: "skill", name: skill.name, scope: "global" });
    } catch (cause) {
      if ((cause as { body?: { code?: string } }).body?.code === "conflict") {
        if (!(await confirm({ title: t("skillDiscover.replaceTitle", { name: skill.name }), description: failure(cause), confirmLabel: t("skillDiscover.replace") }))) return;
        try {
          await client.run("skill_move", { name: skill.name, to: "global", replace: true }, { yes: true });
          await onMoved({ kind: "skill", name: skill.name, scope: "global" });
        } catch (inner) {
          setFailed(failure(inner));
        }
      } else setFailed(failure(cause));
    }
  };
  const openFolder = async () => {
    setFailed(undefined);
    try {
      await client.run("skill_open", { name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}) });
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const update = async () => {
    setUpdating(true);
    setFailed(undefined);
    try {
      const updated = await runSkillUpdates(
        [{ name: skill.name, root, project: skill.scope === "project" }],
        { title: t("skills.updateTitle", { name: skill.name }), confirmLabel: t("skills.update") },
        confirm,
      );
      if (updated) await onUpdated();
    } catch (cause) {
      setFailed(failure(cause));
    } finally {
      setUpdating(false);
    }
  };
  const trySkill = () => {
    if (skill.scope === "project" && projectName) navigate(`${projectPath({ name: projectName })}?${new URLSearchParams({ try: tryPrompt })}`);
    else setTrying(true);
  };
  const source = detailed.id ? `${t("skills.sourceMarket")} · ${detailed.id}` : detailed.source;
  const sourceHref = githubRepoUrl(detailed.source);
  const globallyDisabled = isGlobalDisabled(skill);
  const localReadme = shown?.readme ? cleanSkillReadme(shown.readme) : "";
  const marketReadme = useMarketReadme(shown && !localReadme ? marketReadmeTarget : undefined);
  const waitingMarketReadme = Boolean(shown && !localReadme && marketReadme.loading);
  const aboutMarkdown =
    shown && !waitingMarketReadme
      ? localReadme || cleanSkillReadme(marketReadme.text || "") || cleanSkillReadme(stripSkillFrontmatter(shown.text ?? ""))
      : "";
  const activeMode = skill.mode ?? "always";

  const summaryText = displaySummary || t("skills.noDescription");
  const longSummary = summaryText.length > 120;
  const currentVersion = detailed.displayVersion;
  const nextVersion = skill.updateDisplayVersion;
  const updateDate = formatSkillDate(skill.updateAt);
  const versionMeta = currentVersion
    ? availableUpdate && nextVersion && nextVersion !== currentVersion
      ? `${formatSkillVersion(currentVersion)} → ${formatSkillVersion(nextVersion)}`
      : formatSkillVersion(currentVersion)
    : undefined;

  return (
    <article className="skills-reader-article">
      {backToPack ? (
        <button type="button" className="skills-open-back" onClick={backToPack.onBack}>
          <ChevronLeft size="sm" />
          {backToPack.title}
        </button>
      ) : null}
      <header className="skills-reader-head">
        <SkillTile slug={skill.name} name={displayTitle} cover={cover} plugin={pluginTile} size="lg" />
        <div className="skills-reader-head-copy">
          <h1>
            <span>{displayTitle}</span>
            {displayTitle !== skill.name ? <span className="skill-slug">{skill.name}</span> : null}
          </h1>
          <div>
            <p className={`skills-reader-desc${longSummary && !descExpanded ? " is-clamped" : ""}`}>{summaryText}</p>
            {longSummary ? (
              <button type="button" className="skills-desc-toggle" onClick={() => setDescExpanded((v) => !v)}>
                {t(descExpanded ? "skills.showLess" : "skills.showMore")}
              </button>
            ) : null}
          </div>
          <div className="skills-meta-strip">
            <span>{usedIn}</span>
            {versionMeta ? <span className="plugins-mono">{versionMeta}</span> : null}
            {!versionMeta && availableUpdate && updateDate ? (
              <span>
                {t("skills.updated")} {updateDate}
              </span>
            ) : null}
            {typeof detailed.size === "number" ? <span>{formatBytes(detailed.size)}</span> : null}
            {detailed.scripts ? <span>{t("skills.scriptsHint")}</span> : null}
            {claudeOnly ? <span>{t("skills.claudeOnly")}</span> : null}
            {detailed.installedAt ? (
              <span>
                {t("skills.installed")} {new Date(detailed.installedAt).toLocaleDateString(language(), { year: "numeric", month: "short", day: "numeric" })}
              </span>
            ) : null}
            {source ? (
              sourceHref ? (
                <a href={sourceHref} target="_blank" rel="noreferrer" className="skills-rail-link">
                  <span title={source}>{source}</span>
                  <ExternalLink size="xs" aria-hidden="true" />
                </a>
              ) : (
                <span title={source}>{source}</span>
              )
            ) : null}
          </div>
        </div>
        <div className="skills-reader-actions">
          {local && availableUpdate ? (
            <Button variant="primary" disabled={updating} icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void update()}>
              {t("skills.update")}
            </Button>
          ) : null}
          {!globallyDisabled ? (
            <Button variant={local && availableUpdate ? "secondary" : "primary"} icon={<Play size="sm" />} onClick={trySkill}>
              {t("skills.tryInProject")}
            </Button>
          ) : null}
          {skill.scope === "plugin" ? (
            <Button variant="secondary" onClick={() => navigate(`/plugins/${encodeURIComponent(skill.plugin!)}`)}>
              {t("skills.openPlugin")}
            </Button>
          ) : null}
          {narrow && local && onToggleGlobal ? (
            <Switch checked={!globallyDisabled} disabled={toggling} label={t("skills.enableLabel", { name: displayTitle })} onChange={(on) => void onToggleGlobal(on)} />
          ) : null}
          {local ? (
            <DropdownMenu
              placement="bottom-end"
              items={[
                ...(devStudio
                  ? [{ label: t("skills.editInStudio"), icon: <Sparkles size="sm" />, onSelect: () => navigate(projectPath(devStudio)) }]
                  : externalDev
                    ? [
                        { label: t("skills.copyToStudio"), icon: <Copy size="sm" />, disabled: studioBusy, onSelect: () => void confirmExternalStudio("copy") },
                        { label: t("skills.moveToStudio"), icon: <ArrowLeftRight size="sm" />, disabled: studioBusy, onSelect: () => void confirmExternalStudio("move") },
                      ]
                    : canEditOwnGlobal
                      ? [{ label: t("skills.editInStudio"), icon: <Sparkles size="sm" />, disabled: studioBusy, onSelect: () => void openInStudio("move") }]
                      : skill.scope === "project"
                        ? [{ label: t(claudeOnly ? "skills.importToStudio" : "skills.openInStudio"), icon: <Sparkles size="sm" />, disabled: studioBusy, onSelect: () => setPromoting(true) }]
                        : [{ label: t("skills.forkToStudio"), icon: <Sparkles size="sm" />, disabled: studioBusy, onSelect: () => void openInStudio("copy") }]),
                ...(manageable && isOwn(skill) ? [{ label: t("skillPublish.action"), onSelect: () => setPublishing(true) }] : []),
                ...(manageable && !claudeOnly && skill.scope === "project" ? [{ label: t("skills.moveToEveryProject"), onSelect: () => void share() }] : []),
                ...(manageable && !claudeOnly && !skill.dev && skill.scope === "global" && projects.length ? [{ label: t("skills.moveToProject"), onSelect: () => setMoving(true) }] : []),
                ...(manageable ? [{ label: t("skills.showInFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder() }] : []),
                ...(removable ? ["separator" as const, { label: t(skill.dev ? "skills.unlink" : "skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void remove() }] : []),
              ]}
              trigger={(props) => (
                <IconButton {...props} label={t("skills.more", { name: skill.name })}>
                  <MoreHorizontal size="md" />
                </IconButton>
              )}
            />
          ) : null}
        </div>
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {globallyDisabled ? (
        <Alert
          tone="info"
          title={t("skills.disabledNotice")}
          action={
            local && onToggleGlobal ? (
              <Button size="sm" variant="secondary" disabled={toggling} onClick={() => void onToggleGlobal(true)}>
                {t("skills.reEnable")}
              </Button>
            ) : undefined
          }
        />
      ) : null}

      <div className="skills-reader-tabs-bar">
        <Tabs<"about" | "files">
          variant="underline"
          label={skill.name}
          value={tab}
          onChange={setTab}
          tabs={[
            { value: "about", label: t("skills.about") },
            { value: "files", label: t("skills.files"), ...(shown ? { count: shown.files.length } : {}) },
          ]}
        />
        {local && skill.scope === "global" && !globallyDisabled ? (
          <Tooltip content={t(activeMode === "on-demand" ? "skills.modeOnDemandHint" : "skills.modeAlwaysHint")}>
            <div className="skills-activation-inline">
              <SegmentedControl<"always" | "on-demand">
                size="sm"
                label={t("skills.activationMode")}
                value={activeMode}
                disabled={modeBusy}
                onChange={(next) => {
                  if (!modeBusy && next !== activeMode) void changeGlobalMode(next);
                }}
                options={[
                  { value: "always", label: t("skills.modeAlways") },
                  { value: "on-demand", label: t("skills.modeOnDemand") },
                ]}
              />
            </div>
          </Tooltip>
        ) : null}
      </div>

      {!shown && !failed ? <Loading /> : null}
      {shown && tab === "about" ? (
        <div className="skills-reader-body">
          {cover || motion ? (
            <div className="skills-reader-media">
              <MarketCover cover={cover} motion={motion} categories={categories} large />
            </div>
          ) : null}
          {waitingMarketReadme ? (
            <div className="skills-m2-readme-skeleton" aria-hidden="true">
              <Skeleton width="42%" height={18} />
              <Skeleton width="100%" height={14} />
              <Skeleton width="92%" height={14} />
              <Skeleton width="76%" height={14} />
            </div>
          ) : aboutMarkdown ? (
            <div className="skill-markdown">
              <Markdown text={aboutMarkdown} levels />
            </div>
          ) : (
            <p className="skill-files-none">{t("skills.noPreview")}</p>
          )}
        </div>
      ) : null}
      {shown && tab === "files" ? (
        <div className="skills-reader-body">
          <SkillFiles client={client} skill={skill} files={shown.files} />
        </div>
      ) : null}

      {confirmDialog}
      {trying ? (
        <TryProject
          label={t("skills.tryIn")}
          description={t("plugins.promptAdded")}
          words={tryPrompt}
          query={{ try: tryPrompt }}
          exclude={skill.scope === "project" ? undefined : shadowedIn}
          onClose={() => setTrying(false)}
        />
      ) : null}
      {moving ? (
        <MoveToProjectDialog
          name={skill.name}
          projects={projects}
          onClose={() => setMoving(false)}
          onMoved={async (targetRoot) => {
            setMoving(false);
            await onMoved({ kind: "skill", name: skill.name, scope: "project", root: targetRoot });
          }}
        />
      ) : null}
      {promoting ? (
        <Dialog
          open
          size="sm"
          title={t(claudeOnly ? "skills.importDialogTitle" : "skills.promoteDialogTitle", { name: skill.name })}
          description={t(claudeOnly ? "skills.importDialogDescription" : "skills.promoteDialogDescription", { project: usedIn })}
          onClose={() => !studioBusy && setPromoting(false)}
          footer={
            <Button variant="ghost" disabled={studioBusy} onClick={() => setPromoting(false)}>
              {t("common.cancel")}
            </Button>
          }
        >
          <div className="skill-promote-options">
            {!claudeOnly ? (
              <button type="button" className="skill-promote-option" disabled={studioBusy} onClick={() => void openInStudio("move")}>
                <strong>{t("skills.promoteMoveTitle")}</strong>
                <small>{t("skills.promoteMoveHint")}</small>
              </button>
            ) : (
              <button
                type="button"
                className="skill-promote-option"
                disabled={studioBusy}
                onClick={() => void adoptClaudeToAgents().then(() => setPromoting(false))}
              >
                <strong>{t("skills.importToAgentsTitle")}</strong>
                <small>{t("skills.importToAgentsHint")}</small>
              </button>
            )}
            <button type="button" className="skill-promote-option" disabled={studioBusy} onClick={() => void openInStudio("copy")}>
              <strong>{t("skills.promoteCopyTitle")}</strong>
              <small>{t("skills.promoteCopyHint")}</small>
            </button>
          </div>
        </Dialog>
      ) : null}
      {publishing ? (
        <SkillPublish
          name={skill.name}
          project={skill.scope === "project"}
          choices={ownBeside.map((each) => each.name)}
          categories={marketCategories}
          categoriesBySkill={Object.fromEntries(ownBeside.map((each) => [each.name, each.categories]))}
          client={client}
          onClose={() => setPublishing(false)}
        />
      ) : null}
    </article>
  );
}

/** Move a global Skill into one specific game project (`omg skill move <name> --to project`). */
function MoveToProjectDialog({ name, projects, onClose, onMoved }: { name: string; projects: Project[]; onClose: () => void; onMoved: (root: string) => Promise<void> }) {
  const [target, setTarget] = useState(projects[0]?.root ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();

  const move = async () => {
    if (!target) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await projectClient(target).run("skill_move", { name, to: "project" }, { yes: true });
      await onMoved(target);
    } catch (cause) {
      if ((cause as { body?: { code?: string } }).body?.code === "conflict") {
        if (await confirm({ title: t("skillDiscover.replaceTitle", { name }), description: failure(cause), confirmLabel: t("skillDiscover.replace") })) {
          try {
            await projectClient(target).run("skill_move", { name, to: "project", replace: true }, { yes: true });
            await onMoved(target);
            return;
          } catch (inner) {
            setFailed(failure(inner));
          }
        }
      } else setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <>
      <Dialog
        open
        size="sm"
        title={t("skills.moveTitle", { name })}
        description={t("skills.moveHint")}
        onClose={() => !busy && onClose()}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" disabled={busy || !target} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void move()}>
              {t("skills.move")}
            </Button>
          </>
        }
      >
        <div className="skill-add-form">
          <Field label={t("skills.project")}>
            {({ id }) => <Select id={id} label={t("skills.project")} value={target} disabled={busy} onChange={setTarget} options={projects.map((project) => ({ value: project.root, label: projectDisplayName(project) }))} />}
          </Field>
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </div>
      </Dialog>
      {confirmDialog}
    </>
  );
}

/** A Skill's files beside the one chosen, as OhMyGame's: Markdown, text, and images previewed inline. */
function SkillFiles({ client, skill, files }: { client: typeof engine; skill: Skill; files: string[] }) {
  const [file, setFile] = useState("SKILL.md");
  const activeFile = files.includes(file) ? file : (files[0] ?? "SKILL.md");
  const [shown, setShown] = useState<{ file: string; version?: string; size: number; text?: string; image?: string; failed?: string }>();
  useEffect(() => {
    let current = true;
    client.run("skill_show", { name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}), file: activeFile }).then(
      (result) => current && setShown({ ...(result.data as { file: string; size: number; text?: string; image?: string }), version: skill.version }),
      (cause: unknown) => current && setShown({ file: activeFile, version: skill.version, size: 0, failed: failure(cause) }),
    );
    return () => {
      current = false;
    };
  }, [client, skill.name, skill.scope, skill.plugin, skill.version, activeFile]);
  const view = shown?.file === activeFile && shown.version === skill.version ? shown : undefined;
  return (
    <div className="skill-files">
      <ul className="skill-files-tree" aria-label={t("skills.files")}>
        {files.map((each) => (
          <li key={each} style={{ "--skill-file-depth": each.split("/").length - 1 } as CSSProperties}>
            <button type="button" aria-current={each === activeFile ? "true" : undefined} onClick={() => setFile(each)} title={each}>
              <FileText size="sm" />
              <span>{each.split("/").pop()}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="skill-files-view">
        <div className="skill-files-head">
          <strong>{activeFile}</strong>
          {view && !view.failed ? <span>{formatBytes(view.size)}</span> : null}
        </div>
        {!view ? (
          <Loading />
        ) : view.failed ? (
          <Alert tone="danger" title={view.failed} />
        ) : view.image ? (
          <div className="skill-files-media">
            <img src={view.image} alt={activeFile} />
          </div>
        ) : view.text === undefined ? (
          <p className="skill-files-none">{t("skills.noPreview")}</p>
        ) : /\.(?:md|markdown)$/i.test(activeFile) ? (
          <div className="skill-markdown">
            <Markdown text={activeFile === "SKILL.md" ? stripSkillFrontmatter(view.text) : view.text} levels />
          </div>
        ) : (
          <pre className="skill-files-text">{view.text}</pre>
        )}
      </div>
    </div>
  );
}
