// `omg gen` and `omg models`: plugins' models (entries that `provides` the media) and Codex Image, behind one command.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { canvasModule, generateModule, pluginsModule, projectModule, providersModule, readPicture, startEngine, writePicture, type EngineModule, type RunningEngine } from "../packages/engine/src/index.ts";
import { mediaUsageRows } from "../packages/engine/src/generate/usage.ts";
import { fakeModel, linkIfAllowed } from "./fakes.ts";

const codex = { command: [process.execPath, path.resolve(import.meta.dirname, "fixtures/fake-codex.ts")] };
let home: string;
let game: string;
let engine: RunningEngine | undefined;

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
    expect(models.text).toBe("image:\n  codex/codex-image  Codex Image  (default)\n  pics/sketch\n  pics/paint");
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

    // The setting picks the default.
    // A folder setting takes ~ as a shell would, for the web page's settings.
    expect((await client().run("config_set", { key: "projects.folder", value: "~/apps/games" })).data).toEqual({ key: "projects.folder", value: path.join(os.homedir(), "apps/games") });
    await client().run("config_unset", { key: "projects.folder" });
    await client().run("config_set", { key: "gen.image", value: "pics/paint" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/paint" });
    expect((await client().run("models", { media: "image" })).text).toBe("image:\n  codex/codex-image  Codex Image\n  pics/sketch\n  pics/paint  (default)");

    // The project's own default wins over this computer's, and is kept in ohmygame.json, as the model's full name.
    expect((await client().run("project_models", { media: "image", model: "sketch" })).text).toMatch(/^image: pics\/sketch\nvideo: this computer's\n/);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toEqual({ image: "pics/sketch" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/sketch" });
    expect((await client().run("models", { media: "image" })).text).toBe("image:\n  codex/codex-image  Codex Image\n  pics/sketch  (this project's default)\n  pics/paint");
    await expect(client().run("project_models", { media: "image", model: "acme/x" })).rejects.toMatchObject({ body: { code: "not_found" } });
    expect((await client().run("project_models", { clear: true })).text).toMatch(/^image: this computer's \(pics\/paint\)\n/);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toBeUndefined();
    // Two at once both stay.
    await Promise.all([client().run("project_models", { media: "image", model: "pics/sketch" }), client().run("project_models", { media: "audio", model: "pics/beep" })]);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).gen).toEqual({ image: "pics/sketch", audio: "pics/beep" });
    await client().run("project_models", { clear: true });

    // `off` turns off default generation (globally or per-project), while explicit --model and project overrides still work.
    await client().run("config_set", { key: "gen.image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe("image: (off)\n  codex/codex-image  Codex Image\n  pics/sketch\n  pics/paint");
    expect((await client().run("models", { media: "image" })).data).toMatchObject({ media: [{ media: "image", off: true, computer: "off" }] });
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable", message: expect.stringContaining("gen.image is off") } });
    expect((await client().run("gen_image", { prompt: "a ship", model: "pics/sketch" })).data).toMatchObject({ model: "pics/sketch" });
    await client().run("project_models", { media: "image", model: "pics/paint" });
    expect((await client().run("gen_image", { prompt: "a ship" })).data).toMatchObject({ model: "pics/paint" });
    expect((await client().run("models", { media: "image" })).data).toMatchObject({ media: [{ media: "image", project: "pics/paint", computer: "off" }] });
    await client().run("config_unset", { key: "gen.image" });
    await client().run("project_models", { media: "image", model: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe("image: (off for this project)\n  codex/codex-image  Codex Image\n  pics/sketch\n  pics/paint");
    await expect(client().run("gen_image", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable", message: expect.stringContaining("ohmygame.json is off") } });
    await client().run("project_models", { clear: true });

    // Turned off, Codex Image isn't a model at all.
    await client().run("config_set", { key: "gen.codex-image", value: "off" });
    expect((await client().run("models", { media: "image" })).text).toBe("image:\n  pics/sketch  (default)\n  pics/paint");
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
      expect((await client().run("models", { media: "image" })).text).toContain("  pixel-place/px-1\n  pixel-place/px-2");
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

  test("an unknown model or a setting the model doesn't take is refused, not ignored", async () => {
    await start();
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/oil" })).rejects.toMatchObject({ body: { code: "not_found", next: "omg models image" } });
    // The model's own name is enough when one plugin has it, as agents often write it.
    expect((await client().run("gen_image", { prompt: "a ship", model: "sketch" })).data).toMatchObject({ model: "pics/sketch" });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", resolution: "2K" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "pics/sketch takes no resolution." } });
    await expect(client().run("gen_image", { prompt: "a ship", model: "pics/sketch", aspectRatio: "4:3" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "pics/sketch takes aspect ratio 1:1, 16:9, not 4:3." } });
    await expect(client().run("gen_video", { prompt: "a ship" })).rejects.toMatchObject({ body: { code: "unavailable" } });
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
    expect(path.relative(game, made.files![0]!).split(path.sep).join("/")).toMatch(/^\.ohmygame\/media\/codex\/codex-\d{4}-\d\d-\d\d-[0-9a-f]{10}\.png$/);
    expect(made.data).toMatchObject({ model: "codex/codex-image", revisedPrompt: "a red ship (pictures: hero.png)" });
    expect(readFileSync(made.files![0]!).subarray(1, 4).toString()).toBe("PNG");
    const thread = JSON.parse(readFileSync(path.join(home, "thread.json"), "utf8"));
    expect(thread).toMatchObject({ ephemeral: true, approvalPolicy: "never", permissions: "ohmygame-image" });
    expect(thread.config).toMatchObject({ "features.shell_tool": false, "features.image_generation": true, "mcp_servers.mine.enabled": false, web_search: "disabled" });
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
      expect((await client().run("models", { media: "image" })).text).toBe("image:\n  pics/sketch  (default)\n  pics/paint");
      // Codex installed while the engine runs counts at once.
      process.env.OMG_CODEX = path.join(home, "codex");
      expect((await client().run("models", { media: "image" })).text).toBe("image:\n  codex/codex-image  Codex Image  (default)\n  pics/sketch\n  pics/paint");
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
