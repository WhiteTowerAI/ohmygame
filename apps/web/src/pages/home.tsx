// Home, as OhMyGame's (home.tsx): where games start and continue. A kind's card opens the new project dialog on that
// kind (new-game.tsx); then the latest projects, without plugin projects (Plugins › Mine lists those). Templates and
// examples are not a way to start here.
import { navigate } from "../app.tsx";
import { engine } from "../engine.ts";
import { t } from "../i18n.ts";
import { CircleHelp, Plus } from "../icons.ts";
import { PageFrame, useProjects } from "../shell.tsx";
import { Button, IconButton, Tooltip } from "../ui/index.ts";
import { shortcut } from "../command-menu.tsx";
import { Missing, ProjectCard, useChecks } from "./projects.tsx";
import { usePluginPages } from "../plugin-pages.tsx";
import { PluginPanel } from "./plugin-panel.tsx";
import { KINDS, kindHint, kindName, openNewGame } from "./new-game.tsx";
import { AppImportNotice } from "./app-import.tsx";

export function Home() {
  const projects = useProjects();
  const checks = useChecks();
  // Plugin projects are listed in Plugins › Mine.
  const live = projects?.filter((project) => !project.missing && !project.plugin) ?? [];
  const homePages = usePluginPages("home") ?? [];
  const firstRun = projects?.length === 0;

  return (
    <PageFrame active="home" bare>
      <main className="home-page scroll-on-hover">
        <div className="home-body">
          <Missing checks={checks} />
          <AppImportNotice />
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
