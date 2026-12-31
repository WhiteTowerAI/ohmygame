// Home (/): Start creating right away — achromatic quick-create icon strip (Blank project, Web Game,
// Asset Canvas, installed plugin templates with real brand logos, New Skill, New Plugin, Import), a single-row
// playable Templates shelf (expandable in place until the Templates Market ships), and borderless 2-column
// Featured Skills and Engines & Plugins shelves. Recent projects live in Sidebar Quick Access and /projects.
// Recent release highlights sit quietly inside the top-right Updates slide-over drawer.
import { compareVersion, isReleaseVersion, pluginCategoryGroup, type ReleaseNoteEntry, type ReleaseNotesResult } from "@omg/protocol";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { navigate } from "../app.tsx";
import { advanceVersionChoice, keepChoice, useChoice } from "../choices.ts";
import { engine, isGameProject, isLocal, onNewEvents, pluginTitle, type Project, projectDisplayName, useCanManageHost } from "../engine.ts";
import { EXAMPLE_IFRAME_ALLOW, EXAMPLE_IFRAME_SANDBOX } from "../game-frame.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { ChevronRight, Download, ExternalLink, EyeOff, Maximize, MoreHorizontal, Pencil, Play, Plug, Skill as SkillMark, Sparkles, Spinner, X } from "../icons.ts";
import { keep, keepLocal, kept, keptLocal } from "../kept.ts";
import { pathName } from "../paths.ts";
import { type PluginPageInfo, pluginPagePath, usePluginPages } from "../plugin-pages.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { SkillCategoryIcon } from "../skill-tile.tsx";
import { useProjectAlerts } from "../run-alerts.ts";
import { projectPath, refreshProjects, useProjectsState, useSidebarLayout } from "../shell.tsx";
import { Alert, Button, DropdownMenu, IconButton, Loading, type MenuEntry, Skeleton, useModal, useToast } from "../ui/index.ts";
import { compactVersionLabel, HighlightList } from "../whats-new.tsx";
import { hasReleaseHighlights, WHATS_NEW_KEY } from "../whats-new-state.ts";
import { KINDS, kindName, openNewGame, startFromTemplate, startProject, usePluginTemplates } from "./new-game.tsx";
import { HomeChristmasPup } from "./onboarding-pup.tsx";
import { Missing, readProjectsFolder, suggestFolder } from "./projects.tsx";
import { failure } from "./settings-shared.tsx";

const LazyPluginPanel = lazy(() => import("./plugin-panel.tsx").then((mod) => ({ default: mod.PluginPanel })));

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
  const local = useCanManageHost();
  const [creatingKey, setCreatingKey] = useState<string>();
  const [createError, setCreateError] = useState<string>();
  const [newsOpen, setNewsOpen] = useState(false);
  const [releases, setReleases] = useState(() => kept<ReleaseNotesResult>("home:releases"));
  const lastSeenVersion = useChoice(WHATS_NEW_KEY);

  // Game projects for the collapsed-sidebar quick-resume fallback pill.
  const live = useMemo(() => projects?.filter((project) => !project.missing && isGameProject(project)) ?? [], [projects]);
  const resumeProject = collapsed ? live[0] : undefined;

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

  const showNewsDot = useMemo(() => {
    if (!releases?.installed || !isReleaseVersion(releases.currentVersion)) return false;
    if (!lastSeenVersion || !isReleaseVersion(lastSeenVersion)) return false;
    return (
      compareVersion(releases.currentVersion, lastSeenVersion) > 0 &&
      visibleReleases.some((entry) => compareVersion(entry.version, lastSeenVersion) > 0)
    );
  }, [releases, lastSeenVersion, visibleReleases]);

  const openNewsDrawer = () => {
    setNewsOpen(true);
    if (releases?.installed && isReleaseVersion(releases.currentVersion)) {
      void advanceVersionChoice(WHATS_NEW_KEY, releases.currentVersion);
    }
  };

  const launchStart = async (key: string, run: () => Promise<void>) => {
    if (creatingKey) return;
    setCreatingKey(key);
    setCreateError(undefined);
    try {
      await run();
    } catch (cause) {
      setCreateError(failure(cause));
      setCreatingKey(undefined);
    }
  };

  return (
    <main className="home-page">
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
        {createError ? <Alert tone="danger" title={createError} /> : null}

        <section className="home-section home-create" aria-labelledby="home-new-heading">
          <header className="home-topbar">
            <div className="home-topbar-left">
              <h1 id="home-new-heading">{t("home.newGame")}</h1>
              <HomeChristmasPup />
              {resumeProject ? (
                <button type="button" className="home-resume-chip" onClick={() => navigate(projectPath(resumeProject))}>
                  {alerts.waiting.has(resumeProject.root) ? (
                    <span className="home-resume-dot is-waiting" aria-hidden="true" />
                  ) : alerts.working.has(resumeProject.root) ? (
                    <span className="home-resume-dot is-working" aria-hidden="true" />
                  ) : null}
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

          <div className="home-dock-strip">
            {KINDS.map((each) => {
              const key = `kind:${each.kind}`;
              return (
                <button
                  key={each.kind}
                  type="button"
                  className="home-dock-item"
                  disabled={creatingKey !== undefined || !projects}
                  onClick={() => projects && void launchStart(key, () => startProject(each.kind, projects))}
                >
                  <span className="home-dock-tile" aria-hidden="true">
                    {creatingKey === key ? <Spinner size="md" /> : <each.icon size="lg" />}
                  </span>
                  <span className="home-dock-label">{kindName(each.kind)}</span>
                </button>
              );
            })}
            {pluginTemplates.map((each) => {
              const key = `template:${each.name}`;
              return (
                <button
                  key={each.name}
                  type="button"
                  className="home-dock-item"
                  disabled={creatingKey !== undefined || !projects}
                  onClick={() => projects && void launchStart(key, () => startFromTemplate(each.name, projects))}
                >
                  <span className="home-dock-tile is-logo" aria-hidden="true">
                    {creatingKey === key ? (
                      <Spinner size="md" />
                    ) : each.icon ? (
                      <img className="home-dock-logo" src={each.icon} alt="" draggable={false} />
                    ) : (
                      <PluginTile size="sm" slug={each.plugin} name={wordsIn(each.title)} />
                    )}
                  </span>
                  <span className="home-dock-label">{wordsIn(each.title)}</span>
                </button>
              );
            })}
            <span className="home-dock-divider" aria-hidden="true" />
            {local ? (
              <>
                <button
                  type="button"
                  className="home-dock-item"
                  disabled={creatingKey !== undefined}
                  onClick={() => void launchStart("kind:skill", () => startProject("skill", projects ?? []))}
                >
                  <span className="home-dock-tile" aria-hidden="true">
                    {creatingKey === "kind:skill" ? <Spinner size="md" /> : <SkillMark size="lg" />}
                  </span>
                  <span className="home-dock-label">{t("home.newSkill")}</span>
                </button>
                <button
                  type="button"
                  className="home-dock-item"
                  disabled={creatingKey !== undefined}
                  onClick={() => void launchStart("kind:plugin", () => startProject("plugin", projects ?? []))}
                >
                  <span className="home-dock-tile" aria-hidden="true">
                    {creatingKey === "kind:plugin" ? <Spinner size="md" /> : <Plug size="lg" />}
                  </span>
                  <span className="home-dock-label">{t("home.newPlugin")}</span>
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="home-dock-item is-dashed"
              disabled={creatingKey !== undefined}
              onClick={() => openNewGame({ start: "import" })}
            >
              <span className="home-dock-tile" aria-hidden="true">
                <Download size="lg" />
              </span>
              <span className="home-dock-label">{t("home.fromFile")}</span>
            </button>
          </div>
        </section>

        <Examples projects={projects} />

        <HomePluginApps />

        <FeaturedSkills />

        <FeaturedPlugins />
      </div>

      {newsOpen ? <HomeNewsDrawer releases={visibleReleases} onClose={() => setNewsOpen(false)} /> : null}
    </main>
  );
}

interface Example {
  id: string;
  name: string;
  description: string;
}

const parseExamples = (raw: unknown): Example[] | undefined =>
  Array.isArray(raw)
    ? raw.filter(
        (each): each is Example =>
          Boolean(each && typeof each === "object" && typeof (each as Example).id === "string" && typeof (each as Example).name === "string"),
      )
    : undefined;

const exampleCoverUrl = (id: string) => `/v1/example-cover?${new URLSearchParams({ id })}`;

/**
 * Start from a template: folded to 1 clean horizontal row matching `--project-shelf-columns` with an inline
 * expand/collapse toggle (until a dedicated Templates Market page is added). Cards show 16:9 covers, title,
 * 1-line description, and Play / Remix controls.
 */
function Examples({ projects }: { projects: Project[] | undefined }) {
  const [examples, setExamples] = useState(() => keptLocal<Example[]>("home:examples", parseExamples));
  const [expanded, setExpanded] = useState(false);
  const [columns, gridRef] = useShelfColumns();
  const [playing, setPlaying] = useState<Example>();
  const playTrigger = useRef<HTMLButtonElement | null>(null);
  const [starting, setStarting] = useState<string>();
  const [failed, setFailed] = useState<{ id: string; message: string }>();

  useEffect(() => {
    engine.run("project_examples", {}).then(
      (result) => setExamples(keepLocal("home:examples", (result.data as { examples: Example[] }).examples)),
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
  skills?: { id: string; name: string; displayName?: Record<string, string>; description: string; summary?: Record<string, string>; categories?: string[]; cover?: string; scripts?: boolean }[];
  installed?: string[];
}

interface HomeSkillEntry {
  kind: "collection" | "skill";
  id: string;
  name?: string;
  title: string;
  displayName?: Record<string, string>;
  description: string;
  summary?: Record<string, string>;
  categories?: string[];
  cover?: string;
  count?: number;
  sources: string[];
  hasScripts: boolean;
  installed: boolean;
}

const localizedMap = (map: Record<string, string> | undefined, fallback: string) => (map ? wordsIn(map) : "") || fallback;

function selectFeaturedSkills(market: HomeSkillMarket): HomeSkillEntry[] {
  if (market.off) return [];
  const installedSet = new Set(market.installed ?? []);
  const skillsById = new Map((market.skills ?? []).map((each) => [each.id, each]));
  const collections = market.collections ?? [];
  const inCollections = new Set(collections.flatMap((each) => each.skills));
  const standalone = (market.skills ?? []).filter((each) => !inCollections.has(each.id));
  // Prefer official collections first, then top standalone skills with covers, capped at 4 for clean 2×2 symmetry.
  const orderedCollections = [...collections].sort((a, b) => Number(Boolean(b.cover)) - Number(Boolean(a.cover)));
  const orderedStandalone = [...standalone].sort((a, b) => Number(Boolean(b.cover)) - Number(Boolean(a.cover)));
  return [
    ...orderedCollections.map((each): HomeSkillEntry => ({
      kind: "collection",
      id: each.id,
      title: each.title,
      displayName: each.displayName,
      description: each.description,
      summary: each.summary,
      categories: [...new Set(each.skills.flatMap((id) => skillsById.get(id)?.categories ?? []))],
      cover: each.cover,
      count: each.skills.length,
      sources: each.skills,
      hasScripts: each.skills.some((id) => Boolean(skillsById.get(id)?.scripts)),
      installed: each.skills.length > 0 && each.skills.every((id) => installedSet.has(id)),
    })),
    ...orderedStandalone.map((each): HomeSkillEntry => ({
      kind: "skill",
      id: each.id,
      name: each.name,
      title: each.name,
      displayName: each.displayName,
      description: each.description,
      summary: each.summary,
      categories: each.categories,
      cover: each.cover,
      sources: [each.id],
      hasScripts: Boolean(each.scripts),
      installed: installedSet.has(each.id),
    })),
  ].slice(0, 4);
}

const parseHomeSkills = (raw: unknown): HomeSkillEntry[] | undefined =>
  Array.isArray(raw)
    ? raw.filter(
        (each): each is HomeSkillEntry =>
          Boolean(
            each &&
              typeof each === "object" &&
              ((each as HomeSkillEntry).kind === "collection" || (each as HomeSkillEntry).kind === "skill") &&
              typeof (each as HomeSkillEntry).id === "string" &&
              typeof (each as HomeSkillEntry).title === "string" &&
              Array.isArray((each as HomeSkillEntry).sources),
          ),
      )
    : undefined;

/** Featured Skills: 4 curated market collections & flagship skills, hydrated from localStorage for instant paint. */
function FeaturedSkills() {
  const [entries, setEntries] = useState<HomeSkillEntry[] | undefined>(() => {
    const cachedMarket = kept<HomeSkillMarket>("skills:market");
    if (cachedMarket) return selectFeaturedSkills(cachedMarket);
    return keptLocal<HomeSkillEntry[]>("home:featured-skills", parseHomeSkills);
  });
  const [installingId, setInstallingId] = useState<string>();
  const [installError, setInstallError] = useState<string>();
  const [brokenCovers, setBrokenCovers] = useState<ReadonlySet<string>>(() => new Set());
  const local = useCanManageHost();

  const loadMarket = useCallback(async () => {
    try {
      const data = (await engine.run("skill_market", {})).data as HomeSkillMarket;
      keep("skills:market", data);
      setEntries(keepLocal("home:featured-skills", selectFeaturedSkills(data)));
    } catch {
      // Quietly keep cached Featured Skills (or omit on first offline boot) when marketplace is unreachable.
    }
  }, []);

  useEffect(() => {
    void loadMarket();
    return onNewEvents((event) => {
      if (event.type === "skills.changed") void loadMarket();
    });
  }, [loadMarket]);

  if (!entries?.length) return null;

  const items = entries.map((each) => ({
    key: `${each.kind}:${each.id}`,
    title: localizedMap(each.displayName, each.title),
    description: localizedMap(each.summary, each.description),
    categories: each.categories,
    cover: each.cover,
    count: each.count,
    sources: each.sources,
    hasScripts: each.hasScripts,
    installed: each.installed,
    openUrl:
      each.kind === "collection"
        ? `/skills?${new URLSearchParams({ collection: each.id, scope: "global" })}`
        : `/skills?${new URLSearchParams({ name: each.name ?? each.title, scope: "global" })}`,
    discoverUrl: `/skills?${new URLSearchParams({ open: `${each.kind}:${each.id}` })}`,
  }));

  const installItem = async (item: (typeof items)[number]) => {
    // Open the full Discover modal when installing remotely or when a Skill bundles runnable scripts.
    if (!local || item.hasScripts) {
      navigate(item.discoverUrl);
      return;
    }
    setInstallingId(item.key);
    setInstallError(undefined);
    try {
      const done: string[] = [];
      for (const source of item.sources) {
        if (done.includes(source.slice(source.indexOf("/") + 1))) continue;
        const result = await engine.run("skill_add", { source }, { yes: true });
        done.push(...((result.data as { skills?: { name: string }[] }).skills ?? []).map((each) => each.name));
      }
      await loadMarket();
    } catch (cause) {
      setInstallError(failure(cause));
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
      {installError ? <Alert tone="danger" title={installError} /> : null}
      <div className="home-store-list" role="list">
        {items.map((item) => {
          const busy = installingId === item.key;
          const showCover = Boolean(item.cover && !brokenCovers.has(item.cover));
          return (
            <div key={item.key} className="home-store-row" role="listitem">
              <button type="button" className="home-store-main" onClick={() => navigate(item.installed ? item.openUrl : item.discoverUrl)}>
                <span className="home-store-thumb-wide" aria-hidden="true">
                  {showCover ? (
                    <img
                      src={item.cover}
                      alt=""
                      loading="lazy"
                      onError={() => item.cover && setBrokenCovers((current) => new Set([...current, item.cover!]))}
                    />
                  ) : (
                    <SkillCategoryIcon categories={item.categories} size="md" />
                  )}
                </span>
                <span className="home-store-body">
                  <span className="home-store-title-line">
                    <strong className="home-store-name">{item.title}</strong>
                  </span>
                  <span className="home-store-desc">
                    {item.count !== undefined ? (
                      <>
                        <span className="home-store-pack-count">{t("skillDiscover.count", { count: item.count })}</span>
                        <span aria-hidden="true"> · </span>
                      </>
                    ) : null}
                    {item.description}
                  </span>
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
const MAX_CACHED_PLUGIN_ICON_CHARS = 32_000;

function isEngineOrCreativeTool(plugin: HomePluginItem): boolean {
  if (plugin.provides?.length || plugin.agents?.length) return false;
  const categories = plugin.categories ?? [];
  if (categories.includes("model") || categories.includes("gateway") || categories.includes("agent")) return false;
  if (FEATURED_PLUGIN_ORDER.includes(plugin.name)) return true;
  return categories.some((category) => {
    const group = pluginCategoryGroup(category);
    return group !== undefined && group !== "models" && group !== "agents";
  });
}

function selectFeaturedPlugins(
  installed: readonly Omit<HomePluginItem, "installed">[],
  uninstalled: readonly Omit<HomePluginItem, "installed">[],
): HomePluginItem[] {
  const seen = new Set<string>();
  const combined: HomePluginItem[] = [];
  for (const each of installed) {
    if (seen.has(each.name)) continue;
    // Record built-in plugins in `seen` too so seeded providers listed in `plugin_market` never leak as uninstalled.
    seen.add(each.name);
    if (each.builtIn) continue;
    combined.push({ ...each, installed: true });
  }
  for (const each of uninstalled) {
    if (seen.has(each.name)) continue;
    seen.add(each.name);
    if (each.builtIn) continue;
    combined.push({ ...each, installed: false });
  }
  const rank = (name: string) => {
    const idx = FEATURED_PLUGIN_ORDER.indexOf(name);
    return idx >= 0 ? idx : 999;
  };
  return combined
    .filter(isEngineOrCreativeTool)
    .sort((a, b) => rank(a.name) - rank(b.name))
    .slice(0, 4)
    .map((each) => ({
      name: each.name,
      displayName: each.displayName,
      description: each.description,
      ...(each.icon && each.icon.length <= MAX_CACHED_PLUGIN_ICON_CHARS ? { icon: each.icon } : {}),
      categories: each.categories,
      installed: each.installed,
    }));
}

const parseHomePlugins = (raw: unknown): HomePluginItem[] | undefined =>
  Array.isArray(raw)
    ? raw.filter(
        (each): each is HomePluginItem =>
          Boolean(each && typeof each === "object" && typeof (each as HomePluginItem).name === "string" && typeof (each as HomePluginItem).installed === "boolean"),
      )
    : undefined;

/** Engines & Plugins: 4 curated game-engine & creative-tool plugins, hydrated from localStorage and updated local-first. */
function FeaturedPlugins() {
  const [featured, setFeatured] = useState(() => keptLocal<HomePluginItem[]>("home:featured-plugins", parseHomePlugins));
  const loadSeq = useRef(0);

  const loadPlugins = useCallback(async () => {
    const seq = ++loadSeq.current;
    const marketPromise = engine.run("plugin_market", {}).catch(() => null);
    let data: { plugins?: Omit<HomePluginItem, "installed">[]; available?: Omit<HomePluginItem, "installed">[] };
    try {
      data = (await engine.run("plugin_list", { all: true })).data as typeof data;
    } catch {
      return;
    }
    if (seq !== loadSeq.current) return;
    // Apply local installed/available plugins immediately without waiting on the remote plugin market,
    // preserving previously cached market slots until the market response settles so the shelf never shrinks.
    setFeatured((previous) => {
      const priorUninstalled = (previous ?? []).filter((each) => !each.installed);
      const next = selectFeaturedPlugins(data.plugins ?? [], [...(data.available ?? []), ...priorUninstalled]);
      return next.length ? next : previous;
    });

    const market = await marketPromise;
    if (seq !== loadSeq.current) return;
    const indexed = (market?.data as { plugins?: Omit<HomePluginItem, "installed">[] } | undefined)?.plugins ?? [];
    if (!indexed.length && !data.plugins?.length && !data.available?.length) return;
    setFeatured((previous) => {
      const fallback = indexed.length ? indexed : (previous ?? []).filter((each) => !each.installed);
      const next = selectFeaturedPlugins(data.plugins ?? [], [...(data.available ?? []), ...fallback]);
      return keepLocal("home:featured-plugins", next);
    });
  }, []);

  useEffect(() => {
    void loadPlugins();
    return onNewEvents((event) => {
      if (event.type === "plugin.changed" || event.type === "catalog.changed") void loadPlugins();
    });
  }, [loadPlugins]);

  if (!featured?.length) return null;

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
          const openDest = plugin.installed
            ? `/plugins/${encodeURIComponent(plugin.name)}`
            : `/plugins?${new URLSearchParams({ open: plugin.name })}`;
          const actionDest = plugin.installed
            ? `/plugins/${encodeURIComponent(plugin.name)}`
            : `/plugins?${new URLSearchParams({ install: plugin.name })}`;
          return (
            <div key={plugin.name} className="home-store-row is-square" role="listitem">
              <button type="button" className="home-store-main" onClick={() => navigate(openDest)}>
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
                onClick={() => navigate(actionDest)}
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

/** Slide-over Updates drawer showing recent highlighted release notes with a jump to the full changelog. */
function HomeNewsDrawer({ releases, onClose }: { releases: readonly ReleaseNoteEntry[]; onClose: () => void }) {
  const drawerRef = useModal(true, onClose);
  const empty = releases.length === 0;

  return createPortal(
    <div className="home-news-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={drawerRef} className="home-news-drawer" role="dialog" aria-modal="true" aria-label={t("home.newsTitle")} tabIndex={-1} data-modal-initial-focus>
        <header className="home-news-drawer-head">
          <h2>{t("home.newsTitle")}</h2>
          <button type="button" className="home-news-close-inline" aria-label={t("common.close")} onClick={onClose}>
            <X size="sm" />
          </button>
        </header>
        <div className="home-news-drawer-body">
          {empty ? <p className="home-news-empty">{t("home.newsEmpty")}</p> : null}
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
        <footer className="home-news-drawer-foot">
          <button
            type="button"
            className="home-section-link"
            onClick={() => {
              onClose();
              navigate("/settings/about?notes=1");
            }}
          >
            <span>{t("whatsNew.fullChangelog")}</span>
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
        </footer>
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

const HOME_HIDDEN_PAGES_KEY = "ohmygame:home-hidden-pages";
const DEFAULT_HOME_APP_CARDS = 4;
const homePageKey = (page: Pick<PluginPageInfo, "plugin" | "id">) => `${page.plugin}:${page.id}`;

function parseHiddenHomePages(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? [...new Set(parsed.filter((each): each is string => typeof each === "string" && each.length > 0))] : [];
  } catch {
    return [];
  }
}

function writeHiddenHomePages(keys: readonly string[]): void {
  const unique = [...new Set(keys.filter(Boolean))];
  keepChoice(HOME_HIDDEN_PAGES_KEY, unique.length ? JSON.stringify(unique) : null);
}

/** Unified Home section for plugins' `place: "home"` cards: responsive 2-column grid (single card full-width), card chrome, hide/restore, and viewport-lazy iframe mount. */
function HomePluginApps() {
  const homePages = usePluginPages("home") ?? [];
  const sidebarPages = usePluginPages("sidebar") ?? [];
  const rawHidden = useChoice(HOME_HIDDEN_PAGES_KEY);
  const [expanded, setExpanded] = useState(false);
  const toast = useToast();

  const hiddenList = useMemo(() => parseHiddenHomePages(rawHidden), [rawHidden]);
  const hiddenSet = useMemo(() => new Set(hiddenList), [hiddenList]);
  const visible = useMemo(() => homePages.filter((page) => !hiddenSet.has(homePageKey(page))), [homePages, hiddenSet]);
  const hiddenPages = useMemo(() => homePages.filter((page) => hiddenSet.has(homePageKey(page))), [homePages, hiddenSet]);

  if (!homePages.length) return null;

  const hideCard = (page: PluginPageInfo) => {
    const key = homePageKey(page);
    const before = hiddenList;
    writeHiddenHomePages([...before, key]);
    toast({
      title: t("home.appCardHidden"),
      description: page.title,
      action: { label: t("sidebar.undo"), onClick: () => writeHiddenHomePages(before) },
    });
  };

  const restoreCard = (page: PluginPageInfo) => {
    const key = homePageKey(page);
    writeHiddenHomePages(hiddenList.filter((each) => each !== key));
  };

  const hiddenMenu: MenuEntry[] = hiddenPages.map((page) => ({
    label: page.title,
    icon: <PluginTile size="xs" slug={page.plugin} name={page.title} icon={page.icon} />,
    onSelect: () => restoreCard(page),
  }));
  const restoreControl = hiddenPages.length ? (
    hiddenPages.length === 1 ? (
      <button type="button" className="home-section-link" onClick={() => restoreCard(hiddenPages[0]!)}>
        <span>{t("home.showHiddenApps", { count: 1 })}</span>
      </button>
    ) : (
      <DropdownMenu
        placement="bottom-end"
        items={hiddenMenu}
        trigger={(props) => (
          <button {...props} type="button" className="home-section-link">
            <span>{t("home.showHiddenApps", { count: hiddenPages.length })}</span>
          </button>
        )}
      />
    )
  ) : null;

  const shown = expanded ? visible : visible.slice(0, DEFAULT_HOME_APP_CARDS);
  const hasMore = visible.length > DEFAULT_HOME_APP_CARDS;

  return (
    <section className="home-section home-plugins" aria-labelledby="home-apps-heading">
      <header className="home-section-head">
        <h2 id="home-apps-heading">{t("home.myApps")}</h2>
        <div className="home-section-head-actions">
          {restoreControl}
          {hasMore ? (
            <button type="button" className="home-section-link" onClick={() => setExpanded((open) => !open)}>
              <span>{expanded ? t("home.collapseApps") : t("home.allApps", { count: visible.length })}</span>
              <ChevronRight size="xs" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>
      {shown.length ? (
        <div className="home-plugin-grid">
          {shown.map((page) => {
            const samePluginSidebar = sidebarPages.filter((each) => each.plugin === page.plugin);
            const linkedSidebar =
              samePluginSidebar.find((each) => each.id === page.id) ??
              (samePluginSidebar.length === 1 ? samePluginSidebar[0] : undefined);
            const cardMenu: MenuEntry[] = [
              ...(linkedSidebar
                ? [
                    {
                      label: t("home.openAppPage", { title: linkedSidebar.title }),
                      icon: <ExternalLink size="sm" />,
                      onSelect: () => navigate(pluginPagePath(linkedSidebar)),
                    },
                  ]
                : []),
              {
                label: t("sidebar.pluginDetails"),
                icon: <Plug size="sm" />,
                onSelect: () => navigate(`/plugins/${encodeURIComponent(page.plugin)}`),
              },
              "separator",
              {
                label: t("home.hideAppCard"),
                icon: <EyeOff size="sm" />,
                onSelect: () => hideCard(page),
              },
            ];
            return (
              <article key={homePageKey(page)} className="home-plugin-card" aria-label={page.title}>
                <header className="home-plugin-card-head">
                  <PluginTile size="sidebar" slug={page.plugin} name={page.title} icon={page.icon} />
                  <strong className="home-plugin-card-title">{page.title}</strong>
                  <div className="home-plugin-card-actions">
                    {linkedSidebar ? (
                      <button type="button" className="home-plugin-card-open" onClick={() => navigate(pluginPagePath(linkedSidebar))}>
                        <span>{t("home.openApp")}</span>
                        <ExternalLink size="xs" aria-hidden="true" />
                      </button>
                    ) : null}
                    <DropdownMenu
                      placement="bottom-end"
                      items={cardMenu}
                      trigger={(props) => (
                        <IconButton {...props} size="sm" label={t("home.appCardMenu")}>
                          <MoreHorizontal size="sm" />
                        </IconButton>
                      )}
                    />
                  </div>
                </header>
                <LazyHomePluginBody plugin={page.plugin} page={page.id} />
              </article>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

/** Defers mounting a Home plugin iframe until its card approaches the viewport, keeping it mounted once revealed. */
function LazyHomePluginBody({ plugin, page }: { plugin: string; page: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (mounted) return;
    const node = hostRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [mounted]);
  return (
    <div ref={hostRef} className="home-plugin-card-body">
      {mounted ? (
        <Suspense fallback={<Loading />}>
          <LazyPluginPanel client={engine} plugin={plugin} page={page} />
        </Suspense>
      ) : (
        <Loading />
      )}
    </div>
  );
}
