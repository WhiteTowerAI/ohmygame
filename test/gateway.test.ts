// Gateway, RelayCatalog, CloudClient, AccountState, and OhMyGame media tests against the `/api/v1/*` fake cloud.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { EventType, RelayModel } from "../packages/protocol/src/index.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { CloudClient } from "../packages/engine/src/account/cloud-client.ts";
import { fetchWithTokenRetry } from "../packages/engine/src/account/module.ts";
import { AccountState } from "../packages/engine/src/account/state.ts";
import { EntryCatalog } from "../packages/engine/src/core/catalog.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import {
  Gateway,
  gatewayEntries,
  ownModels,
  parseRetryAfterMs,
  recentRelayErrors,
  RelayCatalog,
  relayCatalogFor,
  RelayCredentials,
  relayError,
} from "../packages/engine/src/gateway/module.ts";
import { canvasModule, chatModule, generateModule, projectModule, providersModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { entryModels } from "../packages/engine/src/generate/module.ts";
import { OHMYGAME_PROVIDER, piProvider } from "../packages/engine/src/providers/custom.ts";
import { piHasKey } from "../packages/engine/src/providers/module.ts";
import { getPiBuiltinModelIndex } from "../packages/engine/src/providers/pi-runtime.ts";
import { piWireApiForModel, projectModelsForAgent, projectPiProvider, resolveRelayModelMetadata } from "../packages/engine/src/relay-catalog/project.ts";
import { readStoredRelayCatalog } from "../packages/engine/src/relay-catalog/store.ts";
import { claudeDriver } from "../packages/engine/src/chat/claude.ts";
import { codexDriver } from "../packages/engine/src/chat/codex.ts";
import { AUDIO_MODEL, fakeCloud, FAKE_USER, linkIfAllowed, RELAY_MODELS, VOXA_MODEL, WAV, type FakeCloud } from "./fakes.ts";

let home: string;
let engine: RunningEngine | undefined;
let cloud: FakeCloud;
const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };

const signIn = (user = FAKE_USER) => {
  const account = {
    version: 1,
    service: "http://auth.invalid",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    user: { id: user.id, name: user.name },
  };
  writeFileSync(path.join(home, "account.json"), JSON.stringify(account), { mode: 0o600 });
};

beforeEach(async () => {
  engine = undefined;
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-gateway-")));
  cloud = await fakeCloud();
  process.env.OMG_CLOUD_URL = cloud.url;
  process.env.OMG_AUTH_URL = "http://auth.invalid";
  process.env.OMG_AUTH_KEY = "key";
});

afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.close();
  await cloud.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  for (const [name, value] of [
    ["OMG_CLOUD_URL", previous.cloud],
    ["OMG_AUTH_URL", previous.auth],
    ["OMG_AUTH_KEY", previous.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const client = () => new EngineClient({ url: engine!.url, token: engine!.token });
const ask = (pathname: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; prefix?: string } = {}) =>
  fetch(`${engine!.url}${init.prefix ?? "/gateway/v1"}${pathname}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { authorization: `Bearer ${engine!.token}`, "content-type": "application/json", ...init.headers },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });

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

describe("the gateway to OhMyGame's models", () => {
  test("signed out refuses cleanly; bad engine tokens and traversal segments are rejected; Gemini strips caller keys", async () => {
    engine = await startEngine({ home, modules: [] });
    const signedOut = await ask("/models");
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toMatchObject({
      type: "error",
      error: {
        type: "authentication_error",
        code: "authentication_required",
        message: "Using OhMyGame's models needs you signed in to OhMyGame. Run `omg account login`.",
      },
    });
    await expect(client().run("gateway_status", {})).rejects.toMatchObject({ body: { code: "auth_required" } });

    signIn();
    for (const headers of [
      { authorization: "Bearer wrong" },
      { authorization: "" },
      { cookie: "omg_session=x", authorization: "" },
    ] as Record<string, string>[]) {
      const refused = await ask("/models", { headers });
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { error: { message: string } }).error.message).toBe("Use the OhMyGame engine's token as the API key.");
    }
    expect((await fetch(`${engine.url}/gateway/models`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);
    for (const bad of ["/%2e%2e/admin", "/..%5cadmin", "/%ZZ"]) {
      expect((await ask(bad, { method: "GET" })).status).toBe(404);
    }
    expect(cloud.relay.credentials).toBe(0);

    // Restart signed in to verify Gemini `/gateway/v1beta/models/*` strips incoming `x-goog-api-key` and `?key=`.
    await engine.close();
    engine = await startEngine({ home, modules: [] });
    const gem = await fetch(`${engine.url}/gateway/v1beta/models/gemini-2.5-pro:generateContent?key=caller-secret&alt=sse`, {
      method: "POST",
      headers: { "x-goog-api-key": engine.token, "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hi" }] }] }),
    });
    expect(gem.status).toBe(200);
    expect(await gem.json()).toMatchObject({ candidates: [{ content: { parts: [{ text: "Hello from Gemini relay." }] } }] });
    const gemSeen = cloud.relay.seen.at(-1)!;
    expect(gemSeen.path).toBe("/v1beta/models/gemini-2.5-pro:generateContent");
    expect(gemSeen.key).toBe("sk-relay-1");
    expect(gemSeen.search).toBe("?alt=sse");
    expect(gemSeen.headers?.["x-goog-api-key"]).toBe("sk-relay-1");
    expect(gemSeen.headers?.["x-goog-api-key"]).not.toBe(engine.token);

    // Exact `/gateway/v1beta/models` (list endpoint) is also routed to `/v1beta/models`.
    const gemList = await fetch(`${engine.url}/gateway/v1beta/models`, {
      headers: { "x-goog-api-key": engine.token },
    });
    expect(gemList.status).toBe(200);
    expect(await gemList.json()).toMatchObject({ models: expect.arrayContaining([{ name: "models/gpt-5.1" }]) });

    // Anthropic `GET /gateway/v1/models` with `anthropic-version` forwards `x-api-key` as well as `Authorization: Bearer` and strips `sec-websocket-protocol`.
    const anthModels = await fetch(`${engine.url}/gateway/v1/models`, {
      headers: { "x-api-key": engine.token, "anthropic-version": "2023-06-01", "sec-websocket-protocol": "secret-proto" },
    });
    expect(anthModels.status).toBe(200);
    const anthSeen = cloud.relay.seen.at(-1)!;
    expect(anthSeen.path).toBe("/models");
    expect(anthSeen.headers?.["x-api-key"]).toBe("sk-relay-1");
    expect(anthSeen.headers?.authorization).toBe("Bearer sk-relay-1");
    expect(anthSeen.headers?.["sec-websocket-protocol"]).toBeUndefined();
  });

  test("signed in trades relay credentials once, streams all formats, and persists across restarts", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    const status = await client().run("gateway_status", { ensureFresh: true });
    expect(status.data).toMatchObject({
      url: `${engine.url}/gateway/v1`,
      revision: cloud.relay.catalogRevision,
      healthRevision: cloud.relay.healthRevision,
      agents: {
        pi: ["gpt-5.1", "claude-sonnet-4-5"],
        claude: ["claude-sonnet-4-5"],
        codex: ["gpt-5.1"],
      },
      media: {
        image: ["gpt-image-1"],
        video: [],
        audio: [],
        "3d": [],
      },
    });
    expect(cloud.relay.credentials).toBe(0);

    // OpenAI Chat Completions, streamed.
    const chat = await ask("/chat/completions", { body: { model: "gpt-5.1", stream: true, messages: [{ role: "user", content: "Hi" }] } });
    expect(chat.status).toBe(200);
    expect(chat.headers.get("content-type")).toBe("text/event-stream");
    const reader = chat.body!.getReader();
    const reads: string[] = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) reads.push(new TextDecoder().decode(part.value));
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.join("")).toContain('"content":"relay."');
    expect(reads.join("")).toMatch(/data: \[DONE\]\n\n$/);

    // OpenAI Responses, whole.
    const responses = await ask("/responses", { body: { model: "gpt-5.1", input: "Hi" } });
    expect(((await responses.json()) as { output: { content: { text: string }[] }[] }).output[0]!.content[0]!.text).toBe("Hello from the relay.");

    // Anthropic Messages, streamed with x-api-key + query.
    const messages = await fetch(`${engine.url}/gateway/v1/messages?beta=true`, {
      method: "POST",
      headers: { "x-api-key": engine.token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, max_tokens: 100, messages: [{ role: "user", content: "Hi" }] }),
    });
    const text = await messages.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain('"text":"relay."');

    expect(cloud.relay.seen.map((seen) => [seen.method, seen.path, seen.key])).toEqual([
      ["POST", "/chat/completions", "sk-relay-1"],
      ["POST", "/responses", "sk-relay-1"],
      ["POST", "/messages", "sk-relay-1"],
    ]);
    expect(cloud.relay.credentials).toBe(1);

    // Persisted across restart: engine reuses relay.json and relay-catalog.json without re-trading credentials.
    await engine.close();
    engine = await startEngine({ home, modules: [] });
    expect((await ask("/models")).status).toBe(200);
    expect(cloud.relay.credentials).toBe(1);
    const shown = JSON.stringify([await client().run("gateway_status", {}), await client().run("jobs_list", {})]);
    expect(shown).not.toContain("sk-relay");
    expect(shown).not.toContain("access-1");
  });

  test("key rotation, structured relay error codes + headers + ring buffer, and sign-out wipe", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    expect((await ask("/models")).status).toBe(200);
    cloud.relay.key = "sk-relay-2";
    const rotated = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(rotated.status).toBe(200);
    expect(cloud.relay.credentials).toBe(2);

    // 402 insufficient_user_quota preserves error code, headers, and populates recentRelayErrors.
    cloud.relay.broke = true;
    const broke = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(broke.status).toBe(402);
    expect(broke.headers.get("x-omg-error-code")).toBe("insufficient_user_quota");
    expect(broke.headers.get("x-omg-request-id")).toBe("req-quota-0");
    expect(await broke.json()).toMatchObject({
      type: "error",
      error: {
        code: "insufficient_user_quota",
        message: "Your OhMyGame subscription quota has run out. Manage your plan at https://account.ohmygame.ai/billing.",
      },
    });
    expect(recentRelayErrors(home).match("gpt-5.1")).toMatchObject({
      code: "insufficient_user_quota",
      status: 402,
      requestId: "req-quota-0",
    });

    // Distinct error codes on staging dashboard_url across OpenAI and Anthropic envelopes.
    cloud.relay.broke = false;
    cloud.dashboardUrl = "https://account-staging.ohmygame.ai";
    cloud.relay.key = "sk-relay-3";
    expect((await ask("/models")).status).toBe(200);

    cloud.relay.deny = "subscription_required";
    const noSub = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(noSub.status).toBe(403);
    expect(noSub.headers.get("x-omg-error-code")).toBe("subscription_required");
    expect(await noSub.json()).toMatchObject({
      error: {
        code: "subscription_required",
        message: "An OhMyGame subscription is required to use OhMyGame's models. View plans at https://account-staging.ohmygame.ai/plans.",
      },
    });

    cloud.relay.deny = "subscription_model_unavailable";
    const wrongModel = await ask("/messages", {
      headers: { "x-api-key": engine.token, "anthropic-version": "2023-06-01" },
      body: { model: "o3-pro", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] },
    });
    expect(wrongModel.status).toBe(403);
    expect(wrongModel.headers.get("x-omg-error-code")).toBe("subscription_model_unavailable");
    expect(await wrongModel.json()).toMatchObject({
      type: "error",
      error: {
        code: "subscription_model_unavailable",
        message: "Model o3-pro is not included in your subscription. View plans at https://account-staging.ohmygame.ai/plans.",
      },
    });

    cloud.relay.deny = "model_temporarily_unavailable";
    const out503 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(out503.status).toBe(503);
    expect(out503.headers.get("x-omg-error-code")).toBe("model_temporarily_unavailable");

    cloud.relay.deny = "rate_limited";
    const out429 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(out429.status).toBe(429);
    expect(out429.headers.get("retry-after")).toBe("5");
    expect(out429.headers.get("cf-ray")).toBe("a6dd1e796d6d1950-LAX");
    expect(out429.headers.get("x-omg-error-code")).toBe("rate_limited");
    expect(recentRelayErrors(home).match("gpt-5.1")).toMatchObject({
      code: "rate_limited",
      status: 429,
      meta: { retryAfterSeconds: 5 },
    });

    // Upstream 401 preserves `X-OMG-Error-Code: credential_expired` instead of hardcoding `authentication_required`.
    cloud.relay.deny = "credential_expired";
    const out401 = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(out401.status).toBe(401);
    expect(out401.headers.get("x-omg-error-code")).toBe("credential_expired");
    expect(await out401.json()).toMatchObject({ error: { code: "credential_expired" } });
    cloud.relay.deny = undefined;

    const kept = path.join(home, "relay.json");
    expect(JSON.parse(readFileSync(kept, "utf8"))).toMatchObject({
      version: 2,
      user: FAKE_USER.id,
      apiKey: "sk-relay-3",
      dashboardUrl: "https://account-staging.ohmygame.ai",
    });
    expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(true);

    await client().run("account_logout", {});
    expect(existsSync(kept)).toBe(false);
    expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(false);
    expect((await ask("/models")).status).toBe(401);
  });

  test("large requests keep model attribution and a suspension refreshes billing and catalog", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    await client().run("gateway_status", { refresh: true });
    const before = cloud.relay.catalogReads;
    cloud.relay.deny = "account_suspended";
    const response = await ask("/chat/completions", {
      body: { messages: [{ model: "nested", content: "x".repeat(1024 * 1024) }], model: "large-request" },
    });
    expect(response.status).toBe(403);
    expect(recentRelayErrors(home).match("large-request")).toMatchObject({ code: "account_suspended" });
    expect(recentRelayErrors(home).match("nested")).toBeUndefined();
    await vi.waitFor(() => {
      expect(cloud.billingReads).toBe(1);
      expect(cloud.relay.catalogReads).toBeGreaterThan(before);
    });
  });

  test("a relay refusal arriving after sign-out cannot populate diagnostics or refresh state", async () => {
    signIn();
    let sent!: () => void;
    let reply!: (response: Response) => void;
    const started = new Promise<void>((resolve) => { sent = resolve; });
    const upstream = new Promise<Response>((resolve) => { reply = resolve; });
    engine = await startEngine({ home, modules: [], fetch: async (input, init) => {
      if (String(input).endsWith("/relay/v1/messages")) {
        sent();
        return upstream;
      }
      return fetch(input, init);
    } });
    const pending = ask("/messages", { body: { model: "old-account" } });
    await started;
    await client().run("account_logout", {});
    reply(Response.json({ error: { code: "account_suspended" } }, { status: 403 }));
    expect((await pending).status).toBe(401);
    expect(recentRelayErrors(home).match("old-account")).toBeUndefined();
    expect(cloud.billingReads).toBe(0);
  });

  test("projects mixed Pi wire APIs accurately and excludes non-chat models from chat pickers", async () => {
    const mixed: RelayModel[] = [
      ...RELAY_MODELS,
      {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        vendor: "Google",
        tags: [],
        modalities: { input: ["text", "image"], output: ["text"] },
        endpoints: ["gemini", "openai"],
        capabilities: { context_length: 1_000_000, max_output_tokens: 65_536, vision: true, tools: true, reasoning: true },
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
      {
        id: "deepseek-v3",
        name: "DeepSeek V3",
        vendor: "DeepSeek",
        tags: [],
        modalities: { input: ["text"], output: ["text"] },
        endpoints: ["openai"],
        capabilities: { context_length: 128_000, max_output_tokens: 16_384, vision: false, tools: true, reasoning: false },
        billing_type: "plan_quota",
        routable: true,
        health: "degraded",
        entitled: true,
        active_multiplier: 0.5,
        upgrade_plans: [],
      },
      {
        id: "dual-image-responses",
        name: "Dual Image",
        vendor: "OpenAI",
        tags: [],
        modalities: { input: ["text", "image"], output: ["image"] },
        endpoints: ["openai-response", "anthropic", "image-generation"],
        capabilities: { aspect_ratios: ["1:1"] },
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
      {
        id: "veo-3",
        name: "Veo 3",
        vendor: "Google",
        tags: [],
        modalities: { input: ["text"], output: ["video"] },
        endpoints: ["openai", "openai-video"],
        capabilities: {},
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 2,
        upgrade_plans: [],
      },
      {
        id: "hyper3d-rodin-v2",
        name: "Hyper3D Rodin v2",
        vendor: "Hyper3D",
        tags: ["free"],
        modalities: { input: ["text", "image"], output: ["3d"] },
        endpoints: ["3d-generation"],
        capabilities: {},
        billing_type: "free_daily_credits",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 0,
        upgrade_plans: [],
      },
    ];
    cloud.relay.models = mixed;
    signIn();
    engine = await startEngine({ home, modules: [] });
    const status = await client().run("gateway_status", { ensureFresh: true });
    expect(status.data).toMatchObject({
      agents: {
        pi: ["gpt-5.1", "claude-sonnet-4-5", "gemini-2.5-pro", "deepseek-v3"],
        claude: ["claude-sonnet-4-5"],
        codex: ["gpt-5.1"],
      },
      media: {
        image: ["gpt-image-1", "dual-image-responses"],
        video: ["veo-3"],
        audio: [],
        "3d": ["hyper3d-rodin-v2"],
      },
    });
    const codexOwn = ownModels(home, "codex");
    expect(codexOwn).toMatchObject([
      { id: "ohmygame/gpt-5.1", multiplier: 1, health: "operational", routable: true, vendor: "OpenAI", efforts: ["none", "low", "medium", "high"] },
    ]);
    // Unknown CLI default must NOT fabricate `"medium"`.
    expect(codexOwn[0]?.defaultEffort).toBeUndefined();
    const claudeOwn = ownModels(home, "claude");
    expect(claudeOwn).toMatchObject([
      { id: "ohmygame/claude-sonnet-4-5", multiplier: 1.5, health: "operational", routable: true, vendor: "Anthropic" },
    ]);
    // Sonnet 4.5 has a reasoning flag but no declared effort levels in the bundled catalog.
    expect(claudeOwn[0]?.efforts).toBeUndefined();
    expect(claudeOwn[0]?.defaultEffort).toBeUndefined();

    // Check per-model Pi wire APIs, base URLs, and preserved Pi thinking maps in pi/models.json projection.
    const provider = piProvider(home, OHMYGAME_PROVIDER) as {
      api: string;
      baseUrl: string;
      models: { id: string; api?: string; baseUrl?: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null>; input?: string[]; contextWindow?: number }[];
    };
    expect(provider.api).toBe("openai-completions");
    expect(provider.baseUrl).toBe(`${engine.url}/gateway/v1`);
    const byId = new Map(provider.models.map((m) => [m.id, m]));
    expect(byId.get("gpt-5.1")).toMatchObject({
      api: "openai-responses",
      baseUrl: `${engine.url}/gateway/v1`,
      reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
      input: ["text", "image"],
      contextWindow: 400_000,
    });
    expect(byId.get("claude-sonnet-4-5")).toMatchObject({
      api: "anthropic-messages",
      baseUrl: `${engine.url}/gateway`,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
    });
    expect(byId.get("gemini-2.5-pro")).toMatchObject({
      api: "google-generative-ai",
      baseUrl: `${engine.url}/gateway/v1beta`,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
    });
    expect(byId.get("deepseek-v3")).toMatchObject({ id: "deepseek-v3", reasoning: false, input: ["text"], contextWindow: 128_000 });
    expect(byId.get("deepseek-v3")?.api).toBeUndefined();
    expect(byId.get("deepseek-v3")?.thinkingLevelMap).toBeUndefined();
    expect(byId.has("gpt-image-1")).toBe(false);
    expect(byId.has("veo-3")).toBe(false);
    expect(byId.has("hyper3d-rodin-v2")).toBe(false);
  });

  test("Gateway.relay classifies signal timeouts as unavailable instead of cancelled across fetch and credential waits", async () => {
    const cfg = new Config(home, { "cloud.url": cloud.url });
    const acct = makeAccount(FAKE_USER.id);
    const cc = new CloudClient({ config: cfg, account: acct });
    const creds = new RelayCredentials({ home, cloud: cc });
    const gw = new Gateway({
      home,
      cloud: cc,
      credentials: creds,
      token: "tok",
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new TypeError("terminated")), { once: true });
        }),
    });
    const caller = new AbortController();
    const timed = AbortSignal.any([caller.signal, AbortSignal.timeout(40)]);
    await expect(gw.relay("/videos/vid_timeout", { method: "GET" }, timed)).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
      message: expect.stringMatching(/took too long/i),
    });

    // Timeout while awaiting relay credential trade (withAbort) also maps to unavailable, not cancelled.
    creds.forget();
    const slowCloud = new CloudClient({
      config: cfg,
      account: acct,
      fetch: () => new Promise<Response>(() => {}),
    });
    const slowCreds = new RelayCredentials({ home, cloud: slowCloud });
    const slowGw = new Gateway({ home, cloud: slowCloud, credentials: slowCreds, token: "tok" });
    await expect(slowGw.relay("/videos/vid_timeout", { method: "GET" }, AbortSignal.timeout(40))).rejects.toMatchObject({
      code: "unavailable",
      retryable: true,
      message: expect.stringMatching(/took too long/i),
    });
  });
});

describe("omg gen on the account: images, cloud 3D, and explicit tombstone errors", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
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
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), canvasModule(), generateModule()] });
  };
  const game = () => {
    const root = path.join(home, "game");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(root, "ship.png"), PNG);
    return root;
  };
  const settled = async (name: string, present: boolean) => {
    for (let tries = 0; tries < 100 && Boolean(engine!.catalog.get(name)) !== present; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test("images, edits, symlink guards, 402 quota error, and explicit missing ohmygame/* tombstone (no silent BYOK fallback)", async () => {
    const root = game();
    await start();
    expect(engine!.catalog.get("ohmygame_image")).toBeUndefined();
    await engine!.close();

    signIn();
    await start();
    await settled("ohmygame_image", true);
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    const listed = (await inGame.run("models", {})).text;
    expect(listed).toContain("ohmygame/gpt-image-1  GPT Image 1  (default)");

    const cost = (media: string, input: Record<string, unknown>) =>
      engine!.catalog.get(`gen_${media}`)!.cost!(input, { home, cwd: root, signal: new AbortController().signal, progress: () => {} });
    expect(await cost("image", { prompt: "a ship" })).toEqual({ model: "gpt-image-1", free: false });
    const drawn = await inGame.run("gen_image", { prompt: "a ship", aspectRatio: "3:2" }, { yes: true });
    expect(drawn.text).toContain("Drew it with gpt-image-1, on your OhMyGame subscription:");
    const drawnFile = (drawn as { files?: string[] }).files?.[0] ?? "";
    expect(drawnFile).toMatch(/\.ohmygame[\\/]media[\\/]ohmygame[\\/]image-\d{4}-\d{2}-\d{2}-[0-9a-f]{10}\.png$/);
    expect(readFileSync(drawnFile)).toEqual(PNG);

    // Edit with reference image.
    await inGame.run("gen_image", { prompt: "the ship, red", images: ["ship.png"] }, { yes: true });
    expect(cloud.relay.seen.filter((seen) => seen.path.startsWith("/images/")).map((seen) => [seen.path, seen.key, seen.body?.model, seen.body?.size ?? seen.body?.images])).toEqual([
      ["/images/generations", "sk-relay-1", "gpt-image-1", "1536x1024"],
      ["/images/edits", "sk-relay-1", "gpt-image-1", 1],
    ]);

    // Symlink handling + escape protection.
    const linkedRoot = path.join(home, "game-link");
    if (linkIfAllowed(root, linkedRoot)) {
      const viaLink = new EngineClient({ url: engine!.url, token: engine!.token, cwd: linkedRoot });
      expect((await viaLink.run("gen_image", { prompt: "the ship, blue", images: ["ship.png"] }, { yes: true })).text).toContain("Drew it with gpt-image-1");
    }
    const outsidePng = path.join(home, "outside.png");
    writeFileSync(outsidePng, PNG);
    if (linkIfAllowed(outsidePng, path.join(root, "escape.png"))) {
      await expect(inGame.run("gen_image", { prompt: "escape", images: ["escape.png"] }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }

    // Explicit missing ohmygame/* model throws structured model_not_found instead of falling back to BYOK.
    await expect(inGame.run("gen_image", { prompt: "a ship", model: "ohmygame/removed-image-model" }, { yes: true })).rejects.toMatchObject({
      body: { code: "not_found", reason: "model_not_found" },
    });

    // 402 quota error reports structured code & billing URL.
    cloud.relay.broke = true;
    await expect(inGame.run("gen_image", { prompt: "a ship" }, { yes: true })).rejects.toMatchObject({
      body: {
        code: "failed",
        reason: "insufficient_user_quota",
        provider: { model: "gpt-image-1", httpStatus: 402, code: "insufficient_user_quota" },
        next: "https://account.ohmygame.ai/billing",
      },
    });
    cloud.relay.broke = false;

    // Sign out removes media entries.
    await client().run("account_logout", {});
    await settled("ohmygame_image", false);
    expect(engine!.catalog.get("ohmygame_image")).toBeUndefined();
  }, 30_000);

  test("audio options survive storage and refresh, and only the selected route can spend quota", async () => {
    cloud.relay.models = [
      AUDIO_MODEL,
      { ...AUDIO_MODEL, id: "speak", capabilities: { formats: ["mp3", "wav"], voices: ["Pat", "Sam"], voice_required: true } },
      { ...AUDIO_MODEL, id: "default", capabilities: {} },
      { ...AUDIO_MODEL, id: "output-only", endpoints: [] },
      { ...AUDIO_MODEL, id: "unusable-format", capabilities: { formats: ["unknown"] } },
      { ...AUDIO_MODEL, id: "filtered", endpoints: ["openai"], modalities: { input: ["text"], output: [] }, routable: false },
      { ...AUDIO_MODEL, id: "chat-audio", endpoints: ["openai"], modalities: { input: ["text"], output: ["text", "audio"] } },
      { ...AUDIO_MODEL, id: "mixed", endpoints: ["openai", "audio-generation"] },
      { ...AUDIO_MODEL, id: "wrong-endpoint", endpoints: ["tts"] },
      { ...AUDIO_MODEL, id: "missing-voices", capabilities: { voices: [], voice_required: true } },
      { ...AUDIO_MODEL, id: "excluded", entitled: false },
    ];
    signIn();
    await start();
    await settled("ohmygame_audio", true);
    const root = game();
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    const models = () => entryModels(engine!.catalog, "audio").filter((item) => item.entry === "ohmygame_audio");
    expect((await inGame.run("gateway_status", {})).data).toMatchObject({
      agents: { pi: ["chat-audio"], claude: [], codex: [] },
      media: { audio: ["seed-audio", "speak", "default"] },
    });
    expect(models().map((model) => model.name)).toEqual(["ohmygame/seed-audio", "ohmygame/speak", "ohmygame/default"]);
    expect(models()[0]?.settings).toEqual({ format: expect.objectContaining({ enum: ["wav"], default: "wav" }) });
    expect(models()[1]?.settings).toMatchObject({ format: { enum: ["mp3", "wav"], default: "mp3" }, voice: { enum: ["Pat", "Sam"], required: true } });
    expect(models()[1]?.settings.format?.required).toBeUndefined();
    const listedAudio = ((await inGame.run("models", { media: "audio" })).data as { media: { models: { name: string; settings: Record<string, { required?: boolean }> }[] }[] }).media[0]!.models;
    expect(listedAudio.find((model) => model.name === "ohmygame/speak")?.settings.voice?.required).toBe(true);
    expect(listedAudio.find((model) => model.name === "ohmygame/speak")?.settings.format?.required).toBeUndefined();
    expect(models()[2]?.settings).toEqual({});
    expect(readStoredRelayCatalog(home)?.models[0]).toMatchObject({ capabilities: AUDIO_MODEL.capabilities, pricing: AUDIO_MODEL.pricing });
    const generate = (model: string, options: object) => inGame.run("gen_audio", { prompt: "hello", model: `ohmygame/${model}`, options }, { yes: true });
    for (const [model, options] of [
      ["seed-audio", { format: "mp3" }], ["seed-audio", { voice: "Pat" }], ["seed-audio", { seconds: 2 }],
      ["speak", {}], ["speak", { voice: "pat" }], ["default", { format: "wav" }],
    ] as const) await expect(generate(model, options)).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(inGame.run("gen_audio", { prompt: "hello", model: "ohmygame/seed-audio", seconds: 4 }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    const calls = () => cloud.relay.seen.filter((request) => request.path === "/audio/speech").map((request) => request.body);
    expect(calls()).toEqual([]);

    await inGame.run("canvas_edit", { edits: [{
      op: "add", type: "audio", id: "voice", data: { prompt: "Hello!", model: { provider: "ohmygame", id: "speak" }, params: { voice: "Pat", format: "wav" } },
    }] });
    expect((await inGame.run("canvas_gen", { nodes: ["voice"] }, { yes: true })).text).toContain(".wav");
    await generate("seed-audio", {});
    await generate("default", {});
    expect(calls()).toEqual([
      { model: "speak", input: "Hello!", voice: "Pat", response_format: "wav" },
      { model: "seed-audio", input: "hello", response_format: "wav" },
      { model: "default", input: "hello" },
    ]);

    await inGame.run("canvas_edit", { edits: [{
      op: "add", type: "audio", id: "sound", data: { prompt: "bell", model: { provider: "ohmygame", id: "seed-audio" } },
    }] });
    const sound = () => inGame.run("canvas_gen", { nodes: ["sound"] }, { yes: true });
    expect((await sound()).text).toContain(".wav");
    await sound();
    expect(calls()).toHaveLength(4);

    cloud.relay.catalogRevision = "sha256:audio-v2";
    cloud.relay.models = [{ ...AUDIO_MODEL, capabilities: { voices: ["Tom"], formats: ["ogg", "wav"], voice_required: false } }];
    await relayCatalogFor(home)!.refresh({ force: true });
    expect(models()).toHaveLength(1);
    expect(models()[0]?.settings).toMatchObject({ format: { enum: ["ogg", "wav"], default: "ogg" }, voice: { enum: ["Tom"] } });
    expect(models()[0]?.settings.voice?.required).toBeUndefined();
    const listedOptional = ((await inGame.run("models", { media: "audio" })).data as { media: { models: { name: string; settings: Record<string, { required?: boolean }> }[] }[] }).media[0]!.models;
    expect(listedOptional.find((model) => model.name === "ohmygame/seed-audio")?.settings.voice?.required).toBeUndefined();
    // With a new default the previous WAV cannot satisfy this node, even though WAV is still supported.
    await expect(sound()).rejects.toMatchObject({ body: { message: expect.stringContaining("unexpected audio format") } });
    expect(calls().at(-1)).toEqual({ model: "seed-audio", input: "bell", response_format: "ogg" });
    await expect(generate("seed-audio", {})).rejects.toMatchObject({ body: { code: "failed", message: expect.stringContaining("unexpected audio format") } });
    expect(calls().at(-1)).toEqual({ model: "seed-audio", input: "hello", response_format: "ogg" });
    cloud.relay.broke = true;
    await expect(generate("seed-audio", { voice: "Tom" })).rejects.toMatchObject({
      body: { reason: "insufficient_user_quota", provider: { model: "seed-audio", httpStatus: 402 } },
    });
  });

  test("audio requires matching content type, file header and requested format before saving", async () => {
    cloud.relay.models = [{ ...AUDIO_MODEL, capabilities: { formats: ["wav", "ogg", "mp3"] } }];
    signIn();
    await start();
    await settled("ohmygame_audio", true);
    const root = game();
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    const make = (format: string) => inGame.run("ohmygame_audio", { prompt: "a bell", model: "seed-audio", format }, { yes: true });
    for (const [type, bytes] of [
      ["application/json", Buffer.from('{"error":"bad"}')], ["audio/wav", Buffer.alloc(0)], ["audio/wav", PNG], ["audio/wav", WAV.subarray(0, -1)], ["audio/mpeg", WAV],
    ] as const) {
      cloud.relay.audio = { type, bytes };
      await expect(make("wav")).rejects.toMatchObject({ body: { code: "failed", message: expect.stringContaining("invalid audio") } });
    }
    expect(existsSync(path.join(root, ".ohmygame", "media", "ohmygame"))).toBe(false);
    // Short silent clips in each supported container.
    for (const [format, type, bytes] of [
      ["wav", "audio/x-wav; rate=8000", WAV],
      ["mp3", "audio/mpeg", Buffer.from("/+MYxAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxDsAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxHYAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV", "base64")],
      ["ogg", "audio/ogg", Buffer.from("T2dnUwACAAAAAAAAAAAAAAAAAAAAAGS5xGoBE09wdXNIZWFkAQE4AUAfAAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABBgDAAAAAAAAAAAAAAIAAABrQFDsAQcIC+Y7I6tg", "base64")],
    ] as const) {
      cloud.relay.audio = { type, bytes };
      const file = (await make(format)).files![0]!;
      expect(path.extname(file)).toBe(`.${format}`);
      expect(readFileSync(file)).toEqual(bytes);
    }
  });

  test("image and video settings reject another model's options, including each unsupported input on its own", async () => {
    const image = RELAY_MODELS[2]!;
    const video = { ...image, modalities: { input: ["text", "image"], output: ["video"] }, endpoints: ["openai-video"] };
    cloud.relay.models = [
      { ...image, id: "small", capabilities: { aspect_ratios: ["1:1"], max_reference_images: 0 } },
      { ...image, id: "large", capabilities: { aspect_ratios: ["3:2"], resolutions: ["2K"], max_reference_images: 2 } },
      { ...video, id: "clip", capabilities: { aspect_ratios: ["16:9"], resolutions: ["720p"], durations: [3], max_reference_images: 0 } },
      { ...video, id: "long", capabilities: { aspect_ratios: ["9:16"], resolutions: ["1080p"], durations: [9], max_reference_images: 2 } },
    ];
    signIn();
    await start();
    await settled("ohmygame_video", true);
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: game() });
    expect(entryModels(engine!.catalog, "video").find((model) => model.name === "ohmygame/clip")).toMatchObject({
      settings: { aspectRatio: { enum: ["16:9"] }, resolution: { enum: ["720p"] }, seconds: { enum: [3] } }, maxImages: 0,
    });
    for (const [entry, model, options] of [
      ["image", "small", { resolution: "2K" }], ["image", "small", { images: ["ship.png"] }],
      ["video", "clip", { aspectRatio: "9:16" }], ["video", "clip", { resolution: "1080p" }],
      ["video", "clip", { seconds: 9 }], ["video", "clip", { images: ["ship.png"] }],
      ["video", "long", { images: ["ship.png", "ship.png", "ship.png"] }],
    ] as const) {
      await expect(inGame.run(`ohmygame_${entry}`, { prompt: "a ship", model, ...options }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    for (const [type, id] of [["image", "small"], ["video", "clip"]] as const) {
      await inGame.run("canvas_edit", { edits: [{
        op: "add", id, type, data: {
          prompt: "ship", model: { provider: "ohmygame", id },
          [type === "video" ? "references" : "images"]: [{ type: "library", path: "ship.png" }],
        },
      }] });
      await expect(inGame.run("canvas_gen", { nodes: [id] }, { yes: true })).rejects.toMatchObject({
        body: { message: expect.stringContaining("takes no images") },
      });
    }
    expect(cloud.relay.seen.filter((call) => call.method === "POST")).toEqual([]);
  });

  test("3D catalog rejects the retired provider and validates Voxa3D input before submitting", async () => {
    cloud.relay.models = [VOXA_MODEL, { ...VOXA_MODEL, id: "cloud-hyper3d/Sketch" }];
    signIn();
    await start();
    await settled("ohmygame_3d", true);
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: game() });
    const run = (model: string, input: object) => inGame.run("ohmygame_3d", { model, ...input }, { yes: true });
    const images = ["ship.png"];
    for (const [model, input] of [
      [VOXA_MODEL.id, {}], [VOXA_MODEL.id, { prompt: "   " }], [VOXA_MODEL.id, { images: [...images, ...images] }],
      [VOXA_MODEL.id, { prompt: "cat", targetPolycount: 500 }],
      ["cloud-hyper3d/Sketch", { images }],
    ] as const) {
      await expect(run(model, input)).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    expect(cloud.cloudJobs.created).toHaveLength(0);
    await run(VOXA_MODEL.id, { images });
    expect(cloud.cloudJobs.created.map((job) => job.images.length)).toEqual([1]);
  });

  test("Cloud 3D keeps the submission key through a conflict and the job ID through a not-ready result", async () => {
    cloud.relay.models = [VOXA_MODEL];
    signIn();
    const keys: string[] = [];
    let notReady = true;
    engine = await startEngine({ home, modules: [projectModule()], fetch: async (input, init) => {
      if (String(input).endsWith("/cloud/jobs")) {
        keys.push(new Headers(init?.headers).get("idempotency-key")!);
        if (keys.length === 1) return Response.json({ error: "idempotency_conflict" }, { status: 409 });
      }
      if (String(input).endsWith("/cjob_1/result") && notReady) {
        notReady = false;
        return Response.json({ error: "not_ready" }, { status: 409 });
      }
      return fetch(input, init);
    } });
    await settled("ohmygame_3d", true);
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: game() });
    const run = (prompt: string) => inGame.run("ohmygame_3d", { model: VOXA_MODEL.id, prompt }, { yes: true });
    await expect(run("fox")).rejects.toMatchObject({ body: { reason: "idempotency_conflict" } });
    await expect(run("fox")).rejects.toMatchObject({ body: { reason: "not_ready" } });
    await run("owl");
    await run("fox");
    expect(keys).toEqual([keys[0], keys[0], expect.any(String)]);
    expect(cloud.cloudJobs.created.map((job) => job.prompt)).toEqual(["fox", "owl"]);
  });

  test("a missing video response survives a concurrent call, a restart and a retry through gen", async () => {
    cloud.relay.models = [{ ...VOXA_MODEL, id: "video", modalities: { input: ["text"], output: ["video"] }, endpoints: ["openai-video"] }];
    signIn();
    const root = game();
    const original = globalThis.fetch;
    let accept!: () => void;
    let drop!: () => void;
    const accepted = new Promise<void>((resolve) => { accept = resolve; });
    const response = new Promise<void>((resolve) => { drop = resolve; });
    let posts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const result = await original(input, init);
      if (String(input).endsWith("/videos") && init?.method === "POST" && ++posts === 1) {
        await result.text();
        accept();
        await response;
        throw new TypeError("lost response");
      }
      return result;
    });
    await start();
    await settled("ohmygame_video", true);
    const client = () => new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    const run = () => client().run("ohmygame_video", { model: "video", prompt: "waves" }, { yes: true });
    const first = run();
    await accepted;
    try {
      await expect(run()).rejects.toMatchObject({ body: { reason: "submission_in_progress", retryable: false } });
    } finally {
      drop();
    }
    const unknown = { body: { reason: "submission_unknown", retryable: false } };
    await expect(first).rejects.toMatchObject(unknown);
    await engine!.close();
    await start();
    await settled("ohmygame_video", true);
    await expect(client().run("gen_video", { model: "ohmygame/video", prompt: "waves" }, { yes: true })).rejects.toMatchObject(unknown);
    expect(posts).toBe(1);
    await client().run("ohmygame_video", { model: "video", prompt: "waves", images: ["ship.png"] }, { yes: true });
    expect(posts).toBe(2);
  });

  test("video retries definite rejections and keeps ambiguous replies without an ID", async () => {
    cloud.relay.models = [{ ...VOXA_MODEL, id: "video", modalities: { input: ["text"], output: ["video"] }, endpoints: ["openai-video"] }];
    signIn();
    const original = globalThis.fetch;
    const replies = [Response.json({}, { status: 429 }), new Response("truncated"), new Response("", { status: 502 })];
    let posts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/videos") && init?.method === "POST") return replies[posts++]!;
      return original(input, init);
    });
    await start();
    await settled("ohmygame_video", true);
    const client = new EngineClient({ url: engine!.url, token: engine!.token, cwd: game() });
    const run = (prompt: string) => client.run("ohmygame_video", { model: "video", prompt, images: ["ship.png"] }, { yes: true });
    await expect(run("ocean")).rejects.toMatchObject({ body: { retryable: true } });
    for (const prompt of ["ocean", "lake"]) {
      for (let i = 0; i < 2; i++) {
        await expect(run(prompt)).rejects.toMatchObject({ body: { reason: "submission_unknown", retryable: false } });
      }
    }
    expect(posts).toBe(3);
  });

  test("video resumes after a CDN outage, a poll refusal and a local save failure without another submission", async () => {
    cloud.relay.models = [{ ...VOXA_MODEL, id: "video", modalities: { input: ["text"], output: ["video"] }, endpoints: ["openai-video"] }];
    signIn();
    const root = game();
    const original = globalThis.fetch;
    let status = 502;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/videos/vid_test_1")) {
        if (status === 401) return Response.json({ error: { code: "authentication_required" } }, { status });
        return Response.json({ status: "completed", url: "https://cdn.invalid/clip" });
      }
      if (String(input) === "https://cdn.invalid/clip") return new Response("clip", { status });
      return original(input, init);
    });
    await start();
    await settled("ohmygame_video", true);
    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    const run = () => inGame.run("ohmygame_video", { model: "video", prompt: "waves" }, { yes: true });
    for (status of [502, 429, 503]) await expect(run()).rejects.toMatchObject({ body: { retryable: true } });
    status = 401;
    await expect(run()).rejects.toMatchObject({ body: { code: "auth_required" } });
    status = 200;
    const media = path.join(root, ".ohmygame", "media");
    mkdirSync(path.dirname(media), { recursive: true });
    writeFileSync(media, "blocked");
    await expect(run()).rejects.toThrow();
    rmSync(media);
    await run();
    const submissions = () => cloud.relay.seen.filter((s) => s.method === "POST" && s.path === "/videos");
    expect(submissions()).toHaveLength(1);
    await run();
    expect(submissions()).toHaveLength(2);
  });

  test("Cloud Voxa3D (`ohmygame_3d`) splits provider/modelId, sends Idempotency-Key + PNG/JPEG images, handles failed & submission_unknown", async () => {
    cloud.relay.models = [...RELAY_MODELS, VOXA_MODEL];
    const root = game();
    signIn();
    await start();
    await settled("ohmygame_3d", true);

    const inGame = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    expect((await inGame.run("models", { media: "3d" })).text).toContain("ohmygame/cloud-voxa3d/textured");
    const cost = await engine!.catalog.get("gen_3d")!.cost!({ images: ["ship.png"] }, { home, cwd: root, signal: new AbortController().signal, progress: () => {} });
    expect(cost).toEqual({ model: "cloud-voxa3d/textured", free: true });

    const generated = await inGame.run("gen_3d", { images: ["ship.png"], options: { pbr: true } }, { yes: true });
    expect(generated.text).toContain("cloud-voxa3d/textured");
    const glbPath = (generated as { files?: string[] }).files?.[0] ?? "";
    expect(glbPath).toMatch(/\.glb$/);
    expect(readFileSync(glbPath)).toEqual(cloud.cloudJobs.glbBytes);
    expect(cloud.cloudJobs.created).toHaveLength(1);
    expect(cloud.cloudJobs.created[0]).toMatchObject({
      provider: "cloud-voxa3d",
      modelId: "textured",
      images: [{ mediaType: "image/png" }],
      pbr: true,
    });
    expect(cloud.cloudJobs.created[0]!.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{16,100}$/);

    // The answer to a submission got lost: running it again finds that job instead of starting a second one.
    cloud.cloudJobs.loseAnswer = true;
    await expect(inGame.run("gen_3d", { images: ["ship.png"], options: { pbr: false } }, { yes: true })).rejects.toMatchObject({ body: { code: "unavailable", retryable: true } });
    await inGame.run("gen_3d", { images: ["ship.png"], options: { pbr: false } }, { yes: true });
    expect(cloud.cloudJobs.created).toHaveLength(2);

    // `submission_unknown` stops polling cleanly and returns an actionable error naming the job ID.
    cloud.cloudJobs.nextStatus = "submission_unknown";
    cloud.cloudJobs.nextMessage = "Provider timed out confirming submission.";
    await expect(inGame.run("gen_3d", { images: ["ship.png"], options: { texture: false } }, { yes: true })).rejects.toMatchObject({
      body: {
        code: "unavailable",
        reason: "submission_unknown",
        message: expect.stringMatching(/cjob_3.*Provider timed out confirming submission/),
      },
    });

    // A Cloud reservation can outlive a day. Its receipt must still resume after a restart.
    await engine!.close();
    const file = path.join(home, "ohmygame-receipts.json");
    const receipts = JSON.parse(readFileSync(file, "utf8"));
    const [pending] = Object.values(receipts.receipts) as { createdAt: number }[];
    expect(pending).toMatchObject({ remoteJobId: "cjob_3", idempotencyKey: cloud.cloudJobs.created[2]!.idempotencyKey });
    pending!.createdAt -= 25 * 60 * 60_000;
    writeFileSync(file, JSON.stringify(receipts));
    cloud.cloudJobs.statusById.set("cjob_3", "succeeded");
    await start();
    const resumed = new EngineClient({ url: engine!.url, token: engine!.token, cwd: root });
    await resumed.run("gen_3d", { images: ["ship.png"], options: { texture: false } }, { yes: true });
    expect(cloud.cloudJobs.created).toHaveLength(3);

    // `failed` surfaces `job.message`.
    cloud.cloudJobs.nextStatus = "failed";
    cloud.cloudJobs.nextMessage = "Reference image was blank.";
    await expect(resumed.run("gen_3d", { images: ["ship.png"], options: { texture: true } }, { yes: true })).rejects.toMatchObject({
      body: {
        code: "failed",
        message: "Reference image was blank.",
      },
    });
    expect(JSON.parse(readFileSync(file, "utf8")).receipts).toEqual({});
    cloud.cloudJobs.nextStatus = undefined;
    cloud.cloudJobs.nextMessage = undefined;
  }, 30_000);

  test("Cloud 3D download errors and caller cancels preserve receipts for resume without starting a second job", async () => {
    cloud.relay.models = [VOXA_MODEL];
    signIn();
    const root = game();
    let mode: "reset" | "hang" | "ok" = "reset";
    let downloadStarted!: () => void;
    const waitDownloadStarted = new Promise<void>((resolve) => { downloadStarted = resolve; });
    const progressMessages: string[] = [];
    engine = await startEngine({
      home,
      modules: [projectModule()],
      fetch: async (input, init) => {
        if (String(input).endsWith("/cjob_1/result")) {
          if (mode === "reset") {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array([0x67, 0x6c]));
                  controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
                },
              }),
              { status: 200, headers: { "content-type": "model/gltf-binary" } },
            );
          }
          if (mode === "hang") {
            downloadStarted();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array([0x67, 0x6c]));
                  init?.signal?.addEventListener("abort", () => controller.error(new TypeError("terminated")), { once: true });
                },
              }),
              { status: 200, headers: { "content-type": "model/gltf-binary" } },
            );
          }
        }
        return fetch(input, init);
      },
    });
    await settled("ohmygame_3d", true);
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: root });

    // (a) Mid-stream ECONNRESET classifies as unavailable + retryable and preserves the receipt.
    await expect(inGame.run("ohmygame_3d", { model: VOXA_MODEL.id, prompt: "lantern" }, { yes: true })).rejects.toMatchObject({
      body: { code: "unavailable", retryable: true, message: expect.stringMatching(/ECONNRESET.*resume the existing job/i) },
    });
    expect(cloud.cloudJobs.created).toHaveLength(1);
    const receiptsFile = path.join(home, "ohmygame-receipts.json");
    expect(Object.values(JSON.parse(readFileSync(receiptsFile, "utf8")).receipts)).toMatchObject([{ remoteJobId: "cjob_1" }]);

    // (b) Caller cancel mid-download aborts via context.signal, maps to cancelled, and preserves the receipt.
    mode = "hang";
    const started = await inGame.call("ohmygame_3d", { model: VOXA_MODEL.id, prompt: "lantern" }, { wait: 0, yes: true });
    if (!("job" in started)) throw new Error("expected running job");
    await waitDownloadStarted;
    const midJob = ((await inGame.job(started.job.id)) as { job: { progress?: { message?: string } } }).job;
    if (midJob.progress?.message) progressMessages.push(midJob.progress.message);
    await inGame.cancel(started.job.id);
    expect(await inGame.job(started.job.id, 5000)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(cloud.cloudJobs.created).toHaveLength(1);
    expect(progressMessages.join("\n")).toContain("Downloading");

    // Re-running resumes cjob_1 and finishes without creating a second job.
    mode = "ok";
    const finished = await inGame.run("ohmygame_3d", { model: VOXA_MODEL.id, prompt: "lantern" }, { yes: true });
    expect(cloud.cloudJobs.created).toHaveLength(1);
    expect(readFileSync(finished.files![0]!)).toEqual(cloud.cloudJobs.glbBytes);
    expect(JSON.parse(readFileSync(receiptsFile, "utf8")).receipts).toEqual({});
  });

  test("video and audio download stream errors, empty bodies, and size caps map to EngineError and preserve video receipts", async () => {
    cloud.relay.models = [
      { ...VOXA_MODEL, id: "video", modalities: { input: ["text"], output: ["video"] }, endpoints: ["openai-video"] },
      AUDIO_MODEL,
    ];
    signIn();
    const root = game();
    let mode: "reset" | "oversize" | "empty" | "ok" = "reset";
    let audioMode: "reset" | "oversize" | "ok" = "reset";
    let directImmediate = false;
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (directImmediate && url.endsWith("/videos") && init?.method === "POST") {
        return Response.json({ status: "completed", url: "https://cdn.invalid/immediate.mp4" });
      }
      if (url === "https://cdn.invalid/immediate.mp4") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([0, 0, 0, 0x20]));
              controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
            },
          }),
          { status: 200, headers: { "content-type": "video/mp4" } },
        );
      }
      if (url.endsWith("/videos/vid_test_1/content")) {
        if (mode === "reset") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0, 0, 0, 0x20]));
                controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
              },
            }),
            { status: 200, headers: { "content-type": "video/mp4" } },
          );
        }
        if (mode === "oversize") {
          return new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": String(300 * 1024 * 1024) },
          });
        }
        if (mode === "empty") {
          return new Response(null, { status: 204 });
        }
      }
      if (url.endsWith("/audio/speech")) {
        if (audioMode === "reset") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0x52, 0x49]));
                controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
              },
            }),
            { status: 200, headers: { "content-type": "audio/wav" } },
          );
        }
        if (audioMode === "oversize") {
          return new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: { "content-type": "audio/wav", "content-length": String(300 * 1024 * 1024) },
          });
        }
      }
      return original(input, init);
    });
    engine = await startEngine({ home, modules: [projectModule()] });
    await settled("ohmygame_video", true);
    await settled("ohmygame_audio", true);
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: root });
    const run = () => inGame.run("ohmygame_video", { model: "video", prompt: "tides" }, { yes: true });

    // Stream reset on /videos/:id/content -> unavailable + retryable, receipt preserved.
    await expect(run()).rejects.toMatchObject({
      body: { code: "unavailable", retryable: true, message: expect.stringMatching(/ECONNRESET.*resume the existing job/i) },
    });

    // Oversized Content-Length on /videos/:id/content -> failed + non-retryable, receipt preserved.
    mode = "oversize";
    await expect(run()).rejects.toMatchObject({
      body: { code: "failed", retryable: false, message: expect.stringContaining("larger than 256 MB") },
    });

    // Empty 204 response on /videos/:id/content -> unavailable + retryable, receipt preserved (never saves empty file).
    mode = "empty";
    await expect(run()).rejects.toMatchObject({
      body: { code: "unavailable", retryable: true, message: expect.stringMatching(/empty video.*resume the existing job/i) },
    });

    // Retry succeeds using the preserved receipt without a second POST /videos, then clears the receipt.
    mode = "ok";
    const done = await run();
    expect(done.files?.[0]).toMatch(/\.mp4$/);
    expect(cloud.relay.seen.filter((s) => s.method === "POST" && s.path === "/videos")).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(home, "ohmygame-receipts.json"), "utf8")).receipts).toEqual({});

    // Immediate direct video URL without a task ID preserves classified download failure (not masked as submission_unknown)
    // while retaining the protective submission receipt against duplicate charges.
    directImmediate = true;
    await expect(inGame.run("ohmygame_video", { model: "video", prompt: "immediate-clip" }, { yes: true })).rejects.toMatchObject({
      body: { code: "unavailable", retryable: true, message: expect.stringContaining("ECONNRESET") },
    });
    expect(Object.values(JSON.parse(readFileSync(path.join(home, "ohmygame-receipts.json"), "utf8")).receipts)).toMatchObject([
      { submissionId: expect.any(String) },
    ]);
    directImmediate = false;

    // Audio stream reset and oversize map cleanly to EngineError.
    await expect(inGame.run("ohmygame_audio", { model: "seed-audio", prompt: "chime" }, { yes: true })).rejects.toMatchObject({
      body: { code: "unavailable", retryable: true, message: expect.stringContaining("ECONNRESET") },
    });
    audioMode = "oversize";
    await expect(inGame.run("ohmygame_audio", { model: "seed-audio", prompt: "chime" }, { yes: true })).rejects.toMatchObject({
      body: { code: "failed", retryable: false, message: expect.stringContaining("larger than 256 MB") },
    });
  });
});

describe("account billing, plans, upgrades/downgrades, and provider toggling", () => {
  test("subscription summaries report blocked access even when Cloud includes a current plan", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    cloud.billing.state = "activating";
    cloud.billing.fulfillment!.state = "pending";
    const pending = await client().run("account_subscription", { refresh: true });
    expect(pending.text).toBe("Activating your subscription. Refresh in a moment.");
    expect(pending.data).toMatchObject({ billing: { current: { plan_key: "plus" } } });

    cloud.billing.fulfillment!.state = "failed";
    expect((await client().run("account_reconcile", {})).text).toContain("Subscription sync failed");
    cloud.billing.account_status = "suspended";
    cloud.billing.state = "active";
    cloud.billing.fulfillment!.state = "synced";
    const usage = await client().run("account_usage", { refresh: true });
    expect(usage.text).toContain("Account suspended.");
    expect(usage.text).not.toContain("left");
  });

  test("a quota outage after an upgrade never reports the previous plan's balance as current", async () => {
    signIn();
    engine = await startEngine({ home, modules: [] });
    expect((await client().run("account_subscription", {})).text).toContain("$25.50 of $30.00 left");
    vi.spyOn(CloudClient.prototype, "quotas").mockRejectedValueOnce(new Error("offline"));
    const upgraded = await client().run("account_plan_change", { plan: "pro", quoteToken: "qt_plus_to_pro" });
    expect(upgraded.data).toMatchObject({ billing: { current: { plan_key: "pro" } } });
    expect(upgraded.data).not.toHaveProperty("quotas");
    expect(upgraded.text).toContain("Balance unavailable");
    expect(upgraded.text).not.toContain("$25.50");

    cloud.quotas.stale = true;
    const stale = await client().run("account_subscription", {});
    expect(stale.data).toMatchObject({ quotas: { stale: true } });
    expect(stale.text).toContain("Balance unavailable");
    expect(stale.text).not.toContain("$25.50");
    cloud.quotas.stale = false;
    cloud.quotas.buckets[0] = { ...cloud.quotas.buckets[0]!, total: 25_000_000, available: 22_750_000, total_usd: 50, remaining_usd: 45.5 };
    expect((await client().run("account_subscription", { refresh: true })).text).toContain("$45.50 of $50.00 left");
  });

  test("account_plans works signed out; billing, quotas, plan change preview/apply/cancel, usage, and reconcile work end-to-end", async () => {
    engine = await startEngine({ home, modules: [] });
    await expect(client().run("account_usage", {})).rejects.toMatchObject({ body: { code: "auth_required" } });
    await expect(client().run("account_subscription", {})).rejects.toMatchObject({ body: { code: "auth_required" } });
    await expect(client().run("account_reconcile", {})).rejects.toMatchObject({ body: { code: "auth_required" } });

    // Clean read/write risk separation: `account_subscription` is read-only without reconcile; `account_reconcile` is an explicit write entry excluded from agents.
    const subDescriptor = engine.catalog.get("account_subscription")!.descriptor;
    const reconcileDescriptor = engine.catalog.get("account_reconcile")!.descriptor;
    expect(subDescriptor.risk).toBe("read");
    expect(Object.keys((subDescriptor.input.properties as Record<string, unknown>) ?? {})).toEqual(["refresh"]);
    expect(reconcileDescriptor).toMatchObject({
      name: "account_reconcile",
      command: ["account", "reconcile"],
      risk: "write",
      agents: false,
    });
    expect(Object.keys((reconcileDescriptor.input.properties as Record<string, unknown>) ?? {})).toEqual(["checkoutId", "sessionId", "orderId"]);

    process.env.OMG_CLOUD_URL = "bad host name";
    await expect(client().run("account_plans", {})).rejects.toMatchObject({ body: { code: "invalid_input", retryable: false } });
    process.env.OMG_CLOUD_URL = cloud.url;
    cloud.dashboardUrl = "https://account-staging.ohmygame.ai/";
    cloud.plans[0]!.currency = "EUR";
    const plans = await client().run("account_plans", {});
    expect(plans.text).toContain("EUR ");
    expect(plans.text).toContain("https://account-staging.ohmygame.ai/plans");
    expect(plans.data).toMatchObject({ plansUrl: "https://account-staging.ohmygame.ai/plans" });
    // Second call with unchanged catalog revision hits ETag 304 and reuses cached plans.
    const plans304Before = cloud.relay.plans304s;
    const cachedPlans = await client().run("account_plans", {});
    expect(cloud.relay.plans304s).toBe(plans304Before + 1);
    expect(cachedPlans.data).toEqual(plans.data);
    // Changing revision fetches updated plans instead of serving the cached 304 payload.
    cloud.plans[0]!.currency = "USD";
    cloud.relay.catalogRevision = `${cloud.relay.catalogRevision}-usd`;
    const updatedPlans = await client().run("account_plans", {});
    expect(cloud.relay.plans304s).toBe(plans304Before + 1);
    expect(updatedPlans.text).toContain("Plus");
    expect(updatedPlans.text).toContain("$");
    expect(updatedPlans.data).toMatchObject({
      plans: [{ key: "plus" }, { key: "pro" }],
      freeTier: {
        cloud_3d_daily_credits: 0,
        models: [{ id: "textured", provider: "cloud-voxa3d", capability: "3d", estimated_credits: 35 }],
      },
    });
    await engine.close();

    cloud.dashboardUrl = "https://account-staging.ohmygame.ai";
    cloud.billing = {
      account_status: "active",
      state: "none",
      currency: "USD",
      has_billing_portal: false,
      current: null,
      fulfillment: null,
      payment_issue: null,
      paused: null,
      allowed_actions: ["subscribe"],
      catalog_revision: cloud.relay.catalogRevision,
    };
    cloud.relay.models = [];
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });

    const unsub = await client().run("account_subscription", {});
    expect(unsub.text).toBe("Not subscribed. View plans at https://account-staging.ohmygame.ai/plans.");
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();

    const originalQuotas = cloud.quotas;
    cloud.quotas = { ...originalQuotas, buckets: [
      { id: "wallet", kind: "credit", unit: "usd_quota", total: 2_500_000, available: 2_500_000, used: 0, reserved: 0, expires_at: null, resets_at: null },
    ] };
    expect((await client().run("account_subscription", { refresh: true })).text).toContain("Activate a plan to use your $5.00 credit.");
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();
    cloud.quotas = originalQuotas;
    const checkoutPreview = await client().run("account_checkout_preview", {
      plan: "plus",
      intent: "subscribe",
      mode: "prepaid",
      method: "alipay",
    });
    expect(checkoutPreview.data).toMatchObject({
      plan_key: "plus",
      intent: "subscribe",
      billing_mode: "prepaid",
      payment_method: "alipay",
      quote_token: "qt_checkout_plus_subscribe_alipay",
    });
    const checkout = await client().run("account_checkout", {
      plan: "plus",
      intent: "subscribe",
      mode: "prepaid",
      method: "alipay",
      quoteToken: "qt_checkout_plus_subscribe_alipay",
      browser: false,
    });
    expect(checkout.data).toEqual({
      checkout_id: "chk_test_plus",
      order_id: "ord_test_plus",
      session_id: "cs_test_plus",
      url: "https://checkout.stripe.com/c/pay/cs_test_plus",
      action: { type: "redirect", url: "https://checkout.stripe.com/c/pay/cs_test_plus" },
      opened: false,
    });
    expect(cloud.lastCheckoutBody).toMatchObject({
      plan_key: "plus",
      intent: "subscribe",
      billing_mode: "prepaid",
      payment_method: "alipay",
      quote_token: "qt_checkout_plus_subscribe_alipay",
    });

    // Activation -> subscription read automatically syncs relay models.
    cloud.billing = {
      account_status: "active",
      state: "active",
      currency: "USD",
      has_billing_portal: true,
      current: {
        id: "sub_test_1",
        plan_key: "plus",
        plan_name: "Plus",
        price_minor: 2000,
        price: 20,
        interval: "month",
        interval_count: 1,
        status: "active",
        managed_by: "stripe",
        period: { started_at: "2026-12-05T00:00:00.000Z", ends_at: "2027-01-05T00:00:00.000Z", renews_at: "2027-01-05T00:00:00.000Z" },
        cancel_at_period_end: false,
        pending_change: null,
      },
      fulfillment: null,
      payment_issue: null,
      paused: null,
      allowed_actions: ["change_plan", "manage_billing"],
      catalog_revision: cloud.relay.catalogRevision,
    };
    cloud.relay.models = RELAY_MODELS;
    const active = await client().run("account_subscription", {});
    expect(active.text).toBe("Plus · $25.50 of $30.00 left · renews 2027-01-05. Manage at https://account-staging.ohmygame.ai/billing.");
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    // Portal, plan change preview, schedule downgrade, cancel downgrade.
    const portal = await client().run("account_billing", { browser: false });
    expect(portal.data).toEqual({ url: "https://billing.stripe.com/p/session/bps_test_123", opened: false });

    const preview = await client().run("account_plan_change_preview", { plan: "pro" });
    expect(preview.data).toMatchObject({ kind: "upgrade", current_plan_key: "plus", target_plan_key: "pro", quote_token: "qt_plus_to_pro" });

    // Stale quote_token returns structured 409 quote_mismatch.
    await expect(client().run("account_plan_change", { plan: "pro", quoteToken: "qt_stale" })).rejects.toMatchObject({
      body: { code: "conflict", reason: "quote_mismatch" },
    });

    const quotasBeforeUpgrade = cloud.quotaReads;
    const upgraded = await client().run("account_plan_change", { plan: "pro", quoteToken: "qt_plus_to_pro" });
    expect((upgraded.data as { billing: { current: { plan_key: string } } }).billing.current.plan_key).toBe("pro");
    // Only a single fresh quota read happens on plan change (no duplicate background fetch).
    expect(cloud.quotaReads - quotasBeforeUpgrade).toBe(1);

    await expect(client().run("account_plan_change", { plan: "plus" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    const downgraded = await client().run("account_plan_change", { plan: "plus", quoteToken: "qt_pro_to_plus" });
    expect((downgraded.data as { billing: { current: { pending_change: { plan_key: string } | null } } }).billing.current.pending_change?.plan_key).toBe("plus");

    const canceled = await client().run("account_plan_change_cancel", {});
    expect((canceled.data as { billing: { current: { pending_change: unknown } } }).billing.current.pending_change).toBeNull();

    // Restart with empty in-memory billing cache: concurrent `account_subscription` and `account_usage` share one upstream `/api/v1/me/billing` read.
    await engine.close();
    engine = await startEngine({ home, modules: [projectModule(), canvasModule(), generateModule()] });
    const hitsBefore = cloud.billingReads;
    cloud.billingDelayMs = 40;
    const [, usage] = await Promise.all([client().run("account_subscription", {}), client().run("account_usage", {})]);
    cloud.billingDelayMs = 0;
    expect(cloud.billingReads - hitsBefore).toBe(1);
    expect(usage.data).toMatchObject({
      summary: { total_requests: 2 },
      currency: "USD",
      billing: { current: { plan_key: "pro" } },
      quotas: { buckets: expect.any(Array) },
      dashboardUrl: "https://account-staging.ohmygame.ai",
      billingUrl: "https://account-staging.ohmygame.ai/billing",
    });

    // Pagination.
    cloud.usage.logs = Array.from({ length: 25 }, (_, index) => ({
      model: "gpt-5.1",
      in: 10,
      out: 10,
      amount: 0.001,
      at: `2026-12-0${(index % 5) + 1}T00:00:00.000Z`,
    }));
    const second = await client().run("account_usage", { page: 2 });
    expect(second.text).toContain("Page 2 of 2: --page for another.");

    // Explicit `account_reconcile` (write) calls POST /api/v1/billing/reconcile and only refreshes RelayCatalog when revision or entitlement changes.
    const reconcileBefore = cloud.reconcileCalls;
    const catalogReadsBeforeSameRev = cloud.relay.catalogReads;
    const reconciledSameRev = await client().run("account_reconcile", {});
    expect(cloud.reconcileCalls).toBe(reconcileBefore + 1);
    expect(cloud.lastReconcileSessionId).toBeUndefined();
    expect(cloud.relay.catalogReads).toBe(catalogReadsBeforeSameRev);
    expect(reconciledSameRev.data).toMatchObject({
      billing: { current: { plan_key: "pro" } },
      quotas: { buckets: expect.any(Array) },
      dashboardUrl: "https://account-staging.ohmygame.ai",
      plansUrl: "https://account-staging.ohmygame.ai/plans",
      billingUrl: "https://account-staging.ohmygame.ai/billing",
    });

    // When `catalog_revision` drifts during reconcile, `account_reconcile` forwards `sessionId`/`checkoutId` and refreshes RelayCatalog.
    cloud.relay.catalogRevision = "sha256:cat-v2";
    const catalogReadsBeforeDrift = cloud.relay.catalogReads;
    await client().run("account_reconcile", { checkoutId: "chk_test_reconcile_1", sessionId: "cs_test_reconcile_1" });
    expect(cloud.reconcileCalls).toBe(reconcileBefore + 2);
    expect(cloud.lastReconcileCheckoutId).toBe("chk_test_reconcile_1");
    expect(cloud.lastReconcileSessionId).toBe("cs_test_reconcile_1");
    expect(cloud.relay.catalogReads).toBeGreaterThan(catalogReadsBeforeDrift);
    expect((await client().run("gateway_status", {})).data).toMatchObject({ revision: "sha256:cat-v2" });

    // Prepaid subscription renders expiry, queued cycles, and payment method accurately.
    cloud.billing = {
      ...cloud.billing,
      has_billing_portal: false,
      allowed_actions: ["renew", "upgrade"],
      current: {
        ...cloud.billing.current!,
        managed_by: "prepaid",
        renewal_mode: "manual",
        payment_method: "alipay",
        queued_cycles: 2,
        period: {
          started_at: "2026-12-05T00:00:00.000Z",
          current_cycle_ends_at: "2027-01-05T00:00:00.000Z",
          ends_at: "2027-03-05T00:00:00.000Z",
          renews_at: null,
        },
      },
    };
    const prepaidRead = await client().run("account_subscription", { refresh: true });
    expect(prepaidRead.text).toContain("expires 2027-03-05");
    expect(prepaidRead.text).toContain("+2 queued");
    expect(prepaidRead.text).toContain("one-time via Alipay");

    // Structured 409 checkout conflict propagates cleanly.
    cloud.checkoutError = { status: 409, code: "subscription_activating", message: "Payment received and activating." };
    await expect(client().run("account_checkout", { plan: "plus", browser: false })).rejects.toMatchObject({
      body: { code: "conflict", reason: "subscription_activating", retryable: true },
    });
    cloud.checkoutError = undefined;
  });

  test("disabling the built-in ohmygame provider hides language and media models without signing out", async () => {
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), generateModule()] });
    expect((await client().run("providers", {})).data).toMatchObject({ ohmygame: { signedIn: true, enabled: true } });
    expect(piHasKey(home)).toBe(true);
    expect(ownModels(home, "claude").map((model) => model.id)).toContain("ohmygame/claude-sonnet-4-5");
    expect((await client().run("models", { media: "image" })).text).toContain("ohmygame/gpt-image-1");

    await client().run("provider_enable", { provider: "ohmygame", enabled: false });
    expect((await client().run("providers", {})).data).toMatchObject({ ohmygame: { signedIn: true, enabled: false } });
    expect(piHasKey(home)).toBe(false);
    expect(ownModels(home, "claude")).toEqual([]);
    expect(ownModels(home, "codex")).toEqual([]);
    expect((await client().run("models", { media: "image" })).text).not.toContain("ohmygame/");
    expect((await client().run("gateway_status", {})).data).toMatchObject({
      agents: { pi: [], claude: [], codex: [] },
      media: { image: [], video: [], audio: [], "3d": [] },
    });

    await client().run("provider_enable", { provider: "ohmygame", enabled: true });
    expect(piHasKey(home)).toBe(true);
    expect(ownModels(home, "codex").map((model) => model.id)).toContain("ohmygame/gpt-5.1");
    expect((await client().run("models", { media: "image" })).text).toContain("ohmygame/gpt-image-1");
  });
});

describe("RelayCatalog races, conditional 304, health-only updates, and LAN safety", () => {
  test("conditional If-None-Match returns 304, and provider_fetch_models bypasses ETag without Stripe reconcile", async () => {
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), generateModule()] });
    for (let tries = 0; tries < 100 && !engine.catalog.get("ohmygame_image"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    // Conditional force refresh with unchanged catalog -> 304 Not Modified via `If-None-Match`.
    const hitsBefore304 = cloud.relay.catalogReads;
    const threeOhFourBefore = cloud.relay.catalog304s;
    const result304 = await relayCatalogFor(home)!.refresh({ force: true });
    expect(cloud.relay.catalogReads).toBe(hitsBefore304 + 1);
    expect(cloud.relay.catalog304s).toBe(threeOhFourBefore + 1);
    expect(result304.status).toBe("not_modified");
    expect((await client().run("gateway_status", {})).data).toMatchObject({ syncStatus: "not_modified" });

    // `provider_fetch_models --provider ohmygame --refresh` ignores ETag and NEVER calls Stripe reconcile!
    const fetched = await client().run("provider_fetch_models", { provider: "ohmygame", refresh: true });
    expect(cloud.reconcileCalls).toBe(0);
    expect(cloud.relay.catalog304s).toBe(threeOhFourBefore + 1);
    expect(fetched.data).toMatchObject({ status: "fresh", total: 3 });
  });

  test("304 Not Modified keeps models.dev enrichment non-blocking, respects the 60s negative cache on the same URL, and heals in the background", async () => {
    const deepseekId = "deepseek/deepseek-v4.1-flash-1214";
    cloud.relay.models = [
      {
        id: deepseekId,
        name: "DeepSeek V4.1 Flash",
        vendor: "DeepSeek",
        tags: [],
        modalities: { input: ["text"], output: ["text"] },
        endpoints: ["openai"],
        capabilities: {},
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
    ];

    const payload = JSON.stringify({
      deepseek: {
        models: {
          "deepseek-v4.1-flash-1214": {
            name: "DeepSeek V4.1 Flash",
            reasoning: true,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 128_000, output: 32_768 },
          },
        },
      },
    });
    let serverMode: "503" | "stall" | "200" = "503";
    let hits = 0;
    let releaseStall: (() => void) | undefined;
    const modelsDevServer = http.createServer((req, res) => {
      if (req.url !== "/models.json") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      hits += 1;
      if (serverMode === "503") {
        res.writeHead(503);
        res.end("down");
        return;
      }
      if (serverMode === "stall") {
        void new Promise<void>((resolve) => {
          releaseStall = resolve;
          req.on("close", resolve);
        }).then(() => {
          if (res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(payload);
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    });
    await new Promise<void>((resolve) => modelsDevServer.listen(0, "127.0.0.1", resolve));
    const port = (modelsDevServer.address() as { port: number }).port;

    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const prevModelsDevUrl = process.env.OMG_MODELS_DEV_URL;
    process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${port}/models.json`;
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok" });
    const events: EventType[] = [];
    let topologyCallbacks = 0;
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
      publish: (type) => events.push(type),
      onTopologyChanged: () => {
        topologyCallbacks += 1;
      },
    });

    try {
      // 1. Initial HTTP 200 sync while models.dev returns 503: catalog commits with ETag, no enrichment, negative cache recorded.
      const initial = await relayCatalog.refresh({ force: true });
      expect(initial.status).toBe("fresh");
      expect(hits).toBe(1);
      const diskAfter200 = readStoredRelayCatalog(home);
      expect(diskAfter200?.etag).toBeTruthy();
      expect(diskAfter200?.enrichment).toBeUndefined();
      const piModelsBefore = (piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string; reasoning?: boolean }[]) ?? [];
      expect(piModelsBefore.find((m) => m.id === deepseekId)?.reasoning).not.toBe(true);

      // 2. Before the 60s MODELS_DEV_RETRY_MS window expires, negative cache suppresses retries against the SAME URL.
      fakeNow += 30_000;
      serverMode = "200";
      const suppressed = await relayCatalog.refresh({ force: true });
      expect(suppressed.status).toBe("not_modified");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(hits).toBe(1);
      expect(readStoredRelayCatalog(home)?.enrichment).toBeUndefined();

      // 3. Past 60s, passive ensureFresh() hits 304 and returns promptly even when models.dev is stalled (never blocks 10s).
      events.length = 0;
      topologyCallbacks = 0;
      let catalogChanges = 0;
      catalog.onChange = () => {
        catalogChanges += 1;
      };
      fakeNow += 65_000;
      serverMode = "stall";
      const threeOhFourBefore = cloud.relay.catalog304s;
      const startedAt = performance.now();
      const fast304 = await relayCatalog.ensureFresh();
      const elapsedMs = performance.now() - startedAt;
      expect(cloud.relay.catalog304s).toBe(threeOhFourBefore + 1);
      expect(fast304.status).toBe("not_modified");
      expect(elapsedMs).toBeLessThan(1_000);
      await vi.waitFor(() => expect(hits).toBe(2));

      // Overlapping 304s while background enrichment is in flight are deduplicated and do not pile up extra requests.
      const overlapping = await relayCatalog.refresh({ force: true });
      expect(overlapping.status).toBe("not_modified");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(hits).toBe(2);

      // 4. When the SAME URL responds 200, background enrichment persists to disk, updates Pi, and emits topology + catalog events.
      releaseStall?.();
      await vi.waitFor(() => {
        expect(readStoredRelayCatalog(home)?.enrichment?.[deepseekId]).toMatchObject({
          reasoning: true,
          vision: false,
          contextWindow: 128_000,
          maxTokens: 32_768,
        });
      });
      await vi.waitFor(() => {
        const piModelsAfter =
          (piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number }[]) ?? [];
        expect(piModelsAfter.find((m) => m.id === deepseekId)).toMatchObject({
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 32_768,
        });
      });
      expect(events).toEqual(["relay.catalog.changed"]);
      expect(topologyCallbacks).toBe(1);
      expect(catalogChanges).toBe(0);
      expect(relayCatalog.snapshot().models.find((m) => m.id === deepseekId)?.capabilities.reasoning).toBe(true);

      // 5. Next passive 304 is a steady no-op once enrichment is persisted.
      events.length = 0;
      topologyCallbacks = 0;
      fakeNow += 65_000;
      const steady = await relayCatalog.ensureFresh();
      expect(steady.status).toBe("not_modified");
      expect(events).toEqual([]);
      expect(topologyCallbacks).toBe(0);
      expect(hits).toBe(2);
    } finally {
      releaseStall?.();
      relayCatalog.dispose();
      if (prevModelsDevUrl === undefined) delete process.env.OMG_MODELS_DEV_URL;
      else process.env.OMG_MODELS_DEV_URL = prevModelsDevUrl;
      modelsDevServer.closeAllConnections();
      await new Promise<void>((resolve) => modelsDevServer.close(() => resolve()));
    }
  });

  test("enrichment masked by explicit Relay capabilities persists enrichment without rewriting Pi or firing onTopologyChanged", async () => {
    const maskedId = "acme/masked-chat-1";
    cloud.relay.models = [
      {
        id: maskedId,
        name: "Masked Chat 1",
        vendor: "Acme",
        tags: [],
        modalities: { input: ["text", "image"], output: ["text"] },
        endpoints: ["openai"],
        // Missing only `max_output_tokens`, so models.dev is queried, while every field models.dev returns is masked by Relay.
        capabilities: { reasoning: false, vision: true, context_length: 64_000 },
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
    ];

    let serverMode: "503" | "200" = "503";
    const modelsDevServer = http.createServer((req, res) => {
      if (req.url !== "/models.json") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (serverMode === "503") {
        res.writeHead(503);
        res.end("down");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          acme: {
            models: {
              "masked-chat-1": {
                name: "Alt Name",
                reasoning: true,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 128_000 },
              },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => modelsDevServer.listen(0, "127.0.0.1", resolve));
    const port = (modelsDevServer.address() as { port: number }).port;

    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const prevModelsDevUrl = process.env.OMG_MODELS_DEV_URL;
    process.env.OMG_MODELS_DEV_URL = `http://127.0.0.1:${port}/models.json`;
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok" });
    const events: EventType[] = [];
    let topologyCallbacks = 0;
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
      publish: (type) => events.push(type),
      onTopologyChanged: () => {
        topologyCallbacks += 1;
      },
    });

    try {
      await relayCatalog.refresh({ force: true });
      const piModelsFile = path.join(home, "pi", "models.json");
      const piContentBefore = readFileSync(piModelsFile, "utf8");
      const piMtimeBefore = statSync(piModelsFile).mtimeMs;

      events.length = 0;
      topologyCallbacks = 0;
      fakeNow += 65_000;
      serverMode = "200";
      const res304 = await relayCatalog.ensureFresh();
      expect(res304.status).toBe("not_modified");

      await vi.waitFor(() => {
        expect(readStoredRelayCatalog(home)?.enrichment?.[maskedId]).toMatchObject({
          name: "Alt Name",
          reasoning: true,
          vision: false,
          contextWindow: 128_000,
        });
      });
      // Give any accidental projection callback a tick to run, then verify Pi and topology were untouched.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(events).toEqual([]);
      expect(topologyCallbacks).toBe(0);
      expect(readFileSync(piModelsFile, "utf8")).toBe(piContentBefore);
      expect(statSync(piModelsFile).mtimeMs).toBe(piMtimeBefore);
      const piModels =
        (piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string; reasoning?: boolean; input?: string[]; contextWindow?: number }[]) ?? [];
      expect(piModels.find((m) => m.id === maskedId)).toMatchObject({
        reasoning: false,
        input: ["text", "image"],
        contextWindow: 64_000,
      });
    } finally {
      relayCatalog.dispose();
      if (prevModelsDevUrl === undefined) delete process.env.OMG_MODELS_DEV_URL;
      else process.env.OMG_MODELS_DEV_URL = prevModelsDevUrl;
      modelsDevServer.closeAllConnections();
      await new Promise<void>((resolve) => modelsDevServer.close(() => resolve()));
    }
  });

  test("local pi/models.json corruption preserves relay-catalog.json and entitlements across commit and 304, and recovers once readable", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok" });
    const events: EventType[] = [];
    let topologyCallbacks = 0;
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
      publish: (type) => events.push(type),
      onTopologyChanged: () => {
        topologyCallbacks += 1;
      },
    });

    try {
      const piModelsFile = path.join(home, "pi", "models.json");
      mkdirSync(path.dirname(piModelsFile), { recursive: true });
      writeFileSync(piModelsFile, "{not valid json");

      // Initial 200 commit fails locally on setPiProvider() -> must NOT delete relay-catalog.json or wipe entitlements.
      const failed200 = await relayCatalog.refresh({ force: true });
      expect(failed200.status).toBe("stale");
      expect(failed200.total).toBe(3);
      expect(failed200.error).toContain("can't be read");
      expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(true);
      expect(readStoredRelayCatalog(home)?.models.map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);
      expect(relayCatalog.entitledModels().map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);
      expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();

      // Subsequent 304 while still corrupt also preserves relay-catalog.json and entitlements.
      const threeOhFourBefore = cloud.relay.catalog304s;
      const failed304 = await relayCatalog.refresh({ force: true });
      expect(cloud.relay.catalog304s).toBe(threeOhFourBefore + 1);
      expect(failed304.status).toBe("stale");
      expect(failed304.total).toBe(3);
      expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(true);
      expect(relayCatalog.entitledModels()).toHaveLength(3);

      // Once pi/models.json is readable again, the next 304 retries Pi projection and recovers cleanly.
      writeFileSync(piModelsFile, "{}\n");
      const recovered = await relayCatalog.refresh({ force: true });
      expect(recovered.status).toBe("not_modified");
      expect(piProvider(home, OHMYGAME_PROVIDER)).toMatchObject({
        name: "OhMyGame",
        baseUrl: "http://127.0.0.1:4321/gateway/v1",
      });
      expect(catalog.get("ohmygame_image")).toBeDefined();

      // Post-success corruption during a model-adding 200 also preserves the new catalog and recovers on the next 304.
      writeFileSync(piModelsFile, "{still corrupt");
      cloud.relay.catalogRevision = "rev-after-corrupt";
      cloud.relay.models = [
        ...RELAY_MODELS,
        {
          id: "deepseek-v3",
          name: "DeepSeek V3",
          vendor: "DeepSeek",
          tags: [],
          modalities: { input: ["text"], output: ["text"] },
          endpoints: ["openai"],
          capabilities: { context_length: 128_000, max_output_tokens: 16_384, vision: false, reasoning: false },
          billing_type: "plan_quota",
          routable: true,
          health: "operational",
          entitled: true,
          active_multiplier: 0.5,
          upgrade_plans: [],
        },
      ];
      const failedUpdate = await relayCatalog.refresh({ force: true });
      expect(failedUpdate.status).toBe("stale");
      expect(failedUpdate.total).toBe(4);
      expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(true);
      expect(readStoredRelayCatalog(home)?.models.map((m) => m.id)).toContain("deepseek-v3");

      events.length = 0;
      topologyCallbacks = 0;
      writeFileSync(piModelsFile, "{}\n");
      const recoveredUpdate = await relayCatalog.refresh({ force: true });
      expect(recoveredUpdate.status).toBe("not_modified");
      const piIds = ((piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string }[]) ?? []).map((m) => m.id);
      expect(piIds).toContain("deepseek-v3");
      expect(events).toEqual(["relay.catalog.changed"]);
      expect(topologyCallbacks).toBe(1);

      // Media-only removal interrupted by corrupt `pi/models.json` leaves Pi spec unchanged, so 304 recovery must
      // still detect `topologyPending`, remove the stale media entry, and emit `relay.catalog.changed`.
      writeFileSync(piModelsFile, "{corrupt during media removal");
      cloud.relay.catalogRevision = "rev-media-removed";
      cloud.relay.models = cloud.relay.models.filter((m) => !m.modalities.output.includes("image"));
      const failedMediaRemoval = await relayCatalog.refresh({ force: true });
      expect(failedMediaRemoval.status).toBe("stale");
      expect(catalog.get("ohmygame_image")).toBeDefined();

      events.length = 0;
      topologyCallbacks = 0;
      writeFileSync(piModelsFile, "{}\n");
      const recoveredMediaRemoval = await relayCatalog.refresh({ force: true });
      expect(recoveredMediaRemoval.status).toBe("not_modified");
      expect(catalog.get("ohmygame_image")).toBeUndefined();
      expect(events).toEqual(["relay.catalog.changed"]);
      expect(topologyCallbacks).toBe(1);

      // Subsequent 304 after topology is caught up is a quiet no-op.
      events.length = 0;
      topologyCallbacks = 0;
      const steady = await relayCatalog.refresh({ force: true });
      expect(steady.status).toBe("not_modified");
      expect(events).toEqual([]);
      expect(topologyCallbacks).toBe(0);

      // Re-add media, then corrupt `pi/models.json` before `forget()` (sign-out / account switch): media entries
      // and notifications must still clear cleanly without throwing.
      cloud.relay.catalogRevision = "rev-media-restored";
      cloud.relay.models = [...RELAY_MODELS];
      await relayCatalog.refresh({ force: true });
      expect(catalog.get("ohmygame_image")).toBeDefined();
      writeFileSync(piModelsFile, "{corrupt during forget");
      events.length = 0;
      topologyCallbacks = 0;
      expect(() => relayCatalog.forget()).not.toThrow();
      expect(catalog.get("ohmygame_image")).toBeUndefined();
      expect(events).toEqual(["relay.catalog.changed"]);
      expect(topologyCallbacks).toBe(1);
    } finally {
      relayCatalog.dispose();
    }
  });

  test("concurrent 200 without an ETag invalidates an in-flight 304 even when the 304 has a higher syncSeq", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let releaseSlow200: (() => void) | undefined;
    let releaseSlow304: (() => void) | undefined;
    let call = 0;
    const racedFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/api/v1/me/catalog")) {
        const idx = ++call;
        if (idx === 1) {
          return new Response(
            JSON.stringify({
              data: {
                catalog_revision: "rev-1",
                health_revision: "h-1",
                entitlement_revision: 1,
                current_plan_key: "plus",
                models: [RELAY_MODELS[0]!],
              },
            }),
            { status: 200, headers: { "content-type": "application/json", etag: 'W/"v1"' } },
          );
        }
        if (idx === 2) {
          await new Promise<void>((resolve) => {
            releaseSlow200 = resolve;
          });
          // Concurrent 200 commits a newer catalog WITHOUT an ETag header.
          return new Response(
            JSON.stringify({
              data: {
                catalog_revision: "rev-2",
                health_revision: "h-2",
                entitlement_revision: 2,
                current_plan_key: "pro",
                models: RELAY_MODELS,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        await new Promise<void>((resolve) => {
          releaseSlow304 = resolve;
        });
        return new Response(null, { status: 304, headers: { etag: 'W/"v1"' } });
      }
      return fetch(input, init);
    };

    const cloudClient = new CloudClient({ config, account, fetch: racedFetch });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok", fetch: racedFetch });
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
    });

    try {
      await relayCatalog.refresh({ force: true, ignoreEtag: true });
      expect(readStoredRelayCatalog(home)?.etag).toBe('W/"v1"');

      // seq 2: 200 without ETag; seq 3: 304 carrying the old ETag `W/"v1"`.
      const slow200 = relayCatalog.refresh({ force: true, ignoreEtag: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const slow304 = relayCatalog.refresh({ force: true });
      await new Promise((resolve) => setTimeout(resolve, 20));

      releaseSlow200?.();
      const committed200 = await slow200;
      expect(committed200.status).toBe("fresh");
      expect(committed200.revision).toBe("rev-2");
      expect(readStoredRelayCatalog(home)?.etag).toBeUndefined();

      // Releasing seq 3 (304) must be rejected as stale even though seq 3 >= commitSeq 2, and must NOT restore W/"v1".
      releaseSlow304?.();
      const stale304 = await slow304;
      expect(stale304.status).toBe("stale");
      expect(relayCatalog.snapshot().revision).toBe("rev-2");
      expect(readStoredRelayCatalog(home)?.etag).toBeUndefined();
      expect(relayCatalog.models().map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);
    } finally {
      releaseSlow200?.();
      releaseSlow304?.();
      relayCatalog.dispose();
    }
  });

  test("monotonic syncSeq prevents slow earlier refresh from overwriting a newer fast refresh", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    const racedFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/api/v1/me/catalog")) {
        const callIndex = ++calls;
        if (callIndex === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return new Response(
            JSON.stringify({
              data: {
                catalog_revision: "rev-old",
                health_revision: "h-old",
                entitlement_revision: 1,
                current_plan_key: "plus",
                models: [RELAY_MODELS[0]!],
              },
            }),
            { status: 200, headers: { "content-type": "application/json", etag: 'W/"old"' } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              catalog_revision: "rev-new",
              health_revision: "h-new",
              entitlement_revision: 2,
              current_plan_key: "pro",
              models: RELAY_MODELS,
            },
          }),
          { status: 200, headers: { "content-type": "application/json", etag: 'W/"new"' } },
        );
      }
      return fetch(input, init);
    };

    const cloudClient = new CloudClient({ config, account, fetch: racedFetch });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok", fetch: racedFetch });
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
    });

    const slowFirst = relayCatalog.refresh({ force: true, ignoreEtag: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const fastSecond = await relayCatalog.refresh({ force: true, ignoreEtag: true });
    expect(fastSecond.revision).toBe("rev-new");
    expect(relayCatalog.models().map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);

    // Release slow first response: its syncSeq < commitSeq so it MUST NOT overwrite rev-new!
    releaseFirst?.();
    await slowFirst;
    expect(relayCatalog.snapshot().revision).toBe("rev-new");
    expect(relayCatalog.models().map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);
    relayCatalog.dispose();
  });

  test("health-only catalog update emits relay.health.changed without rewriting Pi or emitting providers.changed/catalog.changed", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok" });
    const events: EventType[] = [];
    let topologyCallbacks = 0;
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
      publish: (type) => events.push(type),
      onTopologyChanged: () => {
        topologyCallbacks += 1;
      },
    });

    try {
      await relayCatalog.refresh({ force: true });
      expect(events).toContain("relay.catalog.changed");
      expect(topologyCallbacks).toBe(1);
      const piModelsFile = path.join(home, "pi", "models.json");
      const piContentBefore = readFileSync(piModelsFile, "utf8");
      const piMtimeBefore = statSync(piModelsFile).mtimeMs;

      // Now change ONLY health (`operational` -> `degraded`) and `healthRevision`.
      events.length = 0;
      let catalogChanges = 0;
      catalog.onChange = () => {
        catalogChanges += 1;
      };
      cloud.relay.healthRevision = "health-rev-2";
      cloud.relay.models = RELAY_MODELS.map((model) => (model.id === "gpt-5.1" ? { ...model, health: "degraded" as const } : model));
      const result = await relayCatalog.refresh({ force: true });
      expect(result.status).toBe("fresh");
      expect(events).toEqual(["relay.health.changed"]);
      expect(catalogChanges).toBe(0);
      expect(topologyCallbacks).toBe(1);
      expect(readFileSync(piModelsFile, "utf8")).toBe(piContentBefore);
      expect(statSync(piModelsFile).mtimeMs).toBe(piMtimeBefore);
      expect(relayCatalog.modelsForAgent("codex")[0]?.health).toBe("degraded");
    } finally {
      relayCatalog.dispose();
    }
  });

  test("forget() discards in-flight syncs and clears persisted files; transient 503 keeps state while 401/403 clears it", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    let mode: "ok" | "gate" | "503" | "403" | "401" = "gate";
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const flakyFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/api/v1/me/catalog")) {
        if (mode === "gate") await gate;
        if (mode === "503" || mode === "403" || mode === "401") {
          return new Response(JSON.stringify({ error: { code: `err_${mode}`, message: mode } }), {
            status: Number(mode),
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fetch(input, init);
    };

    const cloudClient = new CloudClient({ config, account, fetch: flakyFetch });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok", fetch: flakyFetch });
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
    });

    // Mid-flight forget() discards in-flight sync.
    const inFlight = relayCatalog.refresh({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    account.setUser(undefined);
    credentials.forget();
    relayCatalog.forget();
    releaseGate?.();
    await inFlight;
    expect(existsSync(path.join(home, "relay.json"))).toBe(false);
    expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(false);
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(catalog.get("ohmygame_image")).toBeUndefined();

    // Sign back in and sync cleanly.
    account.setUser(FAKE_USER.id);
    mode = "ok";
    expect((await relayCatalog.refresh({ force: true })).status).toBe("fresh");
    expect(catalog.get("ohmygame_image")).toBeDefined();
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeDefined();

    // Transient 503 preserves entries and returns status: "stale".
    mode = "503";
    const stale = await relayCatalog.refresh({ force: true, ignoreEtag: true });
    expect(stale.status).toBe("stale");
    expect(catalog.get("ohmygame_image")).toBeDefined();
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeDefined();

    // Non-retryable 403 clears entries and persisted catalog.
    mode = "403";
    const denied = await relayCatalog.refresh({ force: true, ignoreEtag: true });
    expect(denied.status).toBe("failed");
    expect(catalog.get("ohmygame_image")).toBeUndefined();
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(existsSync(path.join(home, "relay-catalog.json"))).toBe(false);

    // Restore, then verify 401 also clears.
    mode = "ok";
    await relayCatalog.refresh({ force: true, ignoreEtag: true });
    expect(catalog.get("ohmygame_image")).toBeDefined();
    mode = "401";
    await relayCatalog.refresh({ force: true, ignoreEtag: true });
    expect(catalog.get("ohmygame_image")).toBeUndefined();
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    relayCatalog.dispose();
  });

  test("staggered 401 retries reuse an already-rotated relay key; LAN checkout/billing never open host browser; relayError parses Retry-After", async () => {
    expect(parseRetryAfterMs("12")).toBe(12_000);
    const err402 = relayError(402, { error: { code: "insufficient_user_quota", message: "Quota empty" } }, "https://account.ohmygame.ai");
    expect(err402.code).toBe("failed");
    expect(err402.reason).toBe("insufficient_user_quota");
    expect(err402.retryable).toBe(false);
    expect(err402.next).toBe("https://account.ohmygame.ai/billing");

    const err429 = relayError(429, { error: { code: "rate_limited", message: "Slow down" } }, "https://account.ohmygame.ai", "7");
    expect(err429.code).toBe("unavailable");
    expect(err429.reason).toBe("rate_limited");
    expect(err429.retryable).toBe(true);
    expect(err429.message).toContain("7s");

    // A flat upstream body, without the `error` object.
    const err422 = relayError(422, { message: "Model group unavailable", type: "gateway_error", code: "gateway_model_group_unavailable" });
    expect(err422).toMatchObject({ code: "unavailable", reason: "gateway_model_group_unavailable", retryable: true });

    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const credentials = new RelayCredentials({ home, cloud: cloudClient });
    const first = await credentials.get();
    expect(first.apiKey).toBe("sk-relay-1");
    expect(cloud.relay.credentials).toBe(1);

    cloud.relay.key = "sk-relay-2";
    const rotated = await credentials.get(undefined, first.apiKey);
    expect(rotated.apiKey).toBe("sk-relay-2");
    expect(cloud.relay.credentials).toBe(2);

    const reused = await credentials.get(undefined, first.apiKey);
    expect(reused.apiKey).toBe("sk-relay-2");
    expect(cloud.relay.credentials).toBe(2);

    // LAN checkout/billing must never launch host browser.
    const accountState = new AccountState({ cloud: cloudClient });
    const catalog = new EntryCatalog("0.0.0-test");
    const gateway = new Gateway({ home, cloud: cloudClient, credentials, token: "tok" });
    const relayCatalog = new RelayCatalog({
      home,
      cloud: cloudClient,
      catalog,
      gateway,
      engineUrl: () => "http://127.0.0.1:4321",
    });
    const openedUrls: string[] = [];
    const entries = gatewayEntries({
      cloud: cloudClient,
      accountState,
      relayCatalog,
      openBrowser: (target) => {
        openedUrls.push(target);
        return true;
      },
    });
    const checkout = entries.find((entry) => entry.descriptor.name === "account_checkout")!;
    const billing = entries.find((entry) => entry.descriptor.name === "account_billing")!;
    try {
      const remoteCheckout = await checkout.run({ plan: "plus", browser: true }, { home, signal: new AbortController().signal, progress: () => {}, lan: true });
      const remoteBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {}, lan: true });
      expect(openedUrls).toEqual([]);
      expect(remoteCheckout.data).toMatchObject({ opened: false, url: "https://checkout.stripe.com/c/pay/cs_test_plus" });
      expect(remoteBilling.data).toMatchObject({ opened: false, url: "https://billing.stripe.com/p/session/bps_test_123" });

      const suppressedCheckout = await checkout.run({ plan: "plus", browser: true }, { home, signal: new AbortController().signal, progress: () => {}, noBrowser: true });
      const suppressedBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {}, noBrowser: true });
      expect(openedUrls).toEqual([]);
      expect(suppressedCheckout.data).toMatchObject({ opened: false });
      expect(suppressedBilling.data).toMatchObject({ opened: false });

      // Local `opened: true` opens the browser and omits the raw sensitive Stripe URL from text & data.
      const prevNoBrowser = process.env.OMG_NO_BROWSER;
      delete process.env.OMG_NO_BROWSER;
      try {
        const localCheckout = await checkout.run({ plan: "plus", browser: true }, { home, signal: new AbortController().signal, progress: () => {} });
        const localBilling = await billing.run({ browser: true }, { home, signal: new AbortController().signal, progress: () => {} });
        expect(openedUrls).toHaveLength(2);
        expect(localCheckout.data).toEqual({ checkout_id: "chk_test_plus", session_id: "cs_test_plus", opened: true });
        expect(JSON.stringify(localCheckout.data)).not.toContain("stripe.com");
        expect(localCheckout.text).not.toContain("stripe.com");
        expect(localBilling.data).toEqual({ opened: true });
        expect(localBilling.text).not.toContain("stripe.com");
      } finally {
        if (prevNoBrowser !== undefined) process.env.OMG_NO_BROWSER = prevNoBrowser;
      }
    } finally {
      accountState.stopActivationPolling();
      relayCatalog.dispose();
    }
  });

  test("regression: cross-account 401 abort, redirect manual non-leak, async video protocol, AccountState seq & polling cap, and stale 304 non-regression", async () => {
    // 1. Cross-account 401 retry aborts instead of retrying with the newly signed-in account's token.
    let activeUser = "user-a";
    const sentTokens: string[] = [];
    const switchingAccount = {
      user: () => ({ id: activeUser, name: activeUser }),
      accessToken: async () => `tok-${activeUser}`,
    };
    await expect(
      fetchWithTokenRetry(switchingAccount, async (tok) => {
        sentTokens.push(tok);
        activeUser = "user-b";
        return new Response("unauthorized", { status: 401 });
      }),
    ).rejects.toMatchObject({ code: "auth_required" });
    expect(sentTokens).toEqual(["tok-user-a"]);

    // 2. Gateway passes `redirect: "manual"` so cross-origin 302 from relay never leaks the relay API key.
    let seenRedirectMode: string | undefined;
    const redirectFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.includes("/relay/v1/chat/completions")) {
        seenRedirectMode = init?.redirect;
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      return fetch(input, init);
    };
    signIn();
    engine = await startEngine({ home, modules: [], fetch: redirectFetch });
    const redir = await fetch(`${engine.url}/gateway/v1/chat/completions`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] }),
    });
    expect(seenRedirectMode).toBe("manual");
    expect(redir.status).toBe(302);
    await engine.close();
    engine = undefined;

    // 3. Async `ohmygame_video` submits POST /v1/videos (with reference image), polls GET /v1/videos/:id, and downloads /content.
    cloud.relay.models = [
      ...RELAY_MODELS,
      {
        id: "veo-3",
        name: "Veo 3",
        vendor: "Google",
        tags: [],
        modalities: { input: ["text", "image"], output: ["video"] },
        endpoints: ["openai-video"],
        capabilities: { aspect_ratios: ["16:9"], resolutions: ["720p"], durations: [4] },
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 2,
        upgrade_plans: [],
      },
    ];
    const gameRoot = path.join(home, "vid-game");
    mkdirSync(gameRoot, { recursive: true });
    writeFileSync(path.join(gameRoot, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(gameRoot, "frame.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), canvasModule(), generateModule()] });
    await client().run("gateway_status", { refresh: true });
    for (let tries = 0; tries < 100 && !engine.catalog.get("ohmygame_video"); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: gameRoot });
    const videoRes = await inGame.run("gen_video", { prompt: "ocean waves", images: ["frame.png"], aspectRatio: "16:9", seconds: 4 }, { yes: true });
    const mp4File = (videoRes as { files?: string[] }).files?.[0] ?? "";
    expect(mp4File).toMatch(/\.mp4$/);
    expect(readFileSync(mp4File).toString("utf8")).toBe("ftypmp42testvideo");
    expect(cloud.relay.seen.map((s) => `${s.method} ${s.path}`)).toEqual(
      expect.arrayContaining(["POST /videos", "GET /videos/vid_test_1", "GET /videos/vid_test_1/content"]),
    );
    await engine.close();
    engine = undefined;

    // 4. AccountState monotonic billing seq guard prevents slow earlier read from overwriting a newer applyChange, and startActivationPolling is idempotent.
    const config = new Config(home);
    const acc = makeAccount(FAKE_USER.id);
    let releaseSlowBilling: (() => void) | undefined;
    let billingCall = 0;
    const seqFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/api/v1/me/billing") && init?.method !== "PUT") {
        if (++billingCall === 1) {
          await new Promise<void>((resolve) => {
            releaseSlowBilling = resolve;
          });
          return new Response(JSON.stringify({ data: { ...cloud.billing, current: { ...cloud.billing.current!, plan_key: "plus", plan_name: "Plus" } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fetch(input, init);
    };
    const seqCloud = new CloudClient({ config, account: acc, fetch: seqFetch });
    const seqState = new AccountState({ cloud: seqCloud });
    try {
      const slowRead = seqState.getBilling({ fresh: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await seqState.applyChange("pro", { quoteToken: "qt_plus_to_pro" });
      expect(seqState.cachedBilling()?.current?.plan_key).toBe("pro");
      releaseSlowBilling?.();
      await slowRead;
      expect(seqState.cachedBilling()?.current?.plan_key).toBe("pro");
      // Repeated startActivationPolling calls remain idempotent and cleanly stoppable.
      seqState.startActivationPolling();
      seqState.startActivationPolling();
    } finally {
      seqState.stopActivationPolling();
    }

    // 4b. Correlated checkout settlement on already-active prepaid renewal + boundary-aware cache expiry.
    let staleCount = 0;
    let quotaFetchCount = 0;
    let billingFetchCount = 0;
    const soonEndIso = new Date(Date.now() + 80).toISOString();
    const prepaidCloud = new CloudClient({
      config,
      account: acc,
      fetch: async (input, init) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target.endsWith("/api/v1/billing/checkout")) {
          return new Response(
            JSON.stringify({
              data: {
                checkout_id: "chk_prepaid_renew_1",
                order_id: "ord_prepaid_renew_1",
                session_id: "cs_prepaid_renew_1",
                url: "https://checkout.stripe.com/c/pay/cs_prepaid_renew_1",
                action: { type: "redirect", url: "https://checkout.stripe.com/c/pay/cs_prepaid_renew_1" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target.endsWith("/api/v1/me/quotas") || target.includes("/api/v1/me/quotas?")) {
          quotaFetchCount += 1;
          return new Response(JSON.stringify({ data: cloud.quotas }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (target.endsWith("/api/v1/me/billing")) {
          billingFetchCount += 1;
          return new Response(
            JSON.stringify({
              data: {
                ...cloud.billing,
                current: {
                  ...cloud.billing.current!,
                  managed_by: "prepaid",
                  queued_cycles: 0,
                  period: { started_at: "2026-12-01T00:00:00Z", current_cycle_ends_at: soonEndIso, ends_at: soonEndIso, renews_at: null },
                },
                fulfillment: { state: "synced", desired_revision: 4, applied_revision: 4, since: null },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target.endsWith("/api/v1/billing/reconcile")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { checkout_id?: string };
          expect(body.checkout_id).toBe("chk_prepaid_renew_1");
          const settled = staleCount === 0 && quotaFetchCount === 0;
          return new Response(
            JSON.stringify({
              data: {
                ...cloud.billing,
                current: {
                  ...cloud.billing.current!,
                  managed_by: "prepaid",
                  queued_cycles: settled ? 1 : 0,
                  period: { started_at: "2026-12-01T00:00:00Z", current_cycle_ends_at: soonEndIso, ends_at: "2027-02-01T00:00:00Z", renews_at: null },
                },
                fulfillment: { state: "synced", desired_revision: 5, applied_revision: 5, since: null },
                checkout: {
                  id: "chk_prepaid_renew_1",
                  order_id: "ord_prepaid_renew_1",
                  intent: "renew",
                  billing_mode: "prepaid",
                  payment_method: "alipay",
                  plan_key: "plus",
                  state: "fulfilled",
                  fulfilled_revision: 5,
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return fetch(input, init);
      },
    });
    const prepaidState = new AccountState({ cloud: prepaidCloud, onCatalogStale: () => { staleCount += 1; } });
    try {
      await prepaidState.checkout({ plan_key: "plus", intent: "renew", billing_mode: "prepaid", payment_method: "alipay" });
      // An active billing read without matching fulfilled checkout must NOT prematurely trigger quota refresh / settle.
      await prepaidState.getBilling({ fresh: true });
      expect(quotaFetchCount).toBe(0);
      // Bare reconcile() automatically correlates the pending checkout_id and settles when fulfilled + applied_revision >= 5.
      await prepaidState.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(quotaFetchCount).toBe(1);
      expect(staleCount).toBeGreaterThanOrEqual(1);
      // Boundary-aware cache expiry: once `current_cycle_ends_at` passes, getBilling() fetches fresh without waiting 60s TTL.
      const beforeBoundaryReads = billingFetchCount;
      await prepaidState.getBilling({ fresh: true });
      expect(billingFetchCount).toBe(beforeBoundaryReads + 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await prepaidState.getBilling();
      expect(billingFetchCount).toBe(beforeBoundaryReads + 2);
    } finally {
      prepaidState.stopActivationPolling();
    }

    // 4c. Untrusted pending_checkout.url in billing responses is stripped by CloudClient.
    const untrustedCloud = new CloudClient({
      config,
      account: acc,
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: {
              ...cloud.billing,
              pending_checkout: {
                id: "chk_evil",
                intent: "subscribe",
                billing_mode: "prepaid",
                payment_method: "alipay",
                plan_key: "plus",
                plan_name: "Plus",
                state: "open",
                url: "https://evil.example/phish",
                expires_at: "2027-02-01T00:00:00Z",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const sanitized = await untrustedCloud.billing();
    expect(sanitized.pending_checkout?.id).toBe("chk_evil");
    expect(sanitized.pending_checkout?.url).toBeUndefined();

    // 5. Stale 304 Not Modified never regresses a newer concurrent 200 snapshot.
    let releaseSlow304: (() => void) | undefined;
    let catCall = 0;
    const stale304Fetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.endsWith("/api/v1/me/catalog")) {
        const idx = ++catCall;
        if (idx === 1) {
          return new Response(
            JSON.stringify({ data: { catalog_revision: "rev-1", health_revision: "h-1", entitlement_revision: 1, current_plan_key: "plus", models: [RELAY_MODELS[0]!] } }),
            { status: 200, headers: { "content-type": "application/json", etag: 'W/"v1"' } },
          );
        }
        if (idx === 2) {
          await new Promise<void>((resolve) => {
            releaseSlow304 = resolve;
          });
          return new Response(null, { status: 304, headers: { etag: 'W/"v1"' } });
        }
        return new Response(
          JSON.stringify({ data: { catalog_revision: "rev-2", health_revision: "h-2", entitlement_revision: 2, current_plan_key: "pro", models: RELAY_MODELS } }),
          { status: 200, headers: { "content-type": "application/json", etag: 'W/"v2"' } },
        );
      }
      return fetch(input, init);
    };
    const catCloud = new CloudClient({ config, account: acc, fetch: stale304Fetch });
    const catCreds = new RelayCredentials({ home, cloud: catCloud });
    const catEntries = new EntryCatalog("0.0.0-test");
    const catGateway = new Gateway({ home, cloud: catCloud, credentials: catCreds, token: "tok", fetch: stale304Fetch });
    const catRelay = new RelayCatalog({ home, cloud: catCloud, catalog: catEntries, gateway: catGateway, engineUrl: () => "http://127.0.0.1:4321" });
    try {
      await catRelay.refresh({ force: true, ignoreEtag: true });
      expect(catRelay.snapshot().revision).toBe("rev-1");
      const slow304 = catRelay.refresh({ force: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const fast200 = await catRelay.refresh({ force: true, ignoreEtag: true });
      expect(fast200.revision).toBe("rev-2");
      releaseSlow304?.();
      const staleResult = await slow304;
      expect(staleResult.status).toBe("stale");
      expect(catRelay.snapshot().revision).toBe("rev-2");
      expect(catRelay.models().map((m) => m.id)).toEqual(["gpt-5.1", "claude-sonnet-4-5", "gpt-image-1"]);
    } finally {
      catRelay.dispose();
    }
  });

  test("piWireApiForModel picks openai-completions for DeepSeek/Qwen with [openai, anthropic] while still projecting to Claude Code", () => {
    const base = {
      tags: [],
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { context_length: 128_000, max_output_tokens: 8192 },
      billing_type: "plan_quota" as const,
      routable: true,
      health: "operational" as const,
      entitled: true,
      active_multiplier: 0.5,
      upgrade_plans: [],
    };
    const models: RelayModel[] = [
      { ...base, id: "deepseek-chat", name: "DeepSeek V3", vendor: "DeepSeek", endpoints: ["openai", "anthropic"] },
      { ...base, id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", vendor: "Qwen", endpoints: ["openai", "anthropic"] },
      { ...base, id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", vendor: "Anthropic", endpoints: ["openai", "anthropic"] },
      { ...base, id: "gpt-5.1", name: "GPT-5.1", vendor: "OpenAI", endpoints: ["openai", "openai-response"] },
      { ...base, id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", vendor: "Google", endpoints: ["openai", "gemini"] },
    ];

    expect(piWireApiForModel(models[0]!)).toBe("openai-completions");
    expect(piWireApiForModel(models[1]!)).toBe("openai-completions");
    expect(piWireApiForModel(models[2]!)).toBe("anthropic-messages");
    expect(piWireApiForModel(models[3]!)).toBe("openai-responses");
    expect(piWireApiForModel(models[4]!)).toBe("google-generative-ai");

    const pi = projectPiProvider(models, "http://127.0.0.1:4321");
    const piModels = (pi?.models as { id: string; api?: string; baseUrl?: string }[] | undefined) ?? [];
    // Provider default api is `openai-completions`, so DeepSeek & Qwen omit per-model api override while Claude/GPT/Gemini set theirs.
    expect(piModels.find((m) => m.id === "deepseek-chat")?.api).toBeUndefined();
    expect(piModels.find((m) => m.id === "qwen3-coder-plus")?.api).toBeUndefined();
    expect(piModels.find((m) => m.id === "claude-sonnet-4-5")?.api).toBe("anthropic-messages");
    expect(piModels.find((m) => m.id === "gpt-5.1")?.api).toBe("openai-responses");
    expect(piModels.find((m) => m.id === "gemini-2.5-pro")?.api).toBe("google-generative-ai");

    // DeepSeek and Qwen still appear in Claude Code because they advertise `"anthropic"`.
    const claudeIds = projectModelsForAgent(models, "claude").map((m) => m.id);
    expect(claudeIds).toContain("ohmygame/deepseek-chat");
    expect(claudeIds).toContain("ohmygame/qwen3-coder-plus");
    expect(claudeIds).toContain("ohmygame/claude-sonnet-4-5");
  });

  test("Pi ohmygame/* models overlay live RelayCatalog metadata and reflect health-only updates without respawning Pi", async () => {
    signIn();
    let piModelCalls = 0;
    const fakePiDriver = {
      title: "OhMyGame",
      providerKeys: true,
      installed: () => true,
      async models() {
        piModelCalls += 1;
        return [
          { id: "ohmygame/gpt-5.1", title: "GPT-5.1", description: "ohmygame" },
          { id: "openai/gpt-4o", title: "GPT-4o", description: "openai" },
        ];
      },
      start() {
        throw new Error("not used");
      },
    };
    engine = await startEngine({
      home,
      modules: [providersModule(), chatModule({ drivers: { pi: fakePiDriver } })],
    });
    await client().run("gateway_status", { refresh: true });

    const first = (await client().run("chat_models", { agent: "pi" })).data as { models: { id: string; multiplier?: number; health?: string; routable?: boolean; vendor?: string }[] };
    expect(piModelCalls).toBe(1);
    const firstOwn = first.models.find((m) => m.id === "ohmygame/gpt-5.1");
    expect(firstOwn).toMatchObject({ multiplier: 1, health: "operational", routable: true, vendor: "OpenAI" });

    // Health-only catalog change updates overlaid health & routable immediately without re-invoking Pi's `models()`.
    cloud.relay.healthRevision = "health-rev-overlay-2";
    cloud.relay.models = RELAY_MODELS.map((m) => (m.id === "gpt-5.1" ? { ...m, health: "degraded" as const, routable: false } : m));
    await client().run("gateway_status", { refresh: true });

    const second = (await client().run("chat_models", { agent: "pi" })).data as { models: { id: string; multiplier?: number; health?: string; routable?: boolean; vendor?: string }[] };
    expect(piModelCalls).toBe(1);
    const secondOwn = second.models.find((m) => m.id === "ohmygame/gpt-5.1");
    expect(secondOwn).toMatchObject({ multiplier: 1, health: "degraded", routable: false, vendor: "OpenAI" });
  });

  test("generate choose() classifies signed-out ohmygame/* as auth_required and missing catalog model while subscribed as model_not_found", async () => {
    const gameRoot = path.join(home, "err-game");
    mkdirSync(gameRoot, { recursive: true });
    writeFileSync(path.join(gameRoot, "ohmygame.json"), "{}\n");

    // Signed out -> auth_required / authentication_required pointing to `omg account login`.
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), canvasModule(), generateModule()] });
    const inGame = new EngineClient({ url: engine.url, token: engine.token, cwd: gameRoot });
    await expect(inGame.run("gen_image", { prompt: "knight", model: "ohmygame/gpt-image-1" }, { yes: true })).rejects.toMatchObject({
      body: { code: "auth_required", reason: "authentication_required", next: "omg account login" },
    });
    await engine.close();
    engine = undefined;

    // Signed in & subscribed -> unknown `ohmygame/nonexistent` yields `model_not_found`.
    signIn();
    engine = await startEngine({ home, modules: [projectModule(), providersModule(), canvasModule(), generateModule()] });
    await client().run("gateway_status", { refresh: true });
    const authedInGame = new EngineClient({ url: engine.url, token: engine.token, cwd: gameRoot });
    await expect(authedInGame.run("gen_image", { prompt: "knight", model: "ohmygame/does-not-exist" }, { yes: true })).rejects.toMatchObject({
      body: { code: "not_found", reason: "model_not_found" },
    });
  });

  test("only the current quota read can invalidate a shared balance", async () => {
    const api = new CloudClient({ config: new Config(home), account: makeAccount(FAKE_USER.id) });
    const publish = vi.fn();
    const state = new AccountState({ cloud: api, publish });
    let rejectOlder!: (error: Error) => void;
    const read = vi.spyOn(api, "quotas").mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }));
    const older = state.getQuotas({ fresh: true });
    const latest = await state.getQuotas({ fresh: true });
    rejectOlder(new Error("late"));
    await expect(older).rejects.toThrow("late");
    expect(state.cachedQuotas()).toBe(latest);
    expect(state.includedQuotaSummary()).toMatchObject({ totalUsd: 30 });

    read.mockRejectedValueOnce(new Error("offline"));
    await expect(state.getQuotas({ fresh: true })).rejects.toThrow("offline");
    expect(state.cachedQuotas()).toBeUndefined();
    expect(publish).toHaveBeenLastCalledWith("account.quotas.changed", { quotas: null });
    cloud.quotas.stale = true;
    expect((await state.getQuotas()).stale).toBe(true);
    expect(state.includedQuotaSummary()).toBeUndefined();
  });

  test("AccountState fires onCatalogStale at most once per commit when revision and entitlement change together", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    let staleCalls = 0;
    const state = new AccountState({
      cloud: cloudClient,
      onCatalogStale: () => {
        staleCalls += 1;
      },
    });
    try {
      await state.getBilling({ fresh: true });
      expect(staleCalls).toBe(0);
      // Change BOTH catalog_revision AND plan_key simultaneously.
      cloud.billing.catalog_revision = "rev-next-99";
      cloud.billing.current = { ...cloud.billing.current!, plan_key: "pro", plan_name: "Pro" };
      await state.getBilling({ fresh: true });
      expect(staleCalls).toBe(1);
      // notifyCatalogStale: false suppresses the callback when caller refreshes explicitly.
      cloud.billing.catalog_revision = "rev-next-100";
      await state.getBilling({ fresh: true, notifyCatalogStale: false });
      expect(staleCalls).toBe(1);
    } finally {
      state.stopActivationPolling();
    }
  });

  test("AccountState reactive billing and quota refreshes honor a 30s cooldown and reset on forget", async () => {
    const config = new Config(home);
    const account = makeAccount(FAKE_USER.id);
    const cloudClient = new CloudClient({ config, account });
    const billingSpy = vi.spyOn(cloudClient, "billing");
    const quotasSpy = vi.spyOn(cloudClient, "quotas");
    const state = new AccountState({ cloud: cloudClient });
    try {
      state.reactiveRefreshBilling();
      state.reactiveRefreshBilling();
      state.reactiveRefreshQuotas();
      state.reactiveRefreshQuotas();
      await Promise.resolve();
      expect(billingSpy).toHaveBeenCalledTimes(1);
      expect(quotasSpy).toHaveBeenCalledTimes(1);

      state.forget();
      state.reactiveRefreshBilling();
      state.reactiveRefreshQuotas();
      await Promise.resolve();
      expect(billingSpy).toHaveBeenCalledTimes(2);
      expect(quotasSpy).toHaveBeenCalledTimes(2);
    } finally {
      state.stopActivationPolling();
    }
  });

  test("gateway_status --refresh surfaces why it failed, keeping the models after an outage and clearing them after a refusal", async () => {
    signIn();
    let failMode: "none" | "503" | "403" | "429" = "none";
    const flakyFetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (failMode !== "none" && (target.endsWith("/api/v1/me/catalog") || target.endsWith("/api/v1/me/relay-credentials"))) {
        const code = failMode === "403" ? "account_suspended" : failMode === "429" ? "rate_limited" : "billing_unavailable";
        return new Response(JSON.stringify({ error: { code, message: "refused" } }), { status: Number(failMode), headers: { "content-type": "application/json" } });
      }
      return fetch(input, init);
    };
    engine = await startEngine({ home, modules: [projectModule(), generateModule()], fetch: flakyFetch });

    // Cloud limiting the credential trade reaches agents as a 429, so they back off instead of failing the turn.
    failMode = "429";
    const limited = await ask("/chat/completions", { body: { model: "gpt-5.1", messages: [{ role: "user", content: "Hi" }] } });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { type: "rate_limit_error", code: "rate_limited" } });
    failMode = "none";
    await client().run("gateway_status", { refresh: true });

    failMode = "503";
    await expect(client().run("gateway_status", { refresh: true })).rejects.toMatchObject({ body: { code: "unavailable", retryable: true } });
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeDefined();
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();

    failMode = "403";
    await expect(client().run("gateway_status", { refresh: true })).rejects.toMatchObject({ body: { code: "failed", reason: "account_suspended", retryable: false } });
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    expect(engine.catalog.get("ohmygame_image")).toBeUndefined();

    failMode = "none";
    await client().run("gateway_status", { refresh: true });
    expect(engine.catalog.get("ohmygame_image")).toBeDefined();
  });

  test("resolves omitted Relay capabilities from bundled Pi catalog, enforces explicit Relay false, and preserves metadata across restart and toggle", async () => {
    const builtinIndex = await getPiBuiltinModelIndex();
    expect(builtinIndex).toBeDefined();

    const base: Omit<RelayModel, "id" | "name" | "vendor" | "endpoints" | "capabilities"> = {
      tags: [],
      modalities: { input: ["text"], output: ["text"] },
      billing_type: "plan_quota",
      routable: true,
      health: "operational",
      entitled: true,
      active_multiplier: 1,
      upgrade_plans: [],
    };
    const models: RelayModel[] = [
      // Relay omits all capability booleans/limits (empty `{}`): Pi built-in catalog supplies exact reasoning, thinkingLevelMap, vision, compat.
      { ...base, id: "claude-opus-4-6", name: "Claude Opus 4.6", vendor: "Anthropic", endpoints: ["anthropic", "openai"], capabilities: {} },
      // Vendor-prefixed OpenAI ID with generic vendor still selects openai-responses and resolves gpt-5.4 xhigh + off->none.
      { ...base, id: "openai/gpt-5.4", name: "GPT-5.4", vendor: "OhMyGame", endpoints: ["openai", "openai-response"], capabilities: {} },
      // Explicit Relay `reasoning: false` and `vision: false` are authoritative and strip thinking maps / adaptive compat.
      { ...base, id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 Restricted", vendor: "Anthropic", endpoints: ["anthropic"], capabilities: { reasoning: false, vision: false } },
    ];

    expect(piWireApiForModel(models[1]!)).toBe("openai-responses");

    const pi = projectPiProvider(models, "http://127.0.0.1:4321", { builtinIndex });
    const piById = new Map(
      ((pi?.models as { id: string; api?: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null>; input?: string[]; compat?: Record<string, unknown>; contextWindow?: number }[] | undefined) ?? []).map((m) => [m.id, m]),
    );
    expect(piById.get("claude-opus-4-6")).toMatchObject({
      api: "anthropic-messages",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      input: ["text", "image"],
      compat: { forceAdaptiveThinking: true },
    });
    expect(piById.get("openai/gpt-5.4")).toMatchObject({
      api: "openai-responses",
      reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
      input: ["text", "image"],
    });
    // Explicit Relay false wins over Pi built-in metadata and strips thinkingLevelMap + forceAdaptiveThinking.
    expect(piById.get("claude-sonnet-4-6")).toMatchObject({
      api: "anthropic-messages",
      reasoning: false,
      input: ["text"],
    });
    expect(piById.get("claude-sonnet-4-6")?.thinkingLevelMap).toBeUndefined();
    expect(piById.get("claude-sonnet-4-6")?.compat).toBeUndefined();

    // Reasoning alone supplies no selectable levels or default to either native CLI.
    const unknown = { ...base, id: "custom-model", name: "Custom", vendor: "Vendor", endpoints: ["anthropic", "openai-response"], capabilities: { reasoning: true } };
    for (const agent of ["claude", "codex"] as const) {
      const [model] = projectModelsForAgent([unknown], agent, { builtinIndex, configuredEffort: "medium" });
      expect(model?.id).toBe("ohmygame/custom-model");
      expect(model?.efforts).toBeUndefined();
      expect(model?.defaultEffort).toBeUndefined();
    }

    // Resolver enforces field-by-field precedence: explicit Relay > Pi built-in > enrichment > inferModelConfig.
    const partialRelay = resolveRelayModelMetadata(
      { ...base, id: "claude-opus-4-6", name: "Opus", vendor: "Anthropic", endpoints: ["anthropic"], capabilities: { context_length: 250_000 } },
      { builtinIndex },
    );
    expect(partialRelay).toMatchObject({ reasoning: true, vision: true, contextWindow: 250_000, thinkingLevelMap: { max: "max" } });

    // End-to-end lifecycle: start engine with omitted capabilities, verify snapshot + Pi projection survive restart and disable/re-enable.
    cloud.relay.models = models;
    signIn();
    engine = await startEngine({ home, modules: [providersModule()] });
    const status = (await client().run("gateway_status", { ensureFresh: true })).data as { models: RelayModel[] };
    const snapOpus = status.models.find((m) => m.id === "claude-opus-4-6");
    expect(snapOpus?.capabilities.reasoning).toBe(true);
    expect(snapOpus?.capabilities.vision).toBe(true);
    // Raw disk relay-catalog.json keeps authoritative omitted Relay capabilities untouched.
    const rawDisk = readStoredRelayCatalog(home);
    expect(rawDisk?.models.find((m) => m.id === "claude-opus-4-6")?.capabilities).toEqual({});

    // Disable and re-enable OhMyGame provider: Pi projection recomputes with full capabilities (no loss!).
    await client().run("provider_enable", { provider: OHMYGAME_PROVIDER, enabled: false });
    expect(piProvider(home, OHMYGAME_PROVIDER)).toBeUndefined();
    await client().run("provider_enable", { provider: OHMYGAME_PROVIDER, enabled: true });
    const afterReenable = ((piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> }[]) ?? []).find((m) => m.id === "claude-opus-4-6");
    expect(afterReenable).toMatchObject({ reasoning: true, thinkingLevelMap: { max: "max" } });

    // Restart engine on a new loopback port and age syncedAt past SWR TTL so `ensureFresh` hits real conditional 304.
    await engine.close();
    const diskBeforeRestart = readStoredRelayCatalog(home)!;
    writeFileSync(
      path.join(home, "relay-catalog.json"),
      JSON.stringify({ ...diskBeforeRestart, syncedAt: Date.now() - 120_000 }, null, 2),
    );
    const threeOhFourBefore = cloud.relay.catalog304s;
    engine = await startEngine({ home, modules: [providersModule()] });
    await client().run("gateway_status", { ensureFresh: true });
    expect(cloud.relay.catalog304s).toBeGreaterThan(threeOhFourBefore);
    const afterRestart = ((piProvider(home, OHMYGAME_PROVIDER)?.models as { id: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null>; baseUrl?: string }[]) ?? []).find((m) => m.id === "claude-opus-4-6");
    expect(afterRestart).toMatchObject({ reasoning: true, thinkingLevelMap: { max: "max" }, baseUrl: `${engine.url}/gateway` });
  });

  test("Claude Code and Codex drivers join native CLI resolvedModel / model/list efforts onto ohmygame/* models without copying speeds", async () => {
    cloud.relay.models = [
      {
        // `claude-sonnet-5-5` is NOT in Pi's built-in catalog: its 5 effort levels prove fake-claude's `resolvedModel` join!
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        vendor: "Anthropic",
        tags: [],
        modalities: { input: ["text", "image"], output: ["text"] },
        endpoints: ["anthropic"],
        capabilities: {},
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
      {
        // `gpt-6.2-sol` matches fake-codex's `model/list` (`low..xhigh`, `serviceTiers`) + `config/read` (`model_reasoning_effort: "high"`).
        id: "gpt-6.2-sol",
        name: "GPT-6.2-Sol",
        vendor: "OpenAI",
        tags: [],
        modalities: { input: ["text", "image"], output: ["text"] },
        endpoints: ["openai-response"],
        capabilities: {},
        billing_type: "plan_quota",
        routable: true,
        health: "operational",
        entitled: true,
        active_multiplier: 1,
        upgrade_plans: [],
      },
    ];
    const opus = "anthropic/claude-opus-4-6-20260205";
    cloud.relay.models.push({ ...cloud.relay.models[0]!, id: opus, name: "Claude Opus 4.6" });
    signIn();
    engine = await startEngine({ home, modules: [] });
    await client().run("gateway_status", { ensureFresh: true });

    const fakeClaude = path.resolve("test/fixtures/fake-claude.ts");
    const claude = claudeDriver({ command: [process.execPath, fakeClaude] });
    const claudeModels = await claude.models({ cwd: home, env: { OMG_HOME: home } });
    // Matches fake-claude's `{ value: "sonnet", resolvedModel: "claude-sonnet-5-5", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }`!
    const ownClaude = claudeModels.find((m) => m.id === "ohmygame/claude-sonnet-5-5");
    expect(ownClaude).toMatchObject({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      multiplier: 1,
    });
    expect(ownClaude?.defaultEffort).toBeUndefined();
    expect(ownClaude?.speeds).toBeUndefined();
    expect(ownClaude?.default).toBeUndefined();

    // Omitted levels allow the bundled model to supply choices. An explicit list is authoritative.
    const alias = { value: "opus", resolvedModel: "claude-opus-4-6", displayName: "Opus", supportsEffort: true };
    for (const supportedEffortLevels of [undefined, [], ["high"]]) {
      const listed = await claude.models({
        cwd: home,
        env: { OMG_HOME: home, FAKE_CLAUDE_MODELS: JSON.stringify([{ ...alias, supportedEffortLevels }]) },
      });
      const subscription = listed.find((model) => model.id === `ohmygame/${opus}`);
      expect(subscription).toBeDefined();
      if (supportedEffortLevels === undefined) expect(subscription?.efforts).toContain("high");
      else expect(subscription?.efforts).toBeUndefined();
    }

    const fakeCodex = path.resolve("test/fixtures/fake-codex.ts");
    const codex = codexDriver({ command: [process.execPath, fakeCodex] });
    const codexModels = await codex.models({ cwd: home, env: { OMG_HOME: home } });
    const ownCodex = codexModels.find((m) => m.id === "ohmygame/gpt-6.2-sol");
    expect(ownCodex).toMatchObject({
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
      multiplier: 1,
    });
    expect(ownCodex?.speeds).toBeUndefined();
    expect(ownCodex?.default).toBeUndefined();
  });
});
