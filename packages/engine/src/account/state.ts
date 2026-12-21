// Engine-owned shared reactive state for OhMyGame billing, quotas, and post-checkout activation polling.
// Single source of truth inside the engine process so CLI, Web UI, and Gateway share one live snapshot
// and emit `account.billing.changed` / `account.quotas.changed` only when state actually changes.
import type { AccountBilling, AccountQuotas, EventType } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { type CloudClient } from "./cloud-client.ts";
import { withAbort } from "./module.ts";

const BILLING_FRESH_MS = 60_000;
const QUOTAS_FRESH_MS = 30_000;
const ACTIVATION_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;
const ACTIVATION_MAX_MS = 90_000;

interface AccountStateOptions {
  cloud: CloudClient;
  publish?: (type: EventType, data: unknown) => void;
  onCatalogStale?: () => void;
}

export class AccountState {
  readonly #cloud: CloudClient;
  readonly #publish?: (type: EventType, data: unknown) => void;
  readonly #onCatalogStale?: () => void;

  #generation = 0;
  #billingReqSeq = 0;
  #billingCommitSeq = 0;
  #quotasReqSeq = 0;
  #quotasCommitSeq = 0;
  #billing: { key: string; at: number; data: AccountBilling } | undefined;
  #quotas: { key: string; at: number; data: AccountQuotas } | undefined;
  #readingBilling: { key: string; generation: number; promise: Promise<AccountBilling> } | undefined;
  #readingQuotas: { key: string; generation: number; promise: Promise<AccountQuotas> } | undefined;
  #lastCatalogRevision: string | undefined;
  #lastPlanFingerprint: string | undefined;

  #pollTimer: NodeJS.Timeout | undefined;
  #pollSessionId = 0;
  #pollDeadline = 0;
  #pollAttempt = 0;
  #pollGeneration = -1;

  constructor(options: AccountStateOptions) {
    this.#cloud = options.cloud;
    this.#publish = options.publish;
    this.#onCatalogStale = options.onCatalogStale;
  }

  #scopeKey(): string | undefined {
    const cloud = this.#cloud.cloudUrl();
    const user = this.#cloud.userId();
    return cloud && user ? `${cloud}\0${user}` : undefined;
  }

  cachedBilling(): AccountBilling | undefined {
    const key = this.#scopeKey();
    return key && this.#billing?.key === key ? this.#billing.data : undefined;
  }

  cachedQuotas(): AccountQuotas | undefined {
    const key = this.#scopeKey();
    return key && this.#quotas?.key === key ? this.#quotas.data : undefined;
  }

  /** Returns the active USD included quota bucket from the cached snapshot, if any. */
  includedQuotaSummary(): { totalUsd: number; usedUsd: number; resetsAt?: string } | undefined {
    const bucket = this.cachedQuotas()?.buckets.find((each) => each.kind === "included" && each.unit === "usd_quota");
    if (!bucket) return undefined;
    const perUsd = bucket.units_per_usd || 500_000;
    const totalUsd = bucket.total_usd ?? bucket.total / perUsd;
    const usedUsd = bucket.used_usd ?? bucket.used / perUsd;
    return { totalUsd, usedUsd, ...(bucket.resets_at ? { resetsAt: bucket.resets_at } : {}) };
  }

  #commitBilling(
    key: string,
    generation: number,
    seq: number,
    data: AccountBilling,
    options: { notifyCatalogStale?: boolean } = {},
  ): AccountBilling {
    if (generation !== this.#generation || this.#scopeKey() !== key || seq < this.#billingCommitSeq) return this.#billing?.data ?? data;
    this.#billingCommitSeq = seq;
    const prevJson = this.#billing?.key === key ? JSON.stringify(this.#billing.data) : undefined;
    const nextJson = JSON.stringify(data);
    this.#billing = { key, at: Date.now(), data };
    if (prevJson !== nextJson) {
      this.#publish?.("account.billing.changed", { billing: data });
    }
    const nextFingerprint = `${data.account_status}:${data.state}:${data.current?.plan_key ?? ""}:${data.current?.status ?? ""}:${data.fulfillment?.applied_revision ?? ""}`;
    const entitlementChanged = this.#lastPlanFingerprint !== undefined && this.#lastPlanFingerprint !== nextFingerprint;
    this.#lastPlanFingerprint = nextFingerprint;
    const revisionDrifted = Boolean(
      data.catalog_revision && this.#lastCatalogRevision && data.catalog_revision !== this.#lastCatalogRevision,
    );
    if (data.catalog_revision) {
      this.#lastCatalogRevision = data.catalog_revision;
    }
    if ((entitlementChanged || revisionDrifted) && options.notifyCatalogStale !== false) {
      this.#onCatalogStale?.();
    }
    if (data.state === "activating" || data.fulfillment?.state === "pending") {
      this.startActivationPolling();
    } else if (
      data.account_status === "suspended" ||
      data.state === "active" ||
      data.state === "trialing" ||
      data.state === "past_due" ||
      data.state === "unpaid" ||
      data.state === "paused" ||
      data.state === "incomplete"
    ) {
      this.stopActivationPolling();
    }
    return data;
  }

  #commitQuotas(key: string, generation: number, seq: number, data: AccountQuotas): AccountQuotas {
    if (generation !== this.#generation || this.#scopeKey() !== key || seq < this.#quotasCommitSeq) return this.#quotas?.data ?? data;
    this.#quotasCommitSeq = seq;
    const prevJson = this.#quotas?.key === key ? JSON.stringify(this.#quotas.data) : undefined;
    const nextJson = JSON.stringify(data);
    this.#quotas = { key, at: Date.now(), data };
    if (prevJson !== nextJson) {
      this.#publish?.("account.quotas.changed", { quotas: data });
    }
    return data;
  }

  /** Fetches billing status with single-flight dedup (bypassed when `fresh: true`). */
  async getBilling(options: { fresh?: boolean; signal?: AbortSignal; notifyCatalogStale?: boolean } = {}): Promise<AccountBilling> {
    const key = this.#scopeKey();
    if (!key) {
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    if (!options.fresh && this.#billing?.key === key && Date.now() - this.#billing.at < BILLING_FRESH_MS) {
      return this.#billing.data;
    }
    const generation = this.#generation;
    if (options.fresh || this.#readingBilling?.key !== key || this.#readingBilling.generation !== generation) {
      const seq = ++this.#billingReqSeq;
      const promise = this.#cloud
        .billing()
        .then((data) => this.#commitBilling(key, generation, seq, data, { notifyCatalogStale: options.notifyCatalogStale }))
        .finally(() => {
          if (this.#readingBilling?.promise === promise) this.#readingBilling = undefined;
        });
      this.#readingBilling = { key, generation, promise };
    }
    return withAbort(this.#readingBilling.promise, options.signal);
  }

  /** Fetches account quota buckets with single-flight dedup (bypassed when `fresh: true`). */
  async getQuotas(options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<AccountQuotas> {
    const key = this.#scopeKey();
    if (!key) {
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    if (!options.fresh && this.#quotas?.key === key && Date.now() - this.#quotas.at < QUOTAS_FRESH_MS) {
      return this.#quotas.data;
    }
    const generation = this.#generation;
    if (options.fresh || this.#readingQuotas?.key !== key || this.#readingQuotas.generation !== generation) {
      const seq = ++this.#quotasReqSeq;
      const promise = this.#cloud
        .quotas({ refresh: Boolean(options.fresh) })
        .then((data) => this.#commitQuotas(key, generation, seq, data))
        .finally(() => {
          if (this.#readingQuotas?.promise === promise) this.#readingQuotas = undefined;
        });
      this.#readingQuotas = { key, generation, promise };
    }
    return withAbort(this.#readingQuotas.promise, options.signal);
  }

  /** Explicitly reconciles Stripe payment status and updates billing + quotas. */
  async reconcile(sessionId?: string, options: { signal?: AbortSignal; notifyCatalogStale?: boolean } = {}): Promise<AccountBilling> {
    const key = this.#scopeKey();
    if (!key) {
      throw new EngineError("auth_required", "Using OhMyGame's models needs you signed in to OhMyGame.", {
        next: "omg account login",
      });
    }
    const generation = this.#generation;
    const seq = ++this.#billingReqSeq;
    const data = await this.#cloud.reconcile(sessionId, options.signal);
    return this.#commitBilling(key, generation, seq, data, { notifyCatalogStale: options.notifyCatalogStale });
  }

  /** Creates a Stripe Checkout link and starts bounded post-checkout activation polling. */
  async checkout(planKey: string, signal?: AbortSignal): Promise<string> {
    const url = await this.#cloud.checkout(planKey, signal);
    this.#billing = undefined;
    this.#quotas = undefined;
    this.startActivationPolling();
    return url;
  }

  async applyChange(
    planKey: string,
    options: { quoteToken?: string; signal?: AbortSignal; notifyCatalogStale?: boolean } = {},
  ): Promise<AccountBilling> {
    const key = this.#scopeKey();
    const generation = this.#generation;
    const seq = ++this.#billingReqSeq;
    const data = await this.#cloud.applyChange(planKey, options);
    if (key) this.#commitBilling(key, generation, seq, data, { notifyCatalogStale: options.notifyCatalogStale });
    return data;
  }

  async cancelChange(signal?: AbortSignal): Promise<AccountBilling> {
    const key = this.#scopeKey();
    const generation = this.#generation;
    const seq = ++this.#billingReqSeq;
    const data = await this.#cloud.cancelChange(signal);
    if (key) this.#commitBilling(key, generation, seq, data);
    return data;
  }

  /**
   * Starts bounded exponential backoff polling (`[2, 4, 8, 15]s`, hard-capped at 90s) after checkout
   * or while fulfillment is pending. Guarantees at most one active timer per session.
   */
  startActivationPolling(): void {
    const key = this.#scopeKey();
    if (!key) return;
    const now = Date.now();
    if (this.#pollTimer && this.#pollGeneration === this.#generation && now < this.#pollDeadline) return;
    this.stopActivationPolling();
    this.#pollSessionId += 1;
    this.#pollGeneration = this.#generation;
    this.#pollDeadline = now + ACTIVATION_MAX_MS;
    this.#pollAttempt = 0;
    this.#scheduleNextPoll(key, this.#generation, this.#pollSessionId);
  }

  #scheduleNextPoll(key: string, generation: number, sessionId: number): void {
    if (sessionId !== this.#pollSessionId || generation !== this.#generation || this.#scopeKey() !== key) return;
    const remaining = this.#pollDeadline - Date.now();
    if (remaining <= 0) {
      this.stopActivationPolling();
      return;
    }
    const baseDelay = ACTIVATION_POLL_DELAYS_MS[Math.min(this.#pollAttempt, ACTIVATION_POLL_DELAYS_MS.length - 1)]!;
    const delayMs = Math.min(baseDelay, remaining);
    clearTimeout(this.#pollTimer);
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined;
      if (sessionId !== this.#pollSessionId || generation !== this.#generation || this.#scopeKey() !== key) return;
      if (Date.now() >= this.#pollDeadline) {
        this.stopActivationPolling();
        return;
      }
      this.#pollAttempt += 1;
      void this.getBilling({ fresh: true })
        .then((billing) => {
          if (sessionId !== this.#pollSessionId || generation !== this.#generation || this.#scopeKey() !== key) return;
          if ((billing.state === "active" || billing.state === "trialing") && billing.fulfillment?.state !== "pending") {
            void this.getQuotas({ fresh: true }).catch(() => {});
            this.stopActivationPolling();
            return;
          }
          if (
            billing.account_status === "suspended" ||
            billing.state === "past_due" ||
            billing.state === "unpaid" ||
            billing.state === "paused" ||
            billing.state === "incomplete"
          ) {
            this.stopActivationPolling();
            return;
          }
          this.#scheduleNextPoll(key, generation, sessionId);
        })
        .catch(() => {
          if (sessionId === this.#pollSessionId && generation === this.#generation) {
            this.#scheduleNextPoll(key, generation, sessionId);
          }
        });
    }, delayMs);
    this.#pollTimer.unref();
  }

  stopActivationPolling(): void {
    this.#pollSessionId += 1;
    clearTimeout(this.#pollTimer);
    this.#pollTimer = undefined;
    this.#pollDeadline = 0;
  }

  /** Resets all cached billing/quota state and stops any active polling (on sign-out / account switch). */
  forget(): void {
    this.#generation += 1;
    this.#billingReqSeq += 1;
    this.#billingCommitSeq = this.#billingReqSeq;
    this.#quotasReqSeq += 1;
    this.#quotasCommitSeq = this.#quotasReqSeq;
    this.#cloud.bumpGeneration();
    this.stopActivationPolling();
    const hadBilling = this.#billing !== undefined;
    const hadQuotas = this.#quotas !== undefined;
    this.#billing = undefined;
    this.#quotas = undefined;
    this.#readingBilling = undefined;
    this.#readingQuotas = undefined;
    this.#lastCatalogRevision = undefined;
    this.#lastPlanFingerprint = undefined;
    this.#cloud.clearDashboardUrl();
    if (hadBilling) this.#publish?.("account.billing.changed", { billing: null });
    if (hadQuotas) this.#publish?.("account.quotas.changed", { quotas: null });
  }
}
