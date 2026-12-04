// The project list: covers from the latest playtest, newest use first.
import { Button, Input } from "@pawkit/ui";
import { type FormEvent, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, fileUrl, listProjects, type Project } from "../engine.ts";
import { Bar, Generating, Mark } from "./parts.tsx";

export function Projects({ paid }: { paid: Set<string> }) {
  const [projects, setProjects] = useState<Project[]>();
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    // A failed load leaves the page blank; the next one tries again. Aborted loads (navigating away) fail too.
    void listProjects().then(setProjects, () => {});
  }, []);

  if (!projects) return null;
  const newGame = () => setCreating(true);
  return (
    <div className="mx-auto max-w-[1400px] px-8 pb-12 max-[700px]:px-4">
      <Bar>
        <Mark />
        <div className="flex-1" />
        <Generating paid={paid} />
        {creating ? (
          <NewGame suggested={suggestFolder(projects)} onCancel={() => setCreating(false)} />
        ) : (
          projects.length > 0 && (
            <Button variant="primary" onClick={newGame}>
              New game
            </Button>
          )
        )}
      </Bar>
      {projects.length ? (
        <ul className="grid grid-cols-5 gap-x-4 gap-y-5 max-[1100px]:grid-cols-4 max-[700px]:grid-cols-2 max-[700px]:gap-x-3 max-[700px]:gap-y-4">
          {projects.map((project) => (
            <li key={project.root}>
              <ProjectCard project={project} />
            </li>
          ))}
        </ul>
      ) : (
        <Empty onNew={newGame} creating={creating} />
      )}
    </div>
  );
}

function ProjectCard({ project }: { project: Project }) {
  const cover = project.cover && (
    <img src={fileUrl(project.root, project.cover)} alt="" className="size-full object-cover" />
  );
  const body = (
    <>
      <div className={`aspect-[16/10] overflow-hidden rounded-[10px] bg-fill ${project.cover ? "outline -outline-offset-1 outline-hairline" : ""} ${project.missing ? "opacity-35" : ""}`}>{cover}</div>
      <div className="mt-2 truncate text-[15px] font-medium">{project.name}</div>
      <div className={`truncate text-[13px] ${project.missing ? "text-fg-3" : "text-fg-2"}`}>
        {project.missing ? "Folder missing" : project.cover ? ago(project.lastUsedAt) : "Not played yet"}
      </div>
    </>
  );
  if (project.missing) return <div title={project.root}>{body}</div>;
  return (
    <a
      href={projectPath(project)}
      className="block rounded-[10px] outline-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        navigate(projectPath(project));
      }}
    >
      {body}
    </a>
  );
}

export function projectPath(project: { name: string }): string {
  return `/p/${encodeURIComponent(project.name)}`;
}

function Empty({ onNew, creating }: { onNew: () => void; creating: boolean }) {
  return (
    <div className="mx-auto mt-[120px] max-w-[360px] text-center">
      <div className="mx-auto mb-5 grid w-[200px] grid-cols-2 gap-2">
        {[0, 1, 2, 3].map((cell) => (
          <div key={cell} className="aspect-[16/10] rounded-md bg-fill" />
        ))}
      </div>
      <h2 className="mb-1 text-[15px] font-medium">No games yet</h2>
      <p className="mb-4 text-[13px] text-fg-2">
        Start one here, or ask your agent: <code className="rounded-[5px] bg-fill px-1.5 py-0.5 font-mono text-[12.5px]">omg new my-game</code>
      </p>
      {!creating && (
        <Button variant="primary" onClick={onNew}>
          New game
        </Button>
      )}
    </div>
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

function NewGame({ suggested, onCancel }: { suggested: string; onCancel: () => void }) {
  const [folder, setFolder] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const made = (await engine.run("project_new", { folder: folder.trim() })).data as { root: string };
      navigate(projectPath({ name: made.root.slice(made.root.lastIndexOf("/") + 1) }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex items-center gap-2">
      {error && <span className="max-w-[360px] truncate text-[13px] text-danger" title={error}>{error}</span>}
      <Input
        autoFocus
        aria-label="Folder"
        value={folder}
        onChange={(event) => setFolder(event.target.value)}
        onKeyDown={(event) => event.key === "Escape" && onCancel()}
        className="field w-[min(380px,50vw)]"
      />
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" variant="primary" loading={busy} disabled={!folder.trim()}>
        Create
      </Button>
    </form>
  );
}
