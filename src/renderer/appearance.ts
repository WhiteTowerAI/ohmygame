import { THEME_TOKENS } from "../shared/plugin-manifest.js";
import type { PluginTheme } from "../shared/plugins.js";

export type Appearance = "system" | "light" | "dark";
type ResolvedAppearance = Exclude<Appearance, "system">;

const APPEARANCE_STORAGE_KEY = "ohmygame:appearance";
const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";
let stopWatchingSystemAppearance: (() => void) | undefined;

export function readAppearance(): Appearance {
  const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
  return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
}

export function setAppearance(appearance: Appearance): void {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
  applyAppearance(appearance);
}

/**
 * Applies the appearance to this page and, unless `desktop` is false, tells the
 * desktop app, which themes its windows to match.
 */
export function applyAppearance(appearance: Appearance, { desktop = true }: { desktop?: boolean } = {}): void {
  stopWatchingSystemAppearance?.();
  stopWatchingSystemAppearance = undefined;

  const root = document.documentElement;
  if (desktop) void window.ohMyGameDesktop?.setAppearance(appearance).catch(() => undefined);
  const apply = () => { root.dataset.appearance = resolveAppearance(appearance); };
  apply();

  if (appearance !== "system") return;
  const media = window.matchMedia(SYSTEM_DARK_QUERY);
  const onChange = () => apply();
  media.addEventListener("change", onChange);
  stopWatchingSystemAppearance = () => media.removeEventListener("change", onChange);
}

function resolveAppearance(appearance: Appearance): ResolvedAppearance {
  if (appearance !== "system") return appearance;
  return window.matchMedia(SYSTEM_DARK_QUERY).matches ? "dark" : "light";
}

// The grey ramp and the chat's reading font (Settings → Appearance). Both are
// read by the ui tokens: data-palette swaps the greys, data-chat-font the font.
export type Palette = "neutral" | "warm" | "contrast";
export type ChatFont = "sans" | "serif";

const PALETTE_STORAGE_KEY = "ohmygame:palette";
const CHAT_FONT_STORAGE_KEY = "ohmygame:chat-font";

export function readPalette(): Palette {
  const stored = readStored(PALETTE_STORAGE_KEY);
  return stored === "warm" || stored === "contrast" ? stored : "neutral";
}

export function setPalette(palette: Palette): void {
  writeStored(PALETTE_STORAGE_KEY, palette === "neutral" ? undefined : palette);
  applyPalette(palette);
  // A palette takes the place of a plugin's theme.
  writeStored(PLUGIN_THEME_STORAGE_KEY, undefined);
  applyPluginTheme(undefined);
}

// A plugin's theme, chosen in place of a palette: its values over the neutral
// greys, for the appearances it has values for. They are kept with the choice,
// so the theme applies at launch before the app reaches the daemon.
const PLUGIN_THEME_STORAGE_KEY = "ohmygame:plugin-theme";
const PLUGIN_THEME_STYLE_ID = "ohmygame-plugin-theme";

export function readPluginTheme(): PluginTheme | undefined {
  try {
    const value = JSON.parse(readStored(PLUGIN_THEME_STORAGE_KEY) ?? "null") as unknown;
    return value && typeof value === "object" && typeof (value as PluginTheme).id === "string" ? value as PluginTheme : undefined;
  } catch {
    return undefined;
  }
}

/** Chooses a plugin's theme, or none, in place of a palette. */
export function setPluginTheme(theme: PluginTheme | undefined): void {
  writeStored(PALETTE_STORAGE_KEY, undefined);
  applyPalette("neutral");
  writeStored(PLUGIN_THEME_STORAGE_KEY, theme ? JSON.stringify(theme) : undefined);
  applyPluginTheme(theme);
}

/** The theme's values for one appearance that name a theme token. */
export function pluginThemeValues(theme: Pick<PluginTheme, "dark" | "light">, appearance: "dark" | "light"): Array<[string, string]> {
  const tokens = new Set<string>(THEME_TOKENS);
  return Object.entries(theme[appearance] ?? {}).filter(([token, value]) => tokens.has(token) && typeof value === "string");
}

export function applyPluginTheme(theme: PluginTheme | undefined): void {
  document.getElementById(PLUGIN_THEME_STYLE_ID)?.remove();
  if (!theme) return;
  const style = document.createElement("style");
  style.id = PLUGIN_THEME_STYLE_ID;
  document.head.append(style);
  const sheet = style.sheet;
  if (!sheet) return;
  for (const appearance of ["dark", "light"] as const) {
    const values = pluginThemeValues(theme, appearance);
    if (!values.length) continue;
    // Set one by one: a value the browser can't read is dropped, and none can reach past its rule.
    // The code view sets its own syntax colours, so the theme's are set there too.
    const rule = sheet.cssRules[sheet.insertRule(`:root[data-appearance="${appearance}"], :root[data-appearance="${appearance}"] .workspace-code {}`, sheet.cssRules.length)] as CSSStyleRule;
    for (const [token, value] of values) rule.style.setProperty(token, value);
  }
}

/**
 * Keeps the chosen plugin theme to what its plugin now offers: its newest
 * values. A theme its plugin no longer offers stops showing, but stays chosen
 * unless that plugin is `ended`, turned off or removed by the person: safe
 * mode and a plugin that fails to load offer nothing for a while.
 */
export async function syncPluginTheme(load: () => Promise<PluginTheme[]>, ended?: string): Promise<void> {
  const current = readPluginTheme();
  if (!current) return;
  const themes = await load().catch(() => undefined);
  // The person may have chosen something else meanwhile.
  if (!themes || JSON.stringify(readPluginTheme()) !== JSON.stringify(current)) return;
  const now = themes.find((theme) => theme.id === current.id);
  if (now && JSON.stringify(now) !== JSON.stringify(current)) setPluginTheme(now);
  else if (!now && current.plugin === ended) setPluginTheme(undefined);
  else applyPluginTheme(now);
}

export function applyPalette(palette: Palette): void {
  if (palette === "neutral") delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = palette;
}

export function readChatFont(): ChatFont {
  return readStored(CHAT_FONT_STORAGE_KEY) === "serif" ? "serif" : "sans";
}

export function setChatFont(font: ChatFont): void {
  writeStored(CHAT_FONT_STORAGE_KEY, font === "sans" ? undefined : font);
  applyChatFont(font);
}

export function applyChatFont(font: ChatFont): void {
  if (font === "sans") delete document.documentElement.dataset.chatFont;
  else document.documentElement.dataset.chatFont = font;
}

// The desktop window's zoom. View › Zoom In and Zoom Out change it too, so the
// zoom it has is kept whichever way it was set, and set again at launch.
export const ZOOM_LEVELS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;
const ZOOM_STORAGE_KEY = "ohmygame:zoom";

function storedZoom(): number {
  const stored = Number(readStored(ZOOM_STORAGE_KEY) ?? 1);
  return Number.isFinite(stored) && stored >= 0.5 && stored <= 3 ? stored : 1;
}

const roundZoom = (factor: number): number => Math.round(factor * 1000) / 1000;

function keepZoom(factor: number): void {
  if (factor !== storedZoom()) writeStored(ZOOM_STORAGE_KEY, factor === 1 ? undefined : String(factor));
}

/** The window's zoom now, or undefined outside the desktop app. */
export function readZoom(): number | undefined {
  const zoom = window.ohMyGameDesktop?.zoom;
  return zoom ? roundZoom(zoom.get()) : undefined;
}

export function setZoom(factor: number): void {
  keepZoom(factor);
  window.ohMyGameDesktop?.zoom?.set(factor);
}

/** Sets the kept zoom at launch, then keeps whatever the menu changes it to. */
export function restoreZoom(): void {
  const zoom = window.ohMyGameDesktop?.zoom;
  if (!zoom) return;
  const stored = storedZoom();
  if (stored !== 1) zoom.set(stored);
  // A zoom change resizes the page's viewport.
  window.addEventListener("resize", () => keepZoom(roundZoom(zoom.get())));
}

function readStored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStored(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private windows may refuse storage; the choice still applies until reload.
  }
}
