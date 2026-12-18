import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { ErrorBoundary } from "./error-boundary.tsx";
import { onResync } from "./engine.ts";
import { followAppearance } from "./appearance.ts";
import { language, onLanguage } from "./i18n.ts";
import { startPath } from "./preferences.ts";
import { ToastProvider, TooltipLayer, watchFocusModality } from "./ui/index.ts";
import { WindowControls } from "./shell.tsx";
import "./ohmygame.css";
import "./app.css";

followAppearance();
watchFocusModality();
// Opened at Home: the last project instead, when Settings › General asks for it (only as the page loads).
const start = location.pathname === "/" ? startPath() : undefined;
if (start) history.replaceState(null, "", start);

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
    <>
      <App key={`${current}:${epoch}`} />
      <WindowControls key={current} />
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <ErrorBoundary>
        <Localized />
      </ErrorBoundary>
      <TooltipLayer />
    </ToastProvider>
  </StrictMode>,
);
