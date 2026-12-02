import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import type { StorePlugin } from "../shared/plugins.js";
import type { InstalledSkill, SkillsView } from "../shared/skills.js";
import { listProjects, listSkills, listStorePlugins, moveSkill, removeSkill, waitForRuntime, type SkillTarget } from "./api.js";
import { skillDisplayName } from "./composer-mentions.js";
import { t } from "./i18n.js";
import { CirclePlus, FolderOpen, Globe2, Monitor, MoreHorizontal, Trash2 } from "./icons.js";
import { PluginIcon } from "./plugin-icons.js";
import type { TryPlugin } from "./plugin-try.js";
import type { SkillRoute } from "./routes.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { SidebarPageHeader } from "./sidebar-page.js";
import { SkillAddDialog, type SkillAddKind } from "./skill-add-dialog.js";
import { SkillDetail } from "./skill-detail.js";
import { SkillCover, skillSourceLabel } from "./skill-media.js";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, SearchInput, Select, Spinner, type MenuEntry } from "./ui/index.js";
import "./skills.css";

interface Loaded {
  view: SkillsView;
  projects: ProjectState[];
  plugins: StorePlugin[];
}

/**
 * The Skills page: Skills installed for every project, each project's own, and
 * the Skills plugins bring. See docs/skills.md.
 */
export function SkillsPage({ skill, onOpenSkill, onOpenPlugin, onTryPlugin }: {
  skill?: SkillRoute;
  onOpenSkill: (skill?: SkillRoute) => void;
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

  async function load(): Promise<void> {
    try {
      await waitForRuntime();
      const [view, projects, plugins] = await Promise.all([listSkills(), listProjects(), listStorePlugins()]);
      setLoaded({ view, projects, plugins });
      setError(undefined);
      setPhase("ready");
    } catch (cause) {
      setError(errorMessage(cause));
      setPhase((current) => current === "ready" ? current : "error");
    }
  }
  useEffect(() => { void load(); }, [generation]);

  const projectsById = useMemo(() => new Map((loaded?.projects ?? []).map((project) => [project.id, project])), [loaded]);
  // A plugin's Skills are listed with it, for reference: they're managed in Plugins.
  const pluginSkills = useMemo(() => (loaded?.plugins ?? [])
    .filter((plugin) => plugin.grants?.enabled !== false && plugin.skills.length)
    .sort((a, b) => a.displayName.localeCompare(b.displayName)), [loaded]);

  const normalized = query.trim().toLowerCase();
  const matches = (name: string, description: string, extra = "") => !normalized
    || `${name} ${skillDisplayName(name)} ${description} ${extra}`.toLowerCase().includes(normalized);

  const addItems: MenuEntry[] = [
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
  const installedCount = (loaded?.view.global.length ?? 0) + (loaded?.view.projects ?? []).reduce((sum, { skills }) => sum + skills.length, 0);
  const nothing = !global.length && !projectGroups.length && !fromPlugins.length;

  return <section className="skills-page">
    <SidebarPageHeader title={t("skills.title")} actions={<div className="skills-toolbar">
      <SearchInput value={query} onChange={setQuery} placeholder={t("skills.search")} label={t("skills.search")} />
      <DropdownMenu placement="bottom-end" items={addItems} trigger={(props) => (
        <Button {...props} variant="primary" disabled={!loaded} icon={<CirclePlus size="sm" />}>{t("skills.add")}</Button>
      )} />
    </div>} />
    {phase === "ready" && error ? <Alert tone="danger" title={error} /> : null}
    {phase === "loading" ? <SkillsState /> : null}
    {phase === "error" ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={() => void load()}>{t("common.retry")}</Button>} /> : null}
    {phase === "ready" && nothing ? normalized
      ? <Empty fill title={t("skills.noMatch")} />
      : <Empty fill title={t("skills.none")} description={t("skills.noneHint")} action={<div className="skills-empty-actions">
        <Button icon={<Globe2 size="sm" />} onClick={() => setAdding("github")}>{t("skills.addFromGitHub")}</Button>
        <Button icon={<Monitor size="sm" />} onClick={() => setAdding("local")}>{t("skills.addFromComputer")}</Button>
      </div>} /> : null}
    {phase === "ready" && !nothing ? <div className="skills-groups">
      {global.length ? <SkillGroup title={t("skills.everyProject")}>
        {global.map((each) => <SkillRow key={each.name} skill={each} menu={actions(each)}
          onOpen={() => onOpenSkill({ scope: "global", name: each.name })} />)}
      </SkillGroup> : null}
      {projectGroups.map(({ project, skills }) => <SkillGroup key={project.id} title={project.name}>
        {skills.map((each) => <SkillRow key={each.name} skill={each} project={project.id} menu={actions(each, project.id)}
          onOpen={() => onOpenSkill({ scope: "project", name: each.name, project: project.id })} />)}
      </SkillGroup>)}
      {fromPlugins.length ? <SkillGroup title={t("skills.fromPlugins")} hint={t("skills.fromPluginsHint")}>
        {fromPlugins.map((plugin) => <PluginSkillsRow key={plugin.id} plugin={plugin} onOpen={() => onOpenPlugin(plugin.id)} />)}
      </SkillGroup> : null}
      {!installedCount && !normalized ? <p className="skills-first-hint">{t("skills.noneHint")}</p> : null}
    </div> : null}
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

function SkillRow({ skill, project, menu, onOpen }: { skill: InstalledSkill; project?: string; menu: MenuEntry[]; onOpen: () => void }): ReactNode {
  const source = skillSourceLabel(skill.source);
  return <li className="skills-row">
    <button type="button" className="skills-row-open" onClick={onOpen}>
      <SkillCover refTo={{ skill, project }} cover={skill.cover} name={skill.name} />
      <span className="skills-row-text">
        <span className="skills-row-title">
          <strong>{skillDisplayName(skill.name)}</strong>
          {skill.on === false ? <span className="skills-row-mark">{t("skills.off")}</span> : null}
        </span>
        <span className="skills-row-description">{skill.description || t("skills.noDescription")}</span>
      </span>
      {source ? <span className="skills-row-source" title={source}>{source}</span> : null}
    </button>
    <DropdownMenu placement="bottom-end" items={menu} trigger={(props) => (
      <IconButton {...props} size="sm" label={t("skills.more", { name: skillDisplayName(skill.name) })}><MoreHorizontal size="sm" /></IconButton>
    )} />
  </li>;
}

/** A plugin's Skills, in one row that opens the plugin. */
function PluginSkillsRow({ plugin, onOpen }: { plugin: StorePlugin; onOpen: () => void }): ReactNode {
  return <li className="skills-row">
    <button type="button" className="skills-row-open" onClick={onOpen}>
      <span className="skill-cover skill-cover-plugin" aria-hidden="true"><PluginIcon plugin={plugin} /></span>
      <span className="skills-row-text">
        <span className="skills-row-title"><strong>{plugin.displayName}</strong><span className="skills-row-mark">{t("skills.count", { count: plugin.skills.length })}</span></span>
        <span className="skills-row-description">{plugin.skills.map(({ name }) => name).join(" · ")}</span>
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
