import { describe, expect, it } from "vitest";
import { migrateNodeParams } from "../src/shared/canvas-node-params.js";
import { migrateSavedNodes } from "../src/shared/canvas-preset-fields.js";
import { canvasImagePresetPrompt } from "../src/shared/canvas-image-presets.js";
import { nodeRecipe, type MediaNode } from "../src/daemon/media-generation.js";

const model = { provider: "fal", id: "m" };
const recipe = async (node: unknown) => JSON.stringify((await nodeRecipe(node as MediaNode, () => "art/source.png", async () => undefined)).request);

describe("node settings in params", () => {
  // Output reuse compares a hash of the request, so a moved node must ask for exactly what it asked before.
  it("moves settings saved at the top of data into params without changing the request", async () => {
    const { value, migrated } = migrateNodeParams({ nodes: [
      { id: "image", type: "image", data: { prompt: "Hero", promptExpanded: true, images: [], model, aspectRatio: "16:9", modelParams: { view: "side", directions: 8 }, resolution: "2K", params: { directions: 4 } } },
      { id: "video", type: "video", data: { prompt: "Waves", model, duration: 4, resolution: "720p", aspectRatio: "16:9", references: [] } },
      { id: "audio", type: "audio", data: { prompt: "Hello", kind: "speech", model, loop: false, speed: 20, voiceId: "amy" } },
      { id: "mesh", type: "model-3d", data: { operation: "text", prompt: "Boat", model, images: [], options: { textureQuality: "high", pose: "t-pose" }, pbr: true, texture: true, targetPolycount: 20_000 } },
      { id: "walk", type: "animate-3d", data: { model, source: { type: "library", assetId: "a" }, actionIds: ["walk"], options: { animateInPlace: true }, heightMeters: 1.8 } },
      { id: "note", type: "text", data: { text: "", instruction: "", reasoningLevel: "high" } },
      { id: "done", type: "image", data: { prompt: "", images: [], params: { resolution: "1K", aspectRatio: "1:1" } } },
    ] });

    expect(migrated).toEqual(["image", "video", "audio", "mesh", "walk", "note"]);
    expect(value.nodes.map((node) => node.data)).toEqual([
      { prompt: "Hero", promptExpanded: true, images: [], model, params: { resolution: "2K", aspectRatio: "16:9", view: "side", directions: 4 } },
      { prompt: "Waves", model, references: [], params: { resolution: "720p", aspectRatio: "16:9", duration: 4 } },
      { prompt: "Hello", kind: "speech", model, params: { voiceId: "amy", speed: 20, loop: false } },
      { operation: "text", prompt: "Boat", model, images: [], params: { targetPolycount: 20_000, texture: true, pbr: true, textureQuality: "high", pose: "t-pose" } },
      { model, source: { type: "library", assetId: "a" }, actionIds: ["walk"], params: { heightMeters: 1.8, animateInPlace: true } },
      { text: "", instruction: "", params: { reasoningLevel: "high" } },
      { prompt: "", images: [], params: { resolution: "1K", aspectRatio: "1:1" } },
    ]);
    expect(await Promise.all(value.nodes.slice(0, 5).map(recipe))).toEqual([
      '{"prompt":"Hero","resolution":"2K","aspectRatio":"16:9","imageModel":{"provider":"fal","id":"m"},"params":{"view":"side","directions":4}}',
      '{"prompt":"Waves","model":{"provider":"fal","id":"m"},"resolution":"720p","aspectRatio":"16:9","duration":4,"references":[]}',
      '{"voiceId":"amy","speed":20,"prompt":"Hello","kind":"speech","model":{"provider":"fal","id":"m"},"loop":false}',
      '{"model":{"provider":"fal","id":"m"},"targetPolycount":20000,"texture":true,"pbr":true,"operation":"text","prompt":"Boat","options":{"textureQuality":"high","pose":"t-pose"}}',
      '{"model":{"provider":"fal","id":"m"},"options":{"animateInPlace":true},"path":"art/source.png","actionIds":["walk"],"heightMeters":1.8}',
    ]);
    expect(migrateNodeParams(value).value).toBe(value);
  });
  it("keeps a node's own settings over a model's of the same name, and leaves malformed ones to be refused", () => {
    const { value } = migrateNodeParams({ nodes: [
      { id: "named", type: "image", data: { resolution: "1K", aspectRatio: "1:1", modelParams: { resolution: 512, view: "side" } } },
      { id: "broken", type: "image", data: { resolution: "1K", aspectRatio: "1:1", modelParams: "side" } },
    ] });
    expect(value.nodes.map((node) => node.data)).toEqual([
      { params: { resolution: "1K", aspectRatio: "1:1", view: "side" } },
      { modelParams: "side", params: { resolution: "1K", aspectRatio: "1:1" } },
    ]);
  });
  it("writes preset settings into the prompt, taking in a linked text node, and keeps a link it can't read", () => {
    const params = { resolution: "1K", aspectRatio: "1:1" };
    const saved = { nodes: [
      { id: "notes", type: "text", data: { text: "An ancient tree spirit", instruction: "" } },
      { id: "linked", type: "image", data: { prompt: "guardian", presetId: "monster", materialStyle: "general", promptSource: { type: "node", nodeId: "notes" }, params, images: [] } },
      { id: "elsewhere", type: "image", data: { prompt: "guardian", presetId: "monster", promptSource: { type: "node", nodeId: "doc" }, params, images: [] } },
      { id: "ready", type: "image", data: { prompt: " As written ", presetId: "monster", promptExpanded: true, params, images: [] } },
      // Settings this version doesn't know stay, so the board is still refused rather than changed.
      { id: "typo", type: "image", data: { prompt: "Tower", presetId: "buildng", params, images: [] } },
    ] };
    const value = migrateSavedNodes(saved);
    expect(value.nodes.slice(1).map((node) => node.data)).toEqual([
      { prompt: canvasImagePresetPrompt("monster", "An ancient tree spirit\n\nguardian", "general"), params, images: [] },
      { prompt: canvasImagePresetPrompt("monster", "guardian"), promptSource: { type: "node", nodeId: "doc" }, params, images: [] },
      { prompt: "As written", params, images: [] },
      { prompt: "Tower", presetId: "buildng", params, images: [] },
    ]);
    expect(migrateSavedNodes(value)).toBe(value);
  });
});
