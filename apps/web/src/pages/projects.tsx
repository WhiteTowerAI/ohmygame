// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search and "New project" above
// cards with the latest playtest's picture, newest use first.
import { type FormEvent, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, type Project } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Plus, Spinner } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { Alert, Button, Dialog, Empty, Field, Input, SearchInput, SegmentedControl, Select } from "../ui/index.ts";
import { Generating } from "./parts.tsx";
import { type Check, checkTitle } from "./settings.tsx";

export function Projects({ paid }: { paid: Set<string> }) {
  const projects = useProjects();
  const [query, setQuery] = useState("");
  // The project rail's + comes here as /?new.
  const [creating, setCreating] = useState(() => {
    const asked = new URLSearchParams(location.search).has("new");
    if (asked) history.replaceState(null, "", "/");
    return asked;
  });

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
              <Button variant="primary" icon={<Plus size="sm" />} onClick={() => setCreating(true)}>
                {t("sidebar.newProject")}
              </Button>
            </div>
          }
        />
        <Missing />
        {!projects ? null : projects.length === 0 ? (
          <Empty
            title={t("projects.emptyTitle")}
            description={
              <>
                {t("projects.emptyDescription")} <code>omg new my-game</code>
              </>
            }
          />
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
      {creating && projects && <NewProject suggested={suggestFolder(projects)} onClose={() => setCreating(false)} />}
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
  return (
    <article className={`project-card${project.missing ? " is-missing" : ""}`}>
      <div className="project-card-body">
        {project.missing ? (
          <div className="project-card-open">{body}</div>
        ) : (
          <a className="project-card-open" href={projectPath(project)} aria-label={t("projects.open", { name: project.name })} onClick={(event) => follow(event, projectPath(project))}>
            {body}
          </a>
        )}
      </div>
    </article>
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

function NewProject({ suggested, onClose }: { suggested: string; onClose: () => void }) {
  const [folder, setFolder] = useState(suggested);
  const [templates, setTemplates] = useState<Template[]>();
  const [template, setTemplate] = useState<string>();
  const [examples, setExamples] = useState<Example[]>([]);
  const [example, setExample] = useState<string>();
  const [from, setFrom] = useState<"template" | "example">("template");
  // Starting from an example names the folder after it, until the person names it.
  const [named, setNamed] = useState(false);
  const pickExample = (id: string) => {
    setExample(id);
    if (!named) setFolder(`${suggested.slice(0, suggested.lastIndexOf("/") + 1)}${id}`);
  };
  useEffect(() => {
    void engine
      .run("project_examples", {})
      .then((result) => setExamples((result.data as { examples: Example[] }).examples))
      .catch(() => {});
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
      const start = from === "example" && example ? { example } : template ? { template } : {};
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
          <Button variant="primary" type="submit" form="new-project" disabled={busy || !folder.trim()} icon={busy ? <Spinner size="md" aria-hidden="true" /> : undefined}>
            {t("newProject.create")}
          </Button>
        </>
      }
    >
      <form id="new-project" className="new-project-form" onSubmit={submit}>
        {examples.length ? (
          <SegmentedControl
            label={t("newProject.startFrom")}
            value={from}
            options={[
              { value: "template", label: t("newProject.fromTemplate") },
              { value: "example", label: t("newProject.fromExample") },
            ]}
            onChange={(next) => {
              setFrom(next);
              if (next === "example" && !example && examples[0]) pickExample(examples[0].id);
              if (next === "template" && !named) setFolder(suggested);
            }}
          />
        ) : null}
        {from === "example" ? (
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

/** A notice when this computer lacks something Next needs (`omg doctor`'s ✗), leading to the settings that say what. */
function Missing() {
  const [missing, setMissing] = useState<Check[]>([]);
  useEffect(() => {
    engine
      .run("doctor", {})
      .then((result) => setMissing((result.data as { checks: Check[] }).checks.filter((check) => check.status === "fail")))
      .catch(() => {});
  }, []);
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
