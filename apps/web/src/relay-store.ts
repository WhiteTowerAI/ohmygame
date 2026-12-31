// Shared root reactive store for OhMyGame billing, quotas, relay catalog, public plans,
// global PlansDialog control, and canonical relay error classification across all pages.
import { useEffect, useSyncExternalStore } from "react";
import { billingMoney as money, checkoutOutcome } from "@omg/protocol";
import type {
  AccountBilling,
  AccountPlan,
  AccountQuotas,
  BillingMode,
  CatalogWarning,
  ChatErrorDiagnostics,
  CheckoutIntent,
  CheckoutPreview,
  FreeTierInfo,
  PaymentMethod,
  PlanChangePreview,
  RelayModel,
  RelayStateSnapshot,
  RelaySyncResult,
} from "@omg/protocol";
import { inShell } from "./appearance.ts";
import { engine, onNewEvents, onResync } from "./engine.ts";
import { language, t } from "./i18n.ts";

const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";
const BILLING_STALE_MS = 2 * 60_000;
const PLANS_CACHE_TTL_MS = 5 * 60_000;
const GATEWAY_STALE_MS = 60_000;

interface PublicPlansSnapshot {
  plans: AccountPlan[];
  freeTier?: FreeTierInfo;
  catalogRevision?: string;
  catalogWarnings?: CatalogWarning[];
  dashboardUrl: string;
  plansUrl: string;
  fetchedAt: number;
}

interface RelayStoreState {
  userId?: string;
  billing?: AccountBilling;
  quotas?: AccountQuotas;
  dashboardUrl: string;
  plansUrl: string;
  billingUrl: string;
  billingFetchedAt: number;
  billingLoading: boolean;
  billingError?: string;
  billingUnsupported: boolean;
  gateway?: RelayStateSnapshot;
  gatewayFetchedAt: number;
  gatewayLoading: boolean;
  gatewayError?: string;
  plans?: PublicPlansSnapshot;
  plansLoading: boolean;
  plansError?: string;
  plansDialog: {
    open: boolean;
    highlightModel?: string;
    initialCheckout?: { planKey: string; intent: CheckoutIntent };
  };
}

const INITIAL_STATE: RelayStoreState = {
  dashboardUrl: DEFAULT_ACCOUNT_URL,
  plansUrl: `${DEFAULT_ACCOUNT_URL}/plans`,
  billingUrl: `${DEFAULT_ACCOUNT_URL}/billing`,
  billingFetchedAt: 0,
  billingLoading: false,
  billingUnsupported: false,
  gatewayFetchedAt: 0,
  gatewayLoading: false,
  plansLoading: false,
  plansDialog: { open: false },
};

/** After a Stripe page opened, coming back to this window asks Stripe what happened: for this long, this often at most. */
const STRIPE_RETURN_MS = 30 * 60_000;
const STRIPE_RETURN_EVERY_MS = 10_000;

let state: RelayStoreState = { ...INITIAL_STATE };
let stripeOpenedAt = 0;
let stripeAskedAt = 0;
let pendingCheckoutId: string | undefined;
let stripeReturnTimer: ReturnType<typeof setTimeout> | undefined;
let billingSeq = 0;
let planChangeSeq = 0;
let gatewaySeq = 0;
let plansSeq = 0;
let billingInFlight: { userId: string; promise: Promise<void> } | undefined;
let gatewayInFlight: Promise<void> | undefined;
let plansInFlight: Promise<void> | undefined;

const listeners = new Set<() => void>();
let stopEvents: (() => void) | undefined;
let stopResync: (() => void) | undefined;

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<RelayStoreState>): void {
  state = { ...state, ...patch };
  emit();
}

function errorCode(cause: unknown): string | undefined {
  return (cause as { body?: { code?: string } } | undefined)?.body?.code;
}

function errorReason(cause: unknown): string | undefined {
  return (cause as { body?: { reason?: string } } | undefined)?.body?.reason;
}

function errorMessage(cause: unknown): string {
  const body = (cause as { body?: { message?: string } } | undefined)?.body;
  if (typeof body?.message === "string" && body.message) return body.message;
  return cause instanceof Error ? cause.message : String(cause);
}

export { money };

/** "$20", or "$19.99" when the amount has cents. */
export const wholeMoney = (amount: number, currency?: string): string => money(amount, currency).replace(/\.00$/, "");

/** The meter tracks only the included allowance, never funds that survive a reset. */
export function includedUsagePercent({ totalUsd, usedUsd, reservedUsd }: { totalUsd: number; usedUsd: number; reservedUsd: number }): number {
  return totalUsd > 0 ? Math.max(0, Math.min(100, ((usedUsd + reservedUsd) / totalUsd) * 100)) : 0;
}

export interface IncludedQuotaMeter {
  usedPct: number;
  settledPct: number;
  reservedPct: number;
  exhausted: boolean;
  tone: "" | " is-warning" | " is-danger";
}

/** Shared settled/reserved meter breakdown and alert tone for the included USD allowance. */
export function includedQuotaMeter(
  included: { totalUsd: number; usedUsd: number; reservedUsd: number; remainingUsd: number } | undefined,
  hasIssue = false,
): IncludedQuotaMeter {
  if (!included || included.totalUsd <= 0) {
    return { usedPct: 0, settledPct: 0, reservedPct: 0, exhausted: false, tone: hasIssue ? " is-danger" : "" };
  }
  const usedPct = includedUsagePercent(included);
  const settledPct = Math.max(0, Math.min(100, (included.usedUsd / included.totalUsd) * 100));
  const reservedPct = Math.max(0, Math.min(100 - settledPct, (included.reservedUsd / included.totalUsd) * 100));
  const exhausted = included.remainingUsd <= 0;
  const tone = hasIssue || exhausted || usedPct >= 95 ? " is-danger" : usedPct >= 80 ? " is-warning" : "";
  return { usedPct, settledPct, reservedPct, exhausted, tone };
}

function clearStripeReturn(): void {
  stripeOpenedAt = 0;
  stripeAskedAt = 0;
  pendingCheckoutId = undefined;
  if (stripeReturnTimer !== undefined) {
    clearTimeout(stripeReturnTimer);
    stripeReturnTimer = undefined;
  }
}

function onReturn(): void {
  const now = Date.now();
  if (!stripeOpenedAt || document.hidden || !state.userId) return;
  if (now - stripeOpenedAt > STRIPE_RETURN_MS) {
    clearStripeReturn();
    return;
  }
  const waitMs = STRIPE_RETURN_EVERY_MS - (now - stripeAskedAt);
  if (waitMs > 0) {
    // Schedule a single deferred check for the remaining cooldown so fast returns after QR payment are not dropped.
    if (stripeReturnTimer === undefined) {
      stripeReturnTimer = setTimeout(() => {
        stripeReturnTimer = undefined;
        onReturn();
      }, waitMs);
    }
    return;
  }
  if (stripeReturnTimer !== undefined) {
    clearTimeout(stripeReturnTimer);
    stripeReturnTimer = undefined;
  }
  stripeAskedAt = now;
  void reconcileAccountBilling(state.userId, { silent: true });
}

/** Only the account that requested the link can open it or start a return check. */
export function openStripe(
  userId: string,
  { url, opened, checkoutId }: { url?: string; opened: boolean; checkoutId?: string },
): string | undefined {
  if (state.userId !== userId || (!opened && !url)) return;
  if (stripeReturnTimer !== undefined) {
    clearTimeout(stripeReturnTimer);
    stripeReturnTimer = undefined;
  }
  stripeOpenedAt = Date.now();
  stripeAskedAt = stripeOpenedAt;
  pendingCheckoutId = checkoutId || undefined;
  if (!opened && url) {
    const handle = window.open(url, "_blank", "noopener,noreferrer");
    if (!inShell() && handle === null) return url;
  }
}

export function paymentMethodLabel(method?: PaymentMethod): string {
  if (method === "alipay") return t("settings.account.paymentMethodAlipay");
  if (method === "wechat_pay") return t("settings.account.paymentMethodWechatPay");
  return t("settings.account.paymentMethodCard");
}

export function formatBillingInterval(interval?: string, count?: number): string {
  const plural = Boolean(count && count > 1);
  const label =
    interval === "day"
      ? t(plural ? "settings.account.planUnitDays" : "settings.account.planUnitDay")
      : interval === "week"
        ? t(plural ? "settings.account.planUnitWeeks" : "settings.account.planUnitWeek")
        : interval === "year"
          ? t(plural ? "settings.account.planUnitYears" : "settings.account.planUnitYear")
          : t(plural ? "settings.account.planUnitMonths" : "settings.account.planUnitMonth");
  return plural ? `${count} ${label}` : label;
}

export function formatBillingDate(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { year: "numeric", month: "short", day: "numeric" }).format(date);
}

export function formatBillingReset(resetsAt?: string | null): string | undefined {
  if (!resetsAt) return undefined;
  const date = new Date(resetsAt);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

export function isQuoteMismatchError(cause: unknown): boolean {
  return errorReason(cause) === "quote_mismatch";
}

/** Localized label for Stripe `payment_issue.status` values. */
export function paymentIssueStatusLabel(status: "past_due" | "unpaid" | "incomplete"): string {
  if (status === "past_due") return t("settings.account.paymentIssueStatusPastDue");
  if (status === "unpaid") return t("settings.account.paymentIssueStatusUnpaid");
  return t("settings.account.paymentIssueStatusIncomplete");
}

export interface BillingNotice {
  tone: "info" | "success" | "danger";
  text: string;
  action?: "sync" | "portal";
  shouldRefresh?: boolean;
}

const BILLING_REASON_MAP: Record<string, { tone: BillingNotice["tone"]; key: string; action?: BillingNotice["action"]; shouldRefresh?: boolean }> = {
  subscription_activating: { tone: "info", key: "settings.account.billingErrorActivating", action: "sync", shouldRefresh: true },
  subscription_payment_processing: { tone: "info", key: "settings.account.billingErrorProcessing", action: "sync", shouldRefresh: true },
  subscription_already_active: { tone: "success", key: "settings.account.billingErrorAlreadyActive", shouldRefresh: true },
  subscription_payment_issue: { tone: "danger", key: "settings.account.billingErrorPaymentIssue", action: "portal", shouldRefresh: true },
  subscription_paused: { tone: "info", key: "settings.account.billingErrorPaused", action: "portal", shouldRefresh: true },
  checkout_in_progress: { tone: "info", key: "settings.account.billingErrorCheckoutInProgress", shouldRefresh: true },
  checkout_conflict: { tone: "info", key: "settings.account.billingErrorCheckoutConflict", shouldRefresh: true },
  plan_unavailable: { tone: "danger", key: "settings.account.billingErrorPlanUnavailable" },
  payment_method_unavailable: { tone: "danger", key: "settings.account.billingErrorPaymentMethodUnavailable", shouldRefresh: true },
  renewal_cap_exceeded: { tone: "info", key: "settings.account.billingErrorRenewalCapExceeded", shouldRefresh: true },
  no_billing_account: { tone: "danger", key: "settings.account.billingErrorNoBillingAccount" },
  billing_unavailable: { tone: "danger", key: "settings.account.billingErrorUnavailable" },
};

export function classifyBillingError(cause: unknown): BillingNotice {
  const reason = errorReason(cause);
  const matched = reason ? BILLING_REASON_MAP[reason] : undefined;
  if (matched) {
    return {
      tone: matched.tone,
      text: t(matched.key),
      ...(matched.action ? { action: matched.action } : {}),
      ...(matched.shouldRefresh ? { shouldRefresh: true } : {}),
    };
  }
  return { tone: "danger", text: errorMessage(cause) };
}

export type ClassifiedRelayError =
  | { kind: "subscription_required"; model?: string }
  | { kind: "model_not_entitled"; model?: string }
  | { kind: "quota_exhausted"; totalUsd?: number; usedUsd?: number; resetsAt?: string }
  | { kind: "route_unavailable"; model?: string }
  | { kind: "personal_exhausted" }
  | { kind: "rate_limited"; retryAfterSeconds?: number }
  | { kind: "account_suspended" }
  | { kind: "auth_required" }
  | { kind: "provider_disabled" }
  | { kind: "model_not_found"; model?: string };

/**
 * Shared classifier for Chat `TurnError` and Canvas node errors.
 * Only classifies OhMyGame models/providers so BYOK provider 402/503 errors are never hijacked
 * into OhMyGame subscription upsells.
 */
export function classifyRelayError(
  code: string | undefined,
  status?: number,
  meta?: ChatErrorDiagnostics["meta"],
  model?: string,
  provider?: string,
): ClassifiedRelayError | undefined {
  const isOhMyGame = provider === "ohmygame" || Boolean(model?.startsWith("ohmygame/"));
  if (!isOhMyGame) return undefined;
  if (code === "subscription_required") return { kind: "subscription_required", model };
  if (code === "subscription_model_unavailable") return { kind: "model_not_entitled", model };
  if (code === "insufficient_user_quota" || status === 402) {
    return {
      kind: "quota_exhausted",
      ...(meta?.quotaTotalUsd !== undefined ? { totalUsd: meta.quotaTotalUsd } : {}),
      ...(meta?.quotaUsedUsd !== undefined ? { usedUsd: meta.quotaUsedUsd } : {}),
      ...(meta?.quotaResetsAt ? { resetsAt: meta.quotaResetsAt } : {}),
    };
  }
  if (code === "model_temporarily_unavailable" || code === "gateway_model_group_unavailable" || code === "overloaded_error" || status === 503 || status === 529) return { kind: "route_unavailable", model };
  if (code === "personal_exhausted") return { kind: "personal_exhausted" };
  if (code === "rate_limited" || status === 429) return { kind: "rate_limited", retryAfterSeconds: meta?.retryAfterSeconds };
  if (code === "account_suspended") return { kind: "account_suspended" };
  if (code === "authentication_required" || code === "credential_expired") return { kind: "auth_required" };
  if (code === "provider_disabled") return { kind: "provider_disabled" };
  if (code === "model_not_found") return { kind: "model_not_found", model };
  return undefined;
}

/** Opens the global root `<PlansDialog />` from any page (optionally highlighting a specific model or jumping into a checkout intent). */
export function openPlansDialog(
  options: { highlightModel?: string; initialCheckout?: { planKey: string; intent: CheckoutIntent } } = {},
): void {
  const bare = options.highlightModel?.startsWith("ohmygame/")
    ? options.highlightModel.slice("ohmygame/".length)
    : options.highlightModel;
  setState({
    plansDialog: {
      open: true,
      ...(bare ? { highlightModel: bare } : {}),
      ...(options.initialCheckout ? { initialCheckout: options.initialCheckout } : {}),
    },
  });
}

export function closePlansDialog(): void {
  if (!state.plansDialog.open) return;
  setState({ plansDialog: { open: false } });
}

function invalidateBillingReads(): void {
  billingSeq += 1;
  billingInFlight = undefined;
}

function resetUserScoped(nextUserId?: string): void {
  clearStripeReturn();
  invalidateBillingReads();
  planChangeSeq += 1;
  gatewaySeq += 1;
  gatewayInFlight = undefined;
  setState({
    userId: nextUserId,
    billing: undefined,
    quotas: undefined,
    billingFetchedAt: 0,
    billingLoading: false,
    billingError: undefined,
    billingUnsupported: false,
    gateway: undefined,
    gatewayFetchedAt: 0,
    gatewayLoading: false,
    gatewayError: undefined,
  });
}

interface BillingResult {
  billing?: AccountBilling;
  quotas?: AccountQuotas;
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

function commitBilling(data: BillingResult): void {
  const { billing } = data;
  if (pendingCheckoutId) {
    if (checkoutOutcome(billing, pendingCheckoutId) !== "pending") {
      clearStripeReturn();
    }
  } else if ((billing?.state === "active" || billing?.state === "trialing") && billing.fulfillment?.state === "synced") {
    clearStripeReturn();
  }
  const dashboardUrl = data.dashboardUrl ?? billing?.dashboard_url ?? state.dashboardUrl;
  setState({
    billing,
    ...(data.quotas ? { quotas: data.quotas } : {}),
    dashboardUrl,
    plansUrl: data.plansUrl ?? `${dashboardUrl}/plans`,
    billingUrl: data.billingUrl ?? `${dashboardUrl}/billing`,
    billingFetchedAt: Date.now(),
    billingLoading: false,
    billingError: undefined,
    billingUnsupported: false,
  });
}

function runAccountBilling(
  userId: string,
  entry: "account_subscription" | "account_reconcile",
  input: Record<string, unknown>,
  options: { force?: boolean; silent?: boolean; throwOnError?: boolean } = {},
): Promise<void> {
  if (state.userId !== userId) {
    resetUserScoped(userId);
  }
  const force = Boolean(options.force);
  if (!force && billingInFlight?.userId === userId) return billingInFlight.promise;

  const seq = ++billingSeq;
  if (!options.silent || !state.billing) {
    setState({ userId, billingLoading: true, ...(force ? { billingError: undefined } : {}) });
  }

  const promise = engine
    .run(entry, input)
    .then((result) => {
      if (seq !== billingSeq || state.userId !== userId) return;
      commitBilling(result.data as BillingResult);
    })
    .catch((cause) => {
      if (seq !== billingSeq || state.userId !== userId) {
        if (options.throwOnError) throw cause;
        return;
      }
      if (errorCode(cause) === "not_found") {
        setState({
          userId,
          billing: undefined,
          quotas: undefined,
          billingFetchedAt: Date.now(),
          billingLoading: false,
          billingError: undefined,
          billingUnsupported: true,
        });
      } else {
        setState({
          userId,
          billingLoading: false,
          billingError: options.silent && state.billing ? state.billingError : errorMessage(cause),
        });
      }
      if (options.throwOnError) throw cause;
    })
    .finally(() => {
      if (billingInFlight?.promise === promise) billingInFlight = undefined;
    });

  billingInFlight = { userId, promise };
  return promise;
}

/** Pure read/refresh of account subscription & quotas via `account_subscription`. */
export function refreshAccountBilling(
  userId: string,
  options: { refresh?: boolean; silent?: boolean; throwOnError?: boolean } = {},
): Promise<void> {
  return runAccountBilling(userId, "account_subscription", options.refresh ? { refresh: true } : {}, {
    force: Boolean(options.refresh),
    silent: options.silent,
    throwOnError: options.throwOnError,
  });
}

/** Explicit Stripe payment reconciliation write via `account_reconcile`. */
export function reconcileAccountBilling(
  userId: string,
  options: { checkoutId?: string; silent?: boolean; throwOnError?: boolean } = {},
): Promise<void> {
  const checkoutId = options.checkoutId ?? pendingCheckoutId;
  return runAccountBilling(userId, "account_reconcile", checkoutId ? { checkoutId } : {}, {
    force: true,
    silent: options.silent,
    throwOnError: options.throwOnError,
  });
}

export async function previewCheckout(input: {
  plan: string;
  intent?: CheckoutIntent;
  mode?: BillingMode;
  method?: PaymentMethod;
}): Promise<CheckoutPreview> {
  const result = await engine.run("account_checkout_preview", input);
  return result.data as CheckoutPreview;
}

function refreshGatewayStatus(options: { refresh?: boolean; ensureFresh?: boolean; silent?: boolean } = {}): Promise<void> {
  const force = Boolean(options.refresh);
  if (!force && gatewayInFlight) return gatewayInFlight;
  const seq = ++gatewaySeq;
  if (!options.silent || !state.gateway) {
    setState({ gatewayLoading: true, ...(force ? { gatewayError: undefined } : {}) });
  }
  const input: { refresh?: boolean; ensureFresh?: boolean } = {};
  if (options.refresh) input.refresh = true;
  if (options.ensureFresh) input.ensureFresh = true;

  const promise = engine
    .run("gateway_status", input)
    .then((result) => {
      if (seq !== gatewaySeq) return;
      setState({
        gateway: result.data as RelayStateSnapshot,
        gatewayFetchedAt: Date.now(),
        gatewayLoading: false,
        gatewayError: undefined,
      });
    })
    .catch((cause) => {
      if (seq !== gatewaySeq) return;
      if (errorCode(cause) === "auth_required") {
        setState({ gateway: undefined, gatewayLoading: false, gatewayError: undefined });
        return;
      }
      setState({
        gatewayLoading: false,
        gatewayError: options.silent && state.gateway ? state.gatewayError : errorMessage(cause),
      });
    })
    .finally(() => {
      if (gatewayInFlight === promise) gatewayInFlight = undefined;
    });

  gatewayInFlight = promise;
  return promise;
}

/** Explicit OhMyGame model refresh via `provider_fetch_models --provider ohmygame --refresh` (decoupled from Stripe reconcile). */
export async function refreshOhMyGameModels(): Promise<RelaySyncResult> {
  const result = await engine.run("provider_fetch_models", { provider: "ohmygame", refresh: true });
  const sync = result.data as RelaySyncResult;
  await refreshGatewayStatus({ silent: true });
  return sync;
}

/** Loads public plans + free tier (works even while signed out). */
export function loadPublicPlans(force = false): Promise<void> {
  if (!force && state.plans && Date.now() - state.plans.fetchedAt < PLANS_CACHE_TTL_MS) {
    return Promise.resolve();
  }
  if (!force && plansInFlight) return plansInFlight;
  const seq = ++plansSeq;
  setState({ plansLoading: true, ...(force ? { plansError: undefined } : {}) });
  const promise = engine
    .run("account_plans", {})
    .then((result) => {
      if (seq !== plansSeq) return;
      const data = result.data as {
        plans: AccountPlan[];
        freeTier?: FreeTierInfo;
        catalogRevision?: string;
        catalogWarnings?: CatalogWarning[];
        dashboardUrl?: string;
        plansUrl?: string;
      };
      const dashboardUrl = data.dashboardUrl ?? state.dashboardUrl;
      const plansUrl = data.plansUrl ?? `${dashboardUrl}/plans`;
      setState({
        dashboardUrl,
        plansUrl,
        plans: {
          plans: data.plans ?? [],
          freeTier: data.freeTier,
          catalogRevision: data.catalogRevision,
          catalogWarnings: data.catalogWarnings,
          dashboardUrl,
          plansUrl,
          fetchedAt: Date.now(),
        },
        plansLoading: false,
        plansError: undefined,
      });
    })
    .catch((cause) => {
      if (seq !== plansSeq) return;
      if (errorCode(cause) === "not_found") {
        setState({
          plans: { plans: [], dashboardUrl: state.dashboardUrl, plansUrl: state.plansUrl, fetchedAt: Date.now() },
          plansLoading: false,
          plansError: undefined,
        });
      } else {
        setState({ plansLoading: false, plansError: errorMessage(cause) });
      }
    })
    .finally(() => {
      if (plansInFlight === promise) plansInFlight = undefined;
    });
  plansInFlight = promise;
  return promise;
}

export async function previewPlanChange(planKey: string): Promise<PlanChangePreview> {
  const result = await engine.run("account_plan_change_preview", { plan: planKey });
  return result.data as PlanChangePreview;
}

export async function applyPlanChange(planKey: string, quoteToken: string): Promise<void> {
  return runPlanChange("account_plan_change", { plan: planKey, quoteToken });
}

export async function cancelPlanChange(): Promise<void> {
  return runPlanChange("account_plan_change_cancel", {});
}

async function runPlanChange(entry: "account_plan_change" | "account_plan_change_cancel", input: Record<string, string>): Promise<void> {
  const { userId } = state;
  const seq = ++planChangeSeq;
  invalidateBillingReads();
  if (state.billingLoading) setState({ billingLoading: false });
  const result = await engine.run(entry, input);
  if (state.userId !== userId || seq !== planChangeSeq) return;
  // A read started while the mutation was pending can still carry the old plan.
  invalidateBillingReads();
  commitBilling(result.data as BillingResult);
  if (entry === "account_plan_change") void refreshGatewayStatus({ silent: true });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    addEventListener("focus", onReturn);
    stopEvents = onNewEvents((event) => {
      if (event.type === "account.changed") {
        const data = event.data as { signedIn?: boolean; user?: { id?: string } } | undefined;
        if (data?.signedIn === false) {
          resetUserScoped(undefined);
          return;
        }
        const nextId = data?.user?.id;
        if (nextId && nextId !== state.userId) {
          resetUserScoped(nextId);
          void refreshAccountBilling(nextId, { silent: true });
          void refreshGatewayStatus({ ensureFresh: true, silent: true });
        } else if (state.userId) {
          void refreshAccountBilling(state.userId, { silent: true });
        }
        return;
      }
      if (event.type === "account.billing.changed") {
        const data = event.data as { billing?: AccountBilling | null } | undefined;
        if (data && "billing" in data) {
          commitBilling({ billing: data.billing ?? undefined });
        }
        return;
      }
      if (event.type === "account.quotas.changed") {
        const data = event.data as { quotas?: AccountQuotas | null } | undefined;
        if (data && "quotas" in data) {
          setState({ quotas: data.quotas ?? undefined });
        }
        return;
      }
      if (event.type === "relay.catalog.changed" || event.type === "relay.health.changed") {
        if (state.userId) void refreshGatewayStatus({ silent: true });
        return;
      }
      if (event.type === "providers.changed") {
        const data = event.data as { provider?: string } | undefined;
        if (data?.provider === "ohmygame" && state.userId) {
          void refreshGatewayStatus({ silent: true });
        }
      }
    });
    stopResync = onResync(() => {
      if (state.userId) {
        void refreshAccountBilling(state.userId, { silent: true });
        void refreshGatewayStatus({ ensureFresh: true, silent: true });
      }
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      removeEventListener("focus", onReturn);
      stopEvents?.();
      stopEvents = undefined;
      stopResync?.();
      stopResync = undefined;
    }
  };
}

/** Subscribes a React component to the shared root relay/account store. */
export function useRelayStore(): RelayStoreState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Ensures billing + quotas are loaded/fresh for `userId`. */
export function useAccountBilling(userId?: string): RelayStoreState {
  const snapshot = useRelayStore();
  useEffect(() => {
    if (!userId) return;
    if (state.userId !== userId) {
      void refreshAccountBilling(userId, { silent: false });
      return;
    }
    if (!state.billing && !state.billingUnsupported && !state.billingLoading && !state.billingError) {
      void refreshAccountBilling(userId, { silent: false });
      return;
    }
    if (state.billing && Date.now() - state.billingFetchedAt >= BILLING_STALE_MS) {
      void refreshAccountBilling(userId, { silent: true });
    }
  }, [userId]);
  return snapshot;
}

/** Ensures `gateway_status` is loaded/fresh for `userId` (with passive SWR). */
export function useGatewaySnapshot(userId?: string): RelayStateSnapshot | undefined {
  const snapshot = useRelayStore();
  useEffect(() => {
    if (!userId) return;
    if (state.userId !== userId) {
      resetUserScoped(userId);
    }
    if (!state.gateway && !state.gatewayLoading && !state.gatewayError) {
      void refreshGatewayStatus({ ensureFresh: true, silent: false });
      return;
    }
    if (state.gateway && Date.now() - state.gatewayFetchedAt >= GATEWAY_STALE_MS) {
      void refreshGatewayStatus({ ensureFresh: true, silent: true });
    }
  }, [userId]);
  return snapshot.gateway;
}

/** Looks up a relay model in the current live snapshot (accepting bare or `ohmygame/`-prefixed IDs). */
export function findRelayModel(models: readonly RelayModel[] | undefined, idOrPrefixed: string | undefined): RelayModel | undefined {
  if (!models || !idOrPrefixed) return undefined;
  const bare = idOrPrefixed.startsWith("ohmygame/") ? idOrPrefixed.slice("ohmygame/".length) : idOrPrefixed;
  return models.find((model) => model.id === bare);
}
