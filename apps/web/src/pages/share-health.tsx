// Shared per-account deployment health cache + once-per-session silent background reconciliation for unmodified builds.
import { type ReactNode, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, pageSettled } from "../engine.ts";
import { t } from "../i18n.ts";
import { TriangleAlert, X } from "../icons.ts";
import { IconButton, useToast } from "../ui/index.ts";
import { useUser } from "./account.tsx";
import { isShareHealthBannerEnabled, type DeploymentStatus, type ShareReconcileRepaired, type ShareReconcileResult } from "./community-health.ts";

export interface AccountShareSummary {
  id: string;
  title: string;
  url: string;
  listed: boolean;
  updatedAt: string;
  deploymentStatus?: DeploymentStatus;
  coverUrl?: string;
  project?: string;
}

const SHARES_TTL_MS = 5 * 60_000;
const sharesCache = new Map<string, { at: number; shares: AccountShareSummary[] }>();
const sharesInFlight = new Map<string, Promise<AccountShareSummary[]>>();
const sharesListeners = new Set<() => void>();
const invalidationHooks = new Set<() => void>();
const completedReconciles = new Set<string>();
const inFlightReconciles = new Map<string, Promise<ShareReconcileResult | undefined>>();
const reconcileListeners = new Set<() => void>();
const BUILD_SHARE_HEALTH_BANNER = typeof __OMG_SHARE_HEALTH_BANNER__ === "boolean" ? __OMG_SHARE_HEALTH_BANNER__ : true;
let runtimeBannerEnabled = true;
let statusBannerProbe: Promise<void> | undefined;
const bannerListeners = new Set<() => void>();

function setRuntimeBannerEnabled(next: boolean): void {
  if (runtimeBannerEnabled === next) return;
  runtimeBannerEnabled = next;
  for (const listener of bannerListeners) listener();
}

function ensureRuntimeBannerProbed(): void {
  if (!BUILD_SHARE_HEALTH_BANNER || statusBannerProbe) return;
  statusBannerProbe = engine
    .run("status", {})
    .then((result) => {
      const flag = (result.data as { shareHealthBanner?: boolean } | undefined)?.shareHealthBanner;
      if (typeof flag === "boolean") setRuntimeBannerEnabled(isShareHealthBannerEnabled(flag));
    })
    .catch(() => {});
}

/**
 * Whether degraded-build recovery banners are enabled (`OMG_SHARE_HEALTH_BANNER`, enabled by default).
 * Honors both Vite build-time injection (`__OMG_SHARE_HEALTH_BANNER__`) and runtime engine `OMG_SHARE_HEALTH_BANNER`.
 */
export function useShareHealthBannerEnabled(): boolean {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!BUILD_SHARE_HEALTH_BANNER) return;
    const bump = () => setTick((v) => v + 1);
    bannerListeners.add(bump);
    ensureRuntimeBannerProbed();
    return () => {
      bannerListeners.delete(bump);
    };
  }, []);
  return BUILD_SHARE_HEALTH_BANNER && runtimeBannerEnabled;
}

function notifyReconcileSettled(): void {
  for (const listener of reconcileListeners) listener();
}

function runInitialReconcile(accountId: string): Promise<ShareReconcileResult | undefined> {
  const existing = inFlightReconciles.get(accountId);
  if (existing) return existing;
  const started = pageSettled
    .then(() => engine.run("share_reconcile", { autoOnly: true }))
    .then((response) => {
      completedReconciles.add(accountId);
      return response.data as ShareReconcileResult | undefined;
    })
    .catch(() => {
      // Offline or unreachable cloud: mark settled for this boot so Home can still fall back cleanly.
      completedReconciles.add(accountId);
      return undefined;
    })
    .finally(() => {
      if (inFlightReconciles.get(accountId) === started) inFlightReconciles.delete(accountId);
      notifyReconcileSettled();
    });
  inFlightReconciles.set(accountId, started);
  return started;
}

/** True once the initial background `share_reconcile` pass for `accountId` has finished (or when not applicable). */
export function useShareReconcileSettled(accountId: string | undefined): boolean {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((v) => v + 1);
    reconcileListeners.add(bump);
    return () => {
      reconcileListeners.delete(bump);
    };
  }, []);
  if (!accountId) return true;
  return completedReconciles.has(accountId);
}

export function registerShareCacheInvalidator(fn: () => void): () => void {
  invalidationHooks.add(fn);
  return () => invalidationHooks.delete(fn);
}

export function invalidateSharesHealthCache(): void {
  sharesCache.clear();
  sharesInFlight.clear();
  for (const hook of invalidationHooks) hook();
  for (const listener of sharesListeners) listener();
}

export function notifySharesRepaired(repaired: readonly ShareReconcileRepaired[]): void {
  invalidateSharesHealthCache();
  if (typeof window !== "undefined" && repaired.length > 0) {
    window.dispatchEvent(new CustomEvent("omg-shares-repaired", { detail: repaired }));
  }
}

export function fetchAccountShares(accountId: string, options: { fresh?: boolean } = {}): Promise<AccountShareSummary[]> {
  if (!options.fresh) {
    const cached = sharesCache.get(accountId);
    if (cached && Date.now() - cached.at < SHARES_TTL_MS) return Promise.resolve(cached.shares);
  }
  const existing = !options.fresh ? sharesInFlight.get(accountId) : undefined;
  if (existing) return existing;
  const started = engine
    .run("shares", {})
    .then((result) => {
      const payload = result.data as { shares?: AccountShareSummary[]; healthBanner?: boolean } | undefined;
      if (typeof payload?.healthBanner === "boolean") {
        setRuntimeBannerEnabled(isShareHealthBannerEnabled(payload.healthBanner));
      }
      const list = (payload?.shares ?? []).slice();
      sharesCache.set(accountId, { at: Date.now(), shares: list });
      for (const listener of sharesListeners) listener();
      return list;
    })
    .finally(() => {
      if (sharesInFlight.get(accountId) === started) sharesInFlight.delete(accountId);
    });
  sharesInFlight.set(accountId, started);
  return started;
}

/** Reads the signed-in account's shared games (deduplicated across Home, project titlebars, and Publish dialogs). */
export function useAccountShares(accountId: string | undefined): AccountShareSummary[] | undefined {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    sharesListeners.add(bump);
    return () => {
      sharesListeners.delete(bump);
    };
  }, []);
  const cached = accountId ? sharesCache.get(accountId)?.shares : undefined;
  useEffect(() => {
    if (!accountId) return;
    const entry = sharesCache.get(accountId);
    if (entry && Date.now() - entry.at < SHARES_TTL_MS) return;
    void fetchAccountShares(accountId).catch(() => {});
  }, [accountId, version]);
  return cached;
}

/**
 * Runs once per signed-in account per session on the local computer after initial paint settles (StrictMode-safe):
 * silently restores unmodified local builds whose cloud deployment is `degraded`, and surfaces any remaining degraded
 * games (modified locally, unbuilt, or not on this computer) via a non-intrusive toast linking to My games.
 */
export function ShareHealthWatcher({ enabled }: { enabled: boolean }) {
  const user = useUser();
  const toast = useToast();
  const accountId = enabled && user?.id ? user.id : undefined;

  useEffect(() => {
    if (!accountId || completedReconciles.has(accountId)) return;
    ensureRuntimeBannerProbed();
    let active = true;
    void runInitialReconcile(accountId).then((data) => {
      if (!data) return;
      const { repaired, needsConfirmation, unmatched, failed } = data;
      if (repaired.length > 0) {
        notifySharesRepaired(repaired);
      }
      if (!active) return;
      const showPrompts = BUILD_SHARE_HEALTH_BANNER && runtimeBannerEnabled;
      const remainingCount = needsConfirmation.length + unmatched.length + failed.length;
      const onlyNeedsConfirm = remainingCount > 0 && unmatched.length === 0 && failed.length === 0;
      const remainingLabel = onlyNeedsConfirm
        ? needsConfirmation.length === 1
          ? t("community.needsConfirmOne", { title: needsConfirmation[0]!.title })
          : t("community.needsConfirmMany", { count: needsConfirmation.length })
        : remainingCount === 1
          ? t("community.degradedBannerOne")
          : t("community.degradedBannerMany", { count: remainingCount });
      const openMyGames = () => navigate(`/community/creators/${encodeURIComponent(accountId)}`);
      if (repaired.length > 0) {
        const title =
          repaired.length === 1
            ? t("community.autoRestoredOne", { title: repaired[0]!.title })
            : t("community.autoRestoredMany", { count: repaired.length });
        toast({
          tone: "success",
          title,
          ...(showPrompts && remainingCount > 0 ? { description: remainingLabel, action: { label: t("community.myGames"), onClick: openMyGames } } : {}),
        });
      } else if (showPrompts && remainingCount > 0) {
        toast({
          tone: "info",
          title: remainingLabel,
          action: { label: t("community.myGames"), onClick: openMyGames },
        });
      }
    });
    return () => {
      active = false;
    };
  }, [accountId, toast]);

  return null;
}

/** Calm surface card for degraded-build recovery notices on Home and My games, keeping warning hue only on the mark. */
export function ShareHealthBanner({
  title,
  children,
  action,
  onDismiss,
  className,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  const enabled = useShareHealthBannerEnabled();
  if (!enabled) return null;
  return (
    <div className={["share-health-banner", className].filter(Boolean).join(" ")} role="status">
      <span className="share-health-banner-mark" aria-hidden="true">
        <TriangleAlert size="md" />
      </span>
      <div className="share-health-banner-copy">
        <strong>{title}</strong>
        {children ? <span>{children}</span> : null}
      </div>
      {action || onDismiss ? (
        <div className="share-health-banner-actions">
          {action}
          {onDismiss ? (
            <IconButton size="sm" label={t("common.close")} onClick={onDismiss}>
              <X size="sm" />
            </IconButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
