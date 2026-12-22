// The gateway to OhMyGame's model relay (M29): agents send requests in the relay's formats to <engine>/gateway/v1
// with the engine's token, and the engine sends them on with the account's relay key, which it trades for at the
// cloud, keeps, trades again when refused and forgets on signing out. Against the fake cloud and its fake relay.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { canvasModule, generateModule, projectModule, providersModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { EntryCatalog } from "../packages/engine/src/core/catalog.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { Gateway, gatewayEntries, ownModels, parseRetryAfterMs, relayError } from "../packages/engine/src/gateway/module.ts";
import { syncOhMyGameMedia } from "../packages/engine/src/generate/ohmygame.ts";
import { OHMYGAME_PROVIDER, piProvider } from "../packages/engine/src/providers/custom.ts";
import { piHasKey } from "../packages/engine/src/providers/module.ts";
import { fakeCloud, FAKE_USER, linkIfAllowed, RELAY_MODELS, type FakeCloud } from "./fakes.ts";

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
    // `chat`: the ones an agent talks to, without the picture model; endpoint-typed subsets for Claude Code, Codex, and images.
    expect(status.data).toEqual({
      url: `${engine.url}/gateway/v1`,
      models: RELAY_MODELS,
      chat: ["gpt-5.1", "claude-sonnet-4-5"],
      anthropic: ["claude-sonnet-4-5"],
      openai: ["gpt-5.1"],
      image: ["gpt-image-1"],
    });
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
    expect(((await broke.json()) as { error: { message: string } }).error.message).toBe("Your OhMyGame subscription quota has run out. Manage your plan at https://account.ohmygame.ai/billing.");

    // Distinct New API subscription error codes surface accurate messages pointing at the deployment's dashboard_url.
    cloud.relay.broke = false;
    cloud.dashboardUrl = "https://account-staging.ohmygame.ai";
    cloud.relay.key = "sk-relay-3";
    expect((await ask("/models")).status).toBe(200);
    cloud.relay.deny = "subscription_required";
    const noSub = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(noSub.status).toBe(403);
    expect(((await noSub.json()) as { error: { message: string } }).error.message).toBe("An OhMyGame subscription is required to use OhMyGame's models. View plans at https://account-staging.ohmygame.ai/plans.");
    cloud.relay.deny = "subscription_model_unavailable";
    const wrongModel = await ask("/chat/completions", { body: { model: "o3-pro", messages: [{ role: "user", content: "Hi" }] } });
    expect(wrongModel.status).toBe(403);
    expect(((await wrongModel.json()) as { error: { message: string } }).error.message).toBe("Model o3-pro is not included in your subscription. View plans at https://account-staging.ohmygame.ai/plans.");
    cloud.relay.deny = undefined;

    const kept = path.join(home, "relay.json");
    expect(JSON.parse(readFileSync(kept, "utf8"))).toMatchObject({ user: FAKE_USER.id, apiKey: "sk-relay-3", dashboardUrl: "https://account-staging.ohmygame.ai" });
    await client().run("account_logout", {});
    expect(existsSync(kept)).toBe(false);
    expect((await ask("/models")).status).toBe(401);
  });

  test("excludes image and other non-chat models from chat pickers even when they also advertise chat endpoints", async () => {
    cloud.relay.models = [
      ...RELAY_MODELS,
      { id: "gemini-nano-banana-3-2k", owned_by: "openai", supported_endpoint_types: ["openai", "image-generation"] },
      { id: "dual-image-responses", owned_by: "openai", supported_endpoint_types: ["openai-response", "anthropic", "image-generation"] },
      { id: "veo-3", owned_by: "google", supported_endpoint_types: ["openai", "openai-video"] },
      { id: "legacy-nano-banana-2k", owned_by: "openai" },
    ];
    signIn();
    engine = await startEngine({ home, modules: [] });
    const status = await client().run("gateway_status", {});
    expect(status.data).toMatchObject({
      chat: ["gpt-5.1", "claude-sonnet-4-5"],
      anthropic: ["claude-sonnet-4-5"],
      openai: ["gpt-5.1"],
      image: ["gpt-image-1", "gemini-nano-banana-3-2k", "dual-image-responses", "legacy-nano-banana-2k"],
    });
    expect(ownModels(home, "openai").map((model) => model.id)).toEqual(["ohmygame/gpt-5.1"]);
    expect(ownModels(home, "anthropic").map((model) => model.id)).toEqual(["ohmygame/claude-sonnet-4-5"]);
    expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }]);
  });
});

describe("omg gen on the account: the relay's pictures", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  // No local CLI image generators here, whatever this computer has (they're looked for on every call): OhMyGame's models are the defaults.
  let codex: string | undefined;
  let agy: string | undefined;
  beforeEach(() => {
    codex = process.env.OMG_CODEX;
    agy = process.env.OMG_ANTIGRAVITY;
    process.env.OMG_CODEX = "no-codex";
    process.env.OMG_ANTIGRAVITY = "no-agy";
  });
  afterEach(() => {
    if (codex === undefined) delete process.env.OMG_CODEX;
    else process.env.OMG_CODEX = codex;
    if (agy === undefined) delete process.env.OMG_ANTIGRAVITY;
    else process.env.OMG_ANTIGRAVITY = agy;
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
    for (let tries = 0; tries < 100 && Boolean(engine.catalog.get("ohmygame_image")) !== present; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test("signed out there are none; signed in, gen makes pictures from the account, and they go on signing out", async () => {
    const root = game();
    await start();
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
    await engine.close();

    signIn();
    await start();
    await settled(true);
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: root });
    // The relay's image model, by the name `gen` takes.
    const listed = (await inGame.run("models", {})).text;
    expect(listed).toContain("ohmygame/gpt-image-1  gpt-image-1  (default)");

    // A picture: included in the subscription, so a chat asks first.
    const cost = (media: string, input: Record<string, unknown>) => engine.catalog.get(`gen_${media}`)!.cost!(input, { home, cwd: root, signal: new AbortController().signal, progress: () => {} });
    expect(await cost("image", { prompt: "a ship" })).toEqual({ model: "gpt-image-1", free: false });
    const drawn = await inGame.run("gen_image", { prompt: "a ship", aspectRatio: "3:2" }, { yes: true });
    expect(drawn.text).toContain("Drew it with gpt-image-1, on your OhMyGame subscription:");
    const drawnFile = (drawn as { files?: string[] }).files?.[0] ?? "";
    expect(drawnFile).toMatch(/\.ohmygame[\\/]media[\\/]ohmygame[\\/]image-\d{4}-\d{2}-\d{2}-[0-9a-f]{10}\.png$/);
    expect(readFileSync(drawnFile)).toEqual(PNG);
    // With a reference: the edits API, as a form.
    await inGame.run("gen_image", { prompt: "the ship, red", images: ["ship.png"] }, { yes: true });
    expect(cloud.relay.seen.filter((seen) => seen.path.startsWith("/images/")).map((seen) => [seen.path, seen.key, seen.body?.model, seen.body?.size ?? seen.body?.images])).toEqual([
      ["/images/generations", "sk-relay-1", "gpt-image-1", "1536x1024"],
      ["/images/edits", "sk-relay-1", "gpt-image-1", 1],
    ]);
    // Reference resolution handles symlinked project cwd and blocks symlink escapes outside the project.
    const linkedRoot = path.join(home, "game-link");
    if (linkIfAllowed(root, linkedRoot)) {
      const viaLink = new EngineClient({ url: engine.url, token: engine.token, cwd: linkedRoot });
      expect((await viaLink.run("gen_image", { prompt: "the ship, blue", images: ["ship.png"] }, { yes: true })).text).toContain("Drew it with gpt-image-1");
    }
    const outsidePng = path.join(home, "outside.png");
    writeFileSync(outsidePng, PNG);
    if (linkIfAllowed(outsidePng, path.join(root, "escape.png"))) {
      await expect(inGame.run("gen_image", { prompt: "escape", images: ["escape.png"] }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    // The monthly subscription quota runs out: it says so, and where to manage the plan.
    cloud.relay.broke = true;
    await expect(inGame.run("gen_image", { prompt: "a ship" }, { yes: true })).rejects.toMatchObject({ body: { code: "failed", provider: { model: "gpt-image-1", httpStatus: 403, code: "insufficient_user_quota" }, message: "Your OhMyGame subscription quota has run out. Manage your plan at https://account.ohmygame.ai/billing.", next: "https://account.ohmygame.ai/billing" } });

    // Signed out: it goes.
    await client().run("account_logout", {});
    await settled(false);
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
  }, 30_000);
});

describe("the account's subscription and usage", () => {
  test("account_subscription, plans, checkout, billing, usage, and post-subscribe model refresh", async () => {
    engine = await startEngine({ home, modules: [] });
    await expect(client().run("account_usage", {})).rejects.toMatchObject({ body: { code: "auth_required" } });
    await expect(client().run("account_subscription", {})).rejects.toMatchObject({ body: { code: "auth_required" } });
    // Public plans work even while signed out.
    const plans = await client().run("account_plans", {});
    expect(plans.text).toContain("Plus");
    expect((plans.data as { plans: { key: string }[] }).plans.map((plan) => plan.key)).toEqual(["7", "8"]);
    await engine.close();

    // Start signed in without a subscription: relay returns no models until subscription activates.
    cloud.dashboardUrl = "https://account-staging.ohmygame.ai";
    cloud.subscription = { account_status: "unavailable", currency: "USD", current: null, payment_issue: null, activation: null, quota: null };
    cloud.relay.models = [];
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });
    const unsub = await client().run("account_subscription", {});
    expect(unsub.text).toBe("Not subscribed. View plans at https://account-staging.ohmygame.ai/plans.");
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
    const checkout = await client().run("account_checkout", { plan: "7", browser: false });
    expect(checkout.data).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_7", opened: false });

    // Once Stripe activates the subscription, checking subscription automatically refreshes relay models.
    cloud.subscription = {
      account_status: "active",
      currency: "USD",
      current: { plan_key: "7", plan_name: "Plus", price: 20, duration_unit: "month", duration_value: 1, status: "active", renews_at: "2027-01-05T00:00:00.000Z", cancel_at_period_end: false, managed_by: "stripe" },
      payment_issue: null,
      activation: null,
      quota: { total: 30, used: 4.5, resets_at: "2027-01-05T00:00:00.000Z" },
    };
    cloud.relay.models = RELAY_MODELS;
    const active = await client().run("account_subscription", {});
    expect(active.text).toBe("Plus · $25.50 of $30.00 left · renews 2027-01-05. Manage at https://account-staging.ohmygame.ai/billing.");
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    const portal = await client().run("account_billing", { browser: false });
    expect(portal.data).toEqual({ url: "https://billing.stripe.com/p/session/bps_test_123", opened: false });

    // Concurrent `account_subscription` and `account_usage` share one upstream `/api/billing/subscription` request.
    const hitsBefore = cloud.subscriptionReads;
    cloud.subscriptionDelayMs = 40;
    const [, usage] = await Promise.all([client().run("account_subscription", {}), client().run("account_usage", {})]);
    cloud.subscriptionDelayMs = 0;
    expect(cloud.subscriptionReads - hitsBefore).toBe(1);
    expect(usage.text).toBe(
      [
        "Plus · $25.50 of $30.00 left · renews 2027-01-05. Manage at https://account-staging.ohmygame.ai/billing.",
        "Last 30 days: $0.04 over 2 requests.",
        "  2026-12-05 10:30  gpt-5.1  1,200 in, 300 out  $0.0042",
        "  2026-12-04 09:00  gpt-image-1  40 in, 0 out  $0.04",
      ].join("\n"),
    );
    expect(usage.data).toMatchObject({
      summary: { total_requests: 2, currency: "USD" },
      logs: [{ model: "gpt-5.1", key_name: "ohmygame" }, { model: "gpt-image-1", key_name: "ohmygame" }],
      subscription: { current: { plan_name: "Plus" }, quota: { total: 30, used: 4.5 } },
      dashboardUrl: "https://account-staging.ohmygame.ai",
      billingUrl: "https://account-staging.ohmygame.ai/billing",
    });
    // More than a page: it says how to see the rest.
    cloud.usage.logs = Array.from({ length: 25 }, (_, index) => ({ model: "gpt-5.1", in: 10, out: 10, amount: 0.001, at: `2026-12-0${(index % 5) + 1}T00:00:00.000Z` }));
    const second = await client().run("account_usage", { page: 2 });
    expect(second.text.split("\n")).toHaveLength(1 + 5 + 1);
    expect(second.text).toContain("Page 2 of 2: --page for another.");

    // Quota exhausted: every agent reads this error (OpenAI's shape and Anthropic's), and says it.
    cloud.relay.broke = true;
    for (const [pathname, body] of [["/chat/completions", { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] }], ["/messages", { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] }]] as const) {
      const refused = await ask(pathname, { body });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ type: "error", error: { type: "permission_error", message: "Your OhMyGame subscription quota has run out. Manage your plan at https://account-staging.ohmygame.ai/billing." } });
    }

    // Encoded traversal segments are rejected before forwarding to the relay.
    for (const bad of ["/%2e%2e/admin", "/..%5cadmin", "/%ZZ"]) {
      const denied = await ask(bad, { method: "GET" });
      expect(denied.status).toBe(404);
    }
  });

  test("disabling the built-in ohmygame provider hides its language and media models without signing out", async () => {
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), generateModule()] });
    expect((await client().run("providers", {})).data).toMatchObject({ ohmygame: { signedIn: true, enabled: true } });
    expect(piHasKey(home)).toBe(true);
    expect(ownModels(home, "anthropic").map((model) => model.id)).toContain("ohmygame/claude-sonnet-4-5");
    expect((await client().run("models", { media: "image" })).text).toContain("ohmygame/gpt-image-1");

    const off = await client().run("provider_enable", { provider: "ohmygame", enabled: false });
    expect(off.data).toEqual({ provider: "ohmygame", enabled: false });
    expect((await client().run("providers", {})).data).toMatchObject({ ohmygame: { signedIn: true, enabled: false } });
    expect(piHasKey(home)).toBe(false);
    expect(ownModels(home, "anthropic")).toEqual([]);
    expect(ownModels(home, "openai")).toEqual([]);
    expect((await client().run("models", { media: "image" })).text).not.toContain("ohmygame/");
    expect((await client().run("models", { media: "3d" })).text).not.toContain("ohmygame/");

    // Re-enabling restores both language and media models without re-signing in.
    await client().run("provider_enable", { provider: "ohmygame", enabled: true });
    expect(piHasKey(home)).toBe(true);
    expect(ownModels(home, "openai").map((model) => model.id)).toContain("ohmygame/gpt-5.1");
    expect((await client().run("models", { media: "image" })).text).toContain("ohmygame/gpt-image-1");
  });
});

describe("gateway races, caching, errors, and LAN locality", () => {
  const makeAccount = (userId: string | undefined) => {
    let current = userId ? { id: userId, name: userId } : undefined;
    return {
      setUser(next: string | undefined) {
        current = next ? { id: next, name: next } : undefined;
      },
      user: () => current,
      accessToken: async () => {
        if (!current) throw new Error("not signed in");
        return "access-1";
      },
    };
  };

  test("forget() ignores in-flight credential, model, Pi, and media syncs and removes persisted caches", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let releaseModels: (() => void) | undefined;
    const modelsGate = new Promise<void>((resolve) => {
      releaseModels = resolve;
    });
    const interceptedFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/relay/v1/models")) await modelsGate;
      return fetch(input, init);
    };
    const gateway = new Gateway({ home, config, account, token: "engine-tok", fetch: interceptedFetch });
    const catalog = new EntryCatalog("0.0.0-test");

    // Start Pi and media syncs while signed in; they pause waiting on relay models.
    const piPromise = gateway.syncPi(home, "http://127.0.0.1:4321");
    const mediaPromise = syncOhMyGameMedia(catalog, gateway);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Sign out mid-flight: forget() increments generation and clears all persisted files & Pi provider.
    account.setUser(undefined);
    gateway.forget();
    releaseModels?.();
    expect(await piPromise).toBe(false);
    expect(await mediaPromise).toEqual([]);

    expect(existsSync(path.join(home, "relay.json"))).toBe(false);
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(false);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(catalog.get("ohmygame_image")).toBeUndefined();
  });

  test("staggered 401 retries reuse an already-rotated relay key instead of re-trading twice", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const gateway = new Gateway({ home, config, account, token: "engine-tok" });
    const first = await gateway.credential();
    expect(first.apiKey).toBe("sk-relay-1");
    expect(cloud.relay.credentials).toBe(1);

    cloud.relay.key = "sk-relay-2";
    const rotated = await gateway.credential(undefined, first.apiKey);
    expect(rotated.apiKey).toBe("sk-relay-2");
    expect(cloud.relay.credentials).toBe(2);

    // A staggered caller still holding the old key reuses sk-relay-2 without hitting /api/credential again.
    const reused = await gateway.credential(undefined, first.apiKey);
    expect(reused.apiKey).toBe("sk-relay-2");
    expect(cloud.relay.credentials).toBe(2);
  });

  test("persisted relay-models.json survives restart within TTL and bypasses on --refresh", async () => {
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), generateModule()] });
    for (let tries = 0; tries < 100 && !engine.catalog.get("ohmygame_image"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();
    const modelHitsAfterFirst = cloud.relay.seen.filter((seen) => seen.path === "/models").length;
    expect(modelHitsAfterFirst).toBe(1);

    const savedRelay = JSON.parse(readFileSync(path.join(home, "relay-models.json"), "utf8")) as { user?: string; cloud?: string; syncedAt?: number };
    expect(savedRelay.user).toBe(FAKE_USER.id);
    expect(savedRelay.cloud).toBe(cloud.url);
    expect(typeof savedRelay.syncedAt).toBe("number");

    // Restart within TTL: models and media entries load from persisted cache with zero upstream requests.
    await engine.close();
    engine = await startEngine({ home, modules: [projectModule(), generateModule()] });
    for (let tries = 0; tries < 100 && !engine.catalog.get("ohmygame_image"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();
    expect(cloud.relay.seen.filter((seen) => seen.path === "/models").length).toBe(modelHitsAfterFirst);

    // Explicit --refresh bypasses persisted cache.
    await client().run("gateway_status", { refresh: true });
    expect(cloud.relay.seen.filter((seen) => seen.path === "/models").length).toBe(modelHitsAfterFirst + 1);
  });

  test("402, 429 (Retry-After), and post-retry 401 are handled cleanly in relayError and gateway.handle", async () => {
    expect(parseRetryAfterMs("12")).toBe(12_000);
    const err402 = relayError(402, { error: { message: "Payment required" } }, "https://account.ohmygame.ai");
    expect(err402.code).toBe("failed");
    expect(err402.retryable).toBe(false);
    expect(err402.next).toBe("https://account.ohmygame.ai/billing");

    const err429 = relayError(429, { error: { message: "Slow down" } }, "https://account.ohmygame.ai", "7");
    expect(err429.code).toBe("unavailable");
    expect(err429.retryable).toBe(true);
    expect(err429.message).toContain("7s");

    const err422 = relayError(422, { message: "Model group unavailable", type: "gateway_error", code: "gateway_model_group_unavailable" }, "https://account.ohmygame.ai");
    expect(err422.code).toBe("unavailable");
    expect(err422.retryable).toBe(true);
    expect(err422.reason).toBe("gateway_model_group_unavailable");

    // Verify gateway.handle() surfaces 402, 429 (preserving Retry-After and correlation headers), and post-retry 401.
    signIn();
    let mode: "402" | "429" | "401-always" | "normal" = "normal";
    const mockFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.includes("/relay/v1/chat/completions")) {
        if (mode === "402") return new Response(JSON.stringify({ error: { message: "Quota empty" } }), { status: 402, headers: { "content-type": "application/json", "x-request-id": "req_402_trace" } });
        if (mode === "429") return new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5", "cf-ray": "a6dd1e796d6d1950-LAX" } });
        if (mode === "401-always") return new Response(JSON.stringify({ error: { message: "Bad key" } }), { status: 401, headers: { "content-type": "application/json", "x-request-id": "req_401_trace" } });
      }
      return fetch(input, init);
    };
    engine = await startEngine({ home, modules: [], fetch: mockFetch });

    mode = "402";
    const res402 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(res402.status).toBe(402);
    expect(res402.headers.get("x-request-id")).toBe("req_402_trace");
    expect(await res402.json()).toMatchObject({ type: "error", error: { type: "insufficient_quota" } });

    mode = "429";
    const res429 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("5");
    expect(res429.headers.get("cf-ray")).toBe("a6dd1e796d6d1950-LAX");
    expect(await res429.json()).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });

    mode = "401-always";
    const res401 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(res401.status).toBe(401);
    expect(res401.headers.get("x-request-id")).toBe("req_401_trace");
    expect(await res401.json()).toEqual({ type: "error", error: { type: "authentication_error", message: "OhMyGame's model relay didn't take the account's key. Run `omg account login`." } });
  });

  test("syncOhMyGameMedia and syncPi preserve entries on transient errors and clear them on 401/403", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let failMode: "none" | "503" | "401" | "403" = "none";
    const flakyFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (failMode !== "none" && target.includes("/relay/v1/models")) {
        return new Response(JSON.stringify({ error: { message: failMode } }), { status: Number(failMode), headers: { "content-type": "application/json" } });
      }
      return fetch(input, init);
    };
    const gateway = new Gateway({ home, config, account, token: "engine-tok", fetch: flakyFetch });
    const catalog = new EntryCatalog("0.0.0-test");
    const piUrl = "http://127.0.0.1:4321";

    expect(await syncOhMyGameMedia(catalog, gateway)).toEqual(["ohmygame_image"]);
    expect(await gateway.syncPi(home, piUrl)).toBe(true);
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(true);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeDefined();

    // Transient 503 after cache invalidation preserves media entries and Pi models (syncPi reports no change).
    failMode = "503";
    gateway.clearModels();
    expect(await syncOhMyGameMedia(catalog, gateway)).toEqual(["ohmygame_image"]);
    expect(catalog.get("ohmygame_image")).toBeDefined();
    expect(await gateway.syncPi(home, piUrl)).toBe(false);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeDefined();

    // Non-retryable 403 (subscription/entitlement refusal) clears media entries, Pi provider, and cached relay models.
    failMode = "403";
    gateway.clearModels();
    expect(await syncOhMyGameMedia(catalog, gateway)).toEqual([]);
    expect(catalog.get("ohmygame_image")).toBeUndefined();
    expect(await gateway.syncPi(home, piUrl)).toBe(true);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(false);

    // Restore, then verify 401 auth_required also clears both.
    failMode = "none";
    gateway.clearModels();
    expect(await syncOhMyGameMedia(catalog, gateway)).toEqual(["ohmygame_image"]);
    expect(await gateway.syncPi(home, piUrl)).toBe(true);

    failMode = "401";
    gateway.clearModels();
    expect(await syncOhMyGameMedia(catalog, gateway)).toEqual([]);
    expect(catalog.get("ohmygame_image")).toBeUndefined();
    expect(await gateway.syncPi(home, piUrl)).toBe(true);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(false);
  });

  test("initial subscription read syncs models when active subscription disagrees with empty local snapshot", async () => {
    // Engine starts signed in with no relay models yet, then user subscribes before the first account_subscription call.
    cloud.subscription = { account_status: "unavailable", currency: "USD", current: null, payment_issue: null, activation: null, quota: null };
    cloud.relay.models = [];
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();

    cloud.subscription = {
      account_status: "active",
      currency: "USD",
      current: { plan_key: "7", plan_name: "Plus", price: 20, duration_unit: "month", duration_value: 1, status: "active", renews_at: "2027-01-05T00:00:00.000Z", cancel_at_period_end: false, managed_by: "stripe" },
      payment_issue: null,
      activation: null,
      quota: { total: 30, used: 0, resets_at: "2027-01-05T00:00:00.000Z" },
    };
    cloud.relay.models = RELAY_MODELS;
    await client().run("account_subscription", {});
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();
  });

  test("GET /api/usage attaches a timeout signal and gateway.cloud classifies timeouts as retryable unavailable", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let usageHadSignal = false;
    const inspectingFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.includes("/api/usage")) {
        usageHadSignal = Boolean(init?.signal);
      }
      if (target.includes("/api/slow")) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      }
      return fetch(input, init);
    };
    const gateway = new Gateway({ home, config, account, token: "engine-tok", fetch: inspectingFetch });
    const entries = gatewayEntries(gateway, () => "http://127.0.0.1:4321", { openBrowser: () => true, refreshModels: async () => ({ synced: true }) });
    const usageEntry = entries.find((entry) => entry.descriptor.name === "account_usage")!;
    await usageEntry.run({}, { home, signal: new AbortController().signal, progress: () => {} });
    expect(usageHadSignal).toBe(true);

    await expect(gateway.cloud("/api/slow", {}, AbortSignal.timeout(25))).rejects.toMatchObject({ code: "unavailable", retryable: true });
  });

  test("account_checkout and account_billing honor lan, noBrowser, and browser flags when deciding to launch the host browser", async () => {
    const previousNoBrowser = process.env.OMG_NO_BROWSER;
    delete process.env.OMG_NO_BROWSER;
    try {
      const config = new Config(home);
      const account = makeAccount(FAKE_USER.id);
      const gateway = new Gateway({ home, config, account, token: "engine-tok" });
      const openedUrls: string[] = [];
      const entries = gatewayEntries(gateway, () => "http://127.0.0.1:4321", {
        openBrowser: (target) => {
          openedUrls.push(target);
          return true;
        },
        refreshModels: async () => ({ synced: true }),
      });
      const checkout = entries.find((entry) => entry.descriptor.name === "account_checkout")!;
      const billing = entries.find((entry) => entry.descriptor.name === "account_billing")!;

      const remoteCheckout = await checkout.run({ plan: "7", browser: true }, { home, signal: new AbortController().signal, progress: () => {}, lan: true });
      const remoteBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {}, lan: true });
      expect(openedUrls).toEqual([]);
      expect(remoteCheckout.data).toMatchObject({ opened: false });
      expect(remoteBilling.data).toMatchObject({ opened: false });

      const suppressedCheckout = await checkout.run({ plan: "7", browser: true }, { home, signal: new AbortController().signal, progress: () => {}, noBrowser: true });
      const suppressedBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {}, noBrowser: true });
      expect(openedUrls).toEqual([]);
      expect(suppressedCheckout.data).toMatchObject({ opened: false });
      expect(suppressedBilling.data).toMatchObject({ opened: false });

      const localCheckout = await checkout.run({ plan: "7", browser: true }, { home, signal: new AbortController().signal, progress: () => {} });
      const localBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {} });
      expect(localCheckout.data).toMatchObject({ opened: true });
      expect(localBilling.data).toMatchObject({ opened: true });
      expect(openedUrls).toHaveLength(2);
    } finally {
      if (previousNoBrowser === undefined) delete process.env.OMG_NO_BROWSER;
      else process.env.OMG_NO_BROWSER = previousNoBrowser;
    }
  });

  test("preserves structured 409 billing reasons, supports --reconcile with 404 fallback, and bypasses dedup on refresh", async () => {
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });

    // Structured 409 reason propagates as EngineError("conflict") with reason (retryable for activating).
    cloud.checkoutError = { status: 409, error: "subscription_activating", message: "Your payment was received and your subscription is being activated. Refresh in a moment." };
    await expect(client().run("account_checkout", { plan: "7", browser: false })).rejects.toMatchObject({
      body: { code: "conflict", reason: "subscription_activating", retryable: true },
    });

    // Legacy 400 English prose without a sub-code still maps to a structured reason.
    cloud.checkoutError = { status: 400, error: "invalid_request", message: "Your payment was received and your subscription is being activated. Refresh in a moment." };
    await expect(client().run("account_checkout", { plan: "7", browser: false })).rejects.toMatchObject({
      body: { code: "invalid_input", reason: "subscription_activating", retryable: true },
    });
    cloud.checkoutError = undefined;

    // Explicit reconcile calls POST /api/billing/reconcile, and gracefully falls back to GET on 404 clouds.
    const reconciled = await client().run("account_subscription", { reconcile: true });
    expect(cloud.reconcileCalls).toBe(1);
    expect(reconciled.text).toContain("Plus");

    cloud.reconcileUnsupported = true;
    const readsBeforeFallback = cloud.subscriptionReads;
    const fallback = await client().run("account_subscription", { reconcile: true });
    expect(cloud.reconcileCalls).toBe(2);
    expect(cloud.subscriptionReads).toBe(readsBeforeFallback + 1);
    expect(fallback.text).toContain("Plus");
    cloud.reconcileUnsupported = false;

    // Explicit refresh bypasses an already in-flight subscription lookup instead of reusing its stale snapshot.
    const readsBefore = cloud.subscriptionReads;
    cloud.subscriptionDelayMs = 40;
    await Promise.all([client().run("account_subscription", {}), client().run("account_subscription", { refresh: true })]);
    cloud.subscriptionDelayMs = 0;
    expect(cloud.subscriptionReads - readsBefore).toBe(2);
  });

  test("gateway_status --refresh surfaces relay errors in a single fetch and plan upgrades retry after transient relay failures", async () => {
    signIn();
    let failMode: "none" | "503" | "403" = "none";
    let modelsCalls = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.includes("/relay/v1/models")) {
        modelsCalls += 1;
        if (failMode === "503") {
          return new Response(JSON.stringify({ error: { message: "relay down" } }), { status: 503, headers: { "content-type": "application/json" } });
        }
        if (failMode === "403") {
          return new Response(JSON.stringify({ error: { code: "subscription_required", message: "Subscription required" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fetch(input, init);
    };
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()], fetch: flakyFetch });
    await fetch(`${engine.url}/v1/catalog?settle=3000`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }]);
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    // Transient 503 on explicit gateway refresh: one relay request, preserves cached models, surfaces the relay error.
    failMode = "503";
    let before = modelsCalls;
    await expect(client().run("gateway_status", { refresh: true })).rejects.toMatchObject({ body: { code: "unavailable", retryable: true } });
    expect(modelsCalls - before).toBe(1);
    expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }]);
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(true);
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    // Non-retryable 403 refusal on explicit gateway refresh: one relay request, clears stale local models, surfaces the refusal.
    failMode = "403";
    before = modelsCalls;
    await expect(client().run("gateway_status", { refresh: true })).rejects.toMatchObject({ body: { code: "failed", retryable: false } });
    expect(modelsCalls - before).toBe(1);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(existsSync(path.join(home, "relay-models.json"))).toBe(false);
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();

    // Recovery restores models in a single relay fetch.
    failMode = "none";
    before = modelsCalls;
    const restored = await client().run("gateway_status", { refresh: true });
    expect(modelsCalls - before).toBe(1);
    expect((restored.data as { chat: string[] }).chat).toEqual(["gpt-5.1", "claude-sonnet-4-5"]);
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    // Commit Plus subscription fingerprint, then upgrade to Pro while the relay is transiently failing.
    await client().run("account_subscription", {});
    cloud.subscription = {
      account_status: "active",
      currency: "USD",
      current: { plan_key: "8", plan_name: "Pro", price: 60, duration_unit: "month", duration_value: 1, status: "active", renews_at: "2027-01-05T00:00:00.000Z", cancel_at_period_end: false, managed_by: "stripe" },
      payment_issue: null,
      activation: null,
      quota: { total: 100, used: 0, resets_at: "2027-01-05T00:00:00.000Z" },
    };
    cloud.relay.models = [...RELAY_MODELS, { id: "gpt-5.4", owned_by: "openai", supported_endpoint_types: ["openai", "openai-response"] }];
    failMode = "503";
    const upgraded = await client().run("account_subscription", {});
    expect(upgraded.text).toContain("Pro");
    expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }]);

    // Once the relay recovers, the next subscription read retries model sync automatically because the Pro fingerprint was not committed.
    failMode = "none";
    before = modelsCalls;
    await client().run("account_subscription", {});
    expect(modelsCalls - before).toBe(1);
    expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }, { id: "gpt-5.4" }]);

    // Subsequent steady-state subscription reads do not hit the relay again.
    before = modelsCalls;
    await client().run("account_subscription", {});
    expect(modelsCalls - before).toBe(0);

    // Image-only relay model change still emits `providers.changed` (beforeRelay captured prior to disk write).
    const countProviderEvents = async () => {
      const stop = new AbortController();
      let count = 0;
      const timer = setTimeout(() => stop.abort(), 150);
      try {
        for await (const event of client().events({ since: 0, signal: stop.signal })) {
          if (event.type === "providers.changed" && (event.data as { provider?: string }).provider === OHMYGAME_PROVIDER) count += 1;
        }
      } catch {
        // Abort after draining buffered events.
      } finally {
        clearTimeout(timer);
      }
      return count;
    };
    const eventsBefore = await countProviderEvents();
    cloud.relay.models = [
      ...cloud.relay.models,
      { id: "gpt-image-2", owned_by: "openai", supported_endpoint_types: ["image-generation"] },
    ];
    before = modelsCalls;
    await client().run("gateway_status", { refresh: true });
    expect(modelsCalls - before).toBe(1);
    expect(await countProviderEvents()).toBe(eventsBefore + 1);

    // Explicit `account_subscription({ refresh: true, reconcile: true })` surfaces relay errors in `data.modelsError` in a single fetch.
    failMode = "503";
    before = modelsCalls;
    const failedSub = await client().run("account_subscription", { refresh: true, reconcile: true });
    expect(modelsCalls - before).toBe(1);
    expect((failedSub.data as { modelsError?: string }).modelsError).toMatch(/503/);

    // A stale aborted refresh returning a late 403 must not wipe models restored by a newer refresh.
    let slow403Entered!: () => void;
    const slow403Started = new Promise<void>((resolve) => {
      slow403Entered = resolve;
    });
    let releaseSlow403!: () => void;
    const slow403 = new Promise<void>((resolve) => {
      releaseSlow403 = resolve;
    });
    let holdNext403 = false;
    const baseFetch = flakyFetch;
    await engine.close();
    const raceFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.includes("/relay/v1/models") && holdNext403) {
        holdNext403 = false;
        slow403Entered();
        await slow403;
        return new Response(JSON.stringify({ error: { code: "subscription_required", message: "Subscription required" } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(input, init);
    };
    failMode = "none";
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()], fetch: raceFetch });
    try {
      holdNext403 = true;
      const abortCtrl = new AbortController();
      const abortedRun = client().run("gateway_status", { refresh: true }, { signal: abortCtrl.signal });
      await slow403Started;
      abortCtrl.abort();
      await expect(abortedRun).rejects.toBeDefined();

      // Newer refresh succeeds while the stale 403 is still in flight.
      await client().run("gateway_status", { refresh: true });
      expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }, { id: "gpt-5.4" }]);

      // Now release the stale 403; Pi, media, and persisted models must remain intact.
      releaseSlow403();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(piProvider(home, OHMYGAME_PROVIDER)?.models).toEqual([{ id: "gpt-5.1" }, { id: "claude-sonnet-4-5" }, { id: "gpt-5.4" }]);
      expect(existsSync(path.join(home, "relay-models.json"))).toBe(true);
      expect(engine.catalog.get("ohmygame_image")).toBeDefined();
    } finally {
      releaseSlow403();
    }
  });
});
