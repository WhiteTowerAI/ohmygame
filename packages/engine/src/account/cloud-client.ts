// Unified HTTP client for OhMyGame Cloud's `/api/v1/*` Control Plane API.
// Uses Supabase Bearer tokens for authenticated endpoints (with single-flight token retry),
// validates all Cloud-returned URLs (relay origin, Stripe links, dashboard origin), and maps
// structured Cloud `{ error: { code, message } }` envelopes onto EngineError without legacy fallbacks.
import type {
  AccountBilling,
  AccountCatalog,
  AccountPlan,
  AccountQuotas,
  CatalogWarning,
  CheckoutPreview,
  CheckoutPreviewRequest,
  CheckoutRequest,
  CheckoutResult,
  FreeTierInfo,
  PlanChangePreview,
  ReconcileTarget,
} from "@omg/protocol";
import { serviceUrlProblem, type Config } from "../core/config.ts";
import { classifyDownloadError, EngineError } from "../core/errors.ts";
import { fetchErrorReason, isTimeoutError, netFetch, readErrorJson, readResponseBytes } from "../core/network.ts";
import { DEFAULT_ACCOUNT_URL, retryAfterHint } from "../gateway/errors.ts";
import { type AccountAccess, fetchWithTokenRetry } from "./module.ts";

const DEFAULT_TIMEOUT_MS = 20_000;
const USAGE_TIMEOUT_MS = 15_000;
const CLOUD_RESULT_TIMEOUT_MS = 5 * 60_000;

const RETRYABLE_BILLING_REASONS = new Set([
  "checkout_conflict",
  "subscription_activating",
  "subscription_payment_processing",
]);

interface CloudErrorEnvelope {
  error?: { code?: string; message?: string; details?: unknown } | string;
  message?: string;
}

interface PublicPlansPayload {
  dashboard_url?: string;
  catalog_revision: string;
  currency: string;
  free_tier: FreeTierInfo;
  plans: AccountPlan[];
  catalog_warnings: CatalogWarning[];
}

interface CloudRelayCredentialsPayload {
  credential_id: string;
  relay_origin: string;
  api_key: string;
  expires_at?: number | string | null;
  catalog_revision?: string;
  dashboard_url?: string;
}

interface AccountUsageRecord {
  operation_id?: string;
  id?: number | string;
  credential_id?: string;
  key_name?: string;
  model_id: string;
  modality?: string;
  input_tokens: number;
  output_tokens: number;
  charged_units?: number;
  amount_usd: number;
  multiplier?: number;
  status?: string;
  occurred_at: string;
}

interface AccountCloud3DJobRecord {
  id: string;
  provider: string;
  model_id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "submission_unknown";
  estimated_credits: number;
  created_at: string;
  updated_at?: string;
  message?: string | null;
}

interface CreateCloudJobRequest {
  provider: string;
  modelId: string;
  prompt?: string;
  images?: { mediaType: "image/png" | "image/jpeg"; data: string }[];
  targetPolycount?: number;
  texture?: boolean;
  pbr?: boolean;
}

interface Cloud3DJobSummary {
  id: string;
  provider: string;
  modelId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled" | "cancelled" | "submission_unknown";
  pollAfterMs?: number;
  message?: string;
}

interface AccountUsagePayload {
  summary: {
    total_spend_usd: number;
    total_charged_units?: number;
    total_tokens?: number;
    total_requests: number;
    range_days: number;
  };
  records: AccountUsageRecord[];
  cloud_3d_jobs?: AccountCloud3DJobRecord[];
  pagination: { page: number; limit?: number; total: number; total_pages?: number };
  currency: string;
}

type ConditionalResult<T> =
  | { notModified: true; etag?: string; catalogRevision?: string }
  | { notModified: false; data: T; etag?: string; catalogRevision?: string };

/** Validates a relay origin returned by Cloud (https, or loopback http for local dev/tests). */
function validateRelayOrigin(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new EngineError("failed", "OhMyGame's cloud answered without a relay address.");
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new EngineError("failed", "OhMyGame's cloud returned an invalid relay address.");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password) {
    throw new EngineError("failed", "OhMyGame's cloud gave a relay address that isn't https.");
  }
  return url.href.replace(/\/+$/, "");
}

/** Validates a dashboard URL returned by Cloud (https, or loopback http for local dev/tests). */
export function safeDashboardUrl(value: unknown): string | undefined {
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
function validateStripeUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new EngineError("failed", "OhMyGame's cloud answered without a billing link.");
  }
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

/** Strips an untrusted `pending_checkout.url` from billing snapshots so links can only point to Stripe Checkout. */
function sanitizeBilling(data: AccountBilling): AccountBilling {
  const pending = data.pending_checkout;
  if (!pending?.url) return data;
  try {
    const safeUrl = validateStripeUrl(pending.url);
    return safeUrl === pending.url ? data : { ...data, pending_checkout: { ...pending, url: safeUrl } };
  } catch {
    const { url: _ignored, ...rest } = pending;
    return { ...data, pending_checkout: rest };
  }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function transportFailure(
  cause: unknown,
  effective: AbortSignal | undefined,
  callerSignal?: AbortSignal,
): EngineError {
  const timedOut = callerSignal?.aborted
    ? isTimeoutError(callerSignal.reason)
    : Boolean((effective?.aborted && isTimeoutError(effective.reason)) || isTimeoutError(cause));
  if (cause instanceof EngineError && !(cause.code === "cancelled" && timedOut)) return cause;
  if (callerSignal?.aborted || effective?.aborted) {
    return timedOut
      ? new EngineError("unavailable", "OhMyGame's cloud took too long to answer.", { retryable: true })
      : new EngineError("cancelled", "Cancelled.");
  }
  return new EngineError("unavailable", `Couldn't reach OhMyGame's cloud (${fetchErrorReason(cause)}).`, { retryable: true });
}

function mapCloudError(response: Response, body: CloudErrorEnvelope | undefined, fallback: string): EngineError {
  const rawError = body?.error;
  const code =
    typeof rawError === "string" && rawError.trim()
      ? rawError.trim()
      : typeof rawError === "object" && rawError && typeof rawError.code === "string" && rawError.code
        ? rawError.code
        : undefined;
  const message =
    (typeof rawError === "object" && rawError && typeof rawError.message === "string" && rawError.message
      ? rawError.message
      : undefined) ??
    (typeof body?.message === "string" && body.message ? body.message : undefined);
  if (response.status === 401) {
    return new EngineError("auth_required", message ?? "OhMyGame's cloud didn't take the sign-in.", {
      ...(code ? { reason: code } : {}),
      next: "omg account login",
    });
  }
  if (response.status === 402 || response.status === 403) {
    return new EngineError("failed", message ?? fallback, {
      ...(code ? { reason: code } : {}),
      retryable: false,
    });
  }
  if (response.status === 404) {
    return new EngineError("not_found", message ?? fallback, {
      ...(code ? { reason: code } : {}),
      retryable: false,
    });
  }
  if (response.status === 409) {
    return new EngineError("conflict", message ?? fallback, {
      ...(code ? { reason: code } : {}),
      retryable: Boolean(code && RETRYABLE_BILLING_REASONS.has(code)),
    });
  }
  if (response.status === 400 || response.status === 422) {
    return new EngineError("invalid_input", message ?? fallback, {
      ...(code ? { reason: code } : {}),
      retryable: Boolean(code && RETRYABLE_BILLING_REASONS.has(code)),
    });
  }
  if (response.status === 429 && code === "personal_exhausted") {
    return new EngineError("failed", "Your daily 3D credits have run out. Wait for the daily reset or use another provider.", {
      reason: code,
      retryable: false,
    });
  }
  if (response.status === 429) {
    return new EngineError(
      "unavailable",
      `OhMyGame's cloud is rate-limiting requests${message ? ` (${message})` : ""}.${retryAfterHint(response.headers.get("retry-after"))}`,
      { reason: code ?? "rate_limited", retryable: true },
    );
  }
  if (response.status === 503) {
    return new EngineError("unavailable", message ?? fallback, {
      reason: code ?? "billing_unavailable",
      retryable: true,
    });
  }
  return new EngineError("unavailable", `${fallback} (${response.status}${message ? `: ${message}` : ""}).`, {
    ...(code ? { reason: code } : {}),
    retryable: response.status >= 500,
  });
}

export class CloudClient {
  readonly #config: Config;
  readonly #account: AccountAccess;
  readonly #fetch: typeof fetch;
  #dashboardUrl: string | undefined;
  #generation = 0;

  constructor(options: { config: Config; account: AccountAccess; fetch?: typeof fetch }) {
    this.#config = options.config;
    this.#account = options.account;
    this.#fetch = options.fetch ?? netFetch;
  }

  /** Invalidates all in-flight authenticated Cloud requests (called on account switch, sign-out, or cloud URL change). */
  bumpGeneration(): void {
    this.#generation += 1;
  }

  #isCurrent(cloud: string | undefined, user: string | undefined, generation: number): boolean {
    return this.#generation === generation && this.cloudUrl() === cloud && this.userId() === user;
  }

  /** Captures the current cloud URL, user ID, and generation; the returned check throws `auth_required` if any changes. */
  pinSession(): () => void {
    const cloud = this.cloudUrl();
    const user = this.userId();
    const generation = this.#generation;
    return () => {
      if (!this.#isCurrent(cloud, user, generation)) {
        throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", {
          next: "omg account login",
        });
      }
    };
  }

  cloudUrl(): string | undefined {
    const url = this.#config.get("cloud.url").value;
    return url && !serviceUrlProblem("cloud.url", url) ? url : undefined;
  }

  signedIn(): boolean {
    return Boolean(this.#account.user() && this.cloudUrl());
  }

  userId(): string | undefined {
    return this.#account.user()?.id;
  }

  accountUrl(fallback?: string): string {
    return this.#dashboardUrl ?? fallback ?? DEFAULT_ACCOUNT_URL;
  }

  rememberDashboardUrl(value: unknown): void {
    const parsed = safeDashboardUrl(value);
    if (parsed) this.#dashboardUrl = parsed;
  }

  clearDashboardUrl(): void {
    this.#dashboardUrl = undefined;
  }

  #requireCloudUrl(): string {
    const url = this.#config.get("cloud.url").value;
    if (!url) {
      throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", {
        next: "omg config set cloud.url <url>",
        retryable: false,
      });
    }
    const problem = serviceUrlProblem("cloud.url", url);
    if (problem) throw new EngineError("invalid_input", `Invalid cloud.url (${problem}).`, { next: "omg config set cloud.url <url>", retryable: false });
    return url;
  }

  #requireSignedIn(): { cloud: string; user: string } {
    const cloud = this.#requireCloudUrl();
    const user = this.#account.user();
    if (!user) {
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    return { cloud, user: user.id };
  }

  async requestPublic(pathname: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const cloud = this.#requireCloudUrl();
    const effective = withTimeout(signal, DEFAULT_TIMEOUT_MS);
    try {
      return await this.#fetch(`${cloud}${pathname}`, { ...init, signal: effective });
    } catch (cause) {
      throw transportFailure(cause, effective, signal);
    }
  }

  async #sendAuthed(
    pathname: string,
    init: RequestInit,
    effective: AbortSignal,
  ): Promise<{ response: Response; assertCurrent: () => void }> {
    const { cloud } = this.#requireSignedIn();
    const assertCurrent = this.pinSession();
    const send = async (token: string) => {
      assertCurrent();
      return this.#fetch(`${cloud}${pathname}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
        signal: effective,
      });
    };
    const response = await fetchWithTokenRetry(this.#account, send, { signal: effective });
    try {
      assertCurrent();
    } catch (cause) {
      await response.body?.cancel().catch(() => {});
      throw cause;
    }
    return { response, assertCurrent };
  }

  async requestAuthed(pathname: string, init: RequestInit = {}, signal?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
    const effective = withTimeout(signal, timeoutMs);
    try {
      const { response } = await this.#sendAuthed(pathname, init, effective);
      return response;
    } catch (cause) {
      throw transportFailure(cause, effective, signal);
    }
  }

  async #parseData<T>(response: Response, fallback: string): Promise<T> {
    const body = (await response.json().catch(() => undefined)) as ({ data?: T } & CloudErrorEnvelope) | undefined;
    if (!response.ok || body?.data === undefined) {
      throw mapCloudError(response, body, fallback);
    }
    return body.data;
  }

  /** `GET /api/v1/plans` (public, ETag-capable). */
  async plans(options: { etag?: string; signal?: AbortSignal } = {}): Promise<ConditionalResult<PublicPlansPayload>> {
    const headers: Record<string, string> = {};
    if (options.etag) headers["if-none-match"] = options.etag;
    const response = await this.requestPublic("/api/v1/plans", { headers }, options.signal);
    const etag = response.headers.get("etag") ?? undefined;
    const catalogRevision = response.headers.get("x-catalog-revision") ?? undefined;
    if (response.status === 304) return { notModified: true, etag: etag ?? options.etag, catalogRevision };
    const data = await this.#parseData<PublicPlansPayload>(response, "OhMyGame's cloud couldn't list plans");
    this.rememberDashboardUrl(data.dashboard_url);
    return { notModified: false, data, etag, catalogRevision: catalogRevision ?? data.catalog_revision };
  }

  /** `GET /api/v1/me/billing`. */
  async billing(signal?: AbortSignal): Promise<AccountBilling> {
    const response = await this.requestAuthed("/api/v1/me/billing", {}, signal);
    const data = sanitizeBilling(await this.#parseData<AccountBilling>(response, "OhMyGame's cloud couldn't read billing status"));
    this.rememberDashboardUrl(data.dashboard_url);
    return data;
  }

  /** `GET /api/v1/me/quotas` (`?refresh=1` when `refresh` is true). */
  async quotas(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<AccountQuotas> {
    const query = options.refresh ? "?refresh=1" : "";
    const response = await this.requestAuthed(`/api/v1/me/quotas${query}`, {}, options.signal);
    return this.#parseData<AccountQuotas>(response, "OhMyGame's cloud couldn't read account quotas");
  }

  /** `GET /api/v1/me/catalog` (authenticated, supports `If-None-Match` -> `304`). */
  async catalog(options: { etag?: string; signal?: AbortSignal } = {}): Promise<ConditionalResult<AccountCatalog>> {
    const headers: Record<string, string> = {};
    if (options.etag) headers["if-none-match"] = options.etag;
    const response = await this.requestAuthed("/api/v1/me/catalog", { headers }, options.signal);
    const etag = response.headers.get("etag") ?? undefined;
    const catalogRevision = response.headers.get("x-catalog-revision") ?? undefined;
    if (response.status === 304) return { notModified: true, etag: etag ?? options.etag, catalogRevision };
    const data = await this.#parseData<AccountCatalog>(response, "OhMyGame's cloud couldn't list your models");
    return { notModified: false, data, etag, catalogRevision: catalogRevision ?? data.catalog_revision };
  }

  /** `POST /api/v1/me/relay-credentials`. */
  async relayCredentials(signal?: AbortSignal): Promise<CloudRelayCredentialsPayload> {
    const response = await this.requestAuthed("/api/v1/me/relay-credentials", { method: "POST" }, signal);
    const data = await this.#parseData<CloudRelayCredentialsPayload>(response, "OhMyGame's cloud couldn't issue a relay credential");
    if (typeof data.api_key !== "string" || !data.api_key.trim()) {
      throw new EngineError("failed", "OhMyGame's cloud answered without a relay key.");
    }
    const relayOrigin = validateRelayOrigin(data.relay_origin);
    this.rememberDashboardUrl(data.dashboard_url);
    return {
      ...data,
      relay_origin: relayOrigin,
      api_key: data.api_key.trim(),
    };
  }

  /** `POST /api/v1/billing/checkout-preview`. */
  async checkoutPreview(input: CheckoutPreviewRequest, signal?: AbortSignal): Promise<CheckoutPreview> {
    const response = await this.requestAuthed(
      "/api/v1/billing/checkout-preview",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      signal,
    );
    return this.#parseData<CheckoutPreview>(response, "Couldn't preview checkout for that plan");
  }

  /** `POST /api/v1/billing/checkout`. */
  async checkout(input: CheckoutRequest, signal?: AbortSignal): Promise<CheckoutResult> {
    const response = await this.requestAuthed(
      "/api/v1/billing/checkout",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      signal,
    );
    const data = await this.#parseData<{
      checkout_id?: unknown;
      order_id?: unknown;
      session_id?: unknown;
      url?: unknown;
      action?: { type?: unknown; url?: unknown };
    }>(response, "Couldn't start checkout for that plan");
    const url = validateStripeUrl(data.action?.url ?? data.url);
    if (data.url !== undefined && data.action?.url !== undefined) {
      validateStripeUrl(data.url);
    }
    return {
      checkout_id: typeof data.checkout_id === "string" ? data.checkout_id : "",
      ...(typeof data.order_id === "string" && data.order_id ? { order_id: data.order_id } : {}),
      session_id: typeof data.session_id === "string" ? data.session_id : "",
      url,
      action: { type: "redirect", url },
    };
  }

  /** `POST /api/v1/billing/portal`. */
  async portal(signal?: AbortSignal): Promise<string> {
    const response = await this.requestAuthed(
      "/api/v1/billing/portal",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
      signal,
    );
    const data = await this.#parseData<{ url?: unknown }>(response, "Couldn't open billing management");
    return validateStripeUrl(data.url);
  }

  /** `POST /api/v1/billing/change-preview`. */
  async changePreview(planKey: string, signal?: AbortSignal): Promise<PlanChangePreview> {
    const response = await this.requestAuthed(
      "/api/v1/billing/change-preview",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan_key: planKey }),
      },
      signal,
    );
    return this.#parseData<PlanChangePreview>(response, "Couldn't preview plan change");
  }

  /** `PUT /api/v1/billing/change`. */
  async applyChange(planKey: string, options: { quoteToken: string; signal?: AbortSignal }): Promise<AccountBilling> {
    const response = await this.requestAuthed(
      "/api/v1/billing/change",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan_key: planKey, quote_token: options.quoteToken }),
      },
      options.signal,
    );
    const data = sanitizeBilling(await this.#parseData<AccountBilling>(response, "Couldn't apply plan change"));
    this.rememberDashboardUrl(data.dashboard_url);
    return data;
  }

  /** `DELETE /api/v1/billing/change`. */
  async cancelChange(signal?: AbortSignal): Promise<AccountBilling> {
    const response = await this.requestAuthed("/api/v1/billing/change", { method: "DELETE" }, signal);
    const data = sanitizeBilling(await this.#parseData<AccountBilling>(response, "Couldn't cancel scheduled plan change"));
    this.rememberDashboardUrl(data.dashboard_url);
    return data;
  }

  /** `POST /api/v1/billing/reconcile`. */
  async reconcile(input?: ReconcileTarget, signal?: AbortSignal): Promise<AccountBilling> {
    const body = {
      ...(input?.checkoutId ? { checkout_id: input.checkoutId } : {}),
      ...(input?.sessionId ? { session_id: input.sessionId } : {}),
      ...(input?.orderId ? { order_id: input.orderId } : {}),
    };
    const response = await this.requestAuthed(
      "/api/v1/billing/reconcile",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      signal,
    );
    const data = sanitizeBilling(await this.#parseData<AccountBilling>(response, "Couldn't reconcile billing status"));
    this.rememberDashboardUrl(data.dashboard_url);
    return data;
  }

  /** `GET /api/v1/me/usage`. */
  async usage(
    options: { page?: number; limit?: number; days?: number; key?: string; model?: string; source?: "all" | "relay" | "cloud_3d"; signal?: AbortSignal } = {},
  ): Promise<AccountUsagePayload> {
    const params = new URLSearchParams();
    if (options.page !== undefined) params.set("page", String(options.page));
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.days !== undefined) params.set("days", String(options.days));
    if (options.key) params.set("key", options.key);
    if (options.model) params.set("model", options.model);
    if (options.source) params.set("source", options.source);
    const query = params.toString() ? `?${params.toString()}` : "";
    const response = await this.requestAuthed(`/api/v1/me/usage${query}`, {}, options.signal, USAGE_TIMEOUT_MS);
    return this.#parseData<AccountUsagePayload>(response, "OhMyGame's cloud couldn't read usage");
  }

  /** `POST /api/v1/cloud/jobs` (Cloud 3D jobs). The key matches `/^[A-Za-z0-9_-]{16,100}$/`. */
  async createCloudJob(
    payload: CreateCloudJobRequest,
    options: { idempotencyKey: string; signal?: AbortSignal },
  ): Promise<Cloud3DJobSummary> {
    const response = await this.requestAuthed(
      "/api/v1/cloud/jobs",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
        },
        body: JSON.stringify(payload),
      },
      options.signal,
    );
    return this.#parseData<Cloud3DJobSummary>(response, "OhMyGame's cloud couldn't start the 3D job");
  }

  /** `GET /api/v1/cloud/jobs/:id`. */
  async getCloudJob(jobId: string, signal?: AbortSignal): Promise<Cloud3DJobSummary> {
    const response = await this.requestAuthed(`/api/v1/cloud/jobs/${encodeURIComponent(jobId)}`, {}, signal);
    return this.#parseData<Cloud3DJobSummary>(response, "OhMyGame's cloud couldn't read the 3D job status");
  }

  /** `GET /api/v1/cloud/jobs/:id/result` (streams the binary model under a dedicated download timeout). */
  async getCloudJobResult(
    jobId: string,
    options: { signal?: AbortSignal; maxBytes: number; label?: string; timeoutMs?: number },
  ): Promise<Uint8Array> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? CLOUD_RESULT_TIMEOUT_MS);
    const effective = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const resumeHint = "Run the same request again to resume the existing job.";
    try {
      const { response, assertCurrent } = await this.#sendAuthed(
        `/api/v1/cloud/jobs/${encodeURIComponent(jobId)}/result`,
        {},
        effective,
      );
      if (!response.ok) {
        const body = await readErrorJson<CloudErrorEnvelope>(response, effective);
        assertCurrent();
        throw mapCloudError(response, body, "OhMyGame's cloud couldn't download the 3D model");
      }
      const bytes = await readResponseBytes(response, options.maxBytes, options.label ?? "The 3D model OhMyGame Cloud sent");
      assertCurrent();
      if (bytes.byteLength === 0) {
        throw new EngineError("unavailable", `OhMyGame's cloud sent an empty 3D model. ${resumeHint}`, { retryable: true });
      }
      return bytes;
    } catch (cause) {
      throw classifyDownloadError(cause, {
        target: "the 3D model",
        callerSignal: options.signal,
        timeoutSignal: timeout,
        resumeHint,
      });
    }
  }
}
