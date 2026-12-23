// Shared per-account deployment health cache + once-per-session silent background reconciliation for unmodified builds.
import { useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, pageSettled } from "../engine.ts";
import { t } from "../i18n.ts";
import { useToast } from "../ui/index.ts";
import { useUser } from "./account.tsx";
import type { DeploymentStatus, ShareReconcileRepaired, ShareReconcileResult } from "./community-health.ts";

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
const reconciledAccounts = new Set<string>();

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
      const list = ((result.data as { shares?: AccountShareSummary[] } | undefined)?.shares ?? []).slice();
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

/** Reads the signed-in account's shared games (deduplicated across project titlebars and Publish dialogs). */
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
 * Runs once per signed-in account per session on the local computer after initial paint settles:
 * silently restores unmodified local builds whose cloud deployment is `degraded`, and surfaces modified or unbuilt
 * projects via a non-intrusive toast linking to My games.
 */
export function ShareHealthWatcher({ enabled }: { enabled: boolean }) {
  const user = useUser();
  const toast = useToast();
  const accountId = enabled && user?.id ? user.id : undefined;

  useEffect(() => {
    if (!accountId || reconciledAccounts.has(accountId)) return;
    let active = true;
    reconciledAccounts.add(accountId);
    void pageSettled
      .then(() => {
        if (!active) return;
        return engine.run("share_reconcile", { autoOnly: true });
      })
      .then((response) => {
        if (!response) return;
        const data = response.data as ShareReconcileResult | undefined;
        if (!data) return;
        const { repaired, needsConfirmation } = data;
        if (repaired.length > 0) {
          notifySharesRepaired(repaired);
        }
        if (!active) return;
        const openMyGames = () => navigate(`/community/creators/${encodeURIComponent(accountId)}`);
        if (repaired.length > 0) {
          const title =
            repaired.length === 1
              ? t("community.autoRestoredOne", { title: repaired[0]!.title })
              : t("community.autoRestoredMany", { count: repaired.length });
          const description =
            needsConfirmation.length > 0
              ? needsConfirmation.length === 1
                ? t("community.needsConfirmOne", { title: needsConfirmation[0]!.title })
                : t("community.needsConfirmMany", { count: needsConfirmation.length })
              : undefined;
          toast({
            tone: "success",
            title,
            ...(description ? { description } : {}),
            ...(needsConfirmation.length > 0 ? { action: { label: t("community.myGames"), onClick: openMyGames } } : {}),
          });
        } else if (needsConfirmation.length > 0) {
          const title =
            needsConfirmation.length === 1
              ? t("community.needsConfirmOne", { title: needsConfirmation[0]!.title })
              : t("community.needsConfirmMany", { count: needsConfirmation.length });
          toast({
            tone: "info",
            title,
            action: { label: t("community.myGames"), onClick: openMyGames },
          });
        }
      })
      .catch(() => {
        // Offline or unreachable cloud: stay completely quiet.
      });
    return () => {
      active = false;
    };
  }, [accountId, toast]);

  return null;
}
