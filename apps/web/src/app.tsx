// The routes: /login (from `omg open`), / (projects) and /p/<project>.
import { useEffect, useState, useSyncExternalStore } from "react";
import { engine } from "./engine.ts";
import { Login } from "./pages/login.tsx";
import { Projects } from "./pages/projects.tsx";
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

  useEffect(() => {
    if (path === "/login") return;
    // Any signed-in read tells whether the cookie is still good; the engine forgets it when it restarts.
    // Signed out answers with an error body instead of entries.
    engine.catalog().then(
      (catalog) => setSignedIn(Array.isArray(catalog.entries)),
      () => setSignedIn(false),
    );
  }, [path]);

  if (path === "/login") return <Login onDone={() => navigate("/")} />;
  if (signedIn === undefined) return null;
  if (!signedIn) return <SignedOut />;
  return <Projects />;
}
