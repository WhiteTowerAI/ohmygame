// Pure deployment health ranking, Community feed soft-demotion sorting, and share reconciliation result contracts.

export type DeploymentStatus = "ready" | "degraded" | "suspended";

export interface CommunitySortFilters {
  search: string;
  sort: "latest" | "views" | "likes";
  period: "all" | "week" | "month";
}

export interface SortableCommunityGame {
  id: string;
  title: string;
  author: string;
  description?: string;
  views?: number;
  likes?: number;
  publishedAt: string;
  firstListedAt?: string;
  deploymentStatus?: DeploymentStatus;
}

export interface ShareReconcileRepaired {
  gameId: string;
  title: string;
  deploymentId: string;
  url: string;
  playUrl: string;
  project: string;
}

export interface ShareReconcilePending {
  gameId: string;
  title: string;
  project: string;
  reason: "modified" | "unbuilt";
}

export interface ShareReconcileFailed {
  gameId: string;
  title: string;
  project: string;
  error: string;
}

export interface ShareReconcileResult {
  repaired: ShareReconcileRepaired[];
  needsConfirmation: ShareReconcilePending[];
  unmatched: { gameId: string; title: string }[];
  failed: ShareReconcileFailed[];
}

/** Healthy (`ready` or legacy omitted) games rank ahead of `degraded`, and `suspended` last. */
export function availabilityRank(status: DeploymentStatus | undefined): number {
  if (status === "suspended") return 2;
  if (status === "degraded") return 1;
  return 0;
}

/**
 * Filters and sorts Community games by search query, first-listed window, and active metric.
 * When `demoteDegraded` is true (default for public Community browse and visitor profiles), `degraded` games stay
 * searchable and visible while ranking below `ready` games so playable titles fill the top pages. On a creator's own
 * management page (`demoteDegraded: false`), chronological/metric order is preserved so affected games are never buried.
 */
export function filterCommunityGames<T extends SortableCommunityGame>(
  games: readonly T[],
  filters: CommunitySortFilters,
  options: { now?: number; demoteDegraded?: boolean } = {},
): T[] {
  const { now = Date.now(), demoteDegraded = true } = options;
  const query = filters.search.trim().toLocaleLowerCase();
  const since = filters.period === "all" ? -Infinity : now - (filters.period === "week" ? 7 : 30) * 86_400_000;
  const listed = (game: SortableCommunityGame) => game.firstListedAt ?? game.publishedAt;
  return games
    .filter((game) => `${game.title} ${game.description ?? ""} ${game.author}`.toLocaleLowerCase().includes(query) && Date.parse(listed(game)) >= since)
    .sort((a, b) => {
      if (demoteDegraded) {
        const health = availabilityRank(a.deploymentStatus) - availabilityRank(b.deploymentStatus);
        if (health !== 0) return health;
      }
      const metric =
        filters.sort === "likes"
          ? (b.likes ?? -1) - (a.likes ?? -1)
          : filters.sort === "views"
            ? (b.views ?? -1) - (a.views ?? -1)
            : 0;
      return metric || listed(b).localeCompare(listed(a)) || b.id.localeCompare(a.id);
    });
}

const DISABLED_FLAG_VALUES = new Set(["0", "false", "off", "no"]);

/**
 * Whether degraded-build recovery banners (`ShareHealthBanner` on Home and My games) are enabled.
 * Enabled by default; set `OMG_SHARE_HEALTH_BANNER=0` (or `false` / `off` / `no`) to hide them.
 */
export function isShareHealthBannerEnabled(raw?: string | boolean | null): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === undefined || raw === null) return true;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return true;
  return !DISABLED_FLAG_VALUES.has(normalized);
}
