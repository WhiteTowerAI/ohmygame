// Global `<PlansDialogHost />` mounted once at root (`app.tsx`), opened via `openPlansDialog({ highlightModel? })`
// from every entry point (Settings › Account, signed-out Account, Providers › OhMyGame, Chat TurnError, Canvas, Onboarding).
// Features:
// - Works for signed-out and signed-in users
// - 4-column pricing grid (Free + paid tiers) with single featured/next-upgrade primary CTA
// - Dynamic creative-output highlights computed honestly from published model pricing (images, audio, video)
// - Expandable full model & multiplier comparison matrix for power users
// - Native Upgrade (immediate full-cycle reset keeping extra credit) & Downgrade (next cycle) preview confirmation flow
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isDedicatedAudioRelayModel,
  type AccountPlan,
  type AccountPlanModel,
  type BillingMode,
  type CheckoutIntent,
  type CheckoutPreview,
  type PaymentMethod,
  type PendingCheckout,
  type PlanChangePreview,
} from "@omg/protocol";
import { navigate } from "../app.tsx";
import { engine, isLocal } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { ChevronDown, ChevronRight, CreditCard, ExternalLink, SlidersHorizontal, Spinner } from "../icons.ts";
import { displayModelName, modelVendorLabel } from "../providers/icons.ts";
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
  paymentMethodLabel,
  previewCheckout,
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

/** Rounds an estimated creative capacity down to a clean, honest headline number (e.g. 750, 2,500, 6,600); returns 0 if below 1. */
function roundFriendly(value: number): number {
  if (value < 1) return 0;
  if (value >= 10_000) return Math.floor(value / 500) * 500;
  if (value >= 1_000) return Math.floor(value / 100) * 100;
  if (value >= 100) return Math.floor(value / 10) * 10;
  if (value >= 20) return Math.floor(value / 5) * 5;
  return Math.floor(value);
}

/** Computes honest, dynamic creative-output bullets directly from plan quota and published model prices. */
function planCreativeBullets(plan: AccountPlan): string[] {
  const bullets: string[] = [];
  if (plan.quota_usd > 0) {
    const monthly = plan.interval === "month" && (plan.interval_count ?? 1) === 1;
    bullets.push(
      monthly
        ? t("settings.account.planQuota", { amount: wholeMoney(plan.quota_usd) })
        : t("settings.account.planQuotaInterval", {
            amount: wholeMoney(plan.quota_usd),
            interval: formatBillingInterval(plan.interval, plan.interval_count),
          }),
    );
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

    const imageCount = minImageCost ? roundFriendly(plan.quota_usd / minImageCost) : 0;
    if (imageCount >= 1) {
      bullets.push(t("settings.account.planOutputImages", { count: imageCount.toLocaleString() }));
    }
    const audioCount = minAudioCost ? roundFriendly(plan.quota_usd / minAudioCost) : 0;
    if (audioCount >= 1) {
      bullets.push(t("settings.account.planOutputAudio", { count: audioCount.toLocaleString() }));
    }
    const videoCount = minVideoCost ? roundFriendly(plan.quota_usd / minVideoCost) : 0;
    if (videoCount >= 1) {
      bullets.push(t("settings.account.planOutputVideo", { count: videoCount.toLocaleString() }));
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

interface CheckoutTarget {
  planKey: string;
  planName: string;
  intent: CheckoutIntent;
  availableMethods: PaymentMethod[];
}

function planPaymentMethods(plan: AccountPlan | undefined, intent: CheckoutIntent): PaymentMethod[] {
  if (!plan?.purchase_options) {
    return intent === "renew" ? [] : ["card"];
  }
  const methods: PaymentMethod[] = [];
  for (const option of plan.purchase_options) {
    if (intent === "renew" && option.billing_mode !== "prepaid") continue;
    for (const method of option.payment_methods) {
      if (!methods.includes(method)) methods.push(method);
    }
  }
  return methods;
}

function defaultPaymentMethod(available: readonly PaymentMethod[], isChinese: boolean): PaymentMethod {
  if (isChinese) {
    if (available.includes("alipay")) return "alipay";
    if (available.includes("wechat_pay")) return "wechat_pay";
    return available[0] ?? "card";
  }
  if (available.includes("card")) return "card";
  return available[0] ?? "alipay";
}

function billingModeForMethod(method: PaymentMethod, plan?: AccountPlan, intent?: CheckoutIntent): BillingMode {
  for (const option of plan?.purchase_options ?? []) {
    if (intent === "renew" && option.billing_mode !== "prepaid") continue;
    if (option.payment_methods.includes(method)) return option.billing_mode;
  }
  return method === "card" ? "recurring" : "prepaid";
}

function PaymentMethodMark({ method }: { method: PaymentMethod }) {
  if (method === "alipay") {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="#1677FF" />
        <path
          d="M17.8 14.35c-1.5-.52-2.75-1.03-3.68-1.45.49-.98.86-2.08 1.07-3.25h-2.5V8.4h3.05V7.2h-3.05V5.5h-1.6v1.7H8.05v1.2h3.04v1.25H8.5v1.18h4.96c-.18.85-.46 1.63-.83 2.31-1.26-.48-2.66-.78-3.75-.46-1.35.4-2.1 1.48-1.88 2.66.22 1.15 1.32 1.9 2.75 1.77 1.37-.12 2.55-.84 3.47-1.92 1.28.63 2.86 1.34 4.58 1.94V14.35zm-8.04 1.54c-.85.08-1.48-.32-1.58-.91-.1-.59.35-1.17 1.12-1.34.88-.2 1.93.07 2.87.48-.68.98-1.47 1.68-2.41 1.77z"
          fill="#FFFFFF"
        />
      </svg>
    );
  }
  if (method === "wechat_pay") {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="#07C160" />
        <path
          d="M10.1 7.2c-2.9 0-5.2 1.95-5.2 4.35 0 1.38.77 2.61 1.98 3.41l-.49 1.52 1.7-.88c.64.2 1.31.3 2.01.3.18 0 .35-.01.53-.03a4.1 4.1 0 0 1-.18-1.2c0-2.16 2.02-3.92 4.52-3.92.19 0 .38.01.56.04-.47-2.06-2.72-3.59-5.43-3.59zm-1.7 3.25a.65.65 0 1 1 0-1.3.65.65 0 0 1 0 1.3zm3.4 0a.65.65 0 1 1 0-1.3.65.65 0 0 1 0 1.3z"
          fill="#FFFFFF"
        />
        <path
          d="M19.1 14.65c0-1.95-1.95-3.53-4.35-3.53s-4.35 1.58-4.35 3.53 1.95 3.53 4.35 3.53c.54 0 1.07-.08 1.56-.24l1.39.72-.4-1.24c1.1-.66 1.8-1.66 1.8-2.77zm-5.8-.55a.55.55 0 1 1 0-1.1.55.55 0 0 1 0 1.1zm2.9 0a.55.55 0 1 1 0-1.1.55.55 0 0 1 0 1.1z"
          fill="#FFFFFF"
        />
      </svg>
    );
  }
  return <CreditCard size="md" />;
}

/** Merges consecutive tiers that have identical `(id, multiplier)` model lists so the comparison table stays compact. */
interface MatrixColumn {
  label: string;
  planKeys: string[];
  models: Map<string, number>;
}

function buildComparisonMatrix(tiers: readonly AccountPlan[]): { columns: MatrixColumn[]; rows: { id: string; name: string; vendor?: string; health?: AccountPlanModel["health"]; routable?: boolean }[] } {
  const columns: MatrixColumn[] = [];
  const rowMap = new Map<string, { id: string; name: string; vendor?: string; health?: AccountPlanModel["health"]; routable?: boolean }>();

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
          vendor: modelVendorLabel("ohmygame", model.id, model.vendor),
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

/** Shared resumable pending-payment banner rendered on both Settings › Account and PlansDialog. */
export function PendingCheckoutAlert({
  pendingCheckout,
  userId,
  suspended,
  syncing,
  onSync,
}: {
  pendingCheckout: PendingCheckout | null | undefined;
  userId?: string;
  suspended?: boolean;
  syncing: boolean;
  onSync: (checkoutId: string) => void;
}) {
  if (!pendingCheckout?.url || suspended || Date.parse(pendingCheckout.expires_at) <= Date.now()) return null;
  return (
    <Alert
      tone="info"
      title={t("settings.account.pendingCheckoutTitle", { plan: pendingCheckout.plan_name || pendingCheckout.plan_key })}
      action={
        <div className="settings-account-group-actions">
          <Button size="sm" variant="secondary" disabled={syncing} onClick={() => onSync(pendingCheckout.id)}>
            {syncing ? t("settings.account.syncingPayment") : t("settings.account.syncPayment")}
          </Button>
          <a
            className="ui-button ui-button-primary ui-button-sm"
            href={pendingCheckout.url}
            target="_blank"
            rel="noreferrer"
            onClick={() => {
              if (userId) openStripe(userId, { url: pendingCheckout.url, opened: true, checkoutId: pendingCheckout.id });
            }}
          >
            {t("settings.account.continuePayment")}
            <ExternalLink size="xs" />
          </a>
        </div>
      }
    >
      {t("settings.account.pendingCheckoutHint")}
    </Alert>
  );
}

export function PlansDialogHost() {
  const store = useRelayStore();
  const user = useUser();
  if (!store.plansDialog.open) return null;
  return <PlansDialog key={user?.id} store={store} user={user} />;
}

function PlansDialog({ store, user }: { store: ReturnType<typeof useRelayStore>; user: ReturnType<typeof useUser> }) {
  const highlightModel = store.plansDialog.highlightModel;
  const initialCheckout = store.plansDialog.initialCheckout;
  const bodyRef = useRef<HTMLDivElement>(null);
  const previewRequest = useRef(0);
  const checkoutPreviewRequest = useRef(0);
  const savedScrollTop = useRef(0);
  const initializedFromProp = useRef(false);
  useLayoutEffect(() => () => {
    previewRequest.current++;
    checkoutPreviewRequest.current++;
  }, []);

  const [checkingOut, setCheckingOut] = useState<string>();
  const [checkoutNotice, setCheckoutNotice] = useState<BillingNotice>();
  const [checkoutLink, setCheckoutLink] = useState<string>();
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalError, setPortalError] = useState<string>();
  const [portalLink, setPortalLink] = useState<string>();
  const [syncing, setSyncing] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(Boolean(highlightModel));

  // Stripe recurring plan change (upgrade/downgrade) preview confirmation state.
  const [previewingKey, setPreviewingKey] = useState<string>();
  const [preview, setPreview] = useState<PlanChangePreview>();
  const [applyingChange, setApplyingChange] = useState(false);
  const [cancelingChange, setCancelingChange] = useState(false);

  // Multi-payment checkout (subscribe / prepaid renew / prepaid upgrade) Step 2 state.
  const [checkoutTarget, setCheckoutTarget] = useState<CheckoutTarget>();
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethod>();
  const [checkoutQuote, setCheckoutQuote] = useState<CheckoutPreview>();
  const [loadingCheckoutQuote, setLoadingCheckoutQuote] = useState(false);
  const [submittingCheckout, setSubmittingCheckout] = useState(false);
  const [checkoutQuoteNonce, setCheckoutQuoteNonce] = useState(0);

  const inStep2 = Boolean(preview || checkoutTarget);
  const isChinese = language() === "zh-CN";

  // Switching between the plan grid and Step 2 unmounts the clicked button; keep focus inside the dialog and restore scroll on back.
  useEffect(() => {
    const dialog = bodyRef.current?.closest<HTMLElement>('[role="dialog"]');
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
    if (!inStep2) {
      const scroller = bodyRef.current?.closest<HTMLElement>(".ui-dialog-body");
      if (scroller && savedScrollTop.current > 0) {
        scroller.scrollTop = savedScrollTop.current;
        savedScrollTop.current = 0;
      }
    }
  }, [inStep2]);

  useEffect(() => {
    void loadPublicPlans(false);
    if (user?.id) {
      void refreshAccountBilling(user.id, { silent: Boolean(store.billing) });
    }
    if (highlightModel) setMatrixOpen(true);
  }, [highlightModel, user?.id]);

  const billing = user && store.userId === user.id ? store.billing : undefined;
  const current = billing?.current ?? null;
  const isAdminGrant = current?.managed_by === "admin";
  const isPrepaid = current?.managed_by === "prepaid";
  const isStripeSub = current?.managed_by === "stripe";
  const paymentIssue = billing?.payment_issue ?? null;
  const paused = billing?.paused ?? null;
  const suspended = billing?.account_status === "suspended";
  const syncFailed = billing?.fulfillment?.state === "failed";
  const activating = billing?.state === "activating" || syncFailed;
  const pendingChange = current?.pending_change ?? null;
  const pendingCheckout = billing?.pending_checkout ?? null;

  const tiers = useMemo(
    () => (store.plans?.plans ? [...store.plans.plans].sort((a, b) => a.sort_order - b.sort_order || a.price - b.price) : []),
    [store.plans?.plans],
  );
  const matrix = useMemo(() => buildComparisonMatrix(tiers), [tiers]);
  const freeHas3d = (store.plans?.freeTier?.cloud_3d_daily_credits ?? 0) > 0;
  const freeCurrency = tiers[0]?.currency ?? billing?.currency ?? "USD";

  const blockingIssueKey = paymentIssue && paymentIssue.status !== "incomplete" ? paymentIssue.plan_key : undefined;
  const currentPlanKey = current?.plan_key ?? blockingIssueKey ?? paused?.plan_key;
  const subscribed = Boolean(currentPlanKey);
  const freeCurrent = Boolean(user && !store.billingLoading && billing && !subscribed && !activating && !suspended && !paymentIssue);

  const canUpgrade = Boolean(billing?.allowed_actions.includes("upgrade"));
  const canDowngrade = Boolean(billing?.allowed_actions.includes("downgrade"));
  const canRenew = Boolean(billing?.allowed_actions.includes("renew"));
  const currentPrice = current?.price ?? (current?.price_minor !== undefined ? current.price_minor / 100 : undefined);

  const openCheckoutPicker = (plan: AccountPlan, intent: CheckoutIntent, methods: PaymentMethod[], rememberScroll = false) => {
    if (rememberScroll) {
      const scroller = bodyRef.current?.closest<HTMLElement>(".ui-dialog-body");
      savedScrollTop.current = scroller?.scrollTop ?? 0;
    }
    setCheckoutTarget({
      planKey: plan.key,
      planName: plan.name,
      intent,
      availableMethods: methods,
    });
    setSelectedMethod(methods.length ? defaultPaymentMethod(methods, isChinese) : undefined);
    setCheckoutQuote(undefined);
    setCheckoutNotice(undefined);
    setCheckoutLink(undefined);
  };

  // Jump straight into a requested checkout intent (e.g. "Renew" button from Settings › Account) once plans are ready.
  useEffect(() => {
    if (!initialCheckout || initializedFromProp.current || !user || !tiers.length) return;
    const plan = tiers.find((p) => p.key === initialCheckout.planKey);
    if (!plan) return;
    initializedFromProp.current = true;
    openCheckoutPicker(plan, initialCheckout.intent, planPaymentMethods(plan, initialCheckout.intent));
  }, [initialCheckout, isChinese, tiers, user]);

  const checkoutTargetPlan = useMemo(
    () => (checkoutTarget ? tiers.find((p) => p.key === checkoutTarget.planKey) : undefined),
    [checkoutTarget, tiers],
  );

  // Live eligibility guard: if background billing updates invalidate the open checkout target (e.g. suspended, already renewed/subscribed), leave Step 2 cleanly.
  const checkoutTargetEligible = useMemo(() => {
    if (!checkoutTarget) return true;
    if (!billing) return true;
    if (suspended || paused || Boolean(blockingIssueKey)) return false;
    if (checkoutTarget.intent === "renew") {
      return Boolean(isPrepaid && current?.plan_key === checkoutTarget.planKey && canRenew);
    }
    if (checkoutTarget.intent === "upgrade") {
      return Boolean(isPrepaid && canUpgrade && current?.plan_key !== checkoutTarget.planKey);
    }
    return Boolean(!subscribed && billing.allowed_actions.includes("subscribe"));
  }, [billing, blockingIssueKey, canRenew, canUpgrade, checkoutTarget, current?.plan_key, isPrepaid, paused, subscribed, suspended]);

  useEffect(() => {
    if (checkoutTarget && !checkoutTargetEligible) {
      checkoutPreviewRequest.current += 1;
      setCheckoutTarget(undefined);
      setSelectedMethod(undefined);
      setCheckoutQuote(undefined);
      setLoadingCheckoutQuote(false);
    }
  }, [checkoutTarget, checkoutTargetEligible]);

  // Retire manual fallback checkout link once billing reports a resumable pending checkout or settles/expires.
  useEffect(() => {
    if (!checkoutLink) return;
    const progressState = billing?.checkout?.state;
    if (
      pendingCheckout?.url
      || progressState === "fulfilled"
      || progressState === "expired"
      || progressState === "failed"
    ) {
      setCheckoutLink(undefined);
    }
  }, [billing?.checkout?.state, checkoutLink, pendingCheckout?.url]);

  // Fetch live checkout preview whenever Step 2 checkout target or selected payment method changes.
  useEffect(() => {
    if (!checkoutTarget || !checkoutTargetEligible || !user) return;
    const reqId = ++checkoutPreviewRequest.current;
    setLoadingCheckoutQuote(true);
    setCheckoutQuote(undefined);
    setCheckoutNotice((prev) => (prev?.tone === "danger" ? undefined : prev));

    void previewCheckout({
      plan: checkoutTarget.planKey,
      intent: checkoutTarget.intent,
      ...(selectedMethod
        ? { mode: billingModeForMethod(selectedMethod, checkoutTargetPlan, checkoutTarget.intent), method: selectedMethod }
        : checkoutTarget.intent === "renew"
          ? { mode: "prepaid" as const }
          : {}),
    })
      .then((next) => {
        if (reqId !== checkoutPreviewRequest.current) return;
        setCheckoutQuote(next);
        if (!selectedMethod) {
          const preferred = defaultPaymentMethod(next.available_payment_methods, isChinese);
          if (preferred !== next.payment_method) {
            setSelectedMethod(preferred);
            return;
          }
        }
        setLoadingCheckoutQuote(false);
      })
      .catch((cause) => {
        if (reqId !== checkoutPreviewRequest.current) return;
        setCheckoutNotice(classifyBillingError(cause));
        setLoadingCheckoutQuote(false);
      });
  }, [checkoutTarget, checkoutTargetEligible, checkoutTargetPlan, selectedMethod, checkoutQuoteNonce, isChinese, user]);

  // Pick a single featured/primary tier across the view so competing buttons never fight for attention.
  const featuredPlanKey = useMemo(() => {
    if (!tiers.length) return undefined;
    if (paymentIssue && blockingIssueKey) return blockingIssueKey;
    if (pendingChange || suspended || paused || activating) return undefined;
    if (!subscribed) {
      const availableTiers = tiers.filter((p) => p.available);
      return availableTiers.find((p) => p.badge)?.key ?? availableTiers[Math.min(1, availableTiers.length - 1)]?.key;
    }
    if (current && !isAdminGrant && canUpgrade && currentPrice !== undefined) {
      const nextHigher = tiers.find(
        (p) =>
          p.key !== current.plan_key
          && p.available
          && p.currency === billing?.currency
          && current.interval === p.interval
          && (current.interval_count ?? 1) === p.interval_count
          && p.price > currentPrice,
      );
      return nextHigher?.key;
    }
    return undefined;
  }, [activating, billing?.currency, blockingIssueKey, canUpgrade, current, currentPrice, isAdminGrant, paused, paymentIssue, pendingChange, subscribed, suspended, tiers]);

  const handleSyncPayment = async (checkoutId?: string) => {
    if (!user?.id) return;
    setSyncing(true);
    try {
      await reconcileAccountBilling(user.id, checkoutId ? { checkoutId } : {});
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

  const leaveCheckoutPicker = () => {
    checkoutPreviewRequest.current += 1;
    setCheckoutTarget(undefined);
    setSelectedMethod(undefined);
    setCheckoutQuote(undefined);
    setLoadingCheckoutQuote(false);
    setCheckoutNotice(undefined);
  };

  const handleStartCheckout = (plan: AccountPlan, intent: CheckoutIntent) => {
    if (!user) {
      closePlansDialog();
      openSignIn();
      return;
    }
    const methods = planPaymentMethods(plan, intent);
    if (intent === "subscribe" && methods.length === 1 && methods[0] === "card") {
      const request = previewRequest.current;
      setCheckingOut(plan.key);
      setCheckoutNotice(undefined);
      setCheckoutLink(undefined);
      void engine
        .run("account_checkout", { plan: plan.key, browser: isLocal() })
        .then((res) => {
          const data = res.data as { checkout_id?: string; url?: string; opened: boolean };
          setCheckoutLink(openStripe(user.id, { url: data.url, opened: data.opened, checkoutId: data.checkout_id }));
        })
        .catch((cause) => {
          if (request !== previewRequest.current) return;
          const classified = classifyBillingError(cause);
          setCheckoutNotice(classified);
          if (classified.shouldRefresh) void refreshAccountBilling(user.id, { refresh: true });
        })
        .finally(() => setCheckingOut(undefined));
      return;
    }
    openCheckoutPicker(plan, intent, methods, true);
  };

  const activeMethod = selectedMethod ?? checkoutQuote?.payment_method;

  const handleConfirmCheckout = async () => {
    if (
      !checkoutTarget
      || !checkoutTargetEligible
      || !checkoutQuote
      || (activeMethod && checkoutQuote.payment_method !== activeMethod)
      || !user
      || submittingCheckout
    ) return;
    const reqId = checkoutPreviewRequest.current;
    setSubmittingCheckout(true);
    setCheckoutNotice(undefined);
    setCheckoutLink(undefined);
    try {
      const data = (await engine.run("account_checkout", {
        plan: checkoutTarget.planKey,
        intent: checkoutQuote.intent,
        mode: checkoutQuote.billing_mode,
        method: checkoutQuote.payment_method,
        quoteToken: checkoutQuote.quote_token,
        browser: isLocal(),
      })).data as { checkout_id?: string; url?: string; opened: boolean };
      if (reqId !== checkoutPreviewRequest.current) return;
      const manualUrl = openStripe(user.id, { url: data.url, opened: data.opened, checkoutId: data.checkout_id });
      setCheckoutTarget(undefined);
      setSelectedMethod(undefined);
      setCheckoutQuote(undefined);
      setCheckoutLink(manualUrl);
    } catch (cause) {
      if (reqId !== checkoutPreviewRequest.current) return;
      if (isQuoteMismatchError(cause)) {
        setCheckoutNotice({ tone: "info", text: t("settings.account.planQuoteRefreshed") });
        setCheckoutQuoteNonce((n) => n + 1);
      } else {
        const classified = classifyBillingError(cause);
        setCheckoutNotice(classified);
        if (classified.shouldRefresh && user.id) void refreshAccountBilling(user.id, { refresh: true });
      }
    } finally {
      setSubmittingCheckout(false);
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

  const checkoutMethods = checkoutQuote?.available_payment_methods ?? checkoutTarget?.availableMethods ?? [];
  const prepaidCheckoutMethods = checkoutMethods.filter((m) => m !== "card");
  const checkoutGroups: Array<{ kind: BillingMode; label: string; items: PaymentMethod[] }> = [
    ...(checkoutMethods.includes("card")
      ? [{ kind: "recurring" as const, label: t("settings.account.paymentMethodGroupAuto"), items: ["card" as const] }]
      : []),
    ...(prepaidCheckoutMethods.length
      ? [{ kind: "prepaid" as const, label: t("settings.account.paymentMethodGroupOneTime"), items: prepaidCheckoutMethods }]
      : []),
  ];
  if (isChinese) checkoutGroups.reverse();

  const orderedCheckoutMethods = checkoutGroups.flatMap((group) => group.items);
  const selectCheckoutMethod = (method: PaymentMethod) => {
    if (method === activeMethod) return;
    setCheckoutNotice(undefined);
    setSelectedMethod(method);
  };
  const onCheckoutOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, method: PaymentMethod) => {
    if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(event.key) || orderedCheckoutMethods.length < 2) return;
    event.preventDefault();
    const index = orderedCheckoutMethods.indexOf(method);
    const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
    const next = orderedCheckoutMethods[(index + delta + orderedCheckoutMethods.length) % orderedCheckoutMethods.length]!;
    selectCheckoutMethod(next);
    const group = event.currentTarget.closest('[role="radiogroup"]');
    group?.querySelector<HTMLButtonElement>(`button[data-method="${next}"]`)?.focus();
  };

  const checkoutTitle = checkoutTarget
    ? checkoutTarget.intent === "renew"
      ? t("settings.account.renewPlanName", { plan: checkoutTarget.planName })
      : checkoutTarget.intent === "upgrade"
        ? t("settings.account.planUpgradeTitle", { plan: checkoutTarget.planName })
        : t("settings.account.checkoutChooseTitle", { plan: checkoutTarget.planName })
    : undefined;

  const checkoutConfirmLabel = submittingCheckout
    ? t("settings.account.planOpeningCheckout")
    : !checkoutQuote
      ? t("common.loading")
      : checkoutQuote.billing_mode === "prepaid"
        ? t("settings.account.checkoutPayWithMethod", {
            amount: wholeMoney(checkoutQuote.amount, checkoutQuote.currency),
            method: paymentMethodLabel(checkoutQuote.payment_method),
          })
        : checkoutTarget?.intent === "upgrade"
          ? t("settings.account.planConfirmUpgrade", { amount: wholeMoney(checkoutQuote.amount, checkoutQuote.currency) })
          : t("settings.account.checkoutContinueStripe", { amount: wholeMoney(checkoutQuote.amount, checkoutQuote.currency) });

  const checkoutPeriodText = checkoutQuote
    ? checkoutQuote.intent === "renew"
      ? t("settings.account.checkoutPeriodRange", {
          start: formatBillingDate(checkoutQuote.effective_starts_at) ?? checkoutQuote.effective_starts_at,
          end: formatBillingDate(checkoutQuote.effective_ends_at) ?? checkoutQuote.effective_ends_at,
        })
      : checkoutQuote.intent === "upgrade"
        ? t("settings.account.checkoutPeriodNewCycle", {
            date: formatBillingDate(checkoutQuote.effective_ends_at) ?? checkoutQuote.effective_ends_at,
          })
        : t("settings.account.checkoutPeriodNow", {
            date: formatBillingDate(checkoutQuote.effective_ends_at) ?? checkoutQuote.effective_ends_at,
          })
    : "—";

  const dialogTitle = preview
    ? t(preview.kind === "upgrade" ? "settings.account.planUpgradeTitle" : "settings.account.planDowngradeTitle", { plan: preview.target_plan_name })
    : checkoutTitle ?? t("settings.account.plansTitle");

  return (
    <Dialog
      open
      onClose={() => {
        if (!applyingChange && !cancelingChange && !submittingCheckout) closePlansDialog();
      }}
      title={dialogTitle}
      size={inStep2 ? "sm" : "lg"}
      className={inStep2 ? undefined : "settings-plans-dialog"}
      footer={preview ? (
        <>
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
        </>
      ) : checkoutTarget ? (
        <>
          <Button variant="ghost" disabled={submittingCheckout} onClick={leaveCheckoutPicker}>
            {t("common.back")}
          </Button>
          <Button
            variant="primary"
            disabled={
              submittingCheckout
              || loadingCheckoutQuote
              || !checkoutQuote
              || Boolean(activeMethod && checkoutQuote.payment_method !== activeMethod)
            }
            icon={submittingCheckout ? <Spinner size="xs" /> : undefined}
            onClick={() => void handleConfirmCheckout()}
          >
            {checkoutConfirmLabel}
          </Button>
        </>
      ) : (
        <a className="ui-button ui-button-ghost ui-button-sm" href={store.plansUrl} target="_blank" rel="noreferrer">
          {t("settings.account.planOpenDashboard")}
          <ExternalLink size="xs" />
        </a>
      )}
    >
      <div ref={bodyRef} className="settings-plans-body">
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
        </div>
      ) : checkoutTarget ? (
        <div className="settings-plan-change-confirm">
          <div className="settings-checkout-methods" role="radiogroup" aria-label={t("settings.account.checkoutBillingLabel")}>
            {checkoutGroups.map((group) => (
              <div key={group.kind} className="settings-checkout-group">
                <p className="settings-checkout-group-label">{group.label}</p>
                <div className="settings-checkout-list">
                  {group.items.map((method) => {
                    const checked = activeMethod === method;
                    return (
                      <button
                        key={method}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        tabIndex={checked || (!activeMethod && orderedCheckoutMethods[0] === method) ? 0 : -1}
                        data-method={method}
                        className={`settings-checkout-option${checked ? " is-selected" : ""}`}
                        disabled={submittingCheckout}
                        onKeyDown={(event) => onCheckoutOptionKeyDown(event, method)}
                        onClick={() => selectCheckoutMethod(method)}
                      >
                        <span className="settings-checkout-icon" aria-hidden="true">
                          <PaymentMethodMark method={method} />
                        </span>
                        <span className="settings-checkout-copy">
                          <strong>{paymentMethodLabel(method)}</strong>
                        </span>
                        <span className="settings-checkout-radio" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          <dl className="settings-plan-change-facts">
            <div>
              <dt>{t("settings.account.planFactChargedNow")}</dt>
              <dd>
                {loadingCheckoutQuote || !checkoutQuote
                  ? "…"
                  : checkoutQuote.billing_mode === "recurring"
                    ? `${wholeMoney(checkoutQuote.amount, checkoutQuote.currency)} / ${formatBillingInterval(checkoutQuote.interval, checkoutQuote.interval_count)}`
                    : wholeMoney(checkoutQuote.amount, checkoutQuote.currency)}
              </dd>
            </div>
            <div>
              <dt>{t("settings.account.planFactUsage")}</dt>
              <dd>{loadingCheckoutQuote || !checkoutQuote ? "…" : wholeMoney(checkoutQuote.quota_usd)}</dd>
            </div>
            <div>
              <dt>{t("settings.account.checkoutPeriodLabel")}</dt>
              <dd>{loadingCheckoutQuote || !checkoutQuote ? "…" : checkoutPeriodText}</dd>
            </div>
          </dl>

          {checkoutQuote?.billing_mode === "prepaid" && checkoutQuote.currency.toUpperCase() === "USD" ? (
            <p className="settings-plans-note">{t("settings.account.checkoutFxNote")}</p>
          ) : null}
          {checkoutQuote?.resets_cycle ? (
            <p className="settings-plans-note">{t("settings.account.planUpgradeNote", { plan: current?.plan_name ?? "" })}</p>
          ) : null}
        </div>
      ) : (
        <>
          <PendingCheckoutAlert
            pendingCheckout={pendingCheckout}
            userId={user?.id}
            suspended={suspended}
            syncing={syncing}
            onSync={(checkoutId) => void handleSyncPayment(checkoutId)}
          />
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
          {pendingChange && !suspended ? (
            <Alert
              tone="info"
              title={t("settings.account.pendingChangeBanner", {
                plan: pendingChange.plan_name,
                date: formatBillingDate(pendingChange.effective_at) ?? pendingChange.effective_at,
              })}
              action={
                <Button size="sm" variant="primary" disabled={cancelingChange || applyingChange || syncing || Boolean(previewingKey)} onClick={() => void handleCancelScheduled()}>
                  {cancelingChange ? t("common.loading") : t("settings.account.cancelScheduledChange")}
                </Button>
              }
            />
          ) : null}
          {isAdminGrant && !suspended ? (
            <Alert
              tone="info"
              title={current.period.ends_at
                ? t("settings.account.planGrantedUntil", { plan: current.plan_name, date: formatBillingDate(current.period.ends_at) ?? current.period.ends_at })
                : t("settings.account.planGranted", { plan: current.plan_name })}
            />
          ) : null}
          {isPrepaid && (current?.queued_cycles ?? 0) > 0 && !canUpgrade && !suspended ? (
            <Alert tone="info" title={t("settings.account.prepaidUpgradeLockedQueued")} />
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
                        closePlansDialog();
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
                  const billed = isCurrent && current && !isAdminGrant && currentPrice !== undefined;
                  const interval = billed ? formatBillingInterval(current.interval, current.interval_count) : formatBillingInterval(plan.interval, plan.interval_count);
                  const activeCurrent = current && !isAdminGrant ? current : undefined;
                  const differentCurrency = Boolean(activeCurrent && billing?.currency && plan.currency !== billing.currency);
                  const differentCycle = Boolean(
                    activeCurrent && activeCurrent.interval && (activeCurrent.interval !== plan.interval || (activeCurrent.interval_count ?? 1) !== plan.interval_count),
                  );
                  const comparable = Boolean(activeCurrent && billing?.currency && activeCurrent.interval && !differentCurrency && !differentCycle);
                  const isHigher = comparable && currentPrice !== undefined && plan.price > currentPrice;
                  const isLower = comparable && currentPrice !== undefined && plan.price < currentPrice;
                  const includesHighlight = Boolean(highlightModel && plan.models.some((m) => m.id === highlightModel));
                  const bullets = planCreativeBullets(plan);
                  const changeBlocked = activating || syncing || cancelingChange || Boolean(previewingKey);
                  const prepaidEndDate = current?.period.ends_at ? formatBillingDate(current.period.ends_at) : undefined;
                  const action = !user ? (
                    <Button size="sm" variant={isFeatured ? "primary" : "secondary"} disabled={!plan.available} onClick={() => handleStartCheckout(plan, "subscribe")}>
                      {!plan.available ? t("settings.account.planUnavailable") : t("settings.account.planSignInToSubscribe")}
                    </Button>
                  ) : isCurrent && isAdminGrant ? (
                    <p className="settings-plan-status">{t("settings.account.grantedByOhMyGame")}</p>
                  ) : isCurrent && isPrepaid ? (
                    canRenew ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={activating || syncing || Boolean(checkingOut)}
                        onClick={() => handleStartCheckout(plan, "renew")}
                      >
                        {t("settings.account.renewPlanName", { plan: plan.name })}
                      </Button>
                    ) : (
                      <p className="settings-plan-status">{t("settings.account.planUnavailable")}</p>
                    )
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
                  ) : !plan.available ? (
                    <p className="settings-plan-status">{t("settings.account.planUnavailable")}</p>
                  ) : isAdminGrant || Boolean(paused) || Boolean(blockingIssueKey) || suspended ? null : differentCurrency ? (
                    <p className="settings-plan-status">{t("settings.account.planDifferentCurrency")}</p>
                  ) : differentCycle ? (
                    <p className="settings-plan-status">{t("settings.account.planDifferentCycle")}</p>
                  ) : current && !comparable ? null : isHigher && canUpgrade && isStripeSub ? (
                    <Button
                      size="sm"
                      variant={isFeatured ? "primary" : "secondary"}
                      disabled={changeBlocked}
                      icon={busy ? <Spinner size="xs" /> : undefined}
                      onClick={() => void handlePreviewChange(plan.key)}
                    >
                      {t("settings.account.planUpgrade", { plan: plan.name })}
                    </Button>
                  ) : isHigher && canUpgrade && isPrepaid ? (
                    <Button
                      size="sm"
                      variant={isFeatured ? "primary" : "secondary"}
                      disabled={changeBlocked}
                      onClick={() => handleStartCheckout(plan, "upgrade")}
                    >
                      {t("settings.account.planUpgrade", { plan: plan.name })}
                    </Button>
                  ) : isLower && canDowngrade && isStripeSub ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={changeBlocked}
                      icon={busy ? <Spinner size="xs" /> : undefined}
                      onClick={() => void handlePreviewChange(plan.key)}
                    >
                      {t("settings.account.planDowngrade", { plan: plan.name })}
                    </Button>
                  ) : subscribed && isPrepaid && isLower && prepaidEndDate ? (
                    <p className="settings-plan-status">{t("settings.account.prepaidAvailableAfter", { date: prepaidEndDate })}</p>
                  ) : subscribed && (isHigher || isLower) ? (
                    <Button size="sm" variant="secondary" disabled>
                      {t(isLower ? "settings.account.planDowngrade" : "settings.account.planUpgrade", { plan: plan.name })}
                    </Button>
                  ) : subscribed ? null : (
                    <Button
                      size="sm"
                      variant={isFeatured ? "primary" : "secondary"}
                      disabled={activating || !billing?.allowed_actions.includes("subscribe") || store.billingLoading || syncing || Boolean(store.billingError) || Boolean(checkingOut)}
                      icon={busy ? <Spinner size="xs" /> : undefined}
                      onClick={() => handleStartCheckout(plan, "subscribe")}
                    >
                      {store.billingLoading
                        ? t("settings.account.planChecking")
                        : busy
                          ? t("settings.account.planOpeningCheckout")
                          : t("settings.account.planSubscribe", { plan: plan.name })}
                    </Button>
                  );

                  return (
                    <article
                      key={plan.key}
                      className={`settings-plan-card${isCurrent && current ? " is-current" : ""}${isFeatured ? " is-featured" : ""}${includesHighlight ? " is-highlighted" : ""}`}
                      aria-current={isCurrent && current ? "true" : undefined}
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

                      {action ? <div className="settings-plan-action">{action}</div> : null}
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
            </>
          )}
        </>
      )}
      </div>
    </Dialog>
  );
}
