// Unified plugin mark across Discover, Installed, Mine, project rails, Dock tabs, `+` panel pickers, main sidebar,
// `@` mentions, and command menus: renders the plugin's custom icon image when available, or a deterministic colored
// initial monogram hashed from its canonical plugin slug so every surface shows the same hue and glyph.
import { type CSSProperties, useEffect, useState } from "react";

const HUES = ["doc", "image", "video", "audio", "model", "code", "data"] as const;

export type PluginTileSize = "xs" | "sm" | "rail" | "md" | "lg";

const IMAGE_PIXELS: Record<PluginTileSize, number> = {
  xs: 16,
  sm: 20,
  rail: 22,
  md: 24,
  lg: 40,
};

const FONT_PIXELS: Record<PluginTileSize, number> = {
  xs: 10,
  sm: 12,
  rail: 14,
  md: 15,
  lg: 25,
};

export function PluginTile({
  name,
  slug,
  icon,
  size = "md",
}: {
  name: string;
  /** Canonical plugin identifier used to keep monogram hues identical across localized titles and page tabs. */
  slug?: string;
  icon?: string;
  size?: PluginTileSize;
}) {
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    setFailed(undefined);
  }, [icon]);

  const key = (slug ?? name).trim().toLowerCase() || "plugin";
  let hash = 0;
  for (const character of key) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  const initial = (name.trim()[0] ?? slug?.trim()[0] ?? "P").toUpperCase();
  const showImage = Boolean(icon && failed !== icon);
  const pixels = IMAGE_PIXELS[size];
  const sizeClass = size === "lg" ? " plugin-tile-large" : size === "md" ? "" : ` plugin-tile-${size}`;

  return (
    <span className={`plugin-tile${sizeClass}${showImage ? " has-icon" : ""}`} aria-hidden="true">
      {showImage ? (
        <img className="plugin-icon-image" src={icon} width={pixels} height={pixels} alt="" draggable={false} onError={() => setFailed(icon)} />
      ) : (
        <span
          className="plugin-monogram"
          style={
            {
              "--monogram-hue": `var(--hue-${HUES[hash % HUES.length]})`,
              fontSize: FONT_PIXELS[size],
            } as CSSProperties
          }
        >
          {initial}
        </span>
      )}
    </span>
  );
}
