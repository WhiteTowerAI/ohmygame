import { describe, expect, it } from "vitest";
import {
  createAssetCanvasDocument,
  isAssetCanvasDocument,
} from "../src/shared/asset-canvas.js";
import {
  allActionsPrompt,
  characterAssetPrompt,
  continuousActionsPrompt,
  resolveContinuousActionPrompt,
} from "../src/shared/canvas-character-tools.js";
import { PIXEL_SPRITE_SEQUENCE_REQUIREMENTS, withCharacterPixelArtStyle } from "../src/shared/canvas-pixel-style.js";
import { toAssetCanvasNode } from "../src/renderer/asset-canvas-workspace.js";

describe("canvas character image tools", () => {
  it("builds distinct character prompts and does not wrap a prepared character prompt twice", () => {
    expect(characterAssetPrompt("pixel knight")).toContain("pixel knight");
    expect(characterAssetPrompt(characterAssetPrompt("pixel knight"))).toBe(
      characterAssetPrompt("pixel knight"),
    );
    const sheet = characterAssetPrompt("pixel knight");
    const styledSheet = withCharacterPixelArtStyle(sheet);
    expect(sheet).toContain("largest and most visually prominent element");
    expect(sheet).toContain(
      "three distinct facial expressions",
    );
    expect(sheet).toContain("1. Front view.\n2. Side view.\n3. Back view.");
    expect(sheet).toContain("All views must depict exactly the same character");
    expect(sheet).toContain("repeated redundant portraits");
    expect(sheet).toContain("useful pixel art close-ups");
    expect(sheet).toContain("Do not add decorative frames, text, labels, captions, watermarks");
    expect(sheet).toContain("occupying approximately 45–50% of the sheet");
    expect(sheet).toContain("authentic low-resolution retro pixel art style");
    expect(sheet).toContain("selected logical pixel grid");
    expect(sheet).toContain("The density instructions set the logical dimensions, palette, shading depth");
    expect(sheet).toContain("Close-ups must not reintroduce engraving");
    expect(sheet).toContain("Visibly omit secondary detail");
    expect(sheet).toContain("REFERENCE DESIGN, NOT REFERENCE RENDERING");
    expect(sheet).not.toContain("for coarse pixels");
    expect(sheet).not.toContain("for fine pixels");
    expect(styledSheet).toContain("64×64 logical sprite budget");
    expect(styledSheet).toContain("2–3 hard-edged tones per major material");
    expect(styledSheet).toContain("CHARACTER DETAIL BUDGET:");
    expect(sheet).toContain("maintain consistent pixel scale");
    expect(sheet).not.toContain("Use high-quality Japanese anime-inspired");
    expect(characterAssetPrompt("  a fox knight $& $'  ")).toContain("CHARACTER DESCRIPTION: a fox knight $& $'");
    const previousPrompt = "Create a production-ready 2D game character reference sheet from this description: knight\n\nAn edited saved prompt.";
    expect(characterAssetPrompt(previousPrompt)).toBe(previousPrompt);
    expect(characterAssetPrompt("")).toMatch(/^CHARACTER DESCRIPTION: Follow the supplied reference/);
    expect(
      characterAssetPrompt(
        "Create a production-ready 2D game character asset from this description: pixel knight\n\nShow exactly one full-body character, centered and completely visible.",
      ),
    ).toBe(sheet);
    expect(continuousActionsPrompt("walk")).toContain("12 successive frames");
    expect(continuousActionsPrompt("walk")).toContain(
      "Requested action: walk",
    );
    expect(allActionsPrompt("idle, attack")).toContain("idle, attack");
    expect(allActionsPrompt("idle, attack")).toContain(
      "nine distinct full-body action poses",
    );
  });

  it("keeps custom actions framed consistently without freezing body movement", () => {
    const prompt = continuousActionsPrompt("raising one hand, waving, then lowering it");
    expect(prompt).toContain("Requested action: raising one hand, waving, then lowering it");
    expect(prompt).toContain(PIXEL_SPRITE_SEQUENCE_REQUIREMENTS);
    expect(prompt).toContain("per frame: 64×64 pixels");
    expect(prompt).toContain("Use no more than 16 colors across all artwork in the full output");
    expect(prompt).toContain("exactly 4 columns and 3 rows");
    expect(prompt).toContain("no outer margins or padding");
    expect(prompt).toContain("Fit the largest pose within approximately 80% of the cell height");
    expect(prompt).toContain("For stationary gestures, keep the supporting body and planted feet anchored");
    expect(prompt).toContain("consistent ground baseline as the coordinate reference");
    expect(prompt).toContain("Never independently recenter, crop, or rescale");
    expect(prompt).toContain("using a consistent full-body view throughout");
    expect(prompt).toContain("no visible grid lines, white separators, borders, gutters, labels, or extra characters");
    expect(prompt).toContain("For jumping, crouching, rolling, or falling, allow the body and feet to move");
    expect(prompt).toContain("do not force an attack or fall to loop");
    expect(prompt).not.toMatch(/USER_ACTION|\{user_prompt\}/);
    const template = continuousActionsPrompt("");
    expect(template).toContain("{USER_ACTION}");
    expect(resolveContinuousActionPrompt(template, "  wave $& $'  ")).toBe(continuousActionsPrompt("wave $& $'"));
    expect(() => resolveContinuousActionPrompt(template, "  ")).toThrow("Enter an action description");
    expect(resolveContinuousActionPrompt("User-edited instructions", "wave")).toBe("User-edited instructions\n\nRequested action: wave");
  });

  it.each([
    ["character asset", characterAssetPrompt("pixel knight")],
    ["continuous actions", continuousActionsPrompt("walking")],
    ["all actions", allActionsPrompt("idle, attack")],
  ] as const)(
    "persists the %s prompt in an ordinary image node",
    (_mode, prompt) => {
      const canvas = createAssetCanvasDocument();
      canvas.nodes = [
        toAssetCanvasNode({
          id: "image",
          type: "image",
          position: { x: 0, y: 0 },
          data: {
            prompt,
            resolution: "1K",
            aspectRatio: "1:1",
            images: [],
          },
        }),
      ];
      canvas.editorLayout.nodes = { image: { x: 0, y: 0 } };
      expect(isAssetCanvasDocument(canvas)).toBe(true);
      expect(canvas.nodes[0]?.data).toMatchObject({ prompt });
      expect(Object.keys(canvas.nodes[0]!.data)).not.toContain(
        "generationMode",
      );
    },
  );

  it.each([
    ["character-asset", "knight", "production-oriented 2D pixel art game character"],
    ["continuous-actions", "walk", "12 successive frames"],
    ["all-actions", "idle, attack", "nine distinct full-body action poses"],
  ] as const)(
    "serializes a live legacy %s node without its old mode field",
    (generationMode, description, expected) => {
      const node = toAssetCanvasNode({
        id: "legacy",
        type: "image",
        position: { x: 0, y: 0 },
        data: {
          prompt: description,
          generationMode,
          resolution: "1K",
          aspectRatio: "1:1",
          images: [],
        },
      });
      if (node.type !== "image") throw new Error("Expected image node");
      expect(node.data.prompt).toContain(expected);
      expect(node.data.prompt.match(/\*\*PIXEL DENSITY:/g)).toHaveLength(1);
      expect(node.data.prompt).toContain("2–3 hard-edged tones per major material");
      expect(node.data).not.toHaveProperty("generationMode");
    },
  );
});
