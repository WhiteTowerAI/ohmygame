// Settings › Account: signed-in identity (avatar + inline display-name edit), sign-in methods link,
// OhMyGame subscription & quotas (included USD + Hyper3D free daily 3D credits, upgrade/downgrade,
// pending plan change, unambiguous renewal/expiry/reset copy), direct link to OhMyGame provider models,
// and GitHub publishing account status. Signed-out users can also open PlansDialog to view plans & prices.
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { usdQuotas } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { copyText } from "../clipboard.ts";
import { engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, ChevronRight, Copy, ExternalLink, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { isComposing } from "../keys.ts";
import {
  cancelPlanChange,
  classifyBillingError,
  formatBillingDate,
  formatBillingInterval,
  formatBillingReset,
  freeDaily3DBucket,
  includedUsagePercent,
  money,
  openStripe,
  openPlansDialog,
  paymentIssueStatusLabel,
  reconcileAccountBilling,
  refreshAccountBilling,
  useAccountBilling,
  useRelayStore,
  wholeMoney,
} from "../relay-store.ts";
import { Avatar, Button, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { failure, Group, Row } from "./settings-shared.tsx";

const PASSIVE_FOCUS_COOLDOWN_MS = 5 * 60_000;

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

/** Subscription plan, included USD quota (with reserved), and free daily 3D credits. */
function SubscriptionSection({ userId }: { userId: string }) {
  const store = useAccountBilling(userId);
  const { billing, quotas, billingLoading, billingError, billingUnsupported, billingFetchedAt } = store;
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [syncingPayment, setSyncingPayment] = useState(false);
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [portalLink, setPortalLink] = useState<string>();
  const [cancelingChange, setCancelingChange] = useState(false);
  const alive = useRef(true);
  const fetchedAtRef = useRef(billingFetchedAt);
  fetchedAtRef.current = billingFetchedAt;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refreshNormally = useCallback(async () => {
    setManualRefreshing(true);
    setPortalError(undefined);
    setPortalLink(undefined);
    try {
      await refreshAccountBilling(userId, { refresh: true });
    } finally {
      if (alive.current) setManualRefreshing(false);
    }
  }, [userId]);

  const syncPayment = useCallback(async () => {
    setSyncingPayment(true);
    setPortalError(undefined);
    try {
      await reconcileAccountBilling(userId);
    } finally {
      if (alive.current) setSyncingPayment(false);
    }
  }, [userId]);

  // Quietly current again after a while away; the store asks Stripe itself when a Stripe page was opened.
  useEffect(() => {
    const onFocus = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - fetchedAtRef.current < PASSIVE_FOCUS_COOLDOWN_MS) return;
      void refreshAccountBilling(userId, { silent: true });
    };
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, [userId]);

  const openPortal = async () => {
    setPortalBusy(true);
    setPortalError(undefined);
    setPortalLink(undefined);
    try {
      const data = (await engine.run("account_billing", { browser: isLocal() })).data as { url?: string; opened: boolean };
      setPortalLink(openStripe(userId, data));
    } catch (cause) {
      setPortalError(classifyBillingError(cause).text);
    } finally {
      setPortalBusy(false);
    }
  };

  const handleCancelScheduled = async () => {
    setCancelingChange(true);
    try {
      await cancelPlanChange();
    } catch (cause) {
      setPortalError(classifyBillingError(cause).text);
    } finally {
      setCancelingChange(false);
    }
  };

  if (billingUnsupported) return null;

  const current = billing?.current ?? null;
  const granted = current?.managed_by === "admin";
  const syncFailed = billing?.fulfillment?.state === "failed";
  const activating = billing?.state === "activating" || syncFailed;
  const paymentIssue = billing?.payment_issue ?? null;
  const paused = billing?.paused ?? null;
  const pendingChange = current?.pending_change ?? null;
  const canPortal = Boolean(
    (current && !granted) || paymentIssue || paused || (!granted && billing?.has_billing_portal),
  );
  const suspended = billing?.account_status === "suspended";
  // Stripe's page is where a failed payment is fixed; its row has the button.
  const canChange = !suspended && !paused && (!paymentIssue || paymentIssue.status === "incomplete");
  const syncButton = (
    <Button size="sm" variant="secondary" disabled={syncingPayment} onClick={() => void syncPayment()}>
      {syncingPayment ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
    </Button>
  );

  // Unambiguous date copy: renewal (`period.renews_at`) vs expiry (`period.ends_at`).
  const renewDate = formatBillingDate(current?.period.renews_at);
  const endDate = formatBillingDate(current?.period.ends_at);
  const planDateHint = !current
    ? undefined
    : granted
      ? endDate
        ? t("settings.account.grantedEndsOn", { date: endDate })
        : t("settings.account.grantedByOhMyGame")
      : current.cancel_at_period_end || !renewDate
        ? endDate
          ? t("settings.account.endsOn", { date: endDate })
          : undefined
        : t("settings.account.renewsOn", { date: renewDate });

  const { included, promotionalUsd, creditUsd, extraUsd } = usdQuotas(quotas);
  const { totalUsd = 0, usedUsd = 0, reservedUsd = 0, remainingUsd = 0 } = included ?? {};
  const usedPct = included ? includedUsagePercent(included) : 0;
  const usdExhausted = remainingUsd <= 0;
  const usdReset = formatBillingReset(included?.resetsAt);

  const free3D = freeDaily3DBucket(quotas);
  const per3DCredit = free3D?.units_per_credit || 1000;
  const total3D = free3D ? (free3D.total_credits ?? free3D.total / per3DCredit) : 0;
  const remaining3D = free3D ? (free3D.remaining_credits ?? Math.max(free3D.available / per3DCredit, 0)) : 0;
  const used3D = free3D ? (free3D.used_credits ?? free3D.used / per3DCredit) : 0;
  const used3DPct = free3D && total3D > 0 ? Math.max(0, Math.min(100, (used3D / total3D) * 100)) : 0;
  const reset3D = formatBillingReset(free3D?.resets_at);

  const initialLoading = billingLoading && !billing && !billingError;
  const hasSubscription = Boolean(current || activating || paymentIssue || paused);

  return (
    <Group
      title={t("settings.subscription")}
      actions={
        <div className="settings-account-group-actions">
          <IconButton size="sm" label={t("common.refresh")} disabled={manualRefreshing} onClick={() => void refreshNormally()}>
            <RefreshCw size="sm" className={manualRefreshing ? "spin" : undefined} />
          </IconButton>
          {canPortal && !paymentIssue ? (
            <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
              {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
            </Button>
          ) : null}
          {canChange ? (
            <Button size="sm" variant={hasSubscription ? "ghost" : "primary"} onClick={() => openPlansDialog()}>
              {current && !granted ? t("settings.account.changePlan") : t("settings.account.viewPlans")}
            </Button>
          ) : null}
        </div>
      }
    >
      {billingError ? (
        <Row title={t("settings.subscriptionFailed")} description={billingError}>
          <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={() => void refreshNormally()}>
            {t("common.retry")}
          </Button>
        </Row>
      ) : null}
      {portalError ? <Row title={t("settings.account.manageBilling")} description={portalError} /> : null}
      {portalLink ? (
        <Row title={t("settings.account.manageBilling")} description={t("settings.account.openManually")}>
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
      {billing ? (
        <>
          {suspended ? <Row title={t("settings.account.suspended")} description={t("settings.account.suspendedHint")} /> : null}
          {current ? (
            <Row title={current.plan_name} description={planDateHint}>
              {!granted && current.price !== undefined && current.interval ? (
                <span className="settings-credits-amount">
                  {wholeMoney(current.price, billing?.currency)} / {formatBillingInterval(current.interval, current.interval_count ?? 1)}
                </span>
              ) : null}
            </Row>
          ) : activating || paymentIssue || suspended ? null : paused ? (
            <Row title={t("settings.account.paused", { plan: paused.plan_name })} description={t("settings.account.pausedHint")} />
          ) : (
            <Row title={t("settings.account.notSubscribed")} description={t("settings.account.notSubscribedHint")} />
          )}

          {activating && !suspended ? (
            <Row
              title={t(syncFailed ? "settings.account.syncFailed" : "settings.account.activatingGeneric")}
              description={t(syncFailed ? "settings.account.syncFailedHint" : "settings.account.activatingHint")}
            >
              {syncButton}
            </Row>
          ) : null}

          {pendingChange ? (
            <Row
              title={t("settings.account.pendingChangeTitle", { plan: pendingChange.plan_name })}
              description={t("settings.account.pendingChangeDate", { date: formatBillingDate(pendingChange.effective_at) ?? pendingChange.effective_at })}
            >
              <Button size="sm" variant="ghost" disabled={cancelingChange} onClick={() => void handleCancelScheduled()}>
                {cancelingChange ? t("common.loading") : t("settings.account.cancelScheduledChange")}
              </Button>
            </Row>
          ) : null}

          {paymentIssue ? (
            <Row
              title={`${paymentIssue.plan_name} · ${paymentIssueStatusLabel(paymentIssue.status)}`}
              description={paymentIssue.status === "incomplete" ? t("settings.account.paymentIssueHintIncomplete") : t("settings.account.paymentIssueHint")}
            >
              {syncButton}
              <Button size="sm" variant="primary" disabled={portalBusy} onClick={() => void openPortal()}>
                {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
              </Button>
            </Row>
          ) : null}

          {included ? (
            <Row
              title={usdExhausted ? t("settings.account.includedUsageExhausted") : t("settings.account.includedUsage", { amount: money(remainingUsd), total: money(totalUsd) })}
              description={[
                ...(usdExhausted ? [] : [t("settings.account.includedUsageLabel")]),
                ...(reservedUsd > 0 ? [t("settings.account.includedUsageReserved", { amount: money(reservedUsd) })] : []),
                ...(usdReset ? [t("settings.account.quotaResets", { time: usdReset })] : []),
              ].join(" · ")}
            >
              <div className="settings-quota-cell">
                <span className="settings-credits-amount">{t("settings.account.percentUsed", { percent: Math.round(usedPct) })}</span>
                <span
                  className={`cloud-quota-meter settings-quota-meter${usdExhausted || usedPct >= 95 ? " is-danger" : usedPct >= 80 ? " is-warning" : ""}`}
                  role="meter"
                  aria-label={t("settings.subscription")}
                  aria-valuemin={0}
                  aria-valuemax={totalUsd}
                  aria-valuenow={usedUsd + reservedUsd}
                >
                  <span style={{ width: `${usedPct}%` }} />
                </span>
              </div>
            </Row>
          ) : null}

          {extraUsd > 0 ? (
            <Row
              title={t("settings.account.extraBalance", { amount: money(extraUsd) })}
              description={[
                ...(promotionalUsd > 0 && creditUsd > 0 ? [t("settings.account.creditSplit", { promo: money(promotionalUsd), credit: money(creditUsd) })] : []),
                t(current && !suspended ? "settings.account.extraUsage" : "settings.account.extraRequiresPlan"),
              ].join(" · ")}
            />
          ) : null}

          {free3D ? (
            <Row
              title={t("settings.account.free3DQuota", { remaining: remaining3D.toFixed(remaining3D % 1 === 0 ? 0 : 1), total: total3D })}
              description={[
                t("settings.account.free3DQuotaHint"),
                ...(reset3D ? [t("settings.account.quotaResets", { time: reset3D })] : []),
              ].join(" · ")}
            >
              <div className="settings-quota-cell">
                <span className="settings-credits-amount">{t("settings.account.percentUsed", { percent: Math.round(used3DPct) })}</span>
                <span
                  className={`cloud-quota-meter settings-quota-meter${used3DPct >= 95 ? " is-danger" : used3DPct >= 80 ? " is-warning" : ""}`}
                  role="meter"
                  aria-label={t("settings.account.free3DQuotaLabel")}
                  aria-valuemin={0}
                  aria-valuemax={total3D}
                  aria-valuenow={used3D}
                >
                  <span style={{ width: `${used3DPct}%` }} />
                </span>
              </div>
            </Row>
          ) : null}

          <Row
            title={t("settings.account.ohmygameModelsLink")}
            description={t("settings.account.ohmygameModelsLinkHint")}
          >
            <Button size="sm" variant="ghost" onClick={() => navigate("/settings/providers/ohmygame")}>
              {t("settings.account.manage")}
              <ChevronRight size="xs" />
            </Button>
          </Row>
        </>
      ) : null}
    </Group>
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
  const { dashboardUrl } = useRelayStore();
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
      ) : (
        <Group title={t("settings.subscription")}>
          <Row title={t("settings.account.signedOutPlansTitle")} description={t("settings.account.signedOutPlansHint")}>
            <Button size="sm" variant="secondary" onClick={() => openPlansDialog()}>
              {t("settings.account.viewPlans")}
            </Button>
          </Row>
        </Group>
      )}
      {user ? <SubscriptionSection key={user.id} userId={user.id} /> : null}
      <GitHubPublishing />
    </>
  );
}
