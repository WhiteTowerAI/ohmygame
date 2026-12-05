// The gateway to OhMyGame's model relay (M29): agents send requests in the relay's formats to <engine>/gateway/v1
// with the engine's token, and the engine sends them on with the account's relay key, which it trades for at the
// cloud, keeps, trades again when refused and forgets on signing out. Against the fake cloud and its fake relay.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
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
  rmSync(home, { recursive: true, force: true });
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
    expect(await signedOut.json()).toEqual({ type: "error", error: { type: "authentication_error", message: "Using OhMyGame's models needs you signed in to OhMyGame. Run `omg login`." } });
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

  test("a key the relay stops taking is traded again once; a spent balance comes back as the relay says it; signing out forgets the key", async () => {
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
    expect(((await broke.json()) as { error: { type: string } }).error.type).toBe("insufficient_user_quota");

    const kept = path.join(home, "relay.json");
    expect(JSON.parse(readFileSync(kept, "utf8"))).toMatchObject({ user: FAKE_USER.id, apiKey: "sk-relay-2" });
    await client().run("account_logout", {});
    expect(existsSync(kept)).toBe(false);
    expect((await ask("/models")).status).toBe(401);
  });
});
