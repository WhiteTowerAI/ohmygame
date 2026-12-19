// Copied from sdk/games/src/match-board.ts at 682c6ba40 by scripts/game-server.ts; don't edit, copy again.
import { MATCH_BOARD_PREFIX } from "@ohmygame/game-sdk/cloud-protocol";

/** The leaderboard on which the service counts each player's wins in the built-in rules that have winners. */
export const MATCH_WINS = `${MATCH_BOARD_PREFIX}wins`;
