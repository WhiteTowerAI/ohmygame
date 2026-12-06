// Home, as OhMyGame's (home.tsx, new-game.tsx): where games start and continue. A kind's card makes a project of
// that kind at once and opens it, the cursor in its chat (OhMyGame's cards open a dialog to describe the game first);
// then the latest projects. The kind does its work when the project is made (`omg new --kind`): the project doesn't
// remember it. Templates and examples are not a way to start here.
import { useState } from "react";
import { navigate } from "../app.tsx";
import { engine, type Project } from "../engine.ts";
import { t } from "../i18n.ts";
import { FolderOpen, GalleryWide, Gamepad2, Globe2, Plug, Spinner } from "../icons.ts";
import { PageFrame, projectPath, useProjects } from "../shell.tsx";
import { Button } from "../ui/index.ts";
import { Missing, NewProject, ProjectCard, readProjectsFolder, suggestFolder, useChecks, useProjectsFolder } from "./projects.tsx";
import { usePluginPages } from "../plugin-pages.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import webGame from "../project-types/web-game.webp";
import general from "../project-types/general.webp";
import assetCanvas from "../project-types/asset-canvas.webp";
import pluginPicture from "../project-types/plugin.webp";

export type Kind = "web" | "general" | "assets" | "plugin";
/** OhMyGame's names for the three, which its words are kept under. */
const WORDS: Record<Kind, string> = { web: "web-game", general: "general", assets: "asset-canvas", plugin: "plugin" };
export const KINDS: { kind: Kind; picture: string; icon: typeof Globe2 }[] = [
  { kind: "web", picture: webGame, icon: Globe2 },
  { kind: "general", picture: general, icon: Gamepad2 },
  { kind: "assets", picture: assetCanvas, icon: GalleryWide },
  { kind: "plugin", picture: pluginPicture, icon: Plug },
];
export const kindName = (kind: Kind) => t(`projectType.${WORDS[kind]}`);
const kindHint = (kind: Kind) => t(`projectTypeDescription.${WORDS[kind]}`);
/** What the chat's box asks for in a project just made of this kind. */
export const kindPlaceholder = (kind: Kind) => t(`newGame.placeholder.${WORDS[kind]}`);
/** What an empty chat says in a project of this kind, as OhMyGame's. */
export const kindStart = (kind: Kind) => t(`chat.start.${WORDS[kind]}`);
export const isKind = (value: string | null): value is Kind => value === "web" || value === "general" || value === "assets" || value === "plugin";

/** Makes a project of `kind` beside the latest one and opens it; the project page reads `?kind=` once, for its first panel and the chat's words. */
export async function startProject(kind: Kind, projects: Project[], tried?: string): Promise<void> {
  const made = (await engine.run("project_new", { folder: suggestFolder(projects, await readProjectsFolder()), kind, autoName: true })).data as { root: string };
  navigate(`${projectPath({ name: made.root.slice(made.root.lastIndexOf("/") + 1) })}?${new URLSearchParams({ kind, ...(tried ? { try: tried } : {}) })}`);
}

export function Home() {
  const projects = useProjects();
  const projectsFolder = useProjectsFolder();
  const checks = useChecks();
  const [importing, setImporting] = useState(false);
  const [starting, setStarting] = useState<Kind>();
  const [error, setError] = useState<string>();
  const start = (kind: Kind) => {
    if (!projects || starting) return;
    setStarting(kind);
    setError(undefined);
    startProject(kind, projects).catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStarting(undefined);
    });
  };
  const live = projects?.filter((project) => !project.missing) ?? [];
  const homePages = usePluginPages("home") ?? [];
  const firstRun = projects?.length === 0;

  return (
    <PageFrame active="home" bare>
      <main className="home-page scroll-on-hover">
        <div className="home-body">
          <Missing checks={checks} />
          {firstRun ? (
            <header className="home-first">
              <div className="home-first-copy">
                <h1 id="home-first-heading">{t("home.firstTitle")}</h1>
                <p>{t("home.firstHint")}</p>
              </div>
            </header>
          ) : null}
          <section className="home-section home-new" aria-labelledby={firstRun ? "home-first-heading" : "home-new-heading"}>
            <header className="home-section-head">
              {firstRun ? <span className="home-section-spacer" /> : <h2 id="home-new-heading">{t("home.newGame")}</h2>}
              <span className="home-section-actions">
                <Button size="sm" variant="ghost" icon={<FolderOpen size="sm" />} onClick={() => setImporting(true)}>
                  {t("home.fromFile")}
                </Button>
              </span>
            </header>
            <div className="home-new-grid">
              {KINDS.map((each) => (
                <button key={each.kind} type="button" className="new-game-card" disabled={!projects || starting !== undefined} aria-busy={starting === each.kind} onClick={() => start(each.kind)}>
                  <span className="new-game-art" aria-hidden="true">
                    <img src={each.picture} alt="" draggable={false} />
                  </span>
                  <span className="new-game-card-copy">
                    <span className="new-game-glyph">{starting === each.kind ? <Spinner size="md" /> : <each.icon size="md" />}</span>
                    <span className="new-game-card-name">{kindName(each.kind)}</span>
                    <span className="new-game-card-hint">{kindHint(each.kind)}</span>
                  </span>
                </button>
              ))}
            </div>
            {error ? (
              <p className="home-notice" role="alert">
                {error}
              </p>
            ) : null}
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
      {importing && projects ? <NewProject suggested={suggestFolder(projects, projectsFolder)} onClose={() => setImporting(false)} /> : null}
    </PageFrame>
  );
}
