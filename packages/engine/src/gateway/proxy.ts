// Loopback model relay proxy (`/gateway/v1/*` and `/gateway/v1beta/models/*`).
// Authenticates callers with the engine's own token, swaps in the account's relay API key,
// strips incoming `x-goog-api-key` and `?key=`, pins per-request account generation, preserves
// structured wire errors + `X-OMG-Error-Code` + `X-OMG-Request-Id`, records errors into the bounded
// recent-error ring buffer, and triggers cooled reactive catalog/quota refreshes on relay denials.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ENDPOINT_FILE } from "@omg/protocol";
import type { CloudClient } from "../account/cloud-client.ts";
import type { AccountState } from "../account/state.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { GATEWAY_PATH } from "../relay-catalog/project.ts";
import { type RelayCredentials, type StoredRelayCredential } from "./credentials.ts";
import {
  buildRelayErrorMeta,
  correlationHeaders,
  extractRelayErrorFields,
  recentRelayErrors,
  relayError,
  sendGatewayError,
} from "./errors.ts";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** Request headers stripped before forwarding upstream. */
const DROPPED_REQUEST = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
  "origin",
  "referer",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "sec-websocket-protocol",
]);
/** Response headers stripped before returning to caller. */
const DROPPED_RESPONSE = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
]);

/** The engine running for `home`: its gateway URL and token, from its endpoint file. */
export function gatewayAccess(home: string): { url: string; token: string } | undefined {
  try {
    const { url, token } = JSON.parse(readFileSync(path.join(home, ENDPOINT_FILE), "utf8")) as { url?: unknown; token?: unknown };
    return typeof url === "string" && url && typeof token === "string" && token ? { url: `${url}${GATEWAY_PATH}`, token } : undefined;
  } catch {
    return undefined;
  }
}

/** Validates `/gateway/v1/<rest>` and `/gateway/v1beta/models[/*]` and rejects encoded traversal segments. */
function parseGatewayTarget(pathname: string): { prefix: "/v1" | "/v1beta"; rest: string } | undefined {
  let prefix: "/v1" | "/v1beta";
  let rest: string;
  if (pathname.startsWith(`${GATEWAY_PATH}/v1/`)) {
    prefix = "/v1";
    rest = pathname.slice(`${GATEWAY_PATH}/v1`.length);
  } else if (pathname === `${GATEWAY_PATH}/v1beta/models` || pathname.startsWith(`${GATEWAY_PATH}/v1beta/models/`)) {
    prefix = "/v1beta";
    rest = pathname.slice(`${GATEWAY_PATH}/v1beta`.length);
  } else {
    return undefined;
  }
  for (const part of rest.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) return undefined;
  }
  return { prefix, rest };
}

function buildUpstreamUrl(relayOrigin: string, target: { prefix: "/v1" | "/v1beta"; rest: string }, search: string): string {
  const base = relayOrigin.replace(/\/+$/, "");
  const params = new URLSearchParams(search);
  // Strip incoming Gemini `?key=` query param so the engine's relay credential is always authoritative.
  params.delete("key");
  const cleanSearch = params.toString() ? `?${params.toString()}` : "";
  return `${base}${target.prefix}${target.rest}${cleanSearch}`;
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

function extractRequestedModel(pathname: string, body: Buffer | undefined): string | undefined {
  const geminiMatch = /\/v1beta\/models\/([^/:]+)/.exec(pathname);
  if (geminiMatch?.[1]) {
    try {
      return decodeURIComponent(geminiMatch[1]);
    } catch {
      return geminiMatch[1];
    }
  }
  if (!body?.length) return undefined;
  if (body.length > 1024 * 1024) {
    // Large multimodal requests can put the model after the attachments. Walk the
    // buffered JSON once, skipping strings and nested keys without decoding the media.
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < body.length; i++) {
      const char = String.fromCharCode(body[i]!);
      if (quoted) {
        if (char === "\\") i++;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        if (depth === 1 && body.toString("utf8", i, i + 7) === '"model"') {
          const match = /^"model"\s*:\s*"([^"\\]+)"/.exec(body.toString("utf8", i, i + 512));
          if (match) return match[1]!.trim() || undefined;
        }
        quoted = true;
      } else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
    return typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : undefined;
  } catch {
    return undefined;
  }
}

interface GatewayOptions {
  home: string;
  cloud: CloudClient;
  credentials: RelayCredentials;
  accountState?: AccountState;
  token: string;
  fetch?: typeof fetch;
  onReactiveCatalogRefresh?: () => void;
}

export class Gateway {
  readonly #home: string;
  readonly #cloud: CloudClient;
  readonly #credentials: RelayCredentials;
  readonly #accountState?: AccountState;
  readonly #fetch: typeof fetch;
  readonly #token: Buffer;
  #onReactiveCatalogRefresh?: () => void;

  constructor(options: GatewayOptions) {
    this.#home = options.home;
    this.#cloud = options.cloud;
    this.#credentials = options.credentials;
    this.#accountState = options.accountState;
    this.#fetch = options.fetch ?? netFetch;
    this.#token = Buffer.from(options.token);
    this.#onReactiveCatalogRefresh = options.onReactiveCatalogRefresh;
  }

  setReactiveCatalogRefresh(handler: () => void): void {
    this.#onReactiveCatalogRefresh = handler;
  }

  accountUrl(): string {
    return this.#cloud.accountUrl(this.#credentials.cachedDashboardUrl());
  }

  /** Forgets relay credentials and recent error buffer (on sign-out / account switch). */
  forget(): void {
    this.#credentials.forget();
    recentRelayErrors(this.#home).clear();
  }

  /** Whether an incoming request carries the engine's token (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, or `?key=`). */
  allows(request: IncomingMessage, url?: URL): boolean {
    const auth = request.headers.authorization ?? "";
    const given = auth.startsWith("Bearer ")
      ? auth.slice(7)
      : String(request.headers["x-api-key"] ?? request.headers["x-goog-api-key"] ?? url?.searchParams.get("key") ?? "");
    const bytes = Buffer.from(given);
    return bytes.length === this.#token.length && timingSafeEqual(bytes, this.#token);
  }

  /** Direct relay request helper (for engine-owned media entries like `ohmygame_image`, `ohmygame_video`, `ohmygame_audio`). */
  async relay(rest: string, init: RequestInit = {}, signal?: AbortSignal, beforeSend?: () => void): Promise<Response> {
    const pinnedCloud = this.#cloud.cloudUrl();
    const pinnedUser = this.#cloud.userId();
    const pinnedGeneration = this.#credentials.generation();
    const isCurrent = () =>
      this.#credentials.generation() === pinnedGeneration &&
      this.#cloud.cloudUrl() === pinnedCloud &&
      this.#cloud.userId() === pinnedUser;
    const send = async (cred: StoredRelayCredential) => {
      if (!isCurrent()) {
        throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", { next: "omg account login" });
      }
      const targetUrl = buildUpstreamUrl(cred.relayOrigin, { prefix: "/v1", rest }, "");
      signal?.throwIfAborted();
      beforeSend?.();
      beforeSend = undefined;
      return this.#fetch(targetUrl, {
        ...init,
        redirect: "manual",
        headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${cred.apiKey}` },
        ...(signal ? { signal } : {}),
      });
    };
    try {
      const first = await this.#credentials.get(signal);
      let response = await send(first);
      if (response.status === 401 && isCurrent()) {
        await response.body?.cancel().catch(() => {});
        response = await send(await this.#credentials.get(signal, first.apiKey));
      }
      if (!isCurrent()) {
        await response.body?.cancel().catch(() => {});
        throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", { next: "omg account login" });
      }
      return response;
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      if (signal?.aborted) {
        const isTimeout = cause instanceof Error && cause.name === "TimeoutError";
        throw isTimeout
          ? new EngineError("unavailable", "OhMyGame's model relay took too long to answer.", { retryable: true })
          : new EngineError("cancelled", "Cancelled.");
      }
      throw new EngineError("unavailable", `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`, {
        retryable: true,
      });
    }
  }

  /** Handles `<engine>/gateway/v1/*` and `<engine>/gateway/v1beta/models/*`. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (!this.allows(request, url)) {
      return sendGatewayError(response, 401, {
        type: "authentication_error",
        code: "authentication_required",
        message: "Use the OhMyGame engine's token as the API key.",
      });
    }
    const target = parseGatewayTarget(url.pathname);
    if (!target) {
      return sendGatewayError(response, 404, {
        type: "not_found_error",
        code: "not_found",
        message: `No route ${url.pathname}; the gateway is at ${GATEWAY_PATH}/v1/ and ${GATEWAY_PATH}/v1beta/models/.`,
      });
    }
    // Pin account identity and generation BEFORE reading the request body so mid-body switches never cross accounts.
    const pinnedCloud = this.#cloud.cloudUrl();
    const pinnedUser = this.#cloud.userId();
    const pinnedGeneration = this.#credentials.generation();
    const isCurrent = () =>
      this.#credentials.generation() === pinnedGeneration &&
      this.#cloud.cloudUrl() === pinnedCloud &&
      this.#cloud.userId() === pinnedUser;

    let body: Buffer | undefined = await readBody(request).catch(() => undefined);
    if (body === undefined) {
      return sendGatewayError(response, 413, {
        type: "request_too_large",
        code: "request_too_large",
        message: "The request is too large.",
      });
    }
    const sessionChanged = () => sendGatewayError(response, 401, {
      type: "authentication_error",
      code: "authentication_required",
      message: "Your OhMyGame account session changed. Retry the request.",
    });
    const refreshSuspension = () => {
      this.#onReactiveCatalogRefresh?.();
      void this.#accountState?.getBilling({ fresh: true, notifyCatalogStale: false }).catch(() => {});
    };
    const aborted = new AbortController();
    response.on("close", () => response.writableFinished || aborted.abort());

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!DROPPED_REQUEST.has(name.toLowerCase()) && typeof value === "string") headers[name] = value;
    }

    const hasAnthropicVersion = typeof request.headers["anthropic-version"] === "string" && request.headers["anthropic-version"].trim().length > 0;
    const sendAnthropicKey =
      target.prefix === "/v1" &&
      hasAnthropicVersion &&
      (target.rest === "/models" || target.rest === "/messages" || target.rest.startsWith("/messages/"));

    const send = async (cred: StoredRelayCredential, payload: Buffer | undefined) => {
      const upstreamUrl = buildUpstreamUrl(cred.relayOrigin, target, url.search);
      return this.#fetch(upstreamUrl, {
        method: request.method ?? "GET",
        redirect: "manual",
        headers: {
          ...headers,
          authorization: `Bearer ${cred.apiKey}`,
          ...(sendAnthropicKey ? { "x-api-key": cred.apiKey } : {}),
          ...(target.prefix === "/v1beta" ? { "x-goog-api-key": cred.apiKey } : {}),
        },
        ...(payload?.length && request.method !== "GET" && request.method !== "HEAD" ? { body: payload } : {}),
        signal: aborted.signal,
      });
    };

    let upstream: Response;
    let requestedModel: string | undefined;
    try {
      if (!isCurrent()) return sessionChanged();
      const first = await this.#credentials.get(aborted.signal);
      if (!isCurrent()) return sessionChanged();
      upstream = await send(first, body);
      // Only rotate on 401 if the account identity and generation haven't changed mid-flight.
      if (upstream.status === 401 && isCurrent()) {
        await upstream.body?.cancel().catch(() => {});
        if (!isCurrent()) return sessionChanged();
        const rotated = await this.#credentials.get(aborted.signal, first.apiKey);
        if (!isCurrent()) return sessionChanged();
        upstream = await send(rotated, body);
      }
      if (!isCurrent()) {
        await upstream.body?.cancel().catch(() => {});
        return sessionChanged();
      }
      if (!upstream.ok) requestedModel = extractRequestedModel(url.pathname, body);
    } catch (cause) {
      if (aborted.signal.aborted) return;
      if (!isCurrent()) return sessionChanged();
      requestedModel = extractRequestedModel(url.pathname, body);
      if (cause instanceof EngineError) {
        const status = cause.code === "auth_required" ? 401 : cause.reason === "account_suspended" ? 403 : cause.reason === "rate_limited" ? 429 : 503;
        const code = cause.reason ?? (cause.code === "auth_required" ? "authentication_required" : "model_temporarily_unavailable");
        if (code === "account_suspended") refreshSuspension();
        recentRelayErrors(this.#home).record({ status, code, model: requestedModel, message: cause.message });
        return sendGatewayError(response, status, {
          type: status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : "api_error",
          code,
          message: cause.message + (cause.code === "auth_required" ? " Run `omg account login`." : ""),
        });
      }
      const message = `Couldn't reach OhMyGame's model relay (${cause instanceof Error ? cause.message : String(cause)}).`;
      recentRelayErrors(this.#home).record({ status: 502, code: "model_temporarily_unavailable", model: requestedModel, message });
      return sendGatewayError(response, 502, {
        type: "api_error",
        code: "model_temporarily_unavailable",
        message,
      });
    } finally {
      body = undefined;
    }

    const trace = correlationHeaders(upstream.headers);
    if (upstream.status === 401) {
      const text = await upstream.text().catch(() => "");
      if (!isCurrent()) return sessionChanged();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Not JSON.
      }
      const fields = extractRelayErrorFields(parsed, upstream.headers);
      const code = fields.code === "credential_expired" ? "credential_expired" : (fields.code ?? "authentication_required");
      const message = "OhMyGame's model relay didn't take the account's key. Run `omg account login`.";
      recentRelayErrors(this.#home).record({ status: 401, code, model: requestedModel, requestId: fields.requestId, message });
      return sendGatewayError(response, 401, {
        type: "authentication_error",
        code,
        message,
        requestId: fields.requestId,
        trace,
      });
    }

    if (upstream.status === 402 || upstream.status === 403 || upstream.status === 404 || upstream.status === 429 || upstream.status === 503) {
      const text = await upstream.text().catch(() => "");
      if (!isCurrent()) return sessionChanged();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Not JSON.
      }
      const fields = extractRelayErrorFields(parsed, upstream.headers);
      const retryHeader = upstream.headers.get("retry-after") ?? undefined;
      const mapped = relayError(upstream.status, parsed, this.accountUrl(), retryHeader, upstream.headers);
      const code = mapped.reason ?? fields.code;

      // Trigger reactive state refreshes for actionable relay rejections.
      if (code === "account_suspended") refreshSuspension();
      if (
        code === "subscription_model_unavailable" ||
        code === "subscription_required" ||
        code === "model_not_found" ||
        code === "model_temporarily_unavailable"
      ) {
        this.#onReactiveCatalogRefresh?.();
      }
      if (upstream.status === 402 || code === "insufficient_user_quota") {
        void this.#accountState?.getQuotas({ fresh: true }).catch(() => {});
      }

      const meta = buildRelayErrorMeta(code, retryHeader, this.#accountState);
      recentRelayErrors(this.#home).record({
        status: upstream.status,
        code,
        model: requestedModel,
        requestId: fields.requestId,
        message: mapped.message,
        ...(meta ? { meta } : {}),
      });

      const errorType =
        upstream.status === 402 || code === "insufficient_user_quota"
          ? "insufficient_quota"
          : upstream.status === 403
            ? "permission_error"
            : upstream.status === 404
              ? "not_found_error"
              : upstream.status === 429
                ? "rate_limit_error"
                : "service_unavailable_error";
      return sendGatewayError(response, upstream.status, {
        type: errorType,
        code,
        message: mapped.message,
        requestId: fields.requestId,
        retryAfter: retryHeader,
        trace,
      });
    }

    if (aborted.signal.aborted || response.destroyed || response.closed) {
      await upstream.body?.cancel().catch(() => {});
      return;
    }

    const back: Record<string, string> = {};
    upstream.headers.forEach((value, name) => DROPPED_RESPONSE.has(name.toLowerCase()) || (back[name] = value));
    response.writeHead(upstream.status, back);
    if (!upstream.body) return void response.end();
    const stream = Readable.fromWeb(upstream.body as never);
    await pipeline(stream, response).catch(() => {
      if (!response.destroyed) response.destroy();
    });
  }
}
