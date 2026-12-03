import type { AssetCanvasNode, ImageModel } from "../shared/contracts.js";
import { withPixelArtStyle } from "../shared/canvas-pixel-style.js";
import { createAssetGenerationNode, preferredImageOption } from "../shared/asset-canvas.js";
import { effectPresetExampleId, effectPresetPreviewExampleId } from "./asset-canvas-effect-examples.js";
import { effectPresetFrames } from "./asset-canvas-effect-presets.js";
import { PRESET_COLUMN, PRESET_NOTE_WIDTH, presetTextNode } from "./asset-canvas-pixel-workflows.js";
import { t } from "./i18n.js";

// The Effects workflow of Asset presets: a guide, one finished example (its
// sprite sheet with the prompt that made it beside its GIF), and the steps
// from a sprite sheet to a checked GIF over an editable generator.

/** The starting prompt of the Effects template's own generator. */
const EFFECT_LIBRARY_STARTER_PROMPT = "Create one complete 4 columns × 3 rows sprite sheet for a compact pixel-art fire impact. Read cells left to right, top to bottom: ignition, expanding flame burst, scattered sparks, fading embers. Transparent background, no labels or borders, fixed center.";

const EFFECT_LIBRARY_EXAMPLE_PROMPT = `Requested action: pixel-art fire impact animation in a 4 columns × 3 rows Sprite Sheet (12 frames)

Main color: original orange, yellow, red, and dark-brown fire palette

Motion rhythm: balanced buildup, brightest peak, then a clean fade-out

Additional direction:
Build a 12-cell square sheet read left to right, top to bottom, with a white-hot core, stepped yellow/orange inner flame tongues, crimson rim, and crisp square cinders on a transparent background with one fixed bottom-center ground point (no borders, grid lines, text, characters, or empty cells):
F01: tiny orange ignition spark on the ground. F02: small flame emerges. F03: flame grows with glowing debris pixels. F04: taller flame expands outward. F05: first compact fiery burst. F06: brightest peak burst with white-yellow core. F07: burst recedes with outward sparks. F08: collapsing burst with hot core. F09: fading flame and scattered ember chunks. F10: small diminishing ground flame. F11: sparse floating embers above a faint glow. F12: tiny fading embers over the ground point.`;

const GAP = 48;
/** Where a group's first node starts, below its name. */
const GROUP_TOP = 52;
const GROUP_PADDING = 28;
/** Rough heights of an example image and the effect generator. */
const EXAMPLE_HEIGHT = 420;
const GENERATOR_HEIGHT = 420;

/**
 * The Effects workflow's nodes. The guide and one finished example come
 * first; under them, the person's own effect is a row of the four steps, each
 * above where it happens, the generator under the first.
 */
export function effectLibraryNodes(imageModels: readonly ImageModel[]): AssetCanvasNode[] {
  const exampleWidth = 2 * GROUP_PADDING + PRESET_COLUMN + PRESET_NOTE_WIDTH;
  const guide = presetTextNode(t("assetCanvas.pixelPresets.introductionTitle", { category: t("effectLibrary.title") }), t("effectLibrary.canvasGuide"), { x: 0, y: 0 }, exampleWidth);
  const exampleTop = (guide.height ?? 0) + GAP;
  const exampleGroup: AssetCanvasNode = { id: crypto.randomUUID(), type: "group", position: { x: 0, y: exampleTop }, width: exampleWidth, height: GROUP_TOP + EXAMPLE_HEIGHT + GROUP_PADDING, data: { name: t("effectLibrary.templateExample") } };
  const example = (exampleImage: string, title: string, description: string, x: number, prompt = ""): AssetCanvasNode => ({
    id: crypto.randomUUID(),
    type: "image",
    parentId: exampleGroup.id,
    title,
    description,
    position: { x, y: GROUP_TOP },
    data: { prompt, ...(prompt ? { promptExpanded: true } : {}), images: [], resolution: "1K", aspectRatio: "1:1", exampleImage },
  });
  // The example's prompt is the one that made its sheet, with the pixel style it was drawn in.
  const prompt = withPixelArtStyle(EFFECT_LIBRARY_EXAMPLE_PROMPT, "sprite", { assetType: "effect", grid: { columns: 4, rows: 3, unit: "frame" } });
  const examples = [
    example(effectPresetExampleId("fire-hit"), t("effectLibrary.spriteSheetExample"), effectPresetFrames("fire-hit"), GROUP_PADDING, prompt),
    example(effectPresetPreviewExampleId("fire-hit"), t("effectLibrary.gifPreview"), t("effectLibrary.gifPreviewHint"), GROUP_PADDING + PRESET_COLUMN),
  ];
  const workGroupId = crypto.randomUUID();
  const steps = ([1, 2, 3, 4] as const).map((index) => presetTextNode(t(`effectLibrary.step${index}Title`), t(index === 1 ? "effectLibrary.step1PresetBody" : `effectLibrary.step${index}Body`), { x: GROUP_PADDING + (index - 1) * PRESET_COLUMN, y: GROUP_TOP }, PRESET_NOTE_WIDTH, workGroupId));
  const stepsHeight = Math.max(...steps.map((step) => step.height ?? 0));
  const workGroup: AssetCanvasNode = {
    id: workGroupId,
    type: "group",
    position: { x: 0, y: exampleTop + (exampleGroup.height ?? 0) + GAP },
    width: 2 * GROUP_PADDING + 3 * PRESET_COLUMN + PRESET_NOTE_WIDTH,
    height: GROUP_TOP + stepsHeight + GAP + GENERATOR_HEIGHT + GROUP_PADDING,
    data: { name: t("effectLibrary.myEffects") },
  };
  const model = imageModels[0];
  const option = preferredImageOption(model, "1:1");
  const generator = createAssetGenerationNode("image", { x: GROUP_PADDING, y: GROUP_TOP + stepsHeight + GAP }, {
    ...(model ? { imageModel: { provider: model.provider, id: model.id } } : {}),
    ...(option ? { imageResolution: option.resolution, imageAspectRatio: option.aspectRatio } : {}),
  }) as Extract<AssetCanvasNode, { type: "image" }>;
  generator.parentId = workGroup.id;
  // Titled for any effect: the prompt starts as a fire hit until the person describes theirs.
  generator.title = t("effectLibrary.effectSheet");
  generator.description = effectPresetFrames("fire-hit");
  generator.data.effectBasePrompt = EFFECT_LIBRARY_STARTER_PROMPT;
  generator.data.effectColor = "original";
  generator.data.effectRhythm = "sample";
  generator.data.prompt = "";
  generator.data.promptExpanded = true;
  return [guide, exampleGroup, ...examples, workGroup, ...steps, generator];
}
