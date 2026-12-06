// `omg gen` and `omg models`: plugins' models (entries that `provides` the media) and, while it is set up, the old
// app's (test/fixtures/fake-legacy.ts), behind one command.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { canvasModule, generateModule, legacyModule, pluginsModule, projectModule, providersModule, readPicture, startEngine, writePicture, type EngineModule, type RunningEngine } from "../packages/engine/src/index.ts";
import { fakeModel } from "./fakes.ts";

const fake = path.resolve(import.meta.dirname, "fixtures/fake-legacy.ts");
const codex = { command: [process.execPath, path.resolve(import.meta.dirname, "fixtures/fake-codex.ts")] };
let home: string;
let game: string;
let engine: RunningEngine | undefined;

// A picture plugin: two models and their ratios; a blue square on magenta, so --transparent has something to remove.
// "slow" waits until the job is cancelled.
const ENTRIES = `
import fs from "node:fs";
const sprite = fs.readFileSync(new URL("./sprite.png", import.meta.url));
export default [
  { name: "draw", summary: "Draw a picture", risk: "paid", scope: "project", provides: "image", positional: ["prompt"],
    input: { type: "object", properties: { prompt: { type: "string" }, model: { enum: ["sketch", "paint"], default: "sketch" }, aspectRatio: { enum: ["1:1", "16:9"] } }, required: ["prompt"] },
    run: async (input, host) => {
      if (input.prompt.includes("slow")) await new Promise((resolve, reject) => host.signal.addEventListener("abort", () => reject(new Error("stopped"))));
      const file = await host.save("drawing.png", sprite);
      return { text: "Drew " + file.split("/").pop(), data: { prompt: input.prompt, model: input.model, aspectRatio: input.aspectRatio ?? null } };
    } },
  { name: "beep", summary: "Make a beep", risk: "paid", scope: "project", provides: "audio",
    input: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
    run: async (_, host) => ({ text: "Beeped", files: [await host.save("beep.txt", "beep")] }) },
];
`;

const sprite = () => {
  const data = new Uint8Array(32 * 32 * 4);
  for (let pixel = 0; pixel < 32 * 32; pixel++) {
    const [x, y] = [pixel % 32, Math.floor(pixel / 32)];
    data.set(x >= 8 && x < 24 && y >= 8 && y < 24 ? [30, 60, 220, 255] : [255, 0, 255, 255], pixel * 4);
  }
  return { width: 32, height: 32, data };
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-gen-")));
  game = path.join(home, "game");
  mkdirSync(game);
  writeFileSync(path.join(game, "ohmygame.json"), "{}");
  const source = path.join(home, "pics");
  mkdirSync(source);
  writeFileSync(path.join(source, "omg-plugin.json"), JSON.stringify({ name: "pics", version: "1.0.0", description: "Pictures for tests", entries: "./entries.mjs" }));
  writeFileSync(path.join(source, "entries.mjs"), ENTRIES);
  await writePicture(path.join(source, "sprite.png"), sprite());
});

afterEach(async () => {
  await engine?.close();
  engine = undefined;
  rmSync(home, { recursive: true, force: true });
});

const start = async (...extra: EngineModule[]) => {
  engine = await startEngine({ home, modules: [projectModule(), ...extra, canvasModule(), pluginsModule(), generateModule({ codex })] });
  await client().run("plugin_add", { source: path.join(home, "pics") }, { yes: true });
};
const client = (cwd = game) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
const context = () => ({ home, cwd: game, signal: new AbortController().signal, progress: () => {} });

describe("with plugins", () => {
  test("models lists what plugins provide; gen runs the default or the one asked for", async () => {
    await start();
    const models = await client().run("models", { media: "image" });
    // Codex Image first, when there is a Codex.
    expect(models.text).toBe("image:\n  codex/codex-image  Codex Image  (default)\n  pics/sketch\n  pics/paint");
    expect((await client().run("models", { media: "audio" })).text).toContain("pics/beep  (default)");

    const first = await client().run("gen_image", { prompt: "a ship", model: "pics/sketch" });
    // What the picture is, so the agent doesn't open it to check.
    expect(first.text).toBe("Drew drawing.png\n.ohmygame/media/plugins/pics/drawing.png: 32 × 32 PNG, no transparency.");
    expect(first.data).toMatchObject({ model: "pics/sketch", prompt: "a ship", aspectRatio: null });
    expect(first.files).toEqual([path.join(game, ".ohmygame/media/plugins/pics/drawing.png")]);
    expect((await client().run("gen_image", { prompt: "a ship", model: "pics/paint", aspectRatio: "16:9" })).data).toMatchObject({ model: "pics/paint", aspectRatio: "16:9" });

    // The setting picks the default.
    // A folder setting takes ~ as a shell would, for the web page's settings.
    expect((await client().run("config_set", { key: "legacy.root", value: "~/apps/ohmygame" })).data).toEqual({ key: "legacy.root", value: path.join(os.homedir(), "apps/ohmygame") });
    await client().run("config_unset", { key: "legacy.root" });
    await client().run("config_set", { key: "gen.image", value: "pics/paint" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/paint" });
    expect((await client().run("models", { media: "image" })).text).toBe("image:\n  codex/codex-image  Codex Image\n  pics/sketch\n  pics/paint  (default)");
  });

  test("an image provider added by its address is a model gen runs, with its key", async () => {
    const service = await fakeModel();
    try {
      await start(providersModule());
      await expect(client().run("provider_add", { name: "Pixel Place", url: service.url, api: "openai-images" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      const added = await client().run("provider_add", { name: "Pixel Place", url: `${service.url}/`, api: "openai-images", models: ["px-1", "px-2"], key: "px-key" });
      expect(added.text).toBe("Added Pixel Place (pixel-place): 2 models, px-1, px-2\nUse it: omg gen image --model pixel-place/px-1");
      expect(JSON.stringify(added)).not.toContain("px-key");
      expect((await client().run("models", { media: "image" })).text).toContain("  pixel-place/px-1\n  pixel-place/px-2");
      const drawn = await client().run("gen_image", { prompt: "a cat", model: "pixel-place/px-2", aspectRatio: "3:2" });
      expect(drawn.text).toMatch(/^Drew it with Pixel Place px-2:\n\.ohmygame\/media\/pixel-place\/px-2-[0-9a-f]{10}\.png: 1 × 1 PNG/);
      expect(service.requests.at(-1)).toMatchObject({ model: "px-2", key: "Bearer px-key", messages: [{ content: "a cat (1536x1024)" }] });
      expect(((await client().run("providers")).data as { providers: unknown[] }).providers).toContainEqual({ id: "pixel-place", title: "Pixel Place", kinds: ["image"], set: true, custom: { url: service.url, api: "openai-images", models: ["px-1", "px-2"] } });

      expect((await client().run("provider_remove", { provider: "pixel-place" })).text).toBe("Removed Pixel Place with its key");
      expect((await client().run("models", { media: "image" })).text).not.toContain("pixel-place");
      await expect(client().run("provider_remove", { provider: "openai" })).rejects.toMatchObject({ body: { code: "not_found", message: expect.stringContaining("comes with OhMyGame") } });
    } finally {
      await service.close();
    }
  });

  test("an unknown model or a setting the model doesn't take is refused, not ignored", async () => {
    await start();
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/oil" })).rejects.toMatchObject({ body: { code: "not_found", next: "omg models image" } });
    // The model's own name is enough when one plugin has it, as agents often write it.
    expect((await client().run("gen_image", { prompt: "a ship", model: "sketch" })).data).toMatchObject({ model: "pics/sketch" });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", resolution: "2K" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "pics/sketch takes no resolution." } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", aspectRatio: "4:3" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "pics/sketch takes aspect ratio 1:1, 16:9, not 4:3." } });
    await expect(client().run("gen_video", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable" } });
  });

  test("--save-as copies it into the game and --transparent removes the background", async () => {
    await start();
    mkdirSync(path.join(game, "src"));
    const saved = await client(path.join(game, "src")).run("gen_image", { prompt: "a ship", model: "pics/sketch", saveAs: "../assets/ship.jpg" });
    expect(saved.text).toContain("Copied to ../assets/ship.png (the file is .png).");
    expect(existsSync(path.join(game, "assets/ship.png"))).toBe(true);
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", saveAs: "../away.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    const clear = await client().run("gen_image", { prompt: "a ship.", model: "pics/sketch", transparent: true, saveAs: "assets/clear.png" });
    expect((clear.data as { prompt: string }).prompt).toMatch(/^a ship\. Draw it on a plain, flat, solid magenta/);
    expect(clear.text).toContain("Removed the #ff00ff background");
    const picture = await readPicture(path.join(game, "assets/clear.png"));
    expect(picture.data[3]).toBe(0);
    expect(clear.files).toContain(path.join(game, "assets/clear.png"));
  });

  test("a paid card names the plugin's model, and cancelling stops the plugin", async () => {
    await start();
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship", model: "pics/paint" }, context())).toEqual({ model: "pics/paint", free: false, note: "The pics plugin runs it on your pics account; OhMyGame doesn't know the price." });
    const started = await client().call("gen_image", { prompt: "slow", model: "pics/sketch" }, { wait: 100 });
    if (!("job" in started)) throw new Error("expected a job");
    await client().cancel(started.job.id);
    let state = await client().job(started.job.id);
    for (let attempt = 0; attempt < 50 && "job" in state && state.job.status === "running"; attempt++) state = await client().job(started.job.id, 100);
    expect(state).toMatchObject({ error: { code: "cancelled" } });
  });
});

describe("on the canvas", () => {
  const json = (name: string) => JSON.parse(readFileSync(path.join(game, name), "utf8"));
  const boardFile = () => {
    const index = json("canvas/index.json");
    return json(`canvas/boards/${index.boards[0].id}.json`) as { nodes: { id: string; type: string; data: Record<string, any> }[] };
  };

  test("gen puts what it makes on the canvas, as a node with its prompt, model and file", async () => {
    await start();
    const made = await client().run("gen_image", { prompt: "a ship", model: "pics/sketch", aspectRatio: "16:9", title: "Ship" });
    const node = boardFile().nodes[0]!;
    expect(made.data).toMatchObject({ node: node.id });
    expect(node).toMatchObject({ type: "image", title: "Ship", data: { prompt: "a ship", model: { provider: "pics", id: "sketch" }, params: { resolution: "1K", aspectRatio: "16:9" }, images: [] } });
    expect(json(".ohmygame/assets.json").assets[node.data.assetId]).toEqual({ name: "drawing.png", path: ".ohmygame/media/plugins/pics/drawing.png", origin: "generated", prompt: "a ship" });
    const [job] = readdirSync(path.join(game, ".ohmygame/jobs")).map((name) => json(`.ohmygame/jobs/${name}`));
    expect(job).toMatchObject({ toolId: "generate-image", status: "succeeded", title: "a ship", context: { nodeId: node.id }, model: { provider: "pics", id: "sketch" }, run: { files: [{ assetId: node.data.assetId }] } });
    // Codex Image is named as the app names it, so the app knows the node's model too.
    await client().run("gen_image", { prompt: "a rock", node: node.id });
    expect(boardFile().nodes).toHaveLength(1);
    expect(boardFile().nodes[0]!.data).toMatchObject({ prompt: "a rock", model: { provider: "codex-cli", id: "codex-image" } });
    await expect(client().run("gen_image", { prompt: "a rock", node: "nope" })).rejects.toMatchObject({ body: { code: "not_found" } });
  });

  test("canvas gen runs nodes as they are: their prompt, the text they read, their model and pictures", async () => {
    await start();
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "text", id: "note", data: { text: "A red ship." } },
        { op: "add", type: "image", id: "hero", data: { prompt: "pixel art", model: { provider: "pics", id: "paint" }, params: { aspectRatio: "16:9" } } },
        { op: "connect", from: "note", to: "hero" },
        { op: "add", type: "image", id: "odd", data: { prompt: "x", model: { provider: "acme", id: "x" } } },
        { op: "add", type: "image", id: "later", data: { prompt: "y", model: { provider: "codex-cli", id: "codex-image" } } },
        // A shape Codex Image doesn't draw: drawn at 3:2 and cropped.
        { op: "add", type: "image", id: "wide", data: { prompt: "a wide sky", model: { provider: "codex-cli", id: "codex-image" }, params: { aspectRatio: "16:9" } } },
        { op: "connect", from: "odd", to: "later" },
      ],
    });
    const ran = await client().run("canvas_gen", { nodes: ["hero", "odd", "later", "wide"] });
    expect(ran.text.split("\n")).toEqual([
      "hero: .ohmygame/media/plugins/pics/drawing.png",
      "odd: failed: No image model acme/x. Models: codex/codex-image, pics/sketch, pics/paint.",
      "later: skipped: odd failed",
      expect.stringMatching(/^wide: \.ohmygame\/media\/codex\/codex-.+\.png$/),
    ]);
    const hero = boardFile().nodes.find((node) => node.id === "hero")!;
    // The node's own settings stay; what ran read the note too.
    expect(hero.data).toMatchObject({ prompt: "pixel art", promptSource: { type: "node", nodeId: "note" }, assetId: expect.any(String) });
    expect(json(".ohmygame/assets.json").assets[hero.data.assetId].prompt).toBe("A red ship.\n\npixel art");
    await expect(client().run("canvas_gen", { nodes: ["odd"] })).rejects.toMatchObject({ body: { code: "failed" } });
    await expect(client().run("canvas_gen", { nodes: ["note"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("makes nothing to run") } });
  });

  test("canvas gen runs a node after the ones it reads, and asks once for them all", async () => {
    await start();
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "hero", data: { prompt: "a hero", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "pose", data: { prompt: "the hero jumping", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "sky", data: { prompt: "a sky", model: { provider: "pics", id: "paint" } } },
        { op: "connect", from: "hero", to: "pose" },
      ],
    });
    const cost = await engine!.catalog.get("canvas_gen")!.cost!({ nodes: ["pose", "hero", "sky"] }, context());
    expect(cost).toMatchObject({ model: "3 runs on pics/sketch, pics/paint", free: false });
    // Named first, pose still waits for hero's picture, and reads it.
    const ran = await client().run("canvas_gen", { nodes: ["pose", "hero", "sky"] });
    expect(ran.text.split("\n")).toEqual(["pose: .ohmygame/media/plugins/pics/drawing.png", "hero: .ohmygame/media/plugins/pics/drawing.png", "sky: .ohmygame/media/plugins/pics/drawing.png"]);
    const nodes = boardFile().nodes;
    const hero = nodes.find((node) => node.id === "hero")!;
    const pose = nodes.find((node) => node.id === "pose")!;
    expect(pose.data.images).toEqual([{ type: "node", nodeId: "hero" }]);
    // Run before hero had a picture, pose would have failed for reading nothing.
    expect(hero.data.assetId).toBeTruthy();
    expect(pose.data.assetId).toBeTruthy();
    // Nodes that read each other can't run.
    await client().run("canvas_edit", { edits: [{ op: "connect", from: "pose", to: "hero" }] });
    await expect(client().run("canvas_gen", { nodes: ["hero", "pose"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("read each other") } });
  });
});

describe("Codex Image", () => {
  afterEach(() => {
    delete process.env.FAKE_CODEX_THREAD;
    delete process.env.FAKE_CODEX_OLD;
  });

  test("draws in a sealed thread, saves into the project's media, and costs nothing extra", async () => {
    await start();
    process.env.FAKE_CODEX_THREAD = path.join(home, "thread.json");
    mkdirSync(path.join(game, "art"));
    writeFileSync(path.join(game, "art/hero.png"), "not really");
    const made = await client().run("gen_image", { prompt: "a red ship", images: ["art/hero.png"] });
    expect(made.text).toMatch(/^Drew it with Codex Image:\n\.ohmygame\/media\/codex\/codex-[\d-]+-[0-9a-f]+\.png: 1 × 1 PNG, transparent background\.$/);
    expect(path.relative(game, made.files![0]!)).toMatch(/^\.ohmygame\/media\/codex\/codex-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(made.data).toMatchObject({ model: "codex/codex-image", revisedPrompt: "a red ship (pictures: hero.png)" });
    expect(readFileSync(made.files![0]!).subarray(1, 4).toString()).toBe("PNG");
    const thread = JSON.parse(readFileSync(path.join(home, "thread.json"), "utf8"));
    expect(thread).toMatchObject({ ephemeral: true, approvalPolicy: "never", permissions: "ohmygame-image" });
    expect(thread.config).toMatchObject({ "features.shell_tool": false, "features.image_generation": true, "mcp_servers.mine.enabled": false, web_search: "disabled" });
    expect(thread.cwd).not.toBe(game);
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship" }, context())).toEqual({ model: "Codex Image", free: true, note: "No extra cost: it runs on your own Codex sign-in." });
    // Its three sizes, asked for in the request; others are refused with what it takes (H1 in M8: every agent asked for one).
    expect((await client().run("gen_image", { prompt: "a tall sky", aspectRatio: "2:3" })).data).toMatchObject({ revisedPrompt: "a tall sky\n\nMake it a portrait picture, 1024×1536." });
    // Other shapes: drawn at the nearest size and cropped around the middle (the border's top and bottom go).
    const wide = await client().run("gen_image", { prompt: "a wide sky", aspectRatio: "16:9" });
    expect(wide.text).toMatch(/^Drew it with Codex Image at 3:2 \(1536×1024\) and cropped the middle to 16:9 \(1536×864\):\n.+: 1536 × 864 PNG, no transparency\.$/);
    expect(wide.data).toMatchObject({ revisedPrompt: "a wide sky\n\nMake it a landscape picture, 1536×1024. It will be cropped to 16:9 (1536×864) around the middle, so keep everything that matters inside that." });
    const cropped = await readPicture(wide.files![0]!);
    expect([cropped.width, cropped.height, [...cropped.data.subarray(0, 4)], [...cropped.data.subarray(4 * 5, 4 * 6)]]).toEqual([1536, 864, [255, 0, 0, 255], [0, 0, 255, 255]]);
    expect((await client().run("gen_image", { prompt: "a tower", aspectRatio: "9:16" })).text).toMatch(/^Drew it with Codex Image at 2:3 \(1024×1536\) and cropped the middle to 9:16 \(864×1536\):\n.+: 864 × 1536 PNG, no transparency\.$/);
    await expect(client().run("gen_image", { prompt: "a sky", aspectRatio: "7:3" })).rejects.toMatchObject({ body: { message: expect.stringMatching(/^codex\/codex-image takes aspect ratio 1:1, 3:2, 2:3, 16:9, .+, not 7:3\.$/) } });
  });

  test("says why when Codex makes no picture, is too old, or isn't there", async () => {
    await start();
    await expect(client().run("gen_image", { prompt: "refuse" })).rejects.toThrow("Codex made no picture");
    process.env.FAKE_CODEX_OLD = "1";
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toThrow("This Codex is too old for Codex Image");
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), generateModule({ codex: { command: [path.join(home, "no-codex")] } })] });
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toThrow("Codex isn't installed on this computer. Install it with `npm install -g @openai/codex` and sign in with `codex login`, or set OMG_CODEX to where it is.");
  });

  test("without Codex it isn't the default, and with nothing else gen says the ways to get pictures", async () => {
    process.env.OMG_CODEX = "no-codex-here";
    try {
      engine = await startEngine({ home, modules: [projectModule(), canvasModule(), pluginsModule(), generateModule({})] });
      await client().run("plugin_add", { source: path.join(home, "pics") }, { yes: true });
      expect((await client().run("models", { media: "image" })).text).toBe("image:\n  codex/codex-image  Codex Image\n  pics/sketch  (default)\n  pics/paint");
      await engine!.close();
      engine = await startEngine({ home, modules: [projectModule(), generateModule({})] });
      await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({
        body: { message: "Nothing here makes images yet. Sign in to OhMyGame (`omg login`) for its models, connect an image provider in Settings → Providers (`omg provider key <provider> <key>`), or install Codex (`npm install -g @openai/codex`) to draw with your Codex sign-in.", next: "omg login" },
      });
    } finally {
      delete process.env.OMG_CODEX;
    }
  });
});

describe("with the OhMyGame app", () => {
  const calls = () => readFileSync(path.join(home, "legacy/calls.log"), "utf8").trim().split("\n");
  const settled = async () => {
    for (let attempt = 0; attempt < 100 && !engine!.catalog.get("legacy_generate_image"); attempt++) await delay(100);
  };

  test("the app's default stays the default, its models are listed, and --model reaches it", async () => {
    await start(legacyModule({ command: { command: [process.execPath, fake], cwd: home } }));
    await settled();
    const models = (await client().run("models", { media: "image" })).text;
    expect(models).toContain("codex/codex-image  Codex Image  (default)");
    expect(models).not.toContain("codex-cli/");
    expect(models).toContain("fake/fake-image  Fake Image  (OhMyGame app)");
    expect(models).toContain("pics/sketch");
    expect((await client(home).run("models", { media: "image" })).text).toContain("The OhMyGame app's models show in a project folder.");

    expect((await client().run("gen_image", { prompt: "a cat", aspectRatio: "16:9" })).text).toBe("Generated image saved to assets/image.png in game");
    await client().run("gen_image", { prompt: "a dog", model: "fake/fake-image" });
    expect((await client().run("gen_image", { prompt: "a ship", model: "pics/paint" })).data).toMatchObject({ model: "pics/paint" });
    const generated = calls().filter((line) => line.startsWith("generate_image "));
    expect(generated.map((line) => JSON.parse(line.slice("generate_image ".length)))).toEqual([
      { prompt: "a cat", aspectRatio: "16:9" },
      { prompt: "a dog", imageModel: { provider: "fake", id: "fake-image" } },
    ]);
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a cat" }, context())).toMatchObject({ model: "Codex Image", free: true });

    // A canvas node set to one of the app's models runs in the app.
    await client().run("canvas_edit", { edits: [{ op: "add", type: "image", id: "cat", data: { prompt: "a cat", model: { provider: "fake", id: "fake-image" } } }] });
    await client().run("canvas_gen", { nodes: ["cat"] });
    expect(calls().find((line) => line.startsWith("generate_canvas_media "))).toMatch(/"nodeIds":\["cat"\]/);
  }, 20_000);
});
