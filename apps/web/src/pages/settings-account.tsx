// Settings › Account: signed-in identity (avatar + inline display-name edit), sign-in methods link, OhMyGame
// subscription (plan, monthly included quota, Stripe Checkout / Portal), 30-day usage history, daily free 3D quotas,
// and GitHub publishing account status.
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, engine, isLocal } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, Copy, ExternalLink, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { Alert, Avatar, Badge, Button, Dialog, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings.tsx";

const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";
const FOCUS_COOLDOWN_MS = 30_000;
const BILLING_RETURN_MIN_MS = 2_000;
const ACTIVATION_POLL_DELAYS_MS = [4_000, 8_000, 15_000, 30_000] as const;
const ACTIVATION_MAX_ATTEMPTS = 12;
const ACTIVATION_MAX_DURATION_MS = 120_000;

interface CloudQuota {
  key?: string;
  provider: string;
  capability: string;
  unit?: string;
  availability: "ready" | "sign_in_required" | "unavailable" | "personal_exhausted";
  message?: string;
  personal?: { limit: number | null; remaining: number | null; reserved?: number; resetsAt?: string };
}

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
  quota?: { total: number; used: number; resets_at?: string } | null;
  /** compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud exposes `wallet_credits` instead of `quota`. */
  wallet_credits?: number;
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

/** `omg account usage`: the cloud's `/api/usage`, plus optional free daily quotas. */
interface Usage {
  summary: { total_spend: number; available_balance?: number; total_requests: number; currency?: string; range_days?: number };
  logs: { id: number | string; created_at: string; model: string; key_name?: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  pagination?: { page: number; total: number; total_pages: number };
  quotas?: CloudQuota[];
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

/** "$20", or "$19.99" when the amount has cents. */
const wholeMoney = (amount: number) => money(amount).replace(/\.00$/, "");

const errorCode = (cause: unknown) => (cause as { body?: { code?: string } } | undefined)?.body?.code;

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

/** With three or more plans on sale, single out the middle one by price; otherwise none. */
function recommendedPlanOf(plans: AccountPlan[]): AccountPlan | undefined {
  const onSale = plans.filter((plan) => plan.available).sort((left, right) => left.price - right.price);
  return onSale.length >= 3 ? onSale[Math.floor((onSale.length - 1) / 2)] : undefined;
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
  return window.open(url, "_blank", "noopener,noreferrer") !== null;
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
    setDraft(name);
  }, [name]);

  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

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
        <IconButton ref={pencil} size="sm" label={t("settings.account.rename")} onClick={() => setEditing(true)}>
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
  subscription,
  checking,
  subscriptionError,
  onRefreshSubscription,
  plansUrl,
  onOpenPortal,
  portalBusy,
  portalError,
  portalLink,
  onCheckoutStarted,
}: {
  open: boolean;
  onClose: () => void;
  subscription?: AccountSubscription;
  checking: boolean;
  subscriptionError?: string;
  onRefreshSubscription: () => void;
  plansUrl: string;
  onOpenPortal: () => void;
  portalBusy: boolean;
  portalError?: string;
  portalLink?: string;
  onCheckoutStarted: () => void;
}) {
  const [plans, setPlans] = useState<AccountPlan[]>();
  const [error, setError] = useState<string>();
  const [checkingOut, setCheckingOut] = useState<string>();
  const [checkoutLink, setCheckoutLink] = useState<string>();

  const refreshRef = useRef(onRefreshSubscription);
  refreshRef.current = onRefreshSubscription;
  const subStateRef = useRef({ subscriptionError, checking });
  subStateRef.current = { subscriptionError, checking };

  useEffect(() => {
    if (!open) {
      setCheckoutLink(undefined);
      return;
    }
    let active = true;
    setError(undefined);
    setCheckoutLink(undefined);
    if (subStateRef.current.subscriptionError && !subStateRef.current.checking) refreshRef.current();
    void engine
      .run("account_plans", {})
      .then((result) => {
        if (active) setPlans((result.data as { plans: AccountPlan[] }).plans);
      })
      .catch((cause) => {
        if (!active) return;
        if (errorCode(cause) === "not_found") {
          setPlans([]);
          setError(undefined);
        } else {
          setError(failure(cause));
        }
      });
    return () => {
      active = false;
    };
  }, [open]);

  const startCheckout = async (planKey: string) => {
    setCheckingOut(planKey);
    setError(undefined);
    setCheckoutLink(undefined);
    try {
      const data = (await engine.run("account_checkout", { plan: planKey, browser: isLocal() })).data as { url: string; opened: boolean };
      onCheckoutStarted();
      if (!openExternal(data.url, data.opened)) setCheckoutLink(data.url);
    } catch (cause) {
      setError(failure(cause));
      // Sync subscription status immediately in case checkout failed because a subscription already exists or is activating.
      onRefreshSubscription();
    } finally {
      setCheckingOut(undefined);
    }
  };

  const currentPlanKey = subscription?.current?.plan_key ?? subscription?.payment_issue?.plan_key ?? subscription?.activation?.plan_key;
  const subscribed = currentPlanKey !== undefined;
  const granted = subscription?.current?.managed_by === "admin";
  const activating = Boolean(subscription?.activation && !subscription.current);
  const freeCurrent = !checking && !subscriptionError && Boolean(subscription) && !subscribed;
  const tiers = plans ? [...plans].sort((left, right) => left.price - right.price) : [];
  const recommendedPlan = !subscribed && plans ? recommendedPlanOf(plans) : undefined;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("settings.account.plansTitle")}
      description={t("settings.account.plansSubtitle")}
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
            <Button size="sm" variant="secondary" disabled={checking} onClick={onRefreshSubscription}>
              {t("common.retry")}
            </Button>
          }
        >
          {subscriptionError}
        </Alert>
      ) : null}
      {error ? <Alert tone="danger" title={error} /> : null}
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
        error ? null : <Loading />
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
            {plans.map((plan) => {
              const isCurrent = plan.key === currentPlanKey;
              const isRecommended = !isCurrent && plan.key === recommendedPlan?.key;
              const busy = checkingOut === plan.key;
              const tier = tiers.indexOf(plan);
              const includedQuota = plan.quota ?? plan.monthly_credits;
              const interval = formatInterval(plan.duration_unit, plan.duration_value);
              return (
                <article key={plan.key} className={`settings-plan-card${isCurrent ? " is-current" : ""}`} aria-current={isCurrent || undefined}>
                  <header className="settings-plan-head">
                    <strong className="settings-plan-name">{plan.name}</strong>
                    {isCurrent ? (
                      <Badge tone="neutral">{t("settings.account.planCurrent")}</Badge>
                    ) : isRecommended ? (
                      <span className="ui-badge settings-plan-badge-accent">{t("settings.account.planRecommended")}</span>
                    ) : null}
                    <p className="settings-plan-tagline">{tierTagline(tier, tiers.length)}</p>
                  </header>
                  <p className="settings-plan-price">
                    <span className="settings-plan-amount">{wholeMoney(plan.price)}</span>
                    <span className="settings-plan-interval"> / {interval}</span>
                  </p>
                  <ul className="settings-plan-features">
                    {includedQuota ? <li>{t("settings.account.planQuota", { amount: wholeMoney(includedQuota) })}</li> : null}
                    {plan.models?.length ? (
                      <li>
                        <details className="settings-plan-models">
                          <summary>{t("settings.account.planModels", { count: plan.models.length })}</summary>
                          <ul className="settings-plan-model-list">
                            {plan.models.map((model) => (
                              <li key={model.id}>
                                <code>{model.id}</code>
                                <span>{model.multiplier}×</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      </li>
                    ) : null}
                    {plan.quota ? (
                      <>
                        <li>{t("settings.account.planMultiplierRule")}</li>
                        <li>{t("settings.account.planResetRule")}</li>
                      </>
                    ) : plan.description ? (
                      <li>{plan.description}</li>
                    ) : null}
                  </ul>
                  <div className="settings-plan-action">
                    {isCurrent && granted ? (
                      <p className="settings-plan-status">{t("settings.account.grantedByOhMyGame")}</p>
                    ) : isCurrent && activating ? (
                      <p className="settings-plan-status">
                        <Spinner size="xs" />
                        {t("settings.account.activating", { plan: plan.name })}
                      </p>
                    ) : isCurrent ? (
                      <Button size="sm" variant="secondary" disabled={portalBusy || Boolean(checkingOut)} onClick={onOpenPortal}>
                        {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                      </Button>
                    ) : subscribed ? (
                      <p className="settings-plan-status">{t("settings.account.planAnotherActive")}</p>
                    ) : (
                      <Button
                        size="sm"
                        variant={!recommendedPlan || isRecommended ? "primary" : "secondary"}
                        disabled={checking || Boolean(subscriptionError) || !plan.available || Boolean(checkingOut)}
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
          {!plans.length ? <p className="settings-plans-note">{t("settings.account.plansEmpty")}</p> : null}
          {plans.length && !subscribed ? <p className="settings-plans-note">{t("settings.account.planCancelAnytime")}</p> : null}
        </>
      )}
    </Dialog>
  );
}

/** Subscription plan, included monthly usage meter, 30-day usage history, and free daily 3D quotas. */
function SubscriptionAndUsage({ onDashboardUrl }: { onDashboardUrl: (url: string) => void }) {
  const [subscription, setSubscription] = useState<AccountSubscription>();
  const [subLoading, setSubLoading] = useState(true);
  const [subError, setSubError] = useState<string>();
  const [subUnsupported, setSubUnsupported] = useState(false);
  const [usage, setUsage] = useState<Usage>();
  const [logs, setLogs] = useState<Usage["logs"]>([]);
  const [page, setPage] = useState(1);
  const [usageLoading, setUsageLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [usageError, setUsageError] = useState<string>();
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [portalLink, setPortalLink] = useState<string>();
  const [plansOpen, setPlansOpen] = useState(false);
  const [activationTimedOut, setActivationTimedOut] = useState(false);
  const alive = useRef(true);
  const subSeq = useRef(0);
  const usageSeq = useRef(0);
  const pageRef = useRef(1);
  const loadingRef = useRef({ sub: false, usage: false });
  const lastLoadAtRef = useRef(0);
  const billingOpenedAtRef = useRef(0);
  const wasActivatingRef = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const loadSubscription = useCallback(
    async (refreshModels = false) => {
      const requestId = ++subSeq.current;
      loadingRef.current.sub = true;
      lastLoadAtRef.current = Date.now();
      setSubLoading(true);
      setSubError(undefined);
      try {
        const result = await engine.run("account_subscription", refreshModels ? { refresh: true } : {});
        if (!alive.current || requestId !== subSeq.current) return;
        const data = result.data as AccountSubscription;
        if (data.dashboardUrl) onDashboardUrl(data.dashboardUrl);
        setSubscription(data);
        setSubUnsupported(false);
      } catch (cause) {
        if (!alive.current || requestId !== subSeq.current) return;
        if (errorCode(cause) === "not_found") {
          setSubscription(undefined);
          setSubUnsupported(true);
          setSubError(undefined);
        } else {
          setSubError(failure(cause));
        }
      } finally {
        if (alive.current && requestId === subSeq.current) {
          loadingRef.current.sub = false;
          setSubLoading(false);
        }
      }
    },
    [onDashboardUrl],
  );

  const loadUsage = useCallback(
    async (targetPage = 1, options: { preservePages?: boolean } = {}) => {
      const requestId = ++usageSeq.current;
      loadingRef.current.usage = true;
      lastLoadAtRef.current = Date.now();
      if (targetPage === 1 && !options.preservePages) setUsageLoading(true);
      else if (targetPage > 1) setLoadingMore(true);
      setUsageError(undefined);
      try {
        const result = await engine.run("account_usage", { page: targetPage });
        if (!alive.current || requestId !== usageSeq.current) return;
        const data = result.data as Usage;
        if (data.dashboardUrl) onDashboardUrl(data.dashboardUrl);
        setUsage((prev) => (targetPage === 1 ? data : { ...data, quotas: prev?.quotas ?? data.quotas }));
        setLogs((prev) => {
          if (targetPage === 1 && options.preservePages) {
            const incomingIds = new Set(data.logs.map((entry) => entry.id));
            return [...data.logs, ...prev.filter((existing) => !incomingIds.has(existing.id))];
          }
          return targetPage === 1 ? data.logs : [...prev, ...data.logs.filter((entry) => !prev.some((existing) => existing.id === entry.id))];
        });
        if (!options.preservePages) {
          pageRef.current = targetPage;
          setPage(targetPage);
        }
      } catch (cause) {
        if (!alive.current || requestId !== usageSeq.current) return;
        setUsageError(failure(cause));
      } finally {
        if (alive.current && requestId === usageSeq.current) {
          loadingRef.current.usage = false;
          setUsageLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [onDashboardUrl],
  );

  const refreshSubscription = useCallback(() => {
    setActivationTimedOut(false);
    void loadSubscription(true);
  }, [loadSubscription]);

  const refreshAll = useCallback(
    (refreshModels = false, options: { preservePages?: boolean } = {}) => {
      setActivationTimedOut(false);
      void loadSubscription(refreshModels);
      void loadUsage(1, options);
    },
    [loadSubscription, loadUsage],
  );

  useEffect(() => {
    refreshAll(false);
  }, [refreshAll]);

  // Refresh subscription & usage on window focus with a cooldown, skipping hidden/in-flight states and preserving pagination.
  useEffect(() => {
    const onFocus = () => {
      if (document.hidden || loadingRef.current.sub || loadingRef.current.usage) return;
      const now = Date.now();
      const returnedFromBilling = billingOpenedAtRef.current > 0 && now - billingOpenedAtRef.current >= BILLING_RETURN_MIN_MS;
      if (!returnedFromBilling && now - lastLoadAtRef.current < FOCUS_COOLDOWN_MS) return;
      if (returnedFromBilling) billingOpenedAtRef.current = 0;
      refreshAll(returnedFromBilling, { preservePages: pageRef.current > 1 });
    };
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [refreshAll]);

  // Poll with bounded exponential backoff while a newly paid Stripe subscription is activating, paused while hidden.
  const activating = Boolean(subscription?.activation && !subscription.current);
  useEffect(() => {
    if (wasActivatingRef.current && subscription?.current) {
      void loadUsage(1, { preservePages: pageRef.current > 1 });
    }
    wasActivatingRef.current = activating;
  }, [activating, subscription?.current, loadUsage]);

  useEffect(() => {
    if (!activating) {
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
      if (attempts >= ACTIVATION_MAX_ATTEMPTS || Date.now() - startedAt >= ACTIVATION_MAX_DURATION_MS) {
        setActivationTimedOut(true);
        return;
      }
      const delay = ACTIVATION_POLL_DELAYS_MS[Math.min(attempts, ACTIVATION_POLL_DELAYS_MS.length - 1)]!;
      timer = setTimeout(async () => {
        timer = undefined;
        if (cancelled || document.hidden) return;
        attempts += 1;
        inFlight = true;
        try {
          await loadSubscription(false);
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
  }, [activating, activationTimedOut, loadSubscription]);

  const markBillingOpened = useCallback(() => {
    billingOpenedAtRef.current = Date.now();
  }, []);

  const openPortal = async () => {
    setPortalBusy(true);
    setPortalError(undefined);
    setPortalLink(undefined);
    try {
      const data = (await engine.run("account_billing", { browser: isLocal() })).data as { url: string; opened: boolean };
      markBillingOpened();
      if (!openExternal(data.url, data.opened)) setPortalLink(data.url);
    } catch (cause) {
      setPortalError(failure(cause));
    } finally {
      setPortalBusy(false);
    }
  };

  const dashboardUrl = subscription?.dashboardUrl ?? usage?.dashboardUrl ?? DEFAULT_ACCOUNT_URL;
  const plansUrl = subscription?.plansUrl ?? usage?.plansUrl ?? `${dashboardUrl}/plans`;
  const count = usage?.summary.total_requests ?? 0;
  const totalPages = usage?.pagination?.total_pages ?? 1;
  const hasMore = page < totalPages;
  const tokens = (value: number) => value.toLocaleString(language());
  const quotas = Array.isArray(usage?.quotas) ? usage.quotas.filter((each) => each?.personal && each.personal.remaining !== null) : [];
  const current = subscription?.current;
  const currentPrice = current?.price ?? current?.monthly_credits;
  const granted = current?.managed_by === "admin";
  const canPortal = Boolean((current && !granted) || subscription?.payment_issue);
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
  const refreshing = subLoading || usageLoading;
  const hasLegacyBalance = Boolean(usage && typeof usage.summary.available_balance === "number");
  const showSubscriptionGroup = !subUnsupported || usageLoading || hasLegacyBalance;

  return (
    <>
      <PlansDialog
        open={plansOpen}
        onClose={() => setPlansOpen(false)}
        subscription={subscription}
        checking={subLoading && !subscription}
        subscriptionError={subError}
        onRefreshSubscription={refreshSubscription}
        plansUrl={plansUrl}
        onOpenPortal={() => void openPortal()}
        portalBusy={portalBusy}
        portalError={portalError}
        portalLink={portalLink}
        onCheckoutStarted={markBillingOpened}
      />
      {showSubscriptionGroup ? (
        <Group
          title={t("settings.subscription")}
          actions={
            <div className="settings-account-group-actions">
              <IconButton size="sm" label={t("common.refresh")} disabled={refreshing || loadingMore} onClick={() => refreshAll(true)}>
                <RefreshCw size="sm" className={refreshing ? "spin" : undefined} />
              </IconButton>
              {canPortal ? (
                <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
                  {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                </Button>
              ) : null}
              {!subUnsupported ? (
                <Button size="sm" variant={current ? "ghost" : "primary"} onClick={() => setPlansOpen(true)}>
                  {t("settings.account.viewPlans")}
                </Button>
              ) : null}
            </div>
          }
        >
          {subError ? (
            <Row title={t("settings.subscriptionFailed")} description={subError}>
              <Button size="sm" variant="secondary" disabled={subLoading} onClick={() => void loadSubscription(true)}>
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
          {(subLoading && !subscription && !subError && !subUnsupported) || (subUnsupported && usageLoading && !usage) ? (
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
                  {activationTimedOut ? (
                    <Button size="sm" variant="secondary" disabled={subLoading} onClick={refreshSubscription}>
                      {t("common.refresh")}
                    </Button>
                  ) : (
                    <Spinner size="sm" />
                  )}
                </Row>
              ) : subscription.payment_issue ? null : (
                <Row title={t("settings.account.notSubscribed")} description={t("settings.account.notSubscribedHint")} />
              )}
              {subscription.payment_issue ? (
                <Row title={t("settings.account.paymentIssue", { status: subscription.payment_issue.status })} description={t("settings.account.paymentIssueHint")} />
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
          ) : subUnsupported && hasLegacyBalance ? (
            // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud before /api/billing/subscription existed.
            <Row title={t("settings.balance")}>
              <span className="settings-credits-amount is-balance">{money(usage!.summary.available_balance!)}</span>
            </Row>
          ) : null}
        </Group>
      ) : null}

      {usage || usageError ? (
        <Group title={t("settings.usage30d")}>
          {usageError && !usage ? (
            <Row title={t("settings.usage30d")} description={usageError}>
              <Button size="sm" variant="secondary" disabled={usageLoading} onClick={() => void loadUsage(1)}>
                {t("common.retry")}
              </Button>
            </Row>
          ) : null}
          {usage ? (
            <>
              <Row title={t("settings.spent")} description={count === 1 ? t("settings.oneRequest") : t("settings.requests", { count })}>
                <span className="settings-credits-amount">{money(usage.summary.total_spend)}</span>
              </Row>
              {logs.map((log) => (
                <Row
                  key={log.id}
                  title={log.model}
                  description={[...(log.key_name ? [log.key_name] : []), ago(log.created_at), t("settings.tokensInOut", { input: tokens(log.prompt_tokens), output: tokens(log.completion_tokens) })].join(" · ")}
                >
                  <span className="settings-credits-amount">{money(log.amount)}</span>
                </Row>
              ))}
              {hasMore ? (
                <div className="settings-credits-more">
                  <Button size="sm" variant="ghost" disabled={loadingMore} icon={loadingMore ? <Spinner size="sm" /> : undefined} onClick={() => void loadUsage(page + 1)}>
                    {t("settings.account.loadMore")}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </Group>
      ) : null}

      {quotas.length ? (
        <Group title={t("settings.account.dailyQuotas")}>
          {quotas.map((quota) => {
            const limit = quota.personal?.limit ?? null;
            const left = quota.personal?.remaining ?? 0;
            const pct = limit && limit > 0 ? Math.max(0, Math.min(100, (left / limit) * 100)) : 0;
            const reset = formatReset(quota.personal?.resetsAt);
            const title = quota.capability === "3d" ? t("settings.account.free3dQuota") : `${quota.provider} (${quota.capability})`;
            return (
              <Row key={quota.key ?? `${quota.provider}:${quota.capability}`} title={title} description={reset ? t("settings.account.quotaResets", { time: reset }) : undefined}>
                <div className="settings-quota-cell">
                  <span className="settings-credits-amount">{limit !== null ? `${left} / ${limit}` : left}</span>
                  {limit && limit > 0 ? (
                    <span className="cloud-quota-meter settings-quota-meter" role="meter" aria-label={title} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={left}>
                      <span style={{ width: `${pct}%` }} />
                    </span>
                  ) : null}
                </div>
              </Row>
            );
          })}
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
      if (!pendingSignIn && Date.now() - lastReadAt.current < FOCUS_COOLDOWN_MS) return;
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

/** Who is signed in, their display name, sign-in methods, subscription, usage, daily quotas, and GitHub publishing account. */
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
      {user ? <SubscriptionAndUsage key={user.id} onDashboardUrl={setDashboardUrl} /> : null}
      <GitHubPublishing />
    </>
  );
}
