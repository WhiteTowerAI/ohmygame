// The gateway to OhMyGame's model relay: agents on this computer send their
// model requests to <engine>/gateway/v1/..., in any of the relay's formats (OpenAI's Chat Completions and Responses,
// Anthropic's Messages), and the engine sends them on to the relay with the account's relay key, streaming the answer
// back as it comes. The relay key is traded for the account's sign-in at the cloud (`POST /api/credential`), kept as a
// secret of this engine's home and traded again when the relay stops taking it. Neither it nor the sign-in leaves the
// engine: callers prove themselves with the engine's own token (as a bearer or `x-api-key`), which agents the engine
// starts already hold, and which lasts exactly as long as this engine's address.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { type ChatModel, ENDPOINT_FILE } from "@omg/protocol";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { Type } from "typebox";
import type { AccountAccess } from "../account/module.ts";
import type { Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { Secret } from "../core/secrets.ts";
import { OHMYGAME_PROVIDER, piProvider, setPiProvider } from "../providers/custom.ts";

/** Where the gateway answers on the engine's address. */
export const GATEWAY_PATH = "/gateway";
/** The variable an agent the engine starts reads the gateway's key (the engine's token) from. */
export const GATEWAY_KEY_VARIABLE = "OMG_GATEWAY_KEY";
/** A chat model through the gateway, as agents' model lists name it: `ohmygame/<relay id>`. */
export const OWN_MODEL_PREFIX = "ohmygame/";
export const isOwnModel = (model: string | undefined) => Boolean(model?.startsWith(OWN_MODEL_PREFIX));
/** The relay's id of an `ohmygame/` model; any other as it is. */
export const relayModel = (model: string) => (isOwnModel(model) ? model.slice(OWN_MODEL_PREFIX.length) : model);

/** The engine running for `home`: its address and token, from its endpoint file; undefined when none runs there. */
export function gatewayAccess(home: string): { url: string; token: string } | undefined {
  try {
    const { url, token } = JSON.parse(readFileSync(path.join(home, ENDPOINT_FILE), "utf8")) as { url?: unknown; token?: unknown };
    return typeof url === "string" && url && typeof token === "string" && token ? { url: `${url}${GATEWAY_PATH}`, token } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The account's chat models an agent speaks, from Pi's OhMyGame provider (which the engine keeps as the account is),
 * as entries of its model list: Claude Code takes Anthropic's (the Messages API), Codex the others (Responses).
 */
export function ownModels(home: string | undefined, family: "anthropic" | "openai"): ChatModel[] {
  if (!home) return [];
  const models = piProvider(home, OHMYGAME_PROVIDER)?.models;
  if (!Array.isArray(models)) return [];
  return (models as { id?: unknown }[]).flatMap((model) => {
    if (typeof model.id !== "string") return [];
    const anthropic = /^claude/i.test(model.id);
    return anthropic === (family === "anthropic") ? [{ id: `${OWN_MODEL_PREFIX}${model.id}`, title: model.id, description: "OhMyGame" }] : [];
  });
}

/** Relay models that aren't for chatting: pictures, video, sound, embeddings. */
const NOT_CHAT = /image|dall-e|embed|tts|whisper|moderation|sora|seedance|video|rerank|audio|speech|3d/i;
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
}

export interface RelayModel {
  id: string;
  owned_by?: string;
}

/** The relay's address must be https, but for one on this computer (tests). */
function relayBase(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a relay address.");
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new EngineError("failed", "OhMyGame's cloud gave a relay address that isn't https.");
  return url.href.replace(/\/+$/, "");
}

/** Where people add credits to their OhMyGame account. */
export const TOP_UP_URL = "https://account.ohmygame.ai";

/** What a refusal from the relay says to people: credits run out (New API's 403), or the relay's own words. */
export function relayError(status: number, body: unknown): EngineError {
  const error = (body as { error?: { message?: unknown; type?: unknown; code?: unknown } } | undefined)?.error;
  const message = typeof error?.message === "string" ? error.message : "";
  if (status === 403 && /quota/i.test(`${String(error?.type)} ${String(error?.code)} ${message}`))
    return new EngineError("failed", `Your OhMyGame credits have run out. Add more at ${TOP_UP_URL}.`, { next: TOP_UP_URL, retryable: false });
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
  readonly #config: Config;
  readonly #account: AccountAccess;
  readonly #fetch: typeof fetch;
  readonly #token: Buffer;
  readonly #secret: Secret;
  #credential: Credential | undefined;
  #trading: Promise<Credential> | undefined;
  #models: { at: number; for: string; models: RelayModel[] } | undefined;
  #listing: Promise<RelayModel[]> | undefined;

  constructor(options: { home: string; config: Config; account: AccountAccess; token: string; fetch?: typeof fetch }) {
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

  /** The relay key for the account signed in now: kept, else traded for at the cloud. */
  async credential(_signal?: AbortSignal, again = false): Promise<Credential> {
    const { cloud, user } = this.#signedIn();
    const mine = (held: Credential | undefined) => (held && held.cloud === cloud && held.user === user ? held : undefined);
    if (!again) {
      const held = mine(this.#credential) ?? mine(this.#read());
      if (held) return (this.#credential = held);
    }
    // Don't tie a shared credential trade to one caller's abort signal.
    this.#trading ??= this.#trade(cloud, user).finally(() => (this.#trading = undefined));
    return this.#trading;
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
    const timeout = AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.#fetch(`${cloud}/api/credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.#account.accessToken()}` },
        signal: timeout,
      });
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
    }
    const body = (await response.json().catch(() => undefined)) as { data?: { base_url?: unknown; api_key?: unknown }; error?: { message?: string } } | undefined;
    if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
    if (!response.ok) throw new EngineError("unavailable", `OhMyGame's cloud couldn't give a key for its models (${response.status}${body?.error?.message ? `: ${body.error.message}` : ""}).`, { retryable: true });
    const apiKey = body?.data?.api_key;
    if (typeof apiKey !== "string" || !apiKey.trim()) throw new EngineError("failed", "OhMyGame's cloud answered without a key.");
    const credential: Credential = { version: 1, cloud, user, baseUrl: relayBase(body?.data?.base_url), apiKey: apiKey.trim() };
    // Avoid writing back a stale relay key if the user signed out or switched accounts mid-flight.
    if (this.#account.user()?.id !== user || this.#config.get("cloud.url").value?.replace(/\/+$/, "") !== cloud)
      throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
    this.#secret.write(JSON.stringify(credential));
    this.#credential = credential;
    this.#models = undefined;
    return credential;
  }

  /** Whether there is an account to use OhMyGame's models with. */
  signedIn(): boolean {
    return Boolean(this.#account.user() && this.#config.get("cloud.url").value);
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

  /** A request to OhMyGame's cloud (`<cloud><rest>`) as the account signed in. */
  async cloud(rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const { cloud } = this.#signedIn();
    const token = await this.#account.accessToken(signal);
    try {
      return await this.#fetch(`${cloud}${rest}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${cause instanceof Error ? cause.message : String(cause)}).`);
    }
  }

  /** Forgets the relay key, as on signing out. */
  forget(): void {
    this.#credential = undefined;
    this.#models = undefined;
    this.#secret.delete();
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
    // Credits run out: the agent shows the relay's error, so it says so, and where to add more.
    if (upstream.status === 403) {
      const text = await upstream.text().catch(() => "");
      let said: unknown;
      try {
        said = JSON.parse(text);
      } catch {}
      const refused = relayError(403, said);
      if (refused.next === TOP_UP_URL) return sendError(response, 403, "permission_error", refused.message);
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
   * Pi's `ohmygame` provider, kept as the account is: signed in, the relay's chat models at this engine's gateway
   * (its address changes each start), the key read from GATEWAY_KEY_VARIABLE; signed out, gone. When the relay
   * can't be asked, the models from before stay, at the new address. True when the models changed.
   */
  async syncPi(home: string, engineUrl: string): Promise<boolean> {
    const before = JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null);
    const changed = () => JSON.stringify(piProvider(home, OHMYGAME_PROVIDER)?.models ?? null) !== before;
    if (!this.#account.user() || !this.#config.get("cloud.url").value) {
      setPiProvider(home, OHMYGAME_PROVIDER, undefined);
      return changed();
    }
    let models: { id: string }[] | undefined;
    try {
      models = (await this.models()).filter((model) => !NOT_CHAT.test(model.id)).map((model) => ({ id: model.id }));
    } catch {
      const before = piProvider(home, OHMYGAME_PROVIDER)?.models;
      models = Array.isArray(before) ? (before as { id: string }[]) : undefined;
    }
    setPiProvider(home, OHMYGAME_PROVIDER, models?.length ? { name: "OhMyGame", baseUrl: `${engineUrl}${GATEWAY_PATH}/v1`, api: "openai-completions", apiKey: `$${GATEWAY_KEY_VARIABLE}`, models } : undefined);
    return changed();
  }

  /** The relay's models for this account, kept a few minutes. */
  async models(signal?: AbortSignal): Promise<RelayModel[]> {
    const credential = await this.credential(signal);
    if (this.#models && this.#models.for === credential.apiKey && Date.now() - this.#models.at < MODELS_TTL_MS) return this.#models.models;
    // Asked twice at once (the engine starting, a page opening): one request.
    this.#listing ??= this.#list(credential, signal).finally(() => (this.#listing = undefined));
    return this.#listing;
  }

  async #list(credential: Credential, signal?: AbortSignal): Promise<RelayModel[]> {
    const read = async (held: Credential) =>
      this.#fetch(`${held.baseUrl}/models`, { headers: { authorization: `Bearer ${held.apiKey}` }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS)]) : AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS) }).catch((cause: unknown) => {
        throw new EngineError("unavailable", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`, { retryable: true });
      });
    let held = credential;
    let response = await read(held);
    if (response.status === 401) response = await read((held = await this.credential(signal, true)));
    if (!response.ok) throw new EngineError("unavailable", `OhMyGame's model relay answered ${response.status} for its models.`, { retryable: true });
    const body = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
    if (!Array.isArray(body?.data)) throw new EngineError("failed", "OhMyGame's model relay answered without a model list.");
    const seen = new Set<string>();
    const models = body.data.flatMap((item: { id?: unknown; owned_by?: unknown }) => {
      if (typeof item?.id !== "string" || !item.id.trim() || seen.has(item.id)) return [];
      seen.add(item.id);
      return [{ id: item.id, ...(typeof item.owned_by === "string" ? { owned_by: item.owned_by } : {}) }];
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

/** The cloud's `GET /api/usage`: the account's last 30 days, in dollars. */
export interface Usage {
  summary: { total_spend: number; available_balance: number; total_requests: number; currency: string; range_days: number };
  logs: { id: number | string; created_at: string; model: string; api_key: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  pagination: { page: number; total: number; total_pages: number };
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

export function gatewayEntries(gateway: Gateway, engineUrl: () => string): Entry[] {
  return [
    defineEntry({
      name: "account_usage",
      command: ["account", "usage"],
      summary: "Show your OhMyGame credits: the balance, and what the last 30 days spent",
      description: `Your OhMyGame account's balance, what OhMyGame's models spent in the last 30 days and those requests, newest first, 20 a page. Add credits at ${TOP_UP_URL}.`,
      risk: "read",
      scope: "global",
      input: Type.Object({ page: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: "Which page of requests" })) }),
      async run(input, context) {
        const page = input.page ?? 1;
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
        const [response, quotas] = await Promise.all([gateway.cloud(`/api/usage?page=${page}`, {}, context.signal), quotasPromise]);
        const body = (await response.json().catch(() => undefined)) as { data?: Usage; error?: { message?: string } } | undefined;
        if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
        if (!response.ok || !body?.data?.summary) throw new EngineError("unavailable", `OhMyGame's cloud couldn't say the usage (${response.status}${body?.error?.message ? `: ${body.error.message}` : ""}).`);
        const { summary, logs, pagination } = body.data;
        const tokens = (count: number) => count.toLocaleString("en-US");
        const lines = [
          `Balance ${money(summary.available_balance)}. Last ${summary.range_days} days: ${money(summary.total_spend)} over ${summary.total_requests} ${summary.total_requests === 1 ? "request" : "requests"}.`,
          ...logs.map((log) => `  ${log.created_at.slice(0, 16).replace("T", " ")}  ${log.model}  ${tokens(log.prompt_tokens)} in, ${tokens(log.completion_tokens)} out  ${money(log.amount)}`),
          ...(pagination.total_pages > 1 ? [`Page ${pagination.page} of ${pagination.total_pages}: --page for another.`] : []),
          `Add credits at ${TOP_UP_URL}.`,
        ];
        return { text: lines.join("\n"), data: { ...body.data, topUp: TOP_UP_URL, ...(quotas?.length ? { quotas } : {}) } };
      },
    }),
    defineEntry({
      name: "gateway_status",
      command: ["gateway"],
      agents: false,
      summary: "Whether this engine's gateway to OhMyGame's models works, and which models it has",
      description: `Agents on this computer reach OhMyGame's models, paid for from your OhMyGame account, at <engine>${GATEWAY_PATH}/v1 with the engine's token as the API key; the engine adds the account's key. Needs you signed in to OhMyGame.`,
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run(_input, context) {
        const address = `${engineUrl()}${GATEWAY_PATH}/v1`;
        const models = await gateway.models(context.signal);
        return {
          text: [`OhMyGame's models at ${address}:`, ...(models.length ? models.map((model) => `  ${model.id}`) : ["  (none for this account)"])].join("\n"),
          // `chat`: the ones an agent can talk to (`omg claude` and `omg codex` pick from them).
          data: { url: address, models, chat: models.filter((model) => !NOT_CHAT.test(model.id)).map((model) => model.id) },
        };
      },
    }),
  ];
}
