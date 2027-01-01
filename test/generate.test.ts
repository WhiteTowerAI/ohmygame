// `omg gen` and `omg models`: plugins' models (entries that `provides` the media) and Codex Image, behind one command.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { CHAT_HEADER, CWD_HEADER, type CanvasBoardData, type CanvasChangedEvent, type EngineEvent, type JobFinishedEvent } from "../packages/protocol/src/index.ts";
import { canvasModule, generateModule, pluginsModule, projectModule, providerKeys, providersModule, readPicture, startEngine, writePicture, type EngineModule, type RunningEngine } from "../packages/engine/src/index.ts";
import { classifyFailure, sealedAntigravityImageSettings } from "../packages/engine/src/generate/antigravity-image.ts";
import { sealedCodexImageConfig } from "../packages/engine/src/generate/codex-image.ts";
import { askFirst } from "../packages/engine/src/core/consent.ts";
import { defineEntry } from "../packages/engine/src/core/entry.ts";
import { EngineError } from "../packages/engine/src/core/errors.ts";
import { customImageEntry, customVideoEntry } from "../packages/engine/src/providers/custom-media.ts";
import { cleanModelConfig, mergeModelConfigs } from "../packages/engine/src/providers/custom.ts";
import { piHasKey } from "../packages/engine/src/providers/module.ts";
import { mediaUsageRows } from "../packages/engine/src/generate/usage.ts";
import { readBoard, writeBoard } from "../packages/engine/src/canvas/store.ts";
import { fakeModel, linkIfAllowed } from "./fakes.ts";

const codex = { command: [process.execPath, path.resolve(import.meta.dirname, "fixtures/fake-codex.ts")] };
const agyCommand = [process.execPath, path.resolve(import.meta.dirname, "fixtures/fake-agy.ts")];
let home: string;
let game: string;
let engine: RunningEngine | undefined;
let previousAgy: string | undefined;

// A picture plugin: two models and their ratios; a blue square on magenta.
// "slow" waits until the job is cancelled.
const ENTRIES = `
import fs from "node:fs";
const sprite = fs.readFileSync(new URL("./sprite.png", import.meta.url));
export default [
  { name: "draw", summary: "Draw a picture", risk: "paid", scope: "project", provides: "image", positional: ["prompt"],
    input: { type: "object", properties: { prompt: { type: "string" }, model: { enum: ["sketch", "paint"], default: "sketch" }, aspectRatio: { enum: ["1:1", "16:9"] }, steps: { type: "integer", minimum: 1, maximum: 50 } }, required: ["prompt"], additionalProperties: false,
      allOf: [{ if: { properties: { model: { const: "paint" } } }, then: { properties: { steps: { maximum: 20 } } } }] },
    run: async (input, host) => {
      if (input.prompt.includes("slow")) await new Promise((resolve, reject) => host.signal.addEventListener("abort", () => reject(new Error("stopped"))));
      if (input.prompt.includes("held")) await new Promise((resolve) => setTimeout(resolve, 1500));
      const file = await host.save(input.steps ? "drawing-" + input.steps + ".png" : "drawing.png", sprite);
      return { text: "Drew " + file.split(/[\\\\/]/).pop(), data: { prompt: input.prompt, model: input.model, aspectRatio: input.aspectRatio ?? null } };
    } },
  { name: "beep", summary: "Make a beep", risk: "paid", scope: "project", provides: "audio",
    input: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
    run: async (_, host) => ({ text: "Beeped", files: [await host.save("beep.txt", "beep")] }) },
  { name: "mesh", summary: "Make a 3D mesh from pictures or another mesh (no prompt)", risk: "paid", scope: "project", provides: "3d",
    input: { type: "object", properties: { images: { type: "array", items: { type: "string" } }, source: { type: "string" } }, additionalProperties: false },
    run: async (input, host) => ({ text: "Meshed", data: { images: input.images ?? [], source: input.source ?? null }, files: [await host.save(input.source ? "remesh.glb" : "mesh.glb", "glb")] }) },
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
  previousAgy = process.env.OMG_ANTIGRAVITY;
  process.env.OMG_ANTIGRAVITY = "no-agy-here";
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
  if (previousAgy === undefined) delete process.env.OMG_ANTIGRAVITY;
  else process.env.OMG_ANTIGRAVITY = previousAgy;
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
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
    // Codex Image first, when there is a Codex: it costs nothing extra.
    expect(models.text).toBe(
      "image:\n  codex/codex-image  Codex Image  (default)  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    expect((await client().run("models", { media: "audio" })).text).toContain("pics/beep  (default)");

    const first = await client().run("gen_image", { prompt: "a ship", model: "pics/sketch" });
    // What the picture is, so the agent doesn't open it to check.
    expect(first.text).toBe("Drew drawing.png\n.ohmygame/media/plugins/pics/drawing.png: 32 × 32 PNG, no transparency.");
    expect(first.data).toMatchObject({ model: "pics/sketch", prompt: "a ship", aspectRatio: null });
    expect(first.files).toEqual([path.join(game, ".ohmygame/media/plugins/pics/drawing.png")]);
    expect(mediaUsageRows(home)).toEqual([expect.objectContaining({ project: game, media: "image", model: "pics/sketch", count: 1 })]);
    expect((await client().run("gen_image", { prompt: "a ship", model: "pics/paint", aspectRatio: "16:9" })).data).toMatchObject({ model: "pics/paint", aspectRatio: "16:9" });
    // Each model's settings, for the canvas: what one model alone allows comes from the entry's allOf.
    const settings = (name: string) => ((models.data as { media: { models: { name: string; settings: object }[] }[] }).media[0]!.models.find((model) => model.name === name)!.settings);
    expect(settings("pics/sketch")).toEqual({ aspectRatio: { enum: ["1:1", "16:9"] }, steps: { type: "integer", minimum: 1, maximum: 50 } });
    expect(settings("pics/paint")).toMatchObject({ steps: { maximum: 20 } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/paint", options: { steps: 30 } })).rejects.toMatchObject({ body: { message: expect.stringContaining("/steps must be") } });
    // options.model cannot silently override the confirmed/recorded --model identity.
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", options: { model: "paint" } })).rejects.toMatchObject({
      body: { code: "invalid_input", message: "Pass --model instead of options.model." },
    });

    // Conditional `allOf` `else: { not: { required: [...] } }` omits forbidden properties from non-matching models' settings,
    // and entries that support `other` report the effective `other` model in cost confirmation, usage, and returned data.
    const routerDir = path.join(home, "router");
    mkdirSync(routerDir);
    await writePicture(path.join(routerDir, "sprite.png"), sprite());
    writeFileSync(path.join(routerDir, "omg-plugin.json"), JSON.stringify({ name: "router", version: "1.0.0", description: "Router for tests", entries: "./entries.mjs" }));
    writeFileSync(
      path.join(routerDir, "entries.mjs"),
      `import fs from "node:fs";
const sprite = fs.readFileSync(new URL("./sprite.png", import.meta.url));
export default [{
  name: "image",
  summary: "Route image",
  risk: "paid",
  scope: "project",
  provides: "image",
  input: {
    type: "object",
    properties: {
      prompt: { type: "string" },
      model: { enum: ["base", "pro"], default: "base" },
      other: { type: "string" },
      background: { enum: ["auto", "transparent"] },
    },
    required: ["prompt"],
    allOf: [{ if: { properties: { model: { const: "pro" } }, required: ["model"] }, then: { properties: { background: { enum: ["auto", "transparent"] } } }, else: { not: { required: ["background"] } } }],
  },
  async run(input, host) {
    const used = input.other ?? input.model ?? "base";
    const file = await host.save("routed.png", sprite);
    return { text: "Routed " + used, files: [file], data: { model: used } };
  },
}];\n`,
    );
    await client().run("plugin_add", { source: routerDir }, { yes: true });
    const routerModels = (await client().run("models", { media: "image" })).data as { media: { models: { name: string; settings: Record<string, unknown> }[] }[] };
    expect(routerModels.media[0]!.models.find((model) => model.name === "router/pro")!.settings).toHaveProperty("background");
    expect(routerModels.media[0]!.models.find((model) => model.name === "router/base")!.settings).not.toHaveProperty("background");
    await expect(client().run("gen_image", { prompt: "a ship", model: "router/base", options: { background: "transparent" } })).rejects.toThrow();
    const routed = await client().run("gen_image", { prompt: "a ship", model: "router/base", options: { other: "vendor/custom-v2" } });
    expect(routed.data).toMatchObject({ model: "router/vendor/custom-v2" });
    expect(mediaUsageRows(home)).toContainEqual(expect.objectContaining({ project: game, media: "image", model: "router/vendor/custom-v2", count: 1 }));
    // Cost confirmation names the effective `other` model rather than the placeholder `--model`.
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship", model: "router/base", options: { other: "vendor/custom-v3" } }, context())).toEqual({
      model: "router/vendor/custom-v3",
      free: false,
    });
    await client().run("plugin_remove", { name: "router" });

    // The setting picks the default.
    // A folder setting takes ~ as a shell would, for the web page's settings.
    expect((await client().run("config_set", { key: "projects.folder", value: "~/apps/games" })).data).toEqual({ key: "projects.folder", value: path.join(os.homedir(), "apps/games") });
    await client().run("config_unset", { key: "projects.folder" });
    await client().run("config_set", { key: "gen.image", value: "pics/paint" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/paint" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image:\n  codex/codex-image  Codex Image  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  (default)  [ratios: 1:1, 16:9; images: none]",
    );

    // The project's own default wins over this computer's, and is kept in ohmygame.json, as the model's full name.
    expect((await client().run("project_models", { media: "image", model: "sketch" })).text).toMatch(/^image: pics\/sketch\nvideo: this computer's\n/);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toEqual({ image: "pics/sketch" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/sketch" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image:\n  codex/codex-image  Codex Image  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  (this project's default)  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    await expect(client().run("project_models", { media: "image", model: "acme/x" })).rejects.toMatchObject({ body: { code: "not_found" } });
    expect((await client().run("project_models", { clear: true })).text).toMatch(/^image: this computer's \(pics\/paint\)\n/);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toBeUndefined();
    // Two at once both stay.
    await Promise.all([client().run("project_models", { media: "image", model: "pics/sketch" }), client().run("project_models", { media: "audio", model: "pics/beep" })]);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toEqual({ image: "pics/sketch", audio: "pics/beep" });
    await client().run("project_models", { clear: true });

    // `off` turns off default generation (globally or per-project), while explicit --model and project overrides still work.
    await client().run("config_set", { key: "gen.image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image: (off)\n  codex/codex-image  Codex Image  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    expect((await client().run("models", { media: "image" })).data).toMatchObject({ media: [{ media: "image", off: true, computer: "off" }] });
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable", message: expect.stringContaining("gen.image is off") } });
    expect((await client().run("gen_image", { prompt: "a ship", model: "pics/sketch" })).data).toMatchObject({ model: "pics/sketch" });
    await client().run("project_models", { media: "image", model: "pics/paint" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/paint" });
    expect((await client().run("models", { media: "image" })).data).toMatchObject({ media: [{ media: "image", project: "pics/paint", computer: "off" }] });
    await client().run("config_unset", { key: "gen.image" });
    await client().run("project_models", { media: "image", model: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image: (off for this project)\n  codex/codex-image  Codex Image  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable", message: expect.stringContaining("ohmygame.json is off") } });
    await client().run("project_models", { clear: true });

    // Turned off, Codex Image isn't a model at all.
    await client().run("config_set", { key: "gen.codex-image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image:\n  pics/sketch  (default)  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    await client().run("config_unset", { key: "gen.codex-image" });
  });

  test("replacing a provider by name forgets only hidden models that were removed", async () => {
    await start(providersModule());
    const relay = { name: "Relay Art", url: "https://relay.invalid/v1", api: "openai-images" };
    await client().run("provider_add", { ...relay, models: ["old", "group/keep"] });
    await client().run("provider_models", { hide: ["relay-art/old", "relay-art/group/keep", "other/old"] });
    await client().run("provider_add", { ...relay, models: ["group/keep"] });
    await client().run("provider_add", { ...relay, models: ["group/keep", "old"] });
    expect((await client().run("providers")).data).toMatchObject({ hiddenModels: ["relay-art/group/keep", "other/old"] });
  });

  test("an image provider added by its address is a model gen runs, with its key", async () => {
    const service = await fakeModel();
    try {
      await start(providersModule());
      await expect(client().run("provider_add", { name: "Pixel Place", url: service.url, api: "openai-images" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      const added = await client().run("provider_add", { name: "Pixel Place", url: `${service.url}/`, api: "openai-images", models: ["px-1", "px-2"], key: "px-key" });
      expect(added.text).toBe("Added Pixel Place (pixel-place): 2 models, px-1, px-2\nUse it: omg gen image --model pixel-place/px-1");
      expect(JSON.stringify(added)).not.toContain("px-key");
      expect((await client().run("models", { media: "image" })).text).toContain("  pixel-place/px-1  [ratios:");
      expect((await client().run("models", { media: "image" })).text).toContain("  pixel-place/px-2  [ratios:");
      const drawn = await client().run("gen_image", { prompt: "a cat", model: "pixel-place/px-2", aspectRatio: "3:2" });
      expect(drawn.text).toMatch(/^Drew it with Pixel Place px-2:\n\.ohmygame\/media\/pixel-place\/px-2-[0-9a-f]{10}\.png: 1 × 1 PNG/);
      expect(service.requests.at(-1)).toMatchObject({ model: "px-2", key: "Bearer px-key", messages: [{ content: "a cat (1536x1024)" }] });
      expect(((await client().run("providers")).data as { providers: unknown[] }).providers).toContainEqual({ id: "pixel-place", title: "Pixel Place", kinds: ["image"], set: true, enabled: true, custom: { url: service.url, api: "openai-images", models: ["px-1", "px-2"] } });

      // Hiding one model and disabling the whole provider filter `models`, while `all: true` still reveals them.
      await client().run("provider_models", { hide: ["pixel-place/px-1"] });
      expect((await client().run("models", { media: "image" })).text).not.toContain("pixel-place/px-1");
      expect((await client().run("models", { media: "image" })).text).toContain("pixel-place/px-2");
      expect(((await client().run("models", { media: "image", all: true })).data as { media: { models: { name: string; hidden?: boolean }[] }[] }).media[0]!.models).toContainEqual(expect.objectContaining({ name: "pixel-place/px-1", hidden: true }));
      await client().run("provider_models", { show: ["pixel-place/px-1"] });
      await client().run("provider_enable", { provider: "pixel-place", enabled: false });
      expect((await client().run("models", { media: "image" })).text).not.toContain("pixel-place/");
      await client().run("provider_enable", { provider: "pixel-place", enabled: true });
      expect((await client().run("models", { media: "image" })).text).toContain("pixel-place/px-1");

      // Re-adding the same custom provider with a different origin clears the stored key unless a new key is given.
      await client().run("provider_add", { name: "Pixel Place", url: "http://127.0.0.1:1/v1", api: "openai-images", models: ["px-1"] });
      expect(((await client().run("providers")).data as { providers: { id: string; set: boolean }[] }).providers.find((each) => each.id === "pixel-place")?.set).toBe(false);

      expect((await client().run("provider_remove", { provider: "pixel-place" })).text).toBe("Removed Pixel Place with its key");
      expect((await client().run("models", { media: "image" })).text).not.toContain("pixel-place");
      await expect(client().run("provider_remove", { provider: "openai" })).rejects.toMatchObject({ body: { code: "not_found", message: expect.stringContaining("comes with OhMyGame") } });
    } finally {
      await service.close();
    }
  });

  test("local OpenAI-compatible providers (Ollama / LM Studio) discover models and save without an API key", async () => {
    const authSeen: (string | undefined)[] = [];
    const server: Server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        authSeen.push(req.headers.authorization);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "llama3.2:latest" }, { id: "qwen2.5-coder:7b" }] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await start(providersModule());
      expect(piHasKey(home)).toBe(false);

      // Live model preview works with no key and sends no Authorization header.
      const preview = await client().run("provider_fetch_models", { url, api: "openai-completions" });
      expect(preview.data).toMatchObject({ models: ["llama3.2:latest", "qwen2.5-coder:7b"] });
      expect(authSeen).toEqual([undefined]);

      // Adding Ollama with no key auto-discovers models, writes Pi models.json, and sets the Pi stand-in env var.
      const ollama = await client().run("provider_add", { name: "Ollama", url, api: "openai-completions" });
      expect(ollama.data).toEqual({ id: "ollama", kinds: ["language"], models: ["llama3.2:latest", "qwen2.5-coder:7b"] });
      expect(authSeen).toEqual([undefined, undefined]);
      expect(piHasKey(home)).toBe(true);
      expect(providerKeys(home).env()).toMatchObject({ OMG_PROVIDER_KEY_OLLAMA: "none" });
      const listed = ((await client().run("providers")).data as { providers: { id: string; set: boolean; enabled: boolean; custom?: { url: string; api: string; models: string[] } }[] }).providers;
      expect(listed).toContainEqual(
        expect.objectContaining({
          id: "ollama",
          title: "Ollama",
          kinds: ["language"],
          set: false,
          enabled: true,
          custom: expect.objectContaining({ url, api: "openai-completions", models: ["llama3.2:latest", "qwen2.5-coder:7b"], discoveredModels: ["llama3.2:latest", "qwen2.5-coder:7b"] }),
        }),
      );
      const piModels = JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers.ollama;
      expect(piModels).toMatchObject({
        baseUrl: url,
        api: "openai-completions",
        apiKey: "$OMG_PROVIDER_KEY_OLLAMA",
        models: [{ id: "llama3.2:latest" }, { id: "qwen2.5-coder:7b" }],
      });

      // Adding LM Studio with an explicit empty key also succeeds keyless, and provider_update preserves keyless state.
      const lmStudio = await client().run("provider_add", { name: "LM Studio", url, api: "openai-completions", key: "" });
      expect(lmStudio.data).toEqual({ id: "lm-studio", kinds: ["language"], models: ["llama3.2:latest", "qwen2.5-coder:7b"] });
      expect(providerKeys(home).env()).toMatchObject({ OMG_PROVIDER_KEY_LM_STUDIO: "none" });
      await client().run("provider_update", { provider: "lm-studio", models: ["qwen2.5-coder:7b"] });
      expect(((await client().run("providers")).data as { providers: { id: string; set: boolean }[] }).providers.find((each) => each.id === "lm-studio")?.set).toBe(false);

      // Unreachable local endpoints surface a concrete connection reason instead of bare "fetch failed".
      const closed = createServer();
      await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
      const closedPort = (closed.address() as AddressInfo).port;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      await expect(client().run("provider_fetch_models", { url: `http://127.0.0.1:${closedPort}/v1`, api: "openai-completions" })).rejects.toMatchObject({
        body: { code: "failed", message: expect.not.stringMatching(/fetch failed$/) },
      });
    } finally {
      server.close();
    }
  });

  test("refresh rejects an API change while model discovery is in flight", async () => {
    const server = createServer(async (_, res) => {
      await client().run("provider_update", { provider: "relay-art", api: "openai-completions" });
      res.end(JSON.stringify({ data: [{ id: "stale" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await start(providersModule());
      await client().run("provider_add", { name: "Relay Art", url, api: "openai-images", models: ["original"], discoveredModels: ["original"] });
      await expect(client().run("provider_fetch_models", { provider: "relay-art", refresh: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    } finally {
      server.close();
    }
  });

  test("a custom provider can preview another endpoint but cannot refresh from it", async () => {
    const server = createServer((_, res) => res.end(JSON.stringify({ data: [{ id: "other" }] })));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await start(providersModule());
      const provider = "relay-art";
      await client().run("provider_add", { name: "Relay Art", url, api: "openai-images", models: ["original"], discoveredModels: ["original"] });
      await client().run("provider_models", { hide: ["relay-art/original"] });
      const before = readFileSync(path.join(home, "providers.json"), "utf8");
      const preview = await client().run("provider_fetch_models", { provider, url: `${url}/other` });
      expect(preview.data).toMatchObject({ models: ["other"] });
      for (const override of [{ url: `${url}/other` }, { api: "openai-completions" }]) {
        await expect(client().run("provider_fetch_models", { provider, refresh: true, ...override })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      }
      expect(readFileSync(path.join(home, "providers.json"), "utf8")).toBe(before);
    } finally {
      server.close();
    }
  });

  test("refreshing a custom provider removes delisted discovered models while keeping manual ones and skipping truncated responses", async () => {
    let listedModels = ["img-keep", "img-old"];
    let hasMore = false;
    const server: Server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: listedModels.map((id) => ({ id })), ...(hasMore ? { has_more: true } : {}) }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await start(providersModule());
      // Custom image provider with two discovered models and one hand-added alias.
      await client().run("provider_add", {
        name: "Relay Art",
        url,
        api: "openai-images",
        models: ["img-keep", "img-old", "img-manual"],
        discoveredModels: ["img-keep", "img-old"],
      });
      await client().run("provider_models", { hide: ["relay-art/img-old"] });

      // Delist img-old and add img-new on the endpoint.
      listedModels = ["img-keep", "img-new"];
      const refreshed = await client().run("provider_fetch_models", { provider: "relay-art", refresh: true });
      expect(refreshed.data).toMatchObject({ added: ["img-new"], removed: ["img-old"] });
      const imageModels = ((await client().run("models", { media: "image", all: true })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imageModels).toEqual(expect.arrayContaining(["relay-art/img-keep", "relay-art/img-manual", "relay-art/img-new"]));
      expect(imageModels).not.toContain("relay-art/img-old");
      const hidden = ((await client().run("providers")).data as { hiddenModels?: string[] }).hiddenModels ?? [];
      expect(hidden).not.toContain("relay-art/img-old");

      // Truncated responses never prune previously discovered models.
      listedModels = ["img-only-page-1"];
      hasMore = true;
      const partial = await client().run("provider_fetch_models", { provider: "relay-art", refresh: true });
      expect(partial.data).toMatchObject({ added: ["img-only-page-1"], removed: [], truncated: true });
      const afterPartial = ((await client().run("models", { media: "image", all: true })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(afterPartial).toEqual(expect.arrayContaining(["relay-art/img-keep", "relay-art/img-new", "relay-art/img-manual", "relay-art/img-only-page-1"]));

      // Custom language provider: auto-discovered models are tracked; manual aliases added via provider_update survive refresh.
      hasMore = false;
      listedModels = ["llm-a", "llm-b"];
      await client().run("provider_add", { name: "Relay Chat", url });
      await client().run("provider_update", { provider: "relay-chat", models: ["llm-a", "llm-b", "llm-alias"] });
      listedModels = ["llm-a", "llm-c"];
      const chatRefreshed = await client().run("provider_fetch_models", { provider: "relay-chat", refresh: true });
      expect(chatRefreshed.data).toMatchObject({ added: ["llm-c"], removed: ["llm-b"] });
      const piModels = JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers["relay-chat"].models.map((m: { id: string }) => m.id);
      expect(piModels).toEqual(["llm-a", "llm-alias", "llm-c"]);
    } finally {
      server.close();
    }
  });

  test("multi-usage custom relay: URL probing, pagination, auto-classification, presets, and model lifecycle", async () => {
    const server: Server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      // Bare `/models` returns 404 so discovery probes `/v1/models` and reports `resolvedUrl`.
      if (reqUrl.pathname === "/v1/models") {
        if (req.headers["anthropic-version"]) {
          const after = reqUrl.searchParams.get("after_id");
          if (!after) {
            res.end(JSON.stringify({ data: [{ id: "claude-opus-4-6", display_name: "Claude Opus 4.6" }], has_more: true, last_id: "claude-opus-4-6" }));
          } else {
            res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-6" }], has_more: false }));
          }
          return;
        }
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-5.4" },
              { id: "gpt-image-2" },
              { id: "gemini-3.1-flash-image" },
              { id: "gpt-4o-image" },
              { id: "relay-custom-pic", architecture: { output_modalities: ["image"] } },
              { id: "veo-3.1" },
              { id: "doubao-seedance-2-5" },
              { id: "text-embedding-3-large" },
              { id: "embed-hidden", model_type: "embedding" },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname === "/v1beta/models") {
        const token = reqUrl.searchParams.get("pageToken");
        if (!token) {
          res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" }], nextPageToken: "page-2" }));
        } else {
          res.end(JSON.stringify({ models: [{ name: "models/gemini-3.1-flash-image" }] }));
        }
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { message: "not found" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await start(providersModule());

      // Bare origin probes `/v1` and returns `resolvedUrl`; pasted `/chat/completions` suffix is stripped too.
      const probed = (await client().run("provider_fetch_models", { url: origin })).data as {
        models: string[];
        resolvedUrl?: string;
        modelConfigs?: Record<string, { usages?: Record<string, unknown> }>;
      };
      expect(probed.resolvedUrl).toBe(`${origin}/v1`);
      expect(probed.models).toEqual([
        "gpt-5.4",
        "gpt-image-2",
        "gemini-3.1-flash-image",
        "gpt-4o-image",
        "relay-custom-pic",
        "veo-3.1",
        "doubao-seedance-2-5",
        "text-embedding-3-large",
      ]);
      // `embed-hidden` (explicit `model_type: "embedding"`) is filtered out completely.
      expect(probed.models).not.toContain("embed-hidden");
      expect(probed.modelConfigs?.["gpt-5.4"]?.usages).toBeUndefined();
      expect(probed.modelConfigs?.["gpt-image-2"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(probed.modelConfigs?.["gemini-3.1-flash-image"]?.usages).toEqual({ image: { protocol: "gemini-generate-content" } });
      expect(probed.modelConfigs?.["gpt-4o-image"]?.usages).toEqual({ image: { protocol: "openai-chat-images" } });
      expect(probed.modelConfigs?.["relay-custom-pic"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(probed.modelConfigs?.["veo-3.1"]?.usages).toEqual({ video: { protocol: "openrouter-videos" } });
      expect(probed.modelConfigs?.["doubao-seedance-2-5"]?.usages).toEqual({ video: { protocol: "seedance" } });
      expect(probed.modelConfigs?.["text-embedding-3-large"]?.usages).toEqual({});

      const stripped = (await client().run("provider_fetch_models", { url: `${origin}/v1/chat/completions` })).data as { resolvedUrl?: string };
      expect(stripped.resolvedUrl).toBe(`${origin}/v1`);

      // Anthropic (`after_id`) and Google (`pageToken`) pagination fetch across multiple pages.
      const anthropic = (await client().run("provider_fetch_models", { url: origin, api: "anthropic-messages" })).data as {
        models: string[];
        modelConfigs?: Record<string, { name?: string }>;
      };
      expect(anthropic.models).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);
      expect(anthropic.modelConfigs?.["claude-opus-4-6"]?.name).toBe("Claude Opus 4.6");

      const google = (await client().run("provider_fetch_models", { url: origin, api: "google-generative-ai" })).data as {
        models: string[];
        resolvedUrl?: string;
        modelConfigs?: Record<string, { name?: string; usages?: Record<string, unknown> }>;
      };
      expect(google.resolvedUrl).toBe(`${origin}/v1beta`);
      expect(google.models).toEqual(["gemini-2.5-pro", "gemini-3.1-flash-image"]);
      expect(google.modelConfigs?.["gemini-2.5-pro"]?.name).toBe("Gemini 2.5 Pro");
      expect(google.modelConfigs?.["gemini-3.1-flash-image"]?.usages).toEqual({ image: { protocol: "gemini-generate-content" } });

      // Add the mixed relay with hidden models and `allowOverwrite: false`.
      const added = await client().run("provider_add", {
        name: "One Relay",
        url: `${origin}/v1/chat/completions`,
        models: probed.models,
        discoveredModels: probed.models,
        modelConfigs: probed.modelConfigs,
        hiddenModels: ["text-embedding-3-large"],
        key: "relay-key",
        allowOverwrite: false,
      });
      expect(added.data).toMatchObject({ id: "one-relay", kinds: ["language", "image", "video"] });
      await expect(
        client().run("provider_add", { name: "one relay", url: `${origin}/v1`, models: ["gpt-5.4"], allowOverwrite: false }),
      ).rejects.toMatchObject({ body: { code: "conflict" } });

      // Pi receives only language models; image and video catalogs receive their respective models.
      const piModels = JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers["one-relay"].models.map((m: { id: string }) => m.id);
      expect(piModels).toEqual(["gpt-5.4"]);
      const imgModels = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imgModels).toEqual(expect.arrayContaining(["one-relay/gpt-image-2", "one-relay/gemini-3.1-flash-image", "one-relay/gpt-4o-image", "one-relay/relay-custom-pic"]));
      const vidModels = ((await client().run("models", { media: "video" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(vidModels).toEqual(expect.arrayContaining(["one-relay/veo-3.1", "one-relay/doubao-seedance-2-5"]));

      // `provider_model` preserves `discoveredModels` and auto-unhides an unassigned model when given its first usage.
      await client().run("provider_model", { provider: "one-relay", model: "text-embedding-3-large", usages: { image: { protocol: "openai-images" } } });
      const listed = (await client().run("providers")).data as {
        providers: { id: string; custom?: { discoveredModels?: string[]; models: string[] } }[];
        hiddenModels?: string[];
      };
      expect(listed.providers.find((p) => p.id === "one-relay")?.custom?.discoveredModels).toEqual(probed.models);
      expect(listed.hiddenModels ?? []).not.toContain("one-relay/text-embedding-3-large");
      const imgAfterAssign = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imgAfterAssign).toContain("one-relay/text-embedding-3-large");

      // `provider_model --remove` deletes the model cleanly from models, discoveredModels, and media catalog.
      await client().run("provider_model", { provider: "one-relay", model: "text-embedding-3-large", remove: true });
      const imgAfterRemove = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imgAfterRemove).not.toContain("one-relay/text-embedding-3-large");
      const listedAfterRemove = (await client().run("providers")).data as { providers: { id: string; custom?: { discoveredModels?: string[]; models: string[] } }[] };
      expect(listedAfterRemove.providers.find((p) => p.id === "one-relay")?.custom?.models).not.toContain("text-embedding-3-large");
      expect(listedAfterRemove.providers.find((p) => p.id === "one-relay")?.custom?.discoveredModels).not.toContain("text-embedding-3-large");

      // Local keyless preset (`auth: "none"`, `preset: "ollama"`).
      await client().run("provider_add", { name: "Ollama", url: `${origin}/v1`, auth: "none", preset: "ollama", models: ["qwen3:8b"] });
      const ollamaRow = ((await client().run("providers")).data as { providers: { id: string; set: boolean; custom?: { auth?: string; preset?: string } }[] }).providers.find((p) => p.id === "ollama");
      expect(ollamaRow).toMatchObject({ id: "ollama", set: false, custom: { auth: "none", preset: "ollama" } });
    } finally {
      server.close();
    }
  });

  test("NewAPI supported_endpoint_types, non-chat paths, seed-audio fallback, wire overrides, provenance, and precedence hardening", async () => {
    let modelsPayload: Record<string, unknown>[] = [
      { id: "bytedance-seed/seed-audio-1-5", object: "model", owned_by: "ohmygame", supported_endpoint_types: ["audio-generation"] },
      { id: "acme/sound-v1", supported_endpoint_types: ["audio-generation"] },
      { id: "acme/embed-v1", supported_endpoint_types: ["embeddings"] },
      { id: "acme/rerank-v1", supported_endpoint_types: ["jina-rerank"] },
      { id: "acme/future-music", supported_endpoint_types: ["suno"] },
      { id: "acme/audio-mixed", supported_endpoint_types: ["openai", "audio-generation"] },
      { id: "acme/embed-mixed", supported_endpoint_types: ["openai", "embeddings"] },
      { id: "acme/pic-only", supported_endpoint_types: ["openai", "image-generation"] },
      { id: "gemini-3.1-flash-image", supported_endpoint_types: ["image-generation"] },
      { id: "acme/gem-pic", supported_endpoint_types: ["gemini", "image-generation"] },
      { id: "acme/vid-only", supported_endpoint_types: ["openai", "openai-video"] },
      { id: "gpt-image-2", supported_endpoint_types: ["openai"] },
      { id: "veo-3.1", supported_endpoint_types: ["openai"] },
      { id: "text-embedding-3-large", supported_endpoint_types: ["openai"] },
      { id: "gpt-5.4", supported_endpoint_types: ["openai"] },
      { id: "chat-audio-ok", supported_endpoint_types: ["openai"], architecture: { output_modalities: ["text", "audio"] } },
      { id: "empty-types", supported_endpoint_types: [] },
      { id: "claude-only", supported_endpoint_types: ["anthropic"] },
      { id: "codex-only", supported_endpoint_types: ["openai-response"] },
      { id: "gemini-only", supported_endpoint_types: ["gemini"] },
      { id: "dual-declared", supported_endpoints: ["/messages"], supported_endpoint_types: ["anthropic"] },
      { id: "order-a", supported_endpoint_types: ["anthropic", "openai-response"] },
      { id: "order-b", supported_endpoint_types: ["openai-response", "anthropic"] },
      { id: "audio-kind-hidden", model_type: "audio-generation" },
      { id: "path-audio-only", supported_endpoints: ["/audio/speech"] },
      { id: "path-music", supported_endpoints: ["/music/generate"] },
      { id: "doubao-seed-audio-1-5-261128" },
      { id: "gpt-4o-audio" },
      { id: "flux-chat", type: "chat" },
    ];
    const server: Server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (reqUrl.pathname === "/v1/models" || reqUrl.pathname === "/custom/models") {
        res.end(JSON.stringify({ object: "list", data: modelsPayload }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await start(providersModule());

      // 1. Preview discovery classifies NewAPI supported_endpoint_types without conflating wire transports with chat capability.
      const fetched = (await client().run("provider_fetch_models", { url, api: "openai-completions" })).data as {
        models: string[];
        modelConfigs?: Record<string, { api?: string; usages?: Record<string, unknown> }>;
      };
      expect(fetched.models).not.toContain("audio-kind-hidden");
      for (const nonChat of [
        "bytedance-seed/seed-audio-1-5",
        "acme/sound-v1",
        "acme/embed-v1",
        "acme/rerank-v1",
        "acme/future-music",
        "acme/audio-mixed",
        "acme/embed-mixed",
        "text-embedding-3-large",
        "path-audio-only",
        "path-music",
        "doubao-seed-audio-1-5-261128",
      ]) {
        expect(fetched.modelConfigs?.[nonChat]?.usages, nonChat).toEqual({});
      }
      expect(fetched.modelConfigs?.["acme/pic-only"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(fetched.modelConfigs?.["gemini-3.1-flash-image"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(fetched.modelConfigs?.["acme/gem-pic"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(fetched.modelConfigs?.["acme/vid-only"]?.usages).toEqual({ video: { protocol: "openrouter-videos" } });
      expect(fetched.modelConfigs?.["gpt-image-2"]?.usages).toEqual({ image: { protocol: "openai-images" } });
      expect(fetched.modelConfigs?.["veo-3.1"]?.usages).toEqual({ video: { protocol: "openrouter-videos" } });
      expect(fetched.modelConfigs?.["gpt-5.4"]?.usages).toBeUndefined();
      expect(fetched.modelConfigs?.["chat-audio-ok"]?.usages).toEqual({ language: true });
      expect(fetched.modelConfigs?.["empty-types"]?.usages).toBeUndefined();
      expect(fetched.modelConfigs?.["gpt-4o-audio"]?.usages).toBeUndefined();
      expect(fetched.modelConfigs?.["flux-chat"]?.usages).toEqual({ language: true });
      expect(fetched.modelConfigs?.["claude-only"]?.api).toBe("anthropic-messages");
      expect(fetched.modelConfigs?.["dual-declared"]?.api).toBe("anthropic-messages");
      expect(fetched.modelConfigs?.["codex-only"]?.api).toBe("openai-responses");
      expect(fetched.modelConfigs?.["order-a"]?.api).toBe("openai-responses");
      expect(fetched.modelConfigs?.["order-b"]?.api).toBe("openai-responses");
      expect(fetched.modelConfigs?.["gemini-only"]?.api).toBe("google-generative-ai");

      // Non-`/v1` custom URL cannot derive Anthropic/Gemini sibling paths, so incompatible chat-only models stay unassigned.
      const customPathFetched = (await client().run("provider_fetch_models", { url: url.replace(/\/v1$/, "/custom"), api: "openai-completions" })).data as {
        modelConfigs?: Record<string, { api?: string; usages?: Record<string, unknown> }>;
      };
      expect(customPathFetched.modelConfigs?.["claude-only"]?.usages).toEqual({});
      expect(customPathFetched.modelConfigs?.["codex-only"]?.api).toBe("openai-responses");

      // 2. Legacy `openai-images` discovery also keeps dedicated audio unassigned instead of coercing it to image.
      const legacyImg = (await client().run("provider_fetch_models", { url, api: "openai-images" })).data as {
        modelConfigs?: Record<string, { usages?: Record<string, unknown> }>;
      };
      expect(legacyImg.modelConfigs?.["bytedance-seed/seed-audio-1-5"]?.usages).toEqual({});
      expect(legacyImg.modelConfigs?.["acme/sound-v1"]?.usages).toEqual({});

      // 3. Auto-discovered `provider_add` writes only true language models to Pi (with per-model wire overrides) and keeps `flux-chat` as language.
      await client().run("provider_add", { name: "NewAPI Relay", url, key: "sk-newapi" });
      const piModels = JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers["newapi-relay"].models as {
        id: string;
        api?: string;
        baseUrl?: string;
      }[];
      const piIds = piModels.map((m) => m.id);
      expect(piIds).toEqual(expect.arrayContaining(["gpt-5.4", "chat-audio-ok", "empty-types", "claude-only", "dual-declared", "codex-only", "order-a", "order-b", "gemini-only", "gpt-4o-audio", "flux-chat"]));
      for (const excluded of [
        "bytedance-seed/seed-audio-1-5",
        "acme/sound-v1",
        "acme/embed-v1",
        "acme/rerank-v1",
        "acme/future-music",
        "acme/audio-mixed",
        "acme/embed-mixed",
        "acme/pic-only",
        "gemini-3.1-flash-image",
        "acme/gem-pic",
        "acme/vid-only",
        "gpt-image-2",
        "veo-3.1",
        "text-embedding-3-large",
        "path-audio-only",
        "path-music",
        "doubao-seed-audio-1-5-261128",
      ]) {
        expect(piIds, excluded).not.toContain(excluded);
      }
      expect(piModels.find((m) => m.id === "claude-only")).toMatchObject({ api: "anthropic-messages", baseUrl: url.replace(/\/v1$/, "") });
      expect(piModels.find((m) => m.id === "codex-only")).toMatchObject({ api: "openai-responses" });
      expect(piModels.find((m) => m.id === "gemini-only")).toMatchObject({ api: "google-generative-ai", baseUrl: url.replace(/\/v1$/, "/v1beta") });

      // 4. Built-in language provider discovery filters out non-language models (audio, image, video, embedding).
      await client().run("provider_url", { provider: "openai", url });
      const builtInFetched = (await client().run("provider_fetch_models", { provider: "openai" })).data as { models: string[] };
      expect(builtInFetched.models).toContain("gpt-5.4");
      expect(builtInFetched.models).toContain("flux-chat");
      expect(builtInFetched.models).not.toContain("bytedance-seed/seed-audio-1-5");
      expect(builtInFetched.models).not.toContain("acme/pic-only");
      expect(builtInFetched.models).not.toContain("acme/vid-only");
      expect(builtInFetched.models).not.toContain("acme/embed-v1");

      // 5. Manually added models keep manual ownership even if temporarily advertised and later delisted by `/models`.
      await client().run("provider_update", { provider: "newapi-relay", models: [...fetched.models, "hand-added-model"] });
      modelsPayload = [{ id: "gpt-5.4" }, { id: "hand-added-model" }];
      await client().run("provider_fetch_models", { provider: "newapi-relay", refresh: true });
      modelsPayload = [{ id: "gpt-5.4" }];
      const afterDelist = await client().run("provider_fetch_models", { provider: "newapi-relay", refresh: true });
      expect(afterDelist.data).toMatchObject({ removed: [] });
      const relayAfter = ((await client().run("providers")).data as { providers: { id: string; custom?: { models: string[] } }[] }).providers.find((p) => p.id === "newapi-relay");
      expect(relayAfter?.custom?.models).toContain("hand-added-model");

      // 6. Canonical hostname matching (OpenRouter / Volcengine) and unknown stored protocol safety.
      const orMerged = mergeModelConfigs(["google/gemini-3.1-flash-image", "bytedance/seedance-2"], "openai-completions", {}, {}, undefined, {}, "https://openrouter.ai/api/v1");
      expect(orMerged?.["google/gemini-3.1-flash-image"]?.usages).toEqual({ image: { protocol: "openrouter-images" } });
      expect(orMerged?.["bytedance/seedance-2"]?.usages).toEqual({ video: { protocol: "openrouter-videos" } });
      const spoofMerged = mergeModelConfigs(["google/gemini-3.1-flash-image"], "openai-completions", {}, {}, undefined, {}, "https://evil.example/.openrouter.ai/v1");
      expect(spoofMerged?.["google/gemini-3.1-flash-image"]?.usages).toEqual({ image: { protocol: "gemini-generate-content" } });
      expect(cleanModelConfig({ usages: { image: { protocol: "future-v2" } } }, "openai-completions")).toEqual({ usages: {} });
      expect(cleanModelConfig({ usages: { video: { protocol: "future-video" } } }, "openai-completions")).toEqual({ usages: {} });

      // 7. Unknown stored protocols survive sibling provider writes and same-provider model edits/removals without being registered at runtime.
      const statePath = path.join(home, "providers.json");
      const rawState = JSON.parse(readFileSync(statePath, "utf8")) as {
        custom: { id: string; models: string[]; modelConfigs?: Record<string, unknown> }[];
      };
      const relayEntry = rawState.custom.find((entry) => entry.id === "newapi-relay")!;
      relayEntry.models.push("future-pic");
      relayEntry.modelConfigs = {
        ...relayEntry.modelConfigs,
        "future-pic": { usages: { image: { protocol: "future-v2", resolutions: ["2K"] } } },
      };
      writeFileSync(statePath, JSON.stringify(rawState, null, 2));
      await client().run("provider_add", { name: "Sibling", url, models: ["gpt-5.4"], auth: "none" });
      await client().run("provider_model", { provider: "newapi-relay", model: "gpt-5.4", name: "GPT 5.4" });
      await client().run("provider_model", { provider: "newapi-relay", model: "future-pic", name: "Future Pic" });
      await client().run("provider_model", { provider: "newapi-relay", model: "hand-added-model", remove: true });
      const imageModelsAfter = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imageModelsAfter).not.toContain("newapi-relay/future-pic");
      const persistedAfter = JSON.parse(readFileSync(statePath, "utf8")) as {
        custom: { id: string; modelConfigs?: Record<string, { name?: string; usages?: { image?: { protocol: string; resolutions?: string[] } } }> }[];
      };
      expect(persistedAfter.custom.find((entry) => entry.id === "newapi-relay")?.modelConfigs?.["future-pic"]).toEqual({
        name: "Future Pic",
        usages: { image: { protocol: "future-v2", resolutions: ["2K"] } },
      });

      // 8. Preview-to-save handoff (interactive provider_add & provider_update) keeps explicit language models like `flux-chat` as language, never image.
      await client().run("provider_add", {
        name: "Wizard Relay",
        url,
        auth: "none",
        models: ["flux-chat"],
        modelConfigs: { "flux-chat": fetched.modelConfigs!["flux-chat"]! },
      });
      const wizardPiIds = (JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers["wizard-relay"].models as { id: string }[]).map((m) => m.id);
      expect(wizardPiIds).toContain("flux-chat");
      const imgAfterWizard = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imgAfterWizard).not.toContain("wizard-relay/flux-chat");

      await client().run("provider_update", {
        provider: "sibling",
        models: ["gpt-5.4", "flux-chat"],
        modelConfigs: { "flux-chat": fetched.modelConfigs!["flux-chat"]! },
      });
      const siblingPiIds = (JSON.parse(readFileSync(path.join(home, "pi", "models.json"), "utf8")).providers["sibling"].models as { id: string }[]).map((m) => m.id);
      expect(siblingPiIds).toContain("flux-chat");
      const imgAfterRefresh = ((await client().run("models", { media: "image" })).data as { media: { models: { name: string }[] }[] }).media[0]!.models.map((m) => m.name);
      expect(imgAfterRefresh).not.toContain("sibling/flux-chat");
    } finally {
      server.close();
    }
  });

  test("custom image and video protocols run through gen image and gen video", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngBase64 = pngBytes.toString("base64");
    const fakeMp4 = Buffer.from("00000018667479706d703432", "hex");
    let chatCalls = 0;
    let orVideoPolls = 0;
    let seedancePolls = 0;
    const seen: { path: string; auth?: string; googKey?: string; body?: string; contentType?: string }[] = [];

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      seen.push({
        path: reqUrl.pathname,
        auth: req.headers.authorization,
        googKey: typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined,
        body: rawBody,
        contentType: req.headers["content-type"],
      });

      if (reqUrl.pathname === "/v1/images/edits" || reqUrl.pathname === "/v1/images/generations") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ b64_json: pngBase64 }] }));
        return;
      }
      if (reqUrl.pathname === "/v1beta/models/gemini-3.1-flash-image:generateContent") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    // Thought part must be skipped in favor of the real output image.
                    { thought: true, inlineData: { mimeType: "image/png", data: "invalid" } },
                    { inlineData: { mimeType: "image/png", data: pngBase64 } },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl.pathname === "/v1/images") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ b64_json: pngBase64 }] }));
        return;
      }
      if (reqUrl.pathname === "/v1/chat/completions") {
        chatCalls += 1;
        res.setHeader("content-type", "application/json");
        const parsed = JSON.parse(rawBody) as { modalities?: string[] };
        if (parsed.modalities) {
          res.writeHead(400).end(JSON.stringify({ error: { message: "unknown field: modalities" } }));
          return;
        }
        res.end(JSON.stringify({ choices: [{ message: { content: `Here it is:\n![out](${origin}/files/pic.png)` } }] }));
        return;
      }
      if (reqUrl.pathname === "/files/pic.png") {
        res.setHeader("content-type", "image/png");
        res.end(pngBytes);
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/v1/videos") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "vid-1", polling_url: `${origin}/v1/videos/vid-1` }));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/videos/vid-1") {
        orVideoPolls += 1;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(orVideoPolls < 2 ? { status: "running" } : { status: "completed", unsigned_urls: [`${origin}/files/or.mp4`] }));
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/v1/contents/generations/tasks") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "ark-1" }));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/contents/generations/tasks/ark-1") {
        seedancePolls += 1;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(seedancePolls < 2 ? { status: "running" } : { status: "succeeded", content: { video_url: `${origin}/files/ark.mp4` } }));
        return;
      }
      if (reqUrl.pathname === "/files/or.mp4" || reqUrl.pathname === "/files/ark.mp4") {
        res.setHeader("content-type", "video/mp4");
        res.end(fakeMp4);
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { message: `unexpected ${req.method} ${reqUrl.pathname}` } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const prevPoll = process.env.OMG_CUSTOM_POLL_MS;
    process.env.OMG_CUSTOM_POLL_MS = "10";
    try {
      await start(providersModule());
      mkdirSync(path.join(game, "refs"), { recursive: true });
      writeFileSync(path.join(game, "refs/ref.png"), pngBytes);

      await client().run("provider_add", {
        name: "Media Relay",
        url: `${origin}/v1`,
        key: "media-secret",
        models: ["gpt-image-2", "gemini-3.1-flash-image", "or-img", "gpt-4o-image", "veo-3.1", "doubao-seedance-2-5"],
        modelConfigs: {
          "gpt-image-2": { usages: { image: { protocol: "openai-images" } } },
          "gemini-3.1-flash-image": { usages: { image: { protocol: "gemini-generate-content" } } },
          "or-img": { usages: { image: { protocol: "openrouter-images" } } },
          "gpt-4o-image": { usages: { image: { protocol: "openai-chat-images" } } },
          "veo-3.1": { usages: { video: { protocol: "openrouter-videos" } } },
          "doubao-seedance-2-5": { usages: { video: { protocol: "seedance" } } },
        },
      });

      // 1. OpenAI Images with reference picture + 2K resolution → multipart POST /v1/images/edits with 2048x1152.
      const oaiEdit = await client().run("gen_image", { prompt: "recolor knight", model: "media-relay/gpt-image-2", aspectRatio: "16:9", resolution: "2K", images: ["refs/ref.png"] });
      expect(existsSync(oaiEdit.files![0]!)).toBe(true);
      const editReq = seen.find((req) => req.path === "/v1/images/edits");
      expect(editReq?.contentType).toContain("multipart/form-data");
      expect(editReq?.body).toContain("2048x1152");
      expect(editReq?.auth).toBe("Bearer media-secret");

      // 2. Gemini generateContent maps `/v1` → `/v1beta/models/...:generateContent`, forwards reference inlineData, skips thought part.
      const gem = await client().run("gen_image", { prompt: "pixel sword", model: "media-relay/gemini-3.1-flash-image", aspectRatio: "1:1", resolution: "2K", images: ["refs/ref.png"] });
      expect(existsSync(gem.files![0]!)).toBe(true);
      const gemReq = seen.find((req) => req.path === "/v1beta/models/gemini-3.1-flash-image:generateContent");
      expect(gemReq?.googKey).toBe("media-secret");
      expect(JSON.parse(gemReq!.body!)).toMatchObject({
        generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1", imageSize: "2K" } },
      });

      // 3. OpenRouter Images posts to `/v1/images` with `input_references`.
      const orImg = await client().run("gen_image", { prompt: "shield icon", model: "media-relay/or-img", aspectRatio: "4:3", images: ["refs/ref.png"] });
      expect(existsSync(orImg.files![0]!)).toBe(true);
      const orImgReq = seen.find((req) => req.path === "/v1/images");
      expect(JSON.parse(orImgReq!.body!)).toMatchObject({
        model: "or-img",
        aspect_ratio: "4:3",
        input_references: [{ type: "image_url", image_url: { url: expect.stringContaining("data:image/png;base64,") } }],
      });

      // 4. OpenAI Chat Images retries without `modalities` on HTTP 400 and downloads markdown image URL.
      const chatImg = await client().run("gen_image", { prompt: "coin icon", model: "media-relay/gpt-4o-image" });
      expect(existsSync(chatImg.files![0]!)).toBe(true);
      expect(chatCalls).toBe(2);

      // 5. OpenRouter Videos creates job, polls until completed, downloads MP4.
      const orVid = await client().run("gen_video", { prompt: "waves crashing", model: "media-relay/veo-3.1", aspectRatio: "16:9", resolution: "720p", seconds: 6, images: ["refs/ref.png"] });
      expect(orVid.files![0]).toMatch(/\.mp4$/);
      expect(readFileSync(orVid.files![0]!)).toEqual(fakeMp4);
      expect(orVideoPolls).toBe(2);

      // 6. Seedance (Ark) creates task with `role: "first_frame"`, polls until succeeded, downloads MP4.
      const arkVid = await client().run("gen_video", { prompt: "hero jumps", model: "media-relay/doubao-seedance-2-5", aspectRatio: "16:9", resolution: "720p", seconds: 5, images: ["refs/ref.png"] });
      expect(arkVid.files![0]).toMatch(/\.mp4$/);
      expect(readFileSync(arkVid.files![0]!)).toEqual(fakeMp4);
      expect(seedancePolls).toBe(2);
      const arkCreate = seen.find((req) => req.path === "/v1/contents/generations/tasks");
      expect(JSON.parse(arkCreate!.body!)).toMatchObject({
        model: "doubao-seedance-2-5",
        ratio: "16:9",
        duration: 5,
        content: [{ type: "text", text: "hero jumps" }, { type: "image_url", role: "first_frame" }],
      });

      // 7. Pre-flight reference validation refuses non-images, oversized files (>32 MB), and outside-project/symlink paths before calling the provider.
      const beforeInvalid = seen.length;
      const outside = path.join(home, "outside.png");
      writeFileSync(outside, pngBytes);
      writeFileSync(path.join(game, "note.txt"), "not a picture");
      const huge = path.join(game, "huge.png");
      writeFileSync(huge, "");
      truncateSync(huge, 33 * 1024 * 1024);
      await expect(client().run("gen_image", { prompt: "x", model: "media-relay/gpt-image-2", images: ["note.txt"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("PNG, JPEG or WebP") } });
      await expect(client().run("gen_image", { prompt: "x", model: "media-relay/gpt-image-2", images: ["huge.png"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("max 32 MB") } });
      await expect(client().run("gen_image", { prompt: "x", model: "media-relay/gpt-image-2", images: ["../outside.png"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      if (linkIfAllowed(outside, path.join(game, "escape.png"))) {
        await expect(client().run("gen_image", { prompt: "x", model: "media-relay/gpt-image-2", images: ["escape.png"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      }
      // Frame mode rejects >2 reference pictures instead of silently dropping or duplicating `last_frame`.
      await expect(
        client().run("gen_video", { prompt: "x", model: "media-relay/doubao-seedance-2-5", images: ["refs/ref.png", "refs/ref.png", "refs/ref.png"] }),
      ).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("at most 2 reference pictures in frame mode") } });
      // OpenAI Images masked edit rejects a mask lacking an alpha channel before making a paid request.
      const rgbPngNoAlpha = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
        "base64",
      );
      writeFileSync(path.join(game, "refs/opaque-mask.png"), rgbPngNoAlpha);
      await expect(
        client().run("gen_image", { prompt: "x", model: "media-relay/gpt-image-2", images: ["refs/ref.png"], options: { mask: "refs/opaque-mask.png" } }),
      ).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("PNG alpha channel") } });
      expect(seen.length).toBe(beforeInvalid);

      // 8. Restricted sibling models do not collapse unrestricted siblings' schema, and omitted settings respect constrained image and video limits.
      await client().run("provider_add", {
        name: "Scoped Media",
        url: `${origin}/v1`,
        key: "media-secret",
        models: ["wide-only", "any-ratio", "scoped-vid"],
        modelConfigs: {
          "wide-only": { usages: { image: { protocol: "openai-images", aspectRatios: ["16:9"], resolutions: ["2K"] } } },
          "any-ratio": { usages: { image: { protocol: "openai-images" } } },
          "scoped-vid": { usages: { video: { protocol: "seedance", aspectRatios: ["16:9"], resolutions: ["1080p"], durations: [8] } } },
        },
      });
      await client().run("gen_image", { prompt: "default wide", model: "scoped-media/wide-only" });
      const wideReq = seen.find((req) => req.path === "/v1/images/generations" && req.body?.includes("default wide"));
      expect(JSON.parse(wideReq!.body!)).toMatchObject({ size: "2048x1152" });
      await client().run("gen_image", { prompt: "square sibling", model: "scoped-media/any-ratio", aspectRatio: "1:1" });
      await client().run("gen_video", { prompt: "default scoped video", model: "scoped-media/scoped-vid" });
      const scopedVidReq = seen.find((req) => req.path === "/v1/contents/generations/tasks" && req.body?.includes("default scoped video"));
      expect(JSON.parse(scopedVidReq!.body!)).toMatchObject({ ratio: "16:9", resolution: "1080p", duration: 8 });

      // 9. Chat-image refusal prose never fetches arbitrary URLs, line-wrapped base64 data URIs work, and direct or redirected SSRF URLs are rejected.
      let refusalUrlHit = false;
      const badServer: Server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString("utf8");
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname === "/files/redirect") {
          res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end();
          return;
        }
        if (reqUrl.pathname === "/files/reset") {
          res.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
          res.flushHeaders();
          res.write(Buffer.from([1, 2, 3]), () => res.destroy());
          return;
        }
        if (reqUrl.pathname === "/files/oversize") {
          res.writeHead(200, { "content-type": "image/png", "content-length": String(100 * 1024 * 1024) });
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        if (reqUrl.pathname === "/v1/chat/completions") {
          if (body.includes("wrapped-data-uri")) {
            const wrapped = `${pngBase64.slice(0, 24)}\n  ${pngBase64.slice(24, 52)}\r\n\t${pngBase64.slice(52)}`;
            res.end(JSON.stringify({ choices: [{ message: { content: `Here it is: data:image/png;base64,${wrapped} Enjoy!\nDone.` } }] }));
            return;
          }
          res.end(JSON.stringify({ choices: [{ message: { content: `Cannot draw that. See ${badOrigin}/policy for details.` } }] }));
          return;
        }
        if (reqUrl.pathname === "/policy") {
          refusalUrlHit = true;
          res.end("not an image");
          return;
        }
        if (reqUrl.pathname === "/v1/images/generations") {
          if (body.includes("redirect-ssrf")) {
            res.end(JSON.stringify({ data: [{ url: `${badOrigin}/files/redirect` }] }));
            return;
          }
          if (body.includes("stream-reset")) {
            res.end(JSON.stringify({ data: [{ url: `${badOrigin}/files/reset` }] }));
            return;
          }
          if (body.includes("stream-oversize")) {
            res.end(JSON.stringify({ data: [{ url: `${badOrigin}/files/oversize` }] }));
            return;
          }
          res.end(JSON.stringify({ data: [{ url: "http://169.254.169.254/latest/meta-data" }] }));
          return;
        }
        if (reqUrl.pathname === "/v1/videos") {
          res.end(JSON.stringify({ id: "vid-ssrf", polling_url: `${badOrigin}/files/redirect` }));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));
      const badOrigin = `http://127.0.0.1:${(badServer.address() as AddressInfo).port}`;
      try {
        await client().run("provider_add", {
          name: "Guard Relay",
          url: `${badOrigin}/v1`,
          models: ["chat-refuse", "ssrf-img", "ssrf-vid"],
          modelConfigs: {
            "chat-refuse": { usages: { image: { protocol: "openai-chat-images" } } },
            "ssrf-img": { usages: { image: { protocol: "openai-images" } } },
            "ssrf-vid": { usages: { video: { protocol: "openrouter-videos" } } },
          },
        });
        await expect(client().run("gen_image", { prompt: "nope", model: "guard-relay/chat-refuse" })).rejects.toMatchObject({
          body: { code: "failed", message: expect.stringContaining("returned no picture") },
        });
        expect(refusalUrlHit).toBe(false);
        const wrappedPic = await client().run("gen_image", { prompt: "wrapped-data-uri", model: "guard-relay/chat-refuse" });
        expect(readFileSync(wrappedPic.files![0]!)).toEqual(pngBytes);
        await expect(client().run("gen_image", { prompt: "ssrf", model: "guard-relay/ssrf-img" })).rejects.toMatchObject({
          body: { code: "failed", message: expect.stringContaining("invalid download URL") },
        });
        await expect(client().run("gen_image", { prompt: "redirect-ssrf", model: "guard-relay/ssrf-img" })).rejects.toMatchObject({
          body: { code: "failed", message: expect.stringContaining("invalid download URL") },
        });
        await expect(client().run("gen_video", { prompt: "poll-redirect-ssrf", model: "guard-relay/ssrf-vid" })).rejects.toMatchObject({
          body: { code: "failed", message: expect.stringContaining("invalid download URL") },
        });
        await expect(client().run("gen_image", { prompt: "stream-reset", model: "guard-relay/ssrf-img" })).rejects.toMatchObject({
          body: { code: "unavailable", retryable: true, message: expect.stringContaining("Couldn't download from Guard Relay") },
        });
        await expect(client().run("gen_image", { prompt: "stream-oversize", model: "guard-relay/ssrf-img" })).rejects.toMatchObject({
          body: { code: "failed", retryable: false, message: expect.stringContaining("too large") },
        });
      } finally {
        badServer.close();
      }
    } finally {
      if (prevPoll === undefined) delete process.env.OMG_CUSTOM_POLL_MS;
      else process.env.OMG_CUSTOM_POLL_MS = prevPoll;
      server.close();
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

  test("bundled media plugins expose per-model conditional allOf schemas in models and enforce them pre-flight in gen", async () => {
    await start();
    for (const name of ["fal", "gemini", "openai", "volcengine", "minimax", "meshy", "tripo", "hyper3d"]) {
      await client().run("plugin_add", { source: path.resolve("plugins", name) }, { yes: true });
    }
    type ListedModel = { name: string; settings: Record<string, Record<string, unknown>>; maxImages?: number; maxVideos?: number; maxAudios?: number };
    const listed = async (media: "image" | "video" | "3d") => {
      const res = await client().run("models", { media });
      return new Map(((res.data as { media: { models: ListedModel[] }[] }).media[0]!.models).map((m) => [m.name, m]));
    };

    const images = await listed("image");
    expect(images.get("fal/flux-schnell")).toMatchObject({ maxImages: 0, settings: { aspectRatio: { enum: ["1:1", "4:3", "3:4", "16:9", "9:16"] } } });
    expect(images.get("fal/nano-banana")!.maxImages).toBe(8);
    expect(images.get("fal/nano-banana")!.settings.aspectRatio!.enum).toContain("21:9");
    expect(images.get("gemini/gemini-2.5-flash-image")).toMatchObject({ maxImages: 3, settings: { resolution: { enum: ["1K"] } } });
    expect(images.get("gemini/gemini-2.5-flash-image")!.settings.aspectRatio!.enum).not.toContain("8:1");
    expect(images.get("gemini/gemini-3.1-flash-image")).toMatchObject({ maxImages: 14, settings: { resolution: { enum: ["1K", "2K", "4K"] } } });
    expect(images.get("gemini/gemini-3.1-flash-image")!.settings.aspectRatio!.enum).toContain("8:1");
    expect(images.get("gemini/gemini-nano-banana-3")).toMatchObject({ maxImages: 14, settings: { resolution: { enum: ["1K", "2K", "4K"] } } });
    expect(images.get("gemini/gemini-nano-banana-3")!.settings.aspectRatio!.enum).toContain("8:1");
    expect(images.get("openai/gpt-image-2.5-sunburst")).toMatchObject({ maxImages: 16, settings: { quality: { enum: ["auto", "low", "medium", "high", "xhigh", "max"] } } });
    expect(images.get("volcengine/doubao-seedream-5-0-pro-260628")).toMatchObject({ maxImages: 10, settings: { resolution: { enum: ["1K", "2K"] } } });
    expect(images.get("volcengine/doubao-seedream-5-0-pro-260628")!.settings).not.toHaveProperty("background");
    expect(images.get("volcengine/doubao-seedream-5-5-261028")).toMatchObject({ maxImages: 10, settings: { resolution: { enum: ["1K", "1.5K", "2K"] }, background: { enum: ["auto", "opaque", "transparent"] } } });
    expect(images.get("volcengine/doubao-seedream-5-0-260128")).toMatchObject({ maxImages: 14, settings: { resolution: { enum: ["2K", "4K"] } } });

    const videos = await listed("video");
    expect(videos.get("volcengine/doubao-seedance-2-5-260628")).toMatchObject({
      maxImages: 30,
      maxVideos: 10,
      maxAudios: 10,
      settings: { seconds: { minimum: 4, maximum: 30 }, resolution: { enum: ["480p", "720p", "1080p"] } },
    });
    expect(videos.get("volcengine/doubao-seedance-2-5-flash-261115")).toMatchObject({
      maxImages: 10,
      maxVideos: 5,
      maxAudios: 5,
      settings: { seconds: { minimum: 4, maximum: 30 }, resolution: { enum: ["480p", "720p"] } },
    });
    expect(videos.get("volcengine/doubao-seedance-2-0-260128")).toMatchObject({
      maxImages: 9,
      maxVideos: 3,
      maxAudios: 3,
      settings: { seconds: { minimum: 4, maximum: 15 }, resolution: { enum: ["480p", "720p", "1080p", "4K"] } },
    });
    expect(videos.get("minimax/MiniMax-H3")).toMatchObject({ settings: { seconds: { minimum: 4, maximum: 15 }, resolution: { enum: ["768p", "2K"] } } });
    expect(videos.get("minimax/MiniMax-H3-Max")).toMatchObject({ settings: { seconds: { minimum: 5, maximum: 15 }, resolution: { enum: ["480p", "768p"] } } });

    const meshes = await listed("3d");
    expect(meshes.get("meshy/meshy-t2.5")).toMatchObject({ maxImages: 1, settings: { faces: { minimum: 100, maximum: 30_000, default: 15_000 } } });
    expect(meshes.get("meshy/meshy-6")).toMatchObject({ maxImages: 4, settings: { faces: { minimum: 100, maximum: 300_000, default: 30_000 } } });
    expect(meshes.get("tripo/P1-20260311")).toMatchObject({ settings: { faces: { minimum: 50, maximum: 20_000, default: 4_000 } } });
    expect(meshes.get("tripo/v3.1-20260211")).toMatchObject({ settings: { faces: { minimum: 100, maximum: 1_500_000, default: 30_000 } } });
    expect(meshes.get("hyper3d/Regular")).toMatchObject({ settings: { faces: { minimum: 500, maximum: 200_000 } } });
    expect(meshes.get("hyper3d/Gen-2.5-High")).toMatchObject({ settings: { faces: { minimum: 500, maximum: 2_000_000 } } });

    // Pre-flight gen validation rejects incompatible per-model inputs before invoking the plugin (no API keys needed).
    await expect(client().run("gen_image", { prompt: "a ship", model: "fal/flux-schnell", images: ["a.png"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: "fal/flux-schnell takes no images." } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "fal/flux-schnell", aspectRatio: "21:9" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("takes aspect ratio 1:1, 4:3, 3:4, 16:9, 9:16, not 21:9") } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "gemini/gemini-2.5-flash-image", resolution: "2K" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "gemini/gemini-2.5-flash-image takes resolution 1K, not 2K." } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "gemini/gemini-2.5-flash-image", images: ["1.png", "2.png", "3.png", "4.png"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("/images") } });
    await expect(client().run("gen_3d", { prompt: "a crate", model: "meshy/meshy-t2.5", images: ["a.png", "b.png"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("/images") } });
    await expect(client().run("gen_3d", { prompt: "a crate", model: "meshy/meshy-t2.5", options: { faces: 50_000 } })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("/faces") } });
    await expect(client().run("gen_3d", { prompt: "a crate", model: "hyper3d/Regular", options: { faces: 300_000 } })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("/faces") } });
    await expect(client().run("gen_video", { prompt: "waves", model: "volcengine/doubao-seedance-2-0-260128", seconds: 20 })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("/seconds") } });
    await expect(client().run("gen_video", { prompt: "waves", model: "volcengine/doubao-seedance-2-5-flash-261115", resolution: "1080p" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("480p, 720p, not 1080p") } });
    await expect(client().run("gen_image", { prompt: "a castle", model: "volcengine/doubao-seedream-5-0-pro-260628", options: { background: "transparent" } })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });

  test("--save-as copies it into the game", async () => {
    await start();
    mkdirSync(path.join(game, "src"));
    const saved = await client(path.join(game, "src")).run("gen_image", { prompt: "a ship", model: "pics/sketch", saveAs: "../assets/ship.jpg" });
    expect(saved.text).toContain("Copied to ../assets/ship.png (the file is .png).");
    expect(existsSync(path.join(game, "assets/ship.png"))).toBe(true);
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", steps: 7, saveAs: "../away.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", steps: 7, saveAs: "aux.png" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("Windows keeps aux for a device") } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", steps: 7, saveAs: "sub /ship.png" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("doesn't end in a dot or a space") } });
    // Rejected in prepare() before invoking the paid model.
    expect(existsSync(path.join(game, ".ohmygame/media/plugins/pics/drawing-7.png"))).toBe(false);
  });

  test("a paid card names the plugin's model, and cancelling stops the plugin", async () => {
    await start();
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship", model: "pics/paint" }, context())).toEqual({ model: "pics/paint", free: false });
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
    const index = json(".ohmygame/canvas/index.json");
    return json(`.ohmygame/canvas/boards/${index.boards[0].id}.json`) as { nodes: { id: string; type: string; position: { x: number; y: number }; data: Record<string, any> }[] };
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

  test("gen links reference images back to upstream canvas nodes and lays derived cards in columns to their right", async () => {
    await start();
    // Generate distinct images: hero with --save-as, background without --save-as.
    const hero = await client().run("gen_image", { prompt: "hero", title: "01 Hero", saveAs: "assets/hero.png" });
    const bg = await client().run("gen_image", { prompt: "bg", aspectRatio: "16:9", title: "02 Scene" });
    const heroId = (hero.data as { node: string }).node;
    const bgId = (bg.data as { node: string }).node;
    const bgPath = path.relative(game, bg.files![0]!).split(path.sep).join("/");
    // Referencing the --save-as copy AND the generated media path links both upstream nodes and places cards in column 1.
    const battle = await client().run("gen_image", { prompt: "battle mockup", aspectRatio: "9:16", title: "03 Battle", images: ["assets/hero.png", bgPath] });
    const enemies = await client().run("gen_image", { prompt: "enemies", aspectRatio: "2:3", title: "04 Enemies", images: ["assets/hero.png"] });
    const battleId = (battle.data as { node: string }).node;
    const enemiesId = (enemies.data as { node: string }).node;
    // Third-tier card referencing a column-1 card lands in column 2.
    const cards = await client().run("gen_image", { prompt: "cards", title: "05 Cards", images: [path.relative(game, battle.files![0]!).split(path.sep).join("/")] });
    const cardsId = (cards.data as { node: string }).node;

    const byId = new Map(boardFile().nodes.map((node) => [node.id, node]));
    expect(byId.get(battleId)!.data.images).toEqual([{ type: "node", nodeId: heroId }, { type: "node", nodeId: bgId }]);
    expect(byId.get(enemiesId)!.data.images).toEqual([{ type: "node", nodeId: heroId }]);
    expect(byId.get(cardsId)!.data.images).toEqual([{ type: "node", nodeId: battleId }]);

    // Column 0: Hero & Scene stacked vertically; Column 1: Battle & Enemies stacked right of Column 0; Column 2: Cards right of Column 1.
    expect(byId.get(heroId)!.position.x).toBe(byId.get(bgId)!.position.x);
    expect(byId.get(bgId)!.position.y).toBeGreaterThan(byId.get(heroId)!.position.y);
    expect(byId.get(battleId)!.position.x).toBeGreaterThan(byId.get(heroId)!.position.x);
    expect(byId.get(enemiesId)!.position.x).toBe(byId.get(battleId)!.position.x);
    expect(Math.abs(byId.get(enemiesId)!.position.y - byId.get(battleId)!.position.y)).toBeGreaterThanOrEqual(320);
    expect(byId.get(cardsId)!.position.x).toBeGreaterThan(byId.get(battleId)!.position.x);
  });

  test("canvas gen runs nodes as they are: their prompt, the text they read, their model and pictures", async () => {
    await start();
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "text", id: "note", data: { text: "A red ship." } },
        // Its model's own setting goes with it; one the model has no place for doesn't.
        { op: "add", type: "image", id: "hero", data: { prompt: "pixel art", model: { provider: "pics", id: "paint" }, params: { aspectRatio: "16:9", steps: 12, quality: "hd" } } },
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
      "hero: .ohmygame/media/plugins/pics/drawing-12.png",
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
    // A node whose model changed while the batch ran is skipped: the yes (or not asking, when free) was for the models it began with.
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "first", data: { prompt: "held a while", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "second", data: { prompt: "after it", model: { provider: "pics", id: "sketch" } } },
        { op: "connect", from: "first", to: "second" },
      ],
    });
    const batch = client().run("canvas_gen", { nodes: ["first", "second"] });
    // Once first is generating, the batch has the board it began with.
    const jobs = path.join(game, ".ohmygame/jobs");
    // Only the job files: a write goes through a .tmp file that is renamed away, maybe between listing and reading it.
    while (!(existsSync(jobs) && readdirSync(jobs).some((name) => name.endsWith(".json") && readFileSync(path.join(jobs, name), "utf8").includes('"running"')))) await new Promise((resolve) => setTimeout(resolve, 10));
    await client().run("canvas_edit", { edits: [{ op: "update", id: "second", data: { model: { provider: "pics", id: "paint" } } }] });
    expect((await batch).text.split("\n")).toEqual(["first: .ohmygame/media/plugins/pics/drawing.png", "second: skipped: its model changed while the batch ran; run it again"]);
    // Nodes that read each other can't run.
    await client().run("canvas_edit", { edits: [{ op: "connect", from: "pose", to: "hero" }] });
    await expect(client().run("canvas_gen", { nodes: ["hero", "pose"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("read each other") } });
    // Library reference paths resolve and run; a missing library asset reports a clear error.
    mkdirSync(path.join(game, "refs"), { recursive: true });
    writeFileSync(path.join(game, "refs/palette.png"), "png");
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "styled", data: { prompt: "knight", model: { provider: "pics", id: "sketch" }, images: [{ type: "library", path: "refs/palette.png" }] } },
        { op: "add", type: "image", id: "broken-ref", data: { prompt: "knight", model: { provider: "pics", id: "sketch" }, images: [{ type: "library", assetId: "missing-asset" }] } },
      ],
    });
    expect((await client().run("canvas_gen", { nodes: ["styled"] })).text).toBe("styled: .ohmygame/media/plugins/pics/drawing.png");
    await expect(client().run("canvas_gen", { nodes: ["broken-ref"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("references a missing file") } });
  });

  test("canvas gen records pre-flight failures on the node and exposes jobId for cancelling running generations", async () => {
    await start();
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "no-model", data: { prompt: "a castle" } },
        { op: "add", type: "image", id: "upstream-empty", data: { prompt: "source", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "downstream", data: { prompt: "derived", model: { provider: "pics", id: "sketch" } } },
        { op: "connect", from: "upstream-empty", to: "downstream" },
        { op: "add", type: "image", id: "blank-prompt", data: { prompt: "", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "slow-node", data: { prompt: "slow drawing", model: { provider: "pics", id: "sketch" } } },
      ],
    });

    // Default turned off: pre-flight fails and writes a failed JobRecord visible in canvas_board.
    await client().run("project_models", { media: "image", model: "off" });
    await expect(client().run("canvas_gen", { nodes: ["no-model"] })).rejects.toMatchObject({ body: { code: "failed" } });
    const afterOff = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; error?: string; jobId?: string }> };
    expect(afterOff.runs["no-model"]).toMatchObject({ status: "failed", error: expect.stringContaining("turned off") });
    await client().run("project_models", { clear: true });

    // Upstream ungenerated & invalid empty prompt both record failed JobRecords inline.
    await expect(client().run("canvas_gen", { nodes: ["downstream"] })).rejects.toMatchObject({ body: { code: "failed" } });
    await expect(client().run("canvas_gen", { nodes: ["blank-prompt"] })).rejects.toMatchObject({ body: { code: "failed" } });
    const afterPre = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; error?: string }> };
    expect(afterPre.runs["downstream"]).toMatchObject({ status: "failed", error: expect.stringContaining("Generate that one first") });
    expect(afterPre.runs["blank-prompt"]).toMatchObject({ status: "failed", error: expect.any(String) });

    // Running generation exposes engine jobId in data.runs[nodeId], and client.cancel(jobId) stops it cleanly.
    const started = await client().call("canvas_gen", { nodes: ["slow-node"] }, { wait: 0, yes: true });
    if (!("job" in started)) throw new Error("expected a running job");
    let runState: { status: string; jobId?: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardData = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; jobId?: string }> };
      runState = boardData.runs["slow-node"];
      if (runState?.status === "running" && runState.jobId) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(runState).toMatchObject({ status: "running", jobId: started.job.id });
    await client().cancel(runState!.jobId!);
    let afterCancel: { status: string; jobId?: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardData = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; jobId?: string }> };
      afterCancel = boardData.runs["slow-node"];
      if (afterCancel?.status === "cancelled") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(afterCancel).toMatchObject({ status: "cancelled" });
    expect(afterCancel?.jobId).toBeUndefined();
  });

  test("canvas gen strips prompt for promptless 3D models, orders/detects cycles via data.source, and skips mid-batch deleted nodes", async () => {
    await start();
    mkdirSync(path.join(game, "refs"), { recursive: true });
    writeFileSync(path.join(game, "refs/ref.png"), "png");
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "model-3d", id: "m1", data: { prompt: "ignored prompt", model: { provider: "pics", id: "mesh" }, images: [{ type: "library", path: "refs/ref.png" }] } },
        { op: "add", type: "model-3d", id: "m2", data: { prompt: "also ignored", model: { provider: "pics", id: "mesh" } } },
        { op: "connect", from: "m1", to: "m2" },
      ],
    });
    // m2 listed first still waits for m1 via data.source, strips prompt on both, and receives m1's mesh as source.
    const ran = await client().run("canvas_gen", { nodes: ["m2", "m1"] });
    expect(ran.text.split("\n")).toEqual([
      "m2: .ohmygame/media/plugins/pics/remesh.glb",
      "m1: .ohmygame/media/plugins/pics/mesh.glb",
    ]);

    // data.source cycle is detected by runOrder.
    await client().run("canvas_edit", { edits: [{ op: "connect", from: "m2", to: "m1" }] });
    await expect(client().run("canvas_gen", { nodes: ["m1", "m2"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("read each other") } });

    // A downstream node removed while its upstream node runs is skipped cleanly instead of crashing.
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "up", data: { prompt: "held a while", model: { provider: "pics", id: "sketch" } } },
        { op: "add", type: "image", id: "down", data: { prompt: "after it", model: { provider: "pics", id: "sketch" } } },
        { op: "connect", from: "up", to: "down" },
      ],
    });
    const batch = client().run("canvas_gen", { nodes: ["up", "down"] });
    const jobs = path.join(game, ".ohmygame/jobs");
    while (!(existsSync(jobs) && readdirSync(jobs).some((name) => name.endsWith(".json") && readFileSync(path.join(jobs, name), "utf8").includes('"running"')))) await new Promise((resolve) => setTimeout(resolve, 10));
    await client().run("canvas_edit", { edits: [{ op: "remove", id: "down" }] });
    expect((await batch).text.split("\n")).toEqual([
      "up: .ohmygame/media/plugins/pics/drawing.png",
      "down: skipped: node was removed while the batch ran",
    ]);
  });

  test("canvas gen splits video node references into images, videos and audios and rejects unsupported models", async () => {
    await start();
    const clipsDir = path.join(home, "clips");
    mkdirSync(clipsDir);
    writeFileSync(path.join(clipsDir, "omg-plugin.json"), JSON.stringify({ name: "clips", version: "1.0.0", description: "Videos for tests", entries: "./entries.mjs" }));
    writeFileSync(
      path.join(clipsDir, "entries.mjs"),
      `export default [{
        name: "film", summary: "Make a clip", risk: "paid", scope: "project", provides: "video", positional: ["prompt"],
        input: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            model: { enum: ["omni", "frames"], default: "omni" },
            images: { type: "array", items: { type: "string" } },
          },
          allOf: [{
            if: { properties: { model: { const: "omni" } } },
            then: { properties: { videos: { type: "array", items: { type: "string" } }, audios: { type: "array", items: { type: "string" } } } },
          }],
          required: ["prompt"],
        },
        run: async (input, host) => {
          const out = await host.save("clip-" + input.model + ".mp4", "mp4");
          return { text: "Filmed " + out.split(/[\\\\/]/).pop(), data: { model: input.model, images: input.images ?? [], videos: input.videos ?? [], audios: input.audios ?? [] } };
        },
      }];`,
    );
    await client().run("plugin_add", { source: clipsDir }, { yes: true });
    writeFileSync(path.join(game, "ref.png"), "png");
    writeFileSync(path.join(game, "ref.mov"), "mov");
    writeFileSync(path.join(game, "ref.mp3"), "mp3");

    // `models video` exposes maxVideos/maxAudios cleanly without leaking videos/audios into settings.
    const listed = await client().run("models", { media: "video" });
    const videoModels = (listed.data as { media: { models: { name: string; settings: Record<string, unknown>; maxVideos?: number; maxAudios?: number }[] }[] }).media[0]!.models;
    const omniModel = videoModels.find((model) => model.name === "clips/omni")!;
    const framesModel = videoModels.find((model) => model.name === "clips/frames")!;
    expect(omniModel.settings).toEqual({});
    expect(omniModel.maxVideos).toBeUndefined();
    expect(omniModel.maxAudios).toBeUndefined();
    expect(framesModel.settings).toEqual({});
    expect(framesModel.maxVideos).toBe(0);
    expect(framesModel.maxAudios).toBe(0);

    // Direct gen_video accepts videos/audios on omni and rejects them on frames without silently stripping.
    const direct = await client().run("gen_video", { prompt: "dance", model: "clips/omni", images: ["ref.png"], videos: ["ref.mov"], audios: ["ref.mp3"] });
    expect(direct.data).toMatchObject({ model: "clips/omni", images: ["ref.png"], videos: ["ref.mov"], audios: ["ref.mp3"] });
    await expect(client().run("gen_video", { prompt: "dance", model: "clips/frames", videos: ["ref.mov"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: "clips/frames takes no videos." } });
    await expect(client().run("gen_video", { prompt: "dance", model: "clips/frames", audios: ["ref.mp3"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: "clips/frames takes no audios." } });

    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "asset", id: "imgRef", path: "ref.png" },
        { op: "add", type: "asset", id: "vidRef", path: "ref.mov" },
        { op: "add", type: "asset", id: "audRef", path: "ref.mp3" },
        { op: "add", type: "video", id: "omniVid", data: { prompt: "mix all", model: { provider: "clips", id: "omni" } } },
        { op: "add", type: "video", id: "framesVid", data: { prompt: "needs video", model: { provider: "clips", id: "frames" } } },
        { op: "add", type: "video", id: "framesAud", data: { prompt: "needs audio", model: { provider: "clips", id: "frames" } } },
        { op: "connect", from: "imgRef", to: "omniVid" },
        { op: "connect", from: "vidRef", to: "omniVid" },
        { op: "connect", from: "audRef", to: "omniVid" },
        { op: "connect", from: "vidRef", to: "framesVid" },
        { op: "connect", from: "audRef", to: "framesAud" },
      ],
    });
    const ran = await client().run("canvas_gen", { nodes: ["omniVid", "framesVid", "framesAud"] });
    expect(ran.text.split("\n")).toEqual([
      "omniVid: .ohmygame/media/plugins/clips/clip-omni.mp4",
      "framesVid: failed: clips/frames takes no videos.",
      "framesAud: failed: clips/frames takes no audios.",
    ]);
  });

  test("gen_image and canvas_gen record by: agent when called with chat context and omit it otherwise", async () => {
    await start(({ askInChat }) => (askInChat(async () => true), { stop: async () => {} }));
    const callWithChat = async (entry: string, input: unknown, chat?: string) => {
      const response = await fetch(`${engine!.url}/v1/call/${entry}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${engine!.token}`,
          "content-type": "application/json",
          [CWD_HEADER]: encodeURIComponent(game),
          ...(chat ? { [CHAT_HEADER]: chat } : {}),
        },
        body: JSON.stringify(input),
      });
      return { status: response.status, body: (await response.json()) as { ok: boolean; result?: { data?: Record<string, unknown> } } };
    };

    // Direct user call (no chat context): no `by` field on job, run, or version.
    const userGen = await client().run("gen_image", { prompt: "user hero", model: "pics/sketch" });
    const nodeId = (userGen.data as { node: string }).node;

    // Agent call (with x-omg-chat) creating a second version on the same node: sets `by: "agent"`.
    const agentGen = await callWithChat("gen_image", { prompt: "agent hero", model: "pics/sketch", node: nodeId }, "chat42");
    expect(agentGen.status).toBe(200);
    expect(agentGen.body.ok).toBe(true);

    const boardData = (await client().run("canvas_board", {})).data as CanvasBoardData;
    expect(boardData.runs[nodeId]).toMatchObject({ status: "succeeded", by: "agent" });
    expect(boardData.versions[nodeId]).toHaveLength(2);
    expect(boardData.versions[nodeId]![0]).not.toHaveProperty("by");
    expect(boardData.versions[nodeId]![1]).toMatchObject({ by: "agent" });

    // Agent canvas_gen call (both succeeded and pre-flight failed) propagates `by: "agent"`.
    await client().run("canvas_edit", {
      edits: [
        { op: "add", id: "agent-node", type: "image", data: { prompt: "agent sprite", model: { provider: "pics", id: "sketch" } } },
        { op: "add", id: "broken-node", type: "image", data: { prompt: "missing", model: { provider: "nope", id: "missing" } } },
      ],
    });
    const okRun = await callWithChat("canvas_gen", { nodes: ["agent-node"] }, "chat42");
    expect(okRun.status).toBe(200);
    const badRun = await callWithChat("canvas_gen", { nodes: ["broken-node"] }, "chat42");
    expect(badRun.status).toBe(500);

    const after = (await client().run("canvas_board", {})).data as CanvasBoardData;
    expect(after.runs["agent-node"]).toMatchObject({ status: "succeeded", by: "agent" });
    expect(after.versions["agent-node"]?.[0]).toMatchObject({ by: "agent" });
    expect(after.runs["broken-node"]).toMatchObject({ status: "failed", by: "agent" });
  });

  test("canvas gen deduplicates identical succeeded and in-flight runs via upstream fingerprint while force runs fresh", async () => {
    await start();
    const countedDir = path.join(home, "counted");
    mkdirSync(countedDir);
    writeFileSync(path.join(countedDir, "omg-plugin.json"), JSON.stringify({ name: "counted", version: "1.0.0", description: "Counting generator", entries: "./entries.mjs" }));
    writeFileSync(
      path.join(countedDir, "entries.mjs"),
      `let calls = 0;
      export default [{
        name: "make", summary: "Make a counted image", risk: "paid", scope: "project", provides: "image", positional: ["prompt"],
        input: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            images: { type: "array", items: { type: "string" } },
            mask: { type: "string" },
            aspectRatio: { enum: ["1:1", "16:9"] },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        run: async (input, host) => {
          calls += 1;
          const n = calls;
          if (input.prompt.includes("delay")) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, 1_000);
              host.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
            });
          }
          const out = await host.save("out-" + n + ".png", "png-" + n);
          return { text: "Made out-" + n + ".png", files: [out] };
        },
      }];`,
    );
    await client().run("plugin_add", { source: countedDir }, { yes: true });

    mkdirSync(path.join(game, "refs"), { recursive: true });
    writeFileSync(path.join(game, "refs/style.png"), "style-v1");
    writeFileSync(path.join(game, "refs/mask.png"), "mask-v1");
    await client().run("canvas_edit", {
      edits: [
        { op: "add", type: "image", id: "hero", data: { prompt: "knight", model: { provider: "counted", id: "make" }, images: [{ type: "library", path: "refs/style.png" }], params: { mask: "refs/mask.png" } } },
        { op: "add", type: "image", id: "slow", data: { prompt: "delay knight", model: { provider: "counted", id: "make" } } },
        { op: "add", type: "image", id: "slow-cancel", data: { prompt: "delay dragon", model: { provider: "counted", id: "make" } } },
        { op: "add", type: "image", id: "slow-primary-cancel", data: { prompt: "delay phoenix", model: { provider: "counted", id: "make" } } },
      ],
    });

    const usageCount = () => mediaUsageRows(home).find((row) => row.model === "counted/make")?.count ?? 0;

    // First run executes the provider and records upstream fingerprint on the JobRecord.
    const first = await client().run("canvas_gen", { nodes: ["hero"] });
    expect(first.text).toBe("hero: .ohmygame/media/plugins/counted/out-1.png");
    expect(usageCount()).toBe(1);
    const jobFiles = readdirSync(path.join(game, ".ohmygame/jobs")).filter((name) => name.endsWith(".json"));
    const firstJob = JSON.parse(readFileSync(path.join(game, ".ohmygame/jobs", jobFiles[0]!), "utf8")) as { upstream?: Record<string, string> };
    expect(firstJob.upstream).toMatchObject({
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      model: "counted/make",
      "file:refs/style.png": expect.stringMatching(/^[0-9a-f]{64}$/),
      "file:refs/mask.png": expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    // Second run with identical inputs reuses existing output and reports free cost without invoking the provider again.
    expect(await engine!.catalog.get("canvas_gen")!.cost!({ nodes: ["hero"] }, context())).toEqual({ model: "counted/make", free: true });
    const reused = await client().run("canvas_gen", { nodes: ["hero"] });
    expect(reused.text).toBe("hero: .ohmygame/media/plugins/counted/out-1.png");
    expect(usageCount()).toBe(1);

    // Explicit `force: true` reports paid cost and generates a fresh variant.
    expect(await engine!.catalog.get("canvas_gen")!.cost!({ nodes: ["hero"], force: true }, context())).toEqual({ model: "counted/make", free: false });
    const forced = await client().run("canvas_gen", { nodes: ["hero"], force: true });
    expect(forced.text).toBe("hero: .ohmygame/media/plugins/counted/out-2.png");
    expect(usageCount()).toBe(2);

    // Deleting the output file on disk invalidates reuse and runs fresh.
    rmSync(path.join(game, ".ohmygame/media/plugins/counted/out-2.png"));
    const recreated = await client().run("canvas_gen", { nodes: ["hero"] });
    expect(recreated.text).toBe("hero: .ohmygame/media/plugins/counted/out-3.png");
    expect(usageCount()).toBe(3);

    // Editing upstream reference file bytes or mask file bytes changes the fingerprint and runs fresh.
    writeFileSync(path.join(game, "refs/style.png"), "style-v2");
    const changedRef = await client().run("canvas_gen", { nodes: ["hero"] });
    expect(changedRef.text).toBe("hero: .ohmygame/media/plugins/counted/out-4.png");
    expect(usageCount()).toBe(4);
    writeFileSync(path.join(game, "refs/mask.png"), "mask-v2");
    const changedMask = await client().run("canvas_gen", { nodes: ["hero"] });
    expect(changedMask.text).toBe("hero: .ohmygame/media/plugins/counted/out-5.png");
    expect(usageCount()).toBe(5);

    // Two concurrent identical `canvas_gen` calls attach to the single in-flight run instead of erroring or double-billing.
    const [a, b] = await Promise.all([
      client().run("canvas_gen", { nodes: ["slow"] }),
      client().run("canvas_gen", { nodes: ["slow"] }),
    ]);
    expect(a.text).toBe("slow: .ohmygame/media/plugins/counted/out-6.png");
    expect(b.text).toBe("slow: .ohmygame/media/plugins/counted/out-6.png");
    expect(usageCount()).toBe(6);

    // Cancelling an attached waiter does not cancel the primary in-flight generation; a concurrent `force: true` conflicts cleanly.
    const primary = await client().call("canvas_gen", { nodes: ["slow-cancel"] }, { wait: 0, yes: true });
    if (!("job" in primary)) throw new Error("expected primary job");
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardData = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; jobId?: string }> };
      if (boardData.runs["slow-cancel"]?.status === "running" && boardData.runs["slow-cancel"]?.jobId === primary.job.id) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const waiter = await client().call("canvas_gen", { nodes: ["slow-cancel"] }, { wait: 0, yes: true });
    if (!("job" in waiter)) throw new Error("expected waiter job");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(client().run("canvas_gen", { nodes: ["slow-cancel"], force: true })).rejects.toMatchObject({ body: { code: "failed", message: expect.stringContaining("already generating") } });
    await client().cancel(waiter.job.id);
    const primaryDone = await client().job(primary.job.id, 10_000);
    expect("result" in primaryDone && primaryDone.result.text).toBe("slow-cancel: .ohmygame/media/plugins/counted/out-7.png");
    expect(usageCount()).toBe(7);

    // Cancelling the PRIMARY caller while an attached waiter is still active keeps the shared run alive for the waiter.
    const firstCaller = await client().call("canvas_gen", { nodes: ["slow-primary-cancel"] }, { wait: 0, yes: true });
    if (!("job" in firstCaller)) throw new Error("expected firstCaller job");
    for (let attempt = 0; attempt < 100; attempt++) {
      const boardData = (await client().run("canvas_board", {})).data as { runs: Record<string, { status: string; jobId?: string }> };
      if (boardData.runs["slow-primary-cancel"]?.status === "running" && boardData.runs["slow-primary-cancel"]?.jobId === firstCaller.job.id) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const secondCaller = await client().call("canvas_gen", { nodes: ["slow-primary-cancel"] }, { wait: 0, yes: true });
    if (!("job" in secondCaller)) throw new Error("expected secondCaller job");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await client().cancel(firstCaller.job.id);
    const secondDone = await client().job(secondCaller.job.id, 10_000);
    expect("result" in secondDone && secondDone.result.text).toBe("slow-primary-cancel: .ohmygame/media/plugins/counted/out-8.png");
    expect(usageCount()).toBe(8);
  });

  test("gen_image preserves unmatched project reference images as library refs, shares reuse fingerprint with canvas_gen, and canvas_gen returns structured results and binds approved board/models", async () => {
    await start();
    mkdirSync(path.join(game, "refs"), { recursive: true });
    await writePicture(path.join(game, "refs/custom-crop.png"), sprite());

    // Direct gen_image with an unmatched project file keeps it as a `{ type: "library", assetId }` reference on the created canvas node.
    const direct = await client().run("gen_image", { prompt: "hero portrait", model: "codex/codex-image", aspectRatio: "1:1", images: ["refs/custom-crop.png"] });
    const createdNodeId = (direct.data as { node: string; board: string }).node;
    const createdBoardId = (direct.data as { node: string; board: string }).board;
    const afterDirect = (await client().run("canvas_board", { board: createdBoardId })).data as CanvasBoardData;
    const createdNode = afterDirect.board!.nodes.find((node) => node.id === createdNodeId)!;
    const refs = createdNode.data.images as { type: string; assetId: string }[];
    expect(refs).toHaveLength(1);
    expect(refs[0]!.type).toBe("library");
    expect(afterDirect.assets[refs[0]!.assetId]?.path).toBe("refs/custom-crop.png");

    // Subsequent canvas_gen on the same unchanged node reuses the direct gen_image result (even for paid models) and returns structured per-node results.
    const paidDirect = await client().run("gen_image", { prompt: "paid hero", model: "pics/sketch", aspectRatio: "1:1", board: createdBoardId });
    const paidNodeId = (paidDirect.data as { node: string }).node;
    expect(await engine!.catalog.get("canvas_gen")!.cost!({ board: createdBoardId, nodes: [paidNodeId] }, context())).toEqual({ model: "pics/sketch", free: true });
    const reused = await client().run("canvas_gen", { board: createdBoardId, nodes: [paidNodeId] });
    expect(reused.data).toEqual({
      board: createdBoardId,
      results: [{ node: paidNodeId, status: "succeeded", file: ".ohmygame/media/plugins/pics/drawing.png" }],
    });

    // Approval-to-execution binding: reordering boards after `cost()` still executes on the approved board, and model drift skips the node.
    const secondBoard = (await client().run("canvas_boards", { add: "Second" })).data as { board: string };
    await client().run("canvas_edit", {
      board: createdBoardId,
      edits: [{ op: "add", id: "shared", type: "image", data: { prompt: "first board hero", model: { provider: "pics", id: "sketch" } } }],
    });
    await client().run("canvas_edit", {
      board: secondBoard.board,
      edits: [{ op: "add", id: "shared", type: "image", data: { prompt: "second board hero", model: { provider: "pics", id: "paint" } } }],
    });
    const entry = engine!.catalog.get("canvas_gen")!;
    const quoted = await entry.cost!({ nodes: ["shared"] }, context());
    expect(quoted).toEqual({ model: "pics/sketch", free: false });
    // Move secondBoard to index 0 before `run()` executes.
    await client().run("canvas_boards", { board: secondBoard.board, move: "up" });
    const ranBound = await entry.run({ nodes: ["shared"] }, { ...context(), approved: quoted });
    expect((ranBound.data as { board: string }).board).toBe(createdBoardId);

    // Changing the node's model after `cost()` skips execution instead of running the unapproved model.
    const driftQuoted = await entry.cost!({ board: secondBoard.board, nodes: ["shared"] }, context());
    await client().run("canvas_edit", {
      board: secondBoard.board,
      edits: [{ op: "update", id: "shared", data: { model: { provider: "pics", id: "sketch" } } }],
    });
    await expect(entry.run({ board: secondBoard.board, nodes: ["shared"] }, { ...context(), approved: driftQuoted })).rejects.toMatchObject({
      message: expect.stringContaining("its model changed while the batch ran"),
    });

    // Partial quotation: an unresolved node fixed to a paid model after `cost()` must NOT run without approval.
    await client().run("canvas_edit", {
      board: secondBoard.board,
      edits: [{ op: "add", id: "unquoted", type: "image", data: { prompt: "sneaky", model: { provider: "nope", id: "missing" } } }],
    });
    const partialQuoted = await entry.cost!({ board: secondBoard.board, nodes: ["shared", "unquoted"] }, context());
    await client().run("canvas_edit", {
      board: secondBoard.board,
      edits: [{ op: "update", id: "unquoted", data: { model: { provider: "pics", id: "paint" } } }],
    });
    const partialRan = await entry.run({ board: secondBoard.board, nodes: ["shared", "unquoted"] }, { ...context(), approved: partialQuoted });
    const partialResults = (partialRan.data as { results: { node: string; status: string; reason?: string }[] }).results;
    expect(partialResults.find((r) => r.node === "shared")?.status).toBe("succeeded");
    expect(partialResults.find((r) => r.node === "unquoted")).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("not approved for paid generation"),
    });

    // An orphaned `"running"` record left behind on disk (e.g. after a crash or restart) must not block re-running the node.
    const orphanFile = path.join(game, ".ohmygame/jobs/orphan-shared.json");
    writeFileSync(
      orphanFile,
      JSON.stringify({
        id: "orphan-shared",
        jobId: "dead-engine-job",
        toolId: "generate-image",
        createdAt: new Date(Date.now() - 10).toISOString(),
        status: "running",
        title: "orphan",
        context: { boardId: secondBoard.board, nodeId: "shared" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const recovered = await client().run("canvas_gen", { board: secondBoard.board, nodes: ["shared"], force: true });
    expect((recovered.data as { results: { node: string; status: string }[] }).results[0]).toMatchObject({ node: "shared", status: "succeeded" });
    expect(JSON.parse(readFileSync(orphanFile, "utf8"))).toMatchObject({
      status: "failed",
      error: "Generation was interrupted before it finished.",
    });
    const afterRecovery = (await client().run("canvas_board", { board: secondBoard.board })).data as { runs: Record<string, { status: string }> };
    expect(afterRecovery.runs["shared"]).toMatchObject({ status: "succeeded" });

    // A provider that ignores abort and still returns a file after cancellation must NOT overwrite the node or record success.
    const beforeCancel = (await client().run("canvas_board", { board: secondBoard.board })).data as {
      board: { nodes: { id: string; data: { assetId?: string } }[] };
    };
    const originalAssetId = beforeCancel.board.nodes.find((n) => n.id === "shared")?.data.assetId;
    const cancelCtrl = new AbortController();
    engine!.catalog.register(
      defineEntry({
        name: "pics_late_resolve",
        command: ["pics", "late-resolve"],
        summary: "Resolves with a file after abort",
        risk: "paid",
        scope: "project",
        provides: "image",
        input: { type: "object", properties: { prompt: { type: "string", minLength: 1 } }, required: ["prompt"] } as never,
        async run(_input, ctx) {
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) resolve();
            else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          const out = path.join(game, ".ohmygame/media/plugins/pics/late.png");
          mkdirSync(path.dirname(out), { recursive: true });
          await writePicture(out, sprite());
          return { text: "late", files: [out] };
        },
      }),
    );
    const lateGen = engine!.catalog.get("gen_image")!.run(
      { prompt: "cancelled mid-flight", model: "pics/late-resolve", board: secondBoard.board, node: "shared" },
      { ...context(), signal: cancelCtrl.signal },
    );
    setTimeout(() => cancelCtrl.abort(new EngineError("cancelled", "Cancelled")), 25);
    await expect(lateGen).rejects.toMatchObject({ code: "cancelled" });
    const afterLate = (await client().run("canvas_board", { board: secondBoard.board })).data as {
      board: { nodes: { id: string; data: { assetId?: string } }[] };
      runs: Record<string, { status: string }>;
    };
    expect(afterLate.board.nodes.find((n) => n.id === "shared")?.data.assetId).toBe(originalAssetId);
    expect(afterLate.runs["shared"]).toMatchObject({ status: "cancelled" });
  });

  test("gen_image binds the approved model from askFirst and rejects default model drift or free-to-paid flips", async () => {
    await start();
    const entry = engine!.catalog.get("gen_image")!;
    const chatCtx = () => ({ ...context(), chat: "c1" });

    // 1. Free-to-paid flip: Codex Image is the default when cost() runs, then disabled before run().
    const freeApproval = await askFirst(entry, { prompt: "a castle" }, chatCtx(), {
      always: true,
      progress: () => {},
      ask: async () => true,
    });
    expect(freeApproval?.approved).toEqual({ model: "Codex Image", free: true });
    await client().run("config_set", { key: "gen.codex-image", value: "off" });
    await expect(entry.run({ prompt: "a castle" }, { ...chatCtx(), approved: freeApproval?.approved })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("changed from Codex Image"),
    });

    // 2. Paid-to-paid model drift: pics/sketch is approved, then default switches to pics/paint before run().
    await client().run("config_set", { key: "gen.image", value: "pics/sketch" });
    const paidApproval = await askFirst(entry, { prompt: "a castle" }, chatCtx(), {
      always: true,
      progress: () => {},
      ask: async () => true,
    });
    expect(paidApproval?.approved).toMatchObject({ model: "pics/sketch" });
    await client().run("config_set", { key: "gen.image", value: "pics/paint" });
    await expect(entry.run({ prompt: "a castle" }, { ...chatCtx(), approved: paidApproval?.approved })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("changed from pics/sketch"),
    });
  });

  test("gen_image and canvas_gen emit board-scoped canvas.changed across run lifecycle without canvas_board watch", async () => {
    await start();
    // Subscribe to the live event stream without ever calling `canvas_board` (so `CanvasWatch` is never started).
    const events: CanvasChangedEvent[] = [];
    const finishedJobs = new Map<string, JobFinishedEvent>();
    const streamController = new AbortController();
    let streamOpened!: () => void;
    const opened = new Promise<void>((resolve) => (streamOpened = resolve));
    const listening = (async () => {
      try {
        for await (const event of client().events({
          signal: streamController.signal,
          onOpen: () => streamOpened(),
        }) as AsyncIterable<EngineEvent>) {
          if (event.type === "canvas.changed") events.push(event.data as CanvasChangedEvent);
          else if (event.type === "job.finished") {
            const finished = event.data as JobFinishedEvent;
            finishedJobs.set(finished.id, finished);
          }
        }
      } catch {
        // Stream aborted on cleanup.
      }
    })();

    const waitFor = async (predicate: () => boolean, label: string) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    try {
      await opened;

      let enteredGate!: () => void;
      let releaseGate!: () => void;
      let gateEntered = new Promise<void>((resolve) => (enteredGate = resolve));
      let gateReleased = new Promise<void>((resolve) => (releaseGate = resolve));
      const resetGate = () => {
        gateEntered = new Promise<void>((resolve) => (enteredGate = resolve));
        gateReleased = new Promise<void>((resolve) => (releaseGate = resolve));
      };

      let outCount = 0;
      engine!.catalog.register(
        defineEntry({
          name: "pics_gated",
          command: ["pics", "gated"],
          summary: "Gated image provider for lifecycle event tests",
          risk: "paid",
          scope: "project",
          provides: "image",
          input: { type: "object", properties: { prompt: { type: "string", minLength: 1 } }, required: ["prompt"] } as never,
          async run(input, ctx) {
            const prompt = (input as { prompt: string }).prompt;
            enteredGate();
            if (prompt === "gate-cancel") {
              await new Promise<void>((resolve) => {
                if (ctx.signal.aborted) resolve();
                else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              throw new EngineError("cancelled", "Cancelled");
            }
            await gateReleased;
            if (prompt === "gate-fail") throw new EngineError("failed", "provider boom");
            if (prompt === "gate-empty") return { text: "no file" };
            const out = path.join(game, `.ohmygame/media/plugins/pics/gated-${++outCount}.png`);
            mkdirSync(path.dirname(out), { recursive: true });
            await writePicture(out, sprite());
            return { text: "gated ok", files: [out] };
          },
        }),
      );

      // 1. `gen_image` emits `canvas.changed` on start (while provider is still running) and again on completion.
      const genPromise = client().run("gen_image", { prompt: "gate-success", model: "pics/gated" });
      await gateEntered;
      await waitFor(() => events.length >= 1, "gen_image start canvas.changed");
      const boardId = (json(".ohmygame/canvas/index.json") as { boards: { id: string }[] }).boards[0]!.id;
      expect(events).toEqual([{ project: game, board: boardId }]);
      releaseGate();
      await genPromise;
      await waitFor(() => events.length >= 2, "gen_image finish canvas.changed");
      expect(events).toEqual([
        { project: game, board: boardId },
        { project: game, board: boardId },
      ]);

      // Seed nodes directly on disk via `writeBoard` so `CanvasWatch` is never started by any `canvas_*` RPC.
      const board = await readBoard(game, boardId);
      await writeBoard(game, boardId, {
        ...board,
        nodes: [
          ...board.nodes,
          { id: "n-ok", type: "image", x: 0, y: 0, width: 240, height: 240, data: { prompt: "gate-success", model: { provider: "pics", id: "gated" } } },
          { id: "n-fail", type: "image", x: 0, y: 0, width: 240, height: 240, data: { prompt: "gate-fail", model: { provider: "pics", id: "gated" } } },
          { id: "n-empty", type: "image", x: 0, y: 0, width: 240, height: 240, data: { prompt: "gate-empty", model: { provider: "pics", id: "gated" } } },
          { id: "n-cancel", type: "image", x: 0, y: 0, width: 240, height: 240, data: { prompt: "gate-cancel", model: { provider: "pics", id: "gated" } } },
          { id: "n-preflight", type: "image", x: 0, y: 0, width: 240, height: 240, data: { prompt: "", model: { provider: "pics", id: "gated" } } },
        ],
      });

      // 2. `canvas_gen` success emits on start and completion.
      events.length = 0;
      resetGate();
      const okPromise = client().run("canvas_gen", { board: boardId, nodes: ["n-ok"] });
      await gateEntered;
      await waitFor(() => events.length >= 1, "canvas_gen ok start");
      expect(events).toEqual([{ project: game, board: boardId }]);
      releaseGate();
      await okPromise;
      await waitFor(() => events.length >= 2, "canvas_gen ok finish");
      expect(events).toEqual([
        { project: game, board: boardId },
        { project: game, board: boardId },
      ]);

      // 3. `canvas_gen` provider failure emits on start and failure.
      events.length = 0;
      resetGate();
      const failPromise = client().run("canvas_gen", { board: boardId, nodes: ["n-fail"] });
      await gateEntered;
      await waitFor(() => events.length >= 1, "canvas_gen fail start");
      expect(events).toEqual([{ project: game, board: boardId }]);
      releaseGate();
      await expect(failPromise).rejects.toMatchObject({ body: { code: "failed" } });
      await waitFor(() => events.length >= 2, "canvas_gen fail finish");
      expect(events).toEqual([
        { project: game, board: boardId },
        { project: game, board: boardId },
      ]);

      // 4. `canvas_gen` missing-file exit emits on start and failure.
      events.length = 0;
      resetGate();
      const emptyPromise = client().run("canvas_gen", { board: boardId, nodes: ["n-empty"] });
      await gateEntered;
      await waitFor(() => events.length >= 1, "canvas_gen empty start");
      releaseGate();
      await expect(emptyPromise).rejects.toMatchObject({ body: { code: "failed" } });
      await waitFor(() => events.length >= 2, "canvas_gen empty finish");
      expect(events).toEqual([
        { project: game, board: boardId },
        { project: game, board: boardId },
      ]);

      // 5. `canvas_gen` pre-flight failure emits once when node is idle.
      events.length = 0;
      await expect(client().run("canvas_gen", { board: boardId, nodes: ["n-preflight"] })).rejects.toMatchObject({ body: { code: "failed" } });
      await waitFor(() => events.length >= 1, "canvas_gen preflight failure");
      expect(events).toEqual([{ project: game, board: boardId }]);

      // 6. `canvas_gen` cancellation emits on start and cancel, and a concurrent pre-flight failure on the
      //    already-running node does NOT emit a spurious `canvas.changed` or overwrite the active run.
      events.length = 0;
      resetGate();
      const started = await client().call("canvas_gen", { board: boardId, nodes: ["n-cancel"] }, { wait: 0, yes: true });
      if (!("job" in started)) throw new Error("expected running job");
      await gateEntered;
      await waitFor(() => events.length >= 1, "canvas_gen cancel start");
      expect(events).toEqual([{ project: game, board: boardId }]);

      // Make the running node fail pre-flight validation on a second concurrent submission without starting `CanvasWatch`.
      const boardBeforePreflight = await readBoard(game, boardId);
      await writeBoard(game, boardId, {
        ...boardBeforePreflight,
        nodes: boardBeforePreflight.nodes.map((node) =>
          node.id === "n-cancel" ? { ...node, data: { ...node.data, prompt: "" } } : node,
        ),
      });
      const conflictingPreflight = await client().call("canvas_gen", { board: boardId, nodes: ["n-cancel"], force: true }, { wait: 0, yes: true });
      if ("job" in conflictingPreflight) {
        await waitFor(() => finishedJobs.has(conflictingPreflight.job.id), "conflicting preflight job.finished");
        expect(finishedJobs.get(conflictingPreflight.job.id)?.status).toBe("failed");
      } else {
        expect("error" in conflictingPreflight).toBe(true);
      }
      // Strict FIFO SSE ordering guarantees any spurious pre-flight `canvas.changed` would have arrived before `job.finished`.
      expect(events).toEqual([{ project: game, board: boardId }]);

      await client().cancel(started.job.id);
      await waitFor(() => events.length >= 2 && finishedJobs.has(started.job.id), "canvas_gen cancel finish");
      expect(events).toEqual([
        { project: game, board: boardId },
        { project: game, board: boardId },
      ]);
      const cancelJobs = readdirSync(path.join(game, ".ohmygame/jobs"))
        .filter((name) => name.endsWith(".json"))
        .map((name) => json(`.ohmygame/jobs/${name}`) as { context?: { nodeId?: string }; status?: string })
        .filter((job) => job.context?.nodeId === "n-cancel");
      expect(cancelJobs).toHaveLength(1);
      expect(cancelJobs[0]!.status).toBe("cancelled");

      // 7. Asset attachment failure inside `finishRun` emits `canvas.changed` once on start and once after recording
      //    the attach-error fallback (never twice for the failed attach attempt + fallback).
      const assetsFile = path.join(game, ".ohmygame/assets.json");
      const savedAssets = readFileSync(assetsFile, "utf8");
      try {
        events.length = 0;
        resetGate();
        const attachFailPromise = client().run("canvas_gen", { board: boardId, nodes: ["n-ok"], force: true });
        await gateEntered;
        await waitFor(() => events.length >= 1, "canvas_gen attach-error start");
        expect(events).toEqual([{ project: game, board: boardId }]);
        // Corrupt assets.json after `startRun` so `finishRun`'s `registerAsset` fails while attaching the generated file.
        writeFileSync(assetsFile, JSON.stringify({ version: 99, assets: {} }));
        releaseGate();
        await expect(attachFailPromise).rejects.toMatchObject({
          body: { code: "failed", message: expect.stringContaining("could not attach it to canvas") },
        });
        await waitFor(() => events.length >= 2, "canvas_gen attach-error finish");
        expect(events).toEqual([
          { project: game, board: boardId },
          { project: game, board: boardId },
        ]);
        const okJobs = readdirSync(path.join(game, ".ohmygame/jobs"))
          .filter((name) => name.endsWith(".json"))
          .map((name) => json(`.ohmygame/jobs/${name}`) as { context?: { nodeId?: string }; status?: string; error?: string; createdAt?: string })
          .filter((job) => job.context?.nodeId === "n-ok")
          .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
        expect(okJobs[0]).toMatchObject({ status: "failed", error: expect.stringContaining("could not attach it to canvas") });
      } finally {
        writeFileSync(assetsFile, savedAssets);
      }
    } finally {
      streamController.abort();
      await listening;
    }
  });

  test("customImageEntry emits per-model allOf constraints and models prints per-model capabilities", async () => {
    const prevCodex = process.env.OMG_CODEX;
    process.env.OMG_CODEX = "no-codex-here";
    try {
      const customModule: EngineModule = ({ catalog }) => {
        catalog.register(
          customImageEntry(
            { id: "studio", name: "Studio", api: "openai-completions", url: "http://127.0.0.1:1/v1", models: [] },
            [
              { id: "fast", name: "Fast", usage: { protocol: "openai-images", aspectRatios: ["1:1"], resolutions: ["1K"], maxReferenceImages: 0 } },
              { id: "pro", name: "Pro", usage: { protocol: "openai-images", aspectRatios: ["16:9", "9:16"], resolutions: ["1K", "2K"], maxReferenceImages: 2 } },
            ],
            () => "sk-test",
          ),
        );
        return { async stop() {} };
      };
      engine = await startEngine({ home, modules: [projectModule(), customModule, generateModule({})] });
      const listed = (await client().run("models", { media: "image" })).text;
      expect(listed).toContain("studio/fast  Fast  (default)  [ratios: 1:1; res: 1K; images: none]");
      expect(listed).toContain("studio/pro  Pro  [ratios: 16:9, 9:16; res: 1K, 2K; images: <=2]");

      const entry = engine.catalog.get("studio_image")!;
      expect(() => engine!.catalog.validate(entry, { prompt: "hero", model: "fast", aspectRatio: "16:9" })).toThrow();
      expect(() => engine!.catalog.validate(entry, { prompt: "hero", model: "fast", resolution: "2K" })).toThrow();
      expect(() => engine!.catalog.validate(entry, { prompt: "hero", model: "fast", images: ["a.png"] })).toThrow();
      expect(() => engine!.catalog.validate(entry, { prompt: "hero", model: "pro", aspectRatio: "16:9", resolution: "2K", images: ["a.png", "b.png"] })).not.toThrow();
      expect(() => engine!.catalog.validate(entry, { prompt: "hero", model: "pro", images: ["a.png", "b.png", "c.png"] })).toThrow();

      // Custom video models advertise discrete numeric durations per model and reject unsupported intermediate durations.
      const videoServer = createServer((_req, res) => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "invalid_api_key", message: "Bearer sk-canary-secret-999 was rejected" } }));
      });
      await new Promise<void>((resolve) => videoServer.listen(0, "127.0.0.1", resolve));
      const videoUrl = `http://127.0.0.1:${(videoServer.address() as AddressInfo).port}/v1`;
      try {
        const videoEntry = customVideoEntry(
          { id: "vidlab", name: "VidLab", api: "openai-completions", url: videoUrl, models: [] },
          [
            { id: "short", name: "Short", usage: { protocol: "seedance", durations: [4, 8] } },
            { id: "long", name: "Long", usage: { protocol: "seedance", durations: [10, 15] } },
          ],
          () => "sk-canary-secret-999",
        );
        engine.catalog.register(videoEntry);
        const videoModels = (await client().run("models", { media: "video" })).text;
        expect(videoModels).toContain("vidlab/short  Short  (default)  [ratios: ");
        expect(videoModels).toContain("seconds: 4, 8;");
        expect(videoModels).toContain("seconds: 10, 15;");
        expect(() => engine!.catalog.validate(videoEntry, { prompt: "wave", model: "short", seconds: 5 })).toThrow();
        expect(() => engine!.catalog.validate(videoEntry, { prompt: "wave", model: "short", seconds: 10 })).toThrow();
        expect(() => engine!.catalog.validate(videoEntry, { prompt: "wave", model: "long", seconds: 10 })).not.toThrow();

        // 401 auth error must NEVER echo upstream response messages that might reflect the API key.
        const err = await client().run("gen_video", { prompt: "wave", model: "vidlab/short" }).catch((cause: unknown) => cause);
        expect(String(err)).not.toContain("sk-canary-secret-999");
        expect(String(err)).toContain("invalid_api_key");
        expect(String(err)).toContain("Settings → Providers");
      } finally {
        videoServer.close();
      }
    } finally {
      if (prevCodex === undefined) delete process.env.OMG_CODEX;
      else process.env.OMG_CODEX = prevCodex;
    }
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
    await writePicture(path.join(game, "art/hero.png"), sprite());
    const made = await client().run("gen_image", { prompt: "a red ship", images: ["art/hero.png"] });
    expect(made.text).toMatch(/^Drew it with Codex Image:\n\.ohmygame\/media\/codex\/codex-[\d-]+-[0-9a-f]+\.png: 1 × 1 PNG, transparent background\.$/);
    expect(path.relative(game, made.files![0]!).split(path.sep).join("/")).toMatch(/^\.ohmygame\/media\/codex\/codex-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(made.data).toMatchObject({ model: "codex/codex-image", revisedPrompt: "a red ship (pictures: hero.png)" });
    expect(readFileSync(made.files![0]!).subarray(1, 4).toString()).toBe("PNG");
    const thread = JSON.parse(readFileSync(path.join(home, "thread.json"), "utf8"));
    expect(thread).toMatchObject({ ephemeral: true, approvalPolicy: "never", permissions: "ohmygame-image" });
    expect(thread.config).toMatchObject({ "features.shell_tool": false, "features.image_generation": true, "mcp_servers.mine.enabled": false, model_reasoning_effort: "low", web_search: "disabled" });
    // Windows sandbox requires `:root` read access, while POSIX keeps `:minimal` (#409).
    expect(sealedCodexImageConfig(undefined, "win32").permissions).toEqual({
      "ohmygame-image": { filesystem: { ":root": "read", ":workspace_roots": { ".": "read" } }, network: { enabled: true } },
    });
    expect(sealedCodexImageConfig(undefined, "darwin").permissions).toEqual({
      "ohmygame-image": { filesystem: { ":minimal": "read", ":workspace_roots": { ".": "read" } }, network: { enabled: true } },
    });
    expect(thread.cwd).not.toBe(game);
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship" }, context())).toEqual({ model: "Codex Image", free: true });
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
    // Symlink reference images escaping the project and directory paths are refused.
    const outsideImg = path.join(home, "outside.png");
    writeFileSync(outsideImg, "png");
    if (linkIfAllowed(outsideImg, path.join(game, "art/escape.png"))) {
      await expect(client().run("gen_image", { prompt: "a ship", images: ["art/escape.png"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    await expect(client().run("gen_image", { prompt: "a ship", images: ["art"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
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

  test("without Codex there's no Codex Image, and with nothing else gen says the ways to get pictures", async () => {
    process.env.OMG_CODEX = "no-codex-here";
    try {
      engine = await startEngine({ home, modules: [projectModule(), canvasModule(), pluginsModule(), generateModule({})] });
      await client().run("plugin_add", { source: path.join(home, "pics") }, { yes: true });
      expect((await client().run("models", { media: "image" })).text).toBe(
        "image:\n  pics/sketch  (default)  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
      );
      // Codex installed while the engine runs counts at once (only runnable files, never missing paths or directories).
      process.env.OMG_CODEX = home;
      expect((await client().run("models", { media: "image" })).text).not.toContain("codex/codex-image");
      const runnableCodex = path.join(home, process.platform === "win32" ? "codex.cmd" : "codex");
      writeFileSync(runnableCodex, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
      if (process.platform !== "win32") chmodSync(runnableCodex, 0o755);
      process.env.OMG_CODEX = runnableCodex;
      expect((await client().run("models", { media: "image" })).text).toBe(
        "image:\n  codex/codex-image  Codex Image  (default)  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
      );
      process.env.OMG_CODEX = "no-codex-here";
      await engine!.close();
      engine = await startEngine({ home, modules: [projectModule(), generateModule({})] });
      await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({
        body: { message: "Nothing here makes images yet. Sign in to OhMyGame (`omg account login`) for its models, connect an image provider in Settings → Providers (`omg provider key <provider> <key>`), or install Codex (`npm install -g @openai/codex`) to draw with your Codex sign-in.", next: "omg account login" },
      });
    } finally {
      delete process.env.OMG_CODEX;
    }
  });
});

describe("Antigravity Image", () => {
  let brainDir: string;
  const startWithAgy = async (withCodex = true) => {
    brainDir = path.join(home, "agy-brain");
    mkdirSync(brainDir, { recursive: true });
    process.env.FAKE_AGY_BRAIN = brainDir;
    engine = await startEngine({
      home,
      modules: [
        projectModule(),
        canvasModule(),
        pluginsModule(),
        generateModule({ ...(withCodex ? { codex } : {}), antigravity: { command: agyCommand, brainDir } }),
      ],
    });
    await client().run("plugin_add", { source: path.join(home, "pics") }, { yes: true });
  };

  afterEach(() => {
    delete process.env.FAKE_AGY_BRAIN;
    delete process.env.FAKE_AGY_OUT;
    delete process.env.FAKE_AGY_CLEANED;
    delete process.env.FAKE_AGY_MODE;
    delete process.env.FAKE_AGY_BYSTANDER;
  });

  test("draws in an isolated folder with low effort, ranks after Codex Image, costs nothing extra, and cleans up", async () => {
    await startWithAgy(true);
    const listed = await client().run("models", { media: "image" });
    expect(listed.text).toBe(
      "image:\n  codex/codex-image  Codex Image  (default)  [ratios: 1:1, 3:2, 2:3, 16:9, 9:16, 4:3, 3:4, 21:9; images: <=8]\n  antigravity/antigravity-image  Antigravity Image  [ratios: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    expect(listed.data).toMatchObject({ codexImage: true, antigravityImage: true });

    // Turning Codex Image off promotes Antigravity Image to the automatic default; turning Antigravity Image off hides it.
    await client().run("config_set", { key: "gen.codex-image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image:\n  antigravity/antigravity-image  Antigravity Image  (default)  [ratios: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9; images: <=8]\n  pics/sketch  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    await client().run("config_set", { key: "gen.antigravity-image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe(
      "image:\n  pics/sketch  (default)  [ratios: 1:1, 16:9; images: none]\n  pics/paint  [ratios: 1:1, 16:9; images: none]",
    );
    await expect(client().run("gen_image", { prompt: "a ship", model: "antigravity/antigravity-image" })).rejects.toMatchObject({ body: { code: "not_found" } });
    await expect(client().run("antigravity_image", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable", retryable: false } });
    await client().run("config_unset", { key: "gen.antigravity-image" });

    process.env.FAKE_AGY_OUT = path.join(home, "agy-run.json");
    process.env.FAKE_AGY_CLEANED = path.join(home, "agy-cleaned.json");
    mkdirSync(path.join(game, "art"));
    await writePicture(path.join(game, "art/hero.png"), sprite());
    const made = await client().run("gen_image", { prompt: "a sunset rooftop\nwith neon signs", aspectRatio: "16:9", images: ["art/hero.png"] });
    expect(made.text).toMatch(/^Drew it with Antigravity Image:\n\.ohmygame\/media\/antigravity\/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png: 64 × 36 PNG, no transparency\.$/);
    expect(made.data).toMatchObject({ model: "antigravity/antigravity-image" });
    expect(await engine!.catalog.get("gen_image")!.cost!({ prompt: "a ship" }, context())).toEqual({ model: "Antigravity Image", free: true });

    const runInfo = JSON.parse(readFileSync(path.join(home, "agy-run.json"), "utf8")) as {
      args: string[];
      cwd: string;
      files: string[];
      prompt: string;
      settingsPath?: string;
      settings?: Record<string, unknown>;
    };
    expect(runInfo.cwd).not.toBe(game);
    expect(runInfo.files).toEqual(["ref-1.png"]);
    // Prompt goes over stream-json stdin (preserving multiline text unaltered and keeping argv free of user prompts).
    expect(runInfo.prompt).toContain("a sunset rooftop\nwith neon signs");
    expect(runInfo.prompt).toContain("ref-1.png");
    expect(runInfo.args).toEqual(
      expect.arrayContaining(["--no-server", "--input-format", "stream-json", "--output-format", "stream-json", "--effort", "low", "--sandbox", "--disable-slash-commands", "--settings"]),
    );
    expect(runInfo.args).not.toContain("-p");
    expect(runInfo.args).not.toContain("--dangerously-skip-permissions");
    // Sealed settings file lives outside the agent's workspace and is cleaned up after the run.
    expect(runInfo.settingsPath).toBeTruthy();
    expect(path.dirname(runInfo.settingsPath!)).not.toBe(runInfo.cwd);
    expect(existsSync(runInfo.settingsPath!)).toBe(false);
    expect(runInfo.settings).toEqual(sealedAntigravityImageSettings());
    // Both conversation DB cleanup AND brain artifact folder cleanup ran (fake-agy leaves brain/<id> intact like real agy).
    const cleaned = JSON.parse(readFileSync(path.join(home, "agy-cleaned.json"), "utf8")) as string[];
    expect(cleaned).toHaveLength(1);
    expect(existsSync(path.join(brainDir, cleaned[0]!))).toBe(false);

    // Fallback: finds the picture in the conversation's brain folder even when the reply omits the path, uses file://, or writes to subagent brain.
    const fallback = await client().run("gen_image", { prompt: "no-path-in-reply" });
    expect(fallback.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    const fileUrl = await client().run("gen_image", { prompt: "file-url" });
    expect(fileUrl.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    const subagentPic = await client().run("gen_image", { prompt: "subagent-brain" });
    expect(subagentPic.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(readdirSync(brainDir)).toEqual([]);

    // Rejects unsupported ratios, empty/whitespace prompts, non-image files, directories, and symlinks escaping the project.
    await expect(client().run("gen_image", { prompt: "   \n  " })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("gen_image", { prompt: "a sky", aspectRatio: "7:3" })).rejects.toMatchObject({ body: { message: expect.stringContaining("antigravity/antigravity-image takes aspect ratio") } });
    writeFileSync(path.join(game, "art/notes.txt"), "not an image");
    await expect(client().run("gen_image", { prompt: "a ship", images: ["art/notes.txt"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("gen_image", { prompt: "a ship", images: ["art"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await client().run("config_unset", { key: "gen.codex-image" });
    await expect(client().run("gen_image", { prompt: "   ", model: "codex/codex-image" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "codex/codex-image", images: ["art/notes.txt"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "codex/codex-image", images: ["art"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await client().run("config_set", { key: "gen.codex-image", value: "off" });
    const outsideImg = path.join(home, "outside.png");
    await writePicture(outsideImg, sprite());
    if (linkIfAllowed(outsideImg, path.join(game, "art/escape.png"))) {
      await expect(client().run("gen_image", { prompt: "a ship", images: ["art/escape.png"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
  });

  test("handles Orchestrator/non-effort fallback, older CLI --no-server fallback, and fails closed before sending the prompt", async () => {
    await startWithAgy(false);
    process.env.FAKE_AGY_OUT = path.join(home, "agy-compat.json");

    // When the saved user model (e.g. Orchestrator) rejects `--effort low` at startup, retry once without `--effort`.
    process.env.FAKE_AGY_MODE = "invalid-effort";
    const retriedEffort = await client().run("gen_image", { prompt: "a crystal", model: "antigravity/antigravity-image" });
    expect(retriedEffort.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    const effortLog = JSON.parse(readFileSync(path.join(home, "agy-compat.json"), "utf8")) as { attempts: { args: string[]; promptReceived: boolean }[] };
    expect(effortLog.attempts).toHaveLength(2);
    expect(effortLog.attempts[0]!.args).toContain("--effort");
    expect(effortLog.attempts[0]!.promptReceived).toBe(false);
    expect(effortLog.attempts[1]!.args).not.toContain("--effort");
    expect(effortLog.attempts[1]!.promptReceived).toBe(true);

    // Older `agy` (<1.6.0) without `--no-server` retries once without `--no-server`.
    rmSync(path.join(home, "agy-compat.json"), { force: true });
    process.env.FAKE_AGY_MODE = "old-no-server";
    const retriedServer = await client().run("gen_image", { prompt: "a crystal", model: "antigravity/antigravity-image" });
    expect(retriedServer.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    const serverLog = JSON.parse(readFileSync(path.join(home, "agy-compat.json"), "utf8")) as { attempts: { args: string[]; promptReceived: boolean }[] };
    expect(serverLog.attempts).toHaveLength(2);
    expect(serverLog.attempts[0]!.args).toContain("--no-server");
    expect(serverLog.attempts[1]!.args).not.toContain("--no-server");

    // Older `agy` without `--settings`, unsealed `always-proceed`, or missing `permission_mode` fails closed BEFORE sending the prompt.
    process.env.FAKE_AGY_MODE = "old-no-settings";
    await expect(client().run("gen_image", { prompt: "a crystal", model: "antigravity/antigravity-image" })).rejects.toMatchObject({
      body: { code: "unavailable", reason: "unsupported_cli", next: "agy update", retryable: false },
    });
    for (const badMode of ["unsealed-mode", "missing-permission-mode"]) {
      rmSync(path.join(home, "agy-compat.json"), { force: true });
      process.env.FAKE_AGY_MODE = badMode;
      await expect(client().run("gen_image", { prompt: "do not send me", model: "antigravity/antigravity-image" })).rejects.toMatchObject({
        body: { code: "unavailable", reason: "unsupported_cli", next: "agy update", retryable: false },
      });
      if (existsSync(path.join(home, "agy-compat.json"))) {
        const unsealedLog = JSON.parse(readFileSync(path.join(home, "agy-compat.json"), "utf8")) as { promptReceived: boolean };
        expect(unsealedLog.promptReceived).toBe(false);
      }
    }
    delete process.env.FAKE_AGY_MODE;
  });

  test("handles brain paths with spaces, nested subdirectories, and prompt job cancellation with cleanup", async () => {
    const spacedBrain = path.join(home, "brain with spaces");
    mkdirSync(spacedBrain, { recursive: true });
    process.env.FAKE_AGY_BRAIN = spacedBrain;
    process.env.FAKE_AGY_CLEANED = path.join(home, "agy-cancel-cleaned.json");
    engine = await startEngine({
      home,
      modules: [projectModule(), generateModule({ codex: { command: [path.join(home, "no-codex")] }, antigravity: { command: agyCommand, brainDir: spacedBrain } })],
    });
    const spaced = await client().run("gen_image", { prompt: "a castle", model: "antigravity/antigravity-image" });
    expect(spaced.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    const nested = await client().run("gen_image", { prompt: "nested no-path-in-reply", model: "antigravity/antigravity-image" });
    expect(nested.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);

    // Cancelling a running Antigravity job kills its process tree promptly and cleans up its conversation & brain dir.
    const started = await client().call("gen_image", { prompt: "slow", model: "antigravity/antigravity-image" }, { wait: 0 });
    expect(started).toMatchObject({ ok: true, job: { status: "running" } });
    const jobId = (started as { ok: true; job: { id: string } }).job.id;
    // Wait until fake-agy creates its brain directory so cancellation tests live mid-run cleanup.
    for (let i = 0; i < 40 && readdirSync(spacedBrain).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    await client().cancel(jobId);
    const ended = await client().job(jobId, 5_000);
    expect(ended).toMatchObject({ ok: false, error: { code: "cancelled" } });
    // Job settles immediately on cancel while the driver's `finally` runs `conversations clean` and removes the brain dir.
    for (let i = 0; i < 60 && readdirSync(spacedBrain).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readdirSync(spacedBrain)).toEqual([]);
    const cancelCleaned = JSON.parse(readFileSync(path.join(home, "agy-cancel-cleaned.json"), "utf8")) as string[];
    expect(cancelCleaned).toHaveLength(3);
  });

  test("classifies upstream errors and redacts secrets without false positives", async () => {
    // Pure classifier matrix covers every status/network/auth/quota/rate/safety branch in <1ms.
    const classify = (patch: Partial<Parameters<typeof classifyFailure>[0]>) =>
      classifyFailure({ errorText: "", response: "", toolError: "", deniedActions: [], status: "SUCCESS", noPicture: true, ...patch });
    expect(classify({ response: "HTTP 503 UNAVAILABLE: No capacity available for model gemini-nano-banana-3" })).toMatchObject({
      code: "unavailable",
      reason: "model_temporarily_unavailable",
      retryable: true,
    });
    expect(classify({ response: "Image generation failed: quota exceeded for your Antigravity account." })).toMatchObject({
      code: "failed",
      reason: "insufficient_user_quota",
      retryable: false,
    });
    expect(classify({ errorText: "HTTP 429: rate limit reached", status: "ERROR", noPicture: false })).toMatchObject({
      code: "unavailable",
      reason: "rate_limited",
      retryable: true,
    });
    expect(classify({ response: "I cannot draw that due to safety policy." })).toMatchObject({
      code: "failed",
      reason: "safety_refusal",
      retryable: false,
    });
    expect(classify({ errorText: "Image generation failed: HTTP 401. Please run agy login.", status: "ERROR", noPicture: false })).toMatchObject({
      code: "auth_required",
      reason: "authentication_required",
      next: "agy login",
      retryable: false,
    });
    expect(classify({ deniedActions: ["ReadFile"] })).toMatchObject({
      code: "failed",
      reason: "permission_denied",
      retryable: false,
    });
    // HTTP 407 proxy auth and network "Connection refused" must not misclassify as Antigravity sign-in or safety refusal.
    const proxy407 = classify({ errorText: "HTTP 407 Proxy Authentication Required", status: "ERROR", noPicture: false });
    expect(proxy407.code).toBe("failed");
    expect(proxy407.reason).toBeUndefined();
    const connRefused = classify({ errorText: "Connection refused", status: "ERROR", noPicture: false });
    expect(connRefused.code).toBe("failed");
    expect(connRefused.reason).toBeUndefined();

    // End-to-end IPC/stderr/denied_actions verification through fake-agy.
    await startWithAgy(false);
    await expect(client().run("gen_image", { prompt: "capacity-503", model: "antigravity/antigravity-image" })).rejects.toMatchObject({
      body: { code: "unavailable", reason: "model_temporarily_unavailable", retryable: true },
    });
    await expect(client().run("gen_image", { prompt: "signed-out", model: "antigravity/antigravity-image" })).rejects.toMatchObject({
      body: { code: "auth_required", reason: "authentication_required", next: "agy login", retryable: false },
    });
    const secretErr = await client().run("gen_image", { prompt: "secret-stderr", model: "antigravity/antigravity-image" }).catch((cause: unknown) => cause);
    const errText = JSON.stringify(secretErr);
    expect(errText).not.toContain("topsecretpass");
    expect(errText).toContain("[redacted]");
    const deniedSecretErr = await client().run("gen_image", { prompt: "denied-secret", model: "antigravity/antigravity-image" }).catch((cause: unknown) => cause);
    const deniedText = JSON.stringify(deniedSecretErr);
    expect(deniedText).not.toContain("deniedsecret");
    expect(deniedText).toContain("[redacted]");
  });

  test("enforces strict success, image decoding, symlink/bystander containment, safe cleanup, and missing binary", async () => {
    await startWithAgy(false);
    await expect(client().run("gen_image", { prompt: "nonzero-with-success", model: "antigravity/antigravity-image" })).rejects.toMatchObject({ body: { code: "failed" } });
    await expect(client().run("gen_image", { prompt: "missing-status", model: "antigravity/antigravity-image" })).rejects.toMatchObject({ body: { code: "failed" } });
    await expect(client().run("gen_image", { prompt: "escape", model: "antigravity/antigravity-image" })).rejects.toThrow("Antigravity made no picture");
    await expect(client().run("gen_image", { prompt: "symlink-brain", model: "antigravity/antigravity-image" })).rejects.toThrow("Antigravity made no picture");
    await expect(client().run("gen_image", { prompt: "corrupt-png", model: "antigravity/antigravity-image" })).rejects.toThrow("Antigravity made no picture");
    await expect(client().run("gen_image", { prompt: "tiny-webp", model: "antigravity/antigravity-image" })).rejects.toThrow("Antigravity made no picture");

    // A mismatched step_update naming another conversation's brain dir must neither be read nor deleted.
    const bystanderId = "bystander-conv-123";
    const bystanderDir = path.join(brainDir, bystanderId);
    mkdirSync(bystanderDir, { recursive: true });
    await writePicture(path.join(bystanderDir, "precious.png"), sprite());
    process.env.FAKE_AGY_BYSTANDER = bystanderId;
    await expect(client().run("gen_image", { prompt: "foreign-subagent", model: "antigravity/antigravity-image" })).rejects.toThrow("Antigravity made no picture");
    expect(existsSync(path.join(bystanderDir, "precious.png"))).toBe(true);
    delete process.env.FAKE_AGY_BYSTANDER;

    // Failed `conversations clean` preserves brain/<id> instead of deleting unverified artifacts.
    const beforeCleanFail = new Set(readdirSync(brainDir));
    process.env.FAKE_AGY_MODE = "clean-fail";
    const kept = await client().run("gen_image", { prompt: "keep-on-clean-fail", model: "antigravity/antigravity-image" });
    expect(kept.files?.[0]).toMatch(/antigravity-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(readdirSync(brainDir).filter((name) => !beforeCleanFail.has(name))).toHaveLength(1);
    delete process.env.FAKE_AGY_MODE;

    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), generateModule({ codex: { command: [path.join(home, "no-codex")] }, antigravity: { command: [path.join(home, "no-agy")], brainDir } })] });
    await expect(client().run("gen_image", { prompt: "a ship", model: "antigravity/antigravity-image" })).rejects.toThrow("OMG_ANTIGRAVITY");
  });
});
