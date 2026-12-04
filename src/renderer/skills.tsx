import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import type { StorePlugin } from "../shared/plugins.js";
import { isOwnSkill, type InstalledSkill, type SkillMarketListing, type SkillsView, type SkillUpdate } from "../shared/skills.js";
import { ApiError, listMarketSkills, listProjects, listSkills, listSkillUpdates, listStorePlugins, moveSkill, removeSkill, updateMarketSkill, waitForRuntime, type SkillTarget } from "./api.js";
import { skillDisplayName } from "./composer-mentions.js";
import { t } from "./i18n.js";
import { ChevronRight, CirclePlus, FolderOpen, Globe2, Monitor, RefreshCw, Skill, Trash2 } from "./icons.js";
import { PluginIcon } from "./plugin-icons.js";
import { usePluginTry, type TryPlugin } from "./plugin-try.js";
import type { SkillRoute, SkillsTab } from "./routes.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { SidebarPageHeader } from "./sidebar-page.js";
import { SkillAddDialog, type SkillAddKind } from "./skill-add-dialog.js";
import { SkillDetail } from "./skill-detail.js";
import { CollectionLogo, SkillDiscover, type DiscoverOpen } from "./skill-discover.js";
import { SkillIcon } from "./skill-media.js";
import { SkillPublishDialog } from "./skill-publish.js";
import { Alert, Badge, Button, Dialog, DropdownMenu, Empty, Field, SearchInput, Select, Spinner, Tabs, type MenuEntry } from "./ui/index.js";
import "./skills.css";

interface Loaded {
  view: SkillsView;
  projects: ProjectState[];
  plugins: StorePlugin[];
}

/**
 * The Skills page: Discover, the Skills market's, and Installed: Skills for
 * every project and each project's own, with the Skills plugins bring folded
 * away below them. See docs/skills.md.
 */
export function SkillsPage({ skill, tab: routeTab, onOpenSkill, onTabChange, onOpenPlugin, onTryPlugin }: {
  skill?: SkillRoute;
  tab?: SkillsTab;
  onOpenSkill: (skill?: SkillRoute) => void;
  onTabChange?: (tab: SkillsTab) => void;
  onOpenPlugin: (pluginId: string) => void;
  onTryPlugin: TryPlugin;
}): ReactNode {
  const generation = useReadyRuntimeGeneration();
  const [loaded, setLoaded] = useState<Loaded>();
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<SkillAddKind>();
  const [moving, setMoving] = useState<{ skill: InstalledSkill; project?: string }>();
  const [removing, setRemoving] = useState<{ skill: InstalledSkill; project?: string }>();
  // A Skill of the person's own going to Discover, with the others of theirs where it is.
  const [publishing, setPublishing] = useState<{ skill: InstalledSkill; project?: string }>();
  // The person's own Skills in a place: not the market's, nor a repository's someone published.
  const ownSkills = (project?: string) => (project
    ? loaded?.view.projects?.find((each) => each.project === project)?.skills ?? []
    : loaded?.view.global ?? []).filter(isOwnSkill);
  const [updating, setUpdating] = useState<SkillUpdate>();
  const [market, setMarket] = useState<SkillMarketListing>();
  const [marketError, setMarketError] = useState<string>();
  const [shownTab, showTab] = useState<SkillsTab>();
  // What Discover has open over its cards: a collection or one of the market's Skills.
  const [opened, setOpened] = useState<DiscoverOpen>();
  const [updates, setUpdates] = useState<SkillUpdate[]>([]);
  // Collections opened or folded by hand in Installed, by `project/collection`.
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  // Plugins' Skills follow the search until the section is opened or folded by hand.
  const [pluginsOpen, setPluginsOpen] = useState<boolean>();
  const pluginsId = useId();

  async function load(): Promise<void> {
    try {
      await waitForRuntime();
      // The update check asks the market, which may be slow to answer: the Skills don't wait for it,
      // and one that fails leaves them as they are.
      void listSkillUpdates().then(setUpdates, () => undefined);
      const [view, projects, plugins] = await Promise.all([listSkills(), listProjects(), listStorePlugins()]);
      setLoaded({ view, projects, plugins });
      setError(undefined);
      setPhase("ready");
    } catch (cause) {
      setError(errorMessage(cause));
      setPhase((current) => current === "ready" ? current : "error");
    }
  }
  async function loadMarket(): Promise<void> {
    setMarketError(undefined);
    try {
      await waitForRuntime();
      setMarket(await listMarketSkills());
    } catch (cause) {
      setMarketError(errorMessage(cause));
    }
  }
  useEffect(() => {
    void load();
    void loadMarket();
  }, [generation]);
  // The market's Skills first, once there are any; until then, what's installed.
  const tab: SkillsTab | undefined = skill ? "installed" : routeTab ?? shownTab ?? (market ? market.status === "ok" && market.skills.length ? "discover" : "installed" : marketError ? "installed" : undefined);
  const changeTab = (next: SkillsTab) => {
    showTab(next);
    setOpened(undefined);
    onTabChange?.(next);
  };
  // The market's Skills installed anywhere, by id.
  const installedIds = useMemo(() => new Set([...(loaded?.view.global ?? []), ...(loaded?.view.projects ?? []).flatMap(({ skills }) => skills)]
    .flatMap(({ source }) => source?.type === "market" ? [source.id] : [])), [loaded]);
  const updateFor = (target: InstalledSkill, project?: string) => updates.find((each) => each.name === target.name && each.scope === target.scope && each.project === project);

  const projectsById = useMemo(() => new Map((loaded?.projects ?? []).map((project) => [project.id, project])), [loaded]);
  // A plugin's Skills are listed with it, for reference: they're managed in Plugins.
  const pluginSkills = useMemo(() => (loaded?.plugins ?? [])
    .filter((plugin) => plugin.grants?.enabled !== false && plugin.skills.length)
    .sort((a, b) => a.displayName.localeCompare(b.displayName)), [loaded]);

  const normalized = query.trim().toLowerCase();
  const matches = (name: string, description: string, extra = "") => !normalized
    || `${name} ${skillDisplayName(name)} ${description} ${extra}`.toLowerCase().includes(normalized);

  // An agent makes it in a project of the person's choosing, from what they then describe.
  const making = usePluginTry({
    displayName: t("skills.makeWithAi"),
    label: t("skills.makeWithAi"),
    hint: t("skills.makeWithAiHint"),
    suits: () => true,
    emptyLabel: t("skills.noProjects"),
    target: { skillRequest: "conversation" },
    onTry: onTryPlugin,
  });
  const addItems: MenuEntry[] = [
    { label: t("skills.makeWithAi"), icon: <Skill size="sm" />, onSelect: () => making.open("") },
    "separator",
    { label: t("skills.addFromGitHub"), icon: <Globe2 size="sm" />, onSelect: () => setAdding("github") },
    { label: t("skills.addFromComputer"), icon: <Monitor size="sm" />, onSelect: () => setAdding("local") },
  ];
  const dialogs = <>
    {adding && loaded ? <SkillAddDialog kind={adding} projects={loaded.projects} onClose={() => setAdding(undefined)}
      onInstalled={async (installed, target) => {
        setAdding(undefined);
        await load();
        if (installed.length === 1) onOpenSkill({ scope: target.scope, name: installed[0]!.name, ...(target.scope === "project" ? { project: target.project } : {}) });
      }} /> : null}
    {moving && loaded ? <SkillMoveDialog skill={moving.skill} projects={loaded.projects} onClose={() => setMoving(undefined)}
      onMoved={async (target) => {
        setMoving(undefined);
        await load();
        if (skill) onOpenSkill({ scope: target.scope, name: moving.skill.name, ...(target.scope === "project" ? { project: target.project } : {}) });
      }} /> : null}
    {updating ? <Dialog open size="sm" onClose={() => setUpdating(undefined)} title={t("skills.updateTitle", { name: skillDisplayName(updating.name) })}
      description={t("skills.updateChanged")} footer={<>
        <Button onClick={() => setUpdating(undefined)}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => { const chosen = updating; setUpdating(undefined); void update(chosen, true); }}>{t("skills.update")}</Button>
      </>} /> : null}
    {publishing ? <SkillPublishDialog skill={publishing.skill} choices={ownSkills(publishing.project)}
      target={publishing.project ? { scope: "project", project: publishing.project } : { scope: "global" }} onClose={() => setPublishing(undefined)} /> : null}
    {removing ? <SkillRemoveDialog skill={removing.skill} project={removing.project ? projectsById.get(removing.project) : undefined}
      onClose={() => setRemoving(undefined)} onRemoved={() => {
        setRemoving(undefined);
        void load();
        if (skill) onOpenSkill();
      }} /> : null}
  </>;

  // Out of every project, or into this one: a project's own Skill goes back to
  // every project at once; one for every project asks which project.
  async function moveOut(target: InstalledSkill, project: string | undefined): Promise<void> {
    if (target.scope === "global") {
      setMoving({ skill: target });
      return;
    }
    try {
      await moveSkill(target, project!);
      await load();
      if (skill) onOpenSkill({ scope: "global", name: target.name });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  // A Skill whose files were changed here asks first: the update replaces them.
  const [busyUpdate, setBusyUpdate] = useState<string>();
  async function update(chosen: SkillUpdate, confirmed = false): Promise<void> {
    if (chosen.modified && !confirmed) {
      setUpdating(chosen);
      return;
    }
    setBusyUpdate(`${chosen.scope}/${chosen.project ?? ""}/${chosen.name}`);
    try {
      await updateMarketSkill(chosen.id, chosen.scope === "global" ? { scope: "global" } : { scope: "project", project: chosen.project! }, confirmed);
      await load();
    } catch (cause) {
      // Changed since the page looked: ask, as for one it knew was changed.
      if (cause instanceof ApiError && cause.code === "skill-changed") setUpdating({ ...chosen, modified: true });
      else setError(errorMessage(cause));
    } finally {
      setBusyUpdate(undefined);
    }
  }
  // In a row a quiet button, as an installed plugin's; on the Skill's page its first step.
  const updateButton = (target: InstalledSkill, project?: string, onPage = false) => {
    const found = updateFor(target, project);
    if (!found) return undefined;
    const busy = busyUpdate === `${found.scope}/${found.project ?? ""}/${found.name}`;
    return <Button size={onPage ? "md" : "sm"} variant={onPage ? "primary" : "ghost"} disabled={busyUpdate !== undefined}
      icon={busy ? <Spinner size={14} /> : <RefreshCw size="sm" />} onClick={() => void update(found)}>{t("skills.update")}</Button>;
  };

  const actions = (target: InstalledSkill, project?: string): MenuEntry[] => [
    target.scope === "global"
      ? { label: t("skills.moveToProject"), onSelect: () => void moveOut(target, project) }
      : { label: t("skills.moveToEveryProject"), onSelect: () => void moveOut(target, project) },
    ...(window.ohMyGameDesktop?.revealSkill ? [{
      label: t("skills.showInFolder"), icon: <FolderOpen size="sm" />,
      onSelect: () => void window.ohMyGameDesktop!.revealSkill!(target.scope, target.name, project).catch((cause: unknown) => setError(errorMessage(cause))),
    }] : []),
    ...(isOwnSkill(target) ? [{ label: t("skillPublish.action"), onSelect: () => setPublishing({ skill: target, project }) }] : []),
    "separator",
    { label: t("skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => setRemoving({ skill: target, project }) },
  ];

  const global = (loaded?.view.global ?? []).filter((each) => matches(each.name, each.description));
  const projectGroups = (loaded?.view.projects ?? []).flatMap(({ project, skills }) => {
    const found = projectsById.get(project);
    const shown = skills.filter((each) => matches(each.name, each.description));
    return found && shown.length ? [{ project: found, skills: shown }] : [];
  });
  const fromPlugins = pluginSkills.filter((plugin) => matches(plugin.displayName, plugin.description,
    plugin.skills.map(({ name, description }) => `${name} ${description}`).join(" ")));
  const nothing = !global.length && !projectGroups.length;
  // Plugins' Skills are managed in Plugins: folded away until asked for, or found by a search.
  const pluginsShown = pluginsOpen ?? (!!normalized && fromPlugins.length > 0);

  // A collection's Skills are one row, under its logo and name from the market when it lists it.
  const collectionOf = (id: string) => market?.collections.find((each) => each.id === id);
  const entries = (skills: InstalledSkill[]) => grouped(skills, (id) => collectionOf(id)?.title ?? skillDisplayName(id.slice(id.indexOf("/") + 1)));
  const firstOf = (skills: InstalledSkill[]) => { const top = entries(skills)[0]; return top && "skills" in top ? top.skills[0] : top; };
  const logoFor = (target: InstalledSkill, large = false) => {
    const cover = target.collection ? collectionOf(target.collection)?.cover : undefined;
    return cover ? <CollectionLogo cover={cover} large={large} /> : undefined;
  };

  // The Skill open beside the list: the one in the address, else the first listed.
  const firstGlobal = firstOf(global);
  const firstProject = projectGroups[0] ? firstOf(projectGroups[0].skills) : undefined;
  const first = firstGlobal ? { scope: "global" as const, name: firstGlobal.name }
    : firstProject ? { scope: "project" as const, name: firstProject.name, project: projectGroups[0]!.project.id } : undefined;
  const chosen: SkillRoute | undefined = skill ?? first;
  const chosenList = chosen?.scope === "global" ? loaded?.view.global : loaded?.view.projects?.find(({ project }) => project === chosen?.project)?.skills;
  const found = chosen ? chosenList?.find(({ name }) => name === chosen.name) : undefined;
  const isChosen = (target: InstalledSkill, project?: string) => chosen?.name === target.name && chosen.scope === target.scope && chosen.project === project;
  const row = (each: InstalledSkill, project?: string, nested = false) => <InstalledSkillRow key={`${project ?? ""}/${each.name}`} skill={each}
    selected={isChosen(each, project)} update={updateButton(each, project)} nested={nested} icon={nested ? undefined : logoFor(each)}
    onOpen={() => onOpenSkill({ scope: each.scope, name: each.name, ...(project ? { project } : {}) })} />;
  // Folded until clicked, as Plugins' side list opens a group, or while a search finds some of its Skills;
  // folded, it's marked while its Skill is the one shown.
  const rows = (skills: InstalledSkill[], project?: string) => entries(skills).map((entry) => {
    if (!("skills" in entry)) return row(entry, project);
    const key = `${project ?? ""}/${entry.collection}`;
    const open = unfolded[key] ?? !!normalized;
    const within = !open && entry.skills.some((each) => isChosen(each, project));
    return <li key={`collection:${key}`} className="skills-collection">
      <div className="installed-plugin-row">
        <button type="button" className="installed-plugin-open skills-collection-toggle" aria-expanded={open} data-within={within ? "true" : undefined}
          aria-label={`${entry.title}, ${t("skills.count", { count: entry.skills.length })}`}
          onClick={() => setUnfolded((current) => ({ ...current, [key]: !open }))}>
          <CollectionLogo cover={collectionOf(entry.collection)?.cover} />
          <span className="skills-collection-name">{entry.title}</span>
          <span className="skills-collection-count" aria-hidden="true">{entry.skills.length}</span>
        </button>
      </div>
      {open ? <ul className="installed-plugin-list skills-collection-skills">{entry.skills.map((each) => row(each, project, true))}</ul> : null}
    </li>;
  });

  const installedTab = <>
    {phase === "loading" ? <SkillsState /> : null}
    {phase === "error" ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={() => void load()}>{t("common.retry")}</Button>} /> : null}
    {phase === "ready" && nothing && !fromPlugins.length ? normalized
      ? <Empty fill title={t("skills.noMatch")} />
      : <Empty fill title={t("skills.none")} description={t("skills.noneHint")} action={<div className="skills-empty-actions">
        <Button icon={<Skill size="sm" />} onClick={() => making.open("")}>{t("skills.makeWithAi")}</Button>
        <Button icon={<Globe2 size="sm" />} onClick={() => setAdding("github")}>{t("skills.addFromGitHub")}</Button>
        <Button icon={<Monitor size="sm" />} onClick={() => setAdding("local")}>{t("skills.addFromComputer")}</Button>
      </div>} /> : null}
    {phase === "ready" && (!nothing || fromPlugins.length) ? <div className="installed-plugins">
      <aside className="installed-plugin-inventory scroll-on-hover" aria-label={t("skills.installedTab")}>
        {global.length ? <SkillGroup title={t("skills.everyProject")}>{rows(global)}</SkillGroup> : null}
        {projectGroups.map(({ project, skills }) => <SkillGroup key={project.id} title={project.name}>
          {rows(skills, project.id)}
        </SkillGroup>)}
        {fromPlugins.length ? <section className="installed-plugin-group" aria-labelledby={`${pluginsId}-title`}>
          <div className="installed-plugin-group-head">
            <button type="button" id={`${pluginsId}-title`} className="skills-from-plugins-toggle" aria-expanded={pluginsShown} aria-controls={pluginsId}
              onClick={() => setPluginsOpen(!pluginsShown)}>
              <ChevronRight size="xs" className="skills-from-plugins-caret" />
              {t("skills.fromPlugins")}<span>{fromPlugins.reduce((sum, plugin) => sum + plugin.skills.length, 0)}</span>
            </button>
          </div>
          {pluginsShown ? <div id={pluginsId}>
            <p className="skills-from-plugins-hint">{t("skills.fromPluginsHint")}</p>
            <ul className="installed-plugin-list">
              {fromPlugins.map((plugin) => <PluginSkillsRow key={plugin.id} plugin={plugin} onOpen={() => onOpenPlugin(plugin.id)} />)}
            </ul>
          </div> : null}
        </section> : null}
      </aside>
      <section className="installed-plugin-editor" aria-label={t("skills.detailPane")}>
        <div className="installed-plugin-document scroll-on-hover" key={chosen ? `${chosen.scope}/${chosen.project ?? ""}/${chosen.name}` : "none"}>
          {found && chosen ? <SkillDetail skill={found} project={chosen.project ? projectsById.get(chosen.project) : undefined} logo={logoFor(found, true)} error={error}
            actions={actions(found, chosen.project)} update={updateButton(found, chosen.project, true)} onTryPlugin={onTryPlugin} />
            : skill ? <Empty fill title={t("skills.notFound")} action={<Button onClick={() => onOpenSkill()}>{t("skills.installedTab")}</Button>} />
            : null}
        </div>
      </section>
    </div> : null}
  </>;

  // A list beside a Skill takes the page's height, as Plugins' does (plugins.css).
  const split = tab === "installed" && phase === "ready" && (!nothing || fromPlugins.length > 0);
  return <section className={`skills-page plugins-page page-wide${split ? " is-split" : ""}`}>
    <SidebarPageHeader title={t("skills.title")} lead={tab ? <Tabs<SkillsTab> variant="pills" label={t("skills.title")} value={tab} onChange={changeTab} tabs={[
      { value: "discover", label: t("skills.discoverTab") },
      { value: "installed", label: t("skills.installedTab"), attention: updates.length ? t("skills.updatesAvailable") : undefined },
    ]} /> : undefined} actions={<div className="skills-toolbar" ref={making.anchor}>
      <SearchInput value={query} onChange={setQuery} placeholder={t("skills.search")} label={t("skills.search")} />
      <DropdownMenu placement="bottom-end" items={addItems} trigger={(props) => (
        <Button {...props} variant="primary" disabled={!loaded} icon={<CirclePlus size="sm" />}>{t("skills.add")}</Button>
      )} />
      {making.popover}
    </div>} />
    {tab ? <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t(tab === "discover" ? "skills.discoverTab" : "skills.installedTab")}>
      {tab === "discover"
        ? <SkillDiscover listing={market} error={marketError} installed={installedIds} projects={loaded?.projects ?? []} query={query}
          opened={opened} onOpen={setOpened} onRetry={() => void loadMarket()} onInstalled={async (name, target) => {
            await load();
            setOpened(undefined);
            onOpenSkill({ scope: target.scope, name, ...(target.scope === "project" ? { project: target.project } : {}) });
          }} />
        : installedTab}
    </div> : <SkillsState />}
    {dialogs}
  </section>;
}

function SkillsState(): ReactNode {
  return <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div>;
}

/** A heading over a list of Skills, as Plugins' Installed groups its plugins. */
function SkillGroup({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return <section className="installed-plugin-group" aria-label={title}>
    <div className="installed-plugin-group-head"><h2>{title}</h2></div>
    <ul className="installed-plugin-list">{children}</ul>
  </section>;
}

/**
 * Skills as the list shows them: two or more from one collection as that
 * collection, by title, its main Skill first, before the rest in their order.
 */
function grouped(skills: InstalledSkill[], title: (collection: string) => string): Array<InstalledSkill | { collection: string; title: string; skills: InstalledSkill[] }> {
  const members = new Map<string, InstalledSkill[]>();
  for (const each of skills) if (each.collection) members.set(each.collection, [...members.get(each.collection) ?? [], each]);
  const collections = [...members].filter(([, inside]) => inside.length > 1)
    // The Skill named as its collection first, as Discover lists it.
    .map(([collection, inside]) => ({ collection, title: title(collection), skills: [...inside].sort((a, b) => Number(leads(b)) - Number(leads(a))) }))
    .sort((a, b) => a.title.localeCompare(b.title));
  const taken = new Set(collections.map(({ collection }) => collection));
  return [...collections, ...skills.filter((each) => !each.collection || !taken.has(each.collection))];
}

/**
 * An installed Skill in the list: its mark, name and what it does, and its
 * update. Under its collection, its name alone, the main one marked.
 */
function InstalledSkillRow({ skill, selected, update, icon, nested = false, onOpen }: {
  skill: InstalledSkill;
  selected: boolean;
  update?: ReactNode;
  icon?: ReactNode;
  nested?: boolean;
  onOpen: () => void;
}): ReactNode {
  const name = skillDisplayName(skill.name);
  if (nested) return <li className="installed-plugin-row">
    <button type="button" className="installed-plugin-open" aria-current={selected ? "true" : undefined} onClick={onOpen}>
      <span className="installed-plugin-name" title={name}>{name}</span>
      {leads(skill) ? <em className="skills-collection-lead">{t("skillDiscover.lead")}</em> : null}
      {skill.on === false ? <Badge tone="outline">{t("skills.off")}</Badge> : null}
    </button>
    {update}
  </li>;
  return <li className="installed-plugin-row">
    <button type="button" className="installed-plugin-open" aria-current={selected ? "true" : undefined} onClick={onOpen}>
      {icon ?? <SkillIcon />}
      <span className="installed-plugin-label">
        <span className="installed-plugin-title">
          <span className="installed-plugin-identity"><span className="installed-plugin-name" title={name}>{name}</span></span>
          {skill.on === false ? <Badge tone="outline">{t("skills.off")}</Badge> : null}
        </span>
        <span className="installed-plugin-meta"><span className="discover-row-text">{skill.description || t("skills.noDescription")}</span></span>
      </span>
    </button>
    {update}
  </li>;
}

/** A plugin's Skills, in one row that opens the plugin. */
function PluginSkillsRow({ plugin, onOpen }: { plugin: StorePlugin; onOpen: () => void }): ReactNode {
  return <li className="installed-plugin-row">
    <button type="button" className="installed-plugin-open" onClick={onOpen}>
      <PluginIcon plugin={plugin} />
      <span className="installed-plugin-label">
        <span className="installed-plugin-title">
          <span className="installed-plugin-identity"><span className="installed-plugin-name" title={plugin.displayName}>{plugin.displayName}</span></span>
        </span>
        <span className="installed-plugin-meta"><span className="discover-row-text">{plugin.skills.map(({ name }) => skillDisplayName(name)).join(" · ")}</span></span>
      </span>
    </button>
  </li>;
}

/** Moves a Skill for every project into one project. */
function SkillMoveDialog({ skill, projects, onClose, onMoved }: {
  skill: InstalledSkill;
  projects: ProjectState[];
  onClose: () => void;
  onMoved: (target: SkillTarget & { scope: "project" }) => void;
}): ReactNode {
  const choices = projects.filter((project) => project.type !== "plugin");
  const [project, setProject] = useState<string | undefined>(choices[0]?.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function move(): Promise<void> {
    if (!project) return;
    setBusy(true);
    setError(undefined);
    try {
      await moveSkill(skill, project);
      onMoved({ scope: "project", project });
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }
  return <Dialog open size="sm" onClose={() => { if (!busy) onClose(); }} title={t("skills.moveTitle", { name: skillDisplayName(skill.name) })}
    description={t("skills.moveHint")}
    footer={<>
      <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={busy || !project} icon={busy ? <Spinner size={14} /> : undefined} onClick={() => void move()}>{t("skills.move")}</Button>
    </>}>
    {choices.length
      ? <Field label={t("skills.project")}>{({ id }) => <Select id={id} label={t("skills.project")} value={project} onChange={setProject}
        options={choices.map((each) => ({ value: each.id, label: each.name }))} />}</Field>
      : <p>{t("skills.noProjects")}</p>}
    {error ? <Alert tone="danger" title={error} /> : null}
  </Dialog>;
}

function SkillRemoveDialog({ skill, project, onClose, onRemoved }: {
  skill: InstalledSkill;
  project?: ProjectState;
  onClose: () => void;
  onRemoved: () => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function remove(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await removeSkill(skill, project?.id);
      onRemoved();
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }
  return <Dialog open size="sm" onClose={() => { if (!busy) onClose(); }} title={t("skills.removeTitle", { name: skillDisplayName(skill.name) })}
    description={project ? t("skills.removeFromProject", { project: project.name }) : t("skills.removeFromEveryProject")}
    footer={<>
      <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="danger" disabled={busy} icon={busy ? <Spinner size={14} /> : undefined} onClick={() => void remove()}>{t("skills.remove")}</Button>
    </>}>
    {error ? <Alert tone="danger" title={error} /> : null}
  </Dialog>;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : t("common.somethingWrong");
}

/** It's its collection's main Skill: named as the collection, or, from the market, of the collection's id. */
function leads(skill: InstalledSkill): boolean {
  return !!skill.collection && (skill.source?.type === "market" ? skill.source.id === skill.collection : skill.name === skill.collection);
}

