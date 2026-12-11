// The gateway to OhMyGame's model relay (M29): agents send requests in the relay's formats to <engine>/gateway/v1
// with the engine's token, and the engine sends them on with the account's relay key, which it trades for at the
// cloud, keeps, trades again when refused and forgets on signing out. Against the fake cloud and its fake relay.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { canvasModule, generateModule, projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { fakeCloud, FAKE_USER, RELAY_MODELS, type FakeCloud } from "./fakes.ts";

let home: string;
let engine: RunningEngine;
let cloud: FakeCloud;
const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };

const signIn = () => {
  const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
  writeFileSync(path.join(home, "account.json"), JSON.stringify(account), { mode: 0o600 });
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-gateway-")));
  cloud = await fakeCloud();
  process.env.OMG_CLOUD_URL = cloud.url;
  process.env.OMG_AUTH_URL = "http://auth.invalid";
  process.env.OMG_AUTH_KEY = "key";
});

afterEach(async () => {
  await engine?.close();
  await cloud.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  for (const [name, value] of [["OMG_CLOUD_URL", previous.cloud], ["OMG_AUTH_URL", previous.auth], ["OMG_AUTH_KEY", previous.key]] as const)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const client = () => new EngineClient({ url: engine.url, token: engine.token });
const ask = (pathname: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(`${engine.url}/gateway/v1${pathname}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", ...init.headers },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });

describe("the gateway to OhMyGame's models", () => {
  test("signed out, it says to sign in; without the engine's token it refuses before anything", async () => {
    engine = await startEngine({ home, modules: [] });
    const signedOut = await ask("/models");
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual({ type: "error", error: { type: "authentication_error", message: "Using OhMyGame's models needs you signed in to OhMyGame. Run `omg account login`." } });
    await expect(client().run("gateway_status", {})).rejects.toMatchObject({ body: { code: "auth_required" } });

    signIn();
    for (const headers of [{ authorization: "Bearer wrong" }, { authorization: "" }, { cookie: "omg_session=x", authorization: "" }] as Record<string, string>[]) {
      const refused = await ask("/models", { headers });
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { error: { message: string } }).error.message).toBe("Use the OhMyGame engine's token as the API key.");
    }
    expect((await fetch(`${engine.url}/gateway/models`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);
    expect(cloud.relay.credentials).toBe(0);
  });

  test("signed in, it trades for the relay key once, keeps it, and passes each format on, streamed", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    const status = await client().run("gateway_status", {});
    // `chat`: the ones an agent talks to, without the picture model.
    expect(status.data).toEqual({ url: `${engine.url}/gateway/v1`, models: RELAY_MODELS, chat: ["gpt-5.1", "claude-sonnet-4-5"] });
    expect(cloud.relay.credentials).toBe(1);

    // OpenAI's Chat Completions, streamed: the words come as the relay sends them, more than one read.
    const chat = await ask("/chat/completions", { body: { model: "gpt-5.1", stream: true, messages: [{ role: "user", content: "Hi" }] } });
    expect(chat.status).toBe(200);
    expect(chat.headers.get("content-type")).toBe("text/event-stream");
    const reader = chat.body!.getReader();
    const reads: string[] = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) reads.push(new TextDecoder().decode(part.value));
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.join("")).toContain('"content":"relay."');
    expect(reads.join("")).toMatch(/data: \[DONE\]\n\n$/);

    // OpenAI's Responses, whole.
    const responses = await ask("/responses", { body: { model: "gpt-5.1", input: "Hi" } });
    expect(((await responses.json()) as { output: { content: { text: string }[] }[] }).output[0]!.content[0]!.text).toBe("Hello from the relay.");
    // Anthropic's Messages, as Claude Code sends them: its key as x-api-key, a query, streamed.
    const messages = await fetch(`${engine.url}/gateway/v1/messages?beta=true`, {
      method: "POST",
      headers: { "x-api-key": engine.token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, max_tokens: 100, messages: [{ role: "user", content: "Hi" }] }),
    });
    const text = await messages.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain('"text":"relay."');

    // The relay saw the relay key on every request: never the engine's token or the account's sign-in.
    expect(cloud.relay.seen.map((seen) => [seen.method, seen.path, seen.key])).toEqual([
      ["GET", "/models", "sk-relay-1"],
      ["POST", "/chat/completions", "sk-relay-1"],
      ["POST", "/responses", "sk-relay-1"],
      ["POST", "/messages", "sk-relay-1"],
    ]);
    expect(cloud.relay.seen[1]!.body).toMatchObject({ model: "gpt-5.1", stream: true });
    expect(cloud.relay.credentials).toBe(1);

    // Kept for the account: an engine started again doesn't trade again. Nothing shown has the key.
    await engine.close();
    engine = await startEngine({ home, modules: [] });
    expect((await ask("/models")).status).toBe(200);
    expect(cloud.relay.credentials).toBe(1);
    const shown = JSON.stringify([await client().run("gateway_status", {}), await client().run("jobs_list", {})]);
    expect(shown).not.toContain("sk-relay");
    expect(shown).not.toContain("access-1");
  });

  test("a key the relay stops taking is traded again once; a spent balance says the credits ran out; signing out forgets the key", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    expect((await ask("/models")).status).toBe(200);
    cloud.relay.key = "sk-relay-2";
    const again = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(again.status).toBe(200);
    expect(cloud.relay.credentials).toBe(2);
    expect(cloud.relay.seen.slice(-2).map((seen) => seen.key)).toEqual(["sk-relay-1", "sk-relay-2"]);

    cloud.relay.broke = true;
    const broke = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(broke.status).toBe(403);
    expect(((await broke.json()) as { error: { message: string } }).error.message).toBe("Your OhMyGame credits have run out. Add more at https://account.ohmygame.ai.");

    const kept = path.join(home, "relay.json");
    expect(JSON.parse(readFileSync(kept, "utf8"))).toMatchObject({ user: FAKE_USER.id, apiKey: "sk-relay-2" });
    await client().run("account_logout", {});
    expect(existsSync(kept)).toBe(false);
    expect((await ask("/models")).status).toBe(401);
  });
});

describe("omg gen on the account: the relay's pictures and the cloud's free 3D", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  // No Codex here, whatever this computer has (it's looked for on every call): OhMyGame's models are the defaults.
  let codex: string | undefined;
  beforeEach(() => {
    codex = process.env.OMG_CODEX;
    process.env.OMG_CODEX = "no-codex";
  });
  afterEach(() => {
    if (codex === undefined) delete process.env.OMG_CODEX;
    else process.env.OMG_CODEX = codex;
  });
  const start = async () => {
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });
  };
  const game = () => {
    const root = path.join(home, "game");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(root, "ship.png"), PNG);
    return root;
  };
  const settled = async (present: boolean) => {
    for (let tries = 0; tries < 100 && Boolean(engine.catalog.get("ohmygame_3d")) !== present; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test("signed out there are none; signed in, gen makes them from the account, and they go on signing out", async () => {
    const root = game();
    await start();
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
    await engine.close();

    signIn();
    await start();
    await settled(true);
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: root });
    // The relay's image model and the cloud's free tiers, by the names `gen` takes.
    const listed = (await inGame.run("models", {})).text;
    expect(listed).toContain("ohmygame/gpt-image-1  gpt-image-1  (default)");
    expect(listed).toContain("ohmygame/Gen-2.5-Medium  Rodin Gen 2.5 Medium  (default)");
    expect(listed).toContain("ohmygame/Gen-2.5-High  Rodin Gen 2.5 High");

    // A picture: paid from the credits, so a chat asks first.
    const cost = (media: string, input: Record<string, unknown>) => engine.catalog.get(`gen_${media}`)!.cost!(input, { home, cwd: root, signal: new AbortController().signal, progress: () => {} });
    expect(await cost("image", { prompt: "a ship" })).toEqual({ model: "gpt-image-1", free: false });
    const drawn = await inGame.run("gen_image", { prompt: "a ship", aspectRatio: "3:2" }, { yes: true });
    expect(drawn.text).toContain("Drew it with gpt-image-1, from your OhMyGame credits:");
    const drawnFile = (drawn as { files?: string[] }).files?.[0] ?? "";
    expect(drawnFile).toMatch(/\.ohmygame[\\/]media[\\/]ohmygame[\\/]image-\d{4}-\d{2}-\d{2}-[0-9a-f]{10}\.png$/);
    expect(readFileSync(drawnFile)).toEqual(PNG);
    // With a reference: the edits API, as a form.
    await inGame.run("gen_image", { prompt: "the ship, red", images: ["ship.png"] }, { yes: true });
    expect(cloud.relay.seen.filter((seen) => seen.path.startsWith("/images/")).map((seen) => [seen.path, seen.key, seen.body?.model, seen.body?.size ?? seen.body?.images])).toEqual([
      ["/images/generations", "sk-relay-1", "gpt-image-1", "1536x1024"],
      ["/images/edits", "sk-relay-1", "gpt-image-1", 1],
    ]);
    // The credits run out: it says so, and where to add more.
    cloud.relay.broke = true;
    await expect(inGame.run("gen_image", { prompt: "a ship" }, { yes: true })).rejects.toMatchObject({ body: { code: "failed", message: "Your OhMyGame credits have run out. Add more at https://account.ohmygame.ai.", next: "https://account.ohmygame.ai" } });

    // 3D: free, from pictures, not a prompt.
    await expect(inGame.run("gen_3d", { prompt: "a ship" }, { yes: true })).rejects.toThrow("takes no prompt");
    expect(await cost("3d", { images: ["ship.png"] })).toEqual({ model: "Rodin Gen 2.5 Medium", free: true });
    const made = await inGame.run("gen_3d", { images: ["ship.png"], options: { polycount: 10_000 } }, { yes: true });
    expect(made.text).toContain("Made it with Rodin Gen 2.5 Medium, on OhMyGame's free daily quota:");
    const glb = (made as { files?: string[] }).files?.[0] ?? "";
    expect(readFileSync(glb).subarray(0, 4).toString()).toBe("glTF");
    expect(cloud.free3d.jobs.map((job) => ({ ...job.body, images: job.body.images.length, key: job.key.length }))).toEqual([{ provider: "cloud-hyper3d", modelId: "Gen-2.5-Medium", images: 1, targetPolycount: 10_000, texture: true, pbr: false, key: 36 }]);
    // Used up for today: it says so before asking the cloud for a job.
    cloud.free3d.remaining = 0;
    await expect(inGame.run("gen_3d", { images: ["ship.png"] }, { yes: true })).rejects.toThrow("Your daily free quota is exhausted");
    expect(cloud.free3d.jobs).toHaveLength(1);

    // Signed out: they go.
    await client().run("account_logout", {});
    await settled(false);
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
    expect(engine.catalog.get("ohmygame_3d")).toBeUndefined();
  }, 30_000);
});

describe("the account's credits", () => {
  test("omg account usage says the balance and the last 30 days; the gateway says when the credits run out", async () => {
    engine = await startEngine({ home, modules: [] });
    await expect(client().run("account_usage", {})).rejects.toMatchObject({ body: { code: "auth_required" } });
    await engine.close();
    signIn();
    engine = await startEngine({ home, modules: [] });
    const usage = await client().run("account_usage", {});
    expect(usage.text).toBe(
      [
        "Balance $4.50. Last 30 days: $0.04 over 2 requests.",
        "  2026-12-05 10:30  gpt-5.1  1,200 in, 300 out  $0.0042",
        "  2026-12-04 09:00  gpt-image-1  40 in, 0 out  $0.04",
        "Add credits at https://account.ohmygame.ai.",
      ].join("\n"),
    );
    expect(usage.data).toMatchObject({ summary: { available_balance: 4.5, total_requests: 2, currency: "USD" }, topUp: "https://account.ohmygame.ai" });
    // More than a page: it says how to see the rest.
    cloud.usage.logs = Array.from({ length: 25 }, (_, index) => ({ model: "gpt-5.1", in: 10, out: 10, amount: 0.001, at: `2026-12-0${(index % 5) + 1}T00:00:00.000Z` }));
    const second = await client().run("account_usage", { page: 2 });
    expect(second.text.split("\n")).toHaveLength(1 + 5 + 2);
    expect(second.text).toContain("Page 2 of 2: --page for another.");

    // Credits run out: every agent reads this error (OpenAI's shape and Anthropic's), and says it.
    cloud.relay.broke = true;
    for (const [pathname, body] of [["/chat/completions", { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] }], ["/messages", { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] }]] as const) {
      const refused = await ask(pathname, { body });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ type: "error", error: { type: "permission_error", message: "Your OhMyGame credits have run out. Add more at https://account.ohmygame.ai." } });
    }

    // Encoded traversal segments are rejected before forwarding to the relay.
    for (const bad of ["/%2e%2e/admin", "/..%5cadmin", "/%ZZ"]) {
      const denied = await ask(bad, { method: "GET" });
      expect(denied.status).toBe(404);
    }
  });
});
