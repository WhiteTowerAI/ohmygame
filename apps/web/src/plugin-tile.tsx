// Unified plugin mark across Discover, Installed, Mine, project rails, Dock tabs, `+` panel pickers, main sidebar,
// `@` mentions, and command menus: renders the plugin's custom icon image when available, or a deterministic colored
// initial monogram hashed from its canonical plugin slug so every surface shows the same hue and glyph.
import { type CSSProperties, useEffect, useState } from "react";

const HUES = ["doc", "image", "video", "audio", "model", "code", "data"] as const;

export type PluginTileSize = "xs" | "sidebar" | "sm" | "rail" | "md" | "lg";
export type PluginIconFit = "full" | "inset" | "mark";

export const TILE_IMAGE_PIXELS: Record<PluginTileSize, number> = {
  xs: 16,
  sidebar: 18,
  sm: 20,
  rail: 22,
  md: 24,
  lg: 40,
};

export const TILE_FONT_PIXELS: Record<PluginTileSize, number> = {
  xs: 10,
  sidebar: 11,
  sm: 12,
  rail: 14,
  md: 15,
  lg: 25,
};

export const tileSizeClass = (size: PluginTileSize): string =>
  size === "lg" ? " plugin-tile-large" : size === "md" ? "" : ` plugin-tile-${size}`;

/** Deterministic colored initial monogram shared by PluginTile and SkillTile, keyed by canonical slug. */
export function MonogramFace({
  slug,
  name,
  size = "md",
  fallback = "P",
}: {
  slug?: string;
  name: string;
  size?: PluginTileSize;
  fallback?: string;
}) {
  const key = (slug ?? name).trim().toLowerCase() || fallback.toLowerCase();
  let hash = 0;
  for (const character of key) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  const trimmed = name.trim();
  const initial = (trimmed ? [...trimmed][0] : slug?.trim()?.[0] ?? fallback)!.toUpperCase();
  return (
    <span
      className="plugin-monogram"
      style={
        {
          "--monogram-hue": `var(--hue-${HUES[hash % HUES.length]})`,
          fontSize: TILE_FONT_PIXELS[size],
        } as CSSProperties
      }
    >
      {initial}
    </span>
  );
}

const iconFitCache = new Map<string, PluginIconFit>();

/** Classifies whether an inline SVG icon already draws a full-bleed or inset tile so tiles avoid double-boxing. */
export function classifyPluginIcon(icon: string | undefined): PluginIconFit {
  if (!icon) return "mark";
  const cached = iconFitCache.get(icon);
  if (cached) return cached;
  let fit: PluginIconFit = "mark";
  if (icon.startsWith("data:image/svg+xml")) {
    try {
      const comma = icon.indexOf(",");
      if (comma > 0) {
        const meta = icon.slice(0, comma);
        const payload = icon.slice(comma + 1);
        const svg = meta.includes(";base64") ? atob(payload) : decodeURIComponent(payload);
        if (/<rect\b[^>]*(?:width=["'](?:24|48|64|100%)["'])/i.test(svg)) fit = "full";
        else if (/<rect\b[^>]*rx=/i.test(svg)) fit = "inset";
      }
    } catch {
      fit = "mark";
    }
  }
  if (iconFitCache.size > 200) iconFitCache.clear();
  iconFitCache.set(icon, fit);
  return fit;
}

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

  const showImage = Boolean(icon && failed !== icon);
  const fit = showImage ? classifyPluginIcon(icon) : undefined;
  const pixels = TILE_IMAGE_PIXELS[size];

  return (
    <span className={`plugin-tile${tileSizeClass(size)}${showImage ? " has-icon" : ""}`} data-icon-fit={fit} aria-hidden="true">
      {showImage ? (
        <img className="plugin-icon-image" src={icon} width={pixels} height={pixels} alt="" draggable={false} onError={() => setFailed(icon)} />
      ) : (
        <MonogramFace slug={slug} name={name} size={size} fallback="P" />
      )}
    </span>
  );
}
