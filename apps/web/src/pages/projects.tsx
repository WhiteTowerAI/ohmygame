// The project list, as OhMyGame's Projects page (projects.tsx, project-card.tsx): a search and "New project" above
// cards with the latest playtest's picture, newest use first.
import { type FormEvent, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, type Project } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Plus, Spinner } from "../icons.ts";
import { follow, PageFrame, PageHeader, ProjectCover, projectPath, useProjects } from "../shell.tsx";
import { Button, Dialog, Empty, Field, Input, SearchInput, Select } from "../ui/index.ts";
import { Generating } from "./parts.tsx";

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

/** The engine's templates in this UI's language; others (from plugins) as the engine gives them. */
const templateText = (template: Template) => {
  const key = `newProject.templates.${template.name}`;
  return t(key) === key ? template.description : t(key);
};

function NewProject({ suggested, onClose }: { suggested: string; onClose: () => void }) {
  const [folder, setFolder] = useState(suggested);
  const [templates, setTemplates] = useState<Template[]>();
  const [template, setTemplate] = useState<string>();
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
      const made = (await engine.run("project_new", { folder: folder.trim(), ...(template ? { template } : {}) })).data as { root: string };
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
        {templates?.length ? (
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
          {(field) => <Input {...field} autoFocus value={folder} onChange={(event) => setFolder(event.target.value)} spellCheck={false} />}
        </Field>
      </form>
    </Dialog>
  );
}
