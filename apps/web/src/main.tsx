import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { ToastProvider, TooltipLayer } from "./ui/index.ts";
import "./styles.css";
import "./ohmygame.css";
import "./next.css";

// Follow the system's light or dark as it changes; OhMyGame's tokens read data-appearance.
const scheme = matchMedia("(prefers-color-scheme: dark)");
scheme.addEventListener("change", (event) => {
  document.documentElement.dataset.appearance = event.matches ? "dark" : "light";
  document.documentElement.classList.toggle("dark", event.matches);
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <App />
      <TooltipLayer />
    </ToastProvider>
  </StrictMode>,
);
