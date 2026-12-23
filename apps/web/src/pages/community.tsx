// Community (/community): the games people published to OhMyGame, as OhMyGame's Community pages list them
// (games.tsx, community-filters.tsx, community-game-card.tsx, community-profile.tsx, community-comments.tsx): the sort
// chips, the time and the search over cover cards with the maker, views and likes, over `omg community` (every listed game,
// filtered and sorted here as OhMyGame's are, revealed incrementally). A card opens the game's page (/community/<id>,
// `omg community <id>`), where it plays, with its views, likes (`omg like`), comments (`omg comment`), F fullscreen,
// Share dialog (link + QR), and More games; a maker's name opens their page (/community/creators/<id>, `omg creator <id>`),
// and My games is the account's own, unlisted ones too.
import { type FormEvent, lazy, type ReactNode, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { inShell, shellInvoke } from "../appearance.ts";
import { copyText } from "../clipboard.ts";
import { isComposing } from "../keys.ts";
import { engine, projectClient, projectDisplayName } from "../engine.ts";
import { GameIcon } from "../game-icon.tsx";
import { language, t } from "../i18n.ts";
import { ArrowLeft, Check, CircleStop, Copy, ExternalLink, Eye, FolderOpen, Gamepad2, Heart, Maximize, MessageCircle, MoreHorizontal, Pencil, Play, RefreshCw, Search, Share2, Spinner, Trash2, Upload } from "../icons.ts";
import { keep, kept } from "../kept.ts";
import { useListPage } from "../list-window.tsx";
import { GAME_IFRAME_ALLOW, GAME_IFRAME_SANDBOX, isNativeCommunityUrl, standalonePlayUrl } from "../game-frame.ts";
import { nativeGame, useGameWindow, useNativeGame } from "../native-game.tsx";
import { pathName } from "../paths.ts";
import { follow, PageFrame, projectPath, useProjects } from "../shell.tsx";
import { Badge, Button, Dialog, DropdownMenu, Empty, Field, FilterChips, IconButton, Input, type MenuEntry, SearchInput, Select, Skeleton, Textarea, useConfirm, useToast } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";
import { filterCommunityGames, type DeploymentStatus, type ShareReconcileRepaired, type ShareReconcileResult } from "./community-health.ts";
import { GameLoader } from "./community-loader.tsx";
import { notifySharesRepaired, registerShareCacheInvalidator, ShareHealthBanner } from "./share-health.tsx";

const LazyPublishDialog = lazy(() => import("./share.tsx").then((mod) => ({ default: mod.PublishDialog })));
const LazyQr = lazy(() => import("./share.tsx").then((mod) => ({ default: mod.Qr })));

interface Game {
  id: string;
  title: string;
  author: string;
  authorId: string;
  avatarUrl?: string;
  url: string;
  playUrl: string;
  deploymentStatus?: DeploymentStatus;
  coverUrl?: string;
  views?: number;
  likes?: number;
  liked?: boolean;
  comments?: number;
  publishedAt: string;
  firstListedAt?: string;
  description?: string;
  /** On one's own page: whether the community lists it. */
  listed?: boolean;
  /** On one's own page: the local project folder it was shared from, if on this computer. */
  project?: string;
}

interface Creator {
  author: { id: string; name: string; avatarUrl?: string };
  likes: number;
  mine: boolean;
  games: Game[];
}

interface Comment {
  id: string;
  body: string;
  createdAt: string;
  author: string;
  authorId: string;
  avatarUrl?: string;
}

interface Filters {
  search: string;
  sort: "latest" | "views" | "likes";
  period: "all" | "week" | "month";
}

const DEFAULT_FILTERS: Filters = { search: "", sort: "latest", period: "all" };
/** The cloud's limit on a comment (COMMUNITY_COMMENT_MAX_LENGTH); the count shows from 100 before it. */
const COMMENT_MAX = 500;
const RELATED_GAMES_LIMIT = 10;
/** Initial bounded fetch size for the Community feed; expands to the full list only when needed (scrolling past it or filtering/sorting). */
const COMMUNITY_INITIAL_LIMIT = 50;
/** How old a cached community read may get before remounting reloads it. */
const REFRESH_AFTER_MS = 5 * 60_000;
/** Minimum interval between silent refreshes when returning to the window via focus or visibility. */
const FOCUS_REFRESH_MS = 30_000;
/** When each kept community key was last fetched, and any in-flight request for it, so remounts and concurrent callers reuse it. */
const keptAt = new Map<string, number>();
const inFlight = new Map<string, Promise<unknown>>();
/** Community keys whose full list has already been loaded (either all games fit under the initial limit, or expanded on demand). */
const fullCommunityKeys = new Set<string>();

/** Marks cached community reads stale so the next visit reloads fresh data from the cloud. */
export function invalidateCommunityCache(): void {
  keptAt.clear();
  fullCommunityKeys.clear();
}

registerShareCacheInvalidator(invalidateCommunityCache);

const count = (value: number) => new Intl.NumberFormat(language(), { notation: "compact", maximumFractionDigits: 1 }).format(value);
const day = (value: string) => new Date(value).toLocaleDateString(language(), { year: "numeric", month: "short", day: "numeric" });
const creatorPath = (id: string) => `/community/creators/${encodeURIComponent(id)}`;
const readable = (url: string) => url.replace(/^[a-z]+:\/\//i, "");


/** OhMyGame's filterCommunityGames: words in the title, description or maker; first listed in the period; sorted. */
function filtered(games: Game[], filters: Filters, options: { now?: number; demoteDegraded?: boolean } = {}): Game[] {
  return filterCommunityGames(games, filters, options);
}

/** Who is signed in ("" for nobody), undefined until known: likes and one's own games depend on it. */
function useAccount(): string | undefined {
  const user = useUser();
  return user === undefined ? undefined : (user?.id ?? "");
}

/**
 * Reads once the account is known (`key` names what and for whom), reusing fresh cached data across remounts and
 * deduplicating concurrent reads for the same key. `attempt > 0` forces a reload (retry, refresh, or stale tab return).
 */
function useKeptRead<T>(key: string | undefined, read: () => Promise<T>, attempt: number, options: { skip?: boolean } = {}) {
  const { skip = false } = options;
  const [value, setValue] = useState(() => (key ? kept<T>(key) : undefined));
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<{ message: string; missing: boolean; unavailable: boolean }>();
  useEffect(() => {
    if (!key) return;
    const cached = kept<T>(key);
    setValue(cached);
    setFailed(undefined);
    if (skip) {
      setLoading(false);
      return;
    }
    const fetchedAt = keptAt.get(key);
    if (attempt === 0 && cached !== undefined && fetchedAt !== undefined && Date.now() - fetchedAt < REFRESH_AFTER_MS) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    let request = inFlight.get(key) as Promise<T> | undefined;
    if (!request) {
      const started = read().finally(() => {
        if (inFlight.get(key) === started) inFlight.delete(key);
      });
      inFlight.set(key, started);
      request = started;
    }
    request.then(
      (next) => {
        keptAt.set(key, Date.now());
        keep(key, next);
        if (!current) return;
        setValue(next);
        setLoading(false);
      },
      (cause: Error & { body?: { code?: string; retryable?: boolean } }) => {
        if (!current) return;
        setFailed({ message: cause.message, missing: cause.body?.code === "not_found", unavailable: cause.body?.code === "unavailable" && cause.body?.retryable === false });
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [key, attempt, skip]);
  const update = (change: (value: T) => T) => setValue((previous) => (previous === undefined || !key ? previous : keep(key, change(previous))));
  /** In place of what was read: one's own unlisted game, which only one's page has, edited. */
  const set = (next: T) => key && setValue(keep(key, next));
  return { value, loading, failed, update, set };
}

/** Silently refreshes a cached community view when the window regains focus or becomes visible, throttled to avoid spam. */
function useFocusRefresh(key: string | undefined, loading: boolean, onRefresh: () => void): void {
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const lastAttemptRef = useRef(0);
  useEffect(() => {
    if (!key) return;
    const refreshIfStale = () => {
      if (document.hidden || loadingRef.current || inFlight.has(key)) return;
      const fetchedAt = keptAt.get(key);
      if (fetchedAt === undefined) return;
      const last = Math.max(fetchedAt, lastAttemptRef.current);
      if (Date.now() - last < FOCUS_REFRESH_MS) return;
      lastAttemptRef.current = Date.now();
      refreshRef.current();
    };
    window.addEventListener("focus", refreshIfStale);
    document.addEventListener("visibilitychange", refreshIfStale);
    return () => {
      window.removeEventListener("focus", refreshIfStale);
      document.removeEventListener("visibilitychange", refreshIfStale);
    };
  }, [key]);
}

/** A game changed on one page (a like, a comment, a republish), in what the others keep for this account, so they show it. */
function changedEverywhere(account: string, game: Game) {
  const merged = (each: Game) => {
    if (each.id === game.id) return { ...each, ...game, listed: game.listed ?? each.listed, project: game.project ?? each.project };
    return game.project && each.project === game.project ? { ...each, project: undefined } : each;
  };
  const list = kept<Game[]>(`community:${account}`);
  if (list) keep(`community:${account}`, list.map(merged));
  const creator = kept<Creator>(`creator:${account}:${game.authorId}`);
  if (creator) keep(`creator:${account}:${game.authorId}`, { ...creator, games: creator.games.map(merged) });
  if (kept(`community-game:${account}:${game.id}`)) keep(`community-game:${account}:${game.id}`, game);
}

/** One's own game unpublished on one page, out of what the others keep for this account. */
function goneEverywhere(account: string, game: Game) {
  const list = kept<Game[]>(`community:${account}`);
  if (list) keep(`community:${account}`, list.filter((each) => each.id !== game.id));
  const creator = kept<Creator>(`creator:${account}:${game.authorId}`);
  if (creator) keep(`creator:${account}:${game.authorId}`, { ...creator, likes: creator.likes - (game.likes ?? 0), games: creator.games.filter((each) => each.id !== game.id) });
  keep(`community-game:${account}:${game.id}`, undefined);
  keptAt.delete(`community-game:${account}:${game.id}`);
}

// The list's filters and scroll stay while the app is open, as OhMyGame's.
let lastFilters = DEFAULT_FILTERS;
let lastScroll = 0;

export function Community() {
  const account = useAccount();
  const user = useUser();
  const [attempt, setAttempt] = useState(0);
  const key = account === undefined ? undefined : `community:${account}`;
  const [filters, setFilters] = useState(lastFilters);
  const needsFull = filters.sort !== "latest" || filters.period !== "all" || filters.search.trim().length > 0;
  const { value: games, loading, failed, update } = useKeptRead<Game[]>(
    key,
    async () => {
      const fetchAll = Boolean(needsFull || (key && fullCommunityKeys.has(key)));
      const list = (
        (await engine.run("community", { ...(fetchAll ? {} : { limit: COMMUNITY_INITIAL_LIMIT }), ...(attempt > 0 ? { refresh: true } : {}) })).data as { games: Game[] }
      ).games;
      if (key && (fetchAll || list.length < COMMUNITY_INITIAL_LIMIT)) fullCommunityKeys.add(key);
      return list;
    },
    attempt,
  );
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    lastFilters = filters;
  }, [filters]);
  // Silently refresh when the window regains focus or returns to the foreground after the throttle interval.
  useFocusRefresh(key, loading, () => {
    if (key && (!games || games.length < COMMUNITY_INITIAL_LIMIT)) fullCommunityKeys.delete(key);
    setAttempt((value) => value + 1);
  });
  // Back from a game, the list is where it was.
  useLayoutEffect(() => {
    const scroller = section.current?.closest(".sidebar-page");
    if (!scroller) return;
    scroller.scrollTop = lastScroll;
    const save = () => (lastScroll = scroller.scrollTop);
    scroller.addEventListener("scroll", save, { passive: true });
    return () => scroller.removeEventListener("scroll", save);
  }, []);
  const changed = (game: Game) => {
    update((list) => list.map((each) => (each.id === game.id ? game : each)));
    if (account !== undefined) changedEverywhere(account, game);
  };
  const shown = games ? filtered(games, filters) : [];
  const page = useListPage(shown.length, { keepAs: "community-games" });
  // When the initial bounded batch was full (50 games) and the user scrolls to its end or filters/sorts, expand to the full list once.
  const expandFull = Boolean(key && games && !loading && games.length >= COMMUNITY_INITIAL_LIMIT && !fullCommunityKeys.has(key) && (needsFull || page.limit >= games.length));
  useEffect(() => {
    if (!expandFull || !key) return;
    let live = true;
    const fullKey = `${key}:full`;
    let request = inFlight.get(fullKey) as Promise<Game[]> | undefined;
    if (!request) {
      const started = engine
        .run("community", {})
        .then((result) => (result.data as { games: Game[] }).games)
        .finally(() => {
          if (inFlight.get(fullKey) === started) inFlight.delete(fullKey);
        });
      inFlight.set(fullKey, started);
      request = started;
    }
    request.then(
      (list) => {
        fullCommunityKeys.add(key);
        keptAt.set(key, Date.now());
        if (live) update(() => list);
        else keep(key, list);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [expandFull, key]);

  return (
    <PageFrame active="community">
      <div className="community-page-body page-wide">
        <section ref={section} className="community-section community-list" aria-labelledby="community-heading">
          {/* The sidebar names the page; the filters start it. */}
          <h1 id="community-heading" className="visually-hidden">
            {t("sidebar.community")}
          </h1>
          {!(failed && !games) ? (
            <header className="community-section-head is-sticky">
              <div className="community-filters">
                <SortChips filters={filters} onChange={setFilters} />
                {games ? (
                  <span className="visually-hidden" role="status">
                    {t("community.gameCount", { count: shown.length })}
                  </span>
                ) : null}
                <div className="community-filters-end">
                  <Select<Filters["period"]>
                    label={t("community.firstListed")}
                    value={filters.period}
                    onChange={(period) => setFilters({ ...filters, period })}
                    options={[
                      { value: "all", label: t("community.anyTime") },
                      { value: "week", label: t("community.pastWeek") },
                      { value: "month", label: t("community.pastMonth") },
                    ]}
                  />
                  <SearchInput value={filters.search} onChange={(search) => setFilters({ ...filters, search })} label={t("community.search")} placeholder={t("community.searchPlaceholder")} />
                  <Button icon={<Gamepad2 size="sm" />} disabled={user === undefined} onClick={() => (user ? navigate(creatorPath(user.id)) : openSignIn())}>
                    {t("community.myGames")}
                  </Button>
                </div>
              </div>
            </header>
          ) : null}
          {failed && !games ? (
            <State
              tone={failed.unavailable ? undefined : "error"}
              action={failed.unavailable ? undefined : <Button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>}
            >
              {failed.message}
            </State>
          ) : !games ? (
            <GridSkeleton count={8} />
          ) : games.length === 0 ? (
            <State art={<GameIcon name="ghost" tone="neutral" size={40} />} action={<Button size="sm" onClick={() => navigate("/projects")}>{t("community.publishFromProjects")}</Button>}>
              {t("community.empty")}
            </State>
          ) : shown.length === 0 ? (
            <State icon={<Search size="md" />} action={<Button size="sm" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort })}>{t("community.clearFilters")}</Button>}>
              {t("community.noMatches")}
            </State>
          ) : (
            <>
              <div className="community-grid">
                {shown.slice(0, page.limit).map((game) => (
                  <GameCard key={game.id} game={game} onChange={changed} emphasis={filters.sort === "latest" ? undefined : filters.sort} />
                ))}
              </div>
              {page.more}
            </>
          )}
        </section>
      </div>
    </PageFrame>
  );
}

/** Newest, most viewed or most liked first. */
function SortChips({ filters, onChange }: { filters: Filters; onChange: (filters: Filters) => void }) {
  return (
    <FilterChips<Filters["sort"]>
      label={t("community.sortBy")}
      value={[filters.sort]}
      onChange={(sorts) => onChange({ ...filters, sort: sorts.find((sort) => sort !== filters.sort) ?? filters.sort })}
      options={[
        { value: "latest", label: t("community.latestListed") },
        { value: "views", label: t("community.mostViewed") },
        { value: "likes", label: t("community.mostLiked") },
      ]}
    />
  );
}

/** Cards' shapes where they will be, while the first read runs. */
function GridSkeleton({ count: cards }: { count: number }) {
  return (
    <div className="community-grid" aria-busy="true" aria-label={t("community.loading")}>
      {Array.from({ length: cards }, (_, index) => (
        <div className="community-card community-card-skeleton" key={index}>
          <Skeleton height="auto" radius={12} />
          <Skeleton width="62%" height={16} />
          <Skeleton width="38%" height={16} />
        </div>
      ))}
    </div>
  );
}

/** Empty and error states, centered where the grid would be, as OhMyGame's CommunityState. */
function State({ children, tone, art, icon, action }: { children: ReactNode; tone?: "error"; art?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="community-state">
      <Empty fill tone={tone} art={art} icon={icon} title={children} action={action} />
    </div>
  );
}

/** A page under the list (a game, a maker) starts with the way back to it and optional right-side actions. */
function Back({ actions }: { actions?: ReactNode }) {
  return (
    <header className="community-page-head">
      <Button variant="ghost" className="community-back" icon={<ArrowLeft size="sm" />} onClick={() => navigate("/community")}>
        {t("sidebar.community")}
      </Button>
      {actions ? <span className="community-page-head-actions">{actions}</span> : null}
    </header>
  );
}

/**
 * The cover is the card and the text sits under it; the title's link covers the whole card, the maker's link and the
 * heart sit above it. On a maker's page the maker is the page's, so a card shows when it was listed instead.
 * Views and likes sit together at the end; zero counts stay quiet unless that metric is the active sort order.
 */
function GameCard({
  game,
  onChange,
  maker = true,
  mine = false,
  emphasis,
  menu,
}: {
  game: Game;
  onChange: (game: Game) => void;
  maker?: boolean;
  mine?: boolean;
  emphasis?: "views" | "likes";
  menu?: ReactNode;
}) {
  const [broken, setBroken] = useState(false);
  const href = `/community/${encodeURIComponent(game.id)}`;
  const showViews = game.listed !== false && game.views !== undefined && (game.views > 0 || emphasis === "views");
  const ownerStatusBadge =
    mine && game.deploymentStatus === "suspended" ? (
      <Badge tone="danger">{t("community.suspended")}</Badge>
    ) : mine && game.deploymentStatus === "degraded" ? (
      <Badge tone="warning">{t("community.needsUpdate")}</Badge>
    ) : !mine && game.deploymentStatus === "degraded" ? (
      <Badge tone="outline">{t("community.updating")}</Badge>
    ) : null;
  return (
    <article className="community-card">
      {game.coverUrl && !broken ? (
        <span className="community-card-cover" aria-hidden="true">
          <img src={game.coverUrl} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
        </span>
      ) : (
        <span className="community-card-cover is-empty" aria-hidden="true">
          <Gamepad2 size={28} />
        </span>
      )}
      <h2 className="community-card-title">
        <a className="community-card-open" href={href} onClick={(event) => follow(event, href)}>
          {game.title}
        </a>
      </h2>
      <div className="community-card-meta">
        {maker ? (
          <CreatorLink game={game} />
        ) : game.listed === false || ownerStatusBadge ? (
          <span className="community-card-badges">
            {game.listed === false ? <Badge tone="outline">{t("community.unlisted")}</Badge> : null}
            {ownerStatusBadge}
          </span>
        ) : (
          <span className="community-card-date">{day(game.firstListedAt ?? game.publishedAt)}</span>
        )}
        <span className="community-card-end">
          {maker && game.deploymentStatus === "degraded" ? <Badge tone="outline">{t("community.updating")}</Badge> : null}
          {showViews ? (
            <span className={`community-count community-views${emphasis === "views" ? " is-emphasized" : ""}`} aria-label={t("community.views", { count: game.views! })}>
              <Eye size="sm" />
              {count(game.views!)}
            </span>
          ) : null}
          {game.listed === false ? null : <Like game={game} onChange={onChange} hideZero={emphasis !== "likes"} emphasized={emphasis === "likes"} />}
          {menu}
        </span>
      </div>
    </article>
  );
}

function Avatar({ name, url, large = false }: { name: string; url?: string; large?: boolean }) {
  const [brokenUrl, setBrokenUrl] = useState<string>();
  const className = `community-avatar${large ? " is-large" : ""}`;
  return url && brokenUrl !== url ? (
    <img
      className={className}
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setBrokenUrl(url)}
    />
  ) : (
    <span className={className} aria-hidden="true">
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** The maker, linking to their page. */
function CreatorLink({ game }: { game: Game }) {
  const href = creatorPath(game.authorId);
  const content = (
    <>
      <Avatar name={game.author} url={game.avatarUrl} />
      <span>{game.author}</span>
    </>
  );
  return game.authorId ? (
    <a className="community-creator" href={href} onClick={(event) => follow(event, href)}>
      {content}
    </a>
  ) : (
    <span className="community-creator">{content}</span>
  );
}

/** The heart and the count: liked at once, put back if the cloud says no. Signed out, it asks to sign in. */
function Like({ game, onChange, hideZero = false, emphasized = false }: { game: Game; onChange: (game: Game) => void; hideZero?: boolean; emphasized?: boolean }) {
  const user = useUser();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  if (game.likes === undefined) return null;
  const quiet = hideZero && game.likes === 0 && !game.liked;
  async function toggle() {
    if (!user) return openSignIn();
    const liked = !game.liked;
    setBusy(true);
    setFailed(undefined);
    onChange({ ...game, liked, likes: game.likes! + (liked ? 1 : -1) });
    try {
      const result = (await engine.run("community_like", { id: game.id, off: !liked }, { yes: true })).data as { liked: boolean; likes: number; views: number };
      onChange({ ...game, liked: result.liked, likes: result.likes, views: result.views });
    } catch (cause) {
      onChange(game);
      setFailed((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="community-stats">
      <button
        type="button"
        className={`community-count community-like${game.liked ? " is-liked" : ""}${emphasized ? " is-emphasized" : ""}${quiet ? " is-zero" : ""}`}
        aria-pressed={Boolean(game.liked)}
        aria-label={t("community.likes", { count: game.likes })}
        disabled={busy || user === undefined}
        onClick={() => void toggle()}
      >
        <Heart size="sm" />
        {quiet ? null : count(game.likes)}
      </button>
      {failed ? (
        <span className="community-like-error" role="alert">
          {failed}
        </span>
      ) : null}
    </span>
  );
}

/** A maker's page (/community/creators/<id>): who they are, their games' views and likes in all, and their games. */
export function CommunityCreator({ id }: { id: string }) {
  const account = useAccount();
  const toast = useToast();
  const [attempt, setAttempt] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const key = account === undefined ? undefined : `creator:${account}:${id}`;
  const { value: creator, loading, failed, update } = useKeptRead<Creator>(
    key,
    async () => {
      const data = (await engine.run("community_creator", { id })).data as Creator;
      if (data.mine && account) {
        const projectsKey = `shared-projects:${account}`;
        keep(projectsKey, new Map(data.games.flatMap((each) => (each.project ? [[each.id, each.project] as const] : []))));
        keptAt.set(projectsKey, Date.now());
      }
      return data;
    },
    attempt,
  );
  useFocusRefresh(key, loading, () => setAttempt((value) => value + 1));
  const changed = useCallback(
    (game: Game) => {
      update((profile) => ({
        ...profile,
        likes: profile.likes + (game.likes ?? 0) - (profile.games.find((each) => each.id === game.id)?.likes ?? 0),
        games: profile.games.map((each) => {
          if (each.id === game.id) return { ...game, listed: game.listed ?? each.listed, project: game.project ?? each.project };
          return game.project && each.project === game.project ? { ...each, project: undefined } : each;
        }),
      }));
      if (account !== undefined) changedEverywhere(account, game);
    },
    [account, update],
  );
  useEffect(() => {
    const onRepaired = (event: Event) => {
      const list = (event as CustomEvent<ShareReconcileRepaired[]>).detail ?? [];
      if (!list.length) return;
      const byId = new Map(list.map((item) => [item.gameId, item]));
      update((profile) => ({
        ...profile,
        games: profile.games.map((each) => {
          const hit = byId.get(each.id);
          return hit ? { ...each, deploymentStatus: "ready", url: hit.url, playUrl: hit.playUrl, project: hit.project } : each;
        }),
      }));
    };
    window.addEventListener("omg-shares-repaired", onRepaired);
    return () => window.removeEventListener("omg-shares-repaired", onRepaired);
  }, [update]);
  // The other pages' copies first: this page's then keeps its own over the profile's.
  const gone = (game: Game) => {
    if (account !== undefined) goneEverywhere(account, game);
    update((profile) => ({ ...profile, likes: profile.likes - (game.likes ?? 0), games: profile.games.filter((each) => each.id !== game.id) }));
    setFilters(DEFAULT_FILTERS);
  };
  const degradedGames = creator?.mine ? creator.games.filter((game) => game.deploymentStatus === "degraded") : [];
  const syncableGames = degradedGames.filter((game) => Boolean(game.project));
  const syncAllDegraded = async () => {
    if (syncing || !syncableGames.length) return;
    setSyncing(true);
    try {
      const response = await engine.run("share_reconcile", { autoOnly: false, gameIds: syncableGames.map((game) => game.id) });
      const data = response.data as ShareReconcileResult;
      if (data.repaired.length > 0) {
        const nowIso = new Date().toISOString();
        for (const item of data.repaired) {
          const current = creator?.games.find((each) => each.id === item.gameId);
          if (current) {
            changed({ ...current, deploymentStatus: "ready", url: item.url, playUrl: item.playUrl, publishedAt: nowIso, project: item.project });
          }
        }
        notifySharesRepaired(data.repaired);
        toast({
          tone: "success",
          title:
            data.repaired.length === 1
              ? t("community.restoredOne", { title: data.repaired[0]!.title })
              : t("community.restoredMany", { count: data.repaired.length }),
        });
      }
      if (data.failed.length > 0) {
        toast({
          tone: "danger",
          title: t("community.restoreFailed", { count: data.failed.length }),
          description: data.failed[0]!.error,
        });
      }
    } catch (cause) {
      toast({ tone: "danger", title: t("community.restoreFailed", { count: syncableGames.length }), description: (cause as Error).message });
    } finally {
      setSyncing(false);
    }
  };
  const views = creator?.games.every((game) => game.views !== undefined) ? creator.games.reduce((sum, game) => sum + game.views!, 0) : undefined;
  const shown = creator ? filtered(creator.games, filters, { demoteDegraded: !creator.mine }) : [];
  const page = useListPage(shown.length);
  return (
    <PageFrame active="community">
      <div className="community-page-body page-wide">
        <Back
          actions={
            <IconButton label={t("common.refresh")} disabled={loading} onClick={() => setAttempt((value) => value + 1)}>
              <RefreshCw size="sm" className={loading ? "spin" : undefined} />
            </IconButton>
          }
        />
        {failed && !creator ? (
          <State tone={failed.missing ? undefined : "error"} icon={<Gamepad2 size="md" />} action={failed.missing ? undefined : <Button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>}>
            {failed.missing ? t("community.creatorMissing") : failed.message}
          </State>
        ) : (
          <>
            {creator ? (
              <header className="community-profile">
                <Avatar name={creator.author.name} url={creator.author.avatarUrl} large />
                <div className="community-profile-text">
                  <h1>
                    {creator.author.name}
                    {creator.mine ? <small className="community-my-profile-tag">{t("community.myProfile")}</small> : null}
                  </h1>
                  <p>{[creator.games.length === 1 ? t("community.oneGame") : t("community.publishedGames", { count: count(creator.games.length) }), ...(views !== undefined ? [t("community.views", { count: count(views) })] : []), t("community.likes", { count: count(creator.likes) })].join(" · ")}</p>
                </div>
              </header>
            ) : (
              <header className="community-profile" aria-busy="true" aria-label={t("community.loadingProfile")}>
                <Skeleton width={56} height={56} radius={28} />
                <div className="community-profile-text">
                  <Skeleton width={180} height={22} />
                  <Skeleton width={240} />
                </div>
              </header>
            )}
            {degradedGames.length > 0 ? (
              <ShareHealthBanner
                className="community-health-alert"
                title={
                  degradedGames.length === 1
                    ? t("community.degradedBannerOne")
                    : t("community.degradedBannerMany", { count: degradedGames.length })
                }
                action={
                  syncableGames.length > 0 ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={syncing}
                      icon={syncing ? <Spinner size="sm" /> : <Upload size="sm" />}
                      onClick={() => void syncAllDegraded()}
                    >
                      {syncing
                        ? t("community.syncingBuilds")
                        : syncableGames.length === 1
                          ? t("community.syncOneBuild")
                          : t("community.syncAllBuilds", { count: syncableGames.length })}
                    </Button>
                  ) : undefined
                }
              >
                {syncableGames.length === degradedGames.length
                  ? t("community.degradedBannerMatched", { matched: syncableGames.length })
                  : syncableGames.length > 0
                    ? t("community.degradedBannerPartial", { matched: syncableGames.length, total: degradedGames.length })
                    : t("community.degradedBannerUnmatched")}
              </ShareHealthBanner>
            ) : null}
            <section className="community-section" aria-label={t("community.games")}>
              {creator && creator.games.length > 1 ? (
                <div className="community-filters">
                  <SortChips filters={filters} onChange={setFilters} />
                  <div className="community-filters-end">
                    <SearchInput value={filters.search} onChange={(search) => setFilters({ ...filters, search })} label={t("community.search")} placeholder={t("community.searchGames")} />
                  </div>
                </div>
              ) : null}
              {!creator ? (
                <GridSkeleton count={4} />
              ) : !creator.games.length ? (
                <State art={<GameIcon name="ghost" tone="neutral" size={40} />} action={creator.mine ? <Button size="sm" onClick={() => navigate("/projects")}>{t("community.publishFromProjects")}</Button> : undefined}>
                  {t("community.empty")}
                </State>
              ) : !shown.length ? (
                <State icon={<Search size="md" />}>{t("community.noMatches")}</State>
              ) : (
                <>
                  <div className="community-grid">
                    {shown.slice(0, page.limit).map((game) => (
                      <GameCard
                        key={game.id}
                        game={game}
                        onChange={changed}
                        maker={false}
                        mine={creator.mine}
                        emphasis={filters.sort === "latest" ? undefined : filters.sort}
                        menu={creator.mine ? <OwnerMenu game={game} project={game.project} onChange={changed} onGone={() => gone(game)} /> : undefined}
                      />
                    ))}
                  </div>
                  {page.more}
                </>
              )}
            </section>
          </>
        )}
      </div>
    </PageFrame>
  );
}

const EMPTY_PROJECTS = new Map<string, string>();

/** Where one's shared games came from on this computer (`omg share list`), cached per account for Open project. */
function useSharedProjectsState(on: boolean, account: string | undefined): { projects: Map<string, string>; loading: boolean } {
  const key = on && account ? `shared-projects:${account}` : undefined;
  const { value, failed } = useKeptRead<Map<string, string>>(
    key,
    async () => {
      const result = await engine.run("shares", {});
      return new Map((result.data as { shares: { id: string; project?: string }[] }).shares.flatMap((each) => (each.project ? [[each.id, each.project] as const] : [])));
    },
    0,
  );
  return { projects: value ?? EMPTY_PROJECTS, loading: Boolean(key) && value === undefined && !failed };
}

/**
 * One's own game's menu, on its page and its card, as OhMyGame's (community-game-actions.tsx): edit its title and
 * description (`omg share edit`), open the project it came from, publish an update from it (or pick a local project to
 * take over updates), and unpublish it (`omg share remove`).
 */
function OwnerMenu({ game, project, onChange, onGone }: { game: Game; project?: string; onChange: (game: Game) => void; onGone: () => void }) {
  const account = useAccount();
  const [editing, setEditing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [publishing, setPublishing] = useState<{ root: string; title: string; description: string }>();
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const restoreBuild = async () => {
    if (restoring || !project) return;
    setRestoring(true);
    try {
      const response = await engine.run("share_reconcile", { autoOnly: false, gameIds: [game.id] });
      const data = response.data as ShareReconcileResult;
      const hit = data.repaired[0];
      if (hit) {
        onChange({ ...game, deploymentStatus: "ready", url: hit.url, playUrl: hit.playUrl, publishedAt: new Date().toISOString(), project: hit.project });
        notifySharesRepaired(data.repaired);
        toast({ tone: "success", title: t("community.restoredOne", { title: hit.title }) });
      } else if (data.failed[0]) {
        toast({ tone: "danger", title: t("community.restoreFailed", { count: 1 }), description: data.failed[0].error });
      } else {
        setPublishing({ root: project, title: game.title, description: game.description ?? "" });
      }
    } catch (cause) {
      toast({ tone: "danger", title: t("community.restoreFailed", { count: 1 }), description: (cause as Error).message });
    } finally {
      setRestoring(false);
    }
  };
  const unpublish = async () => {
    if (!(await confirm({ title: t("community.unpublishTitle", { title: game.title }), description: t("community.unpublishDescription"), confirmLabel: t("community.unpublish"), danger: true }))) return;
    try {
      await engine.run("unshare", { game: game.id }, { yes: true });
      onGone();
    } catch (cause) {
      toast({ title: t("community.unpublishFailed"), description: (cause as Error).message, tone: "danger" });
    }
  };
  const items: MenuEntry[] = [
    ...(game.deploymentStatus === "degraded" && project
      ? [{ label: restoring ? t("community.syncingBuilds") : t("community.restoreBuild"), icon: restoring ? <Spinner size="sm" /> : <Upload size="sm" />, disabled: restoring, onSelect: () => void restoreBuild() }]
      : []),
    { label: t("community.editGame"), icon: <Pencil size="sm" />, onSelect: () => setEditing(true) },
    ...(project ? [{ label: t("community.openProject"), icon: <FolderOpen size="sm" />, onSelect: () => navigate(projectPath({ name: pathName(project) })) }] : []),
    "separator",
    { label: t("community.unpublish"), icon: <CircleStop size="sm" />, danger: true, onSelect: () => void unpublish() },
  ];
  return (
    <>
      <DropdownMenu
        placement="bottom-end"
        items={items}
        trigger={(props) => (
          <IconButton {...props} size="sm" label={t("community.moreActions")}>
            <MoreHorizontal size="sm" />
          </IconButton>
        )}
      />
      {editing ? (
        <EditGame
          game={game}
          project={project}
          onClose={() => setEditing(false)}
          onSaved={(about) => {
            setEditing(false);
            onChange({ ...game, ...about });
          }}
          onPublish={(root, about) => {
            setEditing(false);
            setPublishing({ root, ...about });
          }}
        />
      ) : null}
      {publishing ? (
        <Suspense fallback={null}>
          <LazyPublishDialog
            client={projectClient(publishing.root)}
            root={publishing.root}
            targetGameId={game.id}
            initialEditing
            initialTitle={publishing.title}
            initialDescription={publishing.description}
            onClose={() => setPublishing(undefined)}
            onPublished={(updated) => {
              if (account) {
                const projectsKey = `shared-projects:${account}`;
                const next = new Map(kept<Map<string, string>>(projectsKey));
                for (const [id, mapped] of next) if (mapped === publishing.root) next.delete(id);
                next.set(game.id, publishing.root);
                keep(projectsKey, next);
                keptAt.set(projectsKey, Date.now());
              }
              onChange({ ...game, title: updated.title, description: updated.description, url: updated.url, ...(updated.playUrl ? { playUrl: updated.playUrl } : {}), deploymentStatus: "ready", listed: true, project: publishing.root });
            }}
            onRenamed={(renamed) => onChange({ ...game, url: renamed.url })}
          />
        </Suspense>
      ) : null}
      {confirmDialog}
    </>
  );
}

/** Edit game: what the community shows for it; jumps to its local project or lets you pick one here to publish an update. */
function EditGame({
  game,
  project,
  onClose,
  onSaved,
  onPublish,
}: {
  game: Game;
  project?: string;
  onClose: () => void;
  onSaved: (about: { title: string; description: string }) => void;
  onPublish?: (root: string, about: { title: string; description: string }) => void;
}) {
  const form = useId();
  const projects = useProjects();
  const localProjects = (projects ?? []).filter((each) => !each.missing && !each.plugin);
  const [pickedProject, setPickedProject] = useState("");
  const [title, setTitle] = useState(game.title);
  const [description, setDescription] = useState(game.description ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFailed(undefined);
    try {
      const saved = (await engine.run("share_edit", { game: game.id, title: title.trim(), description: description.trim() }, { yes: true })).data as { title: string; description: string };
      onSaved({ title: saved.title, description: saved.description });
    } catch (cause) {
      setFailed((cause as Error).message);
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="md"
      title={t("community.editGame")}
      description={project || localProjects.length > 0 ? undefined : t("community.editHint")}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={form} disabled={busy || !title.trim()} aria-busy={busy || undefined} icon={busy ? <Spinner size="sm" aria-hidden="true" /> : undefined}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form id={form} className="publish-form" onSubmit={(event) => void save(event)}>
        <Field label={t("share.name")}>{(props) => <Input {...props} value={title} maxLength={200} required disabled={busy} onChange={(event) => setTitle(event.target.value)} />}</Field>
        <Field label={t("share.description")}>
          {(props) => <Textarea {...props} value={description} maxLength={2000} rows={4} disabled={busy} placeholder={t("share.descriptionPlaceholder")} onChange={(event) => setDescription(event.target.value)} />}
        </Field>
        {project ? (
          <div className="community-editor-links">
            <Button
              size="sm"
              variant="ghost"
              icon={<FolderOpen size="sm" />}
              disabled={busy}
              onClick={() => {
                onClose();
                navigate(projectPath({ name: pathName(project) }));
              }}
            >
              {t("community.openProject")}
            </Button>
            {onPublish ? (
              <Button size="sm" variant="ghost" icon={<Upload size="sm" />} disabled={busy || !title.trim()} onClick={() => onPublish(project, { title: title.trim(), description: description.trim() })}>
                {t("share.again")}
              </Button>
            ) : null}
          </div>
        ) : onPublish && localProjects.length > 0 ? (
          <Field label={t("community.updateFromProject")}>
            {({ id }) => (
              <div className="community-editor-relink">
                <Select
                  id={id}
                  size="sm"
                  label={t("community.updateFromProject")}
                  placeholder={t("community.chooseProject")}
                  value={pickedProject || undefined}
                  disabled={busy}
                  onChange={setPickedProject}
                  options={localProjects.map((each) => ({ value: each.root, label: projectDisplayName(each) }))}
                />
                <Button size="sm" variant="ghost" icon={<Upload size="sm" />} disabled={busy || !pickedProject || !title.trim()} onClick={() => onPublish(pickedProject, { title: title.trim(), description: description.trim() })}>
                  {t("share.again")}
                </Button>
              </div>
            )}
          </Field>
        ) : null}
        {failed ? (
          <p className="publish-error" role="alert">
            {failed}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

/** The game in the desktop shell on macOS: the shell's own view over this box (native-game.tsx), as the project's. */
function NativePlayer({ url, title }: { url: string; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const still = useNativeGame(box, url, 0);
  return (
    <div ref={box} className="community-player-native" role="region" aria-label={title}>
      {still ? <img className="preview-frame-still" src={still} alt="" /> : null}
    </div>
  );
}

/**
 * Role-aware stage placeholder when a published game's online build is degraded: visitors see a gentle "being updated"
 * notice without technical jargon, while the creator gets direct 1-click sync or republish actions right on the stage.
 */
function DegradedGameStage({
  game,
  account,
  mine,
  project,
  resolvingProject,
  refreshing,
  onRefresh,
  onChange,
}: {
  game: Game;
  account: string | undefined;
  mine: boolean;
  project?: string;
  resolvingProject: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onChange: (game: Game) => void;
}) {
  const [restoring, setRestoring] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [publishing, setPublishing] = useState<{ root: string; title: string; description: string }>();
  const toast = useToast();

  const restoreBuild = async () => {
    if (restoring || !project) return;
    setRestoring(true);
    try {
      const response = await engine.run("share_reconcile", { autoOnly: false, gameIds: [game.id] });
      const data = response.data as ShareReconcileResult;
      const hit = data.repaired[0];
      if (hit) {
        onChange({ ...game, deploymentStatus: "ready", url: hit.url, playUrl: hit.playUrl, publishedAt: new Date().toISOString(), project: hit.project });
        notifySharesRepaired(data.repaired);
        toast({ tone: "success", title: t("community.restoredOne", { title: hit.title }) });
      } else if (data.failed[0]) {
        toast({ tone: "danger", title: t("community.restoreFailed", { count: 1 }), description: data.failed[0].error });
      } else {
        setPublishing({ root: project, title: game.title, description: game.description ?? "" });
      }
    } catch (cause) {
      toast({ tone: "danger", title: t("community.restoreFailed", { count: 1 }), description: (cause as Error).message });
    } finally {
      setRestoring(false);
    }
  };

  if (account === undefined || (mine && resolvingProject)) {
    return <div className="community-player-status" aria-busy="true" />;
  }

  return (
    <div className="community-player-status" role="status">
      {mine ? (
        <Empty
          fill
          art={<GameIcon name="controller" tone="neutral" size={40} />}
          title={t("community.ownerStageTitle")}
          description={project ? t("community.ownerStageMatchedHint") : t("community.ownerStageUnmatchedHint")}
          action={
            project ? (
              <>
                <Button variant="primary" icon={restoring ? <Spinner size="sm" /> : <Upload size="sm" />} disabled={restoring} onClick={() => void restoreBuild()}>
                  {restoring ? t("community.syncingBuilds") : t("community.syncOneBuild")}
                </Button>
                <Button icon={<FolderOpen size="sm" />} disabled={restoring} onClick={() => navigate(projectPath({ name: pathName(project) }))}>
                  {t("community.openProject")}
                </Button>
              </>
            ) : (
              <Button variant="primary" icon={<Upload size="sm" />} onClick={() => setRelinking(true)}>
                {t("community.updateFromProject")}
              </Button>
            )
          }
        />
      ) : (
        <Empty
          fill
          art={<GameIcon name="controller" tone="neutral" size={40} />}
          title={t("community.updatingStageTitle")}
          description={t("community.updatingStageHint")}
          action={
            <Button icon={refreshing ? <Spinner size="sm" /> : <RefreshCw size="sm" />} disabled={refreshing} onClick={onRefresh}>
              {t("common.refresh")}
            </Button>
          }
        />
      )}
      {relinking ? (
        <EditGame
          game={game}
          project={project}
          onClose={() => setRelinking(false)}
          onSaved={(about) => {
            setRelinking(false);
            onChange({ ...game, ...about });
          }}
          onPublish={(root, about) => {
            setRelinking(false);
            setPublishing({ root, ...about });
          }}
        />
      ) : null}
      {publishing ? (
        <Suspense fallback={null}>
          <LazyPublishDialog
            client={projectClient(publishing.root)}
            root={publishing.root}
            targetGameId={game.id}
            initialEditing
            initialTitle={publishing.title}
            initialDescription={publishing.description}
            onClose={() => setPublishing(undefined)}
            onPublished={(updated) => {
              if (account) {
                const projectsKey = `shared-projects:${account}`;
                const next = new Map(kept<Map<string, string>>(projectsKey));
                for (const [mappedId, mapped] of next) if (mapped === publishing.root) next.delete(mappedId);
                next.set(game.id, publishing.root);
                keep(projectsKey, next);
                keptAt.set(projectsKey, Date.now());
              }
              onChange({
                ...game,
                title: updated.title,
                description: updated.description,
                url: updated.url,
                ...(updated.playUrl ? { playUrl: updated.playUrl } : {}),
                deploymentStatus: "ready",
                listed: true,
                project: publishing.root,
              });
            }}
            onRenamed={(renamed) => onChange({ ...game, url: renamed.url })}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/**
 * A game's page (/community/<id>): it plays here, under its title, maker, views and likes, then its comments and More
 * games, as on OhMyGame's. F toggles fullscreen; Share opens link + QR; the play button gives it a window of its own.
 */
export function CommunityGame({ id }: { id: string }) {
  const account = useAccount();
  const [attempt, setAttempt] = useState(0);
  const key = account === undefined ? undefined : `community-game:${account}:${id}`;
  // Opened from a list, the game shows at once from it; one's own unlisted game, which the community doesn't have, only
  // from one's page.
  const fallback =
    account === undefined
      ? undefined
      : (kept<Game[]>(`community:${account}`)?.find((each) => each.id === id) ?? kept<Creator>(`creator:${account}:${account}`)?.games.find((each) => each.id === id));
  const initial = (key ? kept<Game>(key) : undefined) ?? fallback;
  const unlisted = initial?.listed === false;
  // The loading screen covers the player until its game's page has loaded (the frame's, or the shell's view's).
  const [loaded, setLoaded] = useState<string>();
  const refreshedViewsFor = useRef<string | undefined>(undefined);
  const deferUntilLoad = Boolean(initial) && !unlisted && initial?.deploymentStatus !== "degraded" && attempt === 0;
  const { value: read, loading: readingGame, failed, set } = useKeptRead<Game>(
    key,
    async () => {
      const fresh = ((await engine.run("community", { id })).data as { game: Game }).game;
      if (account !== undefined) changedEverywhere(account, fresh);
      return fresh;
    },
    attempt,
    { skip: unlisted || deferUntilLoad },
  );
  const game = read ?? fallback;
  const [related, setRelated] = useState<Game[]>(() =>
    account === undefined ? [] : (kept<Game[]>(`community:${account}`) ?? []).filter((each) => each.id !== id).slice(0, RELATED_GAMES_LIMIT),
  );
  const player = useRef<HTMLDivElement>(null);
  const useNative = Boolean(game && nativeGame() && isNativeCommunityUrl(game.playUrl));
  const standaloneUrl = game ? standalonePlayUrl(game.playUrl) : undefined;
  const activeUrl = useNative ? standaloneUrl : game?.playUrl;
  const gameWindow = useGameWindow(standaloneUrl);
  const away = gameWindow.open;
  const [windowFailed, setWindowFailed] = useState<string>();
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    const heard = (event: Event) => setLoaded((event as CustomEvent<{ url: string }>).detail.url);
    addEventListener("omg-game-loaded", heard);
    return () => removeEventListener("omg-game-loaded", heard);
  }, []);

  // Refresh stats once after the game loads so the play server's new view count shows up (also for direct links and revisits within the cache TTL).
  useEffect(() => {
    if (!game || unlisted || account === undefined || !activeUrl || loaded !== activeUrl || refreshedViewsFor.current === activeUrl) return;
    refreshedViewsFor.current = activeUrl;
    setAttempt((value) => value + 1);
  }, [activeUrl, game, loaded, unlisted, account]);

  // More games below comments: show cached community games immediately, or load a small batch if opened directly.
  useEffect(() => {
    if (account === undefined) return;
    const cached = kept<Game[]>(`community:${account}`);
    if (cached?.length) {
      setRelated(cached.filter((each) => each.id !== id).slice(0, RELATED_GAMES_LIMIT));
      return;
    }
    let active = true;
    void engine
      .run("community", { limit: RELATED_GAMES_LIMIT + 2 })
      .then((result) => {
        if (!active) return;
        const list = (result.data as { games: Game[] }).games ?? [];
        setRelated(list.filter((each) => each.id !== id).slice(0, RELATED_GAMES_LIMIT));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [id, account]);

  // In the shell's view the game fills the window in full screen; Escape or the window's control ends it.
  const [filling, setFilling] = useState(false);
  useEffect(() => {
    if (!filling) return;
    const ended = () => setFilling(false);
    addEventListener("omg-game-fullscreen", ended);
    return () => {
      removeEventListener("omg-game-fullscreen", ended);
      void shellInvoke("game_fullscreen", { on: false }).catch(() => {});
    };
  }, [filling]);
  const toggleFullscreen = useCallback(() => {
    if (!useNative) {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void player.current?.requestFullscreen().catch(() => {});
      return;
    }
    const next = !filling;
    setFilling(next);
    void shellInvoke("game_fullscreen", { on: next }).catch(() => setFilling(false));
  }, [filling, useNative]);

  const isDegraded = game?.deploymentStatus === "degraded";

  // F toggles fullscreen while the page (not an input or dialog) has focus.
  useEffect(() => {
    if (!game || away || isDegraded) return;
    const onKey = (event: KeyboardEvent) => {
      if (isComposing(event) || event.key.toLowerCase() !== "f" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog']")) return;
      event.preventDefault();
      toggleFullscreen();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [game, away, isDegraded, toggleFullscreen]);

  const changed = useCallback(
    (next: Game) => {
      set(next);
      if (account !== undefined) changedEverywhere(account, next);
    },
    [account, set],
  );
  const changedRelated = (next: Game) => {
    setRelated((list) => list.map((each) => (each.id === next.id ? next : each)));
    if (account !== undefined) changedEverywhere(account, next);
  };
  useEffect(() => {
    if (!game) return;
    const onRepaired = (event: Event) => {
      const hit = ((event as CustomEvent<ShareReconcileRepaired[]>).detail ?? []).find((item) => item.gameId === game.id);
      if (!hit) return;
      changed({ ...game, deploymentStatus: "ready", url: hit.url, playUrl: hit.playUrl, project: hit.project });
    };
    window.addEventListener("omg-shares-repaired", onRepaired);
    return () => window.removeEventListener("omg-shares-repaired", onRepaired);
  }, [changed, game]);
  const mine = !!account && game?.authorId === account;
  const { projects, loading: resolvingProjects } = useSharedProjectsState(mine && !game?.project, account);
  const localProject = game ? (game.project ?? projects.get(game.id)) : undefined;

  const openShare = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    if (filling) {
      setFilling(false);
      void shellInvoke("game_fullscreen", { on: false }).catch(() => {});
    }
    setSharing(true);
  };

  async function popOut(close = false) {
    if (!game) return;
    setWindowFailed(undefined);
    try {
      await gameWindow.control({ title: game.title, close });
    } catch (cause) {
      setWindowFailed(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <PageFrame active="community">
      <div className="community-page-body community-game-page">
        <Back />
        {failed && !game ? (
          <State tone={failed.missing ? undefined : "error"} icon={<Gamepad2 size="md" />} action={failed.missing ? undefined : <Button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>}>
            {failed.missing ? t("community.gameMissing") : failed.message}
          </State>
        ) : (
          <div className="community-game">
            <div className={`community-player${filling ? " is-filling" : ""}`} ref={player}>
              <div className="community-player-stage">
                {game && away ? (
                  <div className="community-player-away" role="status">
                    <strong>{t("community.poppedOut")}</strong>
                    <div className="community-player-away-actions">
                      <Button onClick={() => void popOut(true)}>{t("community.playHere")}</Button>
                      {inShell() ? (
                        <Button variant="ghost" onClick={() => void popOut()}>
                          {t("community.showWindow")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : game && isDegraded ? (
                  <DegradedGameStage
                    game={game}
                    account={account}
                    mine={mine}
                    project={localProject}
                    resolvingProject={resolvingProjects}
                    refreshing={readingGame && attempt > 0}
                    onRefresh={() => setAttempt((value) => value + 1)}
                    onChange={changed}
                  />
                ) : game && useNative && standaloneUrl ? (
                  <NativePlayer url={standaloneUrl} title={game.title} />
                ) : game ? (
                  <iframe
                    src={game.playUrl}
                    title={game.title}
                    onLoad={() => setLoaded(game.playUrl)}
                    // A published game may open the OhMyGame sign-in popup, and save and copy what players make.
                    sandbox={GAME_IFRAME_SANDBOX}
                    allow={GAME_IFRAME_ALLOW}
                    referrerPolicy="no-referrer"
                  />
                ) : null}
                <GameLoader loading={!away && !isDegraded && loaded !== activeUrl} />
              </div>
            </div>
            {game ? (
              <div className="community-game-info">
                <div className="community-game-title">
                  <h1>{game.title}</h1>
                  <div className="community-game-byline">
                    <CreatorLink game={game} />
                    <span>{day(game.publishedAt)}</span>
                  </div>
                </div>
                <div className="community-game-actions">
                  {game.views !== undefined ? (
                    <span className="community-count community-views" aria-label={t("community.views", { count: game.views })}>
                      <Eye size="sm" />
                      {count(game.views)}
                    </span>
                  ) : null}
                  <Like game={game} onChange={changed} />
                  <IconButton label={t("community.share")} aria-haspopup="dialog" onClick={openShare}>
                    <Share2 size="sm" />
                  </IconButton>
                  <IconButton label={t("community.openWindow")} disabled={away || isDegraded} onClick={() => void popOut()}>
                    <Play size="sm" />
                  </IconButton>
                  <IconButton label={`${t("community.fullscreen")} (F)`} disabled={away || isDegraded} onClick={toggleFullscreen}>
                    <Maximize size="sm" />
                  </IconButton>
                  <IconButton label={t("community.openPage")} onClick={() => window.open(game.url, "_blank", "noopener,noreferrer")}>
                    <ExternalLink size="sm" />
                  </IconButton>
                  {mine ? (
                    <OwnerMenu
                      game={game}
                      project={localProject}
                      onChange={changed}
                      onGone={() => {
                        goneEverywhere(account, game);
                        navigate(creatorPath(account));
                      }}
                    />
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="community-game-info" aria-busy="true" aria-label={t("community.loading")}>
                <div className="community-game-title">
                  <Skeleton width={240} height={22} />
                  <Skeleton width={150} height={14} />
                </div>
              </div>
            )}
            {windowFailed ? <p role="alert">{windowFailed}</p> : null}
            {game?.description ? <p className="community-game-description">{game.description}</p> : null}
            {game && sharing ? <GameShareDialog game={game} onClose={() => setSharing(false)} /> : null}
            {/* Only listed games take comments. */}
            {game && game.listed !== false ? <Comments key={game.id} game={game} onCount={(comments) => changed({ ...game, comments })} /> : null}
            {related.length ? (
              <section className="community-section" aria-label={t("community.moreGames")}>
                <h2>{t("community.moreGames")}</h2>
                <div className="community-grid">
                  {related.map((each) => (
                    <GameCard key={each.id} game={each} onChange={changedRelated} />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </PageFrame>
  );
}

/** Compact share dialog for a community game: readable link + copy, QR code for phones, and Web Share when available. */
function GameShareDialog({ game, onClose }: { game: Game; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const shareRef = useRef<HTMLDivElement>(null);
  const data = { title: game.title, ...(game.description ? { text: game.description } : {}), url: game.url };
  const canShare = !inShell() && typeof navigator.share === "function" && (!navigator.canShare || navigator.canShare(data));

  const copyLink = async () => {
    setError(undefined);
    if (await copyText(game.url)) {
      setCopied(true);
    } else {
      setCopied(false);
      setError(t("community.copyFailed"));
      const link = shareRef.current?.querySelector("input");
      link?.focus();
      link?.select();
    }
  };

  const shareNative = async () => {
    setError(undefined);
    try {
      await navigator.share(data);
      onClose();
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) setError(t("community.shareUnavailable"));
    }
  };

  return (
    <Dialog open onClose={onClose} title={t("community.shareTitle")} description={game.title} size="sm">
      <div className="community-share" ref={shareRef}>
        <Input
          readOnly
          value={readable(game.url)}
          aria-label={t("share.link")}
          onFocus={(event) => event.currentTarget.select()}
          suffix={
            <IconButton size="sm" label={copied ? t("community.linkCopied") : t("share.copyLink")} onClick={() => void copyLink()}>
              {copied ? <Check size="sm" /> : <Copy size="sm" />}
            </IconButton>
          }
        />
        <div className="share-qr">
          <Suspense fallback={<Skeleton width={132} height={132} radius={8} />}>
            <LazyQr text={game.url} size={132} />
          </Suspense>
        </div>
        {error ? (
          <p className="community-share-error" role="alert">
            {error}
          </p>
        ) : null}
        {canShare ? (
          <Button icon={<Share2 size="sm" />} onClick={() => void shareNative()}>
            {t("community.moreSharing")}
          </Button>
        ) : null}
      </div>
    </Dialog>
  );
}

/** "5 minutes ago" for the last week, then the date, as OhMyGame's commentTime. */
function commentTime(value: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(value) - now) / 1000);
  const relative = new Intl.RelativeTimeFormat(language(), { numeric: "auto" });
  for (const [unit, step, size] of [
    ["second", 1, 60],
    ["minute", 60, 60],
    ["hour", 3600, 24],
    ["day", 86_400, 7],
  ] as const) {
    if (Math.abs(seconds) < step * size) return relative.format(Math.round(seconds / step), unit);
  }
  return day(value);
}

/**
 * A listed game's comments, newest first, twenty at a time (`omg comment list`). Anyone reads them; signed in, one
 * writes them (`omg comment add`) and deletes one's own (`omg comment remove`).
 */
function Comments({ game, onCount }: { game: Game; onCount: (count: number) => void }) {
  const user = useUser();
  const [comments, setComments] = useState<Comment[]>();
  const [cursor, setCursor] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [draft, setDraft] = useState("");
  // "post", "more" or the id of the comment being deleted.
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const read = async (after?: string) => {
    const page = (await engine.run("community_comment_list", { id: game.id, ...(after ? { cursor: after } : {}) })).data as { comments: Comment[]; nextCursor?: string };
    // A comment written while paging can come again at the top of the next page; one posted before the first page
    // came stays above it.
    setComments((previous) => {
      if (after) {
        const shown = new Set(previous?.map((each) => each.id));
        return [...(previous ?? []), ...page.comments.filter((each) => !shown.has(each.id))];
      }
      const read = new Set(page.comments.map((each) => each.id));
      return [...(previous ?? []).filter((each) => !read.has(each.id)), ...page.comments];
    });
    setCursor(page.nextCursor);
  };
  useEffect(() => {
    read().catch((cause: Error) => setFailed(cause.message));
  }, []);
  async function act(what: string, run: () => Promise<void>) {
    setBusy(what);
    setError(undefined);
    try {
      await run();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(undefined);
    }
  }
  const post = (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    void act("post", async () => {
      const added = (await engine.run("community_comment_add", { id: game.id, text }, { yes: true })).data as { comment: Comment; comments: number };
      setComments((previous) => [added.comment, ...(previous ?? [])]);
      setDraft("");
      onCount(added.comments);
    });
  };
  const remove = (comment: Comment) =>
    void act(comment.id, async () => {
      await engine.run("community_comment_remove", { id: comment.id }, { yes: true });
      setComments((previous) => previous?.filter((each) => each.id !== comment.id));
      onCount(Math.max(0, (game.comments ?? 1) - 1));
    });
  const length = [...draft.trim()].length;
  return (
    <section className="community-section community-comments" aria-labelledby="community-comments-title">
      <h2 id="community-comments-title">
        {t("community.comments")}
        {game.comments ? <span className="community-comments-count">{count(game.comments)}</span> : null}
      </h2>
      {user ? (
        <form className="community-comment-form" onSubmit={post}>
          <Avatar name={user.name ?? user.email ?? "?"} url={user.avatarUrl} />
          <div className="community-comment-compose">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (!isComposing(event) && event.key === "Enter" && (event.metaKey || event.ctrlKey)) post();
              }}
              placeholder={t("community.commentPlaceholder")}
              aria-label={t("community.commentLabel")}
              maxLength={COMMENT_MAX * 2}
              rows={2}
              disabled={busy === "post"}
            />
            <div className="community-comment-compose-row">
              {length >= COMMENT_MAX - 100 ? <span className={`community-comment-length${length > COMMENT_MAX ? " is-over" : ""}`}>{t("community.commentLength", { count: length, max: COMMENT_MAX })}</span> : null}
              <Button type="submit" variant="primary" size="sm" icon={busy === "post" ? <Spinner size="sm" /> : undefined} disabled={!length || length > COMMENT_MAX || busy === "post"}>
                {t("community.postComment")}
              </Button>
            </div>
          </div>
        </form>
      ) : user === null ? (
        <div>
          <Button size="sm" icon={<MessageCircle size="sm" />} onClick={openSignIn}>
            {t("community.commentSignIn")}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p className="community-comments-error" role="alert">
          {error}
        </p>
      ) : null}
      {failed ? (
        <p className="community-comments-note">{failed}</p>
      ) : !comments ? (
        <div className="community-comment-list" aria-busy="true" aria-label={t("community.loadingComments")}>
          {[0, 1].map((index) => (
            <div className="community-comment" key={index}>
              <Skeleton width={28} height={28} radius={14} />
              <div className="community-comment-main">
                <Skeleton width={140} height={16} />
                <Skeleton width="70%" height={18} />
              </div>
            </div>
          ))}
        </div>
      ) : !comments.length ? (
        <p className="community-comments-note">{t("community.noComments")}</p>
      ) : (
        <ol className="community-comment-list">
          {comments.map((comment) => (
            <li key={comment.id} className="community-comment">
              <Avatar name={comment.author} url={comment.avatarUrl} />
              <div className="community-comment-main">
                <div className="community-comment-head">
                  <strong>{comment.author}</strong>
                  <time dateTime={comment.createdAt}>
                    {commentTime(comment.createdAt)}
                  </time>
                  {user && user.id === comment.authorId ? (
                    <IconButton className="community-comment-delete" size="sm" label={t("community.deleteComment")} disabled={busy === comment.id} onClick={() => remove(comment)}>
                      {busy === comment.id ? <Spinner size="sm" /> : <Trash2 size="sm" />}
                    </IconButton>
                  ) : null}
                </div>
                {/* Players' plain text; React shows it as text. */}
                <p className="community-comment-body">{comment.body}</p>
              </div>
            </li>
          ))}
        </ol>
      )}
      {cursor ? (
        <div>
          <Button size="sm" variant="ghost" disabled={busy === "more"} icon={busy === "more" ? <Spinner size="sm" /> : undefined} onClick={() => void act("more", () => read(cursor))}>
            {t("community.moreComments")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
