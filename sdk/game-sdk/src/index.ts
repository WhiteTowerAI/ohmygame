// Multiplayer lives in its own entry, @ohmygame/game-sdk/multiplayer, so a game that does not
// import it carries no room client: nothing here may import multiplayer-client.
import { browserAccountEnvironment, OhMyGameAccount, type AccountEnvironment, type GameAuth } from "./account.js";
import { isGameAccountConfig } from "./account-protocol.js";
import { OhMyGameError } from "./errors.js";
import { browserStorage, type IdentityProvider } from "./identity.js";
import { CloudLeaderboard, cloudPlayer, CloudStorage, type GameLeaderboard, type GameStorage } from "./cloud.js";
import { isCloudConfig, type CloudConfig } from "./cloud-protocol.js";
import {
  isMultiplayerManifestConfig,
  isRecord,
  type MultiplayerManifestConfig,
} from "./multiplayer-protocol.js";

export { isOhMyGameError, OhMyGameError, type OhMyGameErrorCode } from "./errors.js";
export type { GameAuth } from "./account.js";
export type { GameLeaderboard, GameStorage } from "./cloud.js";
export {
  isCloudConfig,
  LEADERBOARD_PAGE_MAX,
  SAVE_MAX_BYTES,
  SAVE_MAX_KEYS,
  SCORE_SUBMITS_PER_MINUTE,
  type CloudConfig,
  type LeaderboardEntry,
  type LeaderboardOrder,
  type PlayerScore,
  type ScoreResult,
} from "./cloud-protocol.js";
export {
  gameTokenAudience,
  isGameAccountConfig,
  type GameAccountConfig,
  type OhMyGamePlayer,
} from "./account-protocol.js";
export { GuestIdentity, type GuestIdentityOptions, type IdentityProvider } from "./identity.js";
export {
  defineGame,
  defineRealtimeGame,
  type ClientAction,
  type ClientInput,
  type ClientMoves,
  type PlayerAction,
  type RealtimeGameContext,
  type RealtimeGameDefinition,
  type GameContext,
  type GameDefinition,
  type GameResult,
  type MoveContext,
  type MoveDefinition,
  type MoveFunction,
  type MoveOptions,
} from "./define-game.js";

export interface InitOptions {
  /**
   * The game's manifest, or where to load it. Defaults to manifest.json beside the
   * page, which OhMyGame writes and publishing checks.
   */
  manifest?: { multiplayer?: unknown; account?: unknown; cloud?: unknown } | string | URL;
  /**
   * Who the player is for game services, in place of the OhMyGame account in game.auth.
   * Without either, deployments that allow guests use a guest.
   */
  identity?: IdentityProvider;
  /** Opt in only for loopback development, never for a published deployment. */
  allowLocalhost?: boolean;
  /** @internal Browser stand-ins for tests. */
  accountEnvironment?: AccountEnvironment;
  /** @internal Where saves are kept in the browser; tests pass their own. */
  storage?: Storage;
}

/**
 * The game's configuration, which every SDK feature starts from. For rooms, pass it to
 * createMultiplayerClient from @ohmygame/game-sdk/multiplayer.
 */
export interface OhMyGame {
  /** The game's multiplayer deployment, or undefined for a single-player game. */
  readonly multiplayer?: MultiplayerManifestConfig;
  /** The player's OhMyGame account. Sign-in is available in games published to OhMyGame. */
  readonly auth: GameAuth;
  /** The player's saves: in this browser, and on the game service when the game has one. */
  readonly storage: GameStorage;
  /** Leaderboards on the game service; leaderboard.available is false without one. */
  readonly leaderboard: GameLeaderboard;
  /** The game service for saves and leaderboards, from manifest.json's "cloud". */
  readonly cloud?: CloudConfig;
  /** @internal The player identity from init, for the SDK's own modules. */
  readonly identity?: IdentityProvider;
  /** @internal Whether init allowed a loopback deployment. */
  readonly allowLocalhost?: boolean;
}

/** Reads the game's configuration once; every SDK feature starts from what it returns. */
export async function init(options: InitOptions = {}): Promise<OhMyGame> {
  const manifest = options.manifest === undefined || typeof options.manifest === "string" || options.manifest instanceof URL
    ? await loadManifest(options.manifest)
    : isRecord(options.manifest)
      ? options.manifest
      : (() => {
          throw new OhMyGameError("not_configured", "manifest must be a JSON object or URL.");
        })();
  const declared = manifest.multiplayer;
  if (declared !== undefined && !isMultiplayerManifestConfig(declared, { allowLocalhost: options.allowLocalhost }))
    throw new OhMyGameError(
      "not_configured",
      options.allowLocalhost || !isMultiplayerManifestConfig(declared, { allowLocalhost: true })
        ? "The multiplayer deployment in manifest.json is invalid."
        : "This multiplayer deployment runs on this computer only. Pass allowLocalhost: true for local playtests.",
    );
  const account = manifest.account;
  if (account !== undefined && !isGameAccountConfig(account, { allowLocalhost: options.allowLocalhost }))
    throw new OhMyGameError(
      "not_configured",
      options.allowLocalhost || !isGameAccountConfig(account, { allowLocalhost: true })
        ? "The account settings in manifest.json are invalid."
        : "These account settings run on this computer only. Pass allowLocalhost: true for local playtests.",
    );
  const cloud = manifest.cloud;
  if (cloud !== undefined && !isCloudConfig(cloud, { allowLocalhost: options.allowLocalhost }))
    throw new OhMyGameError(
      "not_configured",
      options.allowLocalhost || !isCloudConfig(cloud, { allowLocalhost: true })
        ? "The cloud settings in manifest.json are invalid."
        : "These cloud settings run on this computer only. Pass allowLocalhost: true for local playtests.",
    );
  const auth = new OhMyGameAccount(account, options.accountEnvironment ?? browserAccountEnvironment());
  // In the sign-in popup, init hands the result back and the window closes; the game must not start there.
  if ((await auth.start()) === "popup") return new Promise<OhMyGame>(() => {});
  const identity = options.identity ?? (auth.available ? auth : undefined);
  const storage = options.storage ?? browserStorage();
  const player = cloud ? cloudPlayer(cloud, identity, auth, storage) : undefined;
  return {
    multiplayer: declared as MultiplayerManifestConfig | undefined,
    auth,
    storage: new CloudStorage(cloud, player, storage, cloud?.gameId ?? "local"),
    leaderboard: new CloudLeaderboard(cloud, player),
    ...(cloud ? { cloud } : {}),
    identity,
    allowLocalhost: options.allowLocalhost,
  };
}

/**
 * A link to this game for players to share, with the given query, such as
 * shareUrl({ room: inviteCode }). A game published on OhMyGame links to its page there,
 * which passes the query on to the game; elsewhere it links to the game's own address.
 */
export function shareUrl(query: Record<string, string> = {}): string {
  const page = typeof document !== "undefined"
    ? document.querySelector<HTMLMetaElement>('meta[name="ohmygame:page-url"]')?.content
    : undefined;
  const fallback = typeof location !== "undefined" ? location.href : undefined;
  if (!page && !fallback) throw new OhMyGameError("unsupported", "shareUrl requires a browser page URL.");
  const url = new URL(page || fallback!, fallback);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new OhMyGameError("invalid_option", "The share page URL must use http or https.");
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url.href;
}

async function loadManifest(location?: string | URL): Promise<{ multiplayer?: unknown; account?: unknown; cloud?: unknown }> {
  const base = typeof document !== "undefined" ? document.baseURI : typeof globalThis.location !== "undefined" ? globalThis.location.href : undefined;
  let url: URL;
  try {
    url = location === undefined ? new URL("./manifest.json", base) : new URL(location, base);
  } catch (cause) {
    throw new OhMyGameError("not_configured", "Could not resolve manifest.json URL.", { cause });
  }
  let value: unknown;
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`manifest.json returned ${response.status}.`);
    value = await response.json();
  } catch (cause) {
    throw new OhMyGameError("not_configured", `Could not load ${url.pathname}. Copy public/manifest.json into the build output.`, { cause });
  }
  if (!isRecord(value)) throw new OhMyGameError("not_configured", "manifest.json must contain a JSON object.");
  return value;
}
