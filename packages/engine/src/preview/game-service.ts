// The game service on this computer (packages/game-server, OhMyGame's own): rooms, test accounts, saves and
// leaderboards for games before they're shared. It starts the first time a preview or playtest of a game with the
// SDK asks for its manifest.json, listens on 127.0.0.1 only, keeps everything in memory, and stops with the engine.
//
// The game's manifest.json isn't changed: the preview serves it with `cloud` and `account` pointing here, so the SDK's
// init() finds the service wherever the engine started it. The SDK only takes an absolute address on localhost, so
// a phone on the network keeps saves in its browser, as before sharing.
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import { isMultiplayerManifestConfig, type MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import type { GameService } from "@omg/game-server";

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

export class LocalGameService {
  #starting: Promise<GameService> | undefined;

  /** The service's address (http://127.0.0.1:<port>), starting it if needed. */
  async url(): Promise<string> {
    return (await this.#service()).url;
  }

  /** Registers a game's local deployment (again, after the engine restarted; the same one again does nothing). */
  async register(config: MultiplayerManifestConfig): Promise<void> {
    (await this.#service()).register(config);
  }

  #service(): Promise<GameService> {
    this.#starting ??= start().catch((cause: unknown) => {
      this.#starting = undefined;
      throw cause;
    });
    return this.#starting;
  }

  async stop(): Promise<void> {
    const starting = this.#starting;
    this.#starting = undefined;
    await (await starting?.catch(() => undefined))?.stop();
  }
}

async function start(): Promise<GameService> {
  // node:sqlite (rooms) warns that it is experimental; `omg` starts the engine with --disable-warning for it.
  const { startGameService } = await import("@omg/game-server");
  // OMG_GAME_SERVICE_PORT: another port than the app's (0 for any), for the tests' engines, which start at once.
  const port = process.env.OMG_GAME_SERVICE_PORT;
  return await startGameService(port ? { port: Number(port) } : {});
}

/** The id a game has on the local service: the same for a project folder every time. */
export const localGameId = (root: string): string => `local-${createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16)}`;

/** Whether `omg sdk setup` put the SDK in the project (ohmygame/client.js, or src/ohmygame/ for a game with a build script). */
export async function hasSdk(root: string): Promise<boolean> {
  const found = await Promise.all(["ohmygame/client.js", "src/ohmygame/client.js"].map((file) => access(path.join(root, file)).then(() => true, () => false)));
  return found.includes(true);
}

/**
 * The game's manifest.json as the preview serves it: `cloud` (saves, leaderboards) and `account` (sign-in) on the
 * local service, unless the game names another service, and a local `multiplayer` deployment (`omg multiplayer
 * setup`) at the service's address, registered with it. Undefined when it isn't a JSON object, to serve as it is.
 */
export async function previewManifest(text: string, service: string, gameId: string, register: (config: MultiplayerManifestConfig) => Promise<void>): Promise<string | undefined> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return undefined;
  const fields = manifest as Record<string, unknown>;
  const elsewhere = (value: unknown) => {
    const address = (value as { issuer?: unknown; serverUrl?: unknown } | undefined)?.issuer ?? (value as { serverUrl?: unknown } | undefined)?.serverUrl;
    try {
      return typeof address === "string" && !LOCAL_HOSTS.includes(new URL(address).hostname);
    } catch {
      return false;
    }
  };
  if (!elsewhere(fields.cloud)) fields.cloud = { serverUrl: `${service}/`, gameId };
  if (!elsewhere(fields.account)) fields.account = { issuer: service };
  const multiplayer = fields.multiplayer as { serverUrl?: unknown } | undefined;
  if (multiplayer !== undefined && !elsewhere(multiplayer)) {
    const local = { ...multiplayer, serverUrl: service, gameId };
    // An invalid one is served as it is, so init() says what's wrong with it.
    if (isMultiplayerManifestConfig(local, { allowLocalhost: true })) {
      await register(local);
      fields.multiplayer = local;
    }
  }
  return `${JSON.stringify(fields, null, 2)}\n`;
}
