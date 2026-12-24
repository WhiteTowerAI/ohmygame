// Home (/): Start creating right away — D1 pure-achromatic quick-create icon strip (Blank project, Web Game,
// Asset Canvas, installed plugin templates with real brand logos, New Skill, New Plugin, Import), a single-row
// playable Templates shelf (expandable in place until the Templates Market ships), and P2 borderless 2-column
// Featured Skills and Engines & Plugins shelves. Recent projects live in Sidebar Quick Access and /projects.
// News uses a calm 3-tier model: normal items stay quiet inside the top-right Updates drawer (no dot), highlighted
// releases light a small dot (NS3), and major spotlight events float once in the bottom-right corner (NS4).
import { compareVersion, isReleaseVersion, type ReleaseNoteEntry, type ReleaseNotesResult } from "@omg/protocol";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { navigate } from "../app.tsx";
import { advanceVersionChoice, keepChoice, useChoice } from "../choices.ts";
import { engine, isGameProject, isLocal, onNewEvents, pluginTitle, type Project, projectDisplayName } from "../engine.ts";
import { EXAMPLE_IFRAME_ALLOW, EXAMPLE_IFRAME_SANDBOX } from "../game-frame.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { ChevronRight, Download, Maximize, Pencil, Play, Plug, Skill as SkillMark, Sparkles, Spinner, X } from "../icons.ts";
import { keep, kept } from "../kept.ts";
import { pathName } from "../paths.ts";
import { usePluginPages } from "../plugin-pages.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { useProjectAlerts } from "../run-alerts.ts";
import { projectPath, refreshProjects, useProjectsState, useSidebarLayout } from "../shell.tsx";
import { Alert, Button, Loading, Skeleton, Tooltip, useModal } from "../ui/index.ts";
import { compactVersionLabel, HighlightList } from "../whats-new.tsx";
import { hasReleaseHighlights, WHATS_NEW_KEY } from "../whats-new-state.ts";
import { KINDS, kindHint, kindName, openNewGame, startProject, usePluginTemplates } from "./new-game.tsx";
import { HomeChristmasPup } from "./onboarding-pup.tsx";
import { Missing, readProjectsFolder, suggestFolder } from "./projects.tsx";
import { failure } from "./settings-shared.tsx";

const LazyPluginPanel = lazy(() => import("./plugin-panel.tsx").then((mod) => ({ default: mod.PluginPanel })));

const NEWS_DISMISSED_KEY = "omg.news.dismissedIds";

/** Extensible editorial announcement tiers: normal (drawer only, no dot), highlight (drawer dot), spotlight (bottom-right card). */
export interface HomeAnnouncement {
  id: string;
  level: "normal" | "highlight" | "spotlight";
  tag: Words;
  date: Words;
  title: Words;
  summary: Words;
  cover?: string;
  actionLabel?: Words;
  href?: string;
}

/** Curated editorial announcements (Game Jams, major campaigns); empty when no active campaign is scheduled. */
const HOME_ANNOUNCEMENTS: readonly HomeAnnouncement[] = [];

function parseIdSet(raw: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/** Reads `--project-shelf-columns` on mount and resize so the Templates row aligns with the responsive grid. */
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
  const { collapsed } = useSidebarLayout();
  const local = isLocal();
  const [creatingStudio, setCreatingStudio] = useState<"skill" | "plugin">();
  const [studioError, setStudioError] = useState<string>();
  const [newsOpen, setNewsOpen] = useState(false);
  const [releases, setReleases] = useState(() => kept<ReleaseNotesResult>("home:releases"));
  const lastSeenVersion = useChoice(WHATS_NEW_KEY);
  const rawDismissedNews = useChoice(NEWS_DISMISSED_KEY);
  const dismissedNews = useMemo(() => parseIdSet(rawDismissedNews), [rawDismissedNews]);

  // Game projects for the collapsed-sidebar quick-resume fallback pill.
  const live = useMemo(() => projects?.filter((project) => !project.missing && isGameProject(project)) ?? [], [projects]);
  const resumeProject = collapsed ? live[0] : undefined;
  const homePages = usePluginPages("home") ?? [];

  useEffect(() => {
    let active = true;
    void engine
      .run("release_notes", { limit: 6, details: false })
      .then((result) => {
        if (!active) return;
        const payload = result.data as ReleaseNotesResult | undefined;
        if (payload && Array.isArray(payload.releases)) setReleases(keep("home:releases", payload));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const visibleReleases = useMemo(() => {
    if (!releases) return [];
    const current = releases.currentVersion;
    const list = isReleaseVersion(current)
      ? releases.releases.filter((entry) => compareVersion(entry.version, current) <= 0)
      : releases.releases;
    return list.filter(hasReleaseHighlights).slice(0, 5);
  }, [releases]);

  const hasUnreadHighlightRelease = useMemo(() => {
    if (!releases?.installed || !isReleaseVersion(releases.currentVersion)) return false;
    if (!lastSeenVersion || !isReleaseVersion(lastSeenVersion)) return false;
    return (
      compareVersion(releases.currentVersion, lastSeenVersion) > 0 &&
      visibleReleases.some((entry) => compareVersion(entry.version, lastSeenVersion) > 0)
    );
  }, [releases, lastSeenVersion, visibleReleases]);

  const activeSpotlight = useMemo(
    () => HOME_ANNOUNCEMENTS.find((item) => item.level === "spotlight" && !dismissedNews.has(item.id)),
    [dismissedNews],
  );
  const hasUnreadHighlightAnnouncement = useMemo(
    () => HOME_ANNOUNCEMENTS.some((item) => item.level === "highlight" && !dismissedNews.has(item.id)),
    [dismissedNews],
  );
  // Tier 1 (normal) never shows a dot; Tier 2 (highlight) and undismissed Tier 3 (spotlight) light a quiet dot (NS3).
  const showNewsDot = hasUnreadHighlightRelease || hasUnreadHighlightAnnouncement || Boolean(activeSpotlight);

  const dismissAnnouncement = (id: string) => {
    const next = new Set(dismissedNews);
    next.add(id);
    keepChoice(NEWS_DISMISSED_KEY, [...next].sort().join(","));
  };

  const openNewsDrawer = () => {
    setNewsOpen(true);
    if (releases?.installed && isReleaseVersion(releases.currentVersion)) {
      advanceVersionChoice(WHATS_NEW_KEY, releases.currentVersion);
    }
    const toMark = HOME_ANNOUNCEMENTS.filter((item) => item.level !== "normal" && !dismissedNews.has(item.id)).map((item) => item.id);
    if (toMark.length) {
      const next = new Set([...dismissedNews, ...toMark]);
      keepChoice(NEWS_DISMISSED_KEY, [...next].sort().join(","));
    }
  };

  const launchStudio = async (kind: "skill" | "plugin") => {
    if (creatingStudio || !local) return;
    setCreatingStudio(kind);
    setStudioError(undefined);
    try {
      await startProject(kind, projects ?? []);
    } catch (cause) {
      setStudioError(failure(cause));
      setCreatingStudio(undefined);
    }
  };

  return (
    <main className="home-page scroll-on-hover">
      <div className="home-body">
        <Missing />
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
        {studioError ? <Alert tone="danger" title={studioError} /> : null}

        <section className="home-section home-create" aria-labelledby="home-new-heading">
          <header className="home-topbar">
            <div className="home-topbar-left">
              <h1 id="home-new-heading">{t("home.newGame")}</h1>
              <HomeChristmasPup />
              {resumeProject ? (
                <button type="button" className="home-resume-chip" onClick={() => navigate(projectPath(resumeProject))}>
                  {alerts.waiting.has(resumeProject.root) ? <span className="home-resume-dot is-waiting" aria-hidden="true" /> : null}
                  <span>{t("home.continueProject", { name: projectDisplayName(resumeProject) })}</span>
                  <ChevronRight size="xs" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <button type="button" className="home-news-trigger" onClick={openNewsDrawer}>
              <Sparkles size="xs" aria-hidden="true" />
              <span>{t("home.news")}</span>
              {showNewsDot ? <span className="home-news-dot" aria-hidden="true" /> : null}
            </button>
          </header>

          <div className="home-dock-strip" role="list" aria-label={t("home.newGame")}>
            {KINDS.map((each) => (
              <Tooltip key={each.kind} content={kindHint(each.kind)}>
                <button
                  type="button"
                  className="home-dock-item"
                  role="listitem"
                  onClick={(event) => openNewGame({ kind: each.kind, from: event.currentTarget })}
                >
                  <span className="home-dock-tile" aria-hidden="true">
                    <each.icon size="lg" />
                  </span>
                  <span className="home-dock-label">{kindName(each.kind)}</span>
                </button>
              </Tooltip>
            ))}
            {pluginTemplates.map((each) => (
              <Tooltip key={each.name} content={wordsIn(each.description)}>
                <button
                  type="button"
                  className="home-dock-item"
                  role="listitem"
                  onClick={(event) => openNewGame({ template: each.name, from: event.currentTarget })}
                >
                  <span className="home-dock-tile is-logo" aria-hidden="true">
                    {each.icon ? (
                      <img className="home-dock-logo" src={each.icon} alt="" draggable={false} />
                    ) : (
                      <PluginTile size="sm" slug={each.plugin} name={wordsIn(each.title)} />
                    )}
                  </span>
                  <span className="home-dock-label">{wordsIn(each.title)}</span>
                </button>
              </Tooltip>
            ))}
            <span className="home-dock-divider" aria-hidden="true" />
            {local ? (
              <>
                <Tooltip content={t("projectTypeDescription.skill")}>
                  <button
                    type="button"
                    className="home-dock-item"
                    role="listitem"
                    disabled={creatingStudio !== undefined}
                    onClick={() => void launchStudio("skill")}
                  >
                    <span className="home-dock-tile" aria-hidden="true">
                      {creatingStudio === "skill" ? <Spinner size="md" /> : <SkillMark size="lg" />}
                    </span>
                    <span className="home-dock-label">{t("home.newSkill")}</span>
                  </button>
                </Tooltip>
                <Tooltip content={t("projectTypeDescription.plugin")}>
                  <button
                    type="button"
                    className="home-dock-item"
                    role="listitem"
                    disabled={creatingStudio !== undefined}
                    onClick={() => void launchStudio("plugin")}
                  >
                    <span className="home-dock-tile" aria-hidden="true">
                      {creatingStudio === "plugin" ? <Spinner size="md" /> : <Plug size="lg" />}
                    </span>
                    <span className="home-dock-label">{t("home.newPlugin")}</span>
                  </button>
                </Tooltip>
              </>
            ) : null}
            <Tooltip content={t("newProject.fromFileDescription")}>
              <button
                type="button"
                className="home-dock-item is-dashed"
                role="listitem"
                onClick={(event) => openNewGame({ start: "import", from: event.currentTarget })}
              >
                <span className="home-dock-tile" aria-hidden="true">
                  <Download size="lg" />
                </span>
                <span className="home-dock-label">{t("home.fromFile")}</span>
              </button>
            </Tooltip>
          </div>
        </section>

        <Examples projects={projects} />

        <FeaturedSkills />

        <FeaturedPlugins />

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

      {activeSpotlight && !newsOpen ? (
        <HomeNewsSpotlight
          item={activeSpotlight}
          onOpen={() => {
            dismissAnnouncement(activeSpotlight.id);
            if (activeSpotlight.href) navigate(activeSpotlight.href);
            else openNewsDrawer();
          }}
          onDismiss={() => dismissAnnouncement(activeSpotlight.id)}
        />
      ) : null}

      {newsOpen ? <HomeNewsDrawer announcements={HOME_ANNOUNCEMENTS} releases={visibleReleases} onClose={() => setNewsOpen(false)} /> : null}
    </main>
  );
}

interface Example {
  id: string;
  name: string;
  description: string;
}

const exampleCoverUrl = (id: string) => `/v1/example-cover?${new URLSearchParams({ id })}`;

/**
 * Start from a template: folded to 1 clean horizontal row matching `--project-shelf-columns` with an inline
 * expand/collapse toggle (until a dedicated Templates Market page is added). Cards show 16:9 covers, title,
 * 1-line description, and Play / Remix controls.
 */
function Examples({ projects }: { projects: Project[] | undefined }) {
  const [examples, setExamples] = useState(() => kept<Example[]>("examples"));
  const [expanded, setExpanded] = useState(false);
  const [columns, gridRef] = useShelfColumns();
  const [playing, setPlaying] = useState<Example>();
  const playTrigger = useRef<HTMLButtonElement | null>(null);
  const [starting, setStarting] = useState<string>();
  const [failed, setFailed] = useState<{ id: string; message: string }>();

  useEffect(() => {
    engine.run("project_examples", {}).then(
      (result) => setExamples(keep("examples", (result.data as { examples: Example[] }).examples)),
      () => setExamples((shown) => shown ?? []),
    );
  }, []);

  if (examples?.length === 0) return null;

  const visible = examples ? (expanded ? examples : examples.slice(0, columns)) : [];
  const hasMore = Boolean(examples && examples.length > columns);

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
        {hasMore ? (
          <button type="button" className="home-section-link" onClick={() => setExpanded((open) => !open)}>
            <span>{expanded ? t("home.collapseTemplates") : t("home.allTemplates", { count: examples!.length })}</span>
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
        ) : null}
      </header>
      {failed && failed.id !== playing?.id ? <Alert tone="danger" title={failed.message} /> : null}
      <div className="home-examples-grid" ref={gridRef} aria-busy={!examples || undefined} aria-label={examples ? undefined : t("common.loading")}>
        {!examples
          ? Array.from({ length: columns }, (_, index) => (
              <div key={index} className="project-card example-card example-card-skeleton">
                <Skeleton height="auto" radius={12} />
                <Skeleton width="55%" height={16} />
                <Skeleton width="85%" height={13} />
              </div>
            ))
          : null}
        {visible.map((example) => (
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
                {example.description ? <span className="home-example-desc">{example.description}</span> : null}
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

interface HomeSkillMarket {
  off?: true;
  collections?: { id: string; title: string; displayName?: Record<string, string>; description: string; summary?: Record<string, string>; cover?: string; skills: string[] }[];
  skills?: { id: string; name: string; displayName?: Record<string, string>; description: string; summary?: Record<string, string>; cover?: string }[];
  installed?: string[];
}

const localizedMap = (map: Record<string, string> | undefined, fallback: string) => (map ? wordsIn(map) : "") || fallback;

/** Featured Skills (P2): 4 curated market collections & flagship skills in a borderless 2-column hairline list. */
function FeaturedSkills() {
  const [market, setMarket] = useState(() => kept<HomeSkillMarket>("skills:market"));
  const [installingId, setInstallingId] = useState<string>();
  const [brokenCovers, setBrokenCovers] = useState<ReadonlySet<string>>(() => new Set());
  const local = isLocal();

  const loadMarket = useCallback(async () => {
    try {
      const data = (await engine.run("skill_market", {})).data as HomeSkillMarket;
      setMarket(keep("skills:market", data));
    } catch {
      // Quietly omit Featured Skills when the marketplace is unreachable offline.
    }
  }, []);

  useEffect(() => {
    void loadMarket();
    return onNewEvents((event) => {
      if (event.type === "skills.changed") void loadMarket();
    });
  }, [loadMarket]);

  if (!market || market.off) return null;

  const installedSet = new Set(market.installed ?? []);
  const collections = market.collections ?? [];
  const inCollections = new Set(collections.flatMap((each) => each.skills));
  const standalone = (market.skills ?? []).filter((each) => !inCollections.has(each.id));

  type CuratedSkill = {
    key: string;
    title: string;
    description: string;
    cover?: string;
    count?: number;
    sources: string[];
    installed: boolean;
    openUrl: string;
  };

  // Prefer official collections first, then top standalone skills with covers, capped at 4 for clean 2×2 symmetry.
  const orderedCollections = [...collections].sort((a, b) => Number(Boolean(b.cover)) - Number(Boolean(a.cover)));
  const orderedStandalone = [...standalone].sort((a, b) => Number(Boolean(b.cover)) - Number(Boolean(a.cover)));
  const items: CuratedSkill[] = [
    ...orderedCollections.map((each): CuratedSkill => ({
      key: `collection:${each.id}`,
      title: localizedMap(each.displayName, each.title),
      description: localizedMap(each.summary, each.description),
      cover: each.cover,
      count: each.skills.length,
      sources: each.skills,
      installed: each.skills.length > 0 && each.skills.every((id) => installedSet.has(id)),
      openUrl: "/skills?tab=installed",
    })),
    ...orderedStandalone.map((each): CuratedSkill => ({
      key: `skill:${each.id}`,
      title: localizedMap(each.displayName, each.name),
      description: localizedMap(each.summary, each.description),
      cover: each.cover,
      sources: [each.id],
      installed: installedSet.has(each.id),
      openUrl: `/skills?${new URLSearchParams({ name: each.name, scope: "global" })}`,
    })),
  ].slice(0, 4);

  if (!items.length) return null;

  const installItem = async (item: CuratedSkill) => {
    if (!local) {
      navigate("/skills");
      return;
    }
    setInstallingId(item.key);
    try {
      const done: string[] = [];
      for (const source of item.sources) {
        if (done.includes(source.slice(source.indexOf("/") + 1))) continue;
        const result = await engine.run("skill_add", { source }, { yes: true });
        done.push(...((result.data as { skills?: { name: string }[] }).skills ?? []).map((each) => each.name));
      }
      await loadMarket();
    } catch {
      navigate("/skills");
    } finally {
      setInstallingId(undefined);
    }
  };

  return (
    <section className="home-section" aria-labelledby="home-skills-heading">
      <header className="home-section-head">
        <h2 id="home-skills-heading">{t("home.featuredSkills")}</h2>
        <button type="button" className="home-section-link" onClick={() => navigate("/skills")}>
          <span>{t("home.allSkills")}</span>
          <ChevronRight size="xs" aria-hidden="true" />
        </button>
      </header>
      <div className="home-store-list" role="list">
        {items.map((item) => {
          const busy = installingId === item.key;
          const showCover = Boolean(item.cover && !brokenCovers.has(item.cover));
          return (
            <div key={item.key} className="home-store-row" role="listitem">
              <button type="button" className="home-store-main" onClick={() => navigate(item.installed ? item.openUrl : "/skills")}>
                <span className="home-store-thumb-wide" aria-hidden="true">
                  {showCover ? (
                    <img
                      src={item.cover}
                      alt=""
                      loading="lazy"
                      onError={() => item.cover && setBrokenCovers((current) => new Set([...current, item.cover!]))}
                    />
                  ) : (
                    <SkillMark size="md" />
                  )}
                </span>
                <span className="home-store-body">
                  <span className="home-store-title-line">
                    <strong className="home-store-name">{item.title}</strong>
                    {item.count !== undefined ? <span className="home-pack-pill">{t("skillDiscover.count", { count: item.count })}</span> : null}
                  </span>
                  <span className="home-store-desc">{item.description}</span>
                </span>
              </button>
              <button
                type="button"
                className={`home-action-pill ${item.installed ? "is-open" : "is-get"}`}
                disabled={busy}
                onClick={() => (item.installed ? navigate(item.openUrl) : void installItem(item))}
              >
                {busy ? <Spinner size="xs" /> : item.installed ? t("skills.open") : t("skillDiscover.install")}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface HomePluginItem {
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
  builtIn?: boolean;
  categories?: string[];
  provides?: string[];
  agents?: string[];
  installed: boolean;
}

const FEATURED_PLUGIN_ORDER = ["godot", "tiled", "blender", "aseprite", "unity", "unreal", "cocos-creator", "sketchfab", "pixel-sprites", "dora-ssr"];
const ENGINE_TOOL_CATEGORIES = new Set(["engine", "level", "3d", "sprites", "map", "design", "publish", "tools", "assets"]);

function isEngineOrCreativeTool(plugin: HomePluginItem): boolean {
  if (plugin.provides?.length || plugin.agents?.length) return false;
  const categories = plugin.categories ?? [];
  if (categories.includes("gateway") || categories.includes("agent")) return false;
  if (FEATURED_PLUGIN_ORDER.includes(plugin.name)) return true;
  return categories.some((category) => ENGINE_TOOL_CATEGORIES.has(category));
}

/** Engines & Plugins (P2): 4 curated game-engine & creative-tool plugins in the same borderless 2-column hairline list. */
function FeaturedPlugins() {
  const [plugins, setPlugins] = useState(() => kept<HomePluginItem[]>("home:plugins"));

  const loadPlugins = useCallback(async () => {
    try {
      const [listed, market] = await Promise.all([
        engine.run("plugin_list", { all: true }),
        engine.run("plugin_market", {}).catch(() => null),
      ]);
      const data = listed.data as {
        plugins?: Omit<HomePluginItem, "installed">[];
        available?: Omit<HomePluginItem, "installed">[];
      };
      const indexed = ((market?.data as { plugins?: Omit<HomePluginItem, "installed">[] } | undefined)?.plugins ?? []);
      const seen = new Set<string>();
      const combined: HomePluginItem[] = [];
      for (const each of data.plugins ?? []) {
        if (each.builtIn || seen.has(each.name)) continue;
        seen.add(each.name);
        combined.push({ ...each, installed: true });
      }
      for (const each of [...(data.available ?? []), ...indexed]) {
        if (each.builtIn || seen.has(each.name)) continue;
        seen.add(each.name);
        combined.push({ ...each, installed: false });
      }
      setPlugins(keep("home:plugins", combined));
    } catch {
      // Quietly omit when plugin catalog fails to load.
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
    return onNewEvents((event) => {
      if (event.type === "plugin.changed" || event.type === "catalog.changed") void loadPlugins();
    });
  }, [loadPlugins]);

  if (!plugins?.length) return null;

  const rank = (name: string) => {
    const idx = FEATURED_PLUGIN_ORDER.indexOf(name);
    return idx >= 0 ? idx : 999;
  };
  const featured = [...plugins]
    .filter(isEngineOrCreativeTool)
    .sort((a, b) => rank(a.name) - rank(b.name))
    .slice(0, 4);

  if (!featured.length) return null;

  return (
    <section className="home-section" aria-labelledby="home-plugins-heading">
      <header className="home-section-head">
        <h2 id="home-plugins-heading">{t("home.featuredPlugins")}</h2>
        <button type="button" className="home-section-link" onClick={() => navigate("/plugins")}>
          <span>{t("home.allPlugins")}</span>
          <ChevronRight size="xs" aria-hidden="true" />
        </button>
      </header>
      <div className="home-store-list" role="list">
        {featured.map((plugin) => {
          const title = pluginTitle(plugin);
          const desc = plugin.description ? wordsIn(plugin.description) : "";
          const dest = plugin.installed ? `/plugins/${encodeURIComponent(plugin.name)}` : "/plugins";
          return (
            <div key={plugin.name} className="home-store-row is-square" role="listitem">
              <button type="button" className="home-store-main" onClick={() => navigate(dest)}>
                <PluginTile slug={plugin.name} name={title} icon={plugin.icon} size="lg" />
                <span className="home-store-body">
                  <span className="home-store-title-line">
                    <strong className="home-store-name">{title}</strong>
                  </span>
                  {desc ? <span className="home-store-desc">{desc}</span> : null}
                </span>
              </button>
              <button
                type="button"
                className={`home-action-pill ${plugin.installed ? "is-open" : "is-get"}`}
                onClick={() => navigate(dest)}
              >
                {plugin.installed ? t("skills.open") : t("skillDiscover.install")}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Tier 3 (NS4) non-blocking floating spotlight card for major events or campaigns; dismisses permanently per id. */
function HomeNewsSpotlight({ item, onOpen, onDismiss }: { item: HomeAnnouncement; onOpen: () => void; onDismiss: () => void }) {
  return (
    <aside className="home-news-float" aria-label={wordsIn(item.title)}>
      {item.cover ? (
        <div className="home-news-float-cover">
          <img src={item.cover} alt="" />
          <button type="button" className="home-news-float-close" aria-label={t("common.close")} onClick={onDismiss}>
            <X size="sm" />
          </button>
        </div>
      ) : null}
      <div className="home-news-float-body">
        <div className="home-news-float-meta">
          <span className="home-news-tag">{wordsIn(item.tag)}</span>
          <span>{wordsIn(item.date)}</span>
          {!item.cover ? (
            <button type="button" className="home-news-close-inline" aria-label={t("common.close")} onClick={onDismiss}>
              <X size="sm" />
            </button>
          ) : null}
        </div>
        <h3>{wordsIn(item.title)}</h3>
        <p>{wordsIn(item.summary)}</p>
        <Button size="sm" variant="primary" onClick={onOpen}>
          {item.actionLabel ? wordsIn(item.actionLabel) : t("home.newsViewDetails")}
        </Button>
      </div>
    </aside>
  );
}

/** Slide-over Updates drawer combining editorial announcements and recent release notes. */
function HomeNewsDrawer({
  announcements,
  releases,
  onClose,
}: {
  announcements: readonly HomeAnnouncement[];
  releases: readonly ReleaseNoteEntry[];
  onClose: () => void;
}) {
  const drawerRef = useModal(true, onClose);
  const empty = announcements.length === 0 && releases.length === 0;

  return createPortal(
    <div className="home-news-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={drawerRef} className="home-news-drawer" role="dialog" aria-modal="true" aria-label={t("home.newsTitle")} tabIndex={-1} data-modal-initial-focus>
        <header className="home-news-drawer-head">
          <h2>{t("home.newsTitle")}</h2>
          <button type="button" className="home-news-close-inline" aria-label={t("common.close")} onClick={onClose}>
            <X size="sm" />
          </button>
        </header>
        <div className="home-news-drawer-body scroll-on-hover">
          {empty ? <p className="home-news-empty">{t("home.newsEmpty")}</p> : null}
          {announcements.map((item) => (
            <article key={item.id} className="home-news-entry">
              <div className="home-news-entry-meta">
                <span className="home-news-tag">{wordsIn(item.tag)}</span>
                <span>{wordsIn(item.date)}</span>
              </div>
              <h3>{wordsIn(item.title)}</h3>
              <p>{wordsIn(item.summary)}</p>
              {item.cover ? <img className="home-news-entry-cover" src={item.cover} alt="" /> : null}
              {item.href ? (
                <button
                  type="button"
                  className="home-section-link"
                  onClick={() => {
                    onClose();
                    navigate(item.href!);
                  }}
                >
                  <span>{item.actionLabel ? wordsIn(item.actionLabel) : t("home.newsViewDetails")}</span>
                  <ChevronRight size="xs" aria-hidden="true" />
                </button>
              ) : null}
            </article>
          ))}
          {releases.map((release) => (
            <article key={release.version} className="home-news-entry">
              <div className="home-news-entry-meta">
                <span className="home-news-tag">{compactVersionLabel(release.version)}</span>
                {release.date ? <span>{release.date}</span> : null}
              </div>
              <HighlightList entry={release} />
            </article>
          ))}
        </div>
      </div>
    </div>,
    document.body,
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
