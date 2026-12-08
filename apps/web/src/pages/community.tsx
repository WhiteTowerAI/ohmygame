// Community (/community): the games people published to OhMyGame, as OhMyGame's Community page lists them
// (games.tsx, community-filters.tsx, community-game-card.tsx): the sort chips, the time and the search over cover cards
// with the maker and likes, over `omg community`. The list is the community's newest 50, filtered and sorted here as
// OhMyGame's is. A card opens the game's page here (/community/<id>, `omg community <id>`), where it plays; the heart
// likes it (`omg like`) once signed in. Comments and makers' pages stay on the site. My games is Settings' Account,
// where the games this account shared are.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { engine } from "../engine.ts";
import { GameIcon } from "../game-icon.tsx";
import { language, t } from "../i18n.ts";
import { ArrowLeft, ExternalLink, Gamepad2, Heart, Maximize, Search, TriangleAlert } from "../icons.ts";
import { follow, PageFrame } from "../shell.tsx";
import { Button, Empty, FilterChips, IconButton, SearchInput, Select, Skeleton } from "../ui/index.ts";
import { openSignIn, useUser } from "./account.tsx";

interface Game {
  id: string;
  title: string;
  author: string;
  avatarUrl?: string;
  url: string;
  playUrl: string;
  coverUrl?: string;
  views?: number;
  likes?: number;
  liked?: boolean;
  publishedAt: string;
  firstListedAt?: string;
  description?: string;
}

interface Filters {
  search: string;
  sort: "latest" | "likes";
  period: "all" | "week" | "month";
}

const DEFAULT_FILTERS: Filters = { search: "", sort: "latest", period: "all" };

const count = (value: number) => new Intl.NumberFormat(language(), { notation: "compact", maximumFractionDigits: 1 }).format(value);

/** OhMyGame's filterCommunityGames: words in the title, description or maker; first listed in the period; sorted. */
function filtered(games: Game[], filters: Filters, now = Date.now()): Game[] {
  const query = filters.search.trim().toLocaleLowerCase();
  const since = filters.period === "all" ? -Infinity : now - (filters.period === "week" ? 7 : 30) * 86_400_000;
  const listed = (game: Game) => game.firstListedAt ?? game.publishedAt;
  return games
    .filter((game) => `${game.title} ${game.description ?? ""} ${game.author}`.toLocaleLowerCase().includes(query) && Date.parse(listed(game)) >= since)
    .sort((a, b) => {
      const metric = filters.sort === "likes" ? (b.likes ?? -1) - (a.likes ?? -1) : 0;
      return metric || listed(b).localeCompare(listed(a)) || b.id.localeCompare(a.id);
    });
}

// The list as last read, so coming back from a game shows it at once while it is read again; the filters stay too.
let lastGames: Game[] | undefined;
let lastFilters = DEFAULT_FILTERS;

export function Community() {
  const [games, setGames] = useState(lastGames);
  const [failed, setFailed] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [filters, setFilters] = useState(lastFilters);
  const account = useAccount();
  useEffect(() => {
    lastFilters = filters;
  }, [filters]);
  useEffect(() => {
    if (account === undefined) return;
    let current = true;
    setFailed(undefined);
    engine.run("community", { limit: 50 }).then(
      (result) => current && setGames((lastGames = (result.data as { games: Game[] }).games)),
      (cause: Error) => current && setFailed(cause.message),
    );
    return () => {
      current = false;
    };
  }, [attempt, account]);
  const changed = (game: Game) => setGames((list) => (lastGames = list?.map((each) => (each.id === game.id ? game : each))));
  const shown = games ? filtered(games, filters) : [];

  return (
    <PageFrame active="community">
      <div className="community-page-body page-wide">
        <section className="community-section community-list" aria-labelledby="community-heading">
          {/* The sidebar names the page; the filters start it. */}
          <h1 id="community-heading" className="visually-hidden">
            {t("sidebar.community")}
          </h1>
          <div className="community-section-head is-sticky">
            <div className="community-filters">
              <FilterChips<Filters["sort"]>
                label={t("community.sortBy")}
                value={[filters.sort]}
                onChange={(sorts) => setFilters({ ...filters, sort: sorts.find((sort) => sort !== filters.sort) ?? filters.sort })}
                options={[
                  { value: "latest", label: t("community.latestListed") },
                  { value: "likes", label: t("community.mostLiked") },
                ]}
              />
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
                <Button icon={<Gamepad2 size="sm" />} onClick={() => navigate("/settings/account")}>
                  {t("community.myGames")}
                </Button>
              </div>
            </div>
          </div>
          {failed ? (
            <State tone="error" action={<Button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>}>
              {failed}
            </State>
          ) : !games ? (
            <div className="community-grid" aria-busy="true" aria-label={t("community.loading")}>
              {Array.from({ length: 8 }, (_, index) => (
                <div className="community-card community-card-skeleton" key={index}>
                  <Skeleton height="auto" radius={10} />
                  <Skeleton width="62%" height={14} />
                  <Skeleton width="38%" />
                </div>
              ))}
            </div>
          ) : games.length === 0 ? (
            <State art={<GameIcon name="ghost" tone="neutral" size={40} />} action={<Button size="sm" onClick={() => navigate("/projects")}>{t("community.publishFromProjects")}</Button>}>
              {t("community.empty")}
            </State>
          ) : shown.length === 0 ? (
            <State icon={<Search size="md" />} action={<Button size="sm" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort: filters.sort })}>{t("community.clearFilters")}</Button>}>
              {t("community.noMatches")}
            </State>
          ) : (
            <div className="community-grid">
              {shown.map((game) => (
                <GameCard key={game.id} game={game} onChange={changed} />
              ))}
            </div>
          )}
        </section>
      </div>
    </PageFrame>
  );
}

/** Empty and error states, centered where the grid would be, as OhMyGame's CommunityState. */
function State({ children, tone, art, icon, action }: { children: ReactNode; tone?: "error"; art?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="community-state">
      <Empty fill tone={tone} art={art} icon={tone === "error" ? <TriangleAlert size="md" /> : icon} title={children} action={action} />
    </div>
  );
}

/** The cover is the card and the text sits under it; the title's link covers the whole card, the heart sits above it. */
function GameCard({ game, onChange }: { game: Game; onChange: (game: Game) => void }) {
  const [broken, setBroken] = useState(false);
  const href = `/community/${encodeURIComponent(game.id)}`;
  return (
    <article className="community-card">
      {game.coverUrl && !broken ? (
        <img className="community-card-cover" src={game.coverUrl} alt="" loading="lazy" onError={() => setBroken(true)} />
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
        <Creator game={game} />
        <Like game={game} onChange={onChange} />
      </div>
    </article>
  );
}

function Creator({ game }: { game: Game }) {
  return (
    <span className="community-creator">
      {game.avatarUrl ? (
        <img className="community-avatar" src={game.avatarUrl} alt="" />
      ) : (
        <span className="community-avatar" aria-hidden="true">
          {game.author.trim().charAt(0).toUpperCase()}
        </span>
      )}
      <span>{game.author}</span>
    </span>
  );
}

/** Who is signed in ("" for nobody), undefined until known: what the community says about likes depends on it. */
function useAccount(): string | undefined {
  const user = useUser();
  return user === undefined ? undefined : (user?.id ?? "");
}

/** The heart and the count: liked at once, put back if the cloud says no. Signed out, it asks to sign in. */
function Like({ game, onChange }: { game: Game; onChange: (game: Game) => void }) {
  const user = useUser();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  if (game.likes === undefined) return null;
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
        className={`community-count community-like${game.liked ? " is-liked" : ""}`}
        aria-pressed={Boolean(game.liked)}
        aria-label={t("community.likes", { count: game.likes })}
        disabled={busy || user === undefined}
        onClick={() => void toggle()}
      >
        <Heart size="sm" />
        {count(game.likes)}
      </button>
      {failed ? (
        <span className="community-like-error" role="alert">
          {failed}
        </span>
      ) : null}
    </span>
  );
}

/** A game's page (/community/<id>): it plays here, under its title, maker and likes, as on OhMyGame's site. */
export function CommunityGame({ id }: { id: string }) {
  const [game, setGame] = useState(() => lastGames?.find((each) => each.id === id));
  const [failed, setFailed] = useState<{ message: string; missing: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const player = useRef<HTMLDivElement>(null);
  const account = useAccount();
  useEffect(() => {
    if (account === undefined) return;
    let current = true;
    setFailed(undefined);
    engine.run("community", { id }).then(
      (result) => current && setGame((result.data as { game: Game }).game),
      (cause: Error & { body?: { code?: string } }) => current && setFailed({ message: cause.message, missing: cause.body?.code === "not_found" }),
    );
    return () => {
      current = false;
    };
  }, [id, attempt, account]);
  const changed = (next: Game) => {
    setGame(next);
    lastGames = lastGames?.map((each) => (each.id === next.id ? { ...each, liked: next.liked, likes: next.likes } : each));
  };

  return (
    <PageFrame active="community">
      <div className="community-page-body community-game-page">
        <div>
          <Button variant="ghost" className="community-back" icon={<ArrowLeft size="sm" />} onClick={() => navigate("/community")}>
            {t("sidebar.community")}
          </Button>
        </div>
        {failed && !game ? (
          <State tone={failed.missing ? undefined : "error"} icon={<Gamepad2 size="md" />} action={failed.missing ? undefined : <Button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>}>
            {failed.missing ? t("community.gameMissing") : failed.message}
          </State>
        ) : (
          <div className="community-game">
            <div className="community-player" ref={player}>
              <div className="community-player-stage">
                {game ? (
                  <iframe
                    src={game.playUrl}
                    title={game.title}
                    // A published game may open the OhMyGame sign-in popup, and save and copy what players make.
                    sandbox="allow-downloads allow-forms allow-modals allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts"
                    allow="autoplay; fullscreen; gamepad; clipboard-write"
                  />
                ) : null}
              </div>
            </div>
            {game ? (
              <div className="community-game-info">
                <div className="community-game-title">
                  <h1>{game.title}</h1>
                  <div className="community-game-byline">
                    <Creator game={game} />
                    <span>{new Date(game.publishedAt).toLocaleDateString(language(), { year: "numeric", month: "short", day: "numeric" })}</span>
                  </div>
                </div>
                <div className="community-game-actions">
                  <Like game={game} onChange={changed} />
                  <IconButton label={t("community.openPage")} onClick={() => window.open(game.url, "_blank", "noopener,noreferrer")}>
                    <ExternalLink size="sm" />
                  </IconButton>
                  <IconButton label={t("community.fullscreen")} onClick={() => void player.current?.requestFullscreen().catch(() => {})}>
                    <Maximize size="sm" />
                  </IconButton>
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
            {game?.description ? <p className="community-game-description">{game.description}</p> : null}
          </div>
        )}
      </div>
    </PageFrame>
  );
}
