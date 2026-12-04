// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search and "New project" above
// cards with the latest playtest's picture, newest use first.
import { type DragEvent, type FormEvent, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, type Project, upload } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Archive, Check as Tick, FolderOpen, MoreHorizontal, Plus, Spinner } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { useProjectMenu } from "./project-menu.tsx";
import { Alert, Button, ContextMenu, Dialog, DropdownMenu, Empty, Field, IconButton, Input, SearchInput, SegmentedControl, Select } from "../ui/index.ts";
import { filesInEntry, filesInPicked } from "../pick.ts";
import { type PickedFile, zipFiles } from "../zip.ts";
import { CopyCommand, Generating } from "./parts.tsx";
import { type Check, checkTitle } from "./settings.tsx";

export function Projects({ paid }: { paid: Set<string> }) {
  const projects = useProjects();
  const [query, setQuery] = useState("");
  // The project rail's + comes here as /?new.
  const [creating, setCreating] = useState<false | "template" | "example">(() => {
    const asked = new URLSearchParams(location.search).has("new");
    if (asked) history.replaceState(null, "", "/");
    return asked && "template";
  });
  const checks = useChecks();
  const empty = projects?.length === 0;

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
              <Button variant="primary" icon={<Plus size="sm" />} onClick={() => setCreating("template")}>
                {t("sidebar.newProject")}
              </Button>
            </div>
          }
        />
        {/* With no project yet, the first steps say what's missing for chats themselves. */}
        <Missing checks={checks?.filter((check) => !(empty && check.name === "Agents"))} />
        {!projects ? null : empty ? (
          <FirstSteps agents={checks?.find((check) => check.name === "Agents")} onStart={setCreating} />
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
      {creating && projects && <NewProject suggested={suggestFolder(projects)} start={creating} onClose={() => setCreating(false)} />}
    </PageFrame>
  );
}

function ProjectCard({ project }: { project: Project }) {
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
function suggestFolder(projects: Project[]): string {
  const latest = projects.find((project) => !project.missing);
  const parent = latest ? latest.root.slice(0, latest.root.lastIndexOf("/")) : "~/Games";
  const taken = new Set(projects.map((project) => project.name));
  let name = "my-game";
  for (let number = 2; taken.has(name); number++) name = `my-game-${number}`;
  return `${parent}/${name}`;
}

interface Template {
  name: string;
  title: string;
  description: string;
  default?: boolean;
}

interface Example {
  id: string;
  name: string;
  description: string;
}

/** The engine's templates in this UI's language; others (from plugins) as the engine gives them. */
const templateText = (template: Template) => {
  const key = `newProject.templates.${template.name}`;
  return t(key) === key ? template.description : t(key);
};

const exampleText = (example: Example) => {
  const key = `newProject.examples.${example.id}`;
  return t(key) === key ? example.description : t(key);
};

/** A game to start from, dropped or picked: a ZIP as it is, or a folder's files, packed when the project is made. */
type Source = { name: string; zip: File } | { name: string; files: PickedFile[] };

const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function NewProject({ suggested, start, onClose }: { suggested: string; start: "template" | "example"; onClose: () => void }) {
  const [folder, setFolder] = useState(suggested);
  const [templates, setTemplates] = useState<Template[]>();
  const [template, setTemplate] = useState<string>();
  const [examples, setExamples] = useState<Example[]>([]);
  const [example, setExample] = useState<string>();
  const [from, setFrom] = useState<"template" | "example" | "file">(start);
  const [source, setSource] = useState<Source>();
  const [over, setOver] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // Starting from an example or a game names the folder after it, until the person names it.
  const [named, setNamed] = useState(false);
  const nameAfter = (name: string) => {
    if (!named) setFolder(`${suggested.slice(0, suggested.lastIndexOf("/") + 1)}${name}`);
  };
  const pickExample = (id: string) => {
    setExample(id);
    nameAfter(id);
  };
  const choose = (chosen: Source) => {
    setFrom("file");
    setSource(chosen);
    setError(undefined);
    nameAfter(chosen.name.replace(/\.zip$/i, "").replace(/[^\w.-]+/g, "-") || "my-game");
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
  useEffect(() => {
    void engine
      .run("project_examples", {})
      .then((result) => {
        const listed = (result.data as { examples: Example[] }).examples;
        setExamples(listed);
        // Opened for an example: the first is picked, or templates when this engine has none.
        if (start === "example") {
          if (listed[0]) pickExample(listed[0].id);
          else setFrom("template");
        }
      })
      .catch(() => start === "example" && setFrom("template"));
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    void engine
      .run("project_templates", {})
      .then((result) => {
        const listed = (result.data as { templates: Template[] }).templates;
        setTemplates(listed);
        setTemplate((chosen) => chosen ?? listed.find((candidate) => candidate.default)?.name ?? listed[0]?.name);
      })
      .catch(() => setTemplates([]));
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      let start: Record<string, string> = from === "example" && example ? { example } : template ? { template } : {};
      if (from === "file" && source) start = { from: await upload("zip" in source ? source.zip : await zipFiles(source.files)) };
      const made = (await engine.run("project_new", { folder: folder.trim(), ...start })).data as { root: string };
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
      title={t("newProject.title")}
      description={t("newProject.description")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="new-project" disabled={busy || !folder.trim() || (from === "file" && !source)} icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}>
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
        <SegmentedControl
          label={t("newProject.startFrom")}
          value={from}
          options={[
            { value: "template", label: t("newProject.fromTemplate") },
            ...(examples.length ? [{ value: "example" as const, label: t("newProject.fromExample") }] : []),
            { value: "file", label: t("newProject.fromFile") },
          ]}
          onChange={(next) => {
            setFrom(next);
            setError(undefined);
            if (next === "example" && !example && examples[0]) pickExample(examples[0].id);
            if (next === "example" && example) nameAfter(example);
            if (next === "file" && source) nameAfter(source.name.replace(/\.zip$/i, ""));
            if (next === "template" && !named) setFolder(suggested);
          }}
        />
        {from === "file" ? (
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
        ) : from === "example" ? (
          <Field label={t("newProject.fromExample")}>
            {(field) => (
              <Select
                id={field.id}
                label={t("newProject.fromExample")}
                value={example}
                options={examples.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.name,
                  description: exampleText(candidate),
                  icon: <img className="new-project-cover" src={`/v1/example-cover?id=${encodeURIComponent(candidate.id)}`} alt="" />,
                }))}
                onChange={pickExample}
              />
            )}
          </Field>
        ) : templates?.length ? (
          <Field label={t("newProject.template")}>
            {(field) => (
              <Select
                id={field.id}
                label={t("newProject.template")}
                value={template}
                options={templates.map((candidate) => ({ value: candidate.name, label: candidate.title, description: templateText(candidate) }))}
                onChange={setTemplate}
              />
            )}
          </Field>
        ) : null}
        <Field label={t("newProject.folder")} error={error}>
          {(field) => (
            <Input
              {...field}
              autoFocus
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
function useChecks(): Check[] | undefined {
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
function Missing({ checks }: { checks: Check[] | undefined }) {
  const missing = checks?.filter((check) => check.status === "fail") ?? [];
  if (!missing.length) return null;
  return (
    <div className="projects-missing">
      <Alert
        tone="danger"
        title={t("projects.computerMissing")}
        action={
          <Button size="sm" onClick={() => navigate("/settings#computer")}>
            {t("projects.computerMissingSee")}
          </Button>
        }
      >
        {missing.map((check) => checkTitle(check.name)).join(" · ")}
      </Alert>
    </div>
  );
}

/** No project yet: the three steps to a first game, in place of the empty list; a first project ends them. */
function FirstSteps({ agents, onStart }: { agents: Check | undefined; onStart: (from: "example") => void }) {
  const ready = agents?.status === "ok";
  const steps = [
    {
      title: t("projects.firstAgent"),
      done: ready,
      body: ready ? (
        <p>{t("projects.firstAgentReady")}</p>
      ) : (
        <>
          <p>{t("projects.firstAgentHint")}</p>
          {agents?.commands?.map((command) => (
            <div key={command.command} className="first-step-command">
              {command.label && <span>{command.label}</span>}
              <CopyCommand command={command.command} />
            </div>
          ))}
        </>
      ),
    },
    {
      title: t("projects.firstStart"),
      body: (
        <>
          <p>{t("projects.firstStartHint")}</p>
          <Button onClick={() => onStart("example")}>{t("projects.firstStartAction")}</Button>
        </>
      ),
    },
    { title: t("projects.firstSay"), body: <p>{t("projects.firstSayHint")}</p> },
  ];
  return (
    <section className="first-steps" aria-labelledby="first-steps-title">
      <h2 id="first-steps-title">{t("projects.firstTitle")}</h2>
      <ol>
        {steps.map((step, index) => (
          <li key={step.title} className={step.done ? "is-done" : undefined}>
            <span className="first-step-mark" aria-hidden="true">
              {step.done ? <Tick size="sm" /> : index + 1}
            </span>
            <div className="first-step-body">
              <strong>{step.title}</strong>
              {step.body}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
