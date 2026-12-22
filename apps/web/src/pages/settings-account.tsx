// Settings › Account: signed-in identity (avatar + inline display-name edit), sign-in methods link, OhMyGame
// subscription (plan, monthly included quota, Stripe Checkout / Portal), and GitHub publishing account status.
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { navigate } from "../app.tsx";
import { inShell } from "../appearance.ts";
import { engine, isLocal, onNewEvents, onResync } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, Copy, ExternalLink, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { Alert, Avatar, Badge, Button, Dialog, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings-shared.tsx";

const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";
/** Cached subscription stays fresh across tab switches so navigating Settings never flashes loading spinners. */
const SUBSCRIPTION_STALE_MS = 2 * 60_000;
/** Passive window focus revalidates quietly at most every 5 minutes unless returning from Checkout/Portal. */
const PASSIVE_FOCUS_COOLDOWN_MS = 5 * 60_000;
const PLANS_CACHE_TTL_MS = 5 * 60_000;
const BILLING_RETURN_MIN_MS = 1_500;
const ACTIVATION_POLL_DELAYS_MS = [3_000, 5_000, 8_000, 12_000, 15_000] as const;
const ACTIVATION_MAX_DURATION_MS = 90_000;

interface AccountPlan {
  key: string;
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
  /** Set when `account_subscription` attempted to sync relay models and the relay or apply step failed. */
  modelsError?: string;
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

/** "$20", or "$19.99" when the amount has cents. */
const wholeMoney = (amount: number) => money(amount).replace(/\.00$/, "");

const errorCode = (cause: unknown) => (cause as { body?: { code?: string } } | undefined)?.body?.code;
const errorReason = (cause: unknown) => (cause as { body?: { reason?: string } } | undefined)?.body?.reason;

/** Localized label for Stripe `payment_issue.status` values (never interpolate raw English enums). */
export function paymentIssueStatusLabel(status: "past_due" | "unpaid" | "incomplete"): string {
  if (status === "past_due") return t("settings.account.paymentIssueStatusPastDue");
  if (status === "unpaid") return t("settings.account.paymentIssueStatusUnpaid");
  return t("settings.account.paymentIssueStatusIncomplete");
}

// Shared client-side subscription cache so Account, Providers, and OhMyGame Detail share one live snapshot
// without flashing loading states or spinning the refresh button on every tab switch.
interface SubscriptionStoreState {
  userId?: string;
  subscription?: AccountSubscription;
  fetchedAt: number;
  plansEpoch: number;
  error?: string;
  unsupported: boolean;
  loading: boolean;
}

const EMPTY_SUB_STATE: SubscriptionStoreState = { fetchedAt: 0, plansEpoch: 0, unsupported: false, loading: false };
const LOADING_SUB_STATE: SubscriptionStoreState = { fetchedAt: 0, plansEpoch: 0, unsupported: false, loading: true };
let subState: SubscriptionStoreState = { ...EMPTY_SUB_STATE };
let subSeq = 0;
let subInFlight: { userId: string; promise: Promise<AccountSubscription | undefined> } | undefined;
const subListeners = new Set<() => void>();

let cachedPlans: { userId: string; plansUrl: string; plans: AccountPlan[]; fetchedAt: number } | undefined;
let plansCacheEpoch = 0;

function clearPlansCache(): void {
  cachedPlans = undefined;
  plansCacheEpoch += 1;
}

function matchingCachedPlans(userId: string, plansUrl: string) {
  return cachedPlans && cachedPlans.userId === userId && cachedPlans.plansUrl === plansUrl ? cachedPlans : undefined;
}

function emitSubState(): void {
  for (const listener of subListeners) listener();
}

function resetSubStore(nextUserId?: string): void {
  subSeq += 1;
  subInFlight = undefined;
  clearPlansCache();
  subState = { ...EMPTY_SUB_STATE, userId: nextUserId, plansEpoch: plansCacheEpoch };
  emitSubState();
}

/** Fetches or revalidates the signed-in account's subscription and broadcasts it to all Settings pages. */
export function refreshAccountSubscription(
  userId: string,
  options: { refresh?: boolean; reconcile?: boolean; silent?: boolean; throwOnError?: boolean } = {},
): Promise<AccountSubscription | undefined> {
  if (subState.userId !== userId) {
    subSeq += 1;
    subInFlight = undefined;
    clearPlansCache();
    subState = { ...EMPTY_SUB_STATE, userId, plansEpoch: plansCacheEpoch };
  }
  const force = Boolean(options.refresh || options.reconcile);
  if (!force && subInFlight?.userId === userId) return subInFlight.promise;

  const requestId = ++subSeq;
  if (!options.silent || !subState.subscription) {
    subState = { ...subState, userId, loading: true, ...(force ? { error: undefined } : {}) };
    emitSubState();
  }
  const input: { refresh?: boolean; reconcile?: boolean } = {};
  if (options.refresh) input.refresh = true;
  if (options.reconcile) input.reconcile = true;

  const promise = engine
    .run("account_subscription", input)
    .then((result) => {
      const data = result.data as AccountSubscription;
      if (requestId !== subSeq || subState.userId !== userId) return data;
      subState = { userId, subscription: data, fetchedAt: Date.now(), plansEpoch: plansCacheEpoch, error: undefined, unsupported: false, loading: false };
      emitSubState();
      return data;
    })
    .catch((cause) => {
      if (requestId !== subSeq || subState.userId !== userId) {
        if (options.throwOnError && errorCode(cause) !== "not_found") throw cause;
        return undefined;
      }
      if (errorCode(cause) === "not_found") {
        subState = { userId, subscription: undefined, fetchedAt: Date.now(), plansEpoch: plansCacheEpoch, error: undefined, unsupported: true, loading: false };
      } else {
        // Keep the last known snapshot during silent background errors; surface the error otherwise.
        subState = {
          ...subState,
          userId,
          error: options.silent && subState.subscription ? subState.error : failure(cause),
          loading: false,
        };
      }
      emitSubState();
      if (options.throwOnError && errorCode(cause) !== "not_found") throw cause;
      return undefined;
    })
    .finally(() => {
      if (subInFlight?.promise === promise) subInFlight = undefined;
    });

  subInFlight = { userId, promise };
  return promise;
}

let subStoreListening = false;

function ensureSubStoreEvents(): void {
  if (subStoreListening) return;
  subStoreListening = true;
  onNewEvents((event) => {
    if (event.type === "config.changed") {
      if ((event.data as { key?: string } | undefined)?.key === "cloud.url") {
        const currentUserId = subState.userId;
        resetSubStore(currentUserId);
        if (currentUserId && subListeners.size > 0) void refreshAccountSubscription(currentUserId, { silent: true });
      }
      return;
    }
    if (event.type !== "account.changed") return;
    const data = event.data as { signedIn?: boolean; user?: { id?: string } } | undefined;
    if (data?.signedIn === false) {
      resetSubStore(undefined);
      return;
    }
    const nextId = data?.user?.id;
    if (nextId && nextId !== subState.userId) {
      resetSubStore(nextId);
    } else if (subState.userId && subListeners.size > 0) {
      void refreshAccountSubscription(subState.userId, { silent: true });
    }
  });
  onResync(() => {
    clearPlansCache();
    subState = { ...subState, plansEpoch: plansCacheEpoch };
    emitSubState();
    if (subState.userId && subListeners.size > 0) void refreshAccountSubscription(subState.userId, { silent: true });
  });
}

function subscribeSubStore(listener: () => void): () => void {
  subListeners.add(listener);
  ensureSubStoreEvents();
  return () => {
    subListeners.delete(listener);
  };
}

/** Shared React hook for the signed-in account's subscription snapshot across Settings pages. */
export function useAccountSubscription(userId?: string): SubscriptionStoreState {
  const snapshot = useSyncExternalStore(
    subscribeSubStore,
    () => (!userId ? EMPTY_SUB_STATE : subState.userId === userId ? subState : LOADING_SUB_STATE),
  );

  useEffect(() => {
    if (!userId) return;
    if (subState.userId !== userId) {
      void refreshAccountSubscription(userId, { silent: false });
      return;
    }
    if (!subState.subscription && !subState.unsupported && !subState.loading && !subState.error) {
      void refreshAccountSubscription(userId, { silent: false });
      return;
    }
    // Revalidate quietly in the background only when cached data is stale (never spin/flash).
    if (subState.subscription && Date.now() - subState.fetchedAt >= SUBSCRIPTION_STALE_MS) {
      void refreshAccountSubscription(userId, { silent: true });
    }
  }, [userId]);

  return snapshot;
}

interface BillingNotice {
  tone: "info" | "success" | "danger";
  text: string;
  action?: "sync" | "portal";
  shouldRefresh?: boolean;
  startPolling?: boolean;
}

const BILLING_REASON_MAP: Record<string, { tone: BillingNotice["tone"]; key: string; action?: BillingNotice["action"]; shouldRefresh?: boolean; startPolling?: boolean }> = {
  subscription_activating: { tone: "info", key: "settings.account.billingErrorActivating", action: "sync", shouldRefresh: true, startPolling: true },
  subscription_payment_processing: { tone: "info", key: "settings.account.billingErrorProcessing", action: "sync", shouldRefresh: true, startPolling: true },
  subscription_already_active: { tone: "success", key: "settings.account.billingErrorAlreadyActive", shouldRefresh: true },
  subscription_payment_issue: { tone: "danger", key: "settings.account.billingErrorPaymentIssue", action: "portal", shouldRefresh: true },
  subscription_paused: { tone: "info", key: "settings.account.billingErrorPaused", action: "portal", shouldRefresh: true },
  checkout_in_progress: { tone: "info", key: "settings.account.billingErrorCheckoutInProgress", shouldRefresh: true },
  checkout_conflict: { tone: "info", key: "settings.account.billingErrorCheckoutConflict", shouldRefresh: true },
  plan_unavailable: { tone: "danger", key: "settings.account.billingErrorPlanUnavailable" },
  no_billing_account: { tone: "danger", key: "settings.account.billingErrorNoBillingAccount" },
  billing_unavailable: { tone: "danger", key: "settings.account.billingErrorUnavailable" },
};

function classifyBillingError(cause: unknown): BillingNotice {
  const reason = errorReason(cause);
  const matched = reason ? BILLING_REASON_MAP[reason] : undefined;
  if (matched) {
    return {
      tone: matched.tone,
      text: t(matched.key),
      ...(matched.action ? { action: matched.action } : {}),
      ...(matched.shouldRefresh ? { shouldRefresh: true } : {}),
      ...(matched.startPolling ? { startPolling: true } : {}),
    };
  }
  return { tone: "danger", text: failure(cause) };
}

function formatInterval(unit?: string, value?: number): string {
  const label =
    unit === "day"
      ? t("settings.account.planUnitDay")
      : unit === "week"
        ? t("settings.account.planUnitWeek")
        : unit === "year"
          ? t("settings.account.planUnitYear")
          : t("settings.account.planUnitMonth");
  return value && value > 1 ? `${value} ${label}` : label;
}

/** Who a paid tier is for, by where it sits on price: cheapest for everyday, dearest for all-day. */
function tierTagline(tier: number, count: number): string {
  if (tier === 0) return t("settings.account.planTierEveryday");
  return tier === count - 1 ? t("settings.account.planTierAllDay") : t("settings.account.planTierBigger");
}

function formatDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { year: "numeric", month: "short", day: "numeric" }).format(date);
}

function formatReset(resetsAt?: string): string | undefined {
  if (!resetsAt) return undefined;
  const date = new Date(resetsAt);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(language(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

/** Opens `url` in a new tab unless the engine already opened it; returns false when the browser blocked the popup. */
function openExternal(url: string, openedByEngine: boolean): boolean {
  if (openedByEngine) return true;
  const handle = window.open(url, "_blank", "noopener,noreferrer");
  // Tauri's on_new_window handler launches the system browser and returns Deny (making window.open return null).
  return inShell() || handle !== null;
}

/** Inline display-name editor (pencil → input; Enter/Save submits `omg account rename`, Escape cancels). */
function AccountName({ name }: { name: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

  const startEdit = () => {
    setDraft(name);
    setError(undefined);
    setEditing(true);
  };

  const cancel = () => {
    setEditing(false);
    setDraft(name);
    setError(undefined);
    requestAnimationFrame(() => pencil.current?.focus());
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draft.normalize("NFC").replace(/\s+/gu, " ").trim();
    if (!trimmed || trimmed === name) return cancel();
    if (Array.from(trimmed).length > 24) {
      setError(t("settings.account.nameLong"));
      return;
    }
    if (/[\p{Cc}\p{Cf}\p{Co}]/u.test(trimmed.replace(/\u200d/gu, ""))) {
      setError(t("settings.account.nameCharacters"));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await renameAccount(trimmed);
      setEditing(false);
      requestAnimationFrame(() => pencil.current?.focus());
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <span className="settings-account-name">
        <strong>{name}</strong>
        <IconButton ref={pencil} size="sm" label={t("settings.account.rename")} onClick={startEdit}>
          <Pencil size="sm" />
        </IconButton>
      </span>
    );
  }

  return (
    <form className="settings-account-rename" onSubmit={(event) => void save(event)}>
      <div className="settings-account-rename-row">
        <Input
          ref={input}
          size="sm"
          aria-label={t("settings.account.displayName")}
          value={draft}
          disabled={busy}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event)) {
              event.preventDefault();
              cancel();
            }
          }}
        />
        <IconButton type="submit" size="sm" label={t("common.save")} disabled={busy}>
          {busy ? <Spinner size="sm" /> : <Check size="sm" />}
        </IconButton>
        <IconButton size="sm" label={t("common.cancel")} disabled={busy} onClick={cancel}>
          <X size="sm" />
        </IconButton>
      </div>
      {error ? (
        <span className="settings-account-rename-error" role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

/** Modal listing Free + monthly plans (aligned grid modeled after account.ohmygame.ai) with direct Stripe Checkout. */
function PlansDialog({
  open,
  onClose,
  userId,
  plansEpoch,
  subscription,
  checking,
  syncing,
  activationTimedOut,
  subscriptionError,
  onRefreshSubscription,
  onSyncPayment,
  plansUrl,
  onOpenPortal,
  portalBusy,
  portalError,
  portalLink,
  onCheckoutStarted,
  onActivationDetected,
}: {
  open: boolean;
  onClose: () => void;
  userId: string;
  plansEpoch: number;
  subscription?: AccountSubscription;
  checking: boolean;
  syncing: boolean;
  activationTimedOut: boolean;
  subscriptionError?: string;
  onRefreshSubscription: () => void;
  onSyncPayment: () => void;
  plansUrl: string;
  onOpenPortal: () => void;
  portalBusy: boolean;
  portalError?: string;
  portalLink?: string;
  onCheckoutStarted: () => void;
  onActivationDetected: () => void;
}) {
  const [plans, setPlans] = useState<AccountPlan[] | undefined>(() => matchingCachedPlans(userId, plansUrl)?.plans);
  const [plansError, setPlansError] = useState<string>();
  const [checkoutNotice, setCheckoutNotice] = useState<BillingNotice>();
  const [checkingOut, setCheckingOut] = useState<string>();
  const [checkoutLink, setCheckoutLink] = useState<string>();
  const plansSeqRef = useRef(0);
  const dialogAliveRef = useRef(true);

  useEffect(() => {
    dialogAliveRef.current = true;
    return () => {
      dialogAliveRef.current = false;
      plansSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    plansSeqRef.current += 1;
    setPlans(matchingCachedPlans(userId, plansUrl)?.plans);
    setPlansError(undefined);
  }, [userId, plansUrl, plansEpoch]);

  const loadPlans = useCallback(
    async (force = false) => {
      const cached = matchingCachedPlans(userId, plansUrl);
      if (!force && cached && Date.now() - cached.fetchedAt < PLANS_CACHE_TTL_MS) {
        setPlans(cached.plans);
        setPlansError(undefined);
        return;
      }
      const requestId = ++plansSeqRef.current;
      const epoch = plansCacheEpoch;
      setPlansError(undefined);
      try {
        const result = await engine.run("account_plans", {});
        if (epoch !== plansCacheEpoch || !dialogAliveRef.current || requestId !== plansSeqRef.current) return;
        const list = (result.data as { plans: AccountPlan[] }).plans;
        cachedPlans = { userId, plansUrl, plans: list, fetchedAt: Date.now() };
        setPlans(list);
      } catch (cause) {
        if (epoch !== plansCacheEpoch || !dialogAliveRef.current || requestId !== plansSeqRef.current) return;
        if (errorCode(cause) === "not_found") {
          cachedPlans = { userId, plansUrl, plans: [], fetchedAt: Date.now() };
          setPlans([]);
          setPlansError(undefined);
        } else {
          setPlansError(failure(cause));
        }
      }
    },
    [userId, plansUrl],
  );

  const refreshRef = useRef(onRefreshSubscription);
  refreshRef.current = onRefreshSubscription;
  const subStateRef = useRef({ subscriptionError, checking });
  subStateRef.current = { subscriptionError, checking };

  useEffect(() => {
    setCheckoutLink(undefined);
    setCheckoutNotice(undefined);
    if (open && subStateRef.current.subscriptionError && !subStateRef.current.checking) refreshRef.current();
  }, [open]);

  useEffect(() => {
    if (open) void loadPlans(false);
  }, [open, loadPlans, plansEpoch]);

  // Allow re-subscribing when payment_issue is `incomplete` so Checkout can auto-cancel an abandoned attempt.
  const blockingPaymentIssue = subscription?.payment_issue && subscription.payment_issue.status !== "incomplete"
    ? subscription.payment_issue
    : undefined;

  // Clear stale checkout alerts once subscription state settles to a blocking/active state.
  // Keep checkout notices visible for `incomplete` payment issues since users can retry checkout from that state.
  useEffect(() => {
    if (subscription?.current || subscription?.activation || blockingPaymentIssue || subscription?.paused) {
      setCheckoutNotice(undefined);
    }
  }, [subscription?.current, subscription?.activation, blockingPaymentIssue, subscription?.paused]);

  const startCheckout = async (planKey: string) => {
    setCheckingOut(planKey);
    setCheckoutNotice(undefined);
    setCheckoutLink(undefined);
    try {
      const data = (await engine.run("account_checkout", { plan: planKey, browser: isLocal() })).data as { url: string; opened: boolean };
      onCheckoutStarted();
      if (!openExternal(data.url, data.opened)) setCheckoutLink(data.url);
    } catch (cause) {
      const classified = classifyBillingError(cause);
      setCheckoutNotice(classified);
      if (classified.startPolling) onActivationDetected();
      // Refresh local snapshot only for state-conflict errors (Cloud's 409 already reconciled Stripe).
      if (classified.shouldRefresh) onRefreshSubscription();
    } finally {
      setCheckingOut(undefined);
    }
  };

  const blockingIssueKey = blockingPaymentIssue?.plan_key;
  const currentPlanKey = subscription?.current?.plan_key ?? blockingIssueKey ?? subscription?.activation?.plan_key ?? subscription?.paused?.plan_key;
  const subscribed = currentPlanKey !== undefined;
  const granted = subscription?.current?.managed_by === "admin";
  const activating = Boolean(subscription?.activation && !subscription.current);
  const paused = Boolean(subscription?.paused && !subscription.current);
  const freeCurrent = !checking && !subscriptionError && Boolean(subscription) && !subscribed;
  const tiers = plans ? [...plans].sort((left, right) => left.price - right.price) : [];
  const paymentIssue = subscription?.payment_issue;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("settings.account.plansTitle")}
      size="lg"
      footer={
        <a className="ui-button ui-button-ghost ui-button-sm" href={plansUrl} target="_blank" rel="noreferrer">
          {t("settings.account.planOpenDashboard")}
          <ExternalLink size="xs" />
        </a>
      }
    >
      {subscriptionError ? (
        <Alert
          tone="danger"
          title={t("settings.subscriptionFailed")}
          action={
            <Button size="sm" variant="secondary" disabled={checking || syncing} onClick={onRefreshSubscription}>
              {t("common.retry")}
            </Button>
          }
        >
          {subscriptionError}
        </Alert>
      ) : null}
      {plansError ? (
        <Alert
          tone="danger"
          title={plansError}
          action={
            <Button size="sm" variant="secondary" onClick={() => void loadPlans(true)}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : null}
      {paymentIssue ? (
        <Alert
          tone="danger"
          title={t("settings.account.paymentIssue", { status: paymentIssueStatusLabel(paymentIssue.status) })}
          action={
            <Button size="sm" variant="secondary" disabled={portalBusy} onClick={onOpenPortal}>
              {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
            </Button>
          }
        >
          {paymentIssue.status === "incomplete" ? t("settings.account.paymentIssueHintIncomplete") : t("settings.account.paymentIssueHint")}
        </Alert>
      ) : null}
      {activating && subscription?.activation && !checkoutNotice ? (
        <Alert
          tone="info"
          title={t("settings.account.activating", { plan: subscription.activation.plan_name })}
          action={
            <Button size="sm" variant="secondary" disabled={syncing} onClick={onSyncPayment}>
              {syncing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
            </Button>
          }
        >
          {activationTimedOut ? t("settings.account.activationDelayedHint") : t("settings.account.activatingHint")}
        </Alert>
      ) : null}
      {paused && subscription?.paused ? (
        <Alert
          tone="info"
          title={t("settings.account.paused", { plan: subscription.paused.plan_name })}
          action={
            <Button size="sm" variant="secondary" disabled={portalBusy} onClick={onOpenPortal}>
              {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
            </Button>
          }
        >
          {t("settings.account.pausedHint")}
        </Alert>
      ) : null}
      {checkoutNotice ? (
        <Alert
          tone={checkoutNotice.tone}
          title={checkoutNotice.text}
          action={
            checkoutNotice.action === "sync" ? (
              <Button size="sm" variant="secondary" disabled={syncing} onClick={onSyncPayment}>
                {syncing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
              </Button>
            ) : checkoutNotice.action === "portal" ? (
              <Button size="sm" variant="secondary" disabled={portalBusy} onClick={onOpenPortal}>
                {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {portalError ? <Alert tone="danger" title={portalError} /> : null}
      {checkoutLink ? (
        <Alert
          tone="info"
          title={t("settings.account.popupBlocked")}
          action={
            <a className="ui-button ui-button-primary ui-button-sm" href={checkoutLink} target="_blank" rel="noreferrer">
              {t("settings.account.openCheckout")}
              <ExternalLink size="xs" />
            </a>
          }
        />
      ) : null}
      {portalLink ? (
        <Alert
          tone="info"
          title={t("settings.account.popupBlocked")}
          action={
            <a className="ui-button ui-button-primary ui-button-sm" href={portalLink} target="_blank" rel="noreferrer">
              {t("settings.account.openBilling")}
              <ExternalLink size="xs" />
            </a>
          }
        />
      ) : null}
      {!plans ? (
        plansError ? null : <Loading />
      ) : (
        <>
          <div className="settings-plans-grid">
            <article className={`settings-plan-card is-free${freeCurrent ? " is-current" : ""}`} aria-current={freeCurrent || undefined}>
              <header className="settings-plan-head">
                <strong className="settings-plan-name">{t("settings.account.planFree")}</strong>
                {freeCurrent ? <Badge tone="neutral">{t("settings.account.planCurrent")}</Badge> : null}
                <p className="settings-plan-tagline">{t("settings.account.planFreeTagline")}</p>
              </header>
              <p className="settings-plan-price">
                <span className="settings-plan-amount">{wholeMoney(0)}</span>
              </p>
              <ul className="settings-plan-features">
                <li>{t("settings.account.planFreeApp")}</li>
                <li>{t("settings.account.planFreeByok")}</li>
              </ul>
              <div className="settings-plan-action">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    onClose();
                    navigate("/settings/providers");
                  }}
                >
                  {t("settings.account.planFreeConfigure")}
                </Button>
              </div>
            </article>
            {tiers.map((plan, tier) => {
              const isCurrent = plan.key === currentPlanKey;
              const busy = checkingOut === plan.key;
              const includedQuota = plan.quota ?? plan.monthly_credits;
              const interval = formatInterval(plan.duration_unit, plan.duration_value);
              return (
                <article key={plan.key} className={`settings-plan-card${isCurrent ? " is-current" : ""}`} aria-current={isCurrent || undefined}>
                  <header className="settings-plan-head">
                    <strong className="settings-plan-name">{plan.name}</strong>
                    {isCurrent && subscription?.current ? <Badge tone="neutral">{t("settings.account.planCurrent")}</Badge> : null}
                    <p className="settings-plan-tagline">{tierTagline(tier, tiers.length)}</p>
                  </header>
                  <p className="settings-plan-price">
                    <span className="settings-plan-amount">{wholeMoney(plan.price)}</span>
                    <span className="settings-plan-interval"> / {interval}</span>
                  </p>
                  <ul className="settings-plan-features">
                    {includedQuota ? <li>{t("settings.account.planQuota", { amount: wholeMoney(includedQuota) })}</li> : null}
                    {plan.models?.length ? <li>{t(plan.models.length === 1 ? "settings.account.planModelsOne" : "settings.account.planModels", { count: plan.models.length })}</li> : null}
                    <li>{t("settings.account.planDesktopReady")}</li>
                    <li>{t("settings.account.planApiKeys")}</li>
                  </ul>
                  <div className="settings-plan-action">
                    {isCurrent && granted ? (
                      <p className="settings-plan-status">{t("settings.account.grantedByOhMyGame")}</p>
                    ) : isCurrent && activating ? (
                      activationTimedOut ? (
                        <Button size="sm" variant="secondary" disabled={syncing} onClick={onSyncPayment}>
                          {syncing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
                        </Button>
                      ) : (
                        <p className="settings-plan-status">
                          <Spinner size="xs" />
                          {t("settings.account.activating", { plan: plan.name })}
                        </p>
                      )
                    ) : isCurrent ? (
                      <Button size="sm" variant="secondary" disabled={portalBusy || Boolean(checkingOut)} onClick={onOpenPortal}>
                        {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                      </Button>
                    ) : subscribed ? (
                      <p className="settings-plan-status">{t("settings.account.planAnotherActive")}</p>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={checking || syncing || Boolean(subscriptionError) || !plan.available || Boolean(checkingOut)}
                        icon={busy ? <Spinner size="xs" /> : undefined}
                        onClick={() => void startCheckout(plan.key)}
                      >
                        {checking
                          ? t("settings.account.planChecking")
                          : !plan.available
                            ? t("settings.account.planUnavailable")
                            : busy
                              ? t("settings.account.planOpeningCheckout")
                              : t("settings.account.planSubscribe", { plan: plan.name })}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {!tiers.length ? <p className="settings-plans-note">{t("settings.account.plansEmpty")}</p> : null}
          {tiers.length && !subscribed ? <p className="settings-plans-note">{t("settings.account.planCancelAnytime")}</p> : null}
        </>
      )}
    </Dialog>
  );
}

/** Subscription plan and included monthly usage meter. */
function SubscriptionSection({ userId, onDashboardUrl }: { userId: string; onDashboardUrl: (url: string) => void }) {
  const { subscription, loading: storeLoading, error: subError, unsupported: subUnsupported, fetchedAt, plansEpoch } = useAccountSubscription(userId);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [portalLink, setPortalLink] = useState<string>();
  const [plansOpen, setPlansOpen] = useState(false);
  const [pendingMode, setPendingMode] = useState<"checkout" | "activating" | null>(null);
  const [activationTimedOut, setActivationTimedOut] = useState(false);
  const alive = useRef(true);
  const billingOpenedAtRef = useRef(0);
  const fetchedAtRef = useRef(fetchedAt);
  fetchedAtRef.current = fetchedAt;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (subscription?.dashboardUrl) onDashboardUrl(subscription.dashboardUrl);
    if (subscription?.current || subscription?.payment_issue || subscription?.paused) {
      setPendingMode(null);
      setActivationTimedOut(false);
    }
  }, [subscription, onDashboardUrl]);

  const runManualSync = useCallback(
    async (reconcile: boolean) => {
      setManualRefreshing(true);
      setActivationTimedOut(false);
      setPortalError(undefined);
      setPortalLink(undefined);
      try {
        await refreshAccountSubscription(userId, { refresh: true, reconcile });
      } finally {
        if (alive.current) setManualRefreshing(false);
      }
    },
    [userId],
  );

  const refreshSubscription = useCallback(() => {
    void runManualSync(false);
  }, [runManualSync]);

  const syncPayment = useCallback(() => {
    void runManualSync(true);
  }, [runManualSync]);

  // Passive focus refreshes quietly only after 5 minutes (no spinner); returning from Checkout/Portal reconciles right away.
  useEffect(() => {
    const onFocus = () => {
      if (document.hidden) return;
      const now = Date.now();
      const returnedFromBilling = billingOpenedAtRef.current > 0 && now - billingOpenedAtRef.current >= BILLING_RETURN_MIN_MS;
      if (returnedFromBilling) {
        billingOpenedAtRef.current = 0;
        setActivationTimedOut(false);
        void refreshAccountSubscription(userId, { refresh: true, reconcile: true, silent: true });
        return;
      }
      if (now - fetchedAtRef.current < PASSIVE_FOCUS_COOLDOWN_MS) return;
      void refreshAccountSubscription(userId, { silent: true });
    };
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [userId]);

  // Poll silently via GET /api/billing/subscription (Cloud's self-healing reconcileIfNeeded runs within cooldown).
  const pollingActive = Boolean((subscription?.activation || pendingMode !== null) && !subscription?.current && !subscription?.payment_issue);

  useEffect(() => {
    if (!pollingActive) {
      setActivationTimedOut(false);
      return;
    }
    if (activationTimedOut) return;
    let cancelled = false;
    let inFlight = false;
    let attempts = 0;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (cancelled || document.hidden || inFlight || timer !== undefined) return;
      if (Date.now() - startedAt >= ACTIVATION_MAX_DURATION_MS) {
        setActivationTimedOut(true);
        setPendingMode(null);
        return;
      }
      const delay = ACTIVATION_POLL_DELAYS_MS[Math.min(attempts, ACTIVATION_POLL_DELAYS_MS.length - 1)]!;
      timer = setTimeout(async () => {
        timer = undefined;
        if (cancelled || document.hidden) return;
        attempts += 1;
        inFlight = true;
        try {
          await refreshAccountSubscription(userId, { silent: true });
        } finally {
          inFlight = false;
        }
        schedule();
      }, delay);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      } else {
        schedule();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pollingActive, activationTimedOut, userId]);

  const markCheckoutOpened = useCallback(() => {
    billingOpenedAtRef.current = Date.now();
    setActivationTimedOut(false);
    setPendingMode("checkout");
  }, []);

  const markActivationDetected = useCallback(() => {
    setActivationTimedOut(false);
    setPendingMode("activating");
  }, []);

  const openPortal = async () => {
    setPortalBusy(true);
    setPortalError(undefined);
    setPortalLink(undefined);
    try {
      const data = (await engine.run("account_billing", { browser: isLocal() })).data as { url: string; opened: boolean };
      billingOpenedAtRef.current = Date.now();
      if (!openExternal(data.url, data.opened)) setPortalLink(data.url);
    } catch (cause) {
      setPortalError(classifyBillingError(cause).text);
    } finally {
      setPortalBusy(false);
    }
  };

  const dashboardUrl = subscription?.dashboardUrl ?? DEFAULT_ACCOUNT_URL;
  const plansUrl = subscription?.plansUrl ?? `${dashboardUrl}/plans`;
  const current = subscription?.current;
  const currentPrice = current?.price ?? current?.monthly_credits;
  const granted = current?.managed_by === "admin";
  const canPortal = Boolean((current && !granted) || subscription?.payment_issue || subscription?.paused || subscription?.activation || (!granted && subscription?.has_billing_portal));
  const subQuota = current ? subscription?.quota : null;
  const usedPct = subQuota && subQuota.total > 0 ? Math.max(0, Math.min(100, (subQuota.used / subQuota.total) * 100)) : 0;
  const exhausted = Boolean(subQuota && subQuota.used >= subQuota.total);
  const remaining = subQuota ? Math.max(subQuota.total - subQuota.used, 0) : 0;
  const renewalDate = formatDate(current?.renews_at ?? subQuota?.resets_at);
  const renewalHint = !current
    ? undefined
    : granted
      ? renewalDate
        ? t("settings.account.grantedEndsOn", { date: renewalDate })
        : t("settings.account.grantedByOhMyGame")
      : !renewalDate
        ? undefined
        : current.cancel_at_period_end
          ? t("settings.account.endsOn", { date: renewalDate })
          : t("settings.account.renewsOn", { date: renewalDate });

  const initialLoading = storeLoading && !subscription && !subError;
  const hasPendingOrIssue = Boolean(current || subscription?.activation || subscription?.payment_issue || subscription?.paused || pendingMode !== null);
  const headerRefreshShouldReconcile = !current || Boolean(subscription?.payment_issue || pendingMode !== null);

  return (
    <>
      <PlansDialog
        open={plansOpen}
        onClose={() => {
          setPlansOpen(false);
          setPortalError(undefined);
          setPortalLink(undefined);
        }}
        userId={userId}
        plansEpoch={plansEpoch}
        subscription={subscription}
        checking={initialLoading}
        syncing={manualRefreshing}
        activationTimedOut={activationTimedOut}
        subscriptionError={subError}
        onRefreshSubscription={refreshSubscription}
        onSyncPayment={syncPayment}
        plansUrl={plansUrl}
        onOpenPortal={() => void openPortal()}
        portalBusy={portalBusy}
        portalError={portalError}
        portalLink={portalLink}
        onCheckoutStarted={markCheckoutOpened}
        onActivationDetected={markActivationDetected}
      />
      {!subUnsupported ? (
        <Group
          title={t("settings.subscription")}
          actions={
            <div className="settings-account-group-actions">
              <IconButton size="sm" label={t("common.refresh")} disabled={manualRefreshing} onClick={() => void runManualSync(headerRefreshShouldReconcile)}>
                <RefreshCw size="sm" className={manualRefreshing ? "spin" : undefined} />
              </IconButton>
              {canPortal ? (
                <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
                  {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                </Button>
              ) : null}
              <Button size="sm" variant={hasPendingOrIssue ? "ghost" : "primary"} onClick={() => setPlansOpen(true)}>
                {t("settings.account.viewPlans")}
              </Button>
            </div>
          }
        >
          {subError ? (
            <Row title={t("settings.subscriptionFailed")} description={subError}>
              <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={refreshSubscription}>
                {t("common.retry")}
              </Button>
            </Row>
          ) : null}
          {portalError ? <Row title={t("settings.account.manageBilling")} description={portalError} /> : null}
          {portalLink ? (
            <Row title={t("settings.account.manageBilling")} description={t("settings.account.popupBlocked")}>
              <a className="ui-button ui-button-primary ui-button-sm" href={portalLink} target="_blank" rel="noreferrer">
                {t("settings.account.openBilling")}
                <ExternalLink size="xs" />
              </a>
            </Row>
          ) : null}
          {initialLoading ? (
            <div className="settings-row">
              <span className="settings-row-text">
                <span>{t("common.loading")}</span>
              </span>
            </div>
          ) : null}
          {subscription ? (
            <>
              {current ? (
                <Row title={current.plan_name} description={renewalHint}>
                  {currentPrice !== undefined && !granted ? (
                    <span className="settings-credits-amount">
                      {wholeMoney(currentPrice)} / {formatInterval(current.duration_unit, current.duration_value)}
                    </span>
                  ) : null}
                </Row>
              ) : subscription.activation ? (
                <Row
                  title={t("settings.account.activating", { plan: subscription.activation.plan_name })}
                  description={activationTimedOut ? t("settings.account.activationDelayedHint") : t("settings.account.activatingHint")}
                >
                  <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={syncPayment}>
                    {manualRefreshing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
                  </Button>
                </Row>
              ) : pendingMode === "activating" ? (
                <Row
                  title={t("settings.account.activatingGeneric")}
                  description={activationTimedOut ? t("settings.account.activationDelayedHint") : t("settings.account.activatingHint")}
                >
                  <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={syncPayment}>
                    {manualRefreshing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
                  </Button>
                </Row>
              ) : pendingMode === "checkout" ? (
                <Row title={t("settings.account.awaitingCheckout")} description={t("settings.account.awaitingCheckoutHint")}>
                  <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={syncPayment}>
                    {manualRefreshing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
                  </Button>
                </Row>
              ) : subscription.paused ? (
                <Row title={t("settings.account.paused", { plan: subscription.paused.plan_name })} description={t("settings.account.pausedHint")} />
              ) : subscription.payment_issue ? null : (
                <Row title={t("settings.account.notSubscribed")} description={t("settings.account.notSubscribedHint")} />
              )}
              {subscription.payment_issue ? (
                <Row
                  title={t("settings.account.paymentIssue", { status: paymentIssueStatusLabel(subscription.payment_issue.status) })}
                  description={subscription.payment_issue.status === "incomplete" ? t("settings.account.paymentIssueHintIncomplete") : t("settings.account.paymentIssueHint")}
                />
              ) : null}
              {subQuota ? (
                <Row
                  title={exhausted ? t("settings.account.includedUsageExhausted") : t("settings.account.includedUsage", { amount: money(remaining), total: money(subQuota.total) })}
                  description={[
                    t("settings.account.includedUsageUsed", { used: money(subQuota.used), total: money(subQuota.total) }),
                    ...(formatReset(subQuota.resets_at) ? [t("settings.account.quotaResets", { time: formatReset(subQuota.resets_at)! })] : []),
                  ].join(" · ")}
                >
                  <div className="settings-quota-cell">
                    <span className="settings-credits-amount">{Math.round(usedPct)}%</span>
                    <span
                      className={`cloud-quota-meter settings-quota-meter${exhausted || usedPct >= 95 ? " is-danger" : usedPct >= 80 ? " is-warning" : ""}`}
                      role="meter"
                      aria-label={t("settings.subscription")}
                      aria-valuemin={0}
                      aria-valuemax={subQuota.total}
                      aria-valuenow={subQuota.used}
                    >
                      <span style={{ width: `${usedPct}%` }} />
                    </span>
                  </div>
                </Row>
              ) : typeof subscription.wallet_credits === "number" ? (
                <Row title={t("settings.balance")}>
                  <span className="settings-credits-amount is-balance">{money(subscription.wallet_credits)}</span>
                </Row>
              ) : null}
            </>
          ) : null}
        </Group>
      ) : null}
    </>
  );
}

interface GitHubView {
  login?: string;
  signIn?: { code: string; url: string };
  problem?: string;
}

/** GitHub publishing account (`omg github status|login|logout`) used for publishing Skills and Plugins. */
function GitHubPublishing() {
  const [view, setView] = useState<GitHubView>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();

  const lastReadAt = useRef(0);
  const pendingSignIn = Boolean(view?.signIn);

  const read = useCallback(() => {
    lastReadAt.current = Date.now();
    void engine.run("github_status", {}).then(
      (result) => setView(result.data as GitHubView),
      () => {},
    );
  }, []);

  useEffect(() => {
    read();
  }, [read]);

  useEffect(() => {
    const onFocus = () => {
      if (document.hidden) return;
      if (!pendingSignIn && Date.now() - lastReadAt.current < PASSIVE_FOCUS_COOLDOWN_MS) return;
      read();
    };
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [pendingSignIn, read]);

  // Poll while a device-code sign-in is pending.
  useEffect(() => {
    if (!view?.signIn) return;
    const timer = setInterval(read, 3000);
    return () => clearInterval(timer);
  }, [view?.signIn, read]);

  const startLogin = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = (await engine.run("github_login", { background: true })).data as GitHubView;
      setView(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = (await engine.run("github_logout", {})).data as GitHubView;
      setView(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  const copyCode = async (code: string) => {
    if (await copyText(code)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <Group title={t("settings.account.github")}>
      <Row
        icon={<GitHubIcon />}
        title={view?.login ? `@${view.login}` : t("settings.account.githubNotSignedIn")}
        description={error ?? view?.problem ?? t("settings.account.githubHint")}
      >
        {view?.login ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
            {t("account.signOut")}
          </Button>
        ) : (
          <Button size="sm" variant="secondary" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void startLogin()}>
            {t("settings.account.githubSignIn")}
          </Button>
        )}
      </Row>
      {view?.signIn ? (
        <div className="settings-github-code" role="status">
          <span>{t("settings.account.githubEnterCode")}</span>
          <code>{view.signIn.code}</code>
          <IconButton size="sm" label={copied ? t("common.copied") : t("common.copy")} onClick={() => void copyCode(view.signIn!.code)}>
            {copied ? <Check size="sm" /> : <Copy size="sm" />}
          </IconButton>
          <a className="ui-button ui-button-primary ui-button-sm" href={view.signIn.url} target="_blank" rel="noreferrer">
            {t("settings.account.githubOpenPage")}
            <ExternalLink size="xs" />
          </a>
        </div>
      ) : null}
    </Group>
  );
}

/** Who is signed in, their display name, sign-in methods, subscription, and GitHub publishing account. */
export function Account() {
  const user = useUser();
  const [dashboardUrl, setDashboardUrl] = useState(DEFAULT_ACCOUNT_URL);
  if (user === undefined) return <Loading />;
  const name = user ? (user.name ?? user.email ?? t("account.you")) : undefined;
  return (
    <>
      <section className="settings-account-head" aria-label={t("settings.nav.account")}>
        {user ? (
          <>
            <span className="settings-account-avatar">
              <Avatar name={name!} src={user.avatarUrl} size={56} />
            </span>
            <div className="settings-account-text">
              <AccountName key={user.id} name={name!} />
              {user.email && user.email !== name ? <span className="settings-account-detail">{user.email}</span> : null}
            </div>
            <Button variant="ghost" onClick={() => void signOut()}>
              {t("account.signOut")}
            </Button>
          </>
        ) : (
          <>
            <span className="settings-account-avatar" aria-hidden="true">
              <User size="lg" />
            </span>
            <div className="settings-account-text">
              <strong>{t("settings.signedOut")}</strong>
              <span className="settings-account-detail">{t("settings.signedOutHint")}</span>
            </div>
            <Button variant="primary" onClick={openSignIn}>
              {t("sidebar.signIn")}
            </Button>
          </>
        )}
      </section>
      {user ? (
        <Group>
          <Row title={t("settings.account.signInMethods")} description={t("settings.account.signInMethodsHint")}>
            <a className="ui-button ui-button-ghost ui-button-sm" href={`${dashboardUrl}/?open=sign-in-methods`} target="_blank" rel="noreferrer">
              {t("settings.account.manage")}
              <ExternalLink size="xs" />
            </a>
          </Row>
        </Group>
      ) : null}
      {user ? <SubscriptionSection key={user.id} userId={user.id} onDashboardUrl={setDashboardUrl} /> : null}
      <GitHubPublishing />
    </>
  );
}
