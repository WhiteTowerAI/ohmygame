import { describe, expect, it } from "vitest";
import { effectLibraryPrompt } from "../src/shared/asset-canvas.js";
import { CANVAS_IMAGE_PRESETS, canvasImagePresetPrompt } from "../src/shared/canvas-image-presets.js";
import { GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS, withGlobalPixelStyle, withPixelArtStyle } from "../src/shared/canvas-pixel-style.js";
import { consistentScenesPrompt } from "../src/shared/canvas-pixel-prompts.js";

// The prompts earlier Asset presets made, which saved boards open with written into their nodes.
describe("pixel preset prompts", () => {
  it("applies the one pixel style to effect generation prompts", () => {
    const base = "Create one complete 4-column by 3-row Sprite Sheet (12 frames) for a fire impact.";
    const prompt = effectLibraryPrompt(base, "original", "sample", "");
    expect(prompt).toContain("PIXEL DENSITY: CLASSIC PIXELS");
    expect(prompt).toContain("Default logical size per frame: 64×64 pixels");
    expect(prompt).toContain("Use no more than 16 colors");
    expect(prompt).not.toContain("DETAILED EFFECT PIXEL RULES");
    expect(prompt).not.toContain("COARSE PIXELS");
    expect(effectLibraryPrompt(undefined, undefined, undefined, "Ordinary image")).toBe("Ordinary image");
    expect(effectLibraryPrompt("", "original", "sample", "")).toBe("");
  });

  it("routes material prompts by asset type and keeps user instructions literal", () => {
    const description = "snow biome, side view, $& $` $'";
    const terrain = canvasImagePresetPrompt("terrain", description);
    const tileset = canvasImagePresetPrompt("tileset", description);
    expect(terrain).toContain("MANDATORY ASSET TYPE: CONTINUOUS MAP TERRAIN");
    expect(tileset).toContain("MANDATORY ASSET TYPE: TERRAIN TILESET");
    expect(tileset).toContain("Default logical size per tile: 32×32 pixels");
    expect(tileset).toContain("With 4 columns and 4 rows, the complete sheet is 128×128 logical pixels");
    for (const preset of CANVAS_IMAGE_PRESETS.filter((candidate) => !["free", "continuous-sequence", "consistent-sequence", "character-sheet", "quick-reskin"].includes(candidate))) {
      const prompt = canvasImagePresetPrompt(preset, description);
      const requestIndex = prompt.indexOf(`${preset === "character-sheet" ? "CHARACTER DESCRIPTION" : "USER REQUEST"}: ${description}`);
      const densityIndex = prompt.indexOf("**PIXEL DENSITY: CLASSIC PIXELS**");
      const style = GLOBAL_PIXEL_ART_STYLE_REQUIREMENTS;
      const styleIndex = prompt.indexOf(style);
      expect(requestIndex).toBe(0);
      expect(densityIndex).toBeGreaterThan(requestIndex);
      expect(styleIndex).toBeGreaterThan(densityIndex);
      expect(withGlobalPixelStyle(prompt, style)).toBe(prompt);
      expect(prompt).not.toContain("{user_prompt}");
      if (preset !== "character-sheet") expect(canvasImagePresetPrompt(preset, description, "general")).not.toMatch(/pixel art/i);
    }
    expect(canvasImagePresetPrompt("monster", "slime")).toContain("Section 4 — Reactions:");
    expect(canvasImagePresetPrompt("animal", "fox")).toContain("four species-appropriate behavior poses");
    expect(canvasImagePresetPrompt("prop", "sword")).toContain("Section 3 — Functional States:");
  });

  it("sets one size, palette, and shading budget without output-width examples", () => {
    const prompt = withPixelArtStyle("USER REQUEST: wizard");
    expect(prompt).toContain("64×64 logical sprite canvas");
    expect(prompt).toContain("Use no more than 16 colors");
    expect(prompt).toContain("2–3 hard-edged tones per major material");
    expect(prompt).not.toContain("DENSITY PRIORITY");
    expect(prompt).not.toContain("DETAILED PIXELS");
    expect(prompt).not.toContain("1536-pixel output width");
    expect(prompt).not.toContain("character head");
    expect(prompt).not.toContain("each eye");
  });

  it("separates whole reference-sheet dimensions from full-body sprite budgets", () => {
    const prompt = canvasImagePresetPrompt("character-sheet", "blue-haired wizard", "pixel", 1);
    expect(prompt).toContain("entire 16:9 reference sheet on a 256×144 logical pixel canvas");
    expect(prompt).toContain("64×64 logical sprite budget");
    expect(prompt).toContain("same pixel scale and detail budget");
    expect(prompt).toContain("CHARACTER DETAIL BUDGET:");
    expect(prompt).toContain("2–3 hard-edged tones per major material");
    expect(prompt).not.toContain("coarse logical pixel grid");
    expect(prompt).not.toContain("for coarse pixels");
    expect(prompt).not.toContain("for fine pixels");
  });

  it("keeps pixel instructions relevant to each asset type", () => {
    for (const preset of ["scene", "terrain", "tileset", "building", "prop", "icon", "monster", "animal"] as const) {
      const prompt = canvasImagePresetPrompt(preset, "a silver asset", "pixel", 1);
      expect(prompt, preset).not.toContain("character head");
      expect(prompt, preset).not.toContain("each eye");
      expect(prompt, preset).not.toContain("hair locks");
      expect(prompt, preset).not.toContain("iris shading");
    }
    const panels = canvasImagePresetPrompt("consistent-sequence", "a fox in nine settings", "pixel", 1);
    expect(panels).toContain("SUBJECT DETAIL BUDGET:");
    expect(panels).not.toContain("CHARACTER DETAIL BUDGET:");
    const portrait = canvasImagePresetPrompt("portrait", "mage", "pixel", 1);
    expect(portrait).toContain("CHARACTER DETAIL BUDGET:");
    expect(portrait).not.toContain("Allow greater pixel detail");
    expect(portrait).toContain("A larger portrait does not authorize a finer pixel grid");
    expect(canvasImagePresetPrompt("side-view-character", "mage", "pixel", 1)).not.toContain("or visual style reference");
  });

  it("computes per-cell and complete-sheet dimensions for each layout", () => {
    const [sprite, scene, tile] = [64, 160, 32];
    for (const preset of ["monster", "animal"] as const) {
      const prompt = canvasImagePresetPrompt(preset, "fox", "pixel", 1);
      expect(prompt).toContain(`per sprite: ${sprite}×${sprite} pixels`);
      expect(prompt).toContain(`complete sheet is ${sprite * 4}×${sprite * 4} logical pixels`);
    }
    const tiles = canvasImagePresetPrompt("tileset", "24×24 tiles in a 3×2 atlas", "pixel", 1);
    expect(tiles).toContain(`per tile: ${tile}×${tile} pixels`);
    expect(tiles).toContain(`complete sheet is ${tile * 4}×${tile * 4} logical pixels`);
    expect(tiles).toContain("An explicit user tile size or atlas layout overrides these defaults");
    const panels = canvasImagePresetPrompt("consistent-sequence", "fox", "pixel", 1);
    expect(panels).toContain(`per panel: ${scene}×${scene} pixels`);
    expect(panels).toContain(`complete sheet is ${scene * 3}×${scene * 3} logical pixels`);
    const prop = canvasImagePresetPrompt("prop", "sword", "pixel", 1);
    expect(prop).toContain(`per view: ${sprite}×${sprite} pixels`);
    expect(prop).toContain(`complete sheet is ${sprite * 4}×${sprite * 3} logical pixels`);
  });

  it("simplifies each classic asset by function without losing animation, tile, or reskin contracts", () => {
    const prompt = (preset: Parameters<typeof canvasImagePresetPrompt>[0]) => canvasImagePresetPrompt(preset, "silver mage $& $'", "pixel", 2);
    expect(prompt("character-sheet")).toContain("Close-ups must not reintroduce engraving");
    expect(prompt("portrait")).toContain("without separate iris shading or multiple glints");
    for (const preset of ["monster", "animal"] as const) {
      expect(prompt(preset)).toContain("omit individual hairs, repeated scales");
      expect(prompt(preset)).toContain("Preserve species, anatomy, limbs");
    }
    for (const preset of ["scene", "terrain", "tileset", "building"] as const) {
      expect(prompt(preset)).toContain("Omit individual leaves, dense grass blades, tiny bricks");
    }
    for (const preset of ["scene", "building"] as const) {
      expect(prompt(preset)).toContain("Preserve composition, perspective");
    }
    for (const preset of ["terrain", "tileset"] as const) {
      expect(prompt(preset)).not.toContain("Preserve composition");
      expect(prompt(preset)).toContain("TERRAIN DETAIL BUDGET:");
      expect(prompt(preset)).toContain("not a base image to restyle");
      expect(canvasImagePresetPrompt(preset, "", "pixel", 1)).toContain("USER REQUEST: Derive the terrain biome");
    }
    expect(prompt("tileset")).toContain("All cells must have identical square dimensions");
    expect(prompt("multi-angle")).toContain("3-column by 3-row grid");
    expect(prompt("multi-angle")).toContain("top-down overhead view looking straight down");
    expect(prompt("multi-angle")).toContain("front-left three-quarter view, front view facing the viewer, front-right three-quarter view");
    expect(prompt("multi-angle")).toContain("complete sheet is 192×192 logical pixels");
    expect(prompt("multi-angle")).toContain("SUBJECT DETAIL BUDGET:");
    for (const section of ["MAP LAYOUT", "MATERIAL DISTRIBUTION", "ROADS AND PATHS", "WATER", "TERRAIN BOUNDARIES"]) {
      expect(prompt("terrain")).toContain(section);
    }
    expect(prompt("terrain")).toContain("not a scene illustration, story moment");
    for (const preset of ["prop", "icon"] as const) {
      expect(prompt(preset)).toContain("Preserve functional silhouette");
      expect(prompt(preset)).toContain("Merge engraving, gems, reflections");
    }
    expect(prompt("continuous-sequence")).toContain("ANIMATION DETAIL BUDGET:");
    expect(prompt("consistent-sequence")).toContain("SUBJECT DETAIL BUDGET:");
    expect(prompt("consistent-sequence")).toContain("ENVIRONMENT DETAIL BUDGET:");
    expect(prompt("quick-reskin")).toContain("Keep the same subject, silhouette, pose");
    expect(prompt("quick-reskin")).toContain("second reference image as the clothing design");
  });

  it("keeps scene prompts ordered and separate from animation cycles", () => {
    const description = "A winged fox enters a forest, finds ruins, then lights a torch. $& $'";
    const prompt = canvasImagePresetPrompt("consistent-sequence", description);
    expect(prompt).toContain(`USER REQUEST: ${description}`);
    expect(prompt).toContain("SUBJECT AND DETAILS: Preserve the subject identity");
    expect(prompt).toContain("Arrange exactly nine panels in a clean 3-column by 3-row grid");
    expect(prompt).toContain("per panel: 160×160 pixels");
    expect(prompt).toContain("Do not automatically turn the nine panels into an animation sprite sheet");
    expect(consistentScenesPrompt(description, "Red coat, white tail, two wings")).toContain("SUBJECT AND DETAILS: Red coat, white tail, two wings");
  });
});
