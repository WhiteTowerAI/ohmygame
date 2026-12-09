// Skills (/skills): OhMyGame's page (skills.tsx, skill-detail.tsx) over `omg skill list --everywhere`, `show` and
// `remove`; Discover and Add are in skill-discover.tsx. The tabs show at once, as the plugins page's, Discover first
// (Installed when the address names a Skill); each says while it loads. Installed lists the Skills for every project,
// then each project's own, then, folded, the ones that come with plugins and with OhMyGame; the open one shows its
// SKILL.md and files beside the list. Removing is for this computer, as plugins' is. A plugin's Skills go with the
// plugin, so they're managed on the plugins page.
import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import { keep, kept } from "../kept.ts";
import { navigate } from "../app.tsx";
import { engine, isLocal, listProjects, type Project, projectClient } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { ChevronLeft, ChevronRight, CirclePlus, FileText, Globe2, Monitor, MoreHorizontal, Search, Skill as SkillMark, Sparkles, Trash2 } from "../icons.ts";
import { GameIcon } from "../game-icon.tsx";
import { Markdown } from "../markdown.tsx";
import { PageFrame, PageHeader, useSidebarLayout } from "../shell.tsx";
import { Alert, Button, DropdownMenu, Empty, IconButton, Loading, SearchInput, Tabs, useConfirm } from "../ui/index.ts";
import { AddSkill, type Market, SkillDiscover, type Target } from "./skill-discover.tsx";
import { SkillPublish } from "./skill-publish.tsx";
import { TryProject } from "./plugins.tsx";

type Scope = "builtin" | "plugin" | "global" | "project";

interface Skill {
  name: string;
  description: string;
  scope: Scope;
  plugin?: string;
  folder: string;
  agents: string[];
  source?: string;
  id?: string;
  version?: string;
}

interface Listed {
  skills: Skill[];
  projects: { name: string; root: string; skills: Skill[] }[];
}

/** The open Skill: by name and where it comes from, and its project for a project's own. */
interface Chosen {
  name: string;
  scope: Scope;
  root?: string;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const same = (skill: Skill, root: string | undefined, chosen: Chosen | undefined) => !!chosen && chosen.name === skill.name && chosen.scope === skill.scope && chosen.root === root;
/** The SKILL.md without its front matter, which the head shows as the name and description. */
const body = (text: string) => text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");

export function Skills() {
  // What was read last shows at once (kept.ts) while it is read again.
  const [listed, setListed] = useState(() => kept<Listed>("skills"));
  const [plugins, setPlugins] = useState(() => kept<Map<string, Words>>("skills:plugins") ?? new Map<string, Words>());
  const pluginName = (name: string) => wordsIn(plugins.get(name) ?? name);
  const [failed, setFailed] = useState<string>();
  const [query, setQuery] = useState("");
  // One named in the address (a chat's "View") opens on Installed.
  const [chosen, setChosen] = useState<Chosen | undefined>(() => {
    const asked = new URLSearchParams(location.search);
    const name = asked.get("name");
    const scope = asked.get("scope") as Scope | null;
    return name && scope ? { name, scope, ...(asked.get("root") ? { root: asked.get("root")! } : {}) } : undefined;
  });
  const [bundledOpen, setBundledOpen] = useState<boolean>();
  const [market, setMarket] = useState(() => kept<Market>("skills:market"));
  const [marketFailed, setMarketFailed] = useState<string>();
  const [projectList, setProjectList] = useState<Project[]>([]);
  const [tab, setTab] = useState<"discover" | "installed">(() => (new URLSearchParams(location.search).get("name") ? "installed" : "discover"));
  const [adding, setAdding] = useState<"github" | "computer" | "ai">();
  const local = isLocal();
  const bundledId = useId();
  const { narrow } = useSidebarLayout();

  const load = useCallback(async () => {
    try {
      const [skills, installed] = await Promise.all([engine.run("skill_list", { everywhere: true }), engine.run("plugin_list", {}).catch(() => undefined)]);
      const data = skills.data as { skills: Skill[]; projects?: Listed["projects"] };
      setListed(keep("skills", { skills: data.skills, projects: data.projects ?? [] }));
      const named = ((installed?.data as { plugins?: { name: string; displayName?: Words }[] } | undefined)?.plugins ?? []).map((plugin) => [plugin.name, plugin.displayName ?? plugin.name] as const);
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
  useEffect(() => {
    void load();
    void loadMarket();
    listProjects().then((all) => setProjectList(all.filter((project) => !project.missing)), () => undefined);
  }, [load, loadMarket]);
  const installedHere = async (name: string, target: Target) => {
    setAdding(undefined);
    await Promise.all([load(), loadMarket()]);
    setTab("installed");
    setChosen({ name, scope: target.scope, ...(target.scope === "project" ? { root: target.root } : {}) });
  };

  const words = query.trim().toLowerCase();
  const matches = (skill: Skill) => !words || `${skill.name} ${skill.description} ${skill.plugin ? pluginName(skill.plugin) : ""}`.toLowerCase().includes(words);
  const global = (listed?.skills ?? []).filter((skill) => skill.scope === "global" && matches(skill));
  const projects = (listed?.projects ?? []).map((project) => ({ ...project, skills: project.skills.filter(matches) })).filter((project) => project.skills.length);
  const bundled = (listed?.skills ?? []).filter((skill) => (skill.scope === "plugin" || skill.scope === "builtin") && matches(skill));
  // The ones that come with plugins and OhMyGame are folded until opened, or while a search finds some.
  const bundledShown = bundledOpen ?? (!!words && bundled.length > 0);

  // The open one: the one chosen while it's still listed, else (beside the list) the first.
  const all: { skill: Skill; root?: string }[] = [...global.map((skill) => ({ skill })), ...projects.flatMap((project) => project.skills.map((skill) => ({ skill, root: project.root }))), ...(bundledShown ? bundled.map((skill) => ({ skill })) : [])];
  const open = all.find(({ skill, root }) => same(skill, root, chosen)) ?? (narrow || chosen ? undefined : all[0]);
  const projectOf = (root: string | undefined) => listed?.projects.find((project) => project.root === root)?.name;

  const row = (skill: Skill, root?: string) => (
    <li key={`${root ?? skill.scope}/${skill.plugin ?? ""}/${skill.name}`} className="installed-plugin-row">
      <button type="button" className="installed-plugin-open" aria-current={open && open.skill === skill ? "true" : undefined} onClick={() => setChosen({ name: skill.name, scope: skill.scope, ...(root ? { root } : {}) })}>
        <span className="plugin-tile skill-icon" aria-hidden="true">
          <SkillMark size="md" />
        </span>
        <span className="installed-plugin-label">
          <span className="installed-plugin-title">
            <span className="installed-plugin-identity">
              <span className="installed-plugin-name">{skill.name}</span>
            </span>
          </span>
          <span className="installed-plugin-meta">
            <span className="discover-row-text">{skill.scope === "plugin" ? pluginName(skill.plugin!) : skill.scope === "builtin" ? "OhMyGame" : skill.description || t("skills.noDescription")}</span>
          </span>
        </span>
      </button>
    </li>
  );
  const group = (key: string, title: string, rows: ReactNode) => (
    <section key={key} className="installed-plugin-group" aria-label={title}>
      <div className="installed-plugin-group-head">
        <h2>{title}</h2>
      </div>
      <ul className="installed-plugin-list">{rows}</ul>
    </section>
  );

  const installed = () => {
    if (!global.length && !projects.length && !bundled.length) return words ? <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} /> : <Empty fill art={<GameIcon name="book" tone="neutral" size={40} />} title={t("skills.none")} />;
    return (
      <div className="installed-plugins" data-compact={narrow || undefined}>
        <aside className="installed-plugin-inventory scroll-on-hover" aria-label={t("skills.installedTab")} hidden={narrow && !!open}>
          {global.length ? group("global", t("skills.everyProject"), global.map((skill) => row(skill))) : null}
          {projects.map((project) => group(project.root, project.name, project.skills.map((skill) => row(skill, project.root))))}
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
                  <p className="skills-from-plugins-hint">{t("skills.bundledHint")}</p>
                  <ul className="installed-plugin-list">{bundled.map((skill) => row(skill))}</ul>
                </div>
              ) : null}
            </section>
          ) : null}
        </aside>
        <section className="installed-plugin-editor" aria-label={t("skills.detailPane")} hidden={!open}>
          {narrow && open ? (
            <Button size="sm" variant="ghost" icon={<ChevronLeft size="sm" />} onClick={() => setChosen(undefined)}>
              {t("skills.installedTab")}
            </Button>
          ) : null}
          {open ? (
            <div className="installed-plugin-document scroll-on-hover">
              <SkillPage
                key={`${open.root ?? open.skill.scope}/${open.skill.plugin ?? ""}/${open.skill.name}`}
                skill={open.skill}
                root={open.root}
                beside={(open.root ? listed?.projects.find((project) => project.root === open.root)?.skills : listed?.skills.filter((each) => each.scope === "global")) ?? []}
                usedIn={open.skill.scope === "plugin" ? t("skills.withPlugin", { name: pluginName(open.skill.plugin!) }) : open.skill.scope === "builtin" ? t("skills.withNext") : (projectOf(open.root) ?? t("skills.everyProject"))}
                onRemoved={async () => {
                  setChosen(undefined);
                  await load();
                }}
                onMoved={async () => {
                  setChosen({ name: open.skill.name, scope: "global" });
                  await load();
                }}
              />
            </div>
          ) : null}
        </section>
      </div>
    );
  };

  const split = tab === "installed" && !!listed && (global.length > 0 || projects.length > 0 || bundled.length > 0);
  return (
    <PageFrame active="skills">
      <section className={`skills-page plugins-page page-wide${split ? " is-split" : ""}`}>
        <PageHeader
          title={t("skills.title")}
          lead={
            <Tabs<"discover" | "installed">
              variant="pills"
              label={t("skills.title")}
              value={tab}
              onChange={setTab}
              tabs={[
                { value: "discover", label: t("skills.discoverTab") },
                { value: "installed", label: t("skills.installedTab") },
              ]}
            />
          }
          actions={
            <div className="skills-toolbar">
              <SearchInput value={query} onChange={setQuery} placeholder={t("skills.search")} label={t("skills.search")} />
              {local ? (
                <DropdownMenu
                  placement="bottom-end"
                  items={[
                    { label: t("skills.makeWithAi"), icon: <Sparkles size="sm" />, onSelect: () => setAdding("ai") },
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
            <SkillDiscover market={market} failed={marketFailed} query={query} projects={projectList} onRetry={() => void loadMarket(true)} onInstalled={(name, target) => void installedHere(name, target)} />
          </div>
        ) : (
          <div className="skills-panel plugins-panel" role="tabpanel" aria-label={t("skills.installedTab")}>
            {listed ? (
              <div className="installed-plugin-workspace">{installed()}</div>
            ) : failed ? (
              <Empty fill tone="error" title={t("skills.loadFailed")} description={failed} action={<Button onClick={() => void load()}>{t("common.retry")}</Button>} />
            ) : (
              <Loading />
            )}
          </div>
        )}
      </section>
      {adding === "github" || adding === "computer" ? <AddSkill from={adding} projects={projectList} onClose={() => setAdding(undefined)} onInstalled={(name, target) => void installedHere(name, target)} /> : null}
      {adding === "ai" ? <TryProject label={t("skills.makeWithAi")} description={t("skills.makeHint")} query={{ skill: "1" }} onClose={() => setAdding(undefined)} /> : null}
    </PageFrame>
  );
}

/** One Skill, as OhMyGame's: its head with ⋯ (remove), About (its SKILL.md) and Files, and Information. */
/** One the person made or added from their own files, which they may publish: not from the market or someone's GitHub. */
const isOwn = (skill: Skill) => (skill.scope === "global" || skill.scope === "project") && !skill.source?.startsWith("market:") && !skill.source?.startsWith("github:");

function SkillPage({ skill, root, usedIn, beside, onRemoved, onMoved }: { skill: Skill; root?: string; usedIn: string; beside: Skill[]; onRemoved: () => Promise<void>; onMoved: () => Promise<void> }) {
  const [shown, setShown] = useState<{ text: string; files: string[] }>();
  const [failed, setFailed] = useState<string>();
  const [tab, setTab] = useState<"about" | "files">("about");
  const [confirm, confirmDialog] = useConfirm();
  const [publishing, setPublishing] = useState(false);
  const client = useMemo(() => (root ? projectClient(root) : engine), [root]);
  const removable = isLocal() && (skill.scope === "global" || skill.scope === "project");

  useEffect(() => {
    let current = true;
    client.run("skill_show", { name: skill.name, scope: skill.scope }).then(
      (result) => current && setShown(result.data as { text: string; files: string[] }),
      (cause: unknown) => current && setFailed(failure(cause)),
    );
    return () => {
      current = false;
    };
  }, [client, skill.name, skill.scope]);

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
    try {
      await client.run("skill_move", { name: skill.name, to: "global" }, { yes: true });
      await onMoved();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const source = skill.id ? `${t("skills.sourceMarket")} · ${skill.id}` : skill.source;

  return (
    <div className="plugin-page skill-page">
      <header className="plugin-head">
        <span className="plugin-tile plugin-tile-large skill-icon" aria-hidden="true">
          <SkillMark size="lg" />
        </span>
        <div>
          <h1>
            <span>{skill.name}</span>
          </h1>
          <p>{skill.description || t("skills.noDescription")}</p>
        </div>
        <div className="plugin-head-actions">
          {skill.scope === "plugin" ? <Button onClick={() => navigate(`/plugins/${encodeURIComponent(skill.plugin!)}`)}>{t("skills.openPlugin")}</Button> : null}
          {removable ? (
            <DropdownMenu
              placement="bottom-end"
              items={[
                ...(isOwn(skill) ? [{ label: t("skillPublish.action"), onSelect: () => setPublishing(true) }] : []),
                ...(skill.scope === "project" ? [{ label: t("skills.moveToEveryProject"), onSelect: () => void share() }] : []),
                ...(isOwn(skill) || skill.scope === "project" ? ["separator" as const] : []),
                { label: t("skills.remove"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void remove() },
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
          <dl className="plugin-props">
            <dt>{t("skills.usedIn")}</dt>
            <dd>{usedIn}</dd>
            {source ? (
              <>
                <dt>{t("skills.source")}</dt>
                <dd>
                  <span title={source}>{source}</span>
                </dd>
              </>
            ) : null}
            {skill.agents.length === 1 ? (
              <>
                <dt>{t("skills.agents")}</dt>
                <dd>{t("skills.claudeOnly")}</dd>
              </>
            ) : null}
          </dl>
        </aside>
      </div>
      {confirmDialog}
      {publishing ? (
        <SkillPublish
          name={skill.name}
          project={skill.scope === "project"}
          choices={beside.filter((each) => isOwn(each) && each.scope === skill.scope).map((each) => each.name)}
          client={client}
          onClose={() => setPublishing(false)}
        />
      ) : null}
    </div>
  );
}

/** A Skill's files beside the one chosen, as OhMyGame's: Markdown shown as it reads, other text as it is. */
function SkillFiles({ client, skill, files }: { client: typeof engine; skill: Skill; files: string[] }) {
  const [file, setFile] = useState("SKILL.md");
  const [shown, setShown] = useState<{ file: string; size: number; text?: string; failed?: string }>();
  useEffect(() => {
    let current = true;
    client.run("skill_show", { name: skill.name, scope: skill.scope, file }).then(
      (result) => current && setShown(result.data as { file: string; size: number; text?: string }),
      (cause: unknown) => current && setShown({ file, size: 0, failed: failure(cause) }),
    );
    return () => {
      current = false;
    };
  }, [client, skill.name, skill.scope, file]);
  const view = shown?.file === file ? shown : undefined;
  return (
    <div className="skill-files">
      <ul className="skill-files-tree" aria-label={t("skills.files")}>
        {files.map((each) => (
          <li key={each} style={{ "--skill-file-depth": each.split("/").length - 1 } as CSSProperties}>
            <button type="button" aria-current={each === file ? "true" : undefined} onClick={() => setFile(each)} title={each}>
              <FileText size="sm" />
              <span>{each.split("/").pop()}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="skill-files-view">
        <div className="skill-files-head">
          <strong>{file}</strong>
          {view && !view.failed ? <span>{size(view.size)}</span> : null}
        </div>
        {!view ? (
          <Loading />
        ) : view.failed ? (
          <Alert tone="danger" title={view.failed} />
        ) : view.text === undefined ? (
          <p className="skill-files-none">{t("skills.noPreview")}</p>
        ) : /\.(?:md|markdown)$/i.test(file) ? (
          <div className="skill-markdown">
            <Markdown text={file === "SKILL.md" ? body(view.text) : view.text} />
          </div>
        ) : (
          <pre className="skill-files-text">{view.text}</pre>
        )}
      </div>
    </div>
  );
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
