// The routes: /login (from `omg open`), /pair (from `omg device pair`), / (home), /projects, /p/<project>, /community[/<game> | /creators/<maker>],
// /skills, /plugins[/<name>], /plugin/<name>/<page> (a plugin's whole page) and /settings[/<section>] (/settings/providers/<id> a provider's page, /settings/agents/<name> an agent's; a plugin's section is
// plugin:<name>:<page>). /shot/plugin/<name>/<page>[?root=<project>] is one plugin page alone, for `omg plugin shot`.
import { lazy, type ReactNode, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { syncWindowMeta } from "./appearance.ts";
import { advanceVersionChoice, followChoices, keepChoice, keepChoicesHere, readChoice, useChoicesSyncState } from "./choices.ts";
import { CommandMenuHost } from "./command-menu.tsx";
import { CommunityFaultsNotice } from "./community-faults.tsx";
import { engine, onNewEvents, onResync, onUnauthorized, projectClient, useCanManageHost, useHostAccessScope } from "./engine.ts";
import { ErrorBoundary } from "./error-boundary.tsx";
import { t } from "./i18n.ts";
import { SignInHost } from "./pages/account.tsx";
import { Home } from "./pages/home.tsx";
import { Login } from "./pages/login.tsx";
import { NewGameHost } from "./pages/new-game.tsx";
import { EngineConnectionBanner } from "./pages/parts.tsx";
import { PlansDialogHost } from "./pages/plans-dialog.tsx";
import { Projects } from "./pages/projects.tsx";
import { isPluginSection, isSettingsSection, rememberOutsideSettings } from "./pages/settings-shared.tsx";
import { SignedOut } from "./pages/signed-out.tsx";
import { watchRuns } from "./run-alerts.ts";
import { PageFrame, type PageFrameActive } from "./shell.tsx";
import { capturePageview, watchTelemetry } from "./telemetry.ts";
import { Loading } from "./ui/index.ts";
import { LETTER, LETTER_KEY, UpdateLetter } from "./update-letter.tsx";
import { WhatsNew } from "./whats-new.tsx";
import { WHATS_NEW_KEY } from "./whats-new-state.ts";

const Pair = lazy(() => import("./pages/pair.tsx").then((mod) => ({ default: mod.Pair })));
const Project = lazy(() => import("./pages/project.tsx").then((mod) => ({ default: mod.Project })));
const PluginPage = lazy(() => import("./pages/plugin-page.tsx").then((mod) => ({ default: mod.PluginPage })));
const PluginPanel = lazy(() => import("./pages/plugin-panel.tsx").then((mod) => ({ default: mod.PluginPanel })));
const Plugins = lazy(() => import("./pages/plugins.tsx").then((mod) => ({ default: mod.Plugins })));
const Skills = lazy(() => import("./pages/skills.tsx").then((mod) => ({ default: mod.Skills })));
const Settings = lazy(() => import("./pages/settings.tsx").then((mod) => ({ default: mod.Settings })));
const loadCommunity = () => import("./pages/community.tsx");
const Community = lazy(() => loadCommunity().then((mod) => ({ default: mod.Community })));
const CommunityCreator = lazy(() => loadCommunity().then((mod) => ({ default: mod.CommunityCreator })));
const CommunityGame = lazy(() => loadCommunity().then((mod) => ({ default: mod.CommunityGame })));
const Onboarding = lazy(() => import("./pages/onboarding.tsx").then((mod) => ({ default: mod.Onboarding })));

function RouteFallback() {
  return (
    <div className="route-fallback">
      <Loading />
    </div>
  );
}

function usePath(): string {
  return useSyncExternalStore(
    (changed) => {
      addEventListener("popstate", changed);
      return () => removeEventListener("popstate", changed);
    },
    () => location.pathname,
  );
}

export function navigate(to: string): void {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

const ONBOARDING_KEY = "omg.onboarding";
const readOnboardingDone = () => readChoice(ONBOARDING_KEY) === "done";

export function App() {
  const path = usePath();
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);
  // Paid entries are the generators: their jobs show as "generating".
  const [paid, setPaid] = useState(new Set<string>());
  const access = useHostAccessScope();
  const host = useCanManageHost();
  const [onboardingDone, setOnboardingDone] = useState(readOnboardingDone);
  const [choicesReady, setChoicesReady] = useState(() => readOnboardingDone());
  // The engine's choices sync state: only `"synced"` proves `/v1/ui` answered with readable values.
  const choicesSync = useChoicesSyncState();

  const authPage = path === "/login" || path === "/pair";
  useEffect(() => {
    if (authPage) return;
    let live = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let seq = 0;
    const scheduleRetry = () => {
      if (!live || retryTimer) return;
      const delay = Math.min(5_000, 500 * 2 ** failures++);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        loadCatalog();
      }, delay);
    };
    const loadCatalog = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const id = ++seq;
      // Any signed-in read tells whether the cookie is still good: it lasts 30 days, across the engine's restarts.
      // Signed out answers with an unauthorized error body instead of entries; transient network/restart errors retry.
      engine.catalog().then(
        (catalog) => {
          if (!live || id !== seq) return;
          if (Array.isArray(catalog.entries)) {
            failures = 0;
            setSignedIn(true);
            const next = new Set(catalog.entries.filter((entry) => entry.risk === "paid").map((entry) => entry.name));
            // Keep the Set reference stable when paid entries didn't change so downstream hooks like useGenerating don't re-run.
            setPaid((current) => (current.size === next.size && [...next].every((name) => current.has(name)) ? current : next));
            return;
          }
          if ((catalog as { error?: { code?: string } }).error?.code === "unauthorized") {
            failures = 0;
            setSignedIn(false);
            return;
          }
          scheduleRetry();
        },
        () => {
          if (!live || id !== seq) return;
          scheduleRetry();
        },
      );
    };
    loadCatalog();
    const onRecover = () => {
      if (!retryTimer) return;
      failures = 0;
      loadCatalog();
    };
    addEventListener("focus", onRecover);
    addEventListener("online", onRecover);
    const stopEvents = onNewEvents((event) => {
      if (event.type === "catalog.changed" || event.type === "plugin.changed") loadCatalog();
    });
    const stopResync = onResync(() => {
      failures = 0;
      loadCatalog();
    });
    return () => {
      live = false;
      clearTimeout(retryTimer);
      removeEventListener("focus", onRecover);
      removeEventListener("online", onRecover);
      stopEvents();
      stopResync();
    };
  }, [authPage]);

  // Stop SSE hammering and show the sign-in/pair gate immediately if the session or device is revoked.
  useEffect(() => {
    if (authPage) return;
    return onUnauthorized(() => setSignedIn(false));
  }, [authPage]);

  // Usage data and crash reporting follow the engine's `telemetry.enabled` setting; skip `/login`, `/pair`, and `/shot/*`.
  const shotPage = path.startsWith("/shot/");
  // A run's end alerts wherever the page is, once signed in (the event stream needs it).
  useEffect(() => (signedIn && !shotPage ? watchRuns() : undefined), [signedIn, shotPage]);
  useEffect(() => (signedIn && !authPage && !shotPage ? watchTelemetry() : undefined), [signedIn, authPage, shotPage]);
  useEffect(() => {
    if (signedIn && !authPage && !shotPage) capturePageview(path);
  }, [signedIn, authPage, shotPage, path]);
  // Sync tab/desktop window title and live route for non-project pages (Project and PluginPage sync their own display titles).
  useEffect(() => {
    if (authPage || shotPage || /^\/p\/[^/]+\/?$/.test(path) || /^\/plugin\/[^/]+\/[^/]+\/?$/.test(path)) return;
    let label: string | undefined;
    if (path === "/projects") label = t("sidebar.projects");
    else if (path === "/skills" || path === "/skills/") label = t("sidebar.skills");
    else if (path.startsWith("/plugins")) label = t("sidebar.plugins");
    else if (path.startsWith("/community")) label = t("sidebar.community");
    else if (path.startsWith("/settings")) label = t("settings.title");
    const title = label ? `${label} — OhMyGame` : "OhMyGame";
    syncWindowMeta(title, `${path}${location.search}`);
  }, [path, authPage, shotPage]);
  // This computer's choices, kept by the engine for all its pages; a phone keeps its own.
  // Headless `omg plugin shot` pages skip synced user choices so Playwright's colorScheme and locale stay authoritative.
  useEffect(() => {
    if (shotPage || access === "lan") {
      keepChoicesHere();
      setChoicesReady(true);
      return;
    }
    if (!host || !signedIn) return;
    if (!readOnboardingDone()) setChoicesReady(false);
    return followChoices(
      onNewEvents,
      () => {
        setOnboardingDone(readOnboardingDone());
        setChoicesReady(true);
      },
      onResync,
    );
  }, [signedIn, shotPage, host, access]);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === ONBOARDING_KEY || event.key === null) setOnboardingDone(readOnboardingDone());
    };
    const onShellNavigate = (event: Event) => {
      const to = (event as CustomEvent<unknown>).detail;
      if (typeof to === "string" && to.startsWith("/")) navigate(to);
    };
    addEventListener("storage", sync);
    addEventListener("omg-navigate", onShellNavigate);
    return () => {
      removeEventListener("storage", sync);
      removeEventListener("omg-navigate", onShellNavigate);
    };
  }, []);

  const finishOnboarding = () => {
    keepChoice(LETTER_KEY, LETTER);
    if (__OMG_APP_VERSION__) void advanceVersionChoice(WHATS_NEW_KEY, __OMG_APP_VERSION__);
    keepChoice(ONBOARDING_KEY, "done");
    setOnboardingDone(true);
    if (path === "/welcome") navigate("/");
  };

  // ?then=/p/<project> goes on to a page of this site once signed in (the desktop shell's OMG_DESKTOP_DEV_URL).
  if (path === "/login") {
    return (
      <ErrorBoundary resetKey={path} className="error-boundary-page">
        <Login
          onDone={() => {
            setSignedIn(true);
            navigate(afterLogin());
          }}
        />
      </ErrorBoundary>
    );
  }
  if (path === "/pair") {
    return (
      <ErrorBoundary resetKey={path} className="error-boundary-page">
        <Suspense fallback={<RouteFallback />}>
          <Pair
            onDone={() => {
              setSignedIn(true);
              navigate("/");
            }}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }
  // Pages load their data while the check runs: waiting for it first costs a round trip, which a phone feels.
  if (signedIn === false) return <SignedOut />;
  const project = /^\/p\/([^/]+)\/?$/.exec(path);
  const plugins = /^\/plugins(?:\/([^/]+))?\/?$/.exec(path);
  const settings = /^\/settings(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/.exec(path);
  const communityGame = /^\/community\/([^/]+)\/?$/.exec(path);
  const communityCreator = /^\/community\/creators\/([^/]+)\/?$/.exec(path);
  const pluginPage = /^\/plugin\/([^/]+)\/([^/]+)\/?$/.exec(path);
  const shot = /^\/shot\/plugin\/([^/]+)\/([^/]+)\/?$/.exec(path);
  if (shot) {
    const query = new URLSearchParams(location.search);
    const root = query.get("root");
    const studio = query.get("studio");
    return (
      <main className="plugin-shot-page">
        <ErrorBoundary resetKey={path}>
          <Suspense fallback={<Loading />}>
            <PluginPanel client={root ? projectClient(root) : studio ? projectClient(studio) : engine} {...(root ? { root } : {})} plugin={decodeURIComponent(shot[1]!)} page={decodeURIComponent(shot[2]!)} trackPresence={false} />
          </Suspense>
        </ErrorBoundary>
      </main>
    );
  }
  const settingsSection = settings?.[1] && decodeURIComponent(settings[1]);
  rememberOutsideSettings(path);
  const replayingWelcome = path === "/welcome" && new URLSearchParams(location.search).get("replay") === "1";
  // Wait for auth, access scope, and engine UI choices before painting Home on a first host visit so Home doesn't flash before Onboarding.
  if ((host || access === undefined) && path === "/" && !onboardingDone && (signedIn !== true || !choicesReady)) return <EngineConnectionBanner />;
  const showOnboarding = host && (path === "/welcome" || (signedIn === true && choicesReady && path === "/" && !onboardingDone));
  if (showOnboarding) {
    return (
      <>
        <EngineConnectionBanner />
        <ErrorBoundary resetKey={path} className="error-boundary-page">
          <Suspense fallback={<RouteFallback />}>
            <Onboarding
              replaying={replayingWelcome}
              onFinish={() => {
                if (replayingWelcome) navigate("/settings/about");
                else finishOnboarding();
              }}
              onClose={replayingWelcome ? () => navigate("/settings/about") : undefined}
            />
          </Suspense>
        </ErrorBoundary>
        <SignInHost />
        <PlansDialogHost />
      </>
    );
  }

  let shellRoute: { active: PageFrameActive; bare?: boolean; scrollKey?: string; element: ReactNode } | undefined;
  let fullRoute: ReactNode;
  if (project) {
    fullRoute = <Project name={decodeURIComponent(project[1]!)} paid={paid} />;
  } else if (settings) {
    fullRoute = <Settings section={isSettingsSection(settingsSection) || isPluginSection(settingsSection) ? settingsSection : undefined} detail={settings[2] ? decodeURIComponent(settings[2]) : undefined} />;
  } else if (path === "/projects") {
    shellRoute = { active: "projects", scrollKey: "projects", element: <Projects paid={paid} /> };
  } else if (path === "/community") {
    shellRoute = { active: "community", scrollKey: "community", element: <Community /> };
  } else if (communityCreator) {
    shellRoute = { active: "community", scrollKey: path, element: <CommunityCreator key={communityCreator[1]} id={decodeURIComponent(communityCreator[1]!)} /> };
  } else if (communityGame) {
    shellRoute = { active: "community", scrollKey: path, element: <CommunityGame key={communityGame[1]} id={decodeURIComponent(communityGame[1]!)} /> };
  } else if (path === "/skills" || path === "/skills/") {
    shellRoute = { active: "skills", scrollKey: "skills", element: <Skills /> };
  } else if (pluginPage) {
    const plugin = decodeURIComponent(pluginPage[1]!);
    const page = decodeURIComponent(pluginPage[2]!);
    shellRoute = { active: `plugin:${plugin}:${page}`, bare: true, element: <PluginPage key={path} plugin={plugin} page={page} /> };
  } else if (plugins) {
    shellRoute = { active: "plugins", scrollKey: "plugins", element: <Plugins selected={plugins[1] ? decodeURIComponent(plugins[1]) : undefined} /> };
  } else {
    shellRoute = { active: "home", bare: true, element: <Home /> };
  }

  return (
    <>
      <EngineConnectionBanner />
      <ErrorBoundary resetKey={path} className="error-boundary-page">
        {shellRoute ? (
          <PageFrame active={shellRoute.active} bare={shellRoute.bare} scrollKey={shellRoute.scrollKey} boundaryKey={path}>
            {shellRoute.element}
          </PageFrame>
        ) : (
          <Suspense fallback={<RouteFallback />}>
            {fullRoute}
          </Suspense>
        )}
      </ErrorBoundary>
      <SignInHost />
      <PlansDialogHost />
      <CommunityFaultsNotice enabled={Boolean(signedIn && !authPage && !shotPage)} path={path} />
      <UpdateLetter ready={host && choicesSync === "synced" && onboardingDone} />
      <WhatsNew ready={host && choicesSync === "synced" && onboardingDone} />
      <CommandMenuHost />
      <NewGameHost />
    </>
  );
}

function afterLogin(): string {
  const then = new URLSearchParams(location.search).get("then");
  return then && /^\/(?!\/)/.test(then) ? then : "/";
}
