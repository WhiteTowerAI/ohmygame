// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search, the sort, grid or list,
// and "New project" above cards (or rows) with the latest playtest's picture. Projects have no type here, so there is
// no type filter or column. New projects start on Home.
import { type DragEvent, type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, onNewEvents, type Project, upload } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Archive, FilePlus, FolderOpen, Import, LayoutGrid, List, MoreHorizontal, Plus, Spinner } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { openSignIn } from "./account.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Alert, Button, ContextMenu, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SearchInput, SegmentedControl, Select, Tooltip } from "../ui/index.ts";
import { openNewGame } from "./new-game.tsx";
import { filesInEntry, filesInPicked } from "../pick.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { Generating } from "./parts.tsx";

import { type Check, checkTitle } from "./settings-agents.tsx";
import { GameIcon } from "../game-icon.tsx";

export function Projects({ paid }: { paid: Set<string> }) {
  const projects = useProjects();
  const projectsFolder = useProjectsFolder();
  const [query, setQuery] = useState("");
  // The from-file dialog, open with what was dropped on the page when that is how it opened.
  const [importing, setImporting] = useState<{ source?: Source } | false>(false);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const [error, setError] = useState<string>();
  const checks = useChecks();

  const [sort, chooseSort] = useState<Sort>(() => (localStorage.getItem(SORT_KEY) === "name" ? "name" : "updated"));
  const [layout, chooseLayout] = useState<Layout>(() => (localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "grid"));
  // Plugin projects are listed in Plugins › Mine.
  const shown = projects
    ?.filter((project) => !project.plugin && project.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((left, right) => (sort === "name" ? left.name.localeCompare(right.name, language()) : right.lastUsedAt.localeCompare(left.lastUsedAt)));
  return (
    <PageFrame active="projects">
      {/* As OhMyGame's: a folder or ZIP dropped anywhere on the page opens the from-file dialog with it. */}
      <div
        className="projects-import-region page-wide"
        onDragEnter={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          dragDepth.current++;
          setDropping(true);
        }}
        onDragOver={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDropping(false);
        }}
        onDrop={(event) => {
          if (importing || !hasFiles(event.dataTransfer)) return;
          event.preventDefault();
          dragDepth.current = 0;
          setDropping(false);
          void droppedSource(event.dataTransfer).then((dropped) => (typeof dropped === "string" ? setError(dropped) : (setError(undefined), setImporting({ source: dropped }))));
        }}
      >
        <PageHeader
          title={t("sidebar.projects")}
          lead={
            <div className="projects-search">
              <SearchInput value={query} onChange={setQuery} label={t("projects.search")} placeholder={t("projects.search")} />
            </div>
          }
          actions={
            <div className="projects-controls">
              <Generating paid={paid} />
              <Select<Sort>
                label={t("projects.sort")}
                value={sort}
                onChange={(next) => {
                  chooseSort(next);
                  localStorage.setItem(SORT_KEY, next);
                }}
                options={[
                  { value: "updated", label: t("projects.recentlyUpdated") },
                  { value: "name", label: t("projects.byName") },
                ]}
              />
              <SegmentedControl<Layout>
                label={t("projects.layout")}
                value={layout}
                onChange={(next) => {
                  chooseLayout(next);
                  localStorage.setItem(LAYOUT_KEY, next);
                }}
                options={[
                  { value: "grid", label: <LayoutIcon label={t("projects.grid")}><LayoutGrid size="sm" /></LayoutIcon> },
                  { value: "list", label: <LayoutIcon label={t("projects.list")}><List size="sm" /></LayoutIcon> },
                ]}
              />
              <DropdownMenu
                placement="bottom-end"
                items={[
                  { label: t("sidebar.newProject"), icon: <FilePlus size="sm" />, onSelect: () => openNewGame() },
                  { label: t("home.fromFile"), icon: <FolderOpen size="sm" />, onSelect: () => setImporting({}) },
                ]}
                trigger={(props) => (
                  <Button {...props} variant="primary" icon={<Plus size="sm" />}>
                    {t("sidebar.newProject")}
                  </Button>
                )}
              />
            </div>
          }
        />
        <Missing checks={checks} />
        {error ? (
          <div className="projects-missing">
            <Alert tone="danger" title={error} />
          </div>
        ) : null}
        {!projects ? (
          <Loading />
        ) : projects.length === 0 ? (
          <Empty art={<GameIcon name="controller" tone="neutral" size={40} />} title={t("projects.empty")} />
        ) : shown!.length === 0 ? (
          <Empty title={t("projects.noMatch", { query: query.trim() })} />
        ) : layout === "grid" ? (
          <div className="projects-grid">
            {shown!.map((project) => (
              <ProjectCard key={project.root} project={project} />
            ))}
          </div>
        ) : (
          <div className="projects-list" role="list" aria-label={t("sidebar.projects")}>
            <div className="projects-list-head" aria-hidden="true">
              <span />
              <span>{t("projects.name")}</span>
              <span>{t("projects.updated")}</span>
            </div>
            {shown!.map((project) => (
              <div key={project.root} role="listitem">
                <ProjectRow project={project} />
              </div>
            ))}
          </div>
        )}
        {dropping ? (
          <div className="projects-drop-overlay" role="status">
            <div className="projects-drop-message">
              <Import size={28} />
              <span>{t("projects.importDropHint")}</span>
            </div>
          </div>
        ) : null}
      </div>
      {importing && projects && <NewProject suggested={suggestFolder(projects, projectsFolder)} dropped={importing.source} onClose={() => setImporting(false)} />}
    </PageFrame>
  );
}

export function ProjectCard({ project }: { project: Project }) {
  const body = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={38} />
      </span>
      <span className="project-card-meta">
        <span className="project-card-copy">
          <span className="project-card-title">
            <span className="project-card-name" title={project.name}>
              {project.name}
            </span>
          </span>
          <span className="project-card-details" title={project.missing ? project.root : new Date(project.lastUsedAt).toLocaleString(language())}>
            <span className="project-card-time">{project.missing ? t("projects.missing") : ago(project.lastUsedAt)}</span>
          </span>
        </span>
      </span>
    </>
  );
  const { menu, dialogs } = useProjectMenu(project, () => navigate(projectPath(project)));
  // One menu, from the "…" that shows on hover and from a right-click, as OhMyGame's cards.
  return (
    <>
      <ContextMenu items={menu}>
        <article className={`project-card${project.missing ? " is-missing" : ""}`}>
          <div className="project-card-body">
            {project.missing ? (
              <div className="project-card-open">{body}</div>
            ) : (
              <a className="project-card-open" href={projectPath(project)} aria-label={t("projects.open", { name: project.name })} onClick={(event) => follow(event, projectPath(project))}>
                {body}
              </a>
            )}
            <span className="project-card-actions">
              <DropdownMenu
                placement="bottom-end"
                items={menu}
                trigger={(props) => (
                  <IconButton {...props} size="sm" label={t("projectMenu.actions", { name: project.name })}>
                    <MoreHorizontal size="md" />
                  </IconButton>
                )}
              />
            </span>
          </div>
        </article>
      </ContextMenu>
      {dialogs}
    </>
  );
}

type Sort = "updated" | "name";
type Layout = "grid" | "list";
const SORT_KEY = "omg.projects-sort";
const LAYOUT_KEY = "omg.projects-layout";

/** An icon-only segment, named for screen readers and in a tooltip. */
function LayoutIcon({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip content={label}>
      <span className="projects-layout-icon" role="img" aria-label={label}>
        {children}
      </span>
    </Tooltip>
  );
}

/** A project as a row of the list layout (OhMyGame's ProjectRow), without the type column. */
function ProjectRow({ project }: { project: Project }) {
  const { menu, dialogs } = useProjectMenu(project, () => navigate(projectPath(project)));
  const inside = (
    <>
      <span className="project-card-preview" aria-hidden="true">
        <ProjectCover project={project} className="project-card-cover" iconSize={18} />
      </span>
      <span className="project-card-title">
        <span className="project-card-name" title={project.name}>
          {project.name}
        </span>
      </span>
      <span className="project-row-time" title={project.missing ? project.root : new Date(project.lastUsedAt).toLocaleString(language())}>
        {project.missing ? t("projects.missing") : ago(project.lastUsedAt)}
      </span>
    </>
  );
  return (
    <>
      <ContextMenu items={menu}>
        <div className={`project-row${project.missing ? " is-missing" : ""}`}>
          {project.missing ? (
            <div className="project-row-open">{inside}</div>
          ) : (
            <a className="project-row-open" href={projectPath(project)} aria-label={t("projects.open", { name: project.name })} onClick={(event) => follow(event, projectPath(project))}>
              {inside}
            </a>
          )}
          <span className="project-row-actions">
            <DropdownMenu
              placement="bottom-end"
              items={menu}
              trigger={(props) => (
                <IconButton {...props} size="sm" label={t("projectMenu.actions", { name: project.name })}>
                  <MoreHorizontal size="md" />
                </IconButton>
              )}
            />
          </span>
        </div>
      </ContextMenu>
      {dialogs}
    </>
  );
}

/** Settings › General's folder for new projects (`projects.folder`), when set. */
export const readProjectsFolder = () =>
  engine.run("config_get", { key: "projects.folder" }).then(
    (result) => (result.data as { value?: string }).value,
    () => undefined,
  );

export function useProjectsFolder(): string | undefined {
  const [folder, setFolder] = useState<string>();
  useEffect(() => {
    let live = true;
    void readProjectsFolder().then((value) => live && setFolder(value));
    return () => {
      live = false;
    };
  }, []);
  return folder;
}

/** In the folder Settings names, else beside the newest project, else ~/Games; named `base`, numbered while taken. */
export function suggestFolder(projects: Project[], folder?: string, base = "my-game"): string {
  const latest = projects.find((project) => !project.missing);
  const parent = folder ?? (latest ? latest.root.slice(0, latest.root.lastIndexOf("/")) : "~/Games");
  const taken = new Set(projects.map((project) => project.name));
  let name = base;
  for (let number = 2; taken.has(name); number++) name = `${base}-${number}`;
  return `${parent}/${name}`;
}

/** A game to start from, dropped or picked: a ZIP as it is, or a folder's files, packed when the project is made. */
type Source = { name: string; zip: File } | { name: string; files: PickedFile[] };

const hasFiles = (transfer: DataTransfer) => [...transfer.types].includes("Files");

/** The folder or ZIP in a drop, or the message saying why it isn't one. */
async function droppedSource(transfer: DataTransfer): Promise<Source | string> {
  const items = [...transfer.items].filter((each) => each.kind === "file");
  if (items.length !== 1) return t("projects.importDropOne");
  const entry = items[0]!.webkitGetAsEntry();
  const file = items[0]!.getAsFile();
  try {
    if (entry?.isDirectory) return { name: entry.name, files: await filesInEntry(entry as FileSystemDirectoryEntry) };
    if (file && /\.zip$/i.test(file.name)) return { name: file.name, zip: file };
    return t("newProject.dropWhat");
  } catch (cause) {
    return cause instanceof Error && cause.message === "tooMany" ? t("newProject.tooMany") : String(cause);
  }
}

const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** A project from a game's ZIP or folder (`omg new --from`), as OhMyGame's 选择项目; new games start from Home's kinds. */
export function NewProject({ suggested, dropped, onClose }: { suggested: string; dropped?: Source; onClose: () => void }) {
  const named = (chosen: Source) => `${suggested.slice(0, suggested.lastIndexOf("/") + 1)}${chosen.name.replace(/\.zip$/i, "").replace(/[^\w.-]+/g, "-") || "my-game"}`;
  const [folder, setFolder] = useState(dropped ? named(dropped) : suggested);
  const [source, setSource] = useState<Source | undefined>(dropped);
  const [over, setOver] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // The folder is named after the game, until the person names it.
  const [renamed, setRenamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const choose = (chosen: Source) => {
    setSource(chosen);
    setError(undefined);
    if (!renamed) setFolder(named(chosen));
  };
  // A ZIP or a folder dropped anywhere on the dialog.
  const drop = async (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const dropped = await droppedSource(event.dataTransfer);
    if (typeof dropped === "string") setError(dropped);
    else choose(dropped);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!source) return;
    setBusy(true);
    setError(undefined);
    try {
      const from = await upload("zip" in source ? source.zip : await zipFiles(source.files));
      const made = (await engine.run("project_new", { folder: folder.trim(), from })).data as { root: string };
      navigate(projectPath({ name: made.root.slice(made.root.lastIndexOf("/") + 1) }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("newProject.fromFileTitle")}
      description={t("newProject.fromFileDescription")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="new-project" disabled={busy || !folder.trim() || !source} icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}>
            {t("newProject.create")}
          </Button>
        </>
      }
    >
      <form
        id="new-project"
        className="new-project-form"
        onSubmit={submit}
        onDragOver={(event) => {
          if (![...event.dataTransfer.types].includes("Files")) return;
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => void drop(event)}
      >
        <div className={`new-project-drop${over ? " is-over" : ""}`}>
          {source ? (
            <>
              {"zip" in source ? <Archive size="lg" aria-hidden="true" /> : <FolderOpen size="lg" aria-hidden="true" />}
              <div className="new-project-drop-text">
                <strong>{source.name}</strong>
                <span>{"zip" in source ? fileSize(source.zip.size) : source.files.length === 1 ? t("newProject.oneFile") : t("newProject.files", { count: source.files.length })}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setSource(undefined)}>
                {t("newProject.change")}
              </Button>
            </>
          ) : (
            <>
              <span>{t("newProject.drop")}</span>
              <div className="new-project-drop-actions">
                <Button size="sm" onClick={() => zipInput.current?.click()}>
                  {t("newProject.chooseZip")}
                </Button>
                <Button size="sm" onClick={() => folderInput.current?.click()}>
                  {t("newProject.chooseFolder")}
                </Button>
              </div>
            </>
          )}
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) choose({ name: file.name, zip: file });
              event.target.value = "";
            }}
          />
          <input
            ref={folderInput}
            type="file"
            hidden
            {...{ webkitdirectory: "" }}
            onChange={(event) => {
              const files = event.target.files;
              if (files?.length) choose({ name: files[0]!.webkitRelativePath.split("/")[0] ?? "game", files: filesInPicked(files) });
              event.target.value = "";
            }}
          />
        </div>
        <Field label={t("newProject.folder")} error={error}>
          {(field) => (
            <Input
              {...field}
              value={folder}
              onChange={(event) => {
                setRenamed(true);
                setFolder(event.target.value);
              }}
              spellCheck={false}
            />
          )}
        </Field>
      </form>
    </Dialog>
  );
}

/** `omg doctor`'s checks, asked again when the person comes back to the page (from installing an agent, say). */
export function useChecks(): Check[] | undefined {
  const [checks, setChecks] = useState<Check[]>();
  useEffect(() => {
    const check = () =>
      void engine
        .run("doctor", {})
        .then((result) => setChecks((result.data as { checks: Check[] }).checks))
        .catch(() => {});
    check();
    addEventListener("focus", check);
    // Signed in, OhMyGame's models arrive a moment later.
    const stop = onNewEvents((event) => event.type === "providers.changed" && check());
    return () => {
      removeEventListener("focus", check);
      stop();
    };
  }, []);
  return checks;
}

/** A notice when this computer lacks something OhMyGame needs (`omg doctor`'s ✗), leading to the settings that say what. */
export function Missing({ checks }: { checks: Check[] | undefined }) {
  const missing = checks?.filter((check) => check.status === "fail") ?? [];
  if (!missing.length) return null;
  // Only a model to connect (Pi with no key, the others signed out): a first step, not something wrong.
  const key = missing.every((check) => check.code === "agents.noKey" || check.code === "agents.signedOut");
  const signedOut = missing.find((check) => check.code === "agents.signedOut");
  return (
    <div className="projects-missing">
      <Alert
        tone={key ? "info" : "danger"}
        title={key ? t("projects.keyMissing") : t("projects.computerMissing")}
        action={
          key ? (
            <>
              <Button size="sm" variant="primary" onClick={openSignIn}>
                {t("sidebar.signIn")}
              </Button>
              <Button size="sm" onClick={() => navigate("/settings/providers")}>
                {t("projects.keyMissingAdd")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => navigate("/settings/agents")}>
                {t("projects.keyMissingAgents")}
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={() => navigate("/settings/about")}>
              {t("projects.computerMissingSee")}
            </Button>
          )
        }
      >
        {signedOut ? t("projects.signedOutHint", { agents: signedOut.values?.signedOut ?? "", command: signedOut.commands?.[0]?.command ?? "" }) : key ? t("projects.keyMissingHint") : missing.map((check) => checkTitle(check.name)).join(" · ")}
      </Alert>
    </div>
  );
}
