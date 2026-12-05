// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search and "New project" above
// cards with the latest playtest's picture, newest use first. New projects start on Home.
import { type DragEvent, type FormEvent, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, type Project, upload } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Archive, FolderOpen, MoreHorizontal, Plus, Spinner } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Alert, Button, ContextMenu, Dialog, DropdownMenu, Empty, Field, IconButton, Input, SearchInput } from "../ui/index.ts";
import { KINDS, kindName, startProject } from "./home.tsx";
import { filesInEntry, filesInPicked } from "../pick.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { Generating } from "./parts.tsx";
import { type Check, checkTitle } from "./settings.tsx";

export function Projects({ paid }: { paid: Set<string> }) {
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string>();
  const checks = useChecks();

  const shown = projects?.filter((project) => project.name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <PageFrame active="projects">
      <div className="projects-import-region page-wide">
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
              <DropdownMenu
                placement="bottom-end"
                items={[
                  ...KINDS.map((each) => ({ label: kindName(each.kind), icon: <each.icon size="sm" />, onSelect: () => projects && startProject(each.kind, projects).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))) })),
                  { label: t("home.fromFile"), icon: <FolderOpen size="sm" />, onSelect: () => setImporting(true) },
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
        {!projects ? null : projects.length === 0 ? (
          <Empty title={t("projects.empty")} />
        ) : shown!.length === 0 ? (
          <Empty title={t("projects.noMatch", { query: query.trim() })} />
        ) : (
          <div className="projects-grid">
            {shown!.map((project) => (
              <ProjectCard key={project.root} project={project} />
            ))}
          </div>
        )}
      </div>
      {importing && projects && <NewProject suggested={suggestFolder(projects)} onClose={() => setImporting(false)} />}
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
  const { menu, dialogs } = useProjectMenu(project);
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

/** Beside the newest project, else ~/Games. */
export function suggestFolder(projects: Project[]): string {
  const latest = projects.find((project) => !project.missing);
  const parent = latest ? latest.root.slice(0, latest.root.lastIndexOf("/")) : "~/Games";
  const taken = new Set(projects.map((project) => project.name));
  let name = "my-game";
  for (let number = 2; taken.has(name); number++) name = `my-game-${number}`;
  return `${parent}/${name}`;
}

/** A game to start from, dropped or picked: a ZIP as it is, or a folder's files, packed when the project is made. */
type Source = { name: string; zip: File } | { name: string; files: PickedFile[] };

const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** A project from a game's ZIP or folder (`omg new --from`), as OhMyGame's 选择项目; new games start from Home's kinds. */
export function NewProject({ suggested, onClose }: { suggested: string; onClose: () => void }) {
  const [folder, setFolder] = useState(suggested);
  const [source, setSource] = useState<Source>();
  const [over, setOver] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // The folder is named after the game, until the person names it.
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const choose = (chosen: Source) => {
    setSource(chosen);
    setError(undefined);
    if (!named) setFolder(`${suggested.slice(0, suggested.lastIndexOf("/") + 1)}${chosen.name.replace(/\.zip$/i, "").replace(/[^\w.-]+/g, "-") || "my-game"}`);
  };
  // A ZIP or a folder dropped anywhere on the dialog.
  const drop = async (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const item = [...event.dataTransfer.items].find((each) => each.kind === "file");
    const entry = item?.webkitGetAsEntry();
    const file = item?.getAsFile();
    try {
      if (entry?.isDirectory) choose({ name: entry.name, files: await filesInEntry(entry as FileSystemDirectoryEntry) });
      else if (file && /\.zip$/i.test(file.name)) choose({ name: file.name, zip: file });
      else setError(t("newProject.dropWhat"));
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "tooMany" ? t("newProject.tooMany") : String(cause));
    }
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
                setNamed(true);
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
    return () => removeEventListener("focus", check);
  }, []);
  return checks;
}

/** A notice when this computer lacks something Next needs (`omg doctor`'s ✗), leading to the settings that say what. */
export function Missing({ checks }: { checks: Check[] | undefined }) {
  const missing = checks?.filter((check) => check.status === "fail") ?? [];
  if (!missing.length) return null;
  return (
    <div className="projects-missing">
      <Alert
        tone="danger"
        title={t("projects.computerMissing")}
        action={
          <Button size="sm" onClick={() => navigate("/settings/computer")}>
            {t("projects.computerMissingSee")}
          </Button>
        }
      >
        {missing.map((check) => checkTitle(check.name)).join(" · ")}
      </Alert>
    </div>
  );
}
