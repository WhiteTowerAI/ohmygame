import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import type { StorePlugin } from "../shared/plugins.js";
import type { InstalledSkill, SkillMarketListing, SkillsView, SkillUpdate } from "../shared/skills.js";
import { ApiError, listMarketSkills, listProjects, listSkills, listSkillUpdates, listStorePlugins, moveSkill, removeSkill, updateMarketSkill, waitForRuntime, type SkillTarget } from "./api.js";
import { skillDisplayName } from "./composer-mentions.js";
import { t } from "./i18n.js";
import { ChevronRight, CirclePlus, FolderOpen, Globe2, Monitor, MoreHorizontal, Skill, Trash2 } from "./icons.js";
import { PluginIcon } from "./plugin-icons.js";
import { usePluginTry, type TryPlugin } from "./plugin-try.js";
import type { SkillRoute, SkillsTab } from "./routes.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { SidebarPageHeader } from "./sidebar-page.js";
import { SkillAddDialog, type SkillAddKind } from "./skill-add-dialog.js";
import { SkillDetail } from "./skill-detail.js";
import { SkillDiscover } from "./skill-discover.js";
import { SkillIcon, skillSourceLabel } from "./skill-media.js";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, SearchInput, Select, Spinner, Tabs, type MenuEntry } from "./ui/index.js";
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
  const [updating, setUpdating] = useState<SkillUpdate>();
  const [market, setMarket] = useState<SkillMarketListing>();
  const [marketError, setMarketError] = useState<string>();
  const [shownTab, showTab] = useState<SkillsTab>();
  const [updates, setUpdates] = useState<SkillUpdate[]>([]);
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
  const tab: SkillsTab | undefined = routeTab ?? shownTab ?? (market ? market.status === "ok" && market.skills.length ? "discover" : "installed" : marketError ? "installed" : undefined);
  const changeTab = (next: SkillsTab) => {
    showTab(next);
    onTabChange?.(next);
  };
  const installedNames = useMemo(() => new Set([...(loaded?.view.global ?? []), ...(loaded?.view.projects ?? []).flatMap(({ skills }) => skills)].map(({ name }) => name)), [loaded]);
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
      await updateMarketSkill(chosen.name, chosen.scope === "global" ? { scope: "global" } : { scope: "project", project: chosen.project! }, confirmed);
      await load();
    } catch (cause) {
      // Changed since the page looked: ask, as for one it knew was changed.
      if (cause instanceof ApiError && cause.code === "skill-changed") setUpdating({ ...chosen, modified: true });
      else setError(errorMessage(cause));
    } finally {
      setBusyUpdate(undefined);
    }
  }
  const updateButton = (target: InstalledSkill, project?: string) => {
    const found = updateFor(target, project);
    return found ? <Button size="sm" disabled={busyUpdate !== undefined} icon={busyUpdate === `${found.scope}/${found.project ?? ""}/${found.name}` ? <Spinner size={14} /> : undefined}
      onClick={() => void update(found)}>{t("skills.update")}</Button> : undefined;
  };

  const actions = (target: InstalledSkill, project?: string): MenuEntry[] => [
    target.scope === "global"
      ? { label: t("skills.moveToProject"), onSelect: () => void moveOut(target, project) }
      : { label: t("skills.moveToEveryProject"), onSelect: () => void moveOut(target, project) },
    ...(window.ohMyGameDesktop?.revealSkill ? [{
      label: t("skills.showInFolder"), icon: <FolderOpen size="sm" />,
      onSelect: () => void window.ohMyGameDesktop!.revealSkill!(target.scope, target.name, project).catch((cause: unknown) => setError(errorMessage(cause))),
    }] : []),
    "separator",
    { label: t("skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => setRemoving({ skill: target, project }) },
  ];

  if (skill) {
    const list = skill.scope === "global" ? loaded?.view.global : loaded?.view.projects?.find(({ project }) => project === skill.project)?.skills;
    const found = list?.find(({ name }) => name === skill.name);
    const project = skill.project ? projectsById.get(skill.project) : undefined;
    return <section className="skills-page">
      {phase === "loading" ? <SkillsState /> : null}
      {phase === "error" ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={() => void load()}>{t("common.retry")}</Button>} /> : null}
      {phase === "ready" && !found ? <Empty fill title={t("skills.notFound")} action={<Button onClick={() => onOpenSkill()}>{t("skills.title")}</Button>} /> : null}
      {phase === "ready" && found ? <SkillDetail key={`${skill.scope}/${skill.name}/${skill.project ?? ""}`} skill={found} project={project}
        error={error} onBack={() => onOpenSkill()} actions={actions(found, skill.project)} onTryPlugin={onTryPlugin} /> : null}
      {dialogs}
    </section>;
  }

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

  const installedTab = <>
    {phase === "ready" && error ? <Alert tone="danger" title={error} /> : null}
    {phase === "loading" ? <SkillsState /> : null}
    {phase === "error" ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={() => void load()}>{t("common.retry")}</Button>} /> : null}
    {phase === "ready" ? <div className="skills-groups">
      {nothing ? normalized
        ? fromPlugins.length ? null : <Empty title={t("skills.noMatch")} />
        : <Empty title={t("skills.none")} description={t("skills.noneHint")} action={<div className="skills-empty-actions">
          <Button icon={<Skill size="sm" />} onClick={() => making.open("")}>{t("skills.makeWithAi")}</Button>
          <Button icon={<Globe2 size="sm" />} onClick={() => setAdding("github")}>{t("skills.addFromGitHub")}</Button>
          <Button icon={<Monitor size="sm" />} onClick={() => setAdding("local")}>{t("skills.addFromComputer")}</Button>
        </div>} /> : null}
      {global.length ? <SkillGroup title={t("skills.everyProject")}>
        {global.map((each) => <SkillRow key={each.name} skill={each} menu={actions(each)} update={updateButton(each)}
          onOpen={() => onOpenSkill({ scope: "global", name: each.name })} />)}
      </SkillGroup> : null}
      {projectGroups.map(({ project, skills }) => <SkillGroup key={project.id} title={project.name}>
        {skills.map((each) => <SkillRow key={each.name} skill={each} menu={actions(each, project.id)} update={updateButton(each, project.id)}
          onOpen={() => onOpenSkill({ scope: "project", name: each.name, project: project.id })} />)}
      </SkillGroup>)}
      {fromPlugins.length ? <section className="skills-from-plugins" aria-labelledby={`${pluginsId}-title`}>
        <button type="button" id={`${pluginsId}-title`} className="skills-from-plugins-toggle" aria-expanded={pluginsShown} aria-controls={pluginsId}
          onClick={() => setPluginsOpen(!pluginsShown)}>
          <ChevronRight size="xs" className="skills-from-plugins-caret" />
          {t("skills.fromPlugins")}<span>{fromPlugins.reduce((sum, plugin) => sum + plugin.skills.length, 0)}</span>
        </button>
        {pluginsShown ? <div id={pluginsId}>
          <p className="skills-from-plugins-hint">{t("skills.fromPluginsHint")}</p>
          <ul className="skills-plugin-list">
            {fromPlugins.map((plugin) => <PluginSkillsRow key={plugin.id} plugin={plugin} onOpen={() => onOpenPlugin(plugin.id)} />)}
          </ul>
        </div> : null}
      </section> : null}
    </div> : null}
  </>;

  return <section className="skills-page">
    <SidebarPageHeader title={t("skills.title")} actions={<div className="skills-toolbar" ref={making.anchor}>
      <SearchInput value={query} onChange={setQuery} placeholder={t("skills.search")} label={t("skills.search")} />
      <DropdownMenu placement="bottom-end" items={addItems} trigger={(props) => (
        <Button {...props} variant="primary" disabled={!loaded} icon={<CirclePlus size="sm" />}>{t("skills.add")}</Button>
      )} />
      {making.popover}
    </div>} />
    {tab ? <>
      <Tabs<SkillsTab> variant="pills" label={t("skills.title")} value={tab} onChange={changeTab} tabs={[
        { value: "discover", label: t("skills.discoverTab") },
        { value: "installed", label: t("skills.installedTab"), attention: updates.length ? t("skills.updatesAvailable") : undefined },
      ]} />
      <div className="skills-panel" role="tabpanel" aria-label={t(tab === "discover" ? "skills.discoverTab" : "skills.installedTab")}>
        {tab === "discover"
          ? <SkillDiscover listing={market} error={marketError} installed={installedNames} projects={loaded?.projects ?? []} query={query}
            onRetry={() => void loadMarket()} onInstalled={async (name, target) => {
              await load();
              onOpenSkill({ scope: target.scope, name, ...(target.scope === "project" ? { project: target.project } : {}) });
            }} />
          : installedTab}
      </div>
    </> : <SkillsState />}
    {dialogs}
  </section>;
}

function SkillsState(): ReactNode {
  return <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div>;
}

function SkillGroup({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
  const id = useId();
  return <section className="skills-group" aria-labelledby={id}>
    <h2 id={id}>{title}{hint ? <span className="skills-group-hint">{hint}</span> : null}</h2>
    <ul className="skills-list">{children}</ul>
  </section>;
}

function SkillRow({ skill, menu, update, onOpen }: { skill: InstalledSkill; menu: MenuEntry[]; update?: ReactNode; onOpen: () => void }): ReactNode {
  const source = skillSourceLabel(skill.source);
  return <li className="skills-row">
    <button type="button" className="skills-row-open" onClick={onOpen}>
      <SkillIcon />
      <span className="skills-row-text">
        <span className="skills-row-title">
          <strong>{skillDisplayName(skill.name)}</strong>
          {skill.on === false ? <span className="skills-row-mark">{t("skills.off")}</span> : null}
        </span>
        <span className="skills-row-description">{skill.description || t("skills.noDescription")}</span>
      </span>
      {source ? <span className="skills-row-source" title={source}>{source}</span> : null}
    </button>
    {update}
    <DropdownMenu placement="bottom-end" items={menu} trigger={(props) => (
      <IconButton {...props} size="sm" label={t("skills.more", { name: skillDisplayName(skill.name) })}><MoreHorizontal size="sm" /></IconButton>
    )} />
  </li>;
}

/** A plugin's Skills, in one quiet line that opens the plugin. */
function PluginSkillsRow({ plugin, onOpen }: { plugin: StorePlugin; onOpen: () => void }): ReactNode {
  return <li>
    <button type="button" className="skills-plugin-row" onClick={onOpen}>
      <PluginIcon plugin={plugin} />
      <strong>{plugin.displayName}</strong>
      <span>{plugin.skills.map(({ name }) => skillDisplayName(name)).join(" · ")}</span>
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
