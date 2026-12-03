import type {
  AssetCanvasDocument,
  ImageModel,
  ImageResolution,
} from "./contracts.js";
import {
  GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS,
  PIXEL_SPRITE_SEQUENCE_REQUIREMENTS,
  pixelPromptWithRequest,
  withCharacterPixelArtStyle,
  withGlobalPixelStyle,
  withPixelArtStyle,
} from "./canvas-pixel-style.js";

export function preferredCharacterSheetOption(
  model?: ImageModel,
  resolution?: ImageResolution,
): ImageModel["generationOptions"][number] | undefined {
  return model?.generationOptions.slice().sort((a, b) => {
    const aspect = (ratio: string) => {
      const [width, height] = ratio.split(":").map(Number);
      return width! / height!;
    };
    return (
      Math.abs(Math.log(aspect(a.aspectRatio) / (16 / 9))) -
        Math.abs(Math.log(aspect(b.aspectRatio) / (16 / 9))) ||
      Number(b.resolution === resolution) -
        Number(a.resolution === resolution) ||
      Number(b.resolution === "1K") - Number(a.resolution === "1K")
    );
  })[0];
}

export function characterAssetPrompt(description: string): string {
  const prompt = description.trim();
  const newPrefix =
    "Create a production-oriented 2D pixel art game character reference sheet based on the following description:";
  const previousPrefix =
    "Create a production-ready 2D game character reference sheet from this description:";
  // compat: recognize saved prompts generated with earlier global style headers or sheet prefixes so re-saving never wraps twice.
  if (
    prompt.includes(GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS) ||
    prompt.includes("**GLOBAL PIXEL ART STYLE REQUIREMENTS**") ||
    prompt.startsWith(newPrefix) ||
    prompt.startsWith(previousPrefix)
  ) {
    return prompt;
  }
  const oldPrefix =
    "Create a production-ready 2D game character asset from this description:";
  const subject = prompt.startsWith(oldPrefix)
    ? prompt
        .slice(oldPrefix.length)
        .split("\n\nShow exactly one full-body character")[0]!
        .trim()
    : prompt;
  return pixelPromptWithRequest(
    "CHARACTER DESCRIPTION",
    subject,
    `${newPrefix}

Layout (16:9 horizontal character reference sheet):
- Left (45–50% of the sheet): One large upper-body front or three-quarter portrait as the largest and most visually prominent element, showing an expressive face, hairstyle silhouette, main outfit, and key accessories.
- Right — Turnaround: Three full-body head-to-feet views on a shared baseline at identical scale:
1. Front view.
2. Side view.
3. Back view.
- Right — Facial expressions: Three distinct facial expressions using compact eye, eyebrow, and mouth pixel clusters.
- Right — Costume & equipment details: Compact pixel-art close-ups of defining gear or accessories (keeping the same simplified construction without reintroducing omitted engraving).

Consistency & output: All views must depict the exact same character, outfit, proportions, and palette without repeated redundant portraits or extra characters. Use a clean neutral plain background with clear spacing and no decorative frames, text, labels, captions, or watermarks.`,
  );
}

export function continuousActionsPrompt(action: string): string {
  return withPixelArtStyle(
    pixelPromptWithRequest(
      "Requested action",
      action,
      `${PIXEL_SPRITE_SEQUENCE_REQUIREMENTS}

Use the supplied image as the character design reference to create one sprite sheet of 12 successive frames performing the requested action in 4 columns × 3 rows, read left to right, top to bottom, using a consistent full-body view throughout.

Framing & motion: Fill the canvas with 12 equal cells with no outer margins or padding, fitting the largest pose within ~80% of cell height at a fixed camera and consistent ground baseline as the coordinate reference. For stationary gestures, keep the supporting body and planted feet anchored. For jumping, crouching, rolling, or falling, allow the body and feet to move naturally without per-cell recentering, cropping, or rescaling. Loop frame 12 into frame 1 only for repeating cycles — do not force an attack or fall to loop.

Output: Keep every moving part inside its own cell on a uniform plain background matching the reference, with no visible grid lines, borders, gutters, labels, or extra characters.`,
      "{USER_ACTION}",
    ),
    "sprite",
    { assetType: "animation", grid: { columns: 4, rows: 3, unit: "frame" } },
  );
}

export function resolveContinuousActionPrompt(
  template: string,
  action: string,
): string {
  const description = action.trim();
  if (!description)
    throw new Error("Enter an action description before generating");
  const placeholder = template.includes("{USER_ACTION}")
    ? "{USER_ACTION}"
    : "the action described by the user";
  return template.includes(placeholder)
    ? template.replace(placeholder, () => description)
    : `${template}\n\nRequested action: ${description}`;
}

const ACTION_SHEET_PROMPTS = {
  idle: `Use the supplied image as the character design reference to create 12 successive frames of a visible idle breathing cycle in 4 columns × 3 rows (left to right, top to bottom).

Keep both feet planted in the same position at identical cell coordinates and keep the pelvis fixed horizontally, while moving the upper body vertically through knee flexion and breathing (do not lock the entire body into one pose or produce 12 nearly identical standing poses; the character must not walk, travel, or drift sideways). At a 64px logical height, move shoulders and head across a 3–4 logical pixel vertical range with responsive arm and cloth motion: frame 1 neutral; frames 2–3 progressively bend the knees and lower the shoulders; frame 4 deepest compression; frames 5–6 rise through neutral; frames 7–8 lift chest and shoulders to peak; frames 9–11 settle toward neutral; frame 12 transitions smoothly into frame 1 without duplicating it.`,
  walk: `Use the supplied image as the character design reference to create 12 successive frames of one forward walking cycle in place facing SCREEN-RIGHT, in 4 columns × 3 rows (left to right, top to bottom).

Fixed position & mechanics: Keep the head, torso, and hips in exactly the same screen position in every frame with no horizontal drift. Preserve the same near/far identity in every frame (near-side leg leads F01–F06, far-side leads F07–F12; planted foot moves SCREEN-RIGHT to SCREEN-LEFT, swing leg lifts under hips toward SCREEN-RIGHT; arms swing opposite legs). At least one foot remains grounded at every moment. Do not mirror the whole character or duplicate the first six frames; transition F12 smoothly into F01 without duplicating the first frame.

F01: Near-side foot contacts the ground in front, far-side foot trails behind.
F02: Weight shifts onto the near-side foot; far-side heel lifts.
F03: Far-side knee bends and moves beneath the body.
F04: Far-side leg passes close beside the near-side supporting leg, lifted foot beneath the hips.
F05: Far-side leg swings forward toward screen-right; near-side heel rises.
F06: Far-side foot reaches forward toward landing.
F07: Far-side foot contacts the ground in front, near-side foot trails behind.
F08: Weight shifts onto the far-side foot; near-side heel lifts.
F09: Near-side knee bends and moves beneath the body.
F10: Near-side leg passes close beside the far-side supporting leg, lifted foot beneath the hips.
F11: Near-side leg swings forward toward screen-right; far-side heel rises.
F12: Near-side foot reaches forward toward landing, smoothly returning to F01.`,
  run: `Use the supplied image as the character design reference to create 12 successive frames of one forward running cycle in place facing SCREEN-RIGHT, in 4 columns × 3 rows (left to right, top to bottom).

Fixed position & mechanics: Keep torso and hips at the same horizontal position in every cell with no sideways drift; allow natural small vertical bouncing and forward body lean. Preserve the same near/far identity in every frame (stance foot moves SCREEN-RIGHT to SCREEN-LEFT; recovery heel folds toward the buttocks before knee drives forward; opposite bent-arm drive; alternate single-leg support with brief low flight where both feet leave the baseline, never double-grounded). Do not mirror the whole character or duplicate the first six frames; transition F12 smoothly into F01 without duplicating the first frame.

F01: NEAR-SIDE foot lands in front; FAR-SIDE leg trails behind.
F02: NEAR-SIDE knee compresses and absorbs the landing; FAR-SIDE heel folds upward.
F03: NEAR-SIDE foot pushes backward; FAR-SIDE bent knee passes beneath the hips.
F04: NEAR-SIDE foot leaves the ground; FAR-SIDE knee drives forward.
F05: Brief low flight; FAR-SIDE leg extends forward toward landing.
F06: FAR-SIDE foot descends; NEAR-SIDE leg folds into recovery.
F07: FAR-SIDE foot lands in front; NEAR-SIDE leg trails behind.
F08: FAR-SIDE knee compresses; NEAR-SIDE heel folds upward.
F09: FAR-SIDE foot pushes backward; NEAR-SIDE bent knee passes beneath the hips.
F10: FAR-SIDE foot leaves the ground; NEAR-SIDE knee drives forward.
F11: Brief low flight; NEAR-SIDE leg extends forward toward landing.
F12: NEAR-SIDE foot descends, naturally connecting to F01.`,
  attack: `Use the supplied image as the character design reference to create 12 successive frames of one complete attack (preparation, peak strike, and recovery) in 4 columns × 3 rows (left to right, top to bottom). Keep the character, weapon, and any slash effects fully contained within each cell without crossing boundaries. Do not loop the last frame to the first.`,
  hurt: `Use the supplied image as the character design reference to create 12 successive frames of one continuous hit reaction (impact, recoil, and recovery) in 4 columns × 3 rows (left to right, top to bottom). Keep the character and gear fully contained within each cell with a stable ground reference. Do not loop the last frame to the first.`,
  down: `Use the supplied image as the character design reference to create 12 successive frames of falling to the ground (losing balance, collapsing, and lying flat) in 4 columns × 3 rows (left to right, top to bottom). Keep the full body and gear fully contained within each cell including the horizontal final pose. The character remains on the ground in the final frame; do not loop the last frame to the first.`,
} as const;

export function actionSheetPrompt(
  action: "idle" | "walk" | "run" | "attack" | "hurt" | "down",
  description = "",
): string {
  const prompt = `${PIXEL_SPRITE_SEQUENCE_REQUIREMENTS}

${ACTION_SHEET_PROMPTS[action]}

Frame registration: Fill the canvas with 4 columns × 3 rows of full-bleed equal cells (no outer margins, gutters, grid lines, borders, labels, or extra characters). Keep one fixed camera and constant scale (tallest pose ~80% of cell height; never auto-center, crop, zoom, or rescale poses), with the ground baseline at 90% of cell height, the pelvis horizontal anchor at 50% of cell width, and a uniform plain background matching the reference.`;
  const result = description.trim()
    ? pixelPromptWithRequest("Additional direction", description, prompt, "")
    : withGlobalPixelStyle(prompt);
  return withPixelArtStyle(result, "sprite", {
    assetType: "animation",
    grid: { columns: 4, rows: 3, unit: "frame" },
  });
}

export function allActionsPrompt(actions: string): string {
  return withPixelArtStyle(
    pixelPromptWithRequest(
      "Requested actions",
      actions,
      `Use the supplied image as the subject design reference to create a 3 columns × 3 rows sprite sheet of nine distinct full-body action poses (adding useful game actions if fewer than nine are listed). Keep one complete subject per equal cell with consistent scale, camera angle, shared baseline, and plain uniform background, with no text, labels, borders, or extra characters.`,
    ),
    "sprite",
    { assetType: "animation", grid: { columns: 3, rows: 3, unit: "frame" } },
  );
}

// compat: since beta.5.3, remove from beta.7 and 2026-12-04. Image nodes saved with a generationMode.
export function normalizeLegacyCharacterModes(
  canvas: AssetCanvasDocument,
): AssetCanvasDocument {
  return {
    ...canvas,
    nodes: canvas.nodes.map((node) => {
      if (node.type !== "image" || !node.data.generationMode) return node;
      const { generationMode, ...data } = node.data;
      const prompt =
        generationMode === "character-asset"
          ? withCharacterPixelArtStyle(characterAssetPrompt(data.prompt))
          : generationMode === "continuous-actions"
            ? continuousActionsPrompt(data.prompt)
            : allActionsPrompt(data.prompt);
      return { ...node, data: { ...data, prompt, promptExpanded: true } };
    }),
  };
}
