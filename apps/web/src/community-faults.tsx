// compat: since 0.0.0-beta.6.4, remove from 0.0.0-beta.8 and 2027-01-24. Temporary degraded-deployment reminder dots, bottom-right notice card, and My Games recovery styling for the December 2026 cloud incident.
// Single-read per-session check of the signed-in user's published games (`community_creator`) that warms My Games
// without extra engine commands, disk scanning, or duplicate requests.
import { useEffect, useSyncExternalStore } from "react";
import { navigate } from "./app.tsx";
import { engine, pageSettled } from "./engine.ts";
import { t } from "./i18n.ts";
import { TriangleAlert, X } from "./icons.ts";
import { keep, kept } from "./kept.ts";
import { useUser } from "./pages/account.tsx";
import { Button, IconButton } from "./ui/index.ts";

export type DeploymentStatus = "ready" | "degraded" | "suspended";

export interface CreatorGameSummary {
  id: string;
  deploymentStatus?: DeploymentStatus;
  project?: string;
}

export interface CachedCreatorProfile<TGame extends CreatorGameSummary = CreatorGameSummary> {
  author: { id: string; name: string; avatarUrl?: string };
  likes: number;
  mine: boolean;
  games: TGame[];
}

export const isFaultyGame = (game: { deploymentStatus?: DeploymentStatus } | undefined): boolean =>
  game?.deploymentStatus === "degraded";

export const creatorCacheKey = (account: string, id: string): string => `creator:${account}:${id}`;

/** Shared freshness timestamps and in-flight promises for Community reads so the initial check warms My Games. */
export const communityKeptAt = new Map<string, number>();
export const communityInFlight = new Map<string, Promise<unknown>>();

const faultyCounts = new Map<string, number>();
const checkedAccounts = new Set<string>();
const dismissedAccounts = new Set<string>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function notify(): void {
  snapshotVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Updates the faulty-game count for `accountId` from the user's current game list. */
export function syncMyGamesFaults(accountId: string, games: readonly CreatorGameSummary[]): void {
  if (!accountId) return;
  const count = games.reduce((total, game) => total + (isFaultyGame(game) ? 1 : 0), 0);
  const changed = faultyCounts.get(accountId) !== count;
  faultyCounts.set(accountId, count);
  if (count === 0) dismissedAccounts.delete(accountId);
  if (changed) notify();
}

/** Marks one of the signed-in user's games healthy locally after a successful republish from any workspace. */
export function markMyGameHealthy(accountId: string | undefined, gameId: string | undefined): void {
  if (!accountId || !gameId) return;
  const key = creatorCacheKey(accountId, accountId);
  const cached = kept<CachedCreatorProfile>(key);
  if (cached) {
    const games = cached.games.map((each) => (each.id === gameId ? { ...each, deploymentStatus: "ready" as const } : each));
    keep(key, { ...cached, games });
    syncMyGamesFaults(accountId, games);
    return;
  }
  const current = faultyCounts.get(accountId) ?? 0;
  if (current > 0) {
    faultyCounts.set(accountId, Math.max(0, current - 1));
    notify();
  }
}

function dismissFaultyNotice(accountId: string): void {
  if (!accountId || dismissedAccounts.has(accountId)) return;
  dismissedAccounts.add(accountId);
  notify();
}

/** Reads the signed-in user's own games once per session after initial paint settles, warming the My Games cache. */
function checkMyGamesOnce(accountId: string): Promise<void> {
  if (!accountId || checkedAccounts.has(accountId)) return Promise.resolve();
  const key = creatorCacheKey(accountId, accountId);
  const existing = communityInFlight.get(key) as Promise<CachedCreatorProfile> | undefined;
  if (existing) {
    return existing.then(
      (data) => {
        checkedAccounts.add(accountId);
        if (data?.mine) syncMyGamesFaults(accountId, data.games);
      },
      () => {
        checkedAccounts.add(accountId);
      },
    );
  }
  const started = pageSettled
    .then(() => engine.run("community_creator", { id: accountId }))
    .then((result) => {
      const data = result.data as CachedCreatorProfile;
      checkedAccounts.add(accountId);
      if (data) {
        keep(key, data);
        communityKeptAt.set(key, Date.now());
        if (data.mine) {
          const projectsKey = `shared-projects:${accountId}`;
          keep(projectsKey, new Map(data.games.flatMap((each) => (each.project ? [[each.id, each.project] as const] : []))));
          communityKeptAt.set(projectsKey, Date.now());
          syncMyGamesFaults(accountId, data.games);
        }
      }
      return data;
    })
    .finally(() => {
      if (communityInFlight.get(key) === started) communityInFlight.delete(key);
    });
  communityInFlight.set(key, started);
  return started.then(
    () => {},
    () => {
      checkedAccounts.add(accountId);
    },
  );
}

/** Reactive count of faulty games for the currently signed-in account (0 when signed out or none). */
export function useFaultyGamesCount(): number {
  const accountId = useUser()?.id;
  useSyncExternalStore(subscribe, () => snapshotVersion);
  return accountId ? (faultyCounts.get(accountId) ?? 0) : 0;
}

/** Triggers the once-per-session My Games read and renders a dismissible bottom-right reminder card when faults exist. */
export function CommunityFaultsNotice({ enabled, path }: { enabled: boolean; path: string }) {
  const user = useUser();
  const accountId = enabled && user?.id ? user.id : undefined;
  const faultyCount = useFaultyGamesCount();
  const dismissed = accountId ? dismissedAccounts.has(accountId) : true;
  const myGamesPath = accountId ? `/community/creators/${encodeURIComponent(accountId)}` : undefined;
  const onMyGames = Boolean(myGamesPath && (path === myGamesPath || path === `${myGamesPath}/`));

  useEffect(() => {
    if (!accountId) return;
    void checkMyGamesOnce(accountId);
  }, [accountId]);

  useEffect(() => {
    if (accountId && onMyGames && faultyCount > 0) dismissFaultyNotice(accountId);
  }, [accountId, onMyGames, faultyCount]);

  if (!accountId || !myGamesPath || faultyCount === 0 || dismissed || onMyGames) return null;

  return (
    <aside className="community-fault-notice" role="status" aria-live="polite">
      <span className="community-fault-notice-icon" aria-hidden="true">
        <TriangleAlert size="md" />
      </span>
      <div className="community-fault-notice-body">
        <p className="community-fault-notice-title">
          {faultyCount === 1 ? t("community.faultNoticeOne") : t("community.faultNoticeMany", { count: faultyCount })}
        </p>
        <p className="community-fault-notice-desc">{t("community.faultNoticeHint")}</p>
        <div className="community-fault-notice-actions">
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              dismissFaultyNotice(accountId);
              navigate(myGamesPath);
            }}
          >
            {t("community.goToMyGames")}
          </Button>
        </div>
      </div>
      <IconButton
        size="sm"
        className="community-fault-notice-close"
        label={t("common.close")}
        onClick={() => dismissFaultyNotice(accountId)}
      >
        <X size="sm" />
      </IconButton>
    </aside>
  );
}
