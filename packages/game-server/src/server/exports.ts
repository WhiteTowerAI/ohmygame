// Copied from OhMyGame packages/server/src/index.ts (without dev.ts) at 375a53f61 by scripts/game-server.ts; don't edit, copy again.
export { createMultiplayerServer, type MultiplayerServerOptions } from "./service.ts";
export { compileGame } from "./define-game.ts";
export { ConflictError, MemoryGameDataStore, QuotaError, type GuestMerge, type ServerStore } from "./game-data.ts";
export { publishedGameCheck, type GameDataOptions } from "./game-data-routes.ts";
export { cloudGameOwnerCheck, type DeploymentRegistrationOptions } from "./deployment-registration.ts";
export type { GameAdapter } from "./adapters.ts";
export {
  defineGame,
  defineRealtimeGame,
  type GameContext,
  type PlayerAction,
  type RealtimeGameContext,
  type RealtimeGameDefinition,
  type GameDefinition,
  type GameResult,
  type MoveContext,
  type MoveDefinition,
  type MoveFunction,
  type MoveOptions,
} from "@ohmygame/game-sdk/game";