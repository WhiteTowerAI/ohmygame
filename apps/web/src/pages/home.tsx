// Home, as OhMyGame's (home.tsx): where games start and continue. A kind or plugin template card opens the new
// project dialog on it (new-game.tsx); then the latest projects, without plugin projects (Plugins › Mine lists those);
// then the example games (`omg examples`), each playable in place (`omg example play`) or remixed into a new project.
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { navigate } from "../app.tsx";
import { engine, isGameProject, isLocal, type Project } from "../engine.ts";
import { EXAMPLE_IFRAME_ALLOW, EXAMPLE_IFRAME_SANDBOX } from "../game-frame.ts";
import { t, wordsIn } from "../i18n.ts";
import { CircleHelp, Maximize, Pencil, Play, Plus, Spinner, X } from "../icons.ts";
import { pathName } from "../paths.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { cachedProjectCount, PageFrame, projectPath, refreshProjects, useProjectsState } from "../shell.tsx";
import { Alert, Button, IconButton, Loading, Skeleton, Tooltip, useModal } from "../ui/index.ts";
import { keepChoice, useChoice } from "../choices.ts";
import { keep, kept } from "../kept.ts";
import { shortcut } from "../command-menu.tsx";
import { Missing, ProjectCard, ProjectCardSkeleton, readProjectsFolder, suggestFolder } from "./projects.tsx";
import { usePluginPages } from "../plugin-pages.tsx";
import { KINDS, kindHint, kindName, openNewGame, templateArt, usePluginTemplates } from "./new-game.tsx";
import { useProjectAlerts } from "../run-alerts.ts";
import { useUser } from "./account.tsx";
import { HomeChristmasPup } from "./onboarding-pup.tsx";
import { failure } from "./settings-shared.tsx";
import { ShareHealthBanner, useAccountShares, useShareHealthBannerEnabled, useShareReconcileSettled } from "./share-health.tsx";

const LazyPluginPanel = lazy(() => import("./plugin-panel.tsx").then((mod) => ({ default: mod.PluginPanel })));

const DEGRADED_BANNER_DISMISSED_KEY = "omg.degradedBannerDismissed";

function parseDismissedGameIds(raw: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function DegradedSharesHomeBanner() {
  const bannerEnabled = useShareHealthBannerEnabled();
  const user = useUser();
  const accountId = bannerEnabled && isLocal() && user?.id ? user.id : undefined;
  const settled = useShareReconcileSettled(accountId);
  const shares = useAccountShares(bannerEnabled && settled ? accountId : undefined);
  const rawDismissed = useChoice(DEGRADED_BANNER_DISMISSED_KEY);
  const degraded = shares?.filter((share) => share.deploymentStatus === "degraded") ?? [];

  useEffect(() => {
    if (bannerEnabled && settled && shares && degraded.length === 0 && rawDismissed) {
      keepChoice(DEGRADED_BANNER_DISMISSED_KEY, null);
    }
  }, [bannerEnabled, settled, shares, degraded.length, rawDismissed]);

  if (!bannerEnabled || !accountId || !shares || !degraded.length) return null;
  const dismissedIds = parseDismissedGameIds(rawDismissed);
  if (degraded.every((share) => dismissedIds.has(share.id))) return null;

  const matchedCount = degraded.filter((share) => Boolean(share.project)).length;
  const dismiss = () => {
    const next = new Set([...dismissedIds, ...degraded.map((share) => share.id)]);
    keepChoice(DEGRADED_BANNER_DISMISSED_KEY, [...next].sort().join(","));
  };
  return (
    <ShareHealthBanner
      title={degraded.length === 1 ? t("community.degradedBannerOne") : t("community.degradedBannerMany", { count: degraded.length })}
      onDismiss={dismiss}
      action={
        <Button size="sm" variant="primary" onClick={() => navigate(`/community/creators/${encodeURIComponent(accountId)}`)}>
          {t("community.myGames")}
        </Button>
      }
    >
      {matchedCount === degraded.length
        ? t("community.degradedBannerMatched", { matched: matchedCount })
        : matchedCount > 0
          ? t("community.degradedBannerPartial", { matched: matchedCount, total: degraded.length })
          : t("community.degradedBannerUnmatched")}
    </ShareHealthBanner>
  );
}

/** Reads `--project-shelf-columns` on mount and resize via a callback ref so shelves observe even after conditional mount. */
function useShelfColumns(): [number, (element: HTMLDivElement | null) => void] {
  const [columns, setColumns] = useState(4);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setColumns(Number(getComputedStyle(element).getPropertyValue("--project-shelf-columns")) || 4);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [columns, setElement];
}

export function Home() {
  const { projects, error: projectsError, retry: retryProjects } = useProjectsState();
  const alerts = useProjectAlerts();
  const pluginTemplates = usePluginTemplates();
  const [continueColumns, continueGrid] = useShelfColumns();
  // Plugin and Skill Studios live in Plugins › Mine and Skills › Mine.
  const live = projects?.filter((project) => !project.missing && isGameProject(project)) ?? [];
  const loadingProjects = projects === undefined && !projectsError;
  const expectedProjects = cachedProjectCount();
  const showContinueSkeleton = loadingProjects && expectedProjects !== 0;
  const continueSkeletonCount = expectedProjects ? Math.min(expectedProjects, continueColumns) : continueColumns;
  const homePages = usePluginPages("home") ?? [];

  return (
    <PageFrame active="home" bare>
      <main className="home-page scroll-on-hover">
        <div className="home-body">
          <Missing />
          <DegradedSharesHomeBanner />
          {!projects && projectsError ? (
            <Alert
              tone="danger"
              title={projectsError}
              action={
                <Button size="sm" onClick={retryProjects}>
                  {t("common.retry")}
                </Button>
              }
            />
          ) : null}
          <section className="home-section home-new" aria-labelledby="home-new-heading">
            <header className="home-section-head">
              <h2 id="home-new-heading">{t("home.newGame")}</h2>
              <HomeChristmasPup />
              {/* + opens the dialog on a general game (also ⌘N); plugins can add kinds, which the mark only says. */}
              <span className="home-section-actions">
                <Tooltip content={t("projectTypeChoice.pluginsAddTypes")}>
                  <IconButton size="sm" tooltip={false} label={t("projectTypeChoice.more")}>
                    <CircleHelp size="sm" />
                  </IconButton>
                </Tooltip>
                <Tooltip content={`${t("home.newGame")} ${shortcut("N")}`}>
                  <IconButton size="sm" tooltip={false} label={t("home.newGame")} onClick={() => openNewGame({ kind: "general" })}>
                    <Plus size="sm" />
                  </IconButton>
                </Tooltip>
              </span>
            </header>
            <div className="home-new-grid">
              {KINDS.map((each) => (
                <button key={each.kind} type="button" className="new-game-card" onClick={(event) => openNewGame({ kind: each.kind, from: event.currentTarget })}>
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
              {pluginTemplates.map((each) => (
                <button key={each.name} type="button" className="new-game-card" onClick={(event) => openNewGame({ template: each.name, from: event.currentTarget })}>
                  <span className="new-game-art" aria-hidden="true">
                    <img src={templateArt(each.plugin)} alt="" draggable={false} />
                  </span>
                  <span className="new-game-card-copy">
                    <span className="new-game-glyph">
                      <PluginTile size="xs" slug={each.plugin} name={wordsIn(each.title)} icon={each.icon} />
                    </span>
                    <span className="new-game-card-name">{wordsIn(each.title)}</span>
                    <span className="new-game-card-hint">{wordsIn(each.description)}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>

          {showContinueSkeleton || live.length ? (
            <section className="home-section home-continue" aria-labelledby="home-continue-heading">
              <header className="home-section-head">
                <h2 id="home-continue-heading">{t("home.continue")}</h2>
                {live.length > continueColumns ? (
                  <span className="home-section-actions">
                    <Button size="sm" variant="ghost" onClick={() => navigate("/projects")}>
                      {t("home.allProjects")}
                    </Button>
                  </span>
                ) : null}
              </header>
              <div className="home-continue-body" ref={continueGrid} aria-busy={showContinueSkeleton || undefined} aria-label={showContinueSkeleton ? t("common.loading") : undefined}>
                {showContinueSkeleton
                  ? Array.from({ length: continueSkeletonCount }, (_, index) => <ProjectCardSkeleton key={index} />)
                  : live.slice(0, continueColumns).map((project) => (
                      <ProjectCard key={project.root} project={project} working={alerts.working.has(project.root)} waiting={alerts.waiting.has(project.root)} priority />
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
                <Suspense fallback={<Loading />}>
                  <LazyPluginPanel client={engine} plugin={page.plugin} page={page.id} />
                </Suspense>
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

const exampleCoverUrl = (id: string) => `/v1/example-cover?${new URLSearchParams({ id })}`;

/**
 * 从模板开始, as OhMyGame's: two rows of the example games, each cover from the engine. Clicking a card plays the
 * example in place (`omg example play`); Remix copies it into a new project beside the others and opens it.
 */
function Examples({ projects }: { projects: Project[] | undefined }) {
  // The list read last shows at once; the first time, the cards' shapes do.
  const [examples, setExamples] = useState(() => kept<Example[]>("examples"));
  const [playing, setPlaying] = useState<Example>();
  const playTrigger = useRef<HTMLButtonElement | null>(null);
  const [starting, setStarting] = useState<string>();
  const [failed, setFailed] = useState<{ id: string; message: string }>();
  // As many as two of the shelf's rows hold: its columns are the container's (--project-shelf-columns).
  const [columns, grid] = useShelfColumns();
  useEffect(() => {
    engine.run("project_examples", {}).then(
      (result) => setExamples(keep("examples", (result.data as { examples: Example[] }).examples)),
      () => setExamples((shown) => shown ?? []),
    );
  }, []);
  if (examples?.length === 0) return null;
  const remix = async (example: Example) => {
    if (starting || !projects) return;
    setStarting(example.id);
    setFailed(undefined);
    try {
      const made = (await engine.run("project_new", { folder: suggestFolder(projects, await readProjectsFolder(), example.id), example: example.id, autoName: true })).data as { root: string };
      await refreshProjects();
      setPlaying(undefined);
      navigate(projectPath({ name: pathName(made.root) }));
    } catch (cause) {
      setFailed({ id: example.id, message: failure(cause) });
      setStarting(undefined);
    }
  };
  return (
    <section className="home-section home-examples" aria-labelledby="home-examples-heading">
      <header className="home-section-head">
        <h2 id="home-examples-heading">{t("home.startFromTemplate")}</h2>
      </header>
      {failed && failed.id !== playing?.id ? <Alert tone="danger" title={failed.message} /> : null}
      <div className="home-continue-body" ref={grid} aria-busy={!examples || undefined} aria-label={examples ? undefined : t("common.loading")}>
        {!examples
          ? Array.from({ length: columns * 2 }, (_, index) => (
              <div key={index} className="project-card example-card example-card-skeleton">
                <Skeleton height="auto" radius={12} />
                <Skeleton width="55%" height={19} />
              </div>
            ))
          : null}
        {(examples ?? []).slice(0, columns * 2).map((example) => (
          <article key={example.id} className="project-card example-card">
            <button
              type="button"
              className="project-card-open"
              aria-label={t("examples.playName", { name: example.name })}
              onClick={(event) => {
                playTrigger.current = event.currentTarget;
                setPlaying(example);
              }}
            >
              <span className="project-card-preview">
                <img className="project-card-cover" src={exampleCoverUrl(example.id)} alt="" draggable={false} decoding="async" />
                <span className="example-card-play">
                  <Play size="sm" />
                  {t("examples.play")}
                </span>
              </span>
              <span className="project-card-meta">
                <span className="project-card-name">{example.name}</span>
              </span>
            </button>
            <button
              type="button"
              className="example-card-remix"
              disabled={!!starting || !projects}
              aria-busy={starting === example.id || undefined}
              onClick={() => void remix(example)}
            >
              {starting === example.id ? <Spinner size="sm" /> : <Pencil size="sm" />}
              {t(starting === example.id ? "home.remixing" : "home.remix")}
            </button>
          </article>
        ))}
      </div>
      {playing ? (
        <ExamplePlayer
          example={playing}
          remixing={starting === playing.id}
          disabled={!!starting || !projects}
          error={failed?.id === playing.id ? failed.message : undefined}
          onRemix={() => void remix(playing)}
          onClose={() => {
            setPlaying(undefined);
            playTrigger.current?.focus();
          }}
        />
      ) : null}
    </section>
  );
}

/** Plays an example's static build in place on an isolated engine preview port, with Remix and Fullscreen. */
function ExamplePlayer({
  example,
  remixing,
  disabled,
  error,
  onRemix,
  onClose,
}: {
  example: Example;
  remixing: boolean;
  disabled: boolean;
  error?: string;
  onRemix: () => void;
  onClose: () => void;
}) {
  const playerRef = useModal(true, () => {
    if (!document.fullscreenElement) onClose();
  });
  const closeButton = useRef<HTMLButtonElement>(null);
  const [url, setUrl] = useState<string>();
  const [progress, setProgress] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setUrl(undefined);
    setLoadError(undefined);
    setProgress(undefined);
    void engine
      .run("example_play", { id: example.id }, { wait: 0, onProgress: (job) => live && setProgress(job.progress?.message) })
      .then(
        (result) => {
          if (!live) return;
          const data = result.data as { url: string; lanUrl?: string };
          setUrl(isLocal() ? data.url : (data.lanUrl ?? data.url));
        },
        (cause) => live && setLoadError(failure(cause)),
      );
    return () => {
      live = false;
    };
  }, [attempt, example.id]);

  const toggleFullscreen = async () => {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    else await playerRef.current?.requestFullscreen().catch(() => {});
  };

  return createPortal(
    <div className="example-player-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="example-player" ref={playerRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("examples.playName", { name: example.name })}>
        <div className="example-player-stage">
          {url ? (
            <iframe
              src={url}
              title={example.name}
              sandbox={EXAMPLE_IFRAME_SANDBOX}
              allow={EXAMPLE_IFRAME_ALLOW}
              referrerPolicy="no-referrer"
            />
          ) : loadError ? (
            <div className="example-player-status">
              <span role="alert">{loadError}</span>
              <Button
                size="sm"
                onClick={() => {
                  closeButton.current?.focus();
                  setAttempt((value) => value + 1);
                }}
              >
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <div className="example-player-status" role="status">
              <Spinner size="md" />
              <span>{progress ?? t("examples.loadingName", { name: example.name })}</span>
            </div>
          )}
        </div>
        <div className="example-player-toolbar">
          <div className="example-player-summary">
            <img src={exampleCoverUrl(example.id)} alt="" />
            <div>
              <strong>{example.name}</strong>
              {error ? <p className="example-player-error" role="alert">{error}</p> : <p>{example.description}</p>}
            </div>
          </div>
          <div className="example-player-actions">
            <button type="button" className="example-player-remix" disabled={disabled} aria-busy={remixing || undefined} onClick={onRemix}>
              {remixing ? <Spinner size="sm" /> : <Pencil size="sm" />}
              {t(remixing ? "home.remixing" : "home.remix")}
            </button>
            <button type="button" onClick={() => void toggleFullscreen()} title={t("community.fullscreen")} aria-label={t("community.fullscreen")}>
              <Maximize size="md" />
            </button>
            <button type="button" ref={closeButton} onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
              <X size="md" />
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
