import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { followAppearance } from "./appearance.ts";
import { Christmas2026 } from "./christmas.tsx";
import { installChunkRecovery } from "./chunk-recovery.ts";
import { onResync } from "./engine.ts";
import { ErrorBoundary } from "./error-boundary.tsx";
import { initLanguage, language, onLanguage } from "./i18n.ts";
import { preflightLogin } from "./pages/login.tsx";
import { startPath } from "./preferences.ts";
import { OpenExternalFailureListener, WindowControls } from "./shell.tsx";
import { ToastProvider, TooltipLayer, watchFocusModality } from "./ui/index.ts";
import "./ohmygame.css";
import "./app.css";

followAppearance();
watchFocusModality();
// Opened at Home: the last project instead, when Settings › General asks for it (only as the page loads,
// unless an explicit `/?home=1` query asked for a fresh Home window).
const homeRequested = location.pathname === "/" && new URLSearchParams(location.search).has("home");
if (homeRequested) {
  history.replaceState(null, "", "/");
} else {
  const start = location.pathname === "/" ? startPath() : undefined;
  if (start) history.replaceState(null, "", start);
}

let resynced = 0;
const onResynced = (changed: () => void) =>
  onResync(() => {
    resynced++;
    changed();
  });

/** The page drawn again in the language picked, from the start: every text comes from `t` as it renders. And again
 * when the engine's state has to be read again (it restarted while the page was open): each part loads afresh. */
function Localized() {
  const current = useSyncExternalStore(onLanguage, language);
  const epoch = useSyncExternalStore(onResynced, () => resynced);
  return (
    <ErrorBoundary resetKey={`${current}:${epoch}`} className="error-boundary-page">
      <App key={`${current}:${epoch}`} />
      <WindowControls key={current} />
    </ErrorBoundary>
  );
}

// Start redeeming `/login#<code>` in parallel with fetching the active locale chunk so cold sign-in avoids a serial round trip.
const loginFlight = location.pathname === "/login" ? preflightLogin() : undefined;
if (loginFlight) void loginFlight.finally(() => installChunkRecovery());
else installChunkRecovery();

void initLanguage().finally(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ToastProvider>
        <Christmas2026>
          <Localized />
        </Christmas2026>
        <OpenExternalFailureListener />
        <TooltipLayer />
      </ToastProvider>
    </StrictMode>,
  );
});
