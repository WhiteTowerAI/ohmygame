// Next's own part of the game service: starts OhMyGame's game service (copied in src/server and src/games, see
// NOTICE.md) on this computer for the engine, as the OhMyGame app's local-multiplayer.ts did. It listens on
// 127.0.0.1 only and keeps everything in memory: rooms, guests, test accounts (anyone signs in as any name), saves
// and leaderboards. It ends with the engine.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import type { MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { createBuiltInAdapters, BUILT_IN_ADAPTER_IDS, type BuiltInAdapterId } from "./games/index.ts";
import { createMultiplayerServer, MemoryGameDataStore, type GameAdapter } from "./server/exports.ts";

/** The OhMyGame app's port, so a game set up there finds the service here too; another one when it's taken. */
export const GAME_SERVICE_PORT = 43139;
export { BUILT_IN_ADAPTER_IDS, createBuiltInAdapters, type BuiltInAdapterId };
export { describePlayerRange } from "./server/adapters.ts";
export type { GameAdapter, MultiplayerManifestConfig };

export interface GameService {
  /** http://127.0.0.1:<port>, without a slash at the end. */
  url: string;
  port: number;
  /** Registers a game's local deployment; again with new rules, they apply to rooms opened afterwards. */
  register(config: MultiplayerManifestConfig, adapter?: GameAdapter): void;
  stop(): Promise<void>;
}

/** The preferred port when it is free, else any. */
async function freePort(preferred: number): Promise<number> {
  if (preferred === 0) return 0;
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(0));
    probe.listen(preferred, "127.0.0.1", () => probe.close(() => resolve(preferred)));
  });
}

export async function startGameService(options: { port?: number } = {}): Promise<GameService> {
  const service = createMultiplayerServer({
    deployments: [],
    adapters: createBuiltInAdapters(),
    auth: { guestSecret: randomBytes(32).toString("hex") },
    databasePath: ":memory:",
    host: "127.0.0.1",
    port: await freePort(options.port ?? GAME_SERVICE_PORT),
    allowLocalhost: true,
    logger: false,
    gameData: { store: new MemoryGameDataStore() },
    localAccounts: true,
  });
  await service.start();
  const port = service.port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    register: (config, adapter) => service.registerLocalDeployment(config, adapter),
    stop: () => service.stop(),
  };
}
