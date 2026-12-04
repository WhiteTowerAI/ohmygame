import type { AssetCanvasDocument } from "./contracts.js";
import { PIXEL_SPRITE_SEQUENCE_REQUIREMENTS, pixelPromptWithRequest, withPixelArtStyle, withCharacterPixelArtStyle } from "./canvas-pixel-style.js";

export function characterAssetPrompt(description: string): string {
  const prompt = description.trim();
  const newPrefix =
    "Create a production-oriented 2D pixel art game character reference sheet based on the following description:";
  const previousPrefix =
    "Create a production-ready 2D game character reference sheet from this description:";
  if (prompt.includes("**GLOBAL PIXEL ART STYLE REQUIREMENTS**") || prompt.startsWith(newPrefix) || prompt.startsWith(previousPrefix)) return prompt;
  const oldPrefix =
    "Create a production-ready 2D game character asset from this description:";
  const subject = prompt.startsWith(oldPrefix)
    ? prompt
        .slice(oldPrefix.length)
        .split("\n\nShow exactly one full-body character")[0]!
        .trim()
    : prompt;
  const character = subject;
  const wording = {
    identity: "Preserve the character's identity through silhouette, primary colors, main costume shapes, and essential equipment. Actively simplify the source design into classic game pixels, including when the reference is already detailed pixel art.",
    portrait: "Build the portrait from medium square-pixel clusters, roughly 3–5 main hair locks where applicable, simple eye clusters, and 2–3 hard-edged tones per material.",
    portraitAvoid: "Omit separate iris shading, multiple eye glints, fine hair strands, dense embroidery, chains, and filigree. Reduce identity-defining ornaments to a few readable symbols rather than reproducing their intricate construction.",
    turnaround: "Use compact, readable game sprite anatomy. Keep costume masses and essential equipment, with the same simplified decoration in every view.",
    expressions: "Communicate expressions through a few eye, eyebrow, and mouth clusters. Do not add fine facial rendering to make the expressions distinct.",
    equipment: "Show simplified structural shapes and a few identity-defining marks. Close-ups must not reintroduce engraving, stitch patterns, or fine ornament removed from the main character.",
    portraitDensity: "The larger portrait may show more facial information than the full-body views, but it must keep the same classic pixel size, limited shading, and simplified costume design.",
    reference: "Use the reference only for character design. Rebuild it at classic density even if it already uses fine pixels; omit nonessential detail instead of preserving the source's rendering complexity.",
    avoid: "Fine-pixel ornament, shaded irises, multiple eye glints, individual hair strands, dense costume patterns, smooth illustration, anti-aliasing, gradients, inconsistent pixel sizes, identity drift, changed outfits, cropped turnaround figures, repeated redundant portraits, extra characters, and cluttered layouts.",
    finalStyle: "All components must show the same recognizable character with visibly simplified classic-pixel construction, medium clusters, and a compact palette.",
    priority: "Prioritize recognizable identity and deliberate detail reduction. Visibly omit secondary detail rather than merely making the source's pixels larger.",
  };
  return pixelPromptWithRequest("CHARACTER DESCRIPTION", character, `${newPrefix}

**PRIMARY OBJECTIVE**

Create a professional 16:9 character reference sheet in authentic low-resolution retro pixel art style.

The sheet must look like a collection of hand-crafted pixel game assets, not high-resolution anime concept art converted through a pixelation filter.

${wording.identity}

**MANDATORY REFERENCE SHEET LAYOUT**

Use a clean, organized 16:9 horizontal composition with a clear visual hierarchy:

Character reference → Main character portrait → Turnaround views → Expressions → Equipment details.

**LEFT SECTION — MAIN CHARACTER PORTRAIT**

Place one large upper-body character portrait on the left, occupying approximately 45–50% of the sheet.

Make this the largest and most visually prominent element.

Use a clear front or three-quarter view with an expressive, recognizable face.

Show the character's defining hairstyle, facial features, clothing, armor, and important accessories.

${wording.portrait}

${wording.portraitAvoid}

**RIGHT SECTION — CHARACTER TURNAROUND**

Arrange three smaller full-body character views on the right:

1. Front view.
2. Side view.
3. Back view.

Show the complete character from head to feet in every view.

Keep all three figures at the same scale, with consistent body proportions, main clothing shapes, essential equipment, and primary color blocks. Reuse the same density-appropriate simplifications in each view.

Use consistent alignment and a shared baseline.

Maintain the same character identity across all views.

${wording.turnaround}

Do not switch the character's main outfit, hairstyle silhouette, essential equipment, or body proportions between views. Secondary detail may be merged or omitted according to the selected density.

**RIGHT SECTION — FACIAL EXPRESSIONS**

Include a compact group of three distinct facial expressions featuring the same character.

Use clearly different expressions appropriate to the character's personality.

Keep the same facial proportions, hairstyle, eye color, and recognizable features.

${wording.expressions}

Avoid smooth facial illustration or excessive detail.

**RIGHT SECTION — EQUIPMENT AND COSTUME DETAILS**

Include a small selection of useful pixel art close-ups showing important costume elements, accessories, or equipment.

Choose details based on the supplied character description.

Show only meaningful design features that help maintain character consistency.

${wording.equipment}

Avoid unrelated objects or redundant decorative details.

${wording.portraitDensity}

**STRICT CHARACTER CONSISTENCY**

All views must depict exactly the same character.

Keep the same recognizable design through:
- Hairstyle or head silhouette and primary hair color.
- Body proportions and main silhouette.
- Main clothing or armor shapes and primary color blocks.
- Essential equipment and a few identity-defining symbols or markings.

Character consistency does not require reproducing every facial detail, accessory, seam, or decorative pattern. Merge or omit secondary details according to the selected density, then reuse those same choices across all views, expressions, and close-ups. Do not add omitted details back to make a close-up more elaborate.

Only change the viewing angle, facial expression, or level of detail appropriate to each reference component.

Do not introduce alternate main costumes, replace essential equipment, or introduce unrelated character variations. Simplifying secondary accessories does not count as changing character identity.

**REFERENCE INTERPRETATION**

If reference images are supplied, use them to preserve the character's identity, design, silhouette, outfit, and essential color relationships.

Treat reference images as design sources rather than rendering targets.

${wording.reference}

Follow the requested design theme while keeping the selected density's pixel construction, shading, and detail budget authoritative.

Do not reproduce smooth illustration textures or high-resolution rendering from the reference.

**BACKGROUND AND PRESENTATION**

Use a simple, neutral, unobtrusive background suitable for a professional game asset reference sheet.

Keep the layout clean and organized with sufficient spacing between all elements.

Maintain clear visual separation between the main portrait, turnaround views, expressions, and equipment details.

Ensure every full-body view remains complete and readable.

Do not add decorative frames, text, labels, captions, watermarks, or unrelated scenery.

**STRICTLY AVOID**

${wording.avoid}

**FINAL REQUIREMENT**

Produce one professional 16:9 pixel art character reference sheet featuring:

- One large upper-body character portrait on the left.
- Three consistent full-body turnaround views on the right.
- Three distinct facial expressions.
- A few useful costume or equipment detail references.

${wording.finalStyle}

${wording.priority}`);
}

export function continuousActionsPrompt(action: string): string {
  return withPixelArtStyle(pixelPromptWithRequest("Requested action", action, `${PIXEL_SPRITE_SEQUENCE_REQUIREMENTS}

Use the supplied image as the character design reference, preserving identity and essential colors while simplifying rendering detail. Create one sprite sheet showing 12 successive frames of the character performing the requested action specified above, arranged in exactly 4 columns and 3 rows, read left to right.

Keep the subject recognizable through its hairstyle or head silhouette, main costume shapes, primary color blocks, essential equipment or species traits, and body proportions. Simplify secondary accessories and facial detail according to the selected density and reuse those choices in every frame. Keep the mapped palette and camera angle consistent.

Fill the entire image canvas with 12 equal-sized cells, with no outer margins or padding. Place one complete subject in each cell at a constant scale. Fit the largest pose within approximately 80% of the cell height, leaving room for motion.

Use a fixed camera and a consistent ground baseline as the coordinate reference. For stationary gestures, keep the supporting body and planted feet anchored. For jumping, crouching, rolling, or falling, allow the body and feet to move as required by that action. Never independently recenter, crop, or rescale poses to fit each cell.

Animate one complete requested action across 12 successive frames, using a consistent full-body view throughout. End in the appropriate final pose. Connect the last frame to the first only for an inherently repeating action; do not force an attack or fall to loop.

Keep every character and moving body part inside its own cell. Use a uniform plain background matching the reference, with no visible grid lines, white separators, borders, gutters, labels, or extra characters.`, "{USER_ACTION}"), "sprite", { assetType: "animation", grid: { columns: 4, rows: 3, unit: "frame" } });
}

export function resolveContinuousActionPrompt(template: string, action: string): string {
  const description = action.trim();
  if (!description) throw new Error("Enter an action description before generating");
  const placeholder = template.includes("{USER_ACTION}") ? "{USER_ACTION}" : "the action described by the user";
  return template.includes(placeholder)
    ? template.replace(placeholder, () => description)
    : `${template}\n\nRequested action: ${description}`;
}

export function allActionsPrompt(actions: string): string {
  return withPixelArtStyle(pixelPromptWithRequest("Requested actions", actions, `Use the supplied image as the subject design reference. Create one 3-row by 3-column sprite sheet of nine distinct full-body action poses for this subject. If fewer than nine actions are specified, add useful game actions. Keep the subject recognizable through its head silhouette, main costume shapes, primary color blocks, essential equipment or species traits, and body proportions. Simplify secondary accessories and facial detail according to the selected density and reuse those choices in every cell. Keep the mapped palette, camera angle, and selected pixel density consistent. Show one complete subject per equal-sized cell, with a consistent scale and baseline and a plain uniform background. Do not add text, labels, borders, extra characters, or unrelated objects.`), "sprite", { assetType: "animation", grid: { columns: 3, rows: 3, unit: "frame" } });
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
      return { ...node, data: { ...data, prompt } };
    }),
  };
}
