// Structured relay wire error mapping and bounded in-process recent-error ring buffer.
// Preserves canonical error codes (`X-OMG-Error-Code`, `error.code`, `X-OMG-Request-Id`, `Retry-After`)
// across OpenAI & Anthropic envelopes and lets `Chats.#failurePayload()` enrich diagnostics even when
// external coding agent CLIs (Claude Code / Codex) flatten HTTP error JSON into plain text.
import type { ServerResponse } from "node:http";
import path from "node:path";
import type { ChatErrorDiagnostics } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";

export const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";

interface RecentRelayError {
  at: number;
  status: number;
  code?: string;
  model?: string;
  requestId?: string;
  message?: string;
  meta?: ChatErrorDiagnostics["meta"];
}

const RECENT_ERROR_LIMIT = 32;
const RECENT_ERROR_TTL_MS = 15_000;

/** Bounded ring buffer (32 entries, 15s TTL) per engine home so chat failure payloads can recover structured relay errors. */
class RecentErrorBuffer {
  readonly #entries: RecentRelayError[] = [];

  record(entry: Omit<RecentRelayError, "at">): void {
    const now = Date.now();
    this.#prune(now);
    this.#entries.push({ ...entry, at: now });
    if (this.#entries.length > RECENT_ERROR_LIMIT) {
      this.#entries.splice(0, this.#entries.length - RECENT_ERROR_LIMIT);
    }
  }

  /** Finds the most recent matching relay error within TTL strictly by `requestId` or exact `model` (never cross-model). */
  match(model?: string, requestId?: string): RecentRelayError | undefined {
    const now = Date.now();
    this.#prune(now);
    if (!this.#entries.length) return undefined;
    if (requestId) {
      for (let i = this.#entries.length - 1; i >= 0; i -= 1) {
        const candidate = this.#entries[i]!;
        if (candidate.requestId === requestId) return candidate;
      }
    }
    const bare = model?.startsWith("ohmygame/") ? model.slice("ohmygame/".length) : model;
    if (bare) {
      for (let i = this.#entries.length - 1; i >= 0; i -= 1) {
        const candidate = this.#entries[i]!;
        if (candidate.model === bare || candidate.model === model) return candidate;
      }
    }
    return undefined;
  }

  clear(): void {
    this.#entries.length = 0;
  }

  #prune(now: number): void {
    let keepFrom = 0;
    while (keepFrom < this.#entries.length && now - this.#entries[keepFrom]!.at > RECENT_ERROR_TTL_MS) {
      keepFrom += 1;
    }
    if (keepFrom > 0) this.#entries.splice(0, keepFrom);
  }
}

const buffersByHome = new Map<string, RecentErrorBuffer>();

export function recentRelayErrors(home: string): RecentErrorBuffer {
  const key = path.resolve(home);
  let buffer = buffersByHome.get(key);
  if (!buffer) {
    buffer = new RecentErrorBuffer();
    buffersByHome.set(key, buffer);
  }
  return buffer;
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

export function retryAfterSeconds(header: string | null | undefined): number | undefined {
  const ms = parseRetryAfterMs(header);
  return ms !== undefined && ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : undefined;
}

export function retryAfterHint(retryAfter: string | null | undefined): string {
  const seconds = retryAfterSeconds(retryAfter);
  return seconds ? ` Try again in ${seconds}s.` : "";
}

/** Builds structured diagnostic `meta` for relay denials (quota usage/reset, Retry-After, plan key). */
export function buildRelayErrorMeta(
  code: string | undefined,
  retryAfterHeader: string | null | undefined,
  accountState?: {
    includedQuotaSummary(): { totalUsd: number; usedUsd: number; resetsAt?: string } | undefined;
    cachedBilling(): { current?: { plan_key?: string } | null } | undefined;
  },
): ChatErrorDiagnostics["meta"] | undefined {
  const retrySec = retryAfterSeconds(retryAfterHeader);
  const quota = code === "insufficient_user_quota" ? accountState?.includedQuotaSummary() : undefined;
  const planKey = accountState?.cachedBilling()?.current?.plan_key;
  const meta: NonNullable<ChatErrorDiagnostics["meta"]> = {
    ...(quota
      ? {
          quotaTotalUsd: quota.totalUsd,
          quotaUsedUsd: quota.usedUsd,
          ...(quota.resetsAt ? { quotaResetsAt: quota.resetsAt } : {}),
        }
      : {}),
    ...(retrySec !== undefined ? { retryAfterSeconds: retrySec } : {}),
    ...(planKey ? { planKey } : {}),
  };
  return Object.keys(meta).length ? meta : undefined;
}

/** Upstream correlation headers kept on rewritten gateway errors, so agents still report request IDs. */
const CORRELATION_HEADERS = ["x-request-id", "request-id", "anthropic-request-id", "cf-ray"] as const;

export function correlationHeaders(headers: Pick<Headers, "get">): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CORRELATION_HEADERS) {
    const value = headers.get(name);
    if (value) out[name] = value;
  }
  return out;
}

/** Extracts canonical error code, type, message, and request ID from a relay response. */
export function extractRelayErrorFields(
  body: unknown,
  headers?: Pick<Headers, "get"> | null,
): { code?: string; type?: string; message: string; requestId?: string } {
  const record = body as { error?: unknown; message?: unknown; type?: unknown; code?: unknown } | undefined;
  // Some upstreams answer flat (`{ message, type, code }`), without the `error` object.
  const error = (record?.error && typeof record.error === "object" ? record.error : record) as { message?: unknown; type?: unknown; code?: unknown } | undefined;
  const headerCode = headers?.get("x-omg-error-code")?.trim() || undefined;
  const bodyCode = typeof error?.code === "string" && error.code.trim() ? error.code.trim() : undefined;
  const type = typeof error?.type === "string" && error.type.trim() ? error.type.trim() : undefined;
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  const requestId = ["x-omg-request-id", ...CORRELATION_HEADERS].map((name) => headers?.get(name)?.trim()).find(Boolean);
  return {
    code: headerCode ?? bodyCode,
    type,
    message,
    requestId,
  };
}

/**
 * Maps a relay HTTP error response to a structured `EngineError` with canonical `reason` (e.g.
 * `subscription_required`, `subscription_model_unavailable`, `insufficient_user_quota`,
 * `model_temporarily_unavailable`, `model_not_found`, `rate_limited`, `account_suspended`).
 */
export function relayError(
  status: number,
  body: unknown,
  accountUrl = DEFAULT_ACCOUNT_URL,
  retryAfter?: string | null,
  headers?: Pick<Headers, "get"> | null,
): EngineError {
  const { code, type, message } = extractRelayErrorFields(body, headers);
  const effectiveCode = code ?? (status === 402 ? "insufficient_user_quota" : status === 429 ? "rate_limited" : status === 503 ? "model_temporarily_unavailable" : status === 404 ? "model_not_found" : undefined);

  if (effectiveCode === "subscription_required") {
    const plansUrl = `${accountUrl}/plans`;
    return new EngineError("failed", `An OhMyGame subscription is required to use OhMyGame's models. View plans at ${plansUrl}.`, {
      reason: "subscription_required",
      next: plansUrl,
      retryable: false,
    });
  }
  if (effectiveCode === "subscription_model_unavailable") {
    const plansUrl = `${accountUrl}/plans`;
    const detail = message ? `${message.replace(/\.$/, "")}.` : "This model is not included in your current OhMyGame subscription.";
    return new EngineError("failed", `${detail} View plans at ${plansUrl}.`, {
      reason: "subscription_model_unavailable",
      next: plansUrl,
      retryable: false,
    });
  }
  if (effectiveCode === "account_suspended") {
    const billingUrl = `${accountUrl}/billing`;
    return new EngineError("failed", message || `Your OhMyGame account is suspended. Manage your account at ${billingUrl}.`, {
      reason: "account_suspended",
      next: billingUrl,
      retryable: false,
    });
  }
  if (status === 402 || effectiveCode === "insufficient_user_quota" || type === "insufficient_user_quota") {
    const billingUrl = `${accountUrl}/billing`;
    return new EngineError("failed", `Your OhMyGame subscription quota has run out. Manage your plan at ${billingUrl}.`, {
      reason: "insufficient_user_quota",
      next: billingUrl,
      retryable: false,
    });
  }
  if (status === 404 && (effectiveCode === "model_not_found" || !effectiveCode)) {
    return new EngineError("not_found", message || "That OhMyGame model was not found on the relay.", {
      reason: "model_not_found",
      retryable: false,
    });
  }
  if (status === 503 || effectiveCode === "model_temporarily_unavailable") {
    return new EngineError("unavailable", message || "This OhMyGame model is temporarily unavailable upstream. Your subscription is active; try again or switch models.", {
      reason: "model_temporarily_unavailable",
      retryable: true,
    });
  }
  if (status === 429 || effectiveCode === "rate_limited") {
    const detail = message ? ` (${message})` : "";
    return new EngineError("unavailable", `OhMyGame's model relay is rate-limiting requests${detail}.${retryAfterHint(retryAfter)}`, {
      reason: "rate_limited",
      retryable: true,
    });
  }
  if (status === 529 || type === "gateway_error" || effectiveCode === "gateway_model_group_unavailable" || effectiveCode === "overloaded_error") {
    return new EngineError("unavailable", `OhMyGame's model relay is temporarily unavailable (${status}${message ? `: ${message}` : ""}).`, {
      ...(effectiveCode ? { reason: effectiveCode } : {}),
      retryable: true,
    });
  }
  if (status === 401 || effectiveCode === "authentication_required" || effectiveCode === "credential_expired") {
    return new EngineError("auth_required", "OhMyGame's model relay didn't take the account's key.", {
      reason: effectiveCode ?? "authentication_required",
      next: "omg account login",
    });
  }
  return new EngineError(status >= 500 ? "unavailable" : "failed", `OhMyGame's model relay refused it (${status}${message ? `: ${message}` : ""}).`, {
    ...(effectiveCode ? { reason: effectiveCode } : {}),
    retryable: status >= 500,
  });
}

/**
 * Writes a structured error response readable by OpenAI, Anthropic, and Gemini clients while preserving
 * `error.code`, `X-OMG-Error-Code`, `X-OMG-Request-Id`, and optional `Retry-After`.
 */
export function sendGatewayError(
  response: ServerResponse,
  status: number,
  options: {
    type: string;
    code?: string;
    message: string;
    requestId?: string;
    retryAfter?: string;
    /** The upstream's correlation headers. */
    trace?: Record<string, string>;
  },
): void {
  const headers: Record<string, string> = { ...options.trace, "content-type": "application/json" };
  if (options.code) headers["x-omg-error-code"] = options.code;
  if (options.requestId) headers["x-omg-request-id"] = options.requestId;
  if (options.retryAfter) headers["retry-after"] = options.retryAfter;
  response.writeHead(status, headers);
  response.end(
    JSON.stringify({
      type: "error",
      error: {
        type: options.type,
        ...(options.code ? { code: options.code } : {}),
        message: options.message,
      },
    }),
  );
}
