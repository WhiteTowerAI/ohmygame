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
import { Type } from "typebox";
import { type AccountAccess, fetchWithTokenRetry, withAbort } from "../account/module.ts";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { Secret } from "../core/secrets.ts";
import { readStored, writeStored } from "../core/stored.ts";
import { OHMYGAME_PROVIDER, piProvider, readDisabledProviders, setPiProvider } from "../providers/custom.ts";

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
/** Fallback patterns when an older relay omits `supported_endpoint_types`. */
const IMAGE_MODEL = /image|dall-e|seedream|flux|imagen|kolors/i;
const NOT_CHAT = /image|dall-e|seedream|flux|imagen|kolors|embed|tts|whisper|moderation|sora|seedance|video|rerank|audio|speech|3d/i;

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const CREDENTIAL_TIMEOUT_MS = 20_000;
const MODELS_TTL_MS = 5 * 60_000;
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
  if (model.supported_endpoint_types?.length) return model.supported_endpoint_types.some((endpoint) => CHAT_ENDPOINTS.has(endpoint));
  return !NOT_CHAT.test(model.id);
}

function supportsAnthropic(model: RelayModel): boolean {
  if (model.supported_endpoint_types?.length) return model.supported_endpoint_types.includes("anthropic");
  return isChatModel(model) && /^claude/i.test(model.id);
}

function supportsOpenAIResponses(model: RelayModel): boolean {
  if (model.supported_endpoint_types?.length) return model.supported_endpoint_types.includes("openai-response");
  return isChatModel(model) && !/^claude/i.test(model.id);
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

function readSyncedModels(home: string): RelayModel[] {
  const stored = readStored<RelayModel[] | undefined>(path.join(home, RELAY_MODELS_FILE), undefined, (document) => {
    if (document.version !== 1 || !Array.isArray(document.models)) return undefined;
    return (document.models as unknown[]).flatMap((item): RelayModel[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown };
      if (typeof record.id !== "string" || !record.id) return [];
      const endpoints = Array.isArray(record.supported_endpoint_types) ? record.supported_endpoint_types.filter((value): value is string => typeof value === "string" && value.length > 0) : undefined;
      return [{ id: record.id, ...(typeof record.owned_by === "string" ? { owned_by: record.owned_by } : {}), ...(endpoints?.length ? { supported_endpoint_types: endpoints } : {}) }];
    });
  }).value;
  if (stored) return stored;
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

/** What a refusal from the relay says to people: subscription required, model unavailable, quota exhausted, or the relay's own words. */
export function relayError(status: number, body: unknown, accountUrl = DEFAULT_ACCOUNT_URL): EngineError {
  const error = (body as { error?: { message?: unknown; type?: unknown; code?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : "";
  const type = typeof error?.type === "string" ? error.type : "";
  const message = typeof error?.message === "string" ? error.message : "";
  if (status === 403) {
    if (code === "subscription_required" || /active subscription is required|no active subscription/i.test(message)) {
      const plansUrl = `${accountUrl}/plans`;
      return new EngineError("failed", `An OhMyGame subscription is required to use OhMyGame's models. View plans at ${plansUrl}.`, { next: plansUrl, retryable: false });
    }
    if (code === "subscription_model_unavailable" || /is not included in your subscription/i.test(message)) {
      const plansUrl = `${accountUrl}/plans`;
      const detail = message ? `${message.replace(/\.$/, "")}.` : "This model is not included in your current OhMyGame subscription.";
      return new EngineError("failed", `${detail} View plans at ${plansUrl}.`, { next: plansUrl, retryable: false });
    }
    if (code === "insufficient_user_quota" || /quota/i.test(`${type} ${code} ${message}`)) {
      const billingUrl = `${accountUrl}/billing`;
      return new EngineError("failed", `Your OhMyGame subscription quota has run out. Manage your plan at ${billingUrl}.`, { next: billingUrl, retryable: false });
    }
  }
  if (status === 401) return new EngineError("auth_required", "OhMyGame's model relay didn't take the account's key.", { next: "omg account login" });
  return new EngineError(status >= 500 ? "unavailable" : "failed", `OhMyGame's model relay refused it (${status}${message ? `: ${message}` : ""}).`);
}

/** An error as both OpenAI's and Anthropic's clients read one. */
function sendError(response: ServerResponse, status: number, type: string, message: string): void {
  response.writeHead(status, { "content-type": "application/json" });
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
  #credential: Credential | undefined;
  #trading: Promise<Credential> | undefined;
  #models: { at: number; for: string; models: RelayModel[] } | undefined;
  #listing: Promise<RelayModel[]> | undefined;
  #readingSubscription: { for: string; promise: Promise<AccountSubscription> } | undefined;
  #dashboardUrl: string | undefined;

  constructor(options: { home: string; config: Config; account: AccountAccess; token: string; fetch?: typeof fetch }) {
    this.#home = options.home;
    this.#config = options.config;
    this.#account = options.account;
    this.#fetch = options.fetch ?? netFetch;
    this.#token = Buffer.from(options.token);
    this.#secret = new Secret(options.home, "relay.json", "relay");
  }

  #cloud(): string {
    const url = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!url) throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", { next: "omg config set cloud.url <url>", retryable: false });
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

  /** The relay key for the account signed in now: kept, else traded for at the cloud. */
  async credential(signal?: AbortSignal, again = false): Promise<Credential> {
    const { cloud, user } = this.#signedIn();
    const mine = (held: Credential | undefined) => (held && held.cloud === cloud && held.user === user ? held : undefined);
    if (!again) {
      const held = mine(this.#credential) ?? mine(this.#read());
      if (held) {
        if (held.dashboardUrl) this.#dashboardUrl = held.dashboardUrl;
        return (this.#credential = held);
      }
    }
    // Don't tie a shared credential trade to one caller's abort signal.
    this.#trading ??= this.#trade(cloud, user).finally(() => (this.#trading = undefined));
    return withAbort(this.#trading, signal);
  }

  #read(): Credential | undefined {
    try {
      const value = JSON.parse(this.#secret.read() ?? "null") as Credential | null;
      return value?.version === 1 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  async #trade(cloud: string, user: string): Promise<Credential> {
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
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
    }
    const body = (await response.json().catch(() => undefined)) as { data?: { base_url?: unknown; api_key?: unknown; dashboard_url?: unknown }; error?: { message?: string } | string; message?: string } | undefined;
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (!response.ok) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't give a key for its models (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    const apiKey = body?.data?.api_key;
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a key.");
    // Avoid writing back a stale relay key if the user signed out or switched accounts mid-flight.
    if (this.#account.user()?.id !== user || this.#config.get("cloud.url").value?.replace(/\/+$/, "") !== cloud)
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
    return Boolean(this.#account.user() && this.#config.get("cloud.url").value);
  }

  /** Signed-in user's ID, if any. */
  userId(): string | undefined {
    return this.#account.user()?.id;
  }

  /** A request to the relay (`<relay><rest>`) with the account's key; a new key once when it refuses the one kept. */
  async relay(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const send = async (credential: Credential) => this.#fetch(`${credential.baseUrl}${rest}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${credential.apiKey}` }, ...(signal ? { signal } : {}) });
    try {
      let response = await send(await this.credential(signal));
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        response = await send(await this.credential(signal, true));
      }
      return response;
    } catch (cause) {
      if (cause instanceof EngineError || signal?.aborted) throw cause;
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`);
    }
  }

  /** An unauthenticated request to OhMyGame's cloud (`<cloud><rest>`), e.g., public plan catalog. */
  async cloudPublic(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const cloud = this.#cloud();
    try {
      return await this.#fetch(`${cloud}${rest}`, { ...init, ...(signal ? { signal } : {}) });
    } catch (cause) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
    }
  }

  /** A request to OhMyGame's cloud (`<cloud><rest>`) as the account signed in, retrying once with a refreshed token on 401. */
  async cloud(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const { cloud } = this.#signedIn();
    const send = (token: string) => this.#fetch(`${cloud}${rest}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
    try {
      return await fetchWithTokenRetry(this.#account, send, { signal });
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
    }
  }

  /** Fetches the signed-in account's subscription status from `GET /api/billing/subscription`. */
  async subscription(signal?: AbortSignal): Promise<AccountSubscription> {
    const { cloud, user } = this.#signedIn();
    const key = `${cloud}\0${user}`;
    if (this.#readingSubscription?.for !== key) {
      // Share one in-flight lookup across concurrent callers (`account_subscription` + `account_usage`), decoupled from one caller's abort.
      const promise = this.#fetchSubscription().finally(() => {
        if (this.#readingSubscription?.promise === promise) this.#readingSubscription = undefined;
      });
      this.#readingSubscription = { for: key, promise };
    }
    return withAbort(this.#readingSubscription.promise, signal);
  }

  async #fetchSubscription(): Promise<AccountSubscription> {
    const response = await this.cloud("/api/billing/subscription", {}, AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS));
    const body = (await response.json().catch(() => undefined)) as { data?: AccountSubscription; error?: { message?: string } | string; message?: string } | undefined;
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (response.status === 404) throw new EngineError("not_found", "This OhMyGame cloud does not expose subscription status.");
    if (!response.ok || !body?.data) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't read subscription status (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    this.rememberDashboardUrl(body.data.dashboard_url);
    return body.data;
  }

  /** Fetches public subscription plans from `GET /api/billing/plans`. */
  async plans(signal?: AbortSignal): Promise<AccountPlan[]> {
    const response = await this.cloudPublic("/api/billing/plans", {}, signal);
    const body = (await response.json().catch(() => undefined)) as { data?: AccountPlan[]; error?: { message?: string } | string; message?: string } | undefined;
    if (!response.ok || !Array.isArray(body?.data)) {
      const msg = cloudErrorMessage(body);
      throw new EngineError("unavailable", `OhMyGame's cloud couldn't list plans (${response.status}${msg ? `: ${msg}` : ""}).`, { retryable: true });
    }
    return body.data;
  }

  async #billingLink(pathname: string, init: RequestInit, copy: { badRequest: string; unavailable: string; fallback: string }, signal?: AbortSignal): Promise<string> {
    const response = await this.cloud(pathname, init, signal);
    const body = (await response.json().catch(() => undefined)) as { data?: { url?: unknown }; error?: { message?: string } | string; message?: string } | undefined;
    const msg = cloudErrorMessage(body);
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (response.status === 400) throw new EngineError("invalid_input", msg ?? copy.badRequest);
    if (response.status === 503) throw new EngineError("unavailable", msg ?? copy.unavailable, { retryable: true });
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

  /** Drops the cached model list so the next sync asks the relay again (e.g. after subscribing). */
  clearModels(): void {
    this.#models = undefined;
  }

  /** Forgets the relay key and synced model cache, as on signing out or switching accounts. */
  forget(): void {
    this.#credential = undefined;
    this.#models = undefined;
    this.#readingSubscription = undefined;
    this.#dashboardUrl = undefined;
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
    const body = await readBody(request).catch(() => undefined);
    if (body === undefined) return sendError(response, 413, "request_too_large", "The request is too large.");
    const aborted = new AbortController();
    response.on("close", () => response.writableFinished || aborted.abort());
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (!DROPPED_REQUEST.has(name) && typeof value === "string") headers[name] = value;
    const send = async (credential: Credential) =>
      this.#fetch(`${credential.baseUrl}${rest}${url.search}`, {
        method: request.method ?? "GET",
        headers: { ...headers, authorization: `Bearer ${credential.apiKey}` },
        ...(body.length && request.method !== "GET" && request.method !== "HEAD" ? { body } : {}),
        signal: aborted.signal,
      });
    let upstream: Response;
    try {
      upstream = await send(await this.credential(aborted.signal));
      // The relay stopped taking the key (it was replaced): trade for a new one once.
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        upstream = await send(await this.credential(aborted.signal, true));
      }
    } catch (cause) {
      if (aborted.signal.aborted) return;
      if (cause instanceof EngineError) return sendError(response, cause.code === "auth_required" ? 401 : 503, cause.code === "auth_required" ? "authentication_error" : "api_error", cause.message + (cause.code === "auth_required" ? " Run `omg account login`." : ""));
      return sendError(response, 502, "api_error", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`);
    }
    // Subscription required, model not in plan, or monthly quota exhausted: surface an actionable message to every agent.
    if (upstream.status === 403) {
      const text = await upstream.text().catch(() => "");
      let said: unknown;
      try {
        said = JSON.parse(text);
      } catch {}
      const refused = relayError(403, said, this.accountUrl());
      if (refused.next) return sendError(response, 403, "permission_error", refused.message);
      response.writeHead(403, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      return void response.end(text);
    }
    const back: Record<string, string> = {};
    upstream.headers.forEach((value, name) => DROPPED_RESPONSE.has(name) || (back[name] = value));
    response.writeHead(upstream.status, back);
    if (!upstream.body) return void response.end();
    // Streamed as it comes: a model's answer arrives a few words at a time.
    const stream = Readable.fromWeb(upstream.body as never);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
    await new Promise<void>((resolve) => response.on("close", resolve));
  }

  /**
   * Syncs the engine's relay model snapshot (`relay-models.json`) and Pi's `ohmygame` provider to match the account:
   * signed in, the relay's chat models at this engine's gateway (its address changes each start), the key read from
   * GATEWAY_KEY_VARIABLE; signed out or unsubscribed, gone. When the relay can't be asked, previous models stay at the
   * new address. True when the models changed.
   */
  async syncPi(home: string, engineUrl: string): Promise<boolean> {
    const before = JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null);
    const beforeRelay = JSON.stringify(readSyncedModels(home));
    const changed = () => JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null) !== before || JSON.stringify(readSyncedModels(home)) !== beforeRelay;
    if (!this.#account.user() || !this.#config.get("cloud.url").value) {
      setPiProvider(home, OHMYGAME_PROVIDER, undefined);
      rmSync(path.join(home, RELAY_MODELS_FILE), { force: true });
      return changed();
    }
    let synced: RelayModel[] | undefined;
    try {
      synced = (await this.models()).filter(isChatModel);
    } catch {
      const prior = readSyncedModels(home);
      synced = prior.length ? prior : undefined;
    }
    if (synced?.length) writeStored(path.join(home, RELAY_MODELS_FILE), { version: 1, models: synced }, 0o600);
    else rmSync(path.join(home, RELAY_MODELS_FILE), { force: true });
    setPiProvider(
      home,
      OHMYGAME_PROVIDER,
      synced?.length ? { name: "OhMyGame", baseUrl: `${engineUrl}${GATEWAY_PATH}/v1`, api: "openai-completions", apiKey: `$${GATEWAY_KEY_VARIABLE}`, models: synced.map((model) => ({ id: model.id })) } : undefined,
    );
    return changed();
  }

  /** The relay's models for this account, kept a few minutes. */
  async models(signal?: AbortSignal): Promise<RelayModel[]> {
    const credential = await this.credential(signal);
    if (this.#models && this.#models.for === credential.apiKey && Date.now() - this.#models.at < MODELS_TTL_MS) return this.#models.models;
    // Asked twice at once (the engine starting, a page opening): one request. Decoupled from one caller's AbortSignal.
    this.#listing ??= this.#list(credential).finally(() => (this.#listing = undefined));
    return withAbort(this.#listing, signal);
  }

  async #list(credential: Credential): Promise<RelayModel[]> {
    const read = async (held: Credential) =>
      this.#fetch(`${held.baseUrl}/models`, { headers: { authorization: `Bearer ${held.apiKey}` }, signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS) }).catch((cause: unknown) => {
        throw new EngineError("unavailable", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
      });
    let held = credential;
    let response = await read(held);
    if (response.status === 401) response = await read((held = await this.credential(undefined, true)));
    if (!response.ok) throw new EngineError("unavailable", `OhMyGame's model relay answered ${response.status} for its models.`, { retryable: true });
    const body = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
    if (!Array.isArray(body?.data)) throw new EngineError("failed", "OhMyGame's model relay answered without a model list.");
    const seen = new Set<string>();
    const models = body.data.flatMap((item: { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown }): RelayModel[] => {
      if (typeof item?.id !== "string" || !item.id.trim() || seen.has(item.id)) return [];
      seen.add(item.id);
      const endpoints = Array.isArray(item.supported_endpoint_types) ? item.supported_endpoint_types.filter((value): value is string => typeof value === "string" && value.length > 0) : undefined;
      return [{ id: item.id, ...(typeof item.owned_by === "string" ? { owned_by: item.owned_by } : {}), ...(endpoints?.length ? { supported_endpoint_types: endpoints } : {}) }];
    });
    this.#models = { at: Date.now(), for: held.apiKey, models };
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
  const { current, quota, activation, payment_issue: paymentIssue } = subscription;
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
    return `${parts.join(" · ")}. Manage at ${dashboardUrl}/billing.`;
  }
  if (activation) return `Activating ${activation.plan_name}. Refresh in a moment.`;
  if (paymentIssue) return `${paymentIssue.plan_name} needs payment (${paymentIssue.status}). Manage at ${dashboardUrl}/billing.`;
  return `Not subscribed. View plans at ${dashboardUrl}/plans.`;
}

function subscriptionFingerprint(userId: string | undefined, sub: AccountSubscription): string {
  return `${userId ?? ""}:${sub.account_status}:${sub.current?.plan_key ?? ""}:${sub.current?.status ?? ""}`;
}

export interface GatewayEntryOptions {
  openBrowser: (url: string) => boolean;
  /** Re-syncs Pi and OhMyGame media entries after a subscription change or explicit refresh. */
  refreshModels: () => Promise<void>;
}

export function gatewayEntries(gateway: Gateway, engineUrl: () => string, options: GatewayEntryOptions): Entry[] {
  let lastFingerprint: string | undefined;
  const maybeSyncFor = async (subscription: AccountSubscription | undefined, force = false) => {
    let changed = false;
    if (subscription) {
      const next = subscriptionFingerprint(gateway.userId(), subscription);
      changed = lastFingerprint !== undefined && lastFingerprint !== next;
      lastFingerprint = next;
    }
    if (force || changed) {
      gateway.clearModels();
      await options.refreshModels();
    }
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
      }),
      async run(input, context) {
        const subscription = await gateway.subscription(context.signal);
        await maybeSyncFor(subscription, Boolean(input.refresh));
        const dashboardUrl = gateway.accountUrl();
        return {
          text: describeSubscription(subscription, dashboardUrl),
          data: {
            ...subscription,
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
        const opened = input.browser && process.env.OMG_NO_BROWSER !== "1" && options.openBrowser(url);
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
        const opened = input.browser && process.env.OMG_NO_BROWSER !== "1" && options.openBrowser(url);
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
      description: "Your OhMyGame subscription quota, what OhMyGame's models used in the last 30 days, recent requests (20 a page), and daily free 3D quotas.",
      risk: "read",
      scope: "global",
      input: Type.Object({
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: "Which page of requests" })),
        refresh: Type.Optional(Type.Boolean({ description: "Refresh available OhMyGame models from the relay too" })),
      }),
      async run(input, context) {
        const page = input.page ?? 1;
        const subscriptionPromise =
          page === 1
            ? // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud before /api/billing/subscription existed returns 404.
              gateway.subscription(AbortSignal.any([context.signal, AbortSignal.timeout(15_000)])).catch(() => undefined)
            : Promise.resolve(undefined);
        const quotasPromise =
          page === 1
            ? gateway
                .cloud("/v1/me/quotas", {}, AbortSignal.any([context.signal, AbortSignal.timeout(3000)]))
                .then(async (res) => {
                  if (!res.ok) return undefined;
                  const parsed = (await res.json().catch(() => undefined)) as { quotas?: unknown } | undefined;
                  if (!Array.isArray(parsed?.quotas)) return undefined;
                  return parsed.quotas.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"));
                })
                .catch(() => undefined)
            : Promise.resolve(undefined);
        const [response, subscription, quotas] = await Promise.all([gateway.cloud(`/api/usage?page=${page}`, {}, context.signal), subscriptionPromise, quotasPromise]);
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
        if (!response.ok || !body?.data?.summary) {
          const msg = cloudErrorMessage(body);
          throw new EngineError("unavailable", `OhMyGame's cloud couldn't say the usage (${response.status}${msg ? `: ${msg}` : ""}).`);
        }
        await maybeSyncFor(subscription, Boolean(input.refresh));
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
            ...(quotas?.length ? { quotas } : {}),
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
          await options.refreshModels();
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
