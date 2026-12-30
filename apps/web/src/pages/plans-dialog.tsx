// Shared subscription plans view used in two places:
// 1. `<AccountPlansPage />` inside Settings › Account (`/settings/account/plans`) — zero extra top-level Settings nav item.
// 2. `<PlansDialogHost />` mounted once at root (`app.tsx`) for in-context triggers (Providers, Chat TurnError, Canvas, Onboarding).
// Features:
// - Works for signed-out and signed-in users
// - 4-column pricing grid (Free + paid tiers) with single featured/next-upgrade primary CTA
// - Dynamic creative-output highlights computed honestly from published model pricing (images, audio, video)
// - Expandable full model & multiplier comparison matrix for power users
// - Native Upgrade (immediate full-cycle reset keeping extra credit) & Downgrade (next cycle) preview confirmation flow
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isDedicatedAudioRelayModel, type AccountPlan, type AccountPlanModel, type PlanChangePreview } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { engine, isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowLeft, ChevronDown, ChevronRight, ExternalLink, SlidersHorizontal, Spinner } from "../icons.ts";
import { displayModelName } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import {
  applyPlanChange,
  type BillingNotice,
  cancelPlanChange,
  classifyBillingError,
  closePlansDialog,
  formatBillingDate,
  formatBillingInterval,
  isQuoteMismatchError,
  loadPublicPlans,
  openStripe,
  paymentIssueStatusLabel,
  previewPlanChange,
  reconcileAccountBilling,
  refreshAccountBilling,
  useRelayStore,
  wholeMoney,
} from "../relay-store.ts";
import { Alert, Badge, Button, Dialog, Loading } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";

function tierTagline(plan: AccountPlan, tierIndex: number, total: number): string {
  if (plan.tagline) return plan.tagline;
  if (plan.subtitle) return plan.subtitle;
  if (tierIndex === 0) return t("settings.account.planTierEveryday");
  return tierIndex === total - 1 ? t("settings.account.planTierAllDay") : t("settings.account.planTierBigger");
}

export function formatMultiplier(multiplier: number): string {
  const formatted = Number.isInteger(multiplier) ? String(multiplier) : multiplier.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${formatted}×`;
}

/** Rounds an estimated creative capacity down to a clean, honest headline number (e.g. 750, 2,500, 6,600). */
function roundFriendly(value: number): number {
  if (value >= 10_000) return Math.floor(value / 500) * 500;
  if (value >= 1_000) return Math.floor(value / 100) * 100;
  if (value >= 100) return Math.floor(value / 10) * 10;
  if (value >= 20) return Math.floor(value / 5) * 5;
  return Math.max(1, Math.floor(value));
}

/** Computes honest, dynamic creative-output bullets directly from plan quota and published model prices. */
function planCreativeBullets(plan: AccountPlan): string[] {
  const bullets: string[] = [];
  if (plan.quota_usd > 0) {
    bullets.push(t("settings.account.planQuota", { amount: wholeMoney(plan.quota_usd) }));
    let minImageCost: number | undefined;
    let minAudioCost: number | undefined;
    let minVideoCost: number | undefined;

    for (const model of plan.models) {
      const p = model.pricing;
      if (!p || model.multiplier <= 0) continue;
      if (model.modalities.output.includes("image") && p.per_request_usd && p.per_request_usd > 0) {
        const eff = p.per_request_usd * model.multiplier;
        if (minImageCost === undefined || eff < minImageCost) minImageCost = eff;
      }
      if (isDedicatedAudioRelayModel(model.endpoints) && p.per_minute_usd && p.per_minute_usd > 0) {
        const eff = p.per_minute_usd * model.multiplier;
        if (minAudioCost === undefined || eff < minAudioCost) minAudioCost = eff;
      }
      if (model.modalities.output.includes("video") && p.per_request_usd && p.per_request_usd > 0) {
        const eff = p.per_request_usd * model.multiplier;
        if (minVideoCost === undefined || eff < minVideoCost) minVideoCost = eff;
      }
    }

    if (minImageCost) {
      bullets.push(t("settings.account.planOutputImages", { count: roundFriendly(plan.quota_usd / minImageCost).toLocaleString() }));
    }
    if (minAudioCost) {
      bullets.push(t("settings.account.planOutputAudio", { count: roundFriendly(plan.quota_usd / minAudioCost).toLocaleString() }));
    }
    if (minVideoCost) {
      bullets.push(t("settings.account.planOutputVideo", { count: roundFriendly(plan.quota_usd / minVideoCost).toLocaleString() }));
    }
  }

  if (plan.models.length > 0) {
    bullets.push(t("settings.account.planCloudModelsBullet"));
  }
  if ((plan.cloud_3d_daily_credits ?? 0) > 0) {
    bullets.push(t("settings.account.planDaily3dBullet"));
  }
  bullets.push(t("settings.account.planFlexibleCancelBullet"));
  return bullets;
}

/** Merges consecutive tiers that have identical `(id, multiplier)` model lists so the comparison table stays compact. */
interface MatrixColumn {
  label: string;
  planKeys: string[];
  models: Map<string, number>;
}

function buildComparisonMatrix(tiers: readonly AccountPlan[]): { columns: MatrixColumn[]; rows: { id: string; name: string; vendor: string; health?: AccountPlanModel["health"]; routable?: boolean }[] } {
  const columns: MatrixColumn[] = [];
  const rowMap = new Map<string, { id: string; name: string; vendor: string; health?: AccountPlanModel["health"]; routable?: boolean }>();

  const signature = (plan: AccountPlan) =>
    plan.models
      .map((model) => `${model.id}:${model.multiplier}`)
      .sort()
      .join("|");

  for (const plan of tiers) {
    for (const model of plan.models) {
      if (!rowMap.has(model.id)) {
        rowMap.set(model.id, {
          id: model.id,
          name: displayModelName(model.name || model.id, { provider: "ohmygame", modelId: model.id }),
          vendor: model.vendor,
          health: model.health,
          routable: model.routable,
        });
      }
    }
    const sig = signature(plan);
    const prev = columns.at(-1);
    const prevSig = prev
      ? [...prev.models.entries()]
          .map(([id, mult]) => `${id}:${mult}`)
          .sort()
          .join("|")
      : undefined;
    if (prev && prevSig === sig) {
      prev.label = `${prev.label} / ${plan.name}`;
      prev.planKeys.push(plan.key);
    } else {
      columns.push({
        label: plan.name,
        planKeys: [plan.key],
        models: new Map(plan.models.map((m) => [m.id, m.multiplier])),
      });
    }
  }

  return { columns, rows: [...rowMap.values()] };
}

/** What a plan change costs and gives, a fact a row. */
function changeFacts(preview: PlanChangePreview, target: AccountPlan | undefined): [string, string][] {
  const upgrade = preview.kind === "upgrade";
  return [
    [t("settings.account.planFactChargedNow"), wholeMoney(preview.immediate_charge_minor / 100, preview.currency)],
    ...(target && !upgrade ? [[t("settings.account.planFactPrice"), `${wholeMoney(target.price, target.currency)} / ${formatBillingInterval(target.interval, target.interval_count)}`] as [string, string]] : []),
    [t("settings.account.planFactUsage"), wholeMoney(preview.new_quota_usd)],
    [t("settings.account.planFactStarts"), upgrade ? t("settings.account.planFactNow") : (formatBillingDate(preview.effective_at) ?? preview.effective_at)],
  ];
}

export function PlansDialogHost() {
  const store = useRelayStore();
  const user = useUser();
  if (!store.plansDialog.open) return null;
  return <PlansDialog key={user?.id} store={store} user={user} />;
}

/** Full-width Plans sub-page inside Settings › Account (`/settings/account/plans`). */
export function AccountPlansPage() {
  const store = useRelayStore();
  const user = useUser();
  return <PlansSurface key={user?.id} mode="page" store={store} user={user} />;
}

function PlansDialog({ store, user }: { store: ReturnType<typeof useRelayStore>; user: ReturnType<typeof useUser> }) {
  return (
    <PlansSurface
      mode="dialog"
      store={store}
      user={user}
      highlightModel={store.plansDialog.highlightModel}
      onClose={closePlansDialog}
    />
  );
}

function PlansSurface({
  mode,
  store,
  user,
  highlightModel,
  onClose,
}: {
  mode: "dialog" | "page";
  store: ReturnType<typeof useRelayStore>;
  user: ReturnType<typeof useUser>;
  highlightModel?: string;
  onClose?: () => void;
}) {
  const previewRequest = useRef(0);
  useLayoutEffect(() => () => { previewRequest.current++; }, []);

  const [checkingOut, setCheckingOut] = useState<string>();
  const [checkoutNotice, setCheckoutNotice] = useState<BillingNotice>();
  const [checkoutLink, setCheckoutLink] = useState<string>();
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [portalLink, setPortalLink] = useState<string>();
  const [syncing, setSyncing] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(Boolean(highlightModel));

  // Plan change (upgrade/downgrade) preview confirmation state.
  const [previewingKey, setPreviewingKey] = useState<string>();
  const [preview, setPreview] = useState<PlanChangePreview>();
  const [applyingChange, setApplyingChange] = useState(false);
  const [cancelingChange, setCancelingChange] = useState(false);

  useEffect(() => {
    void loadPublicPlans(false);
    if (user?.id) {
      void refreshAccountBilling(user.id, { silent: Boolean(store.billing) });
    }
    if (highlightModel) setMatrixOpen(true);
  }, [highlightModel, user?.id]);

  const billing = user && store.userId === user.id ? store.billing : undefined;
  const current = billing?.current ?? null;
  const granted = current?.managed_by === "admin";
  const paymentIssue = billing?.payment_issue ?? null;
  const paused = billing?.paused ?? null;
  const suspended = billing?.account_status === "suspended";
  const syncFailed = billing?.fulfillment?.state === "failed";
  const activating = billing?.state === "activating" || syncFailed;
  const pendingChange = current?.pending_change ?? null;

  const tiers = useMemo(
    () => (store.plans?.plans ? [...store.plans.plans].sort((a, b) => a.sort_order - b.sort_order || a.price - b.price) : []),
    [store.plans?.plans],
  );
  const matrix = useMemo(() => buildComparisonMatrix(tiers), [tiers]);
  const freeHas3d = Boolean(
    (store.plans?.freeTier?.cloud_3d_daily_credits ?? 0) > 0 || store.gateway?.models?.some((m) => m.billing_type === "free_daily_credits"),
  );
  const freeCurrency = tiers[0]?.currency ?? billing?.currency ?? "USD";

  const blockingIssueKey = paymentIssue && paymentIssue.status !== "incomplete" ? paymentIssue.plan_key : undefined;
  const currentPlanKey = current?.plan_key ?? blockingIssueKey ?? paused?.plan_key;
  const subscribed = Boolean(currentPlanKey);
  const freeCurrent = Boolean(user && !store.billingLoading && billing && !subscribed && !activating);

  const canUpgrade = Boolean(billing?.allowed_actions.includes("upgrade"));
  const canDowngrade = Boolean(billing?.allowed_actions.includes("downgrade"));
  const currentPrice = current?.price ?? (current?.price_minor !== undefined ? current.price_minor / 100 : undefined);

  // Pick a single featured/primary tier across the view so competing buttons never fight for attention.
  const featuredPlanKey = useMemo(() => {
    if (!tiers.length) return undefined;
    if (paymentIssue && blockingIssueKey) return blockingIssueKey;
    if (pendingChange || suspended || paused || activating) return undefined;
    if (!subscribed) {
      return tiers.find((p) => p.badge)?.key ?? tiers[Math.min(1, tiers.length - 1)]?.key;
    }
    if (current && !granted && canUpgrade && currentPrice !== undefined) {
      const nextHigher = tiers.find(
        (p) =>
          p.available
          && p.currency === billing?.currency
          && current.interval === p.interval
          && (current.interval_count ?? 1) === p.interval_count
          && p.price > currentPrice,
      );
      return nextHigher?.key;
    }
    return undefined;
  }, [activating, billing?.currency, blockingIssueKey, canUpgrade, current, currentPrice, granted, paused, paymentIssue, pendingChange, subscribed, suspended, tiers]);

  const handleSyncPayment = async () => {
    if (!user?.id) return;
    setSyncing(true);
    try {
      await reconcileAccountBilling(user.id);
    } finally {
      setSyncing(false);
    }
  };

  const handleOpenPortal = async () => {
    if (!user) return;
    setPortalBusy(true);
    setPortalError(undefined);
    setPortalLink(undefined);
    try {
      const data = (await engine.run("account_billing", { browser: isLocal() })).data as { url?: string; opened: boolean };
      setPortalLink(openStripe(user.id, data));
    } catch (cause) {
      setPortalError(classifyBillingError(cause).text);
    } finally {
      setPortalBusy(false);
    }
  };

  const handleCheckout = async (planKey: string) => {
    if (!user) {
      onClose?.();
      openSignIn();
      return;
    }
    const request = previewRequest.current;
    setCheckingOut(planKey);
    setCheckoutNotice(undefined);
    setCheckoutLink(undefined);
    try {
      const data = (await engine.run("account_checkout", { plan: planKey, browser: isLocal() })).data as { url?: string; opened: boolean };
      setCheckoutLink(openStripe(user.id, data));
    } catch (cause) {
      if (request !== previewRequest.current) return;
      const classified = classifyBillingError(cause);
      setCheckoutNotice(classified);
      if (classified.shouldRefresh && user.id) void refreshAccountBilling(user.id, { refresh: true });
    } finally {
      setCheckingOut(undefined);
    }
  };

  const handlePreviewChange = async (planKey: string, requote = false) => {
    const request = ++previewRequest.current;
    setPreviewingKey(planKey);
    setCheckoutNotice(undefined);
    try {
      const next = await previewPlanChange(planKey);
      if (request !== previewRequest.current) return;
      setPreview(next);
      if (requote) setCheckoutNotice({ tone: "info", text: t("settings.account.planQuoteRefreshed") });
    } catch (cause) {
      if (request === previewRequest.current) setCheckoutNotice(classifyBillingError(cause));
    } finally {
      if (request === previewRequest.current) setPreviewingKey(undefined);
    }
  };

  const handleConfirmChange = async () => {
    if (!preview || !user) return;
    const request = previewRequest.current;
    setApplyingChange(true);
    setCheckoutNotice(undefined);
    try {
      await applyPlanChange(preview.target_plan_key, preview.quote_token);
      setPreview(undefined);
    } catch (cause) {
      if (request !== previewRequest.current) return;
      if (isQuoteMismatchError(cause)) {
        await handlePreviewChange(preview.target_plan_key, true);
      } else {
        const notice = classifyBillingError(cause);
        setCheckoutNotice(notice);
        if (notice.shouldRefresh) void refreshAccountBilling(user.id, { refresh: true });
      }
    } finally {
      setApplyingChange(false);
    }
  };

  const handleCancelScheduled = async () => {
    setCancelingChange(true);
    setCheckoutNotice(undefined);
    try {
      await cancelPlanChange();
    } catch (cause) {
      setCheckoutNotice(classifyBillingError(cause));
    } finally {
      setCancelingChange(false);
    }
  };

  const notice: BillingNotice | undefined = syncFailed
    ? { tone: "danger", text: t("settings.account.syncFailed"), action: "sync" }
    : checkoutNotice ?? (activating ? { tone: "info", text: t("settings.account.activatingGeneric"), action: "sync" } : undefined);

  const previewFooter = preview ? (
    <div className="settings-plan-preview-actions">
      <Button variant="ghost" disabled={applyingChange} onClick={() => setPreview(undefined)}>
        {t("common.back")}
      </Button>
      <Button variant="primary" disabled={applyingChange} icon={applyingChange ? <Spinner size="xs" /> : undefined} onClick={() => void handleConfirmChange()}>
        {applyingChange
          ? t("settings.account.planApplyingChange")
          : t(preview.kind === "upgrade" ? "settings.account.planConfirmUpgrade" : "settings.account.planConfirmDowngrade", {
              amount: wholeMoney(preview.immediate_charge_minor / 100, preview.currency),
            })}
      </Button>
    </div>
  ) : null;

  const content = (
    <div className="settings-plans-body">
      {notice ? (
        <Alert
          tone={notice.tone}
          title={notice.text}
          action={
            notice.action === "sync" ? (
              <Button size="sm" variant="secondary" disabled={syncing} onClick={() => void handleSyncPayment()}>
                {syncing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
              </Button>
            ) : notice.action === "portal" ? (
              <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void handleOpenPortal()}>
                {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
              </Button>
            ) : undefined
          }
        >
          {syncFailed ? t("settings.account.syncFailedHint") : activating && !checkoutNotice ? t("settings.account.activatingHint") : null}
        </Alert>
      ) : null}
      {portalError ? <Alert tone="danger" title={portalError} /> : null}
      {checkoutLink ? (
        <Alert
          tone="info"
          title={t("settings.account.openManually")}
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
          title={t("settings.account.openManually")}
          action={
            <a className="ui-button ui-button-primary ui-button-sm" href={portalLink} target="_blank" rel="noreferrer">
              {t("settings.account.openBilling")}
              <ExternalLink size="xs" />
            </a>
          }
        />
      ) : null}

      {preview ? (
        <div className="settings-plan-change-confirm">
          <dl className="settings-plan-change-facts">
            {changeFacts(preview, tiers.find((plan) => plan.key === preview.target_plan_key)).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="settings-plans-note">
            {preview.kind === "upgrade"
              ? t("settings.account.planUpgradeNote", { plan: current?.plan_name ?? "" })
              : t("settings.account.planDowngradeNote", { plan: current?.plan_name ?? "" })}
          </p>
          {mode === "page" ? previewFooter : null}
        </div>
      ) : (
        <>
          {store.billingError && user ? (
            <Alert
              tone="danger"
              title={t("settings.subscriptionFailed")}
              action={
                <Button size="sm" variant="secondary" disabled={store.billingLoading} onClick={() => void refreshAccountBilling(user.id, { refresh: true })}>
                  {t("common.retry")}
                </Button>
              }
            >
              {store.billingError}
            </Alert>
          ) : null}
          {store.plansError ? (
            <Alert
              tone="danger"
              title={store.plansError}
              action={
                <Button size="sm" variant="secondary" onClick={() => void loadPublicPlans(true)}>
                  {t("common.retry")}
                </Button>
              }
            />
          ) : null}
          {paymentIssue ? (
            <Alert
              tone="danger"
              title={paymentIssueStatusLabel(paymentIssue.status)}
              action={
                <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void handleOpenPortal()}>
                  {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                </Button>
              }
            >
              {paymentIssue.status === "incomplete" ? t("settings.account.paymentIssueHintIncomplete") : t("settings.account.paymentIssueHint")}
            </Alert>
          ) : null}
          {pendingChange ? (
            <Alert
              tone="info"
              title={t("settings.account.pendingChangeBanner", {
                plan: pendingChange.plan_name,
                date: formatBillingDate(pendingChange.effective_at) ?? pendingChange.effective_at,
              })}
              action={
                <Button size="sm" variant="primary" disabled={cancelingChange} onClick={() => void handleCancelScheduled()}>
                  {cancelingChange ? t("common.loading") : t("settings.account.cancelScheduledChange")}
                </Button>
              }
            />
          ) : null}
          {granted ? (
            <Alert
              tone="info"
              title={current.period.ends_at
                ? t("settings.account.planGrantedUntil", { plan: current.plan_name, date: formatBillingDate(current.period.ends_at) ?? current.period.ends_at })
                : t("settings.account.planGranted", { plan: current.plan_name })}
            />
          ) : null}
          {suspended ? <Alert tone="danger" title={t("settings.account.suspended")}>{t("settings.account.suspendedHint")}</Alert> : null}
          {paused && !current ? (
            <Alert
              tone="info"
              title={t("settings.account.paused", { plan: paused.plan_name })}
              action={
                <Button size="sm" variant="secondary" disabled={portalBusy} onClick={() => void handleOpenPortal()}>
                  {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                </Button>
              }
            >
              {t("settings.account.pausedHint")}
            </Alert>
          ) : null}

          {!store.plans ? (
            store.plansError ? null : <Loading />
          ) : (
            <>
              <div className="settings-plans-grid">
                <article className={`settings-plan-card is-free${freeCurrent ? " is-current" : ""}`} aria-current={freeCurrent || undefined}>
                  <header className="settings-plan-head">
                    <div className="settings-plan-head-row">
                      <strong className="settings-plan-name">{t("settings.account.planFree")}</strong>
                      {freeCurrent ? <Badge tone="neutral">{t("settings.account.planCurrent")}</Badge> : null}
                    </div>
                    <p className="settings-plan-tagline">{t("settings.account.planFreeTagline")}</p>
                  </header>

                  <p className="settings-plan-price">
                    <span className="settings-plan-amount">{wholeMoney(0, freeCurrency)}</span>
                    <span className="settings-plan-interval">/ {t("settings.account.planUnitForever")}</span>
                  </p>

                  <ul className="settings-plan-features">
                    <li>{t("settings.account.planFreeApp")}</li>
                    <li>{t("settings.account.planFreeByok")}</li>
                    {freeHas3d ? <li>{t("settings.account.planDaily3dBullet")}</li> : null}
                    <li>{t("settings.account.planFreeUnlimitedLocal")}</li>
                  </ul>

                  <div className="settings-plan-action">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<SlidersHorizontal size="xs" />}
                      onClick={() => {
                        onClose?.();
                        navigate("/settings/providers");
                      }}
                    >
                      {t("settings.account.planFreeConfigure")}
                    </Button>
                  </div>
                </article>

                {tiers.map((plan, index) => {
                  const isCurrent = plan.key === currentPlanKey;
                  const isFeatured = plan.key === featuredPlanKey && !isCurrent;
                  const isScheduledTarget = pendingChange?.plan_key === plan.key;
                  const busy = checkingOut === plan.key || previewingKey === plan.key;
                  const billed = isCurrent && current && !granted && currentPrice !== undefined;
                  const interval = billed ? formatBillingInterval(current.interval, current.interval_count) : formatBillingInterval(plan.interval, plan.interval_count);
                  const comparable = current && !granted && plan.currency === billing?.currency
                    && current.interval === plan.interval && (current.interval_count ?? 1) === plan.interval_count;
                  const isHigher = comparable && currentPrice !== undefined && plan.price > currentPrice;
                  const isLower = comparable && currentPrice !== undefined && plan.price < currentPrice;
                  const includesHighlight = Boolean(highlightModel && plan.models.some((m) => m.id === highlightModel));
                  const bullets = planCreativeBullets(plan);

                  return (
                    <article
                      key={plan.key}
                      className={`settings-plan-card${isCurrent ? " is-current" : ""}${isFeatured ? " is-featured" : ""}${includesHighlight ? " is-highlighted" : ""}`}
                      aria-current={isCurrent || undefined}
                    >
                      <header className="settings-plan-head">
                        <div className="settings-plan-head-row">
                          <strong className="settings-plan-name">{plan.name}</strong>
                          {isCurrent && current ? (
                            <Badge tone="neutral">{t("settings.account.planCurrent")}</Badge>
                          ) : includesHighlight ? (
                            <Badge tone="ink">{t("settings.account.planIncludesModel")}</Badge>
                          ) : plan.badge ? (
                            <Badge tone={isFeatured ? "ink" : "neutral"}>{plan.badge}</Badge>
                          ) : null}
                        </div>
                        <p className="settings-plan-tagline">{tierTagline(plan, index, tiers.length)}</p>
                      </header>

                      <p className="settings-plan-price">
                        <span className="settings-plan-amount">{billed ? wholeMoney(currentPrice, billing?.currency) : wholeMoney(plan.price, plan.currency)}</span>
                        <span className="settings-plan-interval">/ {interval}</span>
                      </p>

                      <ul className="settings-plan-features">
                        {bullets.map((bullet) => (
                          <li key={bullet}>{bullet}</li>
                        ))}
                      </ul>

                      <div className="settings-plan-action">
                        {!user ? (
                          <Button size="sm" variant={isFeatured ? "primary" : "secondary"} disabled={!plan.available} onClick={() => void handleCheckout(plan.key)}>
                            {!plan.available ? t("settings.account.planUnavailable") : t("settings.account.planSignInToSubscribe")}
                          </Button>
                        ) : isCurrent && granted ? (
                          <p className="settings-plan-status">{t("settings.account.grantedByOhMyGame")}</p>
                        ) : isCurrent ? (
                          <Button
                            size="sm"
                            variant={paymentIssue && blockingIssueKey === plan.key ? "primary" : "secondary"}
                            disabled={portalBusy || Boolean(checkingOut)}
                            onClick={() => void handleOpenPortal()}
                          >
                            {portalBusy ? t("settings.account.openingPortal") : t("settings.account.manageBilling")}
                            {!portalBusy ? <ExternalLink size="xs" aria-hidden="true" /> : null}
                          </Button>
                        ) : isScheduledTarget ? (
                          <p className="settings-plan-status">{t("settings.account.planScheduled")}</p>
                        ) : isHigher && canUpgrade ? (
                          <Button
                            size="sm"
                            variant={isFeatured ? "primary" : "secondary"}
                            disabled={!plan.available || Boolean(previewingKey)}
                            icon={busy ? <Spinner size="xs" /> : undefined}
                            onClick={() => void handlePreviewChange(plan.key)}
                          >
                            {t("settings.account.planUpgrade", { plan: plan.name })}
                          </Button>
                        ) : isLower && canDowngrade ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!plan.available || Boolean(previewingKey)}
                            icon={busy ? <Spinner size="xs" /> : undefined}
                            onClick={() => void handlePreviewChange(plan.key)}
                          >
                            {t("settings.account.planDowngrade", { plan: plan.name })}
                          </Button>
                        ) : subscribed && !comparable ? (
                          <p className="settings-plan-status">{t("settings.account.planUnavailable")}</p>
                        ) : subscribed ? (
                          <Button size="sm" variant="secondary" disabled>
                            {t(isLower ? "settings.account.planDowngrade" : "settings.account.planUpgrade", { plan: plan.name })}
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant={isFeatured ? "primary" : "secondary"}
                            disabled={suspended || activating || !billing?.allowed_actions.includes("subscribe") || store.billingLoading || syncing || Boolean(store.billingError) || !plan.available || Boolean(checkingOut)}
                            icon={busy ? <Spinner size="xs" /> : undefined}
                            onClick={() => void handleCheckout(plan.key)}
                          >
                            {store.billingLoading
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

              {matrix.rows.length > 0 ? (
                <div className="settings-plans-matrix-wrap">
                  <button
                    type="button"
                    className="settings-plans-matrix-toggle"
                    aria-expanded={matrixOpen}
                    onClick={() => setMatrixOpen((prev) => !prev)}
                  >
                    {matrixOpen ? <ChevronDown size="xs" aria-hidden="true" /> : <ChevronRight size="xs" aria-hidden="true" />}
                    <span>{t("settings.account.compareModels")}</span>
                  </button>
                  {matrixOpen ? (
                    <div className="settings-plans-matrix-scroll">
                      <table className="settings-plans-matrix">
                        <thead>
                          <tr>
                            <th>{t("settings.account.matrixModel")}</th>
                            {matrix.columns.map((col) => (
                              <th key={col.label}>{col.label}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {matrix.rows.map((row) => {
                            const highlighted = highlightModel === row.id;
                            const unhealthy = row.routable === false || row.health === "unavailable";
                            const degraded = !unhealthy && row.health === "degraded";
                            return (
                              <tr key={row.id} className={highlighted ? "is-highlighted" : undefined}>
                                <td>
                                  <span className="settings-plans-matrix-model">
                                    <ProviderMark provider="ohmygame" model={row.id} name={row.vendor || row.name} size={14} />
                                    <span className="settings-plans-matrix-name">{row.name}</span>
                                    {row.vendor ? <span className="settings-plans-matrix-vendor">{row.vendor}</span> : null}
                                    {unhealthy ? (
                                      <Badge tone="danger">{t("settings.healthUnavailable")}</Badge>
                                    ) : degraded ? (
                                      <Badge tone="warning">{t("settings.healthDegraded")}</Badge>
                                    ) : null}
                                  </span>
                                </td>
                                {matrix.columns.map((col) => {
                                  const mult = col.models.get(row.id);
                                  return (
                                    <td key={col.label}>
                                      {mult !== undefined ? formatMultiplier(mult) : "—"}
                                    </td>
                                  );
                                })}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!tiers.length ? <p className="settings-plans-note">{t("settings.account.plansEmpty")}</p> : null}
              {tiers.length && !subscribed ? <p className="settings-plans-note">{t("settings.account.planCancelAnytime")}</p> : null}
            </>
          )}
        </>
      )}
    </div>
  );

  if (mode === "page") {
    return (
      <div className="settings-plans-page">
        <div className="settings-plans-page-head">
          <button type="button" className="settings-subpage-back" onClick={() => navigate("/settings/account")}>
            <ArrowLeft size="sm" aria-hidden="true" />
            <span>{t("settings.account.plansBackToAccount")}</span>
          </button>
          <a className="ui-button ui-button-ghost ui-button-sm" href={store.plansUrl} target="_blank" rel="noreferrer">
            {t("settings.account.planOpenDashboard")}
            <ExternalLink size="xs" />
          </a>
        </div>
        <header className="settings-plans-page-title">
          <h1>
            {preview
              ? t(preview.kind === "upgrade" ? "settings.account.planUpgradeTitle" : "settings.account.planDowngradeTitle", { plan: preview.target_plan_name })
              : t("settings.account.plansTitle")}
          </h1>
        </header>
        {content}
      </div>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose ?? closePlansDialog}
      title={preview ? t(preview.kind === "upgrade" ? "settings.account.planUpgradeTitle" : "settings.account.planDowngradeTitle", { plan: preview.target_plan_name }) : t("settings.account.plansTitle")}
      size={preview ? "sm" : "lg"}
      className={preview ? undefined : "settings-plans-dialog"}
      footer={preview ? (
        previewFooter
      ) : (
        <a className="ui-button ui-button-ghost ui-button-sm" href={store.plansUrl} target="_blank" rel="noreferrer">
          {t("settings.account.planOpenDashboard")}
          <ExternalLink size="xs" />
        </a>
      )}
    >
      {content}
    </Dialog>
  );
}
