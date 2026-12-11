// Light or dark: the system's (as it changes), or one picked in Settings and kept for this computer's pages (choices.ts), and the palette of
// greys (OhMyGame's: neutral, warm, high contrast), and the chat's font (default or serif). index.html applies the kept choices before the first paint, so a
// page never flashes the other one; OhMyGame's tokens read data-appearance and data-palette. In the desktop shell the window's own title bar follows too.
import { keepChoice } from "./choices.ts";

export type AppearanceChoice = "system" | "light" | "dark";
export type Palette = "neutral" | "warm" | "contrast";
export const APP_ICONS = ["blue", "black"] as const;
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
const scheme = matchMedia("(prefers-color-scheme: dark)");

export function systemAppearance(): "light" | "dark" {
  return scheme.matches ? "dark" : "light";
}

export function onSystemAppearance(listener: () => void): () => void {
  scheme.addEventListener("change", listener);
  return () => scheme.removeEventListener("change", listener);
}

export function appearanceChoice(): AppearanceChoice {
  const kept = localStorage.getItem(KEY);
  return kept === "light" || kept === "dark" ? kept : "system";
}

export function paletteChoice(): Palette {
  const kept = localStorage.getItem(PALETTE_KEY);
  return kept === "warm" || kept === "contrast" ? kept : "neutral";
}

export function setPalette(palette: Palette): void {
  keepChoice(PALETTE_KEY, palette === "neutral" ? null : palette);
  applyPalette();
}

export const APP_ICON_FILL: Record<AppIcon, string> = { blue: "#2563EB", black: "#11151D" };
export const APP_ICON_BODY_PATH =
  "M94.436 59C103.87 59 113.072 61.9271 120.773 67.377L126.168 71.1953C130.359 74.1608 135.366 75.7529 140.499 75.7529C145.634 75.7529 150.641 74.161 154.831 71.1953L160.227 67.377C167.927 61.9271 177.129 59 186.562 59H193.146C197.491 59 201.88 59.2743 205.975 60.7266C231.589 69.8111 249.208 103.021 247.934 178.353C247.677 193.53 244.125 210.306 230.431 216.854C226.163 218.895 221.16 220.25 215.462 220.25C208.626 220.25 203.196 218.301 199.005 215.555C189.181 209.115 181.982 198.361 171.554 192.954C165.276 189.699 158.308 188 151.238 188H129.761C122.691 188 115.723 189.699 109.446 192.954C99.018 198.361 91.8189 209.113 81.9946 215.555C77.8039 218.301 72.3737 220.25 65.5366 220.25C59.8388 220.25 54.8353 218.895 50.5678 216.854C36.8732 210.306 33.3216 193.53 33.0649 178.353C31.7905 103.022 49.4091 69.8111 75.0229 60.7266C79.1179 59.2743 83.5071 59 87.852 59H94.436Z";

export function appIconChoice(): AppIcon {
  return localStorage.getItem(APP_ICON_KEY) === "black" ? "black" : "blue";
}

function tellShellAppIcon(icon: AppIcon): void {
  if (!inShell()) return;
  void shellInvoke("set_app_icon", { icon }).catch(() => {});
}

function applyAppIcon(): void {
  const icon = appIconChoice();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 280"><rect width="280" height="280" rx="64" fill="${APP_ICON_FILL[icon]}"/><path d="${APP_ICON_BODY_PATH}" fill="#fff"/><circle cx="94.223" cy="120.375" r="11.993" fill="#111318"/><rect x="182.758" y="100.219" width="11.892" height="36.785" rx="5.946" fill="#111318"/><rect x="170.312" y="112.665" width="36.784" height="11.892" rx="5.946" fill="#111318"/></svg>`;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.append(link);
  }
  link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function setAppIcon(icon: AppIcon): void {
  keepChoice(APP_ICON_KEY, icon === "blue" ? null : icon);
  applyAppIcon();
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
  const appearance = choice === "dark" || (choice === "system" && scheme.matches) ? "dark" : "light";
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
const shellInternals = (): ShellInternals | undefined => (window as { __TAURI_INTERNALS__?: ShellInternals }).__TAURI_INTERNALS__;

/** In the desktop shell, which the page can ask for what it allows (apps/desktop/capabilities/main.json). */
export const inShell = (): boolean => Boolean(shellInternals());

/** One of the shell's commands; `window: true` adds this window's label, which Tauri's own window commands take. */
export function shellInvoke(command: string, args: Record<string, unknown> = {}, window = false): Promise<unknown> {
  const internals = shellInternals();
  if (!internals) return Promise.reject(new Error("No desktop shell."));
  return internals.invoke(command, window ? { label: internals.metadata?.currentWindow?.label, ...args } : args);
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
  return localStorage.getItem(CHAT_FONT_KEY) === "serif" ? "serif" : "sans";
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
  const value = Number(localStorage.getItem(ZOOM_KEY));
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
  scheme.addEventListener("change", apply);
  addEventListener("omg-shell", () => {
    tellShell(appearanceChoice());
    applyZoomToShell(zoomChoice());
    tellShellAppIcon(appIconChoice());
  });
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
    else if (event.key === APP_ICON_KEY) {
      applyAppIcon();
      tellShellAppIcon(appIconChoice());
    } else if (event.key === CHAT_FONT_KEY) applyChatFont();
    else if (event.key === ZOOM_KEY) applyZoomToShell(zoomChoice());
  });
  apply();
  applyAppIcon();
  applyChatFont();
  if (inShell() && appIconChoice() !== "blue") tellShellAppIcon(appIconChoice());
  if (zoomChoice() !== 100) applyZoomToShell(zoomChoice());
}
