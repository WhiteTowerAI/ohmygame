// OhMyGame's theme preview (theme-preview.tsx): a small drawing of the app in one theme, sidebar, sheet, a line of
// text and a button. It carries its own data-appearance and data-palette, so the tokens give it that theme's colours
// inside a page of another.
import type { Palette } from "../appearance.ts";

export function ThemePreview({ appearance, palette }: { appearance: "light" | "dark"; palette: Palette }) {
  return (
    <span className="theme-preview" data-appearance={appearance} data-palette={palette} aria-hidden="true">
      <span className="theme-preview-rail">
        <i />
        <i />
        <i />
      </span>
      <span className="theme-preview-sheet">
        <i />
        <i />
        <b />
      </span>
    </span>
  );
}

/** Following the system: the light preview, with the dark one over its right half. */
export function SystemThemePreview({ palette }: { palette: Palette }) {
  return (
    <span className="theme-preview-split" aria-hidden="true">
      <ThemePreview appearance="light" palette={palette} />
      <ThemePreview appearance="dark" palette={palette} />
    </span>
  );
}
