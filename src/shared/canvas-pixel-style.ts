export const GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS = `Pixel art style: native low-resolution 2D game pixel art built from uniform square pixels, deliberate pixel clusters, stepped contours, readable silhouettes, and crisp hard-edged shading (no smooth illustration, 3D, vector curves, gradients, blur, or anti-aliasing).

Reference rule: use references for subject identity, silhouette, proportions, and primary colors only. Rebuild rendering on the selected logical pixel grid even when the reference is already pixel art — do not inherit the reference's pixel density, shading complexity, or fine texture. Maintain consistent pixel scale, palette, and simplified features across views, close-ups, and frames.`;

// compat: since beta.5.11, remove from beta.7 and 2026-12-24. Canvases from
// before then may store one of three pixel densities on image and group nodes.
// It preserves the palette expectations of earlier templates.
export const PIXEL_ART_LEVELS = ["coarse", "classic", "detailed"] as const;
export type PixelArtLevel = (typeof PIXEL_ART_LEVELS)[number];
type PixelArtAssetType =
  | "character"
  | "creature"
  | "environment"
  | "terrain"
  | "object"
  | "effect"
  | "animation"
  | "subject";
type PixelArtGrid = {
  columns: number;
  rows: number;
  unit: "frame" | "panel" | "tile" | "sprite" | "view";
};

/** The most colours one pixel-art output uses, besides its background. */
export const PIXEL_ART_COLORS = 16;

export const legacyPixelArtColors: Record<PixelArtLevel, number> = {
  coarse: 8,
  classic: PIXEL_ART_COLORS,
  detailed: 48,
};

/** Pixel art uses one grid: logical sizes in pixels and the colour budget. */
const PIXEL_ART = {
  sprite: 64,
  scene: 160,
  tile: 32,
  colors: PIXEL_ART_COLORS,
  style:
    "Classic 16-bit grid: use 2–3 hard-edged tones per major material, visible stair-step contours, and simplified marks instead of fine secondary detail.",
};

const SUBJECT_DETAIL =
  "Preserve main structural shapes and key identity marks; use simple eye clusters and major hair/fur groups without shaded irises or multiple glints.";
const EFFECT_DETAIL =
  "Use compact clusters for the core, outer rim, and key motion particles without fine texture or smoky blur.";
const ASSET_DETAILS: Record<
  Exclude<PixelArtAssetType, "subject" | "effect" | "animation">,
  string
> = {
  character:
    "Group hair into 3–5 major locks, use simple eye clusters without separate iris shading or multiple glints, and reduce trim to key identity marks. Close-ups must not reintroduce engraving or ornament omitted from the main design.",
  creature:
    "Preserve species, anatomy, limbs, and distinctive markings in broad readable patches; omit individual hairs, repeated scales, and tiny surface noise.",
  environment:
    "Preserve composition, perspective, terrain boundaries, architecture, paths, and entrances with sparse clusters. Omit individual leaves, dense grass blades, tiny bricks, and surface noise.",
  terrain:
    "Derive biome, materials, and palette from references without copying camera angle, framing, or feature placement. Omit individual leaves, dense grass blades, tiny bricks, and surface noise; keep tile edges and transitions compatible.",
  object:
    "Preserve functional silhouette, handles, edges, and key symbols. Merge engraving, gems, reflections, and ornament into compact marks readable at small icon sizes.",
};

/** Adds the pixel grid, palette and detail budget for the asset types to a prompt. */
export function withPixelArtStyle(
  prompt: string,
  kind: "sprite" | "scene" | "tile" = "sprite",
  options?: {
    assetType?: PixelArtAssetType | readonly PixelArtAssetType[];
    grid?: PixelArtGrid;
    referenceSheet?: boolean;
  },
): string {
  const settings = PIXEL_ART;
  const assetTypes =
    typeof options?.assetType === "string"
      ? [options.assetType]
      : (options?.assetType ?? []);
  const size = settings[kind];
  const grid = options?.grid;
  const dimensions = options?.referenceSheet
    ? `Design the entire 16:9 reference sheet on a ${size * 4}×${(size * 9) / 4} logical pixel canvas. Full-body views each fit within a ${size}×${size} logical sprite budget; the main portrait uses the same pixel scale and detail budget.`
    : grid
      ? `Default logical size per ${grid.unit}: ${size}×${size} pixels; with ${grid.columns} columns × ${grid.rows} rows, the complete sheet is ${size * grid.columns}×${size * grid.rows} logical pixels.`
      : `Design on a ${size}×${size} logical ${kind} canvas (expand logical canvas if another aspect ratio is requested while keeping square pixels).`;
  const sizeOverride =
    kind === "tile"
      ? "An explicit user tile size or atlas layout overrides these defaults; recalculate the logical atlas from it."
      : "";
  const assetDetail = assetTypes
    .map((type) => {
      const detail =
        type === "subject"
          ? SUBJECT_DETAIL
          : type === "effect"
            ? EFFECT_DETAIL
            : type === "animation"
              ? `${SUBJECT_DETAIL} Apply the same detail choices to the supplied subject in every frame so budget goes to readable motion rather than changing ornament.`
              : ASSET_DETAILS[type];
      return `${type.toUpperCase()} DETAIL BUDGET: ${detail}`;
    })
    .join("\n\n");
  const globalStyle = prompt.includes(GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS)
    ? ""
    : `${GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS}\n\n`;
  const instruction = `${globalStyle}**PIXEL DENSITY: CLASSIC PIXELS**\n\n${dimensions}${sizeOverride ? ` ${sizeOverride}` : ""} ${settings.style} Use no more than ${settings.colors} colors across all artwork in the full output, plus one plain background or transparency. Enlarge the logical canvas with uniform nearest-neighbor scaling (leave plain margins rather than stretching pixels if output aspect ratio differs).${assetDetail ? `\n\n${assetDetail}` : ""}`;
  const firstSection = prompt.indexOf("\n\n");
  return firstSection < 0
    ? `${instruction}\n\n${prompt}`
    : `${prompt.slice(0, firstSection)}\n\n${instruction}\n\n${prompt.slice(firstSection + 2)}`;
}

export function withCharacterPixelArtStyle(prompt: string): string {
  return withPixelArtStyle(prompt, "sprite", {
    assetType: "character",
    referenceSheet: true,
  });
}

export const PIXEL_SPRITE_SEQUENCE_REQUIREMENTS = `Sprite sequence rules: build every cell on its per-frame logical grid before uniform nearest-neighbor scaling, keeping one shared palette, camera angle, and simplified subject design across all frames with an invisible layout grid.`;

export function withGlobalPixelStyle(
  prompt: string,
  style = GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS,
): string {
  return prompt.includes(style) ? prompt : `${style}\n\n${prompt}`;
}

/** Keep the editable request above the shared style and production instructions. */
export function pixelPromptWithRequest(
  label: string,
  request: string,
  instructions: string,
  fallback = "Follow the supplied reference and the asset requirements below.",
): string {
  return `${label}: ${request.trim() || fallback}\n\n${withGlobalPixelStyle(instructions)}`;
}
