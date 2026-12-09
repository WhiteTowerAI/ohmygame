// Home, as OhMyGame's (home.tsx): where games start and continue. A kind's card opens the new project dialog on that
// kind (new-game.tsx); then the latest projects, without plugin projects (Plugins › Mine lists those); then the
// example games (`omg examples`), each copied into a new project to play and change.
import { useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, type Project } from "../engine.ts";
import { t } from "../i18n.ts";
import { CircleHelp, Pencil, Plus, Spinner } from "../icons.ts";
import { pathName } from "../paths.ts";
import { PageFrame, projectPath, useProjects } from "../shell.tsx";
import { Alert, Button, IconButton, Skeleton, Tooltip } from "../ui/index.ts";
import { keep, kept } from "../kept.ts";
import { shortcut } from "../command-menu.tsx";
import { Missing, ProjectCard, readProjectsFolder, suggestFolder, useChecks } from "./projects.tsx";
import { usePluginPages } from "../plugin-pages.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { KINDS, kindHint, kindName, openNewGame } from "./new-game.tsx";
import { failure } from "./settings.tsx";

export function Home() {
  const projects = useProjects();
  const checks = useChecks();
  // Plugin projects are listed in Plugins › Mine.
  const live = projects?.filter((project) => !project.missing && !project.plugin) ?? [];
  const homePages = usePluginPages("home") ?? [];

  return (
    <PageFrame active="home" bare>
      <main className="home-page scroll-on-hover">
        <div className="home-body">
          <Missing checks={checks} />
          <section className="home-section home-new" aria-labelledby="home-new-heading">
            <header className="home-section-head">
              <h2 id="home-new-heading">{t("home.newGame")}</h2>
              {/* + opens the dialog on a general game (also ⌘N); plugins can add kinds, which the mark only says. */}
              <span className="home-section-actions">
                <Tooltip content={t("projectTypeChoice.pluginsAddTypes")}>
                  <IconButton size="sm" label={t("projectTypeChoice.more")} title="">
                    <CircleHelp size="sm" />
                  </IconButton>
                </Tooltip>
                <Tooltip content={`${t("home.newGame")} ${shortcut("N")}`}>
                  <IconButton size="sm" label={t("home.newGame")} title="" onClick={() => openNewGame({ kind: "general" })}>
                    <Plus size="sm" />
                  </IconButton>
                </Tooltip>
              </span>
            </header>
            <div className="home-new-grid">
              {KINDS.map((each) => (
                <button key={each.kind} type="button" className="new-game-card" onClick={() => openNewGame({ kind: each.kind })}>
                  <span className="new-game-art" aria-hidden="true">
                    <img src={each.picture} alt="" draggable={false} />
                  </span>
                  <span className="new-game-card-copy">
                    <span className="new-game-glyph">
                      <each.icon size="md" />
                    </span>
                    <span className="new-game-card-name">{kindName(each.kind)}</span>
                    <span className="new-game-card-hint">{kindHint(each.kind)}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>

          {live.length ? (
            <section className="home-section home-continue" aria-labelledby="home-continue-heading">
              <header className="home-section-head">
                <h2 id="home-continue-heading">{t("home.continue")}</h2>
                {live.length > 4 ? (
                  <span className="home-section-actions">
                    <Button size="sm" variant="ghost" onClick={() => navigate("/projects")}>
                      {t("home.allProjects")}
                    </Button>
                  </span>
                ) : null}
              </header>
              <div className="home-continue-body">
                {live.slice(0, 4).map((project) => (
                  <ProjectCard key={project.root} project={project} />
                ))}
              </div>
            </section>
          ) : null}

          <Examples projects={projects} />

          {/* Plugins' cards, each under its title. */}
          {homePages.map((page) => (
            <section key={`${page.plugin}:${page.id}`} className="home-section home-plugin" aria-label={page.title}>
              <header className="home-section-head">
                <h2>{page.title}</h2>
              </header>
              <div className="home-plugin-card">
                <PluginPanel client={engine} plugin={page.plugin} page={page.id} />
              </div>
            </section>
          ))}
        </div>
      </main>
    </PageFrame>
  );
}

interface Example {
  id: string;
  name: string;
  description: string;
}

/**
 * 从模板开始, as OhMyGame's: two rows of the example games, each cover from the engine. A card copies its game into a
 * new project beside the others (downloaded the first time) and opens it, where it plays as it is.
 */
function Examples({ projects }: { projects: Project[] | undefined }) {
  // The list read last shows at once; the first time, the cards' shapes do.
  const [examples, setExamples] = useState(() => kept<Example[]>("examples"));
  const [columns, setColumns] = useState(4);
  const [starting, setStarting] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    engine.run("project_examples", {}).then(
      (result) => setExamples(keep("examples", (result.data as { examples: Example[] }).examples)),
      () => setExamples((shown) => shown ?? []),
    );
  }, []);
  // As many as two of the shelf's rows hold: its columns are the container's (--project-shelf-columns).
  useEffect(() => {
    const element = grid.current;
    if (!element) return;
    const measure = () => setColumns(Number(getComputedStyle(element).getPropertyValue("--project-shelf-columns")) || 4);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  if (examples?.length === 0) return null;
  const start = async (example: Example) => {
    if (starting || !projects) return;
    setStarting(example.id);
    setFailed(undefined);
    try {
      const made = (await engine.run("project_new", { folder: suggestFolder(projects, await readProjectsFolder(), example.id), example: example.id, autoName: true })).data as { root: string };
      navigate(projectPath({ name: pathName(made.root) }));
    } catch (cause) {
      setFailed(failure(cause));
      setStarting(undefined);
    }
  };
  return (
    <section className="home-section home-examples" aria-labelledby="home-examples-heading">
      <header className="home-section-head">
        <h2 id="home-examples-heading">{t("home.startFromTemplate")}</h2>
      </header>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      <div className="home-continue-body" ref={grid} aria-busy={!examples || undefined} aria-label={examples ? undefined : t("common.loading")}>
        {!examples
          ? Array.from({ length: columns * 2 }, (_, index) => (
              <div key={index} className="project-card example-card example-card-skeleton">
                <Skeleton height="auto" radius={12} />
                <Skeleton width="55%" />
              </div>
            ))
          : null}
        {(examples ?? []).slice(0, columns * 2).map((example) => (
          <article key={example.id} className="project-card example-card">
            <button type="button" className="project-card-open" title={example.description} disabled={!!starting} aria-busy={starting === example.id || undefined} onClick={() => void start(example)}>
              <span className="project-card-preview">
                <img className="project-card-cover" src={`/v1/example-cover?${new URLSearchParams({ id: example.id })}`} alt="" draggable={false} decoding="async" />
                <span className="example-card-remix">
                  {starting === example.id ? <Spinner size="sm" /> : <Pencil size="sm" />}
                  {t(starting === example.id ? "home.remixing" : "home.remix")}
                </span>
              </span>
              <span className="project-card-meta">
                <span className="project-card-name">{example.name}</span>
              </span>
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}
