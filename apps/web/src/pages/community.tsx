// Community (/community): the games people published to OhMyGame, as OhMyGame's Community page lists them
// (games.tsx, community-filters.tsx, community-game-card.tsx): the sort chips, the time and the search over cover cards
// with the maker, views and likes, over `omg community`. The list is the community's newest 50, filtered and sorted
// here as OhMyGame's is. A card opens the game's page in a new tab, where it plays; liking, comments and makers' pages
// stay on the site. My games is Settings' Account, where the games this account shared are.
import { type ReactNode, useEffect, useState } from "react";
import { navigate } from "../app.tsx";
import { engine } from "../engine.ts";
import { GameIcon } from "../game-icon.tsx";
import { language, t } from "../i18n.ts";
import { Eye, Gamepad2, Heart, Search, TriangleAlert } from "../icons.ts";
import { PageFrame } from "../shell.tsx";
import { Button, Empty, FilterChips, SearchInput, Select, Skeleton } from "../ui/index.ts";

interface Game {
  id: string;
  title: string;
  author: string;
  avatarUrl?: string;
  url: string;
  coverUrl?: string;
  views?: number;
  likes?: number;
  publishedAt: string;
  firstListedAt?: string;
  description?: string;
}

interface Filters {
  search: string;
  sort: "latest" | "views" | "likes";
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
      const metric = filters.sort === "views" ? (b.views ?? -1) - (a.views ?? -1) : filters.sort === "likes" ? (b.likes ?? -1) - (a.likes ?? -1) : 0;
      return metric || listed(b).localeCompare(listed(a)) || b.id.localeCompare(a.id);
    });
}

export function Community() {
  const [games, setGames] = useState<Game[]>();
  const [failed, setFailed] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  useEffect(() => {
    let current = true;
    setFailed(undefined);
    engine.run("community", { limit: 50 }).then(
      (result) => current && setGames((result.data as { games: Game[] }).games),
      (cause: Error) => current && setFailed(cause.message),
    );
    return () => {
      current = false;
    };
  }, [attempt]);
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
                  { value: "views", label: t("community.mostViewed") },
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
            <State tone="error" action={<Button onClick={() => setAttempt((value) => value + 1)}>{t("community.retry")}</Button>}>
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
                <GameCard key={game.id} game={game} />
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

/** The cover is the card and the text sits under it; the title's link covers the whole card. */
function GameCard({ game }: { game: Game }) {
  const [broken, setBroken] = useState(false);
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
        <a className="community-card-open" href={game.url} target="_blank" rel="noreferrer">
          {game.title}
        </a>
      </h2>
      <div className="community-card-meta">
        <span className="community-creator community-creator-sm">
          {game.avatarUrl ? (
            <img className="community-avatar" src={game.avatarUrl} alt="" />
          ) : (
            <span className="community-avatar" aria-hidden="true">
              {game.author.trim().charAt(0).toUpperCase()}
            </span>
          )}
          <span>{game.author}</span>
        </span>
        {game.views !== undefined && game.likes !== undefined && (
          <div className="community-stats community-stats-card">
            <span className="community-count" aria-label={t("community.views", { count: game.views })}>
              <Eye size="sm" />
              {count(game.views)}
            </span>
            <span className="community-count" aria-label={t("community.likes", { count: game.likes })}>
              <Heart size="sm" />
              {count(game.likes)}
            </span>
          </div>
        )}
      </div>
    </article>
  );
}
