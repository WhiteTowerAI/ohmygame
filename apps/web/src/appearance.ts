// Light or dark: the system's (as it changes), or one picked in Settings and kept for this computer's pages (choices.ts), and the palette of
// greys (OhMyGame's: neutral, warm, high contrast), and the chat's font (default or serif). index.html applies the kept choices before the first paint, so a
// page never flashes the other one; OhMyGame's tokens read data-appearance and data-palette. In the desktop shell the window's own title bar follows too.
import { keepChoice, readChoice } from "./choices.ts";

export type AppearanceChoice = "system" | "light" | "dark";
export type Palette = "neutral" | "warm" | "contrast";
export const APP_ICONS = ["black", "blue"] as const;
export type AppIcon = (typeof APP_ICONS)[number];
/** The chat's messages in the page's font or a serif (OhMyGame's tokens read data-chat-font). */
export type ChatFont = "sans" | "serif";

/** Also read by index.html's first script. */
const KEY = "omg.appearance";
const PALETTE_KEY = "omg.palette";
const APP_ICON_KEY = "omg.appIcon";
const CHAT_FONT_KEY = "omg.chatFont";
const ZOOM_KEY = "omg.zoom";
export const ZOOMS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300] as const;
const scheme = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;

export function systemAppearance(): "light" | "dark" {
  return scheme?.matches ? "dark" : "light";
}

export function onSystemAppearance(listener: () => void): () => void {
  scheme?.addEventListener("change", listener);
  return () => scheme?.removeEventListener("change", listener);
}

export function appearanceChoice(): AppearanceChoice {
  const kept = readChoice(KEY);
  return kept === "light" || kept === "dark" ? kept : "system";
}

export function paletteChoice(): Palette {
  const kept = readChoice(PALETTE_KEY);
  return kept === "warm" || kept === "contrast" ? kept : "neutral";
}

export function setPalette(palette: Palette): void {
  keepChoice(PALETTE_KEY, palette === "neutral" ? null : palette);
  applyPalette();
}

export function appIconChoice(): AppIcon {
  return readChoice(APP_ICON_KEY) === "blue" ? "blue" : "black";
}

function tellShellAppIcon(icon: AppIcon): void {
  if (!inShell()) return;
  void shellInvoke("set_app_icon", { icon }).catch(() => {});
}

export function setAppIcon(icon: AppIcon): void {
  keepChoice(APP_ICON_KEY, icon === "black" ? null : icon);
  tellShellAppIcon(icon);
}

function applyPalette(): void {
  const palette = paletteChoice();
  if (palette === "neutral") delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = palette;
}

/** The page drawn in `dark` or not, at once: no colour fades through the switch. */
function apply(): void {
  const choice = appearanceChoice();
  const appearance = choice === "dark" || (choice === "system" && Boolean(scheme?.matches)) ? "dark" : "light";
  const root = document.documentElement;
  if (root.dataset.appearance !== appearance) {
    const still = document.createElement("style");
    still.textContent = "*,*::before,*::after{transition:none!important}";
    document.head.append(still);
    root.dataset.appearance = appearance;
    // Once the new colours are computed, transitions are back.
    void getComputedStyle(root).color;
    requestAnimationFrame(() => still.remove());
  }
}

/** In the desktop shell on macOS the window has no title bar of its own: the page's top row is it, as OhMyGame's
 * (apps/desktop marks the page desktop-macos before it draws; the rules are OhMyGame's, copied). */
export const macWindow = (): boolean => document.documentElement.classList.contains("desktop-macos");

/** On Windows neither, as OhMyGame's: the page draws the window's controls at its top right (WindowControls). */
export const windowsWindow = (): boolean => document.documentElement.classList.contains("desktop-windows");

/** The page's top row is the window's title bar: it drags the window (data-tauri-drag-region). */
export const framelessWindow = (): boolean => macWindow() || windowsWindow();

interface ShellInternals {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  metadata?: { currentWindow?: { label?: string } };
}
const shellInternals = (): ShellInternals | undefined => (typeof window !== "undefined" ? (window as { __TAURI_INTERNALS__?: ShellInternals }).__TAURI_INTERNALS__ : undefined);

/** In the desktop shell, which the page can ask for what it allows (apps/desktop/capabilities/main.json). */
export const inShell = (): boolean => Boolean(shellInternals());

/** One of the shell's commands; `window: true` adds this window's label, which Tauri's own window commands take. */
export function shellInvoke(command: string, args: Record<string, unknown> = {}, window = false): Promise<unknown> {
  const internals = shellInternals();
  if (!internals) return Promise.reject(new Error("No desktop shell."));
  return internals.invoke(command, window ? { label: internals.metadata?.currentWindow?.label, ...args } : args);
}

/** Keeps the desktop shell's native application menu in the page's active language. */
export function tellShellLanguage(language: string): void {
  if (!inShell()) return;
  void shellInvoke("set_menu_language", { language }).catch(() => {});
}

/** The desktop shell matches the chosen mode, including following the OS in system mode. */
function tellShell(choice: AppearanceChoice): void {
  if (!inShell()) return;
  void shellInvoke("set_appearance", { appearance: choice }).catch(() => {});
}

export function setAppearance(choice: AppearanceChoice): void {
  keepChoice(KEY, choice === "system" ? null : choice);
  apply();
  tellShell(choice);
}

export function chatFontChoice(): ChatFont {
  return readChoice(CHAT_FONT_KEY) === "serif" ? "serif" : "sans";
}

export function setChatFont(font: ChatFont): void {
  keepChoice(CHAT_FONT_KEY, font === "sans" ? null : font);
  applyChatFont();
}

function applyChatFont(): void {
  if (chatFontChoice() === "serif") document.documentElement.dataset.chatFont = "serif";
  else delete document.documentElement.dataset.chatFont;
}

export function zoomChoice(): number {
  const value = Number(readChoice(ZOOM_KEY));
  return (ZOOMS as readonly number[]).includes(value) ? value : 100;
}

function applyZoomToShell(percent: number): void {
  if (!inShell()) return;
  void shellInvoke("set_zoom", { percent }).catch(() => {});
}

export function setZoom(percent: number): void {
  const step = ZOOMS.reduce((best, each) => (Math.abs(each - percent) < Math.abs(best - percent) ? each : best), 100);
  keepChoice(ZOOM_KEY, step === 100 ? null : String(step));
  applyZoomToShell(step);
}

/** Follows the system while that's the choice, and the shell once it says it's there. */
export function followAppearance(): void {
  scheme?.addEventListener("change", apply);
  const tell = () => {
    tellShell(appearanceChoice());
    applyZoomToShell(zoomChoice());
    tellShellAppIcon(appIconChoice());
  };
  // On Linux WebKitGTK can finish the load before this module runs: the shell has then already said so.
  if (document.documentElement.dataset.shell) tell();
  addEventListener("omg-shell", tell);
  // Desktop menu zoom shortcuts (Cmd+/Cmd-/Cmd+0) notify the page so the setting persists and UI stays in sync.
  addEventListener("omg-zoom", (event) => {
    const percent = (event as CustomEvent<{ percent?: number }>).detail?.percent;
    if (typeof percent === "number" && (ZOOMS as readonly number[]).includes(percent) && percent !== zoomChoice()) {
      keepChoice(ZOOM_KEY, percent === 100 ? null : String(percent));
    }
  });
  // Windows: match shifted Ctrl++ / Ctrl+_ and numpad +/-/0 alongside the hidden View menu accelerators.
  addEventListener("keydown", (event) => {
    if (!windowsWindow() || !event.ctrlKey || event.metaKey || event.altKey) return;
    const now = zoomChoice();
    if (event.key === "+" || event.code === "NumpadAdd") {
      event.preventDefault();
      setZoom(ZOOMS.find((step) => step > now) ?? now);
    } else if (event.key === "_" || event.code === "NumpadSubtract") {
      event.preventDefault();
      setZoom([...ZOOMS].reverse().find((step) => step < now) ?? now);
    } else if (event.code === "Numpad0") {
      event.preventDefault();
      setZoom(100);
    }
  });
  // Another tab of the page changed it.
  addEventListener("storage", (event) => {
    if (event.key === KEY) {
      apply();
      tellShell(appearanceChoice());
    } else if (event.key === PALETTE_KEY) applyPalette();
    else if (event.key === APP_ICON_KEY) tellShellAppIcon(appIconChoice());
    else if (event.key === CHAT_FONT_KEY) applyChatFont();
    else if (event.key === ZOOM_KEY) applyZoomToShell(zoomChoice());
  });
  addEventListener("popstate", () => {
    apply();
    applyPalette();
  });
  apply();
  applyChatFont();
  if (inShell() && appIconChoice() !== "black") tellShellAppIcon(appIconChoice());
  if (zoomChoice() !== 100) applyZoomToShell(zoomChoice());
}
