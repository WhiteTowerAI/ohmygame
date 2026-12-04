import { useEffect, useState } from "react";
import type { CommunityGame } from "../shared/contracts.js";
import { listExploreGames, waitForRuntime } from "./api.js";
import { useAuth } from "./auth.js";
import { cachedGames, communityViewer, gamesFresh, keepGames, updateCachedGame } from "./community-cache.js";
import { filterCommunityGames } from "./community-filters.js";
import { GameTile } from "./community-game-card.js";
import { t } from "./i18n.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { Button } from "./ui/index.js";
import "./community.css";

/**
 * What's being played: the most viewed games of the week, then of all time,
 * so a quiet week still fills the rows. Each game once.
 */
export function popularGames(games: CommunityGame[], count: number, now = Date.now()): CommunityGame[] {
  const week = filterCommunityGames(games, { search: "", sort: "views", period: "week" }, now);
  const ever = filterCommunityGames(games, { search: "", sort: "views", period: "all" }, now);
  return [...new Set([...week, ...ever])].slice(0, count);
}

/**
 * Home's last section, as a feed ends: two rows of Community's popular games,
 * with the way to the rest. The list is Community's own, cached, so either
 * page shows it at once. Nothing shows until there are games to show.
 */
export function HomeCommunity({ columns, onCommunity, onOpenGame }: {
  columns: number;
  onCommunity: () => void;
  onOpenGame: (gameId: string) => void;
}) {
  const auth = useAuth();
  const viewer = communityViewer(auth.state);
  const serviceGeneration = useReadyRuntimeGeneration();
  const [games, setGames] = useState<CommunityGame[]>(() => cachedGames(viewer) ?? []);

  useEffect(() => {
    // Read within the last minute, here or on Community: show it as it is.
    if (gamesFresh(viewer)) return;
    let current = true;
    void (async () => {
      try {
        await waitForRuntime();
        const token = auth.state.status === "signed-in" ? await auth.requestAccessToken() : undefined;
        const loaded = await listExploreGames(token);
        if (!current) return;
        keepGames(viewer, loaded);
        setGames(loaded);
      } catch {
        // Offline or signed out of the service: Home simply ends at its templates.
      }
    })();
    return () => { current = false; };
  }, [serviceGeneration, viewer]);

  const shown = popularGames(games, columns * 2);
  if (!shown.length) return null;
  return (
    <section className="home-section home-community" aria-labelledby="home-community-heading">
      <header className="home-section-head">
        <h2 id="home-community-heading">{t("home.communityPopular")}</h2>
        <Button size="sm" variant="ghost" onClick={onCommunity}>{t("home.toCommunity")}</Button>
      </header>
      <div className="community-grid">
        {shown.map((game) => (
          <GameTile
            key={game.id}
            game={game}
            onOpen={() => onOpenGame(game.id)}
            onStatsChange={(gameId, stats) => {
              updateCachedGame(viewer, gameId, { stats });
              setGames((previous) => previous.map((item) => item.id === gameId ? { ...item, stats } : item));
            }}
          />
        ))}
      </div>
    </section>
  );
}
