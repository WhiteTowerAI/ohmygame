// Copied from OhMyGame packages/games/src/index.ts at 375a53f61 by scripts/game-server.ts; don't edit, copy again.
import type { GameAdapter } from "../server/exports.ts";
import { createArenaAdapter } from "./arena.ts";
import { createGomokuAdapter } from "./gomoku.ts";
import { createRoamAdapter } from "./roam.ts";
import { createStonesAdapter } from "./stones.ts";

export { ARENA_UNITS_PER_SECOND, createArenaAdapter, spawnArenaPlayers, stepArena } from "./arena.ts";
export { moveToward, validateDirection, type DirectionInput } from "./direction.ts";
export { createGomokuAdapter, gomokuRules } from "./gomoku.ts";
export { createRoamAdapter, ROAM_UNITS_PER_SECOND, spawnRoamPlayer, stepRoam } from "./roam.ts";
export { createStonesAdapter } from "./stones.ts";
export { MATCH_WINS } from "./match-board.ts";

/** The rules OhMyGame offers its games. The service runs only the rules it is given. */
export type BuiltInAdapterId = "gomoku" | "stones" | "arena" | "roam";
export const BUILT_IN_ADAPTER_IDS: readonly BuiltInAdapterId[] = ["gomoku", "stones", "arena", "roam"];

export function createBuiltInAdapter(id: BuiltInAdapterId): GameAdapter {
  if (id === "gomoku") return createGomokuAdapter();
  if (id === "stones") return createStonesAdapter();
  if (id === "arena") return createArenaAdapter();
  return createRoamAdapter();
}

/** Every built-in rule set by adapterId, for createMultiplayerServer({ adapters }). */
export function createBuiltInAdapters(): Record<BuiltInAdapterId, GameAdapter> {
  return Object.fromEntries(BUILT_IN_ADAPTER_IDS.map((id) => [id, createBuiltInAdapter(id)])) as Record<
    BuiltInAdapterId,
    GameAdapter
  >;
}
