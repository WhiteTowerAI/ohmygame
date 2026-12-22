// Skills (/skills): OhMyGame's page (skills.tsx, skill-detail.tsx) over `omg skill list --everywhere`, `show`,
// `enable` and `remove`; Discover and Add are in skill-discover.tsx. The tabs show at once, as the plugins page's,
// Discover first (Installed when the address names a Skill); each says while it loads. Installed lists global Skills
// under All projects (grouping market collections into pack rows with global on/off switches), then folded sections
// for per-project Skills and plugin/OhMyGame Skills; the open item shows its members or SKILL.md beside the list.
// Toggling and removing are for this computer, as plugins' are. A plugin's Skills go with the plugin, so they're
// managed on the plugins page.
import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import { ConfirmRequired } from "@omg/client";
import { keep, kept } from "../kept.ts";
import { navigate } from "../app.tsx";
import { engine, isGameProject, isLocal, onNewEvents, type Project, projectClient, projectDisplayName, projectKind } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { language, t, type Words, wordsIn } from "../i18n.ts";
import { within } from "../paths.ts";
import { ChevronLeft, ChevronRight, CirclePlus, ExternalLink, FileText, FolderOpen, Globe2, Monitor, MoreHorizontal, Play, RefreshCw, Search, Skill as SkillMark, Sparkles, Spinner, Trash2 } from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { Markdown } from "../markdown.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { PageFrame, PageHeader, projectPath, refreshProjects, useProjects, useSidebarLayout } from "../shell.tsx";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Loading, SearchInput, SegmentedControl, Select, Switch, Tabs, useConfirm } from "../ui/index.ts";
import { startProject } from "./new-game.tsx";
import { AddSkill, localizedText, type Market, type MarketCollection, searchableWords, SkillDiscover, type Target } from "./skill-discover.tsx";
import { SkillPublish } from "./skill-publish.tsx";
import { TryProject } from "./plugins.tsx";

type Scope = "builtin" | "plugin" | "global" | "project";

interface Skill {
  name: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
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
const isGlobalDisabled = (skill: Skill) => skill.scope === "global" && skill.off === "disabled";
/** The SKILL.md without its front matter, which the head shows as the name and description. */
const body = (text: string) => text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");

/** Skill / pack square tile: shows its cover picture (or plugin icon) when known, falling back to the Skill mark. */
function SkillTile({ cover, plugin, large = false }: { cover?: string; plugin?: { slug: string; name: string; icon?: string }; large?: boolean }) {
  const [broken, setBroken] = useState<string>();
  if (plugin) return <PluginTile slug={plugin.slug} name={plugin.name} icon={plugin.icon} size={large ? "lg" : undefined} />;
  return (
    <span className={`plugin-tile${large ? " plugin-tile-large" : ""} skill-icon`} aria-hidden="true">
      {cover && broken !== cover ? <img src={cover} alt="" onError={() => setBroken(cover)} /> : <SkillMark size={large ? "lg" : "md"} />}
    </span>
  );
}

type SkillsTab = "discover" | "installed" | "mine";

const skillTabFromQuery = (): SkillsTab | undefined => {
  const value = new URLSearchParams(location.search).get("tab");
  return value === "discover" || value === "installed" || value === "mine" ? value : undefined;
};

const chosenSkillFromQuery = (): Chosen | undefined => {
  const asked = new URLSearchParams(location.search);
  const name = asked.get("name");
  const scope = asked.get("scope") as Scope | null;
  return name && scope
    ? { kind: "skill", name, scope, ...(asked.get("plugin") ? { plugin: asked.get("plugin")! } : {}), ...(asked.get("root") ? { root: asked.get("root")! } : {}) }
    : undefined;
};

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
  const [bundledOpen, setBundledOpen] = useState<boolean>();
  const [market, setMarket] = useState(() => kept<Market>("skills:market"));
  const [marketFailed, setMarketFailed] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState<string>();
  const [creating, setCreating] = useState(false);
  const allProjects = useProjects();
  const projectList = useMemo(() => (allProjects ?? []).filter((project) => !project.missing && isGameProject(project)), [allProjects]);
  const skillStudios = useMemo(() => (allProjects ?? []).filter((project) => !project.missing && projectKind(project) === "skill"), [allProjects]);
  const [tab, setTab] = useState<SkillsTab>(() => (new URLSearchParams(location.search).get("name") ? "installed" : (skillTabFromQuery() ?? "discover")));
  useEffect(() => {
    const syncFromLocation = () => {
      const next = chosenSkillFromQuery();
      if (next) {
        setQuery("");
        setTab("installed");
        setChosen(next);
      } else {
        setChosen(undefined);
        setTab(skillTabFromQuery() ?? "discover");
      }
    };
    addEventListener("popstate", syncFromLocation);
    return () => removeEventListener("popstate", syncFromLocation);
  }, []);
  const [adding, setAdding] = useState<"github" | "computer">();
  const local = isLocal();
  const projectsId = useId();
  const bundledId = useId();
  const { narrow } = useSidebarLayout();

  const load = useCallback(async () => {
    try {
      const [skills, installed] = await Promise.all([engine.run("skill_list", { everywhere: true }), engine.run("plugin_list", {}).catch(() => undefined)]);
      const data = skills.data as { skills: Skill[]; projects?: Listed["projects"] };
      setListed(keep("skills", { skills: data.skills, projects: data.projects ?? [] }));
      const named = ((installed?.data as { plugins?: { name: string; displayName?: Words; icon?: string }[] } | undefined)?.plugins ?? []).map(
        (plugin) => [plugin.name, { name: plugin.displayName ?? plugin.name, ...(plugin.icon ? { icon: plugin.icon } : {}) }] as const,
      );
      setPlugins(keep("skills:plugins", new Map(named)));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, []);
  const loadMarket = useCallback(async (refresh = false) => {
    setMarketFailed(undefined);
    try {
      setMarket(keep("skills:market", (await engine.run("skill_market", refresh ? { refresh: true } : {})).data as Market));
    } catch (cause) {
      setMarketFailed(failure(cause));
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
  useEffect(() => {
    void load();
    void loadMarket();
  }, [load, loadMarket]);
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type === "skills.changed") void load();
      }),
    [load],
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
  const installedHere = async (name: string, target: Target, collectionId?: string) => {
    setAdding(undefined);
    await Promise.all([load(), loadMarket()]);
    setTab("installed");
    if (collectionId) {
      setChosen({ kind: "pack", collectionId, scope: target.scope, ...(target.scope === "project" ? { root: target.root } : {}) });
    } else {
      setChosen({ kind: "skill", name, scope: target.scope, ...(target.scope === "project" ? { root: target.root } : {}) });
    }
  };
  const hasUpdates = Boolean(listed?.skills.some((skill) => skill.update) || listed?.projects.some((project) => project.skills.some((skill) => skill.update)));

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
  const coverOf = (skill: Skill) => marketEntryOf(skill)?.cover;
  const displayNameOf = (skill: Skill) => skill.displayName ?? marketEntryOf(skill)?.displayName;
  const summaryMapOf = (skill: Skill) => skill.summary ?? marketEntryOf(skill)?.summary;
  const titleOf = (skill: Skill) => localizedText(displayNameOf(skill), skill.name);
  const summaryOf = (skill: Skill) => localizedText(summaryMapOf(skill), skill.description);
  const packOf = (skill: Skill): MarketCollection | undefined => {
    const id = marketIdOf(skill);
    return id ? collectionsBySkill.get(id) : undefined;
  };

  const words = query.trim().toLowerCase();
  const matches = (skill: Skill) =>
    !words ||
    `${skill.name} ${skill.description} ${searchableWords(displayNameOf(skill))} ${searchableWords(summaryMapOf(skill))} ${skill.plugin ? pluginName(skill.plugin) : ""}`.toLowerCase().includes(words);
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
        `${collection.title} ${collection.description} ${searchableWords(collection.displayName)} ${searchableWords(collection.summary)}`.toLowerCase().includes(words) ||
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
      <li key={rowKey} className={`installed-plugin-row${disabled ? " is-disabled" : ""}`}>
        <button
          type="button"
          className="installed-plugin-open"
          aria-current={active ? "true" : undefined}
          onClick={() => setChosen({ kind: "pack", collectionId: pack.collection.id, scope: pack.scope, ...(pack.root ? { root: pack.root } : {}) })}
        >
          <SkillTile cover={pack.collection.cover} />
          <span className="installed-plugin-label">
            <span className="installed-plugin-title">
              <span className="installed-plugin-identity">
                <span className="installed-plugin-name">{packTitle}</span>
              </span>
              {hasUpdate ? (
                <span className="plugin-mark-quiet is-accent">{t("skills.update")}</span>
              ) : (
                <span className="plugin-mark-quiet skills-row-count" title={t("skillDiscover.count", { count: pack.skills.length })}>
                  <SkillMark size="xs" aria-hidden="true" />
                  {countLabel}
                </span>
              )}
            </span>
            <span className="installed-plugin-meta">
              <span className="discover-row-text">{packDesc || t("skillDiscover.count", { count: pack.skills.length })}</span>
            </span>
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
  const skillRow = (skill: Skill, root?: string) => {
    const disabled = isGlobalDisabled(skill);
    const rowKey = `${root ?? skill.scope}/${skill.plugin ?? ""}/${skill.name}`;
    const skillTitle = titleOf(skill);
    const skillDesc = summaryOf(skill);
    return (
      <li key={rowKey} className={`installed-plugin-row${disabled ? " is-disabled" : ""}`}>
        <button
          type="button"
          className="installed-plugin-open"
          aria-current={open?.kind === "skill" && open.skill === skill && open.root === root ? "true" : undefined}
          onClick={() => setChosen({ kind: "skill", name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}), ...(root ? { root } : {}) })}
        >
          <SkillTile cover={coverOf(skill)} plugin={pluginTileOf(skill)} />
          <span className="installed-plugin-label">
            <span className="installed-plugin-title">
              <span className="installed-plugin-identity">
                <span className="installed-plugin-name">{skillTitle}</span>
              </span>
              {skill.update ? (
                <span className="plugin-mark-quiet is-accent">{t("skills.update")}</span>
              ) : skill.scope === "global" && skill.mode === "on-demand" && !disabled ? (
                <span className="plugin-mark-quiet">{t("skills.onDemandBadge")}</span>
              ) : disabled && !local ? (
                <span className="plugin-mark-quiet">{t("skills.disabled")}</span>
              ) : null}
            </span>
            <span className="installed-plugin-meta">
              <span className="discover-row-text">{skill.scope === "plugin" ? pluginName(skill.plugin!) : skill.scope === "builtin" ? "OhMyGame" : skillDesc || t("skills.noDescription")}</span>
            </span>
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
  const renderEntry = (entry: InstalledEntry) => (entry.kind === "pack" ? packRow(entry) : skillRow(entry.skill, entry.root));
  const group = (key: string, title: string, rows: ReactNode) => (
    <section key={key} className="installed-plugin-group" aria-label={title}>
      <div className="installed-plugin-group-head">
        <h2>{title}</h2>
      </div>
      <ul className="installed-plugin-list">{rows}</ul>
    </section>
  );

  const installed = () => {
    if (!globalEntries.length && !projects.length && !bundled.length) return words ? <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} /> : <Empty fill art={<GameIcon name="book" tone="neutral" size={40} />} title={t("skills.none")} />;
    return (
      <div className="installed-plugins" data-compact={narrow || undefined}>
        <aside className="installed-plugin-inventory scroll-on-hover" aria-label={t("skills.installedTab")} hidden={narrow && !!open}>
          {globalEntries.length ? group("global", t("skills.everyProject"), globalEntries.map(renderEntry)) : null}
          {projects.length ? (
            <section className="installed-plugin-group" aria-labelledby={`${projectsId}-title`}>
              <div className="installed-plugin-group-head">
                <button type="button" id={`${projectsId}-title`} className="skills-from-plugins-toggle" aria-expanded={projectsShown} aria-controls={projectsId} onClick={() => setProjectsOpen(!projectsShown)}>
                  <ChevronRight size="xs" className="skills-from-plugins-caret" />
                  {t("skills.projectSkills")}
                  <span>{projectSkillCount}</span>
                </button>
              </div>
              {projectsShown ? (
                <div id={projectsId} className="skills-project-groups">
                  {projects.map((project) => (
                    <div key={project.root} className="skills-project-subgroup">
                      <h3 className="skills-project-heading">{projectDisplayName(project)}</h3>
                      <ul className="installed-plugin-list">{project.entries.map(renderEntry)}</ul>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
          {bundled.length ? (
            <section className="installed-plugin-group" aria-labelledby={`${bundledId}-title`}>
              <div className="installed-plugin-group-head">
                <button type="button" id={`${bundledId}-title`} className="skills-from-plugins-toggle" aria-expanded={bundledShown} aria-controls={bundledId} onClick={() => setBundledOpen(!bundledShown)}>
                  <ChevronRight size="xs" className="skills-from-plugins-caret" />
                  {t("skills.bundled")}
                  <span>{bundled.length}</span>
                </button>
              </div>
              {bundledShown ? (
                <div id={bundledId}>
                  <ul className="installed-plugin-list">{bundled.map((skill) => skillRow(skill))}</ul>
                </div>
              ) : null}
            </section>
          ) : null}
        </aside>
        <section className="installed-plugin-editor" aria-label={t("skills.detailPane")} hidden={!open}>
          {narrow && open ? (
            <IconButton size="sm" label={t("skills.installedTab")} onClick={() => setChosen(undefined)}>
              <ChevronLeft size="md" />
            </IconButton>
          ) : null}
          {open?.kind === "pack" ? (
            <div className="installed-plugin-document scroll-on-hover">
              <InstalledCollectionPage
                key={`pack:${open.pack.root ?? open.pack.scope}/${open.pack.collection.id}`}
                pack={open.pack}
                projectName={projectOf(open.pack.root)}
                titleOf={titleOf}
                summaryOf={summaryOf}
                toggling={toggling !== undefined}
                onToggle={(names, enabled) => toggleGlobal(`pack:${open.pack.collection.id}`, names, enabled)}
                onOpenSkill={(skill) => setChosen({ kind: "skill", name: skill.name, scope: skill.scope, ...(open.pack.root ? { root: open.pack.root } : {}) })}
                onChanged={async () => {
                  await Promise.all([load(), loadMarket()]);
                }}
                onRemoved={async () => {
                  setChosen(undefined);
                  await Promise.all([load(), loadMarket()]);
                }}
              />
            </div>
          ) : open?.kind === "skill" ? (
            <div className="installed-plugin-document scroll-on-hover">
              <SkillPage
                key={`${open.root ?? open.skill.scope}/${open.skill.plugin ?? ""}/${open.skill.name}`}
                skill={open.skill}
                displayTitle={titleOf(open.skill)}
                displaySummary={summaryOf(open.skill)}
                cover={coverOf(open.skill)}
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
                toggling={toggling !== undefined}
                onToggleGlobal={open.skill.scope === "global" ? (enabled) => toggleGlobal(`skill:${open.skill.name}`, [open.skill.name], enabled) : undefined}
                onRemoved={async () => {
                  setChosen(open.fromPack ? { kind: "pack", collectionId: open.fromPack.collection.id, scope: open.fromPack.scope, ...(open.fromPack.root ? { root: open.fromPack.root } : {}) } : undefined);
                  await Promise.all([load(), loadMarket()]);
                }}
                onMoved={async (next) => {
                  setChosen(next);
                  await load();
                }}
                onUpdated={async () => {
                  await Promise.all([load(), loadMarket()]);
                }}
              />
            </div>
          ) : null}
        </section>
      </div>
    );
  };

  // Mine: Skill Studio projects + any external dev-linked Skills, matching Plugins › Mine.
  const mine = () => {
    const devSkills = globalSkills.filter((skill) => skill.dev);
    const linkedInStudio = (studio: Project) => devSkills.filter((skill) => skill.source && within(studio.root, skill.source) !== undefined);
    const studioRows = skillStudios.map((studio) => {
      const linked = linkedInStudio(studio);
      const info = studio.skillInfo;
      const count = info?.skills.length ?? 0;
      const title = projectDisplayName(studio);
      const about = info?.description || t("skills.studioDefaultAbout");
      return {
        key: studio.root,
        title,
        about,
        count,
        status: linked.length ? t("skills.studioInUse") : t("skills.studioDraft"),
        linked: linked.length > 0,
        open: () => navigate(projectPath(studio)),
      };
    });
    const externalDevRows = devSkills
      .filter((skill) => !skillStudios.some((studio) => skill.source && within(studio.root, skill.source) !== undefined))
      .map((skill) => ({
        key: `dev:${skill.name}`,
        title: skill.name,
        about: skill.description || t("skills.noDescription"),
        count: 1,
        status: t("skills.studioInUse"),
        linked: true,
        open: () => {
          setTab("installed");
          setChosen({ kind: "skill", name: skill.name, scope: "global" });
        },
      }));
    const rows = [...studioRows, ...externalDevRows].filter((row) => !words || `${row.title} ${row.about}`.toLowerCase().includes(words));
    const createButton = (
      <Button icon={creating ? <Spinner size="sm" /> : <Sparkles size="sm" />} disabled={creating || !local} onClick={() => void createWithAi()}>
        {t("skills.makeWithAi")}
      </Button>
    );
    if (!rows.length) {
      return words ? (
        <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} />
      ) : (
        <Empty fill art={<GameIcon name="book" tone="neutral" size={40} />} title={t("skills.noneMine")} action={local ? createButton : undefined} />
      );
    }
    return (
      <div className="plugins-browse-main plugins-mine">
        <section className="plugins-section" aria-label={t("skills.mineTab")}>
          <div className="plugins-section-head">
            <h2>{t("skills.mineTab")}</h2>
            {local ? createButton : null}
          </div>
          <div className="plugins-grid">
            {rows.map((row) => (
              <article key={row.key} className="plugin-card">
                <button className="plugin-card-link" type="button" onClick={row.open}>
                  <SkillTile />
                  <span className="plugin-card-text">
                    <strong>
                      <span className="plugin-card-name">{row.title}</span>
                      <span className={`plugin-card-status${row.linked ? " is-accent" : ""}`}>{row.status}</span>
                    </strong>
                    <small>{row.about}</small>
                    {row.count > 1 ? (
                      <span className="plugin-card-meta">
                        <span>{t("skillDiscover.count", { count: row.count })}</span>
                      </span>
                    ) : null}
                  </span>
                </button>
              </article>
            ))}
          </div>
        </section>
      </div>
    );
  };

  const split = tab === "installed" && !!listed && (globalEntries.length > 0 || projects.length > 0 || bundled.length > 0);
  return (
    <PageFrame active="skills">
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
                { value: "mine", label: t("skills.mineTab") },
              ]}
            />
          }
          actions={
            <div className="skills-toolbar">
              <SearchInput value={query} onChange={setQuery} placeholder={t("skills.search")} label={t("skills.search")} />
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
            <SkillDiscover market={market} failed={marketFailed} query={query} projects={projectList} onRetry={() => void refreshAll()} onInstalled={(name, target, collectionId) => void installedHere(name, target, collectionId)} />
          </div>
        ) : tab === "mine" ? (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.mineTab")}>
            {failed ? <Alert tone="danger" title={failed} /> : null}
            {mine()}
          </div>
        ) : (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.installedTab")}>
            {listed ? (
              <div className="installed-plugin-workspace">
                {failed ? <Alert tone="danger" title={failed} /> : null}
                {installed()}
              </div>
            ) : failed ? (
              <Empty fill tone="error" title={t("skills.loadFailed")} description={failed} action={<Button onClick={() => void load()}>{t("common.retry")}</Button>} />
            ) : (
              <Loading />
            )}
          </div>
        )}
      </section>
      {adding === "github" || adding === "computer" ? <AddSkill from={adding} projects={projectList} onClose={() => setAdding(undefined)} onInstalled={(name, target) => void installedHere(name, target)} /> : null}
    </PageFrame>
  );
}

/** One Skill, as OhMyGame's: its head with ⋯ (remove), About (its SKILL.md) and Files, and Information. */
/** Claude-only `.claude/skills` items are read-only here: move, publish, and remove operate on `.agents/skills`. */
const isClaudeOnly = (skill: Skill) => skill.agents.length === 1 && skill.agents[0] === "claude";
/** One the person made or added from their own files, which they may publish: not from the market or someone's GitHub. */
const isOwn = (skill: Skill) => (skill.scope === "global" || skill.scope === "project") && !isClaudeOnly(skill) && !skill.source?.startsWith("market:") && !skill.source?.startsWith("github:");

const githubRepoUrl = (source: string | undefined): string | undefined => {
  const match = source ? /^github:([\w.-]+\/[\w.-]+)/.exec(source) : null;
  return match ? `https://github.com/${match[1]}` : undefined;
};

/** An installed Skill collection in Installed: pack header, pack-level update/remove, and clickable member list. */
function InstalledCollectionPage({
  pack,
  projectName,
  titleOf,
  summaryOf,
  toggling,
  onToggle,
  onOpenSkill,
  onChanged,
  onRemoved,
}: {
  pack: InstalledPack;
  projectName?: string;
  titleOf: (skill: Skill) => string;
  summaryOf: (skill: Skill) => string;
  toggling: boolean;
  onToggle: (names: string[], enabled: boolean) => Promise<void>;
  onOpenSkill: (skill: Skill) => void;
  onChanged: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const [failed, setFailed] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const local = isLocal();
  const client = useMemo(() => (pack.root ? projectClient(pack.root) : engine), [pack.root]);
  const outdated = pack.skills.filter((skill) => skill.update);
  const usedIn = projectName ?? t("skills.everyProject");
  const allDisabled = pack.scope === "global" && pack.skills.every(isGlobalDisabled);
  const canToggle = local && pack.scope === "global";
  const packTitle = localizedText(pack.collection.displayName, pack.collection.title);
  const packDescription = localizedText(pack.collection.summary, pack.collection.description);

  const updateAll = async () => {
    if (!outdated.length) return;
    setUpdating(true);
    setFailed(undefined);
    try {
      let modified = false;
      const pending: Skill[] = [];
      for (const skill of outdated) {
        try {
          await client.run("skill_update", { name: skill.name, ...(pack.scope === "project" ? { project: true } : {}) });
        } catch (cause) {
          if (!(cause instanceof ConfirmRequired)) throw cause;
          pending.push(skill);
          const updates = (cause.confirm.data as { updates?: { modified?: boolean }[] }).updates ?? [];
          if (updates.some((each) => each.modified)) modified = true;
        }
      }
      if (modified) {
        if (!(await confirm({ title: t("skills.updateTitle", { name: packTitle }), description: t("skills.updateChanged"), confirmLabel: t("skills.update") }))) return;
      }
      for (const skill of pending) {
        await client.run("skill_update", { name: skill.name, ...(pack.scope === "project" ? { project: true } : {}) }, { yes: true });
      }
      await onChanged();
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

  return (
    <div className="plugin-page skill-page">
      <header className="plugin-head">
        <SkillTile cover={pack.collection.cover} large />
        <div>
          <h1>
            <span>{packTitle}</span>
          </h1>
          <p>{packDescription}</p>
        </div>
        {local ? (
          <div className="plugin-head-actions">
            {outdated.length ? (
              <Button variant="primary" disabled={updating} icon={updating ? <Spinner size="sm" /> : <RefreshCw size="sm" />} onClick={() => void updateAll()}>
                {t("skills.update")}
              </Button>
            ) : null}
            {canToggle ? (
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
      {allDisabled ? <Alert tone="info" title={t("skills.disabledPackNotice")} /> : null}
      <div className="plugin-layout">
        <div className="plugin-main">
          <section className="plugins-section" aria-label={t("skillDiscover.collectionSkills")}>
            <h2>{t("skillDiscover.collectionSkills")}</h2>
            <ul className="skills-open-list">
              {pack.skills.map((skill) => {
                const skillDisabled = isGlobalDisabled(skill);
                const memberTitle = titleOf(skill);
                const memberDesc = summaryOf(skill);
                return (
                  <li key={skill.name} className={`skills-open-item${skillDisabled ? " is-disabled" : ""}`}>
                    <button type="button" className="skills-open-row" onClick={() => onOpenSkill(skill)}>
                      <span className="skills-open-row-text">
                        <strong>
                          {memberTitle}
                          {marketIdOf(skill) === pack.collection.id ? <em>{t("skillDiscover.lead")}</em> : null}
                        </strong>
                        <small>{memberDesc || t("skills.noDescription")}</small>
                      </span>
                      {skill.update ? <span className="plugin-mark-quiet is-accent">{t("skills.update")}</span> : null}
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
          </section>
        </div>
        <aside className="plugin-side" aria-label={t("skills.information")}>
          <h2>{t("skills.information")}</h2>
          <dl className="plugin-props">
            <dt>{t("skills.usedIn")}</dt>
            <dd>{usedIn}</dd>
            <dt>{t("skills.source")}</dt>
            <dd>{t("skills.sourceMarket")}</dd>
            <dt>{t("skills.title")}</dt>
            <dd>{t("skillDiscover.count", { count: pack.skills.length })}</dd>
          </dl>
        </aside>
      </div>
      {confirmDialog}
    </div>
  );
}

function SkillPage({
  skill,
  displayTitle,
  displaySummary,
  cover,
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
  toggling: boolean;
  onToggleGlobal?: (enabled: boolean) => Promise<void>;
  onRemoved: () => Promise<void>;
  onMoved: (next: Chosen) => Promise<void>;
  onUpdated: () => Promise<void>;
}) {
  const [shown, setShown] = useState<{ skill?: Skill; text: string; files: string[] }>();
  const [failed, setFailed] = useState<string>();
  const [tab, setTab] = useState<"about" | "files">("about");
  const [confirm, confirmDialog] = useConfirm();
  const [publishing, setPublishing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [trying, setTrying] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [studioBusy, setStudioBusy] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const client = useMemo(() => (root ? projectClient(root) : engine), [root]);
  const local = isLocal();
  const claudeOnly = isClaudeOnly(skill);
  const manageable = local && (skill.scope === "global" || skill.scope === "project");
  const removable = manageable && !claudeOnly;
  const detailed = shown?.skill ?? skill;
  const devStudio = skill.scope === "global" && skill.dev && skill.source ? studios.find((each) => within(each.root, skill.source!) !== undefined) : undefined;
  const canEditOwnGlobal = local && skill.scope === "global" && isOwn(skill);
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

  useEffect(() => {
    let current = true;
    client.run("skill_show", { name: skill.name, scope: skill.scope, ...(skill.plugin ? { plugin: skill.plugin } : {}) }).then(
      (result) => current && setShown(result.data as { skill?: Skill; text: string; files: string[] }),
      (cause: unknown) => current && setFailed(failure(cause)),
    );
    return () => {
      current = false;
    };
  }, [client, skill.name, skill.scope, skill.plugin, skill.version]);

  const remove = async () => {
    const project = skill.scope === "project";
    if (!(await confirm({ title: t("skills.removeTitle", { name: skill.name }), description: project ? t("skills.removeFromProject", { project: usedIn }) : t("skills.removeFromEveryProject"), confirmLabel: t("skills.remove"), danger: true }))) return;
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
    const input = { name: skill.name, ...(skill.scope === "project" ? { project: true } : {}) };
    try {
      let modified = false;
      try {
        await client.run("skill_update", input);
      } catch (cause) {
        if (!(cause instanceof ConfirmRequired)) throw cause;
        const updates = (cause.confirm.data as { updates?: { modified?: boolean }[] }).updates ?? [];
        modified = updates.some((each) => each.modified);
      }
      if (modified) {
        if (!(await confirm({ title: t("skills.updateTitle", { name: skill.name }), description: t("skills.updateChanged"), confirmLabel: t("skills.update") }))) return;
      }
      await client.run("skill_update", input, { yes: true });
      await onUpdated();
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

  return (
    <div className="plugin-page skill-page">
      {backToPack ? (
        <button type="button" className="skills-open-back" onClick={backToPack.onBack}>
          <ChevronLeft size="sm" />
          {backToPack.title}
        </button>
      ) : null}
      <header className="plugin-head">
        <SkillTile cover={cover} plugin={pluginTile} large />
        <div>
          <h1>
            <span>{displayTitle}</span>
            {displayTitle !== skill.name ? <span className="skill-slug">{skill.name}</span> : null}
          </h1>
          <p>{displaySummary || t("skills.noDescription")}</p>
        </div>
        <div className="plugin-head-actions">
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
          {devStudio ? (
            <Button variant="secondary" icon={<Sparkles size="sm" />} onClick={() => navigate(projectPath(devStudio))}>
              {t("skills.editInStudio")}
            </Button>
          ) : canEditOwnGlobal ? (
            <Button variant="secondary" disabled={studioBusy} icon={studioBusy ? <Spinner size="sm" /> : <Sparkles size="sm" />} onClick={() => void openInStudio("move")}>
              {t("skills.editInStudio")}
            </Button>
          ) : local && skill.scope === "project" ? (
            <Button variant="secondary" disabled={studioBusy} icon={studioBusy ? <Spinner size="sm" /> : <Sparkles size="sm" />} onClick={() => setPromoting(true)}>
              {t(claudeOnly ? "skills.importToStudio" : "skills.openInStudio")}
            </Button>
          ) : null}
          {skill.scope === "plugin" ? <Button onClick={() => navigate(`/plugins/${encodeURIComponent(skill.plugin!)}`)}>{t("skills.openPlugin")}</Button> : null}
          {local && onToggleGlobal ? (
            <Switch checked={!globallyDisabled} disabled={toggling} label={t("skills.enableLabel", { name: displayTitle })} onChange={(on) => void onToggleGlobal(on)} />
          ) : null}
          {local ? (
            <DropdownMenu
              placement="bottom-end"
              items={[
                ...(!devStudio && !canEditOwnGlobal && skill.scope !== "project"
                  ? [{ label: t("skills.forkToStudio"), icon: <Sparkles size="sm" />, disabled: studioBusy, onSelect: () => void openInStudio("copy") }]
                  : []),
                ...(manageable && isOwn(skill) ? [{ label: t("skillPublish.action"), onSelect: () => setPublishing(true) }] : []),
                ...(manageable && !claudeOnly && skill.scope === "project" ? [{ label: t("skills.moveToEveryProject"), onSelect: () => void share() }] : []),
                ...(manageable && !claudeOnly && skill.scope === "global" && projects.length ? [{ label: t("skills.moveToProject"), onSelect: () => setMoving(true) }] : []),
                ...(manageable ? [{ label: t("skills.showInFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder() }] : []),
                ...(removable ? ["separator" as const, { label: t("skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void remove() }] : []),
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
      {globallyDisabled ? <Alert tone="info" title={t("skills.disabledNotice")} /> : null}
      <div className="plugin-layout">
        <div className="plugin-main">
          <Tabs<"about" | "files">
            variant="pills"
            label={skill.name}
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "about", label: t("skills.about") },
              { value: "files", label: t("skills.files"), ...(shown ? { count: shown.files.length } : {}) },
            ]}
          />
          {!shown && !failed ? <Loading /> : null}
          {shown && tab === "about" ? (
            <div className="skill-markdown">
              <Markdown text={body(shown.text)} />
            </div>
          ) : null}
          {shown && tab === "files" ? <SkillFiles client={client} skill={skill} files={shown.files} /> : null}
        </div>
        <aside className="plugin-side" aria-label={t("skills.information")}>
          <h2>{t("skills.information")}</h2>
          {local && skill.scope === "global" && !globallyDisabled ? (
            <div className="skill-mode-field">
              <span className="skill-mode-label">{t("skills.activationMode")}</span>
              <SegmentedControl<"always" | "on-demand">
                size="sm"
                label={t("skills.activationMode")}
                value={skill.mode ?? "always"}
                onChange={(next) => {
                  if (!modeBusy && next !== (skill.mode ?? "always")) void changeGlobalMode(next);
                }}
                options={[
                  { value: "always", label: t("skills.modeAlways") },
                  { value: "on-demand", label: t("skills.modeOnDemand") },
                ]}
              />
              <span className="skill-mode-hint">{t((skill.mode ?? "always") === "on-demand" ? "skills.modeOnDemandHint" : "skills.modeAlwaysHint")}</span>
            </div>
          ) : null}
          <dl className="plugin-props">
            <dt>{t("skills.usedIn")}</dt>
            <dd>{usedIn}</dd>
            {source ? (
              <>
                <dt>{t("skills.source")}</dt>
                <dd>
                  {sourceHref ? (
                    <a href={sourceHref} target="_blank" rel="noreferrer" className="skill-source-link">
                      <span title={source}>{source}</span>
                      <ExternalLink size="xs" aria-hidden="true" />
                    </a>
                  ) : (
                    <span title={source}>{source}</span>
                  )}
                </dd>
              </>
            ) : null}
            {detailed.installedAt ? (
              <>
                <dt>{t("skills.installed")}</dt>
                <dd>{new Date(detailed.installedAt).toLocaleDateString(language(), { year: "numeric", month: "short", day: "numeric" })}</dd>
              </>
            ) : null}
            {typeof detailed.size === "number" ? (
              <>
                <dt>{t("skills.size")}</dt>
                <dd>{formatBytes(detailed.size)}</dd>
              </>
            ) : null}
            {detailed.scripts ? (
              <>
                <dt>{t("skills.scripts")}</dt>
                <dd>{t("skills.scriptsHint")}</dd>
              </>
            ) : null}
            {claudeOnly ? (
              <>
                <dt>{t("skills.agents")}</dt>
                <dd>{t("skills.claudeOnly")}</dd>
              </>
            ) : null}
          </dl>
        </aside>
      </div>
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
                onClick={() =>
                  void adoptClaudeToAgents().then(() => setPromoting(false))
                }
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
          choices={beside.filter((each) => isOwn(each) && each.scope === skill.scope).map((each) => each.name)}
          categories={marketCategories}
          initialCategories={skill.categories}
          client={client}
          onClose={() => setPublishing(false)}
        />
      ) : null}
    </div>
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
            <Markdown text={activeFile === "SKILL.md" ? body(view.text) : view.text} />
          </div>
        ) : (
          <pre className="skill-files-text">{view.text}</pre>
        )}
      </div>
    </div>
  );
}
