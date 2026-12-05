// The routes: /login (from `omg open`), /pair (from `omg pair`), / (home), /projects, /p/<project>, /community, /plugins[/<name>] and /settings[/<section>].
import { useEffect, useState, useSyncExternalStore } from "react";
import { CommandMenuHost } from "./command-menu.tsx";
import { engine } from "./engine.ts";
import { SignInHost } from "./pages/account.tsx";
import { Login } from "./pages/login.tsx";
import { Home } from "./pages/home.tsx";
import { Pair } from "./pages/pair.tsx";
import { Project } from "./pages/project.tsx";
import { Plugins } from "./pages/plugins.tsx";
import { Projects } from "./pages/projects.tsx";
import { isSettingsSection, rememberOutsideSettings, Settings } from "./pages/settings.tsx";
import { Community } from "./pages/community.tsx";
import { SignedOut } from "./pages/signed-out.tsx";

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

export function App() {
  const path = usePath();
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);
  // Paid entries are the generators: their jobs show as "generating".
  const [paid, setPaid] = useState(new Set<string>());

  useEffect(() => {
    if (path === "/login" || path === "/pair") return;
    // Any signed-in read tells whether the cookie is still good; the engine forgets it when it restarts.
    // Signed out answers with an error body instead of entries.
    engine.catalog().then(
      (catalog) => {
        setSignedIn(Array.isArray(catalog.entries));
        if (Array.isArray(catalog.entries)) setPaid(new Set(catalog.entries.filter((entry) => entry.risk === "paid").map((entry) => entry.name)));
      },
      () => setSignedIn(false),
    );
  }, [path]);

  if (path === "/login") return <Login onDone={() => navigate("/")} />;
  if (path === "/pair") return <Pair onDone={() => navigate("/")} />;
  // Pages load their data while the check runs: waiting for it first costs a round trip, which a phone feels.
  if (signedIn === false) return <SignedOut />;
  const project = /^\/p\/([^/]+)\/?$/.exec(path);
  const plugins = /^\/plugins(?:\/([^/]+))?\/?$/.exec(path);
  const settings = /^\/settings(?:\/([^/]+))?\/?$/.exec(path);
  rememberOutsideSettings(path);
  return (
    <>
      {project ? (
        <Project key={project[1]} name={decodeURIComponent(project[1]!)} paid={paid} />
      ) : path === "/projects" ? (
        <Projects paid={paid} />
      ) : settings ? (
        <Settings section={isSettingsSection(settings[1]) ? settings[1] : undefined} />
      ) : path === "/community" ? (
        <Community />
      ) : plugins ? (
        <Plugins selected={plugins[1] ? decodeURIComponent(plugins[1]) : undefined} />
      ) : (
        <Home />
      )}
      <SignInHost />
      <CommandMenuHost />
    </>
  );
}
