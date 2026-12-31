// Settings › Account: signed-in identity (avatar + inline display-name edit),
// D1 Studio Pass membership card (tactile surface, settled + reserved quota bar, unambiguous renewal/expiry/pending switch),
// D3 Creative Suite capability breakdown (Code & planning / Art & media / 3D assets),
// unified Plans dialog triggers, sign-in methods link, and GitHub publishing account status.
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDedicatedAudioRelayModel, usdQuotas, type AccountPlan, type RelayModel } from "@omg/protocol";
import { navigate } from "../app.tsx";
import mark from "../brand/mark.svg";
import { copyText } from "../clipboard.ts";
import { engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, Check, ChevronRight, Code2, Copy, ExternalLink, Image, Pencil, RefreshCw, Spinner, User, X } from "../icons.ts";
import { isComposing } from "../keys.ts";
import { displayModelName, modelVendorLabel } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import {
  cancelPlanChange,
  classifyBillingError,
  formatBillingDate,
  formatBillingInterval,
  formatBillingReset,
  includedQuotaMeter,
  loadPublicPlans,
  money,
  openPlansDialog,
  openStripe,
  paymentIssueStatusLabel,
  reconcileAccountBilling,
  refreshAccountBilling,
  useAccountBilling,
  useGatewaySnapshot,
  useRelayStore,
  wholeMoney,
} from "../relay-store.ts";
import { Alert, Avatar, Badge, Button, IconButton, Input, Loading } from "../ui/index.ts";
import { GitHubIcon, openSignIn, renameAccount, signOut, useUser } from "./account.tsx";
import { formatMultiplier, PendingCheckoutAlert } from "./plans-dialog.tsx";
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

interface SuiteItem {
  id: string;
  name: string;
  vendor?: string;
  entitled: boolean;
  rateLabel?: string;
  health?: RelayModel["health"];
  routable?: boolean;
}

interface SuiteGroups {
  code: SuiteItem[];
  art: SuiteItem[];
  artMixed: boolean;
  threeD: SuiteItem[];
}

function classifySuiteModality(modalities: { output: string[] }, endpoints?: readonly string[], billingType?: string): "code" | "art" | "3d" {
  if (billingType === "free_daily_credits" || modalities.output.includes("3d")) return "3d";
  if (
    modalities.output.includes("image") ||
    modalities.output.includes("video") ||
    endpoints?.includes("image-generation") ||
    endpoints?.includes("video-generation") ||
    endpoints?.includes("openai-video") ||
    isDedicatedAudioRelayModel(endpoints)
  ) {
    return "art";
  }
  return "code";
}

function hasNonImageMedia(modalities: { output: string[] }, endpoints?: readonly string[]): boolean {
  return (
    modalities.output.includes("video") ||
    Boolean(endpoints?.includes("video-generation") || endpoints?.includes("openai-video")) ||
    isDedicatedAudioRelayModel(endpoints)
  );
}

/** Builds D3 Creative Suite tiles from real live gateway models (or public plans fallback). */
function buildSuiteGroups(
  gatewayModels: readonly RelayModel[] | undefined,
  plans: readonly AccountPlan[] | undefined,
  currentPlanKey?: string | null,
): SuiteGroups {
  const code: SuiteItem[] = [];
  const art: SuiteItem[] = [];
  let artMixed = false;
  const threeD: SuiteItem[] = [];

  if (gatewayModels && gatewayModels.length > 0) {
    const planNameByKey = new Map((plans ?? []).map((p) => [p.key, p.name]));
    for (const model of gatewayModels) {
      const bucket = classifySuiteModality(model.modalities, model.endpoints, model.billing_type);
      const isFree3d = model.billing_type === "free_daily_credits";
      const minUpgrade = model.upgrade_plans[0] ? (planNameByKey.get(model.upgrade_plans[0]) ?? model.upgrade_plans[0]) : undefined;
      // Exception-only multiplier: hide baseline 1× so discounts (0.8×) and premium rates (1.5×) stand out.
      const rateLabel = isFree3d
        ? model.pricing?.credits_per_request
          ? t("settings.account.suiteCreditsEach", { credits: model.pricing.credits_per_request })
          : t("settings.account.suiteFreeDaily")
        : model.entitled
          ? model.active_multiplier !== null && model.active_multiplier !== 1
            ? formatMultiplier(model.active_multiplier)
            : undefined
          : minUpgrade
            ? t("settings.account.suiteMinPlan", { plan: minUpgrade })
            : undefined;
      const item: SuiteItem = {
        id: model.id,
        name: displayModelName(model.name || model.id, { provider: "ohmygame", modelId: model.id }),
        vendor: modelVendorLabel("ohmygame", model.id, model.vendor),
        entitled: isFree3d || model.entitled,
        rateLabel,
        health: model.health,
        routable: model.routable,
      };
      if (bucket === "3d") threeD.push(item);
      else if (bucket === "art") {
        art.push(item);
        if (hasNonImageMedia(model.modalities, model.endpoints)) artMixed = true;
      } else code.push(item);
    }
    return { code, art, artMixed, threeD };
  }

  if (plans && plans.length > 0) {
    const sorted = [...plans].sort((a, b) => a.sort_order - b.sort_order || a.price - b.price);
    const seen = new Map<string, { bucket: "code" | "art" | "3d"; nonImage: boolean; item: SuiteItem }>();
    for (const plan of sorted) {
      for (const model of plan.models) {
        const isCurrent = Boolean(currentPlanKey && plan.key === currentPlanKey);
        const existing = seen.get(model.id);
        if (existing) {
          if (isCurrent) {
            existing.item.entitled = true;
            existing.item.rateLabel = model.multiplier !== 1 ? formatMultiplier(model.multiplier) : undefined;
          }
          continue;
        }
        const bucket = classifySuiteModality(model.modalities, model.endpoints);
        seen.set(model.id, {
          bucket,
          nonImage: bucket === "art" && hasNonImageMedia(model.modalities, model.endpoints),
          item: {
            id: model.id,
            name: displayModelName(model.name || model.id, { provider: "ohmygame", modelId: model.id }),
            vendor: modelVendorLabel("ohmygame", model.id, model.vendor),
            entitled: isCurrent,
            rateLabel: isCurrent ? (model.multiplier !== 1 ? formatMultiplier(model.multiplier) : undefined) : t("settings.account.suiteMinPlan", { plan: plan.name }),
            health: model.health,
            routable: model.routable,
          },
        });
      }
    }
    for (const { bucket, nonImage, item } of seen.values()) {
      if (bucket === "3d") threeD.push(item);
      else if (bucket === "art") {
        art.push(item);
        if (nonImage) artMixed = true;
      } else code.push(item);
    }
  }

  return { code, art, artMixed, threeD };
}

function CreativeSuiteGrid({
  groups,
  subscribed,
}: {
  groups: SuiteGroups;
  subscribed: boolean;
}) {
  const tiles = [
    { key: "code", icon: <Code2 size="xs" aria-hidden="true" />, title: t("settings.providerKinds.language"), items: groups.code },
    {
      key: "art",
      icon: <Image size="xs" aria-hidden="true" />,
      title: groups.artMixed ? t("settings.account.suiteArtMedia") : t("settings.providerKinds.image"),
      items: groups.art,
    },
    {
      key: "3d",
      icon: <Box size="xs" aria-hidden="true" />,
      title: t("settings.providerKinds.3d"),
      items: groups.threeD,
      badge: t("settings.ownFreeDaily"),
      badgeHint: t("settings.account.suite3dHint"),
    },
  ].filter((tile) => tile.items.length > 0);

  if (!tiles.length) return null;

  return (
    <section className="settings-suite-section" aria-label={t("settings.account.ohmygameModelsLink")}>
      <div className="settings-suite-header">
        <strong className="settings-suite-title">
          {subscribed ? t("settings.account.suiteTitleUnlocked") : t("settings.account.suiteTitlePreview")}
        </strong>
        <div className="settings-suite-links">
          <button type="button" className="settings-inline-link" onClick={() => openPlansDialog()}>
            {t("settings.account.comparePlans")}
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
          <button type="button" className="settings-inline-link" onClick={() => navigate("/settings/providers/ohmygame")}>
            {t("settings.account.manage")}
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className={`settings-suite-grid is-cols-${Math.min(3, tiles.length)}`}>
        {tiles.map((tile) => (
          <div key={tile.key} className="settings-suite-tile">
            <div className="settings-suite-tile-head">
              <span className="settings-suite-tile-label">
                {tile.icon}
                <span>{tile.title}</span>
              </span>
              {tile.badge ? (
                <span className="settings-suite-tile-pill" title={tile.badgeHint}>{tile.badge}</span>
              ) : (
                <span className="settings-suite-tile-count">{tile.items.length}</span>
              )}
            </div>
            <div className="settings-suite-tile-rows">
              {tile.items.slice(0, 5).map((item) => {
                const unhealthy = item.routable === false || item.health === "unavailable";
                const degraded = !unhealthy && item.health === "degraded";
                return (
                  <div key={item.id} className={`settings-suite-model${item.entitled ? "" : " is-locked"}`}>
                    <span className="settings-suite-model-left">
                      <span className="settings-suite-vmark">
                        <ProviderMark provider="ohmygame" model={item.id} name={item.vendor || item.name} size={13} />
                      </span>
                      <b title={item.id}>{item.name}</b>
                      {unhealthy ? (
                        <Badge tone="danger">{t("settings.healthUnavailable")}</Badge>
                      ) : degraded ? (
                        <Badge tone="warning">{t("settings.healthDegraded")}</Badge>
                      ) : null}
                    </span>
                    {item.rateLabel ? <span className="settings-suite-rate">{item.rateLabel}</span> : null}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** D1 Studio Pass + D3 Creative Suite subscription experience. */
function SubscriptionSection({ userId }: { userId: string }) {
  const store = useAccountBilling(userId);
  const gateway = useGatewaySnapshot(userId);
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
    void loadPublicPlans(false);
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

  const syncPayment = useCallback(async (checkoutId?: string) => {
    setSyncingPayment(true);
    setPortalError(undefined);
    try {
      await reconcileAccountBilling(userId, checkoutId ? { checkoutId } : {});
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

  const suiteGroups = useMemo(
    () => buildSuiteGroups(gateway?.models, store.plans?.plans, billing?.current?.plan_key),
    [billing?.current?.plan_key, gateway?.models, store.plans?.plans],
  );

  if (billingUnsupported) return null;

  const current = billing?.current ?? null;
  const isAdminGrant = current?.managed_by === "admin";
  const isPrepaid = current?.managed_by === "prepaid";
  const isStripeSub = current?.managed_by === "stripe";
  const syncFailed = billing?.fulfillment?.state === "failed";
  const activating = billing?.state === "activating" || syncFailed;
  const paymentIssue = billing?.payment_issue ?? null;
  const paused = billing?.paused ?? null;
  const pendingChange = current?.pending_change ?? null;
  const pendingCheckout = billing?.pending_checkout ?? null;
  const canRenewPrepaid = Boolean(isPrepaid && billing?.allowed_actions.includes("renew"));
  const canManageRecurring = Boolean(
    isStripeSub || paymentIssue || paused || (!current && billing?.has_billing_portal),
  );
  const suspended = billing?.account_status === "suspended";
  const canChange = !suspended && !paused && (!paymentIssue || paymentIssue.status === "incomplete");

  const syncButton = (
    <Button size="sm" variant="secondary" disabled={syncingPayment} onClick={() => void syncPayment()}>
      {syncingPayment ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
    </Button>
  );

  const renewDate = formatBillingDate(current?.period.renews_at);
  const endDate = formatBillingDate(current?.period.ends_at);
  const planDateHint = !current
    ? undefined
    : isAdminGrant
      ? endDate
        ? t("settings.account.grantedEndsOn", { date: endDate })
        : undefined
      : isPrepaid
        ? [
            ...(endDate ? [t("settings.account.prepaidExpiresOn", { date: endDate })] : []),
            ...((current.queued_cycles ?? 0) > 0
              ? [t("settings.account.prepaidQueuedCycles", { count: current.queued_cycles ?? 0 })]
              : []),
          ].join(" · ") || undefined
        : current.cancel_at_period_end || !renewDate
          ? endDate
            ? t("settings.account.endsOn", { date: endDate })
            : undefined
          : t("settings.account.renewsOn", { date: renewDate });

  const { included, promotionalUsd, creditUsd, extraUsd } = usdQuotas(quotas);
  const { totalUsd = 0, usedUsd = 0, reservedUsd = 0, remainingUsd = 0 } = included ?? {};
  const { usedPct, settledPct, reservedPct, exhausted: usdExhausted, tone: gaugeTone } = includedQuotaMeter(included, Boolean(paymentIssue));
  const usdReset = formatBillingReset(included?.resetsAt);
  const usdExpires = !usdReset && isPrepaid ? formatBillingReset(current?.period.current_cycle_ends_at ?? current?.period.ends_at) : undefined;
  const initialLoading = billingLoading && !billing && !billingError;
  const hasSubscription = Boolean(current || activating || paymentIssue || paused);
  const isPaidPass = Boolean(current && !suspended);

  const statusBadge = paymentIssue
    ? { tone: "danger" as const, label: paymentIssueStatusLabel(paymentIssue.status) }
    : paused
      ? { tone: "neutral" as const, label: t("settings.account.passEyebrowPaused") }
      : pendingChange
        ? { tone: "neutral" as const, label: t("settings.account.passEyebrowPending") }
        : isAdminGrant
          ? { tone: "neutral" as const, label: t("settings.account.grantedByOhMyGame") }
          : undefined;

  const priceSub = current && !isAdminGrant && current.price !== undefined && current.interval
    ? `${wholeMoney(current.price, billing?.currency)}/${formatBillingInterval(current.interval, current.interval_count ?? 1)}`
    : undefined;
  const subtitleParts = [priceSub, planDateHint].filter(Boolean).join(" · ");

  return (
    <div className="settings-subscription-stack">
      {billingError ? (
        <Alert
          tone="danger"
          title={t("settings.subscriptionFailed")}
          action={
            <Button size="sm" variant="secondary" disabled={manualRefreshing} onClick={() => void refreshNormally()}>
              {t("common.retry")}
            </Button>
          }
        >
          {billingError}
        </Alert>
      ) : null}
      {portalError ? <Alert tone="danger" title={portalError} /> : null}
      {portalLink ? (
        <Alert
          tone="info"
          title={t("settings.account.openManually")}
          action={
            <a className="ui-button ui-button-primary ui-button-sm" href={portalLink} target="_blank" rel="noreferrer">
              {t("settings.account.openBilling")}
              <ExternalLink size="xs" />
            </a>
          }
        />
      ) : null}
      {suspended ? <Alert tone="danger" title={t("settings.account.suspended")}>{t("settings.account.suspendedHint")}</Alert> : null}
      <PendingCheckoutAlert
        pendingCheckout={pendingCheckout}
        userId={userId}
        suspended={suspended}
        syncing={syncingPayment}
        onSync={(checkoutId) => void syncPayment(checkoutId)}
      />
      {activating && !suspended ? (
        <Alert
          tone={syncFailed ? "danger" : "info"}
          title={t(syncFailed ? "settings.account.syncFailed" : "settings.account.activatingGeneric")}
          action={syncButton}
        >
          {t(syncFailed ? "settings.account.syncFailedHint" : "settings.account.activatingHint")}
        </Alert>
      ) : null}
      {pendingChange ? (
        <Alert
          tone="info"
          title={t("settings.account.pendingChangeTitle", { plan: pendingChange.plan_name })}
          action={
            <Button size="sm" variant="secondary" disabled={cancelingChange} onClick={() => void handleCancelScheduled()}>
              {cancelingChange ? t("common.loading") : t("settings.account.cancelScheduledChange")}
            </Button>
          }
        >
          {t("settings.account.pendingChangeDate", { date: formatBillingDate(pendingChange.effective_at) ?? pendingChange.effective_at })}
        </Alert>
      ) : null}
      {paymentIssue ? (
        <Alert
          tone="danger"
          title={`${paymentIssue.plan_name} · ${paymentIssueStatusLabel(paymentIssue.status)}`}
          action={
            <div className="settings-account-group-actions">
              {syncButton}
              <Button size="sm" variant="primary" disabled={portalBusy} onClick={() => void openPortal()}>
                {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
              </Button>
            </div>
          }
        >
          {paymentIssue.status === "incomplete" ? t("settings.account.paymentIssueHintIncomplete") : t("settings.account.paymentIssueHint")}
        </Alert>
      ) : null}

      {initialLoading ? (
        <section className="studio-pass is-free">
          <span className="settings-plans-note">{t("common.loading")}</span>
        </section>
      ) : billing ? (
        <section className={`studio-pass${isPaidPass ? "" : " is-free"}`} aria-label={t("settings.subscription")}>
          {isPaidPass ? <img className="studio-pass-watermark" src={mark} alt="" aria-hidden="true" /> : null}
          <div className="studio-pass-top">
            <div className="studio-pass-identity">
              {!current && !paused && !paymentIssue ? (
                <span className="studio-pass-eyebrow">{t("settings.account.passEyebrowCurrent")}</span>
              ) : null}
              <div className="studio-pass-name">
                <strong>
                  {current
                    ? current.plan_name
                    : paused
                      ? t("settings.account.paused", { plan: paused.plan_name })
                      : paymentIssue
                        ? paymentIssue.plan_name
                        : t("settings.account.freePassTitle")}
                </strong>
                {statusBadge ? <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge> : null}
                {subtitleParts ? <span className="studio-pass-sub">{subtitleParts}</span> : null}
              </div>
              {!current && !paymentIssue && !activating ? (
                <p className="studio-pass-desc">
                  {paused ? t("settings.account.pausedHint") : t("settings.account.notSubscribedHint")}
                </p>
              ) : null}
            </div>
            <div className="studio-pass-actions">
              {hasSubscription ? (
                <IconButton size="sm" label={t("common.refresh")} disabled={manualRefreshing} onClick={() => void refreshNormally()}>
                  <RefreshCw size="sm" className={manualRefreshing ? "spin" : undefined} />
                </IconButton>
              ) : null}
              {canRenewPrepaid && current ? (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => openPlansDialog({ initialCheckout: { planKey: current.plan_key, intent: "renew" } })}
                >
                  {t("settings.account.renewPlan")}
                </Button>
              ) : null}
              {canManageRecurring && !paymentIssue ? (
                <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
                  {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                  {!portalBusy ? <ExternalLink size="xs" aria-hidden="true" /> : null}
                </Button>
              ) : null}
              {canChange ? (
                <Button
                  size="sm"
                  variant={hasSubscription ? "secondary" : "primary"}
                  onClick={() => openPlansDialog()}
                >
                  {current && !isAdminGrant ? t("settings.account.changePlan") : t("settings.account.viewPlans")}
                </Button>
              ) : null}
            </div>
          </div>

          {included && !paymentIssue && !suspended ? (
            <div className="studio-pass-quota">
              <div className="studio-pass-balance-col">
                <span className="studio-pass-quota-label">{t("settings.account.passRemainingLabel")}</span>
                <div className="studio-pass-balance">
                  <strong>{usdExhausted ? money(0) : money(remainingUsd)}</strong>
                  <span>/ {wholeMoney(totalUsd)}</span>
                </div>
              </div>
              <div className="studio-pass-stats">
                <span>
                  {t("settings.account.percentUsed", { percent: Math.round(usedPct) })}
                  {reservedUsd > 0 ? ` · ${t("settings.account.includedUsageReserved", { amount: money(reservedUsd) })}` : ""}
                </span>
                {usdReset ? (
                  <span className="studio-pass-reset">{t("settings.account.quotaResets", { time: usdReset })}</span>
                ) : usdExpires ? (
                  <span className="studio-pass-reset">{t("settings.account.quotaExpires", { time: usdExpires })}</span>
                ) : null}
              </div>
              <div
                className={`studio-pass-gauge${gaugeTone}`}
                role="meter"
                aria-label={t("settings.subscription")}
                aria-valuemin={0}
                aria-valuemax={totalUsd}
                aria-valuenow={usedUsd + reservedUsd}
              >
                <span className="is-used" style={{ width: `${settledPct}%` }} />
                {reservedPct > 0 ? <span className="is-reserved" style={{ width: `${reservedPct}%` }} /> : null}
              </div>
            </div>
          ) : null}

          {extraUsd > 0 ? (
            <div className="studio-pass-foot">
              <strong>{t("settings.account.extraBalance", { amount: money(extraUsd) })}</strong>
              <span>
                {[
                  ...(promotionalUsd > 0 && creditUsd > 0
                    ? [t("settings.account.creditSplit", { promo: money(promotionalUsd), credit: money(creditUsd) })]
                    : []),
                  t(current && !suspended ? "settings.account.extraUsage" : "settings.account.extraRequiresPlan"),
                ].join(" · ")}
              </span>
            </div>
          ) : null}
        </section>
      ) : null}

      <CreativeSuiteGrid
        groups={suiteGroups}
        subscribed={Boolean(current && !suspended && !paymentIssue)}
      />
    </div>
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

/** Who is signed in, their display name, Studio Pass + Creative Suite, sign-in methods, and GitHub publishing account. */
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
        <SubscriptionSection key={user.id} userId={user.id} />
      ) : (
        <section className="studio-pass is-free" aria-label={t("settings.subscription")}>
          <div className="studio-pass-top">
            <div className="studio-pass-identity">
              <span className="studio-pass-eyebrow">{t("settings.account.passEyebrowFree")}</span>
              <div className="studio-pass-name">
                <strong>{t("settings.account.signedOutPlansTitle")}</strong>
              </div>
              <p className="studio-pass-desc">{t("settings.account.signedOutPlansHint")}</p>
            </div>
            <div className="studio-pass-actions">
              <Button size="sm" variant="secondary" onClick={() => openPlansDialog()}>
                {t("settings.account.viewPlans")}
              </Button>
            </div>
          </div>
        </section>
      )}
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
      <GitHubPublishing />
    </>
  );
}
