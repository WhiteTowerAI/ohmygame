// The gateway to OhMyGame's model relay: agents on this computer send their
// model requests to <engine>/gateway/v1/..., in any of the relay's formats (OpenAI's Chat Completions and Responses,
// Anthropic's Messages), and the engine sends them on to the relay with the account's relay key, streaming the answer
// back as it comes. The relay key is traded for the account's sign-in at the cloud (`POST /api/credential`), kept as a
// secret of this engine's home and traded again when the relay stops taking it. Neither it nor the sign-in leaves the
// engine: callers prove themselves with the engine's own token (as a bearer or `x-api-key`), which agents the engine
// starts already hold, and which lasts exactly as long as this engine's address.
import { timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { type ChatModel, ENDPOINT_FILE } from "@omg/protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Type } from "typebox";
import { type AccountAccess, fetchWithTokenRetry, withAbort } from "../account/module.ts";
import { serviceUrlProblem, type Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { fetchErrorReason, netFetch } from "../core/network.ts";
import { Secret } from "../core/secrets.ts";
import { readStored, writeStored } from "../core/stored.ts";
import { mayOpenBrowser } from "../core/web.ts";
import { OHMYGAME_PROVIDER, piProvider, readDisabledProviders, setPiProvider } from "../providers/custom.ts";

/** True when the relay definitively rejected the account or subscription (401/402/403), rather than a transient failure. */
export function isRelayRefusal(cause: unknown): boolean {
  return cause instanceof EngineError && (cause.code === "auth_required" || (cause.code === "failed" && cause.retryable === false));
}

/** Where the gateway answers on the engine's address. */
export const GATEWAY_PATH = "/gateway";
/** The variable an agent the engine starts reads the gateway's key (the engine's token) from. */
export const GATEWAY_KEY_VARIABLE = "OMG_GATEWAY_KEY";
/** A chat model through the gateway, as agents' model lists name it: `ohmygame/<relay id>`. */
export const OWN_MODEL_PREFIX = "ohmygame/";
export const isOwnModel = (model: string | undefined) => Boolean(model?.startsWith(OWN_MODEL_PREFIX));
/** The relay's id of an `ohmygame/` model; any other as it is. */
export const relayModel = (model: string) => (isOwnModel(model) ? model.slice(OWN_MODEL_PREFIX.length) : model);

/** Default account dashboard origin when the cloud does not return `dashboard_url`. */
const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";
const RELAY_MODELS_FILE = "relay-models.json";

/** Endpoint types reported by New API `/v1/models` that serve chat completions/messages. */
const CHAT_ENDPOINTS = new Set(["openai", "openai-response", "anthropic", "gemini"]);
/** Endpoint types that mark a dedicated non-chat model even when the relay also exposes it on a chat route. */
const NON_CHAT_ENDPOINTS = new Set(["image-generation", "openai-video", "video-generation", "embeddings", "rerank", "jina-rerank", "tts", "stt", "moderation"]);
/** Fallback patterns when an older relay omits `supported_endpoint_types`. */
const IMAGE_MODEL = /image|dall-e|seedream|flux|imagen|kolors|nano-banana/i;
const NOT_CHAT = /embed|tts|whisper|moderation|sora|seedance|video|rerank|audio|speech|3d/i;

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const CREDENTIAL_TIMEOUT_MS = 20_000;
const USAGE_TIMEOUT_MS = 15_000;
const MODELS_TTL_MS = 5 * 60_000;
const PERSISTED_MODELS_TTL_MS = 30 * 60_000;
/** Request headers not passed on: the caller's own sign-in, and what belongs to its connection. */
const DROPPED_REQUEST = new Set(["authorization", "x-api-key", "cookie", "host", "connection", "content-length", "transfer-encoding", "accept-encoding", "origin", "referer", "keep-alive", "upgrade", "proxy-authorization"]);
/** Response headers not passed back: fetch has undone the encoding and the length changes with it. */
const DROPPED_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

interface Credential {
  version: 1;
  /** The cloud and the account it was traded for: another one's doesn't count. */
  cloud: string;
  user: string;
  baseUrl: string;
  apiKey: string;
  dashboardUrl?: string;
}

export interface RelayModel {
  id: string;
  owned_by?: string;
  supported_endpoint_types?: string[];
}

interface StoredRelayModels {
  models: RelayModel[];
  syncedAt?: number;
  user?: string;
  cloud?: string;
}

interface AccountPlan {
  key: string;
  new_api_plan_id?: number;
  name: string;
  description: string;
  subtitle?: string;
  price: number;
  currency: string;
  duration_unit?: string;
  duration_value?: number;
  quota?: number;
  /** compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud exposes `monthly_credits` instead of `quota`. */
  monthly_credits?: number;
  models?: { id: string; multiplier: number }[];
  available: boolean;
}

export interface AccountSubscription {
  account_status: "active" | "unavailable";
  currency: string;
  current: {
    plan_key: string;
    plan_name: string;
    price?: number;
    /** compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud exposes `monthly_credits` instead of `price`. */
    monthly_credits?: number;
    duration_unit?: string;
    duration_value?: number;
    status: string;
    renews_at?: string;
    cancel_at_period_end: boolean;
    managed_by?: "stripe" | "admin";
  } | null;
  payment_issue?: { status: "past_due" | "unpaid" | "incomplete"; plan_key: string; plan_name: string } | null;
  activation?: { plan_key: string; plan_name: string; since?: string } | null;
  paused?: { plan_key: string; plan_name: string } | null;
  has_billing_portal?: boolean;
  quota?: { total: number; used: number; resets_at?: string } | null;
  /** compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud exposes `wallet_credits` instead of `quota`. */
  wallet_credits?: number;
  dashboard_url?: string;
}

/** The cloud's `GET /api/usage`: the account's last 30 days, in USD. */
interface Usage {
  summary: { total_spend: number; available_balance?: number; total_requests: number; currency: string; range_days: number };
  logs: { id: number | string; created_at: string; model: string; key_name: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  pagination: { page: number; total: number; total_pages: number };
}

export function isImageModel(model: RelayModel): boolean {
  if (model.supported_endpoint_types?.length) return model.supported_endpoint_types.includes("image-generation");
  return IMAGE_MODEL.test(model.id) && !/video/i.test(model.id);
}

function isChatModel(model: RelayModel): boolean {
  if (isImageModel(model)) return false;
  if (model.supported_endpoint_types?.length) {
    return (
      !model.supported_endpoint_types.some((endpoint) => NON_CHAT_ENDPOINTS.has(endpoint)) &&
      model.supported_endpoint_types.some((endpoint) => CHAT_ENDPOINTS.has(endpoint))
    );
  }
  return !NOT_CHAT.test(model.id);
}

function supportsAnthropic(model: RelayModel): boolean {
  if (!isChatModel(model)) return false;
  return model.supported_endpoint_types?.length ? model.supported_endpoint_types.includes("anthropic") : /^claude/i.test(model.id);
}

function supportsOpenAIResponses(model: RelayModel): boolean {
  if (!isChatModel(model)) return false;
  return model.supported_endpoint_types?.length ? model.supported_endpoint_types.includes("openai-response") : !/^claude/i.test(model.id);
}

/** The engine running for `home`: its address and token, from its endpoint file; undefined when none runs there. */
export function gatewayAccess(home: string): { url: string; token: string } | undefined {
  try {
    const { url, token } = JSON.parse(readFileSync(path.join(home, ENDPOINT_FILE), "utf8")) as { url?: unknown; token?: unknown };
    return typeof url === "string" && url && typeof token === "string" && token ? { url: `${url}${GATEWAY_PATH}`, token } : undefined;
  } catch {
    return undefined;
  }
}

function readStoredRelayModels(home: string): StoredRelayModels | undefined {
  return readStored<StoredRelayModels | undefined>(path.join(home, RELAY_MODELS_FILE), undefined, (document) => {
    if (document.version !== 1 || !Array.isArray(document.models)) return undefined;
    const models = (document.models as unknown[]).flatMap((item): RelayModel[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown };
      if (typeof record.id !== "string" || !record.id) return [];
      const endpoints = Array.isArray(record.supported_endpoint_types) ? record.supported_endpoint_types.filter((value): value is string => typeof value === "string" && value.length > 0) : undefined;
      return [{ id: record.id, ...(typeof record.owned_by === "string" ? { owned_by: record.owned_by } : {}), ...(endpoints?.length ? { supported_endpoint_types: endpoints } : {}) }];
    });
    return {
      models,
      ...(typeof document.syncedAt === "number" && Number.isFinite(document.syncedAt) ? { syncedAt: document.syncedAt } : {}),
      ...(typeof document.user === "string" && document.user ? { user: document.user } : {}),
      ...(typeof document.cloud === "string" && document.cloud ? { cloud: document.cloud } : {}),
    };
  }).value;
}

export function readSyncedModels(home: string): RelayModel[] {
  const stored = readStoredRelayModels(home);
  if (stored) return stored.models;
  // Fallback if relay-models.json hasn't been written yet (e.g. upgraded home).
  const models = piProvider(home, OHMYGAME_PROVIDER)?.models;
  if (!Array.isArray(models)) return [];
  return (models as { id?: unknown }[]).flatMap((model) => (typeof model.id === "string" ? [{ id: model.id }] : []));
}

/**
 * The account's chat models an agent speaks, from the engine's synced relay model list:
 * Claude Code takes Anthropic Messages models, Codex takes OpenAI Responses models.
 */
export function ownModels(home: string | undefined, family: "anthropic" | "openai"): ChatModel[] {
  if (!home || readDisabledProviders(home).has(OHMYGAME_PROVIDER)) return [];
  return readSyncedModels(home)
    .filter((model) => (family === "anthropic" ? supportsAnthropic(model) : supportsOpenAIResponses(model)))
    .map((model) => ({ id: `${OWN_MODEL_PREFIX}${model.id}`, title: model.id, description: "OhMyGame" }));
}

/** The relay's address must be https, but for one on this computer (tests). */
function relayBase(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a relay address.");
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new EngineError("failed", "OhMyGame's cloud gave a relay address that isn't https.");
  return url.href.replace(/\/+$/, "");
}

/** Validates a dashboard URL returned by Cloud (https, or loopback http for local dev/tests). */
function safeDashboardUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password) return undefined;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** Validates a Stripe Checkout or Billing Portal URL returned by Cloud. */
function stripePaymentUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a billing link.");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new EngineError("failed", "OhMyGame's cloud returned an invalid billing link.");
  }
  const loopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  const stripe = url.protocol === "https:" && (url.hostname === "checkout.stripe.com" || url.hostname === "billing.stripe.com");
  if ((!stripe && !loopback) || url.username || url.password) {
    throw new EngineError("failed", "OhMyGame's cloud returned an untrusted billing link.");
  }
  return url.href;
}

function cloudErrorMessage(body: { error?: { message?: string } | string; message?: string } | undefined): string | undefined {
  return (typeof body?.error === "object" ? body.error?.message : undefined) ?? body?.message;
}

const KNOWN_BILLING_REASONS = new Set([
  "subscription_already_active",
  "subscription_activating",
  "subscription_payment_processing",
  "subscription_payment_issue",
  "subscription_paused",
  "checkout_in_progress",
  "checkout_conflict",
  "plan_unavailable",
  "no_billing_account",
  "billing_unavailable",
]);

/** Maps a Cloud billing error code (or older Cloud English message) to a stable machine-readable reason for frontends. */
function billingErrorReason(body: { error?: { code?: string; message?: string } | string; message?: string } | undefined): string | undefined {
  const rawCode = typeof body?.error === "string" ? body.error : body?.error?.code;
  if (rawCode && KNOWN_BILLING_REASONS.has(rawCode)) return rawCode;
  // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud returns HTTP 400 with raw English messages and error "invalid_request".
  const msg = cloudErrorMessage(body);
  if (!msg) return undefined;
  if (/subscription is being activated/i.test(msg)) return "subscription_activating";
  if (/payment is still being processed/i.test(msg)) return "subscription_payment_processing";
  if (/already active|another subscription is active/i.test(msg)) return "subscription_already_active";
  if (/requires payment|needs payment/i.test(msg)) return "subscription_payment_issue";
  if (/subscription is paused/i.test(msg)) return "subscription_paused";
  if (/checkout in progress for another plan/i.test(msg)) return "checkout_in_progress";
  if (/checkout changed while it was opening/i.test(msg)) return "checkout_conflict";
  if (/unknown or unavailable billing plan/i.test(msg)) return "plan_unavailable";
  if (/no stripe customer/i.test(msg)) return "no_billing_account";
  return undefined;
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

const isTimeoutError = (cause: unknown): boolean => cause instanceof Error && cause.name === "TimeoutError";

function retryAfterHint(retryAfter: string | null | undefined): string {
  const ms = parseRetryAfterMs(retryAfter);
  if (ms === undefined || ms <= 0) return "";
  return ` Try again in ${Math.max(1, Math.ceil(ms / 1000))}s.`;
}

function rateLimitError(response: Response, body: { error?: { message?: string } | string; message?: string } | undefined, subject = "requests"): EngineError {
  const msg = cloudErrorMessage(body);
  return new EngineError("unavailable", `OhMyGame's cloud is rate-limiting ${subject}${msg ? ` (${msg})` : ""}.${retryAfterHint(response.headers.get("retry-after"))}`, { reason: "rate_limited", retryable: true });
}

function fetchFailure(cause: unknown, signal: AbortSignal | undefined, target: string): EngineError {
  if (cause instanceof EngineError) return cause;
  if (signal?.aborted) {
    if (isTimeoutError(signal.reason) || isTimeoutError(cause)) return new EngineError("unavailable", `${target} took too long to answer.`, { retryable: true });
    return new EngineError("cancelled", "Cancelled.");
  }
  return new EngineError("unavailable", `Couldn't reach ${target} (${fetchErrorReason(cause)}).`, { retryable: true });
}

/** What a refusal from the relay says to people: subscription required, model unavailable, quota exhausted, rate limited, or the relay's own words. */
export function relayError(status: number, body: unknown, accountUrl = DEFAULT_ACCOUNT_URL, retryAfter?: string | null): EngineError {
  const record = body as { error?: { message?: unknown; type?: unknown; code?: unknown }; message?: unknown; type?: unknown; code?: unknown } | undefined;
  const error = record?.error && typeof record.error === "object" ? record.error : record;
  const code = typeof error?.code === "string" ? error.code : "";
  const type = typeof error?.type === "string" ? error.type : "";
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  if (status === 402 || status === 403) {
    if (code === "subscription_required" || /active subscription is required|no active subscription/i.test(message)) {
      const plansUrl = `${accountUrl}/plans`;
      return new EngineError("failed", `An OhMyGame subscription is required to use OhMyGame's models. View plans at ${plansUrl}.`, { next: plansUrl, retryable: false });
    }
    if (code === "subscription_model_unavailable" || /is not included in your subscription/i.test(message)) {
      const plansUrl = `${accountUrl}/plans`;
      const detail = message ? `${message.replace(/\.$/, "")}.` : "This model is not included in your current OhMyGame subscription.";
      return new EngineError("failed", `${detail} View plans at ${plansUrl}.`, { next: plansUrl, retryable: false });
    }
    if (status === 402 || code === "insufficient_user_quota" || /quota/i.test(`${type} ${code} ${message}`)) {
      const billingUrl = `${accountUrl}/billing`;
      return new EngineError("failed", `Your OhMyGame subscription quota has run out. Manage your plan at ${billingUrl}.`, { next: billingUrl, retryable: false });
    }
  }
  if (status === 429) {
    const detail = message ? ` (${message})` : "";
    return new EngineError("unavailable", `OhMyGame's model relay is rate-limiting requests${detail}.${retryAfterHint(retryAfter)}`, { retryable: true });
  }
  if (status === 401) return new EngineError("auth_required", "OhMyGame's model relay didn't take the account's key.", { next: "omg account login" });
  if (status === 422 || code === "gateway_model_group_unavailable" || code === "overloaded_error" || status === 503 || status === 529) {
    return new EngineError("unavailable", `OhMyGame's model relay is temporarily unavailable (${status}${message ? `: ${message}` : ""}).`, { ...(code ? { reason: code } : {}), retryable: true });
  }
  return new EngineError(status >= 500 ? "unavailable" : "failed", `OhMyGame's model relay refused it (${status}${message ? `: ${message}` : ""}).`);
}

/** Upstream correlation headers preserved on rewritten gateway errors so drivers keep request IDs for diagnostics. */
const CORRELATION_HEADERS = ["x-request-id", "request-id", "anthropic-request-id", "cf-ray"] as const;

function correlationHeaders(upstream: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CORRELATION_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out[name] = value;
  }
  return out;
}

/** An error as both OpenAI's and Anthropic's clients read one. */
function sendError(response: ServerResponse, status: number, type: string, message: string, extraHeaders?: Record<string, string>): void {
  response.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  response.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** Validates `/gateway/v1/<rest>` and rejects encoded traversal segments like `%2e%2e` or `%5c`. */
function gatewayRest(pathname: string): string | undefined {
  if (!pathname.startsWith(`${GATEWAY_PATH}/v1/`)) return undefined;
  const rest = pathname.slice(`${GATEWAY_PATH}/v1`.length);
  for (const part of rest.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) return undefined;
  }
  return rest;
}

export class Gateway {
  readonly #home: string;
  readonly #config: Config;
  readonly #account: AccountAccess;
  readonly #fetch: typeof fetch;
  readonly #token: Buffer;
  readonly #secret: Secret;
  #generation = 0;
  #modelsRev = 0;
  #forgottenPiModels = false;
  #modelsStale = false;
  #credential: Credential | undefined;
  #trading: { for: string; generation: number; promise: Promise<Credential> } | undefined;
  #models: { at: number; ttl: number; for: string; models: RelayModel[] } | undefined;
  #listing: { for: string; generation: number; modelsRev: number; promise: Promise<RelayModel[]> } | undefined;
  #readingSubscription: { for: string; generation: number; promise: Promise<AccountSubscription> } | undefined;
  #dashboardUrl: string | undefined;

  constructor(options: { home: string; config: Config; account: AccountAccess; token: string; fetch?: typeof fetch }) {
    this.#home = options.home;
    this.#config = options.config;
    this.#account = options.account;
    this.#fetch = options.fetch ?? netFetch;
    this.#token = Buffer.from(options.token);
    this.#secret = new Secret(options.home, "relay.json", "relay");
  }

  /** Monotonic generation incremented on every `forget()` to guard in-flight async syncs against account changes. */
  generation(): number {
    return this.#generation;
  }

  /** Monotonic revision incremented on every `clearModels()` and `forget()` to prevent stale relay fetches from clobbering newer refreshes. */
  modelsRevision(): number {
    return this.#modelsRev;
  }

  /** The engine's home directory. */
  home(): string {
    return this.#home;
  }

  /** Configured cloud origin without trailing slash, if set and valid. */
  cloudUrl(): string | undefined {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "") || undefined;
    return url && !serviceUrlProblem("cloud.url", url) ? url : undefined;
  }

  /** Whether the current signed-in account has non-empty synced relay models (in memory, on disk, or in Pi). */
  hasSyncedModels(): boolean {
    const cloud = this.cloudUrl();
    const user = this.#account.user()?.id;
    if (!cloud || !user) return false;
    if (this.#models && this.#models.for.startsWith(`${cloud}\0${user}\0`)) return this.#models.models.length > 0;
    const stored = readStoredRelayModels(this.#home);
    if (stored) {
      if (stored.user && stored.user !== user) return false;
      if (stored.cloud && stored.cloud !== cloud) return false;
      return stored.models.length > 0;
    }
    const piModels = piProvider(this.#home, OHMYGAME_PROVIDER)?.models;
    return Array.isArray(piModels) && piModels.length > 0;
  }

  #isCurrent(cloud: string, user: string, generation: number): boolean {
    return this.#generation === generation && this.#account.user()?.id === user && this.cloudUrl() === cloud;
  }

  #cloud(): string {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!url) throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", { next: "omg config set cloud.url <url>", retryable: false });
    const problem = serviceUrlProblem("cloud.url", url);
    if (problem) throw new EngineError("invalid_input", `Invalid cloud.url (${problem}).`, { next: "omg config set cloud.url <url>", retryable: false });
    return url;
  }

  #signedIn(): { cloud: string; user: string } {
    const cloud = this.#cloud();
    const user = this.#account.user();
    if (!user) throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", { next: "omg account login" });
    return { cloud, user: user.id };
  }

  /** The account dashboard origin reported by Cloud, or the default production origin. */
  accountUrl(): string {
    const cloud = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    const user = this.#account.user()?.id;
    const held = this.#credential ?? this.#read();
    const fromCredential = held && held.cloud === cloud && held.user === user ? held.dashboardUrl : undefined;
    return this.#dashboardUrl ?? fromCredential ?? DEFAULT_ACCOUNT_URL;
  }

  rememberDashboardUrl(value: unknown): void {
    const parsed = safeDashboardUrl(value);
    if (parsed) this.#dashboardUrl = parsed;
  }

  /** The relay key for the account signed in now: kept, else traded for at the cloud. Pass `failedApiKey` after a 401 so staggered retries reuse an already-rotated key. */
  async credential(signal?: AbortSignal, failedApiKey?: string): Promise<Credential> {
    const { cloud, user } = this.#signedIn();
    const generation = this.#generation;
    const key = `${cloud}\0${user}`;
    if (this.#trading?.for === key && this.#trading.generation === generation) return withAbort(this.#trading.promise, signal);
    const mine = (held: Credential | undefined) => (held && held.cloud === cloud && held.user === user ? held : undefined);
    const held = mine(this.#credential) ?? mine(this.#read());
    if (held && (!failedApiKey || held.apiKey !== failedApiKey)) {
      if (held.dashboardUrl) this.#dashboardUrl = held.dashboardUrl;
      return (this.#credential = held);
    }
    // Don't tie a shared credential trade to one caller's abort signal.
    const promise = this.#trade(cloud, user, generation).finally(() => {
      if (this.#trading?.promise === promise) this.#trading = undefined;
    });
    this.#trading = { for: key, generation, promise };
    return withAbort(promise, signal);
  }

  #read(): Credential | undefined {
    try {
      const value = JSON.parse(this.#secret.read() ?? "null") as Credential | null;
      return value?.version === 1 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  async #trade(cloud: string, user: string, generation: number): Promise<Credential> {
    const send = (token: string) =>
      this.#fetch(`${cloud}/api/credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS),
      });
    let response: Response;
    try {
      response = await fetchWithTokenRetry(this.#account, send);
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${fetchErrorReason(cause)}).`, { retryable: true });
    }
    const body = (await response.json().catch(() => undefined)) as { data?: { base_url?: unknown; api_key?: unknown; dashboard_url?: unknown }; error?: { message?: string } | string; message?: string } | undefined;
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (response.status === 429) throw rateLimitError(response, body);
    if (!response.ok) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't give a key for its models (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    const apiKey = body?.data?.api_key;
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a key.");
    // Avoid writing back a stale relay key if the user signed out or switched accounts mid-flight.
    if (!this.#isCurrent(cloud, user, generation))
      throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
    const dashboardUrl = safeDashboardUrl(body?.data?.dashboard_url);
    if (dashboardUrl) this.#dashboardUrl = dashboardUrl;
    const credential: Credential = { version: 1, cloud, user, baseUrl: relayBase(body?.data?.base_url), apiKey: apiKey.trim(), ...(dashboardUrl ? { dashboardUrl } : {}) };
    this.#secret.write(JSON.stringify(credential));
    this.#credential = credential;
    this.#models = undefined;
    return credential;
  }

  /** Whether there is an account to use OhMyGame's models with. */
  signedIn(): boolean {
    return Boolean(this.#account.user() && this.cloudUrl());
  }

  /** Signed-in user's ID, if any. */
  userId(): string | undefined {
    return this.#account.user()?.id;
  }

  /** A request to the relay (`<relay><rest>`) with the account's key; a new key once when it refuses the one kept. */
  async relay(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const send = async (credential: Credential) => this.#fetch(`${credential.baseUrl}${rest}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${credential.apiKey}` }, ...(signal ? { signal } : {}) });
    try {
      const first = await this.credential(signal);
      let response = await send(first);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        response = await send(await this.credential(signal, first.apiKey));
      }
      return response;
    } catch (cause) {
      throw fetchFailure(cause, signal, "OhMyGame's model relay");
    }
  }

  /** An unauthenticated request to OhMyGame's cloud (`<cloud><rest>`), e.g., public plan catalog. */
  async cloudPublic(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const cloud = this.#cloud();
    try {
      return await this.#fetch(`${cloud}${rest}`, { ...init, ...(signal ? { signal } : {}) });
    } catch (cause) {
      throw fetchFailure(cause, signal, "OhMyGame's cloud");
    }
  }

  /** A request to OhMyGame's cloud (`<cloud><rest>`) as the account signed in, retrying once with a refreshed token on 401. */
  async cloud(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const { cloud } = this.#signedIn();
    const send = (token: string) => this.#fetch(`${cloud}${rest}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
    try {
      return await fetchWithTokenRetry(this.#account, send, { signal });
    } catch (cause) {
      throw fetchFailure(cause, signal, "OhMyGame's cloud");
    }
  }

  /** Fetches the signed-in account's subscription status from `GET /api/billing/subscription`. */
  async subscription(signal?: AbortSignal, options: { fresh?: boolean } = {}): Promise<AccountSubscription> {
    const { cloud, user } = this.#signedIn();
    const generation = this.#generation;
    const key = `${cloud}\0${user}`;
    if (options.fresh || this.#readingSubscription?.for !== key || this.#readingSubscription.generation !== generation) {
      // Share one in-flight lookup across concurrent callers (`account_subscription` + `account_usage`), decoupled from one caller's abort.
      const promise = this.#fetchSubscription(cloud, user, generation).finally(() => {
        if (this.#readingSubscription?.promise === promise) this.#readingSubscription = undefined;
      });
      this.#readingSubscription = { for: key, generation, promise };
    }
    return withAbort(this.#readingSubscription.promise, signal);
  }

  /** Triggers server-side Stripe reconciliation via `POST /api/billing/reconcile`, falling back to a fresh read on older clouds. */
  async reconcile(signal?: AbortSignal): Promise<AccountSubscription> {
    const { cloud, user } = this.#signedIn();
    const generation = this.#generation;
    const response = await this.cloud(
      "/api/billing/reconcile",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      withTimeout(signal, CREDENTIAL_TIMEOUT_MS),
    );
    // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud does not expose POST /api/billing/reconcile.
    if (response.status === 404) return this.subscription(signal, { fresh: true });
    return this.#parseSubscriptionResponse(response, cloud, user, generation, "sync");
  }

  async #fetchSubscription(cloud: string, user: string, generation: number): Promise<AccountSubscription> {
    const response = await this.cloud("/api/billing/subscription", {}, AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS));
    if (response.status === 404) throw new EngineError("not_found", "This OhMyGame cloud does not expose subscription status.");
    return this.#parseSubscriptionResponse(response, cloud, user, generation, "read");
  }

  async #parseSubscriptionResponse(response: Response, cloud: string, user: string, generation: number, verb: "read" | "sync"): Promise<AccountSubscription> {
    const body = (await response.json().catch(() => undefined)) as { data?: AccountSubscription; error?: { message?: string } | string; message?: string } | undefined;
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (response.status === 429) throw rateLimitError(response, body);
    if (!response.ok || !body?.data) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't ${verb} subscription status (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    if (this.#isCurrent(cloud, user, generation)) this.rememberDashboardUrl(body.data.dashboard_url);
    return body.data;
  }

  /** Fetches public subscription plans from `GET /api/billing/plans`. */
  async plans(signal?: AbortSignal): Promise<AccountPlan[]> {
    const response = await this.cloudPublic("/api/billing/plans", {}, withTimeout(signal, CREDENTIAL_TIMEOUT_MS));
    const body = (await response.json().catch(() => undefined)) as { data?: AccountPlan[]; error?: { message?: string } | string; message?: string } | undefined;
    if (response.status === 404) throw new EngineError("not_found", "This OhMyGame cloud does not expose subscription plans.");
    if (response.status === 429) throw rateLimitError(response, body);
    if (!response.ok || !Array.isArray(body?.data)) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't list plans (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    return body.data;
  }

  async #billingLink(pathname: string, init: RequestInit, copy: { badRequest: string; unavailable: string; fallback: string }, signal?: AbortSignal): Promise<string> {
    const response = await this.cloud(pathname, init, withTimeout(signal, CREDENTIAL_TIMEOUT_MS));
    const body = (await response.json().catch(() => undefined)) as { data?: { url?: unknown }; error?: { code?: string; message?: string } | string; message?: string } | undefined;
    const msg = cloudErrorMessage(body);
    const reason = billingErrorReason(body);
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (response.status === 400 || response.status === 409) {
      const retryable = reason === "checkout_conflict" || reason === "subscription_activating" || reason === "subscription_payment_processing";
      throw new EngineError(response.status === 409 ? "conflict" : "invalid_input", msg ?? copy.badRequest, { ...(reason ? { reason } : {}), retryable });
    }
    if (response.status === 429) throw rateLimitError(response, body);
    if (response.status === 503) throw new EngineError("unavailable", msg ?? copy.unavailable, { reason: reason ?? "billing_unavailable", retryable: true });
    if (!response.ok) throw new EngineError("unavailable", `OhMyGame's cloud couldn't ${copy.fallback} (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    return stripePaymentUrl(body?.data?.url);
  }

  /** Creates a Stripe Checkout session URL for `planKey` via `POST /api/billing/checkout`. */
  checkout(planKey: string, signal?: AbortSignal): Promise<string> {
    return this.#billingLink(
      "/api/billing/checkout",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: planKey }) },
      { badRequest: "Couldn't start checkout for that plan.", unavailable: "Billing payments are temporarily unavailable.", fallback: "start checkout" },
      signal,
    );
  }

  /** Creates a Stripe Customer Portal URL via `POST /api/billing/portal`. */
  portal(signal?: AbortSignal): Promise<string> {
    return this.#billingLink(
      "/api/billing/portal",
      { method: "POST" },
      { badRequest: "No manageable subscription is connected to this account.", unavailable: "Billing management is temporarily unavailable.", fallback: "open billing management" },
      signal,
    );
  }

  /** Drops the cached model list and any stale in-flight listing so the next sync asks the relay again (e.g. after subscribing). */
  clearModels(): void {
    this.#modelsRev += 1;
    this.#models = undefined;
    this.#listing = undefined;
    this.#modelsStale = true;
  }

  /** Forgets the relay key, in-flight syncs, Pi provider, and persisted model cache, as on signing out or switching accounts. */
  forget(): void {
    if (piProvider(this.#home, OHMYGAME_PROVIDER) || readSyncedModels(this.#home).length > 0) this.#forgottenPiModels = true;
    this.#generation += 1;
    this.#modelsRev += 1;
    this.#credential = undefined;
    this.#trading = undefined;
    this.#models = undefined;
    this.#listing = undefined;
    this.#readingSubscription = undefined;
    this.#dashboardUrl = undefined;
    this.#modelsStale = false;
    setPiProvider(this.#home, OHMYGAME_PROVIDER, undefined);
    this.#secret.delete();
    rmSync(path.join(this.#home, RELAY_MODELS_FILE), { force: true });
  }

  /** Whether a request carries the engine's token, as a bearer or an `x-api-key`. */
  allows(request: IncomingMessage): boolean {
    const header = request.headers.authorization ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : String(request.headers["x-api-key"] ?? "");
    const bytes = Buffer.from(given);
    return bytes.length === this.#token.length && timingSafeEqual(bytes, this.#token);
  }

  /** Sends `<GATEWAY_PATH>/v1/<rest>` on to `<relay>/<rest>` with the relay's key, and its answer back. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (!this.allows(request)) return sendError(response, 401, "authentication_error", "Use the OhMyGame engine's token as the API key.");
    const rest = gatewayRest(url.pathname);
    if (!rest) return sendError(response, 404, "not_found_error", `No route ${url.pathname}; the gateway is at ${GATEWAY_PATH}/v1/.`);
    let body: Buffer | undefined = await readBody(request).catch(() => undefined);
    if (body === undefined) return sendError(response, 413, "request_too_large", "The request is too large.");
    const aborted = new AbortController();
    response.on("close", () => response.writableFinished || aborted.abort());
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (!DROPPED_REQUEST.has(name) && typeof value === "string") headers[name] = value;
    const send = async (credential: Credential, payload: Buffer | undefined) =>
      this.#fetch(`${credential.baseUrl}${rest}${url.search}`, {
        method: request.method ?? "GET",
        headers: { ...headers, authorization: `Bearer ${credential.apiKey}` },
        ...(payload?.length && request.method !== "GET" && request.method !== "HEAD" ? { body: payload } : {}),
        signal: aborted.signal,
      });
    let upstream: Response;
    try {
      const first = await this.credential(aborted.signal);
      upstream = await send(first, body);
      // The relay stopped taking the key (it was replaced): trade for a new one once.
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        upstream = await send(await this.credential(aborted.signal, first.apiKey), body);
      }
    } catch (cause) {
      if (aborted.signal.aborted) return;
      if (cause instanceof EngineError) {
        if (cause.code === "auth_required") return sendError(response, 401, "authentication_error", `${cause.message} Run \`omg account login\`.`);
        if (cause.reason === "rate_limited") return sendError(response, 429, "rate_limit_error", cause.message);
        return sendError(response, 503, "api_error", cause.message);
      }
      return sendError(response, 502, "api_error", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`);
    } finally {
      // Release the request payload (up to 64 MB) before streaming a multi-minute model response.
      body = undefined;
    }
    // Post-retry 401: even a freshly traded relay key was refused.
    if (upstream.status === 401) {
      const trace = correlationHeaders(upstream);
      await upstream.body?.cancel().catch(() => {});
      return sendError(response, 401, "authentication_error", "OhMyGame's model relay didn't take the account's key. Run `omg account login`.", trace);
    }
    // Subscription required, model not in plan, or monthly quota exhausted: surface an actionable message to every agent.
    if (upstream.status === 402 || upstream.status === 403) {
      const trace = correlationHeaders(upstream);
      const text = await upstream.text().catch(() => "");
      let said: unknown;
      try {
        said = JSON.parse(text);
      } catch {}
      const refused = relayError(upstream.status, said, this.accountUrl());
      if (refused.next) return sendError(response, upstream.status, upstream.status === 402 ? "insufficient_quota" : "permission_error", refused.message, trace);
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json", ...trace });
      return void response.end(text);
    }
    if (upstream.status === 429) {
      const trace = correlationHeaders(upstream);
      const text = await upstream.text().catch(() => "");
      let said: unknown;
      try {
        said = JSON.parse(text);
      } catch {}
      const retryAfter = upstream.headers.get("retry-after");
      const limited = relayError(429, said, this.accountUrl(), retryAfter);
      return sendError(response, 429, "rate_limit_error", limited.message, { ...trace, ...(retryAfter ? { "retry-after": retryAfter } : {}) });
    }
    if (aborted.signal.aborted || response.destroyed || response.closed) {
      await upstream.body?.cancel().catch(() => {});
      return;
    }
    const back: Record<string, string> = {};
    upstream.headers.forEach((value, name) => DROPPED_RESPONSE.has(name) || (back[name] = value));
    response.writeHead(upstream.status, back);
    if (!upstream.body) return void response.end();
    // Streamed as it comes: a model's answer arrives a few words at a time.
    const stream = Readable.fromWeb(upstream.body as never);
    await pipeline(stream, response).catch(() => {
      if (!response.destroyed) response.destroy();
    });
  }

  /**
   * Syncs the engine's relay model snapshot (`relay-models.json`) and Pi's `ohmygame` provider to match the account:
   * signed in, the relay's chat models at this engine's gateway (its address changes each start), the key read from
   * GATEWAY_KEY_VARIABLE; signed out or unsubscribed, gone. When the relay can't be asked, previous models stay at the
   * new address. True when the models changed.
   */
  async syncPi(
    home: string,
    engineUrl: string,
    options?: { signal?: AbortSignal; models?: RelayModel[]; error?: unknown; beforeRelay?: string },
  ): Promise<boolean> {
    const before = JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null);
    const beforeRelay = options?.beforeRelay ?? JSON.stringify(readSyncedModels(home));
    const generation = this.#generation;
    const cloud = this.cloudUrl();
    const user = this.#account.user()?.id;
    const changed = (hadForgotten: boolean) =>
      hadForgotten || JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null) !== before || JSON.stringify(readSyncedModels(home)) !== beforeRelay;
    if (!user || !cloud) {
      const hadForgotten = this.#forgottenPiModels;
      this.#forgottenPiModels = false;
      setPiProvider(home, OHMYGAME_PROVIDER, undefined);
      rmSync(path.join(home, RELAY_MODELS_FILE), { force: true });
      return changed(hadForgotten);
    }
    let synced: RelayModel[] | undefined;
    try {
      if (options?.error !== undefined) throw options.error;
      synced = (options?.models ?? (await this.models(options?.signal))).filter(isChatModel);
    } catch (cause) {
      if (isRelayRefusal(cause)) {
        if (!this.#isCurrent(cloud, user, generation)) return false;
        rmSync(path.join(home, RELAY_MODELS_FILE), { force: true });
        synced = undefined;
      } else {
        const stored = readStoredRelayModels(home);
        const prior = stored
          ? !stored.user || (stored.user === user && (!stored.cloud || stored.cloud === cloud))
            ? stored.models.filter(isChatModel)
            : []
          : readSyncedModels(home).filter(isChatModel);
        synced = prior.length ? prior : undefined;
      }
    }
    // Guard against sign-out or account switch mid-flight.
    if (!this.#isCurrent(cloud, user, generation)) return false;
    const hadForgotten = this.#forgottenPiModels;
    this.#forgottenPiModels = false;
    setPiProvider(
      home,
      OHMYGAME_PROVIDER,
      synced?.length ? { name: "OhMyGame", baseUrl: `${engineUrl}${GATEWAY_PATH}/v1`, api: "openai-completions", apiKey: `$${GATEWAY_KEY_VARIABLE}`, models: synced.map((model) => ({ id: model.id })) } : undefined,
    );
    return changed(hadForgotten);
  }

  /** The relay's models for this account, cached in memory (5 min) and on disk (30 min across restarts). */
  async models(signal?: AbortSignal): Promise<RelayModel[]> {
    const credential = await this.credential(signal);
    const generation = this.#generation;
    const modelsRev = this.#modelsRev;
    const key = `${credential.cloud}\0${credential.user}\0${credential.apiKey}`;
    if (this.#models && this.#models.for === key && Date.now() - this.#models.at < this.#models.ttl) return this.#models.models;
    if (!this.#models && !this.#modelsStale) {
      const stored = readStoredRelayModels(this.#home);
      if (stored && stored.user === credential.user && stored.cloud === credential.cloud && typeof stored.syncedAt === "number" && Date.now() - stored.syncedAt < PERSISTED_MODELS_TTL_MS) {
        this.#models = { at: stored.syncedAt, ttl: PERSISTED_MODELS_TTL_MS, for: key, models: stored.models };
        return stored.models;
      }
    }
    // Asked twice at once (the engine starting, a page opening): one request. Decoupled from one caller's AbortSignal.
    if (this.#listing?.for !== key || this.#listing.generation !== generation || this.#listing.modelsRev !== modelsRev) {
      const promise = this.#list(credential, generation, modelsRev).finally(() => {
        if (this.#listing?.promise === promise) this.#listing = undefined;
      });
      this.#listing = { for: key, generation, modelsRev, promise };
    }
    return withAbort(this.#listing.promise, signal);
  }

  async #list(credential: Credential, generation: number, modelsRev: number): Promise<RelayModel[]> {
    const read = async (held: Credential) =>
      this.#fetch(`${held.baseUrl}/models`, { headers: { authorization: `Bearer ${held.apiKey}` }, signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS) }).catch((cause: unknown) => {
        throw new EngineError("unavailable", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
      });
    let held = credential;
    let response = await read(held);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      if (!this.#isCurrent(credential.cloud, credential.user, generation) || this.#modelsRev !== modelsRev) {
        throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
      }
      held = await this.credential(undefined, held.apiKey);
      if (held.cloud !== credential.cloud || !this.#isCurrent(credential.cloud, credential.user, generation) || this.#modelsRev !== modelsRev) {
        throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
      }
      response = await read(held);
    }
    const body = (await response.json().catch(() => undefined)) as { data?: unknown; error?: unknown } | undefined;
    if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429) {
      throw relayError(response.status, body, this.accountUrl(), response.headers.get("retry-after"));
    }
    if (!response.ok) throw new EngineError("unavailable", `OhMyGame's model relay answered ${response.status} for its models.`, { retryable: true });
    if (!Array.isArray(body?.data)) throw new EngineError("failed", "OhMyGame's model relay answered without a model list.");
    const seen = new Set<string>();
    const models = body.data.flatMap((item: { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown }): RelayModel[] => {
      if (typeof item?.id !== "string" || !item.id.trim() || seen.has(item.id)) return [];
      seen.add(item.id);
      const endpoints = Array.isArray(item.supported_endpoint_types) ? item.supported_endpoint_types.filter((value): value is string => typeof value === "string" && value.length > 0) : undefined;
      return [{ id: item.id, ...(typeof item.owned_by === "string" ? { owned_by: item.owned_by } : {}), ...(endpoints?.length ? { supported_endpoint_types: endpoints } : {}) }];
    });
    if (!this.#isCurrent(credential.cloud, credential.user, generation)) {
      throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
    }
    if (this.#modelsRev !== modelsRev) return models;
    const syncedAt = Date.now();
    this.#models = { at: syncedAt, ttl: MODELS_TTL_MS, for: `${held.cloud}\0${held.user}\0${held.apiKey}`, models };
    this.#modelsStale = false;
    writeStored(path.join(this.#home, RELAY_MODELS_FILE), { version: 1, syncedAt, user: held.user, cloud: held.cloud, models }, 0o600);
    return models;
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

function formatIsoDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
}

function describeSubscription(subscription: AccountSubscription, dashboardUrl: string): string {
  const { current, quota, activation, payment_issue: paymentIssue, paused } = subscription;
  if (current) {
    const parts = [current.plan_name];
    if (quota) {
      const remaining = Math.max(quota.total - quota.used, 0);
      parts.push(`${money(remaining)} of ${money(quota.total)} left`);
    } else if (typeof subscription.wallet_credits === "number") {
      parts.push(`${money(subscription.wallet_credits)} left`);
    }
    const when = formatIsoDate(current.renews_at ?? quota?.resets_at);
    if (when) parts.push(current.managed_by === "admin" || current.cancel_at_period_end ? `ends ${when}` : `renews ${when}`);
    if (paymentIssue) parts.push(`payment ${paymentIssue.status}`);
    if (current.managed_by === "admin") return `${parts.join(" · ")}.`;
    return `${parts.join(" · ")}. Manage at ${dashboardUrl}/billing.`;
  }
  if (activation) return `Activating ${activation.plan_name}. Refresh in a moment.`;
  if (paymentIssue) return `${paymentIssue.plan_name} needs payment (${paymentIssue.status}). Manage at ${dashboardUrl}/billing.`;
  if (paused) return `${paused.plan_name} is paused. Manage at ${dashboardUrl}/billing.`;
  return `Not subscribed. View plans at ${dashboardUrl}/plans.`;
}

function subscriptionFingerprint(userId: string | undefined, sub: AccountSubscription): string {
  return `${userId ?? ""}:${sub.account_status}:${sub.current?.plan_key ?? ""}:${sub.current?.status ?? ""}`;
}

export interface GatewayEntryOptions {
  openBrowser: (url: string) => boolean;
  /** Re-syncs Pi and OhMyGame media entries after a subscription change or explicit refresh. `synced` is false on transient or apply failures; throws when `strict` is set. */
  refreshModels: (options?: { signal?: AbortSignal; strict?: boolean }) => Promise<{ synced: boolean; error?: string }>;
}

export function gatewayEntries(gateway: Gateway, engineUrl: () => string, options: GatewayEntryOptions): Entry[] {
  let lastFingerprint: string | undefined;
  let lastGeneration = gateway.generation();
  const maybeSyncFor = async (subscription: AccountSubscription | undefined, force = false, signal?: AbortSignal): Promise<string | undefined> => {
    const generation = gateway.generation();
    if (lastGeneration !== generation) {
      lastGeneration = generation;
      lastFingerprint = undefined;
    }
    let changed = false;
    let next: string | undefined;
    const activeSub = Boolean(subscription && subscription.account_status === "active" && subscription.current);
    const hasLegacyBalance = Boolean(subscription && typeof subscription.wallet_credits === "number" && subscription.wallet_credits > 0);
    const modelsDisagree = () => {
      const hasModels = gateway.hasSyncedModels();
      return (activeSub && !hasModels) || (!activeSub && !hasLegacyBalance && hasModels);
    };
    if (subscription) {
      next = subscriptionFingerprint(gateway.userId(), subscription);
      const disagrees = modelsDisagree();
      changed = lastFingerprint === undefined ? disagrees : lastFingerprint !== next || disagrees;
    }
    let synced = true;
    let modelsError: string | undefined;
    if (force || changed) {
      gateway.clearModels();
      const outcome = await options.refreshModels({ signal });
      synced = outcome.synced;
      modelsError = outcome.error;
    }
    // Commit fingerprint only when the relay sync succeeded and matches the subscription state, so transient relay errors retry on next read (including plan changes).
    if (next !== undefined && gateway.generation() === generation && synced && !modelsDisagree()) {
      lastFingerprint = next;
    }
    return modelsError;
  };
  return [
    defineEntry({
      name: "account_subscription",
      command: ["account", "subscription"],
      summary: "Show your OhMyGame subscription plan and included monthly quota",
      description: "Shows your active OhMyGame subscription plan, renewal date, and monthly included usage. Pass --refresh after subscribing or changing plans to immediately refresh available OhMyGame models.",
      risk: "read",
      scope: "global",
      input: Type.Object({
        refresh: Type.Optional(Type.Boolean({ description: "Refresh available OhMyGame models from the relay too" })),
        reconcile: Type.Optional(Type.Boolean({ description: "Ask OhMyGame's cloud to reconcile Stripe payment status before reading" })),
      }),
      async run(input, context) {
        const subscription = input.reconcile
          ? await gateway.reconcile(context.signal)
          : await gateway.subscription(context.signal, { fresh: Boolean(input.refresh) });
        const modelsError = await maybeSyncFor(subscription, Boolean(input.refresh), context.signal);
        const dashboardUrl = gateway.accountUrl();
        return {
          text: describeSubscription(subscription, dashboardUrl),
          data: {
            ...subscription,
            ...(modelsError ? { modelsError } : {}),
            dashboardUrl,
            plansUrl: `${dashboardUrl}/plans`,
            billingUrl: `${dashboardUrl}/billing`,
          },
        };
      },
    }),
    defineEntry({
      name: "account_plans",
      command: ["account", "plans"],
      agents: false,
      summary: "List available OhMyGame subscription plans",
      description: "Shows the monthly OhMyGame subscription plans, included usage quotas, and included models with their multipliers.",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const plans = await gateway.plans(context.signal);
        const dashboardUrl = gateway.accountUrl();
        const lines = plans.length
          ? [
              ...plans.map((plan) => {
                const quotaAmount = plan.quota ?? plan.monthly_credits;
                const quota = quotaAmount ? ` · ${money(quotaAmount)}/mo included` : "";
                const count = plan.models?.length ? ` · ${plan.models.length} models` : "";
                const status = plan.available ? "" : " (unavailable)";
                return `  ${plan.key}  ${plan.name}  ${money(plan.price)}/${plan.duration_unit ?? "month"}${quota}${count}${status}`;
              }),
              `Subscribe with \`omg account checkout <plan>\` or at ${dashboardUrl}/plans.`,
            ]
          : ["No paid plans are currently available."];
        return {
          text: lines.join("\n"),
          data: { plans, dashboardUrl, plansUrl: `${dashboardUrl}/plans` },
        };
      },
    }),
    defineEntry({
      name: "account_checkout",
      command: ["account", "checkout"],
      agents: false,
      summary: "Start Stripe Checkout for an OhMyGame subscription plan",
      description: "Creates a Stripe Checkout link for the chosen plan (see `omg account plans`) and opens it in your browser.",
      risk: "write",
      scope: "global",
      positional: ["plan"],
      input: Type.Object({
        plan: Type.String({ minLength: 1, description: "Plan key from `omg account plans`" }),
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input, context) {
        const url = await gateway.checkout(input.plan.trim(), context.signal);
        const opened = mayOpenBrowser(context, input.browser) && options.openBrowser(url);
        return {
          text: opened ? `Opened Stripe Checkout in the browser: ${url}` : url,
          data: { url, opened },
        };
      },
    }),
    defineEntry({
      name: "account_billing",
      command: ["account", "billing"],
      agents: false,
      summary: "Open Stripe billing management for your OhMyGame subscription",
      description: "Creates a Stripe Customer Portal link to manage your payment method, invoices, or cancellation, and opens it in your browser.",
      risk: "write",
      scope: "global",
      input: Type.Object({
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input, context) {
        const url = await gateway.portal(context.signal);
        const opened = mayOpenBrowser(context, input.browser) && options.openBrowser(url);
        return {
          text: opened ? `Opened billing management in the browser: ${url}` : url,
          data: { url, opened },
        };
      },
    }),
    defineEntry({
      name: "account_usage",
      command: ["account", "usage"],
      summary: "Show your OhMyGame subscription quota and last 30 days of usage",
      description: "Your OhMyGame subscription quota, what OhMyGame's models used in the last 30 days, and recent requests (20 a page).",
      risk: "read",
      scope: "global",
      input: Type.Object({
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: "Which page of requests" })),
        refresh: Type.Optional(Type.Boolean({ description: "Refresh available OhMyGame models from the relay too" })),
      }),
      async run(input, context) {
        const page = input.page ?? 1;
        const usageSignal = AbortSignal.any([context.signal, AbortSignal.timeout(USAGE_TIMEOUT_MS)]);
        const subscriptionPromise =
          page === 1
            ? // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud before /api/billing/subscription existed returns 404.
              gateway.subscription(AbortSignal.any([context.signal, AbortSignal.timeout(USAGE_TIMEOUT_MS)])).catch(() => undefined)
            : Promise.resolve(undefined);
        const [response, subscription] = await Promise.all([gateway.cloud(`/api/usage?page=${page}`, {}, usageSignal), subscriptionPromise]);
        const body = (await response.json().catch(() => undefined)) as
          | {
              data?: {
                summary?: Usage["summary"];
                logs?: (Omit<Usage["logs"][number], "key_name"> & { key_name?: string; api_key?: string })[];
                pagination?: Usage["pagination"];
              };
              error?: { message?: string } | string;
              message?: string;
            }
          | undefined;
        if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
        if (response.status === 429) throw rateLimitError(response, body, "usage requests");
        if (!response.ok || !body?.data?.summary) {
          const msg = cloudErrorMessage(body);
          throw new EngineError("unavailable", `OhMyGame's cloud couldn't say the usage (${response.status}${msg ? `: ${msg}` : ""}).`);
        }
        await maybeSyncFor(subscription, Boolean(input.refresh), context.signal);
        const { summary, pagination = { page, total: 0, total_pages: 1 } } = body.data;
        const logs: Usage["logs"] = (body.data.logs ?? []).map((log) => ({
          id: log.id,
          created_at: log.created_at,
          model: log.model,
          key_name: log.key_name ?? log.api_key ?? "Default",
          prompt_tokens: log.prompt_tokens,
          completion_tokens: log.completion_tokens,
          amount: log.amount,
        }));
        const dashboardUrl = gateway.accountUrl();
        const plansUrl = `${dashboardUrl}/plans`;
        const billingUrl = `${dashboardUrl}/billing`;
        const tokens = (count: number) => count.toLocaleString("en-US");
        const header = subscription
          ? describeSubscription(subscription, dashboardUrl)
          : typeof summary.available_balance === "number"
            ? // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud before monthly quota subscriptions.
              `Balance ${money(summary.available_balance)}.`
            : undefined;
        const lines = [
          ...(header ? [header] : []),
          `Last ${summary.range_days} days: ${money(summary.total_spend)} over ${summary.total_requests} ${summary.total_requests === 1 ? "request" : "requests"}.`,
          ...logs.map((log) => `  ${log.created_at.slice(0, 16).replace("T", " ")}  ${log.model}  ${tokens(log.prompt_tokens)} in, ${tokens(log.completion_tokens)} out  ${money(log.amount)}`),
          ...(pagination.total_pages > 1 ? [`Page ${pagination.page} of ${pagination.total_pages}: --page for another.`] : []),
        ];
        return {
          text: lines.join("\n"),
          data: {
            summary,
            logs,
            pagination,
            ...(subscription ? { subscription } : {}),
            dashboardUrl,
            plansUrl,
            billingUrl,
          },
        };
      },
    }),
    defineEntry({
      name: "gateway_status",
      command: ["gateway"],
      agents: false,
      summary: "Whether this engine's gateway to OhMyGame's models works, and which models it has",
      description: `Agents on this computer reach OhMyGame's models, included in your OhMyGame subscription, at <engine>${GATEWAY_PATH}/v1 with the engine's token as the API key; the engine adds the account's key. Needs you signed in to OhMyGame.`,
      risk: "read",
      scope: "global",
      input: Type.Object({
        refresh: Type.Optional(Type.Boolean({ description: "Clear the model cache and re-sync from the relay" })),
      }),
      async run(input, context) {
        if (input.refresh) {
          gateway.clearModels();
          await options.refreshModels({ signal: context.signal, strict: true });
        }
        const address = `${engineUrl()}${GATEWAY_PATH}/v1`;
        const models = await gateway.models(context.signal);
        return {
          text: [`OhMyGame's models at ${address}:`, ...(models.length ? models.map((model) => `  ${model.id}`) : ["  (none for this account)"])].join("\n"),
          // `chat`: the ones an agent can talk to (`omg claude` and `omg codex` pick from them).
          data: {
            url: address,
            models,
            chat: models.filter(isChatModel).map((model) => model.id),
            anthropic: models.filter(supportsAnthropic).map((model) => model.id),
            openai: models.filter(supportsOpenAIResponses).map((model) => model.id),
            image: models.filter(isImageModel).map((model) => model.id),
          },
        };
      },
    }),
  ];
}
