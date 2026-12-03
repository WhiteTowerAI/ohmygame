import {
  pixelPromptWithRequest,
  withPixelArtStyle,
} from "./canvas-pixel-style.js";

// Pixel material templates; logical pixel sizes describe the design target.
export const PIXEL_MATERIAL_PROMPTS = {
  monster: `Create a 2D pixel art MONSTER reference and combat sheet from the reference and request.

USER REQUEST: {user_prompt}

Subject & design: One threatening game monster (humanoid, beast, winged, skeletal, mechanical, or amorphous — transform any ordinary animal reference into a dangerous creature rather than a pet or human warrior). Exaggerate 2–3 menacing traits (claws, fangs, horns, spikes, glowing eyes, or asymmetric proportions) with an intimidating silhouette and a dark/desaturated palette accented by 1–2 vivid danger colors. Keep exact anatomy, limbs, and markings across all 16 cells.

Layout (4 columns × 4 rows, 16 uncropped sprites at consistent scale):
- Row 1 — Turnaround: front, side, back, and opposite-side or three-quarter views.
- Row 2 — Movement: 4 sequential locomotion poses suited to its anatomy.
- Row 3 — Combat: alert stance, attack wind-up, aggressive peak strike, and combat recovery.
- Row 4 — Reactions: hit impact, stagger/knockback, collapsing, and defeated state.

Output: Evenly spaced invisible grid on a transparent or plain background; no text, labels, borders, scenery, or overlapping sprites.`,
  "side-view-character": `Create one full-body side-view 2D GAME CHARACTER sprite from the reference and request.

USER REQUEST: {user_prompt}

Subject & pose: One playable character or NPC matching the requested species, role, outfit, and gear (keep as a character rather than a monster unless requested). Use a side-on view in a clear standing/idle pose unless another perspective or action is specified, keeping head, torso, limbs, and key gear readable.

Output: Complete uncropped full-body sprite centered with a small margin on a transparent or plain background; no text, UI, extra characters, or scenery.`,
  tileset: `Create a grid-aligned 2D pixel art TERRAIN TILESET atlas from the reference and request.

USER REQUEST: {user_prompt}

Asset type & reference: Author square map-construction tiles from the reference's biome, materials, and palette — not a continuous scene or a sliced/pixelated copy of the reference (not a base image to restyle). Use orthographic top-down perspective unless another view is requested.

Grid & connectivity: All cells must have identical square dimensions and aligned boundaries with no gaps, labels, or borders. Include compatible base tiles, edges, corners, and transitions whose opposite and neighboring edges connect cleanly. Output only terrain tiles without characters, buildings, or UI.`,
  terrain: `Create one continuous 2D pixel art MAP TERRAIN surface for level layout from the reference and request.

USER REQUEST: {user_prompt}

Asset type & reference: One playable map ground surface filling the entire frame — not a scene illustration, story moment, horizon landscape, or tile atlas. Derive biome, materials, and palette from the reference (not a base image to restyle) using orthographic top-down perspective unless specified.

Map structure:
- MAP LAYOUT: Fill frame edge-to-edge with walkable ground and routes continuing past frame borders (no sky or horizon).
- MATERIAL DISTRIBUTION: Organize biome ground materials into large readable zones rather than random noise.
- ROADS AND PATHS: Include connected, consistently wide traversable paths where appropriate.
- WATER: Render rivers, lakes, or coastlines with continuous courses and clear banks when appropriate.
- TERRAIN BOUNDARIES: Use crisp, consistent stepped edges for cliffs, elevation changes, and shorelines; add only sparse rocks, foliage, or bridges (no characters, buildings, grid lines, or UI).`,
  building: `Create one complete isolated 2D pixel art game BUILDING from the reference and request.

USER REQUEST: {user_prompt}

Preserve defining architecture, roof shape, entrances, windows, materials, and palette unless changes are requested. Use the requested game perspective, or an RPG three-quarter view by default, with coherent geometry and unified lighting. Show the entire building uncropped on a transparent or plain background without extra scenery or text.`,
  prop: `Create a 2D pixel art ITEM or EQUIPMENT reference sheet from the reference and request.

USER REQUEST: {user_prompt}

Subject: One weapon, armor piece, potion, tool, container, or game prop (isolated without a character unless requested), keeping identical geometry, proportions, and materials across every cell.

Layout (4 columns × 3 rows, 12 uncropped cells):
- Row 1 — Main Views: 4 distinct structural angles (front, side, back, top, or three-quarter).
- Row 2 — Detail References: 4 close-ups of key functional parts (handle, blade, clasp, mechanism) at the same pixel density.
- Row 3 — Functional States: 4 relevant states (closed/open, idle/active, intact/damaged, empty/full — or extra structural views if stateless).

Output: Clean invisible grid on a transparent or plain background; no text, labels, frames, or scenery.`,
  icon: `Create one square 2D pixel art game UI ICON from the reference and request.

USER REQUEST: {user_prompt}

Design a bold, immediately recognizable symbol at small display sizes with balanced positive/negative space and consistent stroke weight. Center with clean padding on a transparent or plain background; no text, frames, or extra symbols unless requested.`,
  animal: `Create a 2D pixel art ANIMAL reference and action sheet from the reference and request.

USER REQUEST: {user_prompt}

Subject: One animal matching the requested species, proportions, anatomy, and markings across all 16 cells (keep naturalistic species traits without humanoid or monster transformation unless requested).

Layout (4 columns × 4 rows, 16 uncropped sprites at consistent scale):
- Row 1 — Turnaround: front, side, back, and opposite-side views.
- Row 2 — Walking: 4 sequential side-view walking poses.
- Row 3 — Running: 4 sequential side-view running poses with distinct gait phases.
- Row 4 — Natural Behaviors: four species-appropriate behavior poses (resting, alert, vocalizing, sitting, or crouching).

Output: Clean invisible grid on a transparent or plain background; no text, labels, borders, scenery, or overlapping silhouettes.`,
  scene: `Create a 2D pixel art game ENVIRONMENT SCENE from the reference and request.

USER REQUEST: {user_prompt}

Build a cohesive full-frame game scene with separated foreground, midground, and background layers, unified perspective and lighting, and clear playable pathways or interaction zones.`,
  portrait: `Create a 2D pixel art game CHARACTER PORTRAIT from the reference and request.

USER REQUEST: {user_prompt}

Use an upper-body or head-and-shoulders framing (unless another framing is requested) with a clear expression, recognizable hairstyle silhouette, and main costume shapes on a simple or transparent background. A larger portrait does not authorize a finer pixel grid or restore omitted secondary ornament.`,
  "multi-angle": `Create a 2D pixel art MULTI-ANGLE VIEW SHEET of one subject from the reference and request.

USER REQUEST: {user_prompt}

Layout (3 columns × 3 rows, 9 equal square cells in an overhead compass grid):
- Top row: back-left three-quarter view, back view, back-right three-quarter view.
- Middle row: left side view (facing screen-left), top-down overhead view looking straight down, right side view (facing screen-right).
- Bottom row: front-left three-quarter view, front view facing the viewer, front-right three-quarter view.

Consistency & output: Rotate the exact same subject in one neutral pose in place at identical scale and shared row baselines (inferring unseen sides plausibly without inventing extra gear, and never mirroring asymmetric features). Plain or transparent background; no grid lines, labels, arrows, or cropping.`,
  "rpg-character": `Create one full-body 2D pixel art RPG CHARACTER sprite from the reference and request.

USER REQUEST: {user_prompt}

Use a three-quarter top-down RPG perspective by default (unless another view is specified), preserving recognizable outfit, gear, and colors in a compact sprite readable at small in-game sizes. Center the complete uncropped character on a transparent or plain background without scenery.`,
} as const;

export function consistentScenesPrompt(
  userPrompt: string,
  subjectDetails = "Preserve the subject identity, design, and essential colors shown in the supplied reference image.",
): string {
  return withPixelArtStyle(
    pixelPromptWithRequest(
      "USER REQUEST",
      userPrompt,
      `Create 9 visually consistent 2D pixel art game scenes featuring the same subject.

SUBJECT AND DETAILS: ${subjectDetails.trim()}

Layout: Arrange exactly nine panels in a clean 3 columns × 3 rows grid of equal square panels read left-to-right, top-to-bottom, with straight aligned boundaries and no merged cells, text, labels, or borders.

Consistency & variation: Keep the exact same subject (head/hair silhouette, anatomy, outfit, gear, and shared palette) clearly framed and recognizable in every panel while varying the requested actions, camera angles, and simplified game environments across one unified world. Do not automatically turn the nine panels into an animation sprite sheet or repeat identical poses.`,
    ),
    "scene",
    {
      assetType: ["subject", "environment"],
      grid: { columns: 3, rows: 3, unit: "panel" },
    },
  );
}
