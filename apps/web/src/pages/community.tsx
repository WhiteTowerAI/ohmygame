// Community (/community): the games people published to OhMyGame, as OhMyGame's Community page lists them
// (community-page.tsx, community-game-card.tsx): cover cards with the maker, views and likes, over `omg community`.
// A card opens the game's page in a new tab, where it plays; liking, comments and makers' pages stay on the site.
import { useEffect, useState } from "react";
import { engine } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Eye, Gamepad2, Heart, RefreshCw } from "../icons.ts";
import { PageFrame, PageHeader } from "../shell.tsx";
import { Button, Empty, Skeleton } from "../ui/index.ts";

interface Game {
  id: string;
  title: string;
  author: string;
  avatarUrl?: string;
  url: string;
  coverUrl?: string;
  views?: number;
  likes?: number;
}

const count = (value: number) => new Intl.NumberFormat(language(), { notation: "compact", maximumFractionDigits: 1 }).format(value);

export function Community() {
  const [games, setGames] = useState<Game[]>();
  const [failed, setFailed] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(undefined);
    engine.run("community", { limit: 48 }).then(
      (result) => current && setGames((result.data as { games: Game[] }).games),
      (cause: Error) => current && setFailed(cause.message),
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  return (
    <PageFrame active="community">
      <div className="community-page-body page-wide">
        <PageHeader title={t("sidebar.community")} />
        {failed ? (
          <div className="community-state">
            <Empty
              fill
              tone="error"
              title={t("community.failed")}
              description={failed}
              action={
                <Button icon={<RefreshCw size="sm" />} onClick={() => setAttempt((value) => value + 1)}>
                  {t("community.retry")}
                </Button>
              }
            />
          </div>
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
          <div className="community-state">
            <Empty fill icon={<Gamepad2 size="md" />} title={t("community.empty")} description={t("community.emptyHint")} />
          </div>
        ) : (
          <div className="community-grid">
            {games.map((game) => (
              <GameCard key={game.id} game={game} />
            ))}
          </div>
        )}
      </div>
    </PageFrame>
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
