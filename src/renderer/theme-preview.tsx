import type { CSSProperties } from "react";
import { pluginThemeValues, type Palette } from "./appearance.js";
import type { PluginTheme } from "../shared/plugins.js";
import "./theme-preview.css";

/**
 * A small drawing of the app in one theme: sidebar, sheet, a line of text and
 * a button. It carries its own data-appearance and data-palette, so the tokens
 * give it that theme's colours inside a window of another. A plugin's theme
 * brings its own values.
 */
export function ThemePreview({ appearance, palette, theme }: { appearance: "light" | "dark"; palette: Palette; theme?: PluginTheme }) {
  const style = theme ? Object.fromEntries(pluginThemeValues(theme, appearance)) as CSSProperties : undefined;
  return (
    <span className="theme-preview" data-appearance={appearance} data-palette={palette} style={style} aria-hidden="true">
      <span className="theme-preview-rail"><i /><i /><i /></span>
      <span className="theme-preview-sheet"><i /><i /><b /></span>
    </span>
  );
}

/** Following the system: the light preview, with the dark one over its right half. */
export function SystemThemePreview({ palette, theme }: { palette: Palette; theme?: PluginTheme }) {
  return (
    <span className="theme-preview-split" aria-hidden="true">
      <ThemePreview appearance="light" palette={palette} theme={theme} />
      <ThemePreview appearance="dark" palette={palette} theme={theme} />
    </span>
  );
}
