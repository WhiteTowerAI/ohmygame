// Stand-ins for the services the engine talks to, written from their real contracts: Supabase Auth's HTTP API
// and the cloud's publish v1 API (ohmygame-cloud apps/api). Used by the tests and scripts/web-shots.ts. On 127.0.0.1,
// random ports; close them when done.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountBilling, AccountPlan, AccountQuotas, FreeTierInfo, RelayModel } from "../packages/protocol/src/index.ts";
import { agentSetting } from "../packages/engine/src/chat/acp.ts";
import { writeZip } from "../packages/engine/src/share/pack.ts";
import { TAR } from "../packages/engine/src/core/process.ts";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Points every agent the bundled plugins add (but those in `keep`) at `missing`, so this computer's own never start:
 * listing their models makes a session in their history.
 */
export function noPluginAgents(missing: string, keep: string[] = []): Record<string, string> {
  const plugins = path.join(import.meta.dirname, "../plugins");
  const ids = readdirSync(plugins)
    .filter((name) => existsSync(path.join(plugins, name, "omg-plugin.json")))
    .flatMap((name) => ((JSON.parse(readFileSync(path.join(plugins, name, "omg-plugin.json"), "utf8")) as { agents?: { id: string }[] }).agents ?? []).map((agent) => agent.id));
  return Object.fromEntries(ids.filter((id) => !keep.includes(id)).map((id) => [agentSetting(id), missing]));
}

/**
 * Makes a symbolic link, and says whether it could: Windows refuses one (EPERM) without Developer Mode or an
 * administrator, so a check that needs it is skipped there (GitHub's Windows runner can make them).
 */
export function linkIfAllowed(target: string, link: string): boolean {
  try {
    symlinkSync(target, link);
    return true;
  } catch (cause) {
    if (process.platform === "win32" && (cause as NodeJS.ErrnoException).code === "EPERM") return false;
    throw cause;
  }
}

/** Waits `ms` milliseconds, blocking (for the tests that poll synchronously). */
export const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * A program at `file`, as a person's installed one would be found, that runs `script` with Node, `args` and the
 * program's arguments: a fixture (its absolute path) or Node code (kept beside it). On Windows it is `file.cmd`, which PATHEXT
 * finds by `file`'s name. Returns the file written.
 */
/** The file `writeProgram(file, …)` writes: `file.cmd` on Windows. */
export const programFile = (file: string): string => (process.platform === "win32" ? `${file}.cmd` : file);

export function writeProgram(file: string, script: string, args: string[] = []): string {
  mkdirSync(path.dirname(file), { recursive: true });
  let target = script;
  if (!(path.isAbsolute(script) && /\.m?[jt]s$/.test(script))) {
    target = path.join(path.dirname(file), `.${path.basename(file)}.mjs`);
    writeFileSync(target, script);
  }
  if (process.platform === "win32") {
    writeFileSync(programFile(file), `@"${process.execPath}" "${target}" ${args.map((arg) => `"${arg}" `).join("")}%*\r\n`);
    return programFile(file);
  }
  writeFileSync(file, `#!/bin/sh\nexec ${[process.execPath, target, ...args].map((word) => JSON.stringify(word)).join(" ")} "$@"\n`, { mode: 0o755 });
  return file;
}

const listen = (server: Server) =>
  new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
const closing = (server: Server) => () => new Promise<void>((resolve) => server.close(() => resolve()));

function reply(response: ServerResponse) {
  return (status: number, value?: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(value === undefined ? undefined : JSON.stringify(value));
  };
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The one person both fakes know. */
export const FAKE_USER = { id: "user-1", email: "pat@example.com", name: "Pat Example" };
/** The emailed code that works. */
export const FAKE_CODE = "123456";

export interface FakeAuth {
  url: string;
  /** Every request, in order. */
  seen: { path: string; body: Record<string, unknown>; apikey?: string; authorization?: string }[];
  /** Sessions last this long (seconds); under two minutes, the engine refreshes them at once. */
  expiresIn: number;
  /** Refresh tokens are refused, as when signed out elsewhere. */
  refuseRefresh: boolean;
  close(): Promise<void>;
}

/**
 * Supabase Auth: emailed codes (FAKE_CODE works), the browser sign-in (authorize sends the browser straight back
 * with the code `auth-code`), PKCE and refresh-token exchanges, sign-out. Sessions are numbered: access-1, access-2…
 */
export async function fakeAuth(): Promise<FakeAuth> {
  let issued = 0;
  const session = () => {
    issued++;
    return { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: fake.expiresIn, token_type: "bearer", user: { id: FAKE_USER.id, email: FAKE_USER.email, user_metadata: { full_name: FAKE_USER.name } } };
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://auth");
    const raw = (await body(request)).toString();
    const sent = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    fake.seen.push({ path: `${url.pathname}${url.search}`, body: sent, apikey: request.headers.apikey as string, authorization: request.headers.authorization });
    const json = reply(response);
    if (url.pathname === "/auth/v1/authorize") {
      response.writeHead(302, { location: `${url.searchParams.get("redirect_to")}?code=auth-code` });
      return response.end();
    }
    if (url.pathname === "/auth/v1/otp") return json(200, {});
    if (url.pathname === "/auth/v1/verify") return sent.token === FAKE_CODE ? json(200, session()) : json(403, { code: 403, error_code: "otp_expired", msg: "Token has expired or is invalid" });
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce")
      return sent.auth_code === "auth-code" && typeof sent.code_verifier === "string" ? json(200, session()) : json(400, { msg: "bad code" });
    if (url.pathname === "/auth/v1/token") return fake.refuseRefresh ? json(400, { error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }) : json(200, session());
    if (url.pathname === "/auth/v1/logout") return json(204);
    json(404, { msg: "no route" });
  });
  const fake: FakeAuth = { url: await listen(server), seen: [], expiresIn: 3600, refuseRefresh: false, close: closing(server) };
  return fake;
}

export interface FakeGame {
  id: string;
  title: string;
  description?: string;
  /** The end of its page's address; its id until renamed. */
  name?: string;
  /** Names it had, which still lead to it. */
  oldNames?: string[];
  /** Each uploaded zip, oldest first. */
  deployments: Buffer[];
  deploymentStatus?: "ready" | "degraded" | "suspended";
  listed?: boolean;
  /** When its last version went up. */
  updatedAt?: string;
}

export interface FakeCloud {
  url: string;
  seen: { method: string; path: string; idempotencyKey?: string; signedIn?: boolean }[];
  games: Map<string, FakeGame>;
  /** Other people's listed games, after FAKE_USER's listed ones in the community; `cover` is served at coverUrl. */
  others: { id: string; title: string; author: string; views: number; likes: number; cover?: Buffer }[];
  /** The others' games FAKE_USER likes (`PUT /v1/community/games/:id/like`), which add one to their likes. */
  liked: Set<string>;
  /** Comments on the others' games, newest first, by game; pages of `commentPage` (20 as the cloud's). FAKE_USER's are theirs to delete. */
  comments: Map<string, { id: string; body: string; createdAt: string; author: { id: string; displayName: string } }[]>;
  commentPage: number;
  /** Set: listing is refused with this message, as the cloud may refuse a game. */
  refuseListing?: string;
  /**
   * The model relay (New API) at `${url}/relay`, with the key `POST /api/v1/me/relay-credentials` gives out now
   * (change it to have the relay refuse the one given before), how many keys were given, denial mode, optional
   * model list override, and every request the relay took.
   */
  relay: {
    key: string;
    credentials: number;
    broke: boolean;
    deny?:
      | "subscription_required"
      | "subscription_model_unavailable"
      | "insufficient_user_quota"
      | "model_not_found"
      | "model_temporarily_unavailable"
      | "rate_limited"
      | "account_suspended"
      | "credential_expired";
    audio?: { type: string; bytes: Buffer };
    loseVideoAnswer?: boolean;
    models?: RelayModel[];
    catalogRevision: string;
    healthRevision: string;
    entitlementRevision: number;
    catalogReads: number;
    catalog304s: number;
    plans304s: number;
    seen: { method: string; path: string; key?: string; search?: string; headers?: IncomingHttpHeaders; body?: Record<string, any> }[];
    model?: string;
  };
  /** The account dashboard origin returned by `/api/v1/me/relay-credentials` and `/api/v1/me/billing`. */
  dashboardUrl: string;
  /** Number of upstream `GET /api/v1/me/billing` hits served. */
  billingReads: number;
  /** Number of upstream `GET /api/v1/me/quotas` hits served. */
  quotaReads: number;
  /** Number of upstream `POST /api/v1/billing/reconcile` hits served. */
  reconcileCalls: number;
  /** Last `session_id` sent to `POST /api/v1/billing/reconcile`, if any. */
  lastReconcileSessionId?: string;
  /** Last `checkout_id` sent to `POST /api/v1/billing/reconcile`, if any. */
  lastReconcileCheckoutId?: string;
  /** Last `order_id` sent to `POST /api/v1/billing/reconcile`, if any. */
  lastReconcileOrderId?: string;
  /** Last body sent to `POST /api/v1/billing/checkout`, if any. */
  lastCheckoutBody?: Record<string, unknown>;
  /** Optional error returned by `POST /api/v1/billing/checkout` (for testing structured 409/400 reasons). */
  checkoutError?: { status: number; code: string; message: string };
  /** Optional delay in ms on `GET /api/v1/me/billing`, for testing in-flight deduplication. */
  billingDelayMs: number;
  /** Account billing state as `GET /api/v1/me/billing` reports it. */
  billing: AccountBilling;
  /** Account quota buckets as `GET /api/v1/me/quotas` reports them. */
  quotas: AccountQuotas;
  /** Available subscription plans as `GET /api/v1/plans` reports them. */
  plans: AccountPlan[];
  /** Free tier info as `GET /api/v1/plans` reports it. */
  freeTier: FreeTierInfo;
  /** Cloud 3D jobs state (`/api/v1/cloud/jobs`). */
  cloudJobs: {
    created: {
      id: string;
      provider: string;
      modelId: string;
      idempotencyKey: string;
      prompt?: string;
      images: { mediaType: string; data: string }[];
      targetPolycount?: number;
      texture?: boolean;
      pbr?: boolean;
    }[];
    statusById: Map<string, "queued" | "running" | "succeeded" | "failed" | "submission_unknown">;
    messageById: Map<string, string>;
    nextStatus?: "queued" | "running" | "succeeded" | "failed" | "submission_unknown";
    /** Drops the connection on the next submission, after the job was made. */
    loseAnswer?: boolean;
    nextMessage?: string;
    glbBytes: Buffer;
  };
  /** The account's usage as `GET /api/v1/me/usage` reports it: last 30 days' requests, newest first. */
  usage: { logs: { model: string; in: number; out: number; amount: number; at: string; keyName?: string }[] };
  close(): Promise<void>;
}

export const VOXA_MODEL: RelayModel = {
  id: "cloud-voxa3d/textured",
  name: "Voxa3D Textured",
  vendor: "Voxa3D",
  tags: ["3d", "free-daily"],
  modalities: { input: ["text", "image"], output: ["3d"] },
  endpoints: ["cloud_3d"],
  capabilities: { max_reference_images: 1 },
  billing_type: "free_daily_credits",
  routable: true,
  health: "operational",
  entitled: true,
  active_multiplier: 0,
  upgrade_plans: [],
};

/** The default relay models matching the pinned `/api/v1/me/catalog` contract. */
export const RELAY_MODELS: RelayModel[] = [
  {
    id: "gpt-5.1",
    name: "GPT-5.1",
    vendor: "OpenAI",
    tags: [],
    modalities: { input: ["text", "image"], output: ["text"] },
    endpoints: ["openai", "openai-response"],
    capabilities: { context_length: 400_000, max_output_tokens: 65_536, vision: true, tools: true, reasoning: true },
    billing_type: "plan_quota",
    routable: true,
    health: "operational",
    entitled: true,
    active_multiplier: 1,
    upgrade_plans: [],
  },
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    vendor: "Anthropic",
    tags: [],
    modalities: { input: ["text", "image"], output: ["text"] },
    endpoints: ["anthropic", "openai"],
    capabilities: { context_length: 200_000, max_output_tokens: 64_000, vision: true, tools: true, reasoning: true },
    billing_type: "plan_quota",
    routable: true,
    health: "operational",
    entitled: true,
    active_multiplier: 1.5,
    upgrade_plans: [],
  },
  {
    id: "gpt-image-1",
    name: "GPT Image 1",
    vendor: "OpenAI",
    tags: [],
    modalities: { input: ["text", "image"], output: ["image"] },
    endpoints: ["image-generation"],
    capabilities: { aspect_ratios: ["1:1", "3:2", "2:3"], max_reference_images: 8 },
    billing_type: "plan_quota",
    routable: true,
    health: "operational",
    entitled: true,
    active_multiplier: 1,
    upgrade_plans: [],
  },
];

export const AUDIO_MODEL: RelayModel = {
  ...RELAY_MODELS[0]!,
  id: "seed-audio",
  name: "Seed Audio",
  modalities: { input: ["text"], output: ["audio"] },
  endpoints: ["audio-generation"],
  capabilities: { formats: ["wav"], voices: [], voice_required: false },
  pricing: { billing_mode: "audio_duration", per_minute_usd: 0.1 },
};

// One silent 16-bit sample at 8 kHz.
export const WAV = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");

/** New API's answers across `/relay/v1/*` and `/relay/v1beta/*`; streamed a few words at a time. */
function relayAnswer(fake: FakeCloud, request: IncomingMessage, response: ServerResponse, url: URL, sent: Record<string, any> | undefined): void {
  const json = (status: number, value: unknown, extraHeaders: Record<string, string> = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...extraHeaders });
    response.end(JSON.stringify(value));
  };
  const key = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  const isV1Beta = url.pathname.startsWith("/relay/v1beta/");
  const rest = isV1Beta ? url.pathname.slice("/relay/v1beta".length) : url.pathname.slice("/relay/v1".length);
  fake.relay.seen.push({
    method: request.method!,
    path: isV1Beta ? `/v1beta${rest}` : rest,
    ...(key ? { key } : {}),
    ...(url.search ? { search: url.search } : {}),
    headers: request.headers,
    ...(sent ? { body: sent } : {}),
  });
  if (key !== fake.relay.key) {
    return json(401, { error: { message: "Invalid token", type: "new_api_error", code: "authentication_required" } }, { "x-omg-error-code": "authentication_required", "x-omg-request-id": "req-auth-1" });
  }
  if (fake.relay.deny === "credential_expired") {
    return json(401, { error: { message: "Relay credential expired", type: "authentication_error", code: "credential_expired" } }, { "x-omg-error-code": "credential_expired", "x-omg-request-id": "req-exp-1" });
  }
  if (isV1Beta && request.method === "GET" && rest === "/models") {
    return json(200, { models: (fake.relay.models ?? RELAY_MODELS).map((m) => ({ name: `models/${m.id}` })) });
  }
  if (request.method === "GET" && rest === "/models") {
    return json(200, { object: "list", data: fake.relay.models ?? RELAY_MODELS });
  }
  const denial = fake.relay.deny ?? (fake.relay.broke ? "insufficient_user_quota" : undefined);
  if (denial === "subscription_required") {
    return json(
      403,
      { error: { message: "An active subscription is required for this key", type: "permission_error", code: "subscription_required" } },
      { "x-omg-error-code": "subscription_required", "x-omg-request-id": "req-sub-req" },
    );
  }
  if (denial === "subscription_model_unavailable") {
    return json(
      403,
      { error: { message: `Model ${String(sent?.model ?? "unknown")} is not included in your subscription`, type: "permission_error", code: "subscription_model_unavailable" } },
      { "x-omg-error-code": "subscription_model_unavailable", "x-omg-request-id": "req-mod-unavail" },
    );
  }
  if (denial === "insufficient_user_quota") {
    return json(
      402,
      { error: { message: "Subscription quota is insufficient", type: "insufficient_user_quota", code: "insufficient_user_quota" } },
      { "x-omg-error-code": "insufficient_user_quota", "x-omg-request-id": "req-quota-0" },
    );
  }
  if (denial === "model_not_found") {
    return json(
      404,
      { error: { message: `Model ${String(sent?.model ?? "unknown")} not found`, type: "not_found_error", code: "model_not_found" } },
      { "x-omg-error-code": "model_not_found", "x-omg-request-id": "req-not-found" },
    );
  }
  if (denial === "model_temporarily_unavailable") {
    return json(
      503,
      { error: { message: "Upstream model channel temporarily unavailable", type: "service_unavailable_error", code: "model_temporarily_unavailable" } },
      { "x-omg-error-code": "model_temporarily_unavailable", "x-omg-request-id": "req-503" },
    );
  }
  if (denial === "rate_limited") {
    return json(
      429,
      { error: { message: "Rate limit exceeded", type: "rate_limit_error", code: "rate_limited" } },
      { "x-omg-error-code": "rate_limited", "x-omg-request-id": "req-429", "cf-ray": "a6dd1e796d6d1950-LAX", "retry-after": "5" },
    );
  }
  if (denial === "account_suspended") {
    return json(
      403,
      { error: { message: "Account is suspended", type: "permission_error", code: "account_suspended" } },
      { "x-omg-error-code": "account_suspended", "x-omg-request-id": "req-susp" },
    );
  }
  if (isV1Beta && request.method === "POST" && rest.startsWith("/models/")) {
    return json(200, { candidates: [{ content: { role: "model", parts: [{ text: "Hello from Gemini relay." }] } }] });
  }
  const model = String(sent?.model ?? "");
  const words = ["Hello ", "from ", "the ", "relay."];
  const stream = sent?.stream === true;
  const events = (lines: string[]) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let at = 0;
    const next = () => {
      if (at >= lines.length) return void response.end();
      response.write(lines[at++]);
      setTimeout(next, 20);
    };
    next();
  };
  if (request.method === "POST" && rest === "/chat/completions" && fake.relay.model) {
    void fetch(`${fake.relay.model}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer upstream" }, body: JSON.stringify(sent) }).then(async (answer) => {
      response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
      for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) response.write(chunk);
      response.end();
    });
    return;
  }
  if (request.method === "POST" && rest === "/chat/completions") {
    if (!stream) return json(200, { id: "chat-1", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: words.join("") }, finish_reason: "stop" }] });
    return events([...words.map((word) => `data: ${JSON.stringify({ id: "chat-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: word } }] })}\n\n`), "data: [DONE]\n\n"]);
  }
  if (request.method === "POST" && rest === "/responses") {
    if (!stream) return json(200, { id: "resp-1", object: "response", model, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: words.join("") }] }] });
    // Every event, as real Codex reads a stream.
    const event = (data: Record<string, unknown>) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;
    const item = (text: string, status: string) => ({ type: "message", id: "item-1", role: "assistant", status, content: text ? [{ type: "output_text", text, annotations: [] }] : [] });
    const at = { item_id: "item-1", output_index: 0, content_index: 0 };
    const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: words.length, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 10 + words.length };
    return events([
      event({ type: "response.created", response: { id: "resp-1", status: "in_progress", model, output: [] } }),
      event({ type: "response.output_item.added", output_index: 0, item: item("", "in_progress") }),
      event({ type: "response.content_part.added", ...at, part: { type: "output_text", text: "", annotations: [] } }),
      ...words.map((word) => event({ type: "response.output_text.delta", ...at, delta: word })),
      event({ type: "response.output_text.done", ...at, text: words.join("") }),
      event({ type: "response.content_part.done", ...at, part: { type: "output_text", text: words.join(""), annotations: [] } }),
      event({ type: "response.output_item.done", output_index: 0, item: item(words.join(""), "completed") }),
      event({ type: "response.completed", response: { id: "resp-1", status: "completed", model, output: [item(words.join(""), "completed")], usage } }),
    ]);
  }
  if (request.method === "POST" && rest === "/audio/speech") {
    response.writeHead(200, { "content-type": fake.relay.audio?.type ?? "audio/wav" });
    response.end(fake.relay.audio?.bytes ?? WAV);
    return;
  }
  // Pictures: a pixel, as base64.
  if (request.method === "POST" && (rest === "/images/generations" || rest === "/images/edits")) return json(200, { created: 1, data: [{ b64_json: PIXEL }] });
  // Async videos (`/v1/videos`, `/v1/videos/:id`, `/v1/videos/:id/content`).
  if (request.method === "POST" && rest === "/videos") {
    if (fake.relay.loseVideoAnswer) {
      fake.relay.loseVideoAnswer = false;
      response.destroy();
      return;
    }
    return json(200, { id: "vid_test_1", status: "queued", poll_after_ms: 50 });
  }
  const videoContent = /^\/videos\/([^/]+)\/content$/.exec(rest);
  if (request.method === "GET" && videoContent) {
    const mp4 = Buffer.from("ftypmp42testvideo");
    response.writeHead(200, { "content-type": "video/mp4", "content-length": mp4.length });
    return void response.end(mp4);
  }
  const videoStatus = /^\/videos\/([^/]+)$/.exec(rest);
  if (request.method === "GET" && videoStatus) {
    return json(200, { id: videoStatus[1], status: "completed" });
  }
  if (request.method === "POST" && rest === "/messages") {
    // Whole, as real Claude Code reads them (it checks the usage, and every event of a stream).
    const usage = { input_tokens: 10, output_tokens: words.length, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    if (!stream) return json(200, { id: "msg-1", type: "message", role: "assistant", model, content: [{ type: "text", text: words.join("") }], stop_reason: "end_turn", stop_sequence: null, usage });
    const event = (data: Record<string, unknown>) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;
    return events([
      event({ type: "message_start", message: { id: "msg-1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }),
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ...words.map((word) => event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } })),
      event({ type: "content_block_stop", index: 0 }),
      event({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: words.length } }),
      event({ type: "message_stop" }),
    ]);
  }
  json(404, { error: { message: `Invalid URL (${request.method} ${url.pathname})`, type: "invalid_request_error", code: "not_found" } });
}

/**
 * The cloud's publish v1 API for FAKE_USER, signed in with any token fakeAuth gave out: games, deployments (checked
 * against their metadata, as the cloud does), listing (refused before a first deployment) and deleting.
 */
export async function fakeCloud(): Promise<FakeCloud> {
  let made = 0;
  // Another person's listed game, as the community gives it; with a sign-in, whether FAKE_USER likes it.
  const other = (game: FakeCloud["others"][number], index: number, metrics: boolean, signedIn: boolean) => ({
    id: game.id,
    title: game.title,
    description: `${game.title}, a game by ${game.author}`,
    deploymentId: "deployment-1",
    playUrl: `${fake.url}/play/${game.id}/`,
    pageUrl: `https://ohmygame.example/g/${game.id}`,
    ...(game.cover ? { coverUrl: `${fake.url}/covers/${game.id}.png` } : {}),
    publishedAt: new Date(Date.UTC(2026, 11, 1) - index * 86_400_000).toISOString(),
    firstListedAt: new Date(Date.UTC(2026, 10, 1) - index * 86_400_000).toISOString(),
    author: { id: `author-${index}`, displayName: game.author },
    ...(metrics ? { stats: { viewCount: game.views, likeCount: game.likes + (fake.liked.has(game.id) ? 1 : 0), commentCount: fake.comments.get(game.id)?.length ?? 0, ...(signedIn ? { liked: fake.liked.has(game.id) } : {}) } } : {}),
  });
  let profileName = FAKE_USER.name;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://cloud");
    const received = await body(request);
    // The relay and `/api/v1/*` routes belong to subscription/gateway; `seen` tracks publish `/v1/*` API calls.
    if (!url.pathname.startsWith("/api/v1/") && !url.pathname.startsWith("/relay/"))
      fake.seen.push({ method: request.method!, path: url.pathname, ...(request.headers["idempotency-key"] ? { idempotencyKey: String(request.headers["idempotency-key"]) } : {}), ...(request.headers.authorization ? { signedIn: true } : {}) });
    const json = reply(response);
    // The community: anyone may look. FAKE_USER's listed games, newest first, then the others.
    if (request.method === "GET" && url.pathname === "/v1/community/games") {
      const mine = [...fake.games.values()]
        .filter((game) => game.listed && game.deployments.length)
        .map((game) => ({ id: game.id, title: game.title, description: game.description ?? "", ...(game.deploymentStatus ? { deploymentStatus: game.deploymentStatus } : {}), deploymentId: `deployment-${game.deployments.length}`, playUrl: `${fake.url}/play/${game.id}/`, pageUrl: `https://ohmygame.example/g/${game.name ?? game.id}`, publishedAt: game.updatedAt, author: { id: FAKE_USER.id, displayName: FAKE_USER.name }, stats: { viewCount: 0, likeCount: 0 } }));
      const others = fake.others.map((game, index) => other(game, index, url.searchParams.get("metrics") === "true", !!request.headers.authorization));
      // All of them unless a limit is asked for, as the cloud's.
      return json(200, [...mine, ...others].slice(0, Number(url.searchParams.get("limit")) || undefined));
    }
    // A maker's page: their listed games (each of the others' makers is author-<index>).
    const author = /^\/v1\/community\/authors\/([\w-]+)$/.exec(url.pathname);
    if (request.method === "GET" && author) {
      const games = fake.others.flatMap((game, index) => (`author-${index}` === author[1] ? [{ ...other(game, index, true, !!request.headers.authorization), listingStatus: "listed", updatedAt: "2026-12-01T00:00:00.000Z" }] : []));
      if (!games.length) return json(404, { error: { code: "not_found", message: "Creator has no public games" } });
      return json(200, { author: games[0]!.author, totalLikes: games.reduce((sum, game) => sum + game.stats!.likeCount, 0), games });
    }
    // Comments: anyone reads them, a page at a time (the cursor is where the last ended); signed in, FAKE_USER writes
    // them and deletes their own.
    const comments = /^\/v1\/community\/games\/([\w-]+)\/comments$/.exec(url.pathname);
    if (comments) {
      if (!fake.others.some((game) => game.id === comments[1])) return json(404, { error: { code: "not_found", message: "Community game not found" } });
      const list = fake.comments.get(comments[1]!) ?? [];
      if (request.method === "GET") {
        const from = Number(url.searchParams.get("cursor") ?? 0);
        const next = from + fake.commentPage;
        return json(200, { comments: list.slice(from, next), ...(next < list.length ? { nextCursor: String(next) } : {}) });
      }
      if (request.method === "POST") {
        if (!request.headers.authorization) return json(401, { error: { code: "authentication_required", message: "Sign in to comment." } });
        const comment = { id: `comment-${list.length + 1}-${Date.now()}`, body: (JSON.parse(received.toString()) as { body: string }).body, createdAt: new Date().toISOString(), author: { id: FAKE_USER.id, displayName: FAKE_USER.name } };
        fake.comments.set(comments[1]!, [comment, ...list]);
        return json(201, { comment, commentCount: list.length + 1 });
      }
    }
    const deleting = /^\/v1\/community\/comments\/([\w-]+)$/.exec(url.pathname);
    if (request.method === "DELETE" && deleting) {
      if (!request.headers.authorization) return json(401, { error: { code: "authentication_required", message: "Sign in." } });
      for (const [game, list] of fake.comments) {
        const own = list.find((comment) => comment.id === deleting[1] && comment.author.id === FAKE_USER.id);
        if (own) {
          fake.comments.set(game, list.filter((comment) => comment !== own));
          response.writeHead(204);
          return response.end();
        }
      }
      return json(404, { error: { code: "not_found", message: "Comment not found" } });
    }
    const communityGame = /^\/v1\/community\/games\/([\w-]+)(\/like)?$/.exec(url.pathname);
    if (communityGame) {
      const index = fake.others.findIndex((game) => game.id === communityGame[1]);
      if (index < 0) return json(404, { error: { code: "not_found", message: "No such game" } });
      if (request.method === "GET" && !communityGame[2]) return json(200, other(fake.others[index]!, index, url.searchParams.get("metrics") === "true", !!request.headers.authorization));
      if (request.method === "PUT" && communityGame[2]) {
        if (!request.headers.authorization) return json(401, { error: { code: "authentication_required", message: "Sign in to like games." } });
        if ((JSON.parse(received.toString()) as { liked: boolean }).liked) fake.liked.add(communityGame[1]!);
        else fake.liked.delete(communityGame[1]!);
        const { stats } = other(fake.others[index]!, index, true, true);
        return json(200, stats);
      }
    }
    // Another person's game itself: a page with its title, enough to see it play in OhMyGame.
    const play = /^\/play\/([\w-]+)\/$/.exec(url.pathname);
    const playing = play && fake.others.find((game) => game.id === play[1]);
    if (request.method === "GET" && playing) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return response.end(`<!doctype html><title>${playing.title}</title><body style="margin:0;display:grid;place-items:center;height:100vh;background:#1d2b3a;color:#fff;font:600 32px system-ui">${playing.title}</body>`);
    }
    const cover = /^\/covers\/([\w-]+)\.png$/.exec(url.pathname);
    if (request.method === "GET" && cover) {
      const bytes = fake.others.find((game) => game.id === cover[1])?.cover;
      if (!bytes) return json(404, { error: { code: "not_found", message: "No cover" } });
      response.writeHead(200, { "content-type": "image/png", "content-length": bytes.length });
      return void response.end(bytes);
    }
    if (url.pathname.startsWith("/relay/v1/") || url.pathname.startsWith("/relay/v1beta/")) {
      // The Images API's edits come as a form: its fields, and how many pictures.
      const form = (request.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const sent = !received.length ? undefined : form ? { ...Object.fromEntries([...received.toString("latin1").matchAll(/name="(\w+)"\r\n\r\n([^\r]*)/g)].map((field) => [field[1], field[2]])), images: received.toString("latin1").split('name="image[]"').length - 1 } : JSON.parse(received.toString());
      return relayAnswer(fake, request, response, url, sent);
    }
    // Public `/api/v1/plans` and `/api/v1/catalog`: no auth required, ETag supported.
    if (request.method === "GET" && url.pathname === "/api/v1/plans") {
      const etag = `W/"${fake.relay.catalogRevision.slice(0, 16)}"`;
      if (request.headers["if-none-match"] === etag) {
        fake.relay.plans304s += 1;
        response.writeHead(304, { etag, "x-catalog-revision": fake.relay.catalogRevision });
        return void response.end();
      }
      response.writeHead(200, { "content-type": "application/json", etag, "x-catalog-revision": fake.relay.catalogRevision });
      return void response.end(
        JSON.stringify({
          data: {
            catalog_revision: fake.relay.catalogRevision,
            currency: "USD",
            dashboard_url: fake.dashboardUrl,
            free_tier: fake.freeTier,
            plans: fake.plans,
            catalog_warnings: [],
          },
        }),
      );
    }
    if (request.method === "GET" && url.pathname === "/api/v1/catalog") {
      const etag = `W/"${fake.relay.catalogRevision.slice(0, 16)}-${fake.relay.healthRevision.slice(0, 16)}"`;
      if (request.headers["if-none-match"] === etag) {
        fake.relay.plans304s += 1;
        response.writeHead(304, { etag, "x-catalog-revision": fake.relay.catalogRevision });
        return void response.end();
      }
      response.writeHead(200, { "content-type": "application/json", etag, "x-catalog-revision": fake.relay.catalogRevision });
      return void response.end(
        JSON.stringify({
          data: {
            catalog_revision: fake.relay.catalogRevision,
            health_revision: fake.relay.healthRevision,
            models: fake.relay.models ?? RELAY_MODELS,
          },
        }),
      );
    }
    if (!/^Bearer access-\d+$/.test(request.headers.authorization ?? "")) {
      return json(401, { error: { code: "unauthorized", message: "Sign in again" } });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me") {
      return json(200, {
        data: {
          id: FAKE_USER.id,
          email: FAKE_USER.email,
          display_name: profileName,
          account_status: fake.billing.account_status,
          catalog_revision: fake.relay.catalogRevision,
        },
      });
    }
    if (request.method === "PATCH" && url.pathname === "/api/v1/me/profile") {
      const parsed = JSON.parse(received.toString("utf8") || "{}") as { display_name?: string };
      const name = (parsed.display_name ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
      if (!name || Array.from(name).length > 24) return json(400, { error: { code: "name_invalid", message: "Display name must be 1 to 24 characters." } });
      if (name.toLowerCase().includes("official") || name.toLowerCase().includes("ohmygame")) return json(400, { error: { code: "name_reserved", message: "This display name is reserved." } });
      profileName = name;
      return json(200, { data: { id: FAKE_USER.id, display_name: name } });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me/billing") {
      fake.billingReads += 1;
      if (fake.billingDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, fake.billingDelayMs));
      return json(200, { data: { ...fake.billing, catalog_revision: fake.relay.catalogRevision, dashboard_url: fake.dashboardUrl } });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me/quotas") {
      fake.quotaReads += 1;
      return json(200, { data: fake.quotas });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me/catalog") {
      fake.relay.catalogReads += 1;
      const models = fake.relay.models ?? RELAY_MODELS;
      const digest = createHash("sha256")
        .update(JSON.stringify({ rev: fake.relay.catalogRevision, hrev: fake.relay.healthRevision, erev: fake.relay.entitlementRevision, plan: fake.billing.current?.plan_key ?? null, models }))
        .digest("hex")
        .slice(0, 16);
      const etag = `W/"${fake.relay.catalogRevision.slice(0, 16)}-${fake.relay.healthRevision.slice(0, 16)}-${fake.relay.entitlementRevision}-${digest}"`;
      if (request.headers["if-none-match"] === etag) {
        fake.relay.catalog304s += 1;
        response.writeHead(304, { etag, "x-catalog-revision": fake.relay.catalogRevision });
        return void response.end();
      }
      response.writeHead(200, { "content-type": "application/json", etag, "x-catalog-revision": fake.relay.catalogRevision });
      return void response.end(
        JSON.stringify({
          data: {
            catalog_revision: fake.relay.catalogRevision,
            health_revision: fake.relay.healthRevision,
            entitlement_revision: fake.relay.entitlementRevision,
            current_plan_key: fake.billing.current?.plan_key ?? null,
            models,
          },
        }),
      );
    }
    if (request.method === "POST" && url.pathname === "/api/v1/me/relay-credentials") {
      fake.relay.credentials++;
      return json(200, {
        data: {
          credential_id: `cred_${fake.relay.credentials}`,
          relay_origin: `${fake.url}/relay`,
          api_key: fake.relay.key,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          catalog_revision: fake.relay.catalogRevision,
          dashboard_url: fake.dashboardUrl,
        },
      });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/billing/reconcile") {
      fake.reconcileCalls += 1;
      const parsed = JSON.parse(received.toString("utf8") || "{}") as {
        checkout_id?: string;
        session_id?: string;
        order_id?: string;
      };
      fake.lastReconcileCheckoutId = parsed.checkout_id;
      fake.lastReconcileSessionId = parsed.session_id;
      fake.lastReconcileOrderId = parsed.order_id;
      return json(200, { data: { ...fake.billing, catalog_revision: fake.relay.catalogRevision, dashboard_url: fake.dashboardUrl } });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/billing/checkout-preview") {
      const parsed = JSON.parse(received.toString("utf8") || "{}") as {
        plan_key?: string;
        intent?: "subscribe" | "renew" | "upgrade";
        billing_mode?: "recurring" | "prepaid";
        payment_method?: "card" | "alipay" | "wechat_pay";
      };
      const plan = fake.plans.find((candidate) => candidate.key === parsed.plan_key && candidate.available);
      if (!plan) return json(400, { error: { code: "plan_unavailable", message: "Unknown or unavailable billing plan" } });
      const intent = parsed.intent ?? "subscribe";
      const method = parsed.payment_method ?? (parsed.billing_mode === "prepaid" ? "alipay" : "card");
      const mode = parsed.billing_mode ?? (method === "card" ? "recurring" : "prepaid");
      const now = Date.now();
      return json(200, {
        data: {
          intent,
          billing_mode: mode,
          payment_method: method,
          available_payment_methods: intent === "renew" ? ["alipay", "wechat_pay"] : ["card", "alipay", "wechat_pay"],
          plan_key: plan.key,
          plan_name: plan.name,
          amount_minor: plan.price_minor,
          amount: plan.price,
          currency: plan.currency,
          interval: plan.interval,
          interval_count: plan.interval_count,
          quota_usd: plan.quota_usd,
          resets_cycle: intent === "upgrade",
          effective_starts_at: new Date(now).toISOString(),
          effective_ends_at: new Date(now + 30 * 86_400_000).toISOString(),
          quote_token: `qt_checkout_${plan.key}_${intent}_${method}`,
          expires_at: new Date(now + 10 * 60_000).toISOString(),
        },
      });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/billing/checkout") {
      if (fake.checkoutError) {
        return json(fake.checkoutError.status, { error: { code: fake.checkoutError.code, message: fake.checkoutError.message } });
      }
      const parsed = JSON.parse(received.toString("utf8") || "{}") as {
        plan_key?: string;
        intent?: string;
        billing_mode?: string;
        payment_method?: string;
        quote_token?: string;
      };
      fake.lastCheckoutBody = parsed;
      const plan = fake.plans.find((candidate) => candidate.key === parsed.plan_key && candidate.available);
      if (!plan) return json(400, { error: { code: "plan_unavailable", message: "Unknown or unavailable billing plan" } });
      if (parsed.quote_token === "qt_stale") {
        return json(409, { error: { code: "quote_mismatch", message: "Quote expired; refresh preview." } });
      }
      const sessionId = `cs_test_${plan.key}`;
      const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
      const isPrepaid = parsed.billing_mode === "prepaid" || parsed.payment_method === "alipay" || parsed.payment_method === "wechat_pay";
      return json(200, {
        data: {
          checkout_id: `chk_test_${plan.key}`,
          ...(isPrepaid ? { order_id: `ord_test_${plan.key}` } : {}),
          session_id: sessionId,
          url: checkoutUrl,
          action: { type: "redirect", url: checkoutUrl },
        },
      });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/billing/portal") {
      if ((!fake.billing.current || fake.billing.current.managed_by === "admin") && !fake.billing.payment_issue && !fake.billing.has_billing_portal) {
        return json(400, { error: { code: "no_billing_account", message: "No Stripe billing account is connected." } });
      }
      return json(200, { data: { url: "https://billing.stripe.com/p/session/bps_test_123" } });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/billing/change-preview") {
      const parsed = JSON.parse(received.toString("utf8") || "{}") as { plan_key?: string };
      const target = fake.plans.find((candidate) => candidate.key === parsed.plan_key && candidate.available);
      if (!target || !fake.billing.current) {
        return json(400, { error: { code: "plan_unavailable", message: "Plan change unavailable" } });
      }
      const isUpgrade = target.price_minor > (fake.billing.current.price_minor ?? 0);
      return json(200, {
        data: {
          kind: isUpgrade ? "upgrade" : "downgrade",
          current_plan_key: fake.billing.current.plan_key,
          target_plan_key: target.key,
          target_plan_name: target.name,
          immediate_charge_minor: isUpgrade ? target.price_minor : 0,
          currency: target.currency,
          effective_at: isUpgrade ? new Date().toISOString() : (fake.billing.current.period.ends_at ?? new Date().toISOString()),
          new_quota_usd: target.quota_usd,
          resets_cycle: isUpgrade,
          quote_token: `qt_${fake.billing.current.plan_key}_to_${target.key}`,
        },
      });
    }
    if (request.method === "PUT" && url.pathname === "/api/v1/billing/change") {
      const parsed = JSON.parse(received.toString("utf8") || "{}") as { plan_key?: string; quote_token?: string };
      const target = fake.plans.find((candidate) => candidate.key === parsed.plan_key && candidate.available);
      if (!target || !fake.billing.current) {
        return json(400, { error: { code: "plan_unavailable", message: "Plan change unavailable" } });
      }
      if (!parsed.quote_token) {
        return json(400, { error: { code: "invalid_request", message: "quote_token from change-preview is required" } });
      }
      if (parsed.quote_token === "qt_stale") {
        return json(409, { error: { code: "quote_mismatch", message: "Quote expired; refresh preview." } });
      }
      const isUpgrade = target.price_minor > (fake.billing.current.price_minor ?? 0);
      if (isUpgrade) {
        fake.relay.entitlementRevision += 1;
        fake.billing = {
          ...fake.billing,
          current: {
            ...fake.billing.current,
            plan_key: target.key,
            plan_name: target.name,
            price_minor: target.price_minor,
            price: target.price,
            pending_change: null,
          },
        };
      } else {
        fake.billing = {
          ...fake.billing,
          current: {
            ...fake.billing.current,
            pending_change: {
              plan_key: target.key,
              plan_name: target.name,
              effective_at: fake.billing.current.period.ends_at ?? new Date().toISOString(),
              kind: "downgrade",
            },
          },
        };
      }
      return json(200, { data: { ...fake.billing, dashboard_url: fake.dashboardUrl } });
    }
    if (request.method === "DELETE" && url.pathname === "/api/v1/billing/change") {
      if (fake.billing.current) {
        fake.billing = {
          ...fake.billing,
          current: { ...fake.billing.current, pending_change: null },
        };
      }
      return json(200, { data: { ...fake.billing, dashboard_url: fake.dashboardUrl } });
    }
    if (request.method === "GET" && url.pathname === "/api/v1/me/usage") {
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const limit = Math.max(1, Number(url.searchParams.get("limit") ?? 20));
      const pages = Math.max(1, Math.ceil(fake.usage.logs.length / limit));
      const shown = fake.usage.logs.slice((Math.min(page, pages) - 1) * limit, Math.min(page, pages) * limit);
      const totalSpend = fake.usage.logs.reduce((sum, log) => sum + log.amount, 0);
      const totalTokens = fake.usage.logs.reduce((sum, log) => sum + log.in + log.out, 0);
      return json(200, {
        data: {
          summary: {
            total_spend_usd: totalSpend,
            total_charged_units: Math.round(totalSpend * 500_000),
            total_tokens: totalTokens,
            total_requests: fake.usage.logs.length,
            range_days: 30,
          },
          records: shown.map((log, index) => ({
            operation_id: `op_${index + 1}`,
            credential_id: "cred_1",
            key_name: log.keyName ?? "ohmygame",
            model_id: log.model,
            modality: "text",
            input_tokens: log.in,
            output_tokens: log.out,
            charged_units: Math.round(log.amount * 500_000),
            amount_usd: log.amount,
            multiplier: 1,
            status: "settled",
            occurred_at: log.at,
          })),
          cloud_3d_jobs: [],
          pagination: { page: Math.min(page, pages), limit, total: fake.usage.logs.length, total_pages: pages },
          currency: "USD",
        },
      });
    }
    // Cloud Voxa3D jobs (`/api/v1/cloud/jobs`).
    if (request.method === "POST" && url.pathname === "/api/v1/cloud/jobs") {
      const idem = String(request.headers["idempotency-key"] ?? "");
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(idem)) {
        return json(400, { error: "invalid_idempotency_key", message: "Idempotency-Key must match ^[A-Za-z0-9_-]{16,100}$" });
      }
      const parsed = JSON.parse(received.toString("utf8") || "{}") as {
        provider?: string;
        modelId?: string;
        images?: { mediaType: string; data: string }[];
        targetPolycount?: number;
        texture?: boolean;
        pbr?: boolean;
        prompt?: unknown;
      };
      const voxa = parsed.provider === "cloud-voxa3d";
      if (
        !parsed.provider || !parsed.modelId ||
        (parsed.prompt !== undefined && (!voxa || typeof parsed.prompt !== "string" || !parsed.prompt.trim())) ||
        (!parsed.prompt && !parsed.images?.length) ||
        (parsed.images !== undefined && (!Array.isArray(parsed.images) || !parsed.images.length || parsed.images.length > (voxa ? 1 : 5) ||
          parsed.images.some((img) => img.mediaType !== "image/png" && img.mediaType !== "image/jpeg")))
      ) {
        return json(400, { error: "validation_failed", message: "Invalid 3D model input" });
      }
      const known = fake.cloudJobs.created.find((job) => job.idempotencyKey === idem);
      if (known) return json(200, { data: { id: known.id, provider: known.provider, modelId: known.modelId, status: "queued", pollAfterMs: 50 } });
      const id = `cjob_${fake.cloudJobs.created.length + 1}`;
      fake.cloudJobs.created.push({
        id,
        provider: parsed.provider,
        modelId: parsed.modelId,
        idempotencyKey: idem,
        images: parsed.images ?? [],
        ...(typeof parsed.prompt === "string" ? { prompt: parsed.prompt } : {}),
        ...(parsed.targetPolycount !== undefined ? { targetPolycount: parsed.targetPolycount } : {}),
        ...(parsed.texture !== undefined ? { texture: parsed.texture } : {}),
        ...(parsed.pbr !== undefined ? { pbr: parsed.pbr } : {}),
      });
      const finalStatus = fake.cloudJobs.nextStatus ?? "succeeded";
      fake.cloudJobs.statusById.set(id, finalStatus);
      if (fake.cloudJobs.nextMessage) fake.cloudJobs.messageById.set(id, fake.cloudJobs.nextMessage);
      if (fake.cloudJobs.loseAnswer) {
        fake.cloudJobs.loseAnswer = false;
        return void request.socket.destroy();
      }
      return json(200, {
        data: { id, provider: parsed.provider, modelId: parsed.modelId, status: "queued", pollAfterMs: 50 },
      });
    }
    const cloudJobResult = /^\/api\/v1\/cloud\/jobs\/([^/]+)\/result$/.exec(url.pathname);
    if (request.method === "GET" && cloudJobResult) {
      response.writeHead(200, { "content-type": "model/gltf-binary", "content-length": fake.cloudJobs.glbBytes.length });
      return void response.end(fake.cloudJobs.glbBytes);
    }
    const cloudJobGet = /^\/api\/v1\/cloud\/jobs\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && cloudJobGet) {
      const id = cloudJobGet[1]!;
      const created = fake.cloudJobs.created.find((j) => j.id === id);
      const status = fake.cloudJobs.statusById.get(id) ?? "succeeded";
      const message = fake.cloudJobs.messageById.get(id);
      return json(200, {
        data: {
          id,
          provider: created?.provider ?? "cloud-voxa3d",
          modelId: created?.modelId ?? "Gen-2.5-Medium",
          status,
          pollAfterMs: 50,
          ...(message ? { message } : {}),
        },
      });
    }
    const shown = (game: FakeGame) => ({
      id: game.id,
      publisherId: FAKE_USER.id,
      title: game.title,
      description: game.description ?? "",
      name: game.name ?? game.id,
      playUrl: `${fake.url}/play/${game.id}/`,
      pageUrl: `https://ohmygame.example/g/${game.name ?? game.id}`,
      currentDeploymentId: game.deployments.length ? `deployment-${game.deployments.length}` : null,
      ...(game.deploymentStatus ? { deploymentStatus: game.deploymentStatus } : {}),
    });
    const [, , what, id, sub] = url.pathname.split("/");
    // The account's shared games: the ones with a version, as the community knows them.
    if (request.method === "GET" && what === "me" && id === "games" && !sub)
      return json(200, {
        author: { id: FAKE_USER.id, displayName: FAKE_USER.name },
        totalLikes: 0,
        games: [...fake.games.values()]
          .filter((game) => game.deployments.length)
          .map((game) => ({ ...shown(game), deploymentId: `deployment-${game.deployments.length}`, listingStatus: game.listed ? "listed" : "unlisted", publishedAt: game.updatedAt, updatedAt: game.updatedAt })),
      });
    // Page names, as the cloud's game-names contract has them: free, or this game's own (an old name of it too).
    const holder = (name: string) => [...fake.games.values()].find((game) => (game.name ?? game.id) === name || game.oldNames?.includes(name));
    const nameProblem = (name: string) => (!/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(name) ? "invalid" : ["admin", "play", "games"].includes(name) ? "reserved" : undefined);
    if (request.method === "GET" && what === "game-names" && id) {
      const name = decodeURIComponent(id).trim().toLowerCase();
      const problem = nameProblem(name);
      if (problem) return json(200, { name, available: false, reason: problem });
      const held = holder(name);
      return json(200, held && held.id !== url.searchParams.get("gameId") ? { name, available: false, reason: "taken" } : { name, available: true });
    }
    if (what !== "games") return json(404, { error: { code: "not_found", message: "No route" } });
    if (request.method === "POST" && !id) {
      if (!request.headers["idempotency-key"]) return json(400, { error: { code: "validation_failed", message: "Idempotency-Key header is required" } });
      const about = JSON.parse(received.toString()) as { title: string; description?: string };
      const game: FakeGame = { id: `game-${++made}`, title: about.title, description: about.description?.trim() ?? "", deployments: [] };
      fake.games.set(game.id, game);
      return json(201, shown(game));
    }
    const game = fake.games.get(id!);
    if (!game) return json(404, { error: { code: "not_found", message: "Game not found" } });
    if (request.method === "GET" && !sub) return json(200, shown(game));
    if (request.method === "PUT" && !sub) {
      const about = JSON.parse(received.toString()) as { title: string; description?: string };
      if (!about.title?.trim()) return json(400, { error: { code: "validation_failed", message: "title must not be empty" } });
      // As the cloud: a description left out is none.
      Object.assign(game, { title: about.title.trim(), description: about.description?.trim() ?? "" });
      return json(200, shown(game));
    }
    if (request.method === "PUT" && sub === "name") {
      const name = (JSON.parse(received.toString()) as { name: string }).name.trim().toLowerCase();
      const problem = nameProblem(name);
      if (problem === "invalid") return json(400, { error: { code: "name_invalid", message: "Use 3 to 32 lowercase letters, digits and hyphens, starting and ending with a letter or digit." } });
      if (problem) return json(400, { error: { code: "name_reserved", message: "This name is reserved." } });
      if (!game.deployments.length) return json(409, { error: { code: "conflict", message: "Publish the game before naming it." } });
      const held = holder(name);
      if (held && held.id !== game.id) return json(409, { error: { code: "name_taken", message: "Another game has this name." } });
      // The name it had keeps leading to it until the next rename.
      game.oldNames = [game.name ?? game.id];
      game.name = name;
      return json(200, shown(game));
    }
    if (request.method === "DELETE" && !sub) {
      fake.games.delete(game.id);
      return json(204);
    }
    if (request.method === "PUT" && sub === "listing") {
      if (!game.deployments.length) return json(409, { error: { code: "conflict", message: "Game must be published before it can be listed" } });
      if (fake.refuseListing) return json(422, { error: { code: "invalid_request", message: fake.refuseListing } });
      game.listed = (JSON.parse(received.toString()) as { status: string }).status === "listed";
      return json(200, { status: game.listed ? "listed" : "unlisted" });
    }
    if (request.method === "POST" && sub === "deployments") {
      const form = await new Response(received, { headers: { "content-type": String(request.headers["content-type"]) } }).formData();
      const metadata = JSON.parse(String(form.get("metadata"))) as { artifactSha256: string; artifactBytes: number };
      const artifact = form.get("artifact") as File;
      const zip = Buffer.from(await artifact.arrayBuffer());
      if (artifact.type !== "application/zip" || createHash("sha256").update(zip).digest("hex") !== metadata.artifactSha256 || zip.length !== metadata.artifactBytes)
        return json(400, { error: { code: "validation_failed", message: "Artifact digest or byte length does not match metadata" } });
      game.deployments.push(zip);
      if (game.deploymentStatus) game.deploymentStatus = "ready";
      game.updatedAt = new Date(Date.now() + game.deployments.length).toISOString();
      return json(201, { game: shown(game), deployment: { id: `deployment-${game.deployments.length}`, gameId: game.id, publishedAt: new Date().toISOString() } });
    }
    json(404, { error: { code: "not_found", message: "No route" } });
  });
  const fake: FakeCloud = {
    url: await listen(server),
    dashboardUrl: "https://account.ohmygame.ai",
    billingReads: 0,
    quotaReads: 0,
    reconcileCalls: 0,
    billingDelayMs: 0,
    seen: [],
    games: new Map(),
    others: [],
    liked: new Set(),
    comments: new Map(),
    commentPage: 20,
    relay: {
      key: "sk-relay-1",
      credentials: 0,
      broke: false,
      catalogRevision: "sha256:cat-v1",
      healthRevision: "sha256:health-v1",
      entitlementRevision: 1,
      catalogReads: 0,
      catalog304s: 0,
      plans304s: 0,
      seen: [],
    },
    billing: {
      account_status: "active",
      state: "active",
      catalog_revision: "sha256:cat-v1",
      currency: "USD",
      current: {
        id: "sub_test_1",
        plan_key: "plus",
        plan_name: "Plus",
        managed_by: "stripe",
        price_minor: 2000,
        price: 20,
        interval: "month",
        interval_count: 1,
        status: "active",
        cancel_at_period_end: false,
        period: {
          started_at: "2026-12-05T00:00:00.000Z",
          ends_at: "2027-01-05T00:00:00.000Z",
          renews_at: "2027-01-05T00:00:00.000Z",
        },
        pending_change: null,
      },
      fulfillment: {
        state: "synced",
        desired_revision: 1,
        applied_revision: 1,
        since: null,
      },
      payment_issue: null,
      paused: null,
      allowed_actions: ["manage_payment", "upgrade", "downgrade", "cancel"],
      has_billing_portal: true,
    },
    quotas: {
      revision: "1",
      as_of: "2026-12-21T06:00:00.000Z",
      stale: false,
      buckets: [
        {
          id: "inv_1",
          kind: "included",
          unit: "usd_quota",
          units_per_usd: 500_000,
          total: 15_000_000,
          used: 2_250_000,
          reserved: 0,
          available: 12_750_000,
          total_usd: 30,
          used_usd: 4.5,
          reserved_usd: 0,
          remaining_usd: 25.5,
          resets_at: "2027-01-05T00:00:00.000Z",
          expires_at: "2027-01-05T00:00:00.000Z",
        },
      ],
    },
    freeTier: {
      cloud_3d_daily_credits: 0,
      models: [
        {
          id: "textured",
          name: "Voxa3D Textured",
          provider: "cloud-voxa3d",
          capability: "3d",
          estimated_credits: 35,
        },
      ],
    },
    plans: [
      {
        key: "plus",
        name: "Plus",
        description: "For everyday building",
        sort_order: 1,
        price_minor: 2000,
        price: 20,
        currency: "USD",
        interval: "month",
        interval_count: 1,
        quota_usd: 30,
        cloud_3d_daily_credits: 0,
        available: true,
        models: RELAY_MODELS.map((m) => ({
          id: m.id,
          name: m.name,
          vendor: m.vendor,
          multiplier: m.active_multiplier ?? 1,
          modalities: m.modalities,
          endpoints: m.endpoints,
          routable: m.routable,
          health: m.health,
        })),
      },
      {
        key: "pro",
        name: "Pro",
        description: "For all-day building",
        sort_order: 2,
        price_minor: 6000,
        price: 60,
        currency: "USD",
        interval: "month",
        interval_count: 1,
        quota_usd: 100,
        cloud_3d_daily_credits: 0,
        available: true,
        models: RELAY_MODELS.map((m) => ({
          id: m.id,
          name: m.name,
          vendor: m.vendor,
          multiplier: m.active_multiplier ?? 1,
          modalities: m.modalities,
          endpoints: m.endpoints,
          routable: m.routable,
          health: m.health,
        })),
      },
    ],
    cloudJobs: {
      created: [],
      statusById: new Map(),
      messageById: new Map(),
      glbBytes: Buffer.from("glTF\x02\x00\x00\x00"),
    },
    usage: { logs: [{ model: "gpt-5.1", in: 1200, out: 300, amount: 0.0042, at: "2026-12-05T10:30:00.000Z" }, { model: "gpt-image-1", in: 40, out: 0, amount: 0.04, at: "2026-12-04T09:00:00.000Z" }] },
    close: closing(server),
  };
  return fake;
}

export interface FakeExamples {
  /** Set as examples.url (OMG_EXAMPLES_URL). */
  url: string;
  /** Paths asked for, in order. */
  seen: string[];
  close(): Promise<void>;
}

/**
 * Where OhMyGame publishes example games (updates.ohmygame.ai/desktop/examples-v1/): <commit>/manifest.json gives
 * each archive's SHA-256 and size, and <commit>/<sha256>.zip is the archive. `archives` maps "<id>/files" or
 * "<id>/play" to the zip's bytes; `tamper` serves other bytes than the manifest promises for that key.
 */
export async function fakeExamples(commit: string, archives: Record<string, Buffer>, tamper?: string): Promise<FakeExamples> {
  const records = Object.fromEntries(Object.entries(archives).map(([key, bytes]) => [key, { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }]));
  const byHash = new Map(Object.entries(archives).map(([key, bytes]) => [records[key]!.sha256, key === tamper ? Buffer.concat([bytes.subarray(0, -1), Buffer.from([bytes.at(-1)! ^ 1])]) : bytes]));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://examples");
    fake.seen.push(url.pathname);
    const [, folder, file] = url.pathname.split("/");
    if (folder === commit && file === "manifest.json") return reply(response)(200, { version: 1, commit, archives: records });
    const bytes = folder === commit ? byHash.get(file?.replace(/\.zip$/, "") ?? "") : undefined;
    if (!bytes) return reply(response)(404, { error: "not found" });
    response.writeHead(200, { "content-type": "application/zip", "content-length": bytes.length });
    response.end(bytes);
  });
  const fake: FakeExamples = { url: `${await listen(server)}/`, seen: [], close: closing(server) };
  return fake;
}

export interface FakeProxy {
  url: string;
  /** Each request as its first line: `GET http://host/path` or `CONNECT host:443`. */
  seen: string[];
  close(): Promise<void>;
}

/**
 * An HTTP proxy that reaches nothing: a plain request gets `answers[path]` (404 otherwise), a tunnel (CONNECT, for
 * https) is refused. Enough to see that requests went through it, without the internet.
 */
export async function fakeProxy(answers: Record<string, string> = {}): Promise<FakeProxy> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    const answer = answers[new URL(request.url ?? "/", "http://x").pathname];
    response.writeHead(answer === undefined ? 404 : 200, { "content-type": "text/plain" });
    response.end(answer ?? "not here");
  });
  server.on("connect", (request, socket) => {
    seen.push(`CONNECT ${request.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const url = await listen(server);
  return { url, seen, close: closing(server) };
}

export interface FakeModel {
  /** The OpenAI-style base URL, ending in /v1. */
  url: string;
  /** Each request: the model asked for, the messages sent, the key it came with, its reasoning effort if any, and a chat's headers. */
  requests: { model: string; messages: Record<string, any>[]; key?: string; effort?: string; headers?: IncomingHttpHeaders }[];
  close(): Promise<void>;
}

/**
 * A language model speaking OpenAI's chat completions (streamed), as Pi calls it (M25). What it answers depends on
 * the person's last message:
 *   which model       says the model asked for
 *   look at these     says how many pictures came
 *   edit the notes    writes notes.txt with its `write` tool, then says "Wrote it."
 *   work slowly       runs `sleep 2`, then answers the last message as below
 *   spend some money  runs `omg test slow 10`, then says what it printed
 *   run the cleanup, run it again   runs `rm -rf build`, then says what the tool said
 *   write outside     writes ../outside.txt, then says what the tool said
 *   slow please       writes a line every 50 ms, up to 200, until the request is dropped
 *   fail please       refuses with a 400
 * Anything else: "You said: <message>". Each answer reports 1,000 tokens in (800 from cache) and 50 out.
 */
/** The game the fake model writes when asked to "make a dodge game": the arrow keys move a square. */
const DODGE = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Dodge</title></head>
  <body style="margin:0;background:#111">
    <canvas id="screen" width="320" height="240"></canvas>
    <script>
      const screen = document.getElementById("screen").getContext("2d");
      window.game = { x: 150, frames: 0 };
      addEventListener("keydown", (event) => {
        if (event.key === "ArrowRight") game.x += 10;
        if (event.key === "ArrowLeft") game.x -= 10;
      });
      (function frame() {
        game.frames++;
        screen.fillStyle = "#111";
        screen.fillRect(0, 0, 320, 240);
        screen.fillStyle = "#4ade80";
        screen.fillRect(game.x, 200, 20, 20);
        requestAnimationFrame(frame);
      })();
    </script>
  </body>
</html>
`;

/** A 1×1 PNG, as base64. */
export const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export async function fakeModel(): Promise<FakeModel> {
  const requests: FakeModel["requests"] = [];
  let retried = 0;
  let planAttempts = 0;
  const server = createServer(async (request, response) => {
    // As an OpenAI-compatible service: the models it lists, and an Images API that draws a pixel.
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      requests.push({ model: "", messages: [], ...(request.headers.authorization ? { key: request.headers.authorization } : {}) });
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ object: "list", data: [{ id: "listed-1" }, { id: "listed-2" }] }));
    }
    // Pi also refreshes OpenRouter's GET /models/user in the background. An unsupported
    // lookup must not be recorded or answered as a chat completion.
    if (request.method !== "POST") {
      response.writeHead(404);
      return response.end();
    }
    if (request.url?.endsWith("/images/generations")) {
      const asked = JSON.parse((await body(request)).toString()) as { model: string; prompt: string; size?: string };
      requests.push({ model: asked.model, messages: [{ role: "user", content: `${asked.prompt} (${asked.size})` }], ...(request.headers.authorization ? { key: request.headers.authorization } : {}) });
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ data: [{ b64_json: PIXEL }] }));
    }
    const sent = JSON.parse((await body(request)).toString() || "{}") as { model: string; messages: Record<string, any>[]; reasoning_effort?: string };
    requests.push({ model: sent.model, messages: sent.messages, ...(request.headers.authorization ? { key: request.headers.authorization } : {}), ...(sent.reasoning_effort ? { effort: sent.reasoning_effort } : {}), headers: request.headers });
    const messages = sent.messages ?? [];
    const lastUser = messages.findLast((message) => message.role === "user");
    const parts: Record<string, any>[] = typeof lastUser?.content === "string" ? [{ type: "text", text: lastUser.content }] : (lastUser?.content ?? []);
    const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("");
    const afterTool = messages.at(-1)?.role === "tool";
    const toolOutput = afterTool ? String(messages.at(-1)!.content ?? "") : "";
    if (text.includes("fail please")) {
      response.writeHead(400, { "content-type": "application/json" });
      return response.end(JSON.stringify({ error: { message: "The fake model refused.", type: "invalid_request_error" } }));
    }
    if (text.includes("retry once") && retried++ === 0) {
      response.writeHead(429, { "content-type": "application/json" });
      return response.end(JSON.stringify({ error: { message: "Selected model is at capacity", type: "rate_limit_error" } }));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (value: object) => response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", model: sent.model, ...value })}\n\n`);
    const delta = (value: object, finish: string | null = null) => chunk({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
    const end = (finish: string) => {
      delta({}, finish);
      chunk({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 800 } } });
      response.end("data: [DONE]\n\n");
    };
    const say = (words: string) => {
      delta({ role: "assistant", content: words });
      end("stop");
    };
    const call = (name: string, args: object) => {
      delta({ role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      end("tool_calls");
    };
    if (text.includes("retry a partial plan")) {
      if (!afterTool) {
        planAttempts = 0;
        delta({ role: "assistant", content: "First step. " });
        return call("read", { path: "ohmygame.json" });
      }
      if (planAttempts++ === 0) {
        delta({ role: "assistant", content: "Discard this fragment." });
        return response.end(); // EOF before finish_reason makes Pi retry this message.
      }
      return say("Last step.");
    }
    if (text.includes("which model")) return say(`Model: ${sent.model}`);
    if (text.includes("make a dodge game")) return afterTool ? say("Made it: the arrow keys move the green square.") : call("write", { path: "index.html", content: DODGE });
    if (text.includes("look at these")) return say(`You said: ${text} (pictures: ${parts.filter((part) => part.type === "image_url").length})`);
    if (text.includes("edit the notes")) return afterTool ? say("Wrote it.") : call("write", { path: "notes.txt", content: "hi\n" });
    if (text.includes("work slowly") && !afterTool) return call("bash", { command: "sleep 2" });
    if (text.includes("run the cleanup") || text.includes("run it again")) return afterTool ? say(`Tool said: ${toolOutput}`) : call("bash", { command: "rm -rf build" });
    if (text.includes("write outside")) return afterTool ? say(`Tool said: ${toolOutput}`) : call("write", { path: "../outside.txt", content: "x\n" });
    if (text.includes("spend some money")) return afterTool ? say(`omg said: ${toolOutput.trim().split("\n").at(-1)}`) : call("bash", { command: "omg test slow 10" });
    if (text.includes("ask choices"))
      return afterTool
        ? say(`Asked: ${toolOutput}`)
        : call("ask_questions", {
            questions: [
              { question: "Which style?", header: "Style", options: [{ label: "Pixel art" }, { label: "Hand-drawn" }] },
              { question: "Hero name?" },
            ],
          });
    if (text.includes("slow please")) {
      let line = 0;
      const timer = setInterval(() => {
        if (++line > 200) {
          clearInterval(timer);
          return end("stop");
        }
        delta({ role: "assistant", content: `${line}\n` });
      }, 50);
      response.once("close", () => clearInterval(timer));
      return;
    }
    say(`You said: ${text}`);
  });
  const url = await listen(server);
  return { url: `${url}/v1`, requests, close: closing(server) };
}

export interface FakeSkillsMarket {
  /** Set as skills.url (OMG_SKILLS_URL). */
  url: string;
  /** Set as OMG_SKILLS_KEYS: the key its releases are signed with. */
  keys: string;
  close(): Promise<void>;
}

/**
 * OhMyGame's Skills market (skills.ohmygame.ai, index v2) with three signed Skills by "ada": juice (which links to
 * feel) and feel make the collection "Arcade kit", dash is on its own. Each release is a zip of its folder.
 */
export async function fakeSkillsMarket(): Promise<FakeSkillsMarket> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const work = mkdtempSync(path.join(os.tmpdir(), "omg-fake-skills-"));
  const files = new Map<string, Buffer>();
  const server = createServer((request, response) => {
    const bytes = files.get(new URL(request.url ?? "/", "http://skills").pathname);
    if (!bytes) return reply(response)(404, { error: "not found" });
    response.writeHead(200, { "content-type": request.url!.endsWith(".zip") ? "application/zip" : "application/json" });
    response.end(bytes);
  });
  const origin = await listen(server);
  const about: Record<string, string> = { juice: "Makes hits land with a pause, a shake and a flash.", feel: "Tunes jumps and movement so the controls feel tight.", dash: "Adds a quick dash with a short cooldown." };
  const skills = [];
  for (const name of ["juice", "feel", "dash"]) {
    mkdirSync(path.join(work, name, name), { recursive: true });
    const text = `---\nname: ${name}\ndescription: ${about[name]}\n---\n\n# ${name}\n\n${about[name]}\n`;
    writeFileSync(path.join(work, name, name, "SKILL.md"), text);
    const zip = path.join(work, `${name}.zip`);
    await writeZip(path.join(work, name), [{ path: `${name}/SKILL.md`, bytes: Buffer.byteLength(text) }], zip);
    const bytes = readFileSync(zip);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.set(`/skills/packages/${name}.zip`, bytes);
    const id = `ada/${name}`;
    const version = "0123456789abcdef";
    const signature = sign(null, Buffer.from(`ohmygame-skill-release:2\n${id}\n${version}\n${sha256}`), privateKey).toString("base64");
    skills.push({
      id, name, publisher: "ada", description: about[name], categories: ["feel"], scripts: false, size: bytes.length,
      ...(name === "dash" ? {} : { collection: "ada/arcade-kit" }), ...(name === "juice" ? { links: ["ada/feel"] } : {}),
      release: { id, version, url: `${origin}/skills/packages/${name}.zip`, size: bytes.length, sha256, key: "fake-1", signature },
    });
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 20 });
  const index = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    categories: [{ id: "feel", name: { en: "Game feel", "zh-CN": "手感" } }],
    publishers: {},
    collections: [{ id: "ada/arcade-kit", publisher: "ada", title: "Arcade kit", description: "Hits and controls for an arcade game.", skills: ["ada/juice", "ada/feel"] }],
    skills,
  }));
  const digest = createHash("sha256").update(index).digest("hex");
  files.set(`/skills/v2/index.${digest}.json`, index);
  files.set("/skills/v2/index.json", Buffer.from(JSON.stringify({ schemaVersion: 1, latest: `index.${digest}.json`, sha256: digest })));
  return { url: `${origin}/skills/v2/index.json`, keys: JSON.stringify({ "fake-1": publicKey.export({ format: "der", type: "spki" }).toString("base64") }), close: closing(server) };
}

export interface FakePluginIndex {
  /** The pointer: plugins.url. */
  url: string;
  /** OMG_PLUGINS_KEYS. */
  keys: string;
  /** Paths asked for, in order. */
  requests: string[];
  /** Makes the mirror or GitHub answer 503, or (`tamper`) serve other bytes than were signed. */
  fail: { mirror: boolean; github: boolean; tamper: boolean; index: boolean };
  /** Publishes another version of ada/tint, as the index job would after a release. */
  release(version: string): void;
  /** Lists another plugin, with what the index says about it (`plugin`), released from `repository`. */
  add(id: string, version: string, description: string, plugin: Record<string, unknown>, repository: string, entriesSource?: string): void;
  /** Sets the GitHub star count reported for `repository` in the index. */
  setStars(repository: string, stars: number): void;
  /** Signs the v3 pointer snapshot with optional version, expiry, or tampered signature (for anti-rollback/expiry tests). */
  setSnapshot(options?: { snapshotVersion?: number; generatedAt?: string; expiresAt?: string; tamper?: boolean }): void;
  close(): Promise<void>;
}

/**
 * Next's plugin index (src/plugins/market.ts) as the index job would write it: ada/tint (a plugin with one entry and a
 * key for api.tint.test), a version whose signature doesn't check, a rejected one, and bob/openai, named as a plugin
 * that comes with OhMyGame. Archives on a mirror and on "GitHub", both paths here.
 */
export async function fakePluginIndex(): Promise<FakePluginIndex> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const files = new Map<string, Buffer>();
  const requests: string[] = [];
  const fail = { mirror: false, github: false, tamper: false, index: false };
  const server = createServer((request, response) => {
    const at = new URL(request.url ?? "/", "http://plugins").pathname;
    requests.push(at);
    if ((fail.mirror && at.startsWith("/plugins/mirror/")) || (fail.github && at.startsWith("/github/")) || (fail.index && at.startsWith("/plugins/v3/index"))) return reply(response)(503, { error: "down" });
    const bytes = files.get(at);
    if (!bytes) return reply(response)(404, { error: "not found" });
    response.writeHead(200);
    response.end(fail.tamper && at.endsWith(".tar.gz") ? Buffer.concat([bytes, Buffer.from("x")]) : bytes);
  });
  const origin = await listen(server);
  const work = mkdtempSync(path.join(os.tmpdir(), "omg-fake-plugins-"));
  const versions: unknown[] = [];
  /** A release of `id` from `repository`, packed, kept on the mirror and GitHub, and signed (with another key when `forged`). */
  const publish = (
    id: string,
    version: string,
    description: string,
    extra: Record<string, unknown> = {},
    forged = false,
    repository = `${id.split("/")[0]}/${id.split("/")[1]}-plugin`,
    entriesSource?: string,
  ) => {
    const name = id.split("/")[1]!;
    const folder = path.join(work, `${name}-${version}`, name);
    mkdirSync(folder, { recursive: true });
    const secrets = (extra.secrets as Record<string, unknown> | undefined) ?? { apiKey: { about: "Tint API key, from tint.test", hosts: ["api.tint.test"] } };
    const needs = typeof extra.minAppVersion === "string" ? { minAppVersion: extra.minAppVersion } : {};
    writeFileSync(path.join(folder, "omg-plugin.json"), JSON.stringify({ name, version, ...needs, description, secrets, uses: ["project_files"], entries: "./entries.mjs" }));
    writeFileSync(path.join(folder, "entries.mjs"), entriesSource ?? `export default [{ name: "hello", summary: "Say hello", risk: "read", run: async () => "Hello from ${id} ${version}" }];`);
    const archive = path.join(work, `${name}-${version}.tar.gz`);
    execFileSync(TAR, ["-czf", archive, "-C", path.dirname(folder), name]);
    const bytes = readFileSync(archive);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.set(`/plugins/mirror/${id}/${version}.tar.gz`, bytes);
    files.set(`/github/${id}/${version}.tar.gz`, bytes);
    const signer = forged ? generateKeyPairSync("ed25519").privateKey : privateKey;
    const signature = sign(null, Buffer.from(`ohmygame-plugin-release:1\n${id}\n${version}\n${sha256}`), signer).toString("base64");
    versions.push({
      repository,
      tag: `v${version}`,
      commit: "0".repeat(40),
      version,
      plugin: { id, name, description, categories: ["art"], icon: "assets/tint.svg", secrets, uses: ["project_files"], code: true, ...extra },
      release: { id, version, url: `${origin}/plugins/mirror/${id}/${version}.tar.gz`, size: bytes.length, sha256, key: "fake-1", signature },
      github: `${origin}/github/${id}/${version}.tar.gz`,
    });
  };
  const repositories: Record<string, { stars?: number }> = { "ada/tint-plugin": { stars: 12 } };
  let snapshotOptions: { snapshotVersion?: number; generatedAt?: string; expiresAt?: string; tamper?: boolean } | undefined;
  const write = () => {
    const index = Buffer.from(JSON.stringify({ schemaVersion: 3, versions, repositories, featured: ["ada/tint"] }));
    const digest = createHash("sha256").update(index).digest("hex");
    const latest = `index.${digest}.json`;
    files.set(`/plugins/v3/${latest}`, index);
    const pointer: Record<string, unknown> = { schemaVersion: 3, latest, sha256: digest };
    if (snapshotOptions) {
      const snapshotVersion = snapshotOptions.snapshotVersion ?? 1;
      const generatedAt = snapshotOptions.generatedAt ?? new Date().toISOString();
      const expiresAt = snapshotOptions.expiresAt ?? new Date(Date.now() + 60 * 60_000).toISOString();
      const payload = `ohmygame-plugin-index:1\n${latest}\n${digest}\n${snapshotVersion}\n${generatedAt}\n${expiresAt}`;
      const sig = sign(null, Buffer.from(snapshotOptions.tamper ? `${payload}-tampered` : payload), privateKey).toString("base64");
      Object.assign(pointer, { snapshotVersion, generatedAt, expiresAt, key: "fake-1", signature: sig });
    }
    files.set("/plugins/v3/index.json", Buffer.from(JSON.stringify(pointer)));
  };
  files.set("/plugins/v3/assets/tint.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#c0784a"/></svg>'));
  publish("ada/tint", "0.1.0", "Tints sprites");
  publish("ada/forged", "1.0.0", "Signed with a key the market doesn't have", {}, true);
  publish("bob/openai", "9.0.0", "Not the OpenAI plugin that comes with OhMyGame");
  publish("ohmygame/sprites", "2.0.0", "OhMyGame's own, released from WhiteTowerAI", {}, false, "WhiteTowerAI/ohmygame-plugins");
  publish("ohmygame/fake", "1.0.0", "Claims to be OhMyGame's", {}, false, "mallory/ohmygame-fake");
  versions.push({ repository: "eve/bad-plugin", tag: "v1.0.0", commit: "0".repeat(40), version: "1.0.0", rejected: ["omg-plugin.json is missing"] });
  write();
  return {
    url: `${origin}/plugins/v3/index.json`,
    keys: JSON.stringify({ "fake-1": publicKey.export({ format: "der", type: "spki" }).toString("base64") }),
    requests,
    fail,
    release: (version) => {
      publish("ada/tint", version, "Tints sprites, now faster");
      write();
    },
    add: (id, version, description, plugin, repository, entriesSource) => {
      publish(id, version, description, plugin, false, repository, entriesSource);
      write();
    },
    setStars: (repository, stars) => {
      repositories[repository] = { stars };
      write();
    },
    setSnapshot: (options) => {
      snapshotOptions = options;
      write();
    },
    close: async () => {
      rmSync(work, { recursive: true, force: true, maxRetries: 20 });
      await closing(server)();
    },
  };
}
