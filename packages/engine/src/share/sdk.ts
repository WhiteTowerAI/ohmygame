// OhMyGame's game SDK (@ohmygame/game-sdk) in a game: `omg sdk setup` copies its browser client and guide into the
// project and makes the manifest.json the SDK's init() reads; sharing fills that manifest with the game's id, the
// game service (`cloud`, for cloud saves and leaderboards) and OhMyGame sign-in (`account`), in the uploaded copy
// only. Before a game is shared, its preview serves the manifest with this computer's game service in it
// (preview/game-service.ts): saves, leaderboards and test sign-in work there, which is why games pass allowLocalhost.
// Multiplayer rooms need rules registered with the game service and aren't set up here yet.
import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import { projectRoot } from "../project/paths.ts";
import { gameContents } from "./pack.ts";

const PRODUCTION_CLOUD = "https://cloud.ohmygame.ai";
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
    "Copies the SDK's browser client and its guide for agents into the game (ohmygame/, or src/ohmygame/ for a game with a build script) and makes manifest.json beside the page, which the SDK's init() reads. Until the game is shared, its preview and playtests save, rank and sign in test players on the game service on this computer (kept until the engine stops); `omg share` points the shared copy at OhMyGame's game service. Running it again updates the client and keeps the manifest.",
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
        `Use it: import { init } from ${client} (relative to the importing file); const game = await init({ allowLocalhost: true }); then game.storage.set/get, game.leaderboard, game.auth. The guide has the rules and limits.`,
        "Pass allowLocalhost: true as written: the preview's manifest names the game service on this computer (test accounts: any name signs in; everything is gone when the engine stops), and `omg share` replaces it with OhMyGame's in the shared copy, so the same code runs in both. Don't edit cloud or account in manifest.json.",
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

/**
 * The manifest.json to upload for a game that has one: its own, with `cloud` naming the game and the game service,
 * and `account` OhMyGame's sign-in (both only over HTTPS). Entries pointing at this computer are dropped. Undefined
 * when the game has no manifest.json.
 */
export async function sharedManifest(folder: string, game: { id: string; cloudUrl: string; gamesUrl?: string }): Promise<Buffer | undefined> {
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
  if (game.gamesUrl) manifest.cloud = { serverUrl: game.gamesUrl, gameId: game.id };
  if (game.cloudUrl.startsWith("https://")) manifest.account = { issuer: game.cloudUrl.replace(/\/+$/, "") };
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
}
