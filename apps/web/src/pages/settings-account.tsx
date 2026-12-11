// Settings › Account: signed-in identity (avatar + inline display-name edit), sign-in methods link, OhMyGame
// subscription (plan, monthly included quota, Stripe Checkout / Portal), 30-day usage history, daily free 3D quotas,
// and GitHub publishing account status.
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ago, engine, isLocal } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, Copy, ExternalLink, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { Alert, Avatar, Badge, Button, Dialog, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings.tsx";

const DEFAULT_ACCOUNT_URL = "https://account.ohmygame.ai";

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
    duration_unit?: string;
    duration_value?: number;
    status: string;
    renews_at?: string;
    cancel_at_period_end: boolean;
    managed_by: "stripe" | "admin";
  } | null;
  payment_issue?: { status: "past_due" | "unpaid" | "incomplete"; plan_key: string; plan_name: string } | null;
  activation?: { plan_key: string; plan_name: string; since?: string } | null;
  quota: { total: number; used: number; resets_at?: string } | null;
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

/** `omg account usage`: the cloud's `/api/usage`, plus subscription summary and optional free daily quotas. */
interface Usage {
  summary: { total_spend: number; available_balance?: number; total_requests: number; currency?: string; range_days?: number };
  logs: { id: number | string; created_at: string; model: string; key_name?: string; prompt_tokens: number; completion_tokens: number; amount: number }[];
  pagination?: { page: number; total: number; total_pages: number };
  subscription?: AccountSubscription;
  quotas?: CloudQuota[];
  dashboardUrl?: string;
  plansUrl?: string;
  billingUrl?: string;
}

/** Dollars as people read them: cents, and a little more for the small amounts one request costs. */
export const money = (amount: number) => `$${amount !== 0 && Math.abs(amount) < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;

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

function openExternal(url: string, openedByEngine: boolean): void {
  if (!openedByEngine) window.open(url, "_blank", "noopener,noreferrer");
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

/** Modal listing available monthly plans with direct Stripe Checkout (no second sign-in required). */
function PlansDialog({
  open,
  onClose,
  subscription,
  plansUrl,
  onOpenPortal,
  portalBusy,
}: {
  open: boolean;
  onClose: () => void;
  subscription?: AccountSubscription;
  plansUrl: string;
  onOpenPortal: () => void;
  portalBusy: boolean;
}) {
  const [plans, setPlans] = useState<AccountPlan[]>();
  const [error, setError] = useState<string>();
  const [checkingOut, setCheckingOut] = useState<string>();

  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(undefined);
    void engine
      .run("account_plans", {})
      .then((result) => {
        if (active) setPlans((result.data as { plans: AccountPlan[] }).plans);
      })
      .catch((cause) => {
        if (active) setError(failure(cause));
      });
    return () => {
      active = false;
    };
  }, [open]);

  const startCheckout = async (planKey: string) => {
    setCheckingOut(planKey);
    setError(undefined);
    try {
      const data = (await engine.run("account_checkout", { plan: planKey, browser: isLocal() })).data as { url: string; opened: boolean };
      openExternal(data.url, data.opened);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setCheckingOut(undefined);
    }
  };

  const currentKey = subscription?.current?.plan_key;
  const granted = subscription?.current?.managed_by === "admin";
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
      {error ? <Alert tone="danger" title={error} /> : null}
      {!plans ? (
        error ? null : <Loading />
      ) : !plans.length ? (
        <p className="settings-meta">{t("settings.account.plansEmpty")}</p>
      ) : (
        <div className="settings-plans-list">
          {plans.map((plan) => {
            const isCurrent = plan.key === currentKey;
            const hasAnother = Boolean(currentKey && !isCurrent);
            const busy = checkingOut === plan.key;
            return (
              <div key={plan.key} className={`settings-plan-card${isCurrent ? " is-current" : ""}`}>
                <div className="settings-plan-head">
                  <div className="settings-plan-title">
                    <strong>{plan.name}</strong>
                    {isCurrent ? <Badge tone="success">{t("settings.account.planCurrent")}</Badge> : null}
                  </div>
                  <span className="settings-credits-amount">
                    {money(plan.price).replace(/\.00$/, "")} / {plan.duration_unit ?? "month"}
                  </span>
                </div>
                <div className="settings-plan-meta">
                  {plan.quota ? <span>{t("settings.account.planQuota", { amount: money(plan.quota).replace(/\.00$/, "") })}</span> : null}
                  {plan.models?.length ? (
                    <details className="settings-plan-models">
                      <summary>{t("settings.account.planModels", { count: plan.models.length })}</summary>
                      <ul>
                        {plan.models.map((model) => (
                          <li key={model.id}>
                            <code>{model.id}</code>
                            <span>{model.multiplier}×</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>
                <div className="settings-plan-action">
                  {isCurrent && granted ? (
                    <span className="settings-meta">{t("settings.account.grantedByOhMyGame")}</span>
                  ) : isCurrent ? (
                    <Button size="sm" variant="secondary" disabled={portalBusy || Boolean(checkingOut)} onClick={onOpenPortal}>
                      {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                    </Button>
                  ) : hasAnother ? (
                    <span className="settings-meta">{t("settings.account.planAnotherActive")}</span>
                  ) : (
                    <Button size="sm" variant="primary" disabled={!plan.available || Boolean(checkingOut)} icon={busy ? <Spinner size="xs" /> : undefined} onClick={() => void startCheckout(plan.key)}>
                      {busy ? t("settings.account.planOpeningCheckout") : !plan.available ? t("settings.account.planUnavailable") : t("settings.account.planSubscribe", { plan: plan.name })}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

/** Subscription plan, included monthly usage meter, 30-day usage history, and free daily 3D quotas. */
function SubscriptionAndUsage({ onDashboardUrl }: { onDashboardUrl: (url: string) => void }) {
  const [usage, setUsage] = useState<Usage>();
  const [logs, setLogs] = useState<Usage["logs"]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [plansOpen, setPlansOpen] = useState(false);
  const alive = useRef(true);
  const seq = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(
    async (targetPage = 1, refreshModels = false) => {
      const requestId = ++seq.current;
      if (targetPage === 1) setLoading(true);
      else setLoadingMore(true);
      setFailed(undefined);
      try {
        const result = await engine.run("account_usage", { page: targetPage, ...(targetPage === 1 && refreshModels ? { refresh: true } : {}) });
        if (!alive.current || requestId !== seq.current) return;
        const data = result.data as Usage;
        const dashboard = data.subscription?.dashboardUrl ?? data.dashboardUrl;
        if (dashboard) onDashboardUrl(dashboard);
        setUsage((prev) => (targetPage === 1 ? data : { ...data, quotas: prev?.quotas ?? data.quotas, subscription: prev?.subscription ?? data.subscription }));
        setLogs((prev) => (targetPage === 1 ? data.logs : [...prev, ...data.logs.filter((entry) => !prev.some((existing) => existing.id === entry.id))]));
        setPage(targetPage);
      } catch (cause) {
        if (!alive.current || requestId !== seq.current) return;
        setFailed(failure(cause));
      } finally {
        if (alive.current && requestId === seq.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [onDashboardUrl],
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  // Refresh subscription & relay models when returning from Stripe Checkout / Billing Portal.
  useEffect(() => {
    const onFocus = () => void load(1, true);
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [load]);

  // Poll briefly while a newly paid Stripe subscription is activating in New API.
  const subscription = usage?.subscription;
  const activating = Boolean(subscription?.activation && !subscription.current);
  useEffect(() => {
    if (!activating) return;
    const timer = setInterval(() => void load(1, true), 4_000);
    return () => clearInterval(timer);
  }, [activating, load]);

  const openPortal = async () => {
    setPortalBusy(true);
    setPortalError(undefined);
    try {
      const data = (await engine.run("account_billing", { browser: isLocal() })).data as { url: string; opened: boolean };
      openExternal(data.url, data.opened);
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

  return (
    <>
      <PlansDialog open={plansOpen} onClose={() => setPlansOpen(false)} subscription={subscription} plansUrl={plansUrl} onOpenPortal={() => void openPortal()} portalBusy={portalBusy} />
      <Group
        title={t("settings.subscription")}
        actions={
          <div className="settings-account-group-actions">
            <IconButton size="sm" label={t("common.refresh")} disabled={loading || loadingMore} onClick={() => void load(1, true)}>
              <RefreshCw size="sm" className={loading ? "spin" : undefined} />
            </IconButton>
            {canPortal ? (
              <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
                {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
              </Button>
            ) : null}
            <Button size="sm" variant={current ? "ghost" : "primary"} onClick={() => setPlansOpen(true)}>
              {t("settings.account.viewPlans")}
            </Button>
          </div>
        }
      >
        {failed ? <Row title={t("settings.subscriptionFailed")} description={failed} /> : null}
        {portalError ? <Row title={t("settings.account.manageBilling")} description={portalError} /> : null}
        {!subscription && !usage && !failed ? (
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
                {current.price !== undefined && !granted ? (
                  <span className="settings-credits-amount">
                    {money(current.price).replace(/\.00$/, "")} / {current.duration_unit ?? "month"}
                  </span>
                ) : null}
              </Row>
            ) : subscription.activation ? (
              <Row title={t("settings.account.activating", { plan: subscription.activation.plan_name })} description={t("settings.account.activatingHint")}>
                <Spinner size="sm" />
              </Row>
            ) : (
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
            ) : null}
          </>
        ) : usage && typeof usage.summary.available_balance === "number" ? (
          // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-11. Older production cloud before monthly quota subscriptions.
          <Row title={t("settings.balance")}>
            <span className="settings-credits-amount is-balance">{money(usage.summary.available_balance)}</span>
          </Row>
        ) : null}
      </Group>

      {usage ? (
        <Group title={t("settings.usage30d")}>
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
              <Button size="sm" variant="ghost" disabled={loadingMore} icon={loadingMore ? <Spinner size="sm" /> : undefined} onClick={() => void load(page + 1)}>
                {t("settings.account.loadMore")}
              </Button>
            </div>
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

  const read = useCallback(() => {
    void engine.run("github_status", {}).then(
      (result) => setView(result.data as GitHubView),
      () => {},
    );
  }, []);

  useEffect(() => {
    read();
    addEventListener("focus", read);
    return () => removeEventListener("focus", read);
  }, [read]);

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
