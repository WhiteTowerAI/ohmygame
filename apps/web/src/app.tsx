// The routes: /login (from `omg open`), /pair (from `omg device pair`), / (home), /projects, /p/<project>, /community[/<game> | /creators/<maker>],
// /skills, /plugins[/<name>], /plugin/<name>/<page> (a plugin's whole page) and /settings[/<section>] (/settings/providers/<id> a provider's page, /settings/agents/<name> an agent's; a plugin's section is
// plugin:<name>:<page>). /shot/plugin/<name>/<page>[?root=<project>] is one plugin page alone, for `omg plugin shot`.
import { useEffect, useState, useSyncExternalStore } from "react";
import { CommandMenuHost } from "./command-menu.tsx";
import { NewGameHost } from "./pages/new-game.tsx";
import { engine, isLocal, onNewEvents, onResync, onUnauthorized, projectClient } from "./engine.ts";
import { SignInHost } from "./pages/account.tsx";
import { EngineConnectionBanner } from "./pages/parts.tsx";
import { Login } from "./pages/login.tsx";
import { Home } from "./pages/home.tsx";
import { Pair } from "./pages/pair.tsx";
import { Project } from "./pages/project.tsx";
import { PluginPage } from "./pages/plugin-page.tsx";
import { PluginPanel } from "./pages/plugin-panel.tsx";
import { Plugins } from "./pages/plugins.tsx";
import { Skills } from "./pages/skills.tsx";
import { Projects } from "./pages/projects.tsx";
import { isPluginSection, isSettingsSection, rememberOutsideSettings, Settings } from "./pages/settings.tsx";
import { Community, CommunityCreator, CommunityGame } from "./pages/community.tsx";
import { watchRuns } from "./run-alerts.ts";
import { SignedOut } from "./pages/signed-out.tsx";
import { Onboarding } from "./pages/onboarding.tsx";
import { followChoices, keepChoice, keepChoicesHere, readChoice } from "./choices.ts";
import { capturePageview, watchTelemetry } from "./telemetry.ts";
import { LETTER, LETTER_KEY, UpdateLetter } from "./update-letter.tsx";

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
  const [onboardingDone, setOnboardingDone] = useState(readOnboardingDone);
  const [choicesReady, setChoicesReady] = useState(() => !isLocal() || readOnboardingDone());
  // The engine's choices are in: what this page read before may be another window's old copy.
  const [choicesSettled, setChoicesSettled] = useState(false);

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
  // This computer's choices, kept by the engine for all its pages; a phone keeps its own.
  // Headless `omg plugin shot` pages skip synced user choices so Playwright's colorScheme and locale stay authoritative.
  useEffect(() => {
    if (shotPage || !isLocal()) {
      keepChoicesHere();
      setChoicesReady(true);
      return;
    }
    if (!signedIn) return;
    return followChoices(onNewEvents, () => {
      setOnboardingDone(readOnboardingDone());
      setChoicesReady(true);
      setChoicesSettled(true);
    });
  }, [signedIn, shotPage]);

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
    keepChoice(ONBOARDING_KEY, "done");
    setOnboardingDone(true);
    if (path === "/welcome") navigate("/");
  };

  // ?then=/p/<project> goes on to a page of this site once signed in (the desktop shell's OMG_DESKTOP_DEV_URL).
  if (path === "/login") return <Login onDone={() => navigate(afterLogin())} />;
  if (path === "/pair") return <Pair onDone={() => navigate("/")} />;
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
    const root = new URLSearchParams(location.search).get("root");
    return (
      <main className="plugin-shot-page">
        <PluginPanel client={root ? projectClient(root) : engine} {...(root ? { root } : {})} plugin={decodeURIComponent(shot[1]!)} page={decodeURIComponent(shot[2]!)} trackPresence={false} />
      </main>
    );
  }
  const settingsSection = settings?.[1] && decodeURIComponent(settings[1]);
  rememberOutsideSettings(path);
  const replayingWelcome = path === "/welcome" && new URLSearchParams(location.search).get("replay") === "1";
  // Wait for auth and engine UI choices before painting Home on a first local visit so Home doesn't flash before Onboarding.
  if (isLocal() && path === "/" && !onboardingDone && (signedIn !== true || !choicesReady)) return <EngineConnectionBanner />;
  const showOnboarding = isLocal() && (path === "/welcome" || (signedIn === true && choicesReady && path === "/" && !onboardingDone));
  if (showOnboarding) {
    return (
      <>
        <EngineConnectionBanner />
        <Onboarding
          replaying={replayingWelcome}
          onFinish={() => {
            if (replayingWelcome) navigate("/settings/about");
            else finishOnboarding();
          }}
          onClose={replayingWelcome ? () => navigate("/settings/about") : undefined}
        />
        <SignInHost />
      </>
    );
  }
  return (
    <>
      <EngineConnectionBanner />
      {project ? (
        <Project key={project[1]} name={decodeURIComponent(project[1]!)} paid={paid} />
      ) : path === "/projects" ? (
        <Projects paid={paid} />
      ) : settings ? (
        <Settings section={isSettingsSection(settingsSection) || isPluginSection(settingsSection) ? settingsSection : undefined} detail={settings[2] ? decodeURIComponent(settings[2]) : undefined} />
      ) : path === "/community" ? (
        <Community />
      ) : communityCreator ? (
        <CommunityCreator key={communityCreator[1]} id={decodeURIComponent(communityCreator[1]!)} />
      ) : communityGame ? (
        <CommunityGame key={communityGame[1]} id={decodeURIComponent(communityGame[1]!)} />
      ) : path === "/skills" || path === "/skills/" ? (
        <Skills />
      ) : pluginPage ? (
        <PluginPage key={path} plugin={decodeURIComponent(pluginPage[1]!)} page={decodeURIComponent(pluginPage[2]!)} />
      ) : plugins ? (
        <Plugins selected={plugins[1] ? decodeURIComponent(plugins[1]) : undefined} />
      ) : (
        <Home />
      )}
      <SignInHost />
      <UpdateLetter ready={isLocal() && choicesSettled && onboardingDone} />
      <CommandMenuHost />
      <NewGameHost />
    </>
  );
}

function afterLogin(): string {
  const then = new URLSearchParams(location.search).get("then");
  return then && /^\/(?!\/)/.test(then) ? then : "/";
}
