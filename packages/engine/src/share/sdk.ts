// OhMyGame's game SDK (@ohmygame/game-sdk) in a game: `omg sdk setup` copies its browser client and guide into the
// project and makes the manifest.json the SDK's init() reads; sharing fills that manifest with the game's id, the
// game service (`cloud`, for cloud saves and leaderboards) and OhMyGame sign-in (`account`), in the uploaded copy
// only. Before a game is shared, its preview serves the manifest with this computer's game service in it
// (preview/game-service.ts): saves, leaderboards and test sign-in work there, which is why games pass allowLocalhost.
// A game's rooms (`omg multiplayer setup`) are registered with the game service when it is shared, as the publisher.
import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { isMultiplayerManifestConfig, type MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { fetchWithTokenRetry, type AccountAccess } from "../account/module.ts";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { projectRoot } from "../project/paths.ts";
import { gameContents } from "./pack.ts";

export const PRODUCTION_CLOUD = "https://cloud.ohmygame.ai";
const PRODUCTION_GAMES = "https://games.ohmygame.ai/";
/** What setup copies, from the installed package. */
const SDK_FILES = { "client.js": "@ohmygame/game-sdk/dist/browser/client.js", "AGENT_GUIDE.md": "@ohmygame/game-sdk/AGENT_GUIDE.md" };

const exists = (file: string) => access(file).then(() => true, () => false);

/** The installed package file `spec`, found as Node finds packages (in a package, beside the bundled engine). */
export async function packageFile(spec: string): Promise<string | undefined> {
  for (let folder = import.meta.dirname; ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, "node_modules", spec);
    if (await exists(candidate)) return candidate;
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** Where the SDK goes: a game with a build script imports it from src/ and ships public/; a static game is its own folder. */
export async function places(root: string): Promise<{ sdk: string; manifest: string }> {
  const built = (await gameContents(root)).build !== undefined;
  return built ? { sdk: path.join(root, "src", "ohmygame"), manifest: path.join(root, "public", "manifest.json") } : { sdk: path.join(root, "ohmygame"), manifest: path.join(root, "manifest.json") };
}

export const gameSdkSetup = defineEntry({
  name: "sdk_setup",
  command: ["sdk", "setup"],
  summary: "Add OhMyGame's game SDK: cloud saves, leaderboards and player sign-in",
  description:
    "Copies the SDK's browser client and its guide for agents into the game (ohmygame/, or src/ohmygame/ for a game with a build script) and makes manifest.json beside the page, which the SDK's init() reads. Until the game is shared, its preview and playtests save, rank and sign in test players on the game service on this computer (kept until the engine stops); `omg share publish` points the shared copy at OhMyGame's game service. Running it again updates the client and keeps the manifest.",
  risk: "write",
  scope: "project",
  input: Type.Object({}),
  async run(_input, context) {
    const root = await projectRoot(context.cwd ?? process.cwd());
    const { sdk, manifest } = await places(root);
    await mkdir(sdk, { recursive: true });
    for (const [name, spec] of Object.entries(SDK_FILES)) {
      const source = await packageFile(spec);
      if (!source) throw new EngineError("unavailable", `This installation has no ${spec}.`);
      await copyFile(source, path.join(sdk, name));
    }
    const made = !(await exists(manifest));
    if (made) {
      await mkdir(path.dirname(manifest), { recursive: true });
      await writeFile(manifest, "{}\n");
    }
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    const client = relative(path.join(sdk, "client.js"));
    return {
      text: [
        `Added the game SDK: ${client}, its guide ${relative(path.join(sdk, "AGENT_GUIDE.md"))}${made ? `, and ${relative(manifest)}` : ` (kept ${relative(manifest)})`}.`,
        `Use it: import { init } from ${client} (relative to the importing file); const game = await init({ allowLocalhost: ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) }); then game.storage.set/get, game.leaderboard, game.auth. The guide has the rules and limits.`,
        "Keep that allowLocalhost check as written: the preview's manifest names the game service on this computer (test accounts: any name signs in; everything is gone when the engine stops), and `omg share publish` replaces it with OhMyGame's in the shared copy, so the same code runs locally while published builds accept HTTPS only. Don't edit cloud or account in manifest.json.",
      ].join("\n"),
      data: { client, guide: relative(path.join(sdk, "AGENT_GUIDE.md")), manifest: relative(manifest), madeManifest: made },
    };
  },
});

/** The game service shared games use: the setting, or OhMyGame's for OhMyGame's own cloud; HTTPS only. */
export function gameService(configured: string | undefined, cloudUrl: string): string | undefined {
  const url = configured?.trim() || (cloudUrl.replace(/\/+$/, "") === PRODUCTION_CLOUD ? PRODUCTION_GAMES : undefined);
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? `${url.replace(/\/+$/, "")}/` : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an address is on this computer, as the local game service's are. */
function onThisComputer(address: unknown): boolean {
  try {
    return typeof address === "string" && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(address).hostname);
  } catch {
    return false;
  }
}

/** The local deployment `omg multiplayer setup` wrote into a manifest, which sharing registers online. */
export function localMultiplayer(manifest: unknown): MultiplayerManifestConfig | undefined {
  const value = (manifest as { multiplayer?: unknown } | undefined)?.multiplayer;
  return isMultiplayerManifestConfig(value, { allowLocalhost: true }) && onThisComputer(value.serverUrl) ? value : undefined;
}

/**
 * Registers a game's rooms with the game service as its publisher, as OhMyGame does when publishing: the service checks
 * with the cloud that the game is theirs, and the same settings get the same deployment again. Returns the deployment
 * the uploaded manifest names.
 */
export async function registerDeployment(
  gamesUrl: string,
  gameId: string,
  account: AccountAccess,
  local: MultiplayerManifestConfig,
  signal: AbortSignal | undefined,
  fetcher: typeof fetch = fetch,
): Promise<MultiplayerManifestConfig> {
  const { mode, adapterId, maxClients, roomPolicy, reconnectSeconds, tickMs } = local;
  const payload = JSON.stringify({ mode, adapterId, maxClients, roomPolicy, reconnectSeconds, ...(tickMs === undefined ? {} : { tickMs }) });
  const send = (token: string) =>
    fetcher(new URL(`v1/games/${encodeURIComponent(gameId)}/deployments`, gamesUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: payload,
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
  let response: Response;
  try {
    response = await fetchWithTokenRetry(account, send, { signal });
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
    throw new EngineError("unavailable", `OhMyGame's game service couldn't be reached to put the game's rooms online: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const value: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const why = typeof (value as { error?: unknown } | undefined)?.error === "string" ? (value as { error: string }).error : `HTTP ${response.status}`;
    throw new EngineError("failed", `OhMyGame's game service refused the game's rooms: ${why}`);
  }
  const same = (url: string) => url.replace(/\/+$/, "");
  const canonicalPolicy = (policy: MultiplayerManifestConfig["roomPolicy"]) => (policy === "public" ? "invite-or-public" : policy);
  if (
    !isMultiplayerManifestConfig(value) ||
    value.gameId !== gameId ||
    same(value.serverUrl) !== same(gamesUrl) ||
    value.adapterId !== adapterId ||
    value.mode !== mode ||
    value.maxClients !== maxClients ||
    canonicalPolicy(value.roomPolicy) !== canonicalPolicy(roomPolicy) ||
    value.reconnectSeconds !== reconnectSeconds ||
    value.tickMs !== tickMs
  )
    throw new EngineError("failed", "OhMyGame's game service answered with different rooms than the game's.");
  return value;
}

/**
 * The manifest.json to upload for a game that has one: its own, with `cloud` naming the game and the game service,
 * and `account` OhMyGame's sign-in (both only over HTTPS). Entries pointing at this computer are dropped; rooms set up
 * on this computer become the deployment `register` gets online. Undefined when the game has no manifest.json.
 */
export async function sharedManifest(
  folder: string,
  game: { id: string; cloudUrl: string; gamesUrl?: string; pageUrl?: string },
  register?: (local: MultiplayerManifestConfig, gamesUrl: string) => Promise<MultiplayerManifestConfig>,
): Promise<Buffer | undefined> {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(await readFile(path.join(folder, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new EngineError("invalid_input", "manifest.json isn't valid JSON, so the game SDK couldn't read it either. Fix it, or run `omg sdk setup` after removing it.");
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) throw new EngineError("invalid_input", "manifest.json must be a JSON object.");
  const local = (value: unknown) => {
    const address = (value as { issuer?: unknown; serverUrl?: unknown } | undefined)?.issuer ?? (value as { serverUrl?: unknown } | undefined)?.serverUrl;
    try {
      return typeof address === "string" && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(address).hostname);
    } catch {
      return false;
    }
  };
  for (const key of ["account", "cloud"]) if (local(manifest[key])) delete manifest[key];
  const rooms = localMultiplayer(manifest);
  if (rooms) {
    if (!game.gamesUrl || !register) throw new EngineError("unavailable", "This game has multiplayer rooms, and sharing them needs OhMyGame's game service, which this cloud has none of. Set games.url (omg config set games.url https://…).");
    manifest.multiplayer = await register(rooms, game.gamesUrl);
  }
  if (game.gamesUrl) manifest.cloud = { serverUrl: game.gamesUrl, gameId: game.id };
  if (game.cloudUrl.startsWith("https://")) {
    const issuer = game.cloudUrl.replace(/\/+$/, "");
    const origins = new Set<string>();
    try {
      origins.add(new URL(issuer).origin);
    } catch {}
    if (game.pageUrl) {
      try {
        const page = new URL(game.pageUrl);
        if (page.protocol === "https:") origins.add(page.origin);
      } catch {}
    }
    if (issuer === PRODUCTION_CLOUD) {
      origins.add("https://ohmygame.ai");
      origins.add("https://www.ohmygame.ai");
    }
    const hostOrigins = [...origins];
    manifest.account = hostOrigins.length > 1 ? { issuer, hostOrigins } : { issuer };
  }
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
}
