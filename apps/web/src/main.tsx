import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { followAppearance } from "./appearance.ts";
import { language, onLanguage } from "./i18n.ts";
import { startPath } from "./preferences.ts";
import { ToastProvider, TooltipLayer } from "./ui/index.ts";
import "./ohmygame.css";
import "./next.css";

followAppearance();
// Opened at Home: the last project instead, when Settings › General asks for it (only as the page loads).
const start = location.pathname === "/" ? startPath() : undefined;
if (start) history.replaceState(null, "", start);

/** The page drawn again in the language picked, from the start: every text comes from `t` as it renders. */
function Localized() {
  const current = useSyncExternalStore(onLanguage, language);
  return <App key={current} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <Localized />
      <TooltipLayer />
    </ToastProvider>
  </StrictMode>,
);
