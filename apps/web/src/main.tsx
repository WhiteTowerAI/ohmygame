import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import "./styles.css";

// Follow the system's light or dark as it changes.
const scheme = matchMedia("(prefers-color-scheme: dark)");
scheme.addEventListener("change", (event) => document.documentElement.classList.toggle("dark", event.matches));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
