// Sharing a game: `omg share` uploads it to OhMyGame, unlisted, and gives a
// link anyone can play; again, it uploads a new version behind the same link.
// `omg publish` also lists it in the community; `omg unpublish` unlists it,
// `omg unshare` deletes it. Each reaches other people, so each is `public`:
// without --yes it only previews, without building or the network.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { defineEntry, type CallContext } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { ensureWebBuild, webBuildOf } from "../project/web.ts";
import { Cloud, CloudError, type MyGame } from "./cloud.ts";
import { COVER_PATH, coverWebp, shareCover } from "./cover.ts";
import { buildGame, formatBytes, gameContents, MAX_SHARE_BYTES, writeZip, type GameContents } from "./pack.ts";
import { multiplayerSetup, multiplayerTest } from "./multiplayer.ts";
import { gameSdkSetup, gameService, localMultiplayer, registerDeployment, sharedManifest } from "./sdk.ts";

const LISTED = 20;

/** Where the shared game is, in the project's .ohmygame/ (never part of what shares). */
interface Shared {
  version: 1;
  cloud: string;
  publisherId: string;
  gameId: string;
  title: string;
  url: string;
  sharedAt: string;
  /** Listed in the community by `omg publish`. */
  listed?: boolean;
}

const stateFile = (root: string) => path.join(root, ".ohmygame", "share.json");

async function readShared(root: string): Promise<Shared | undefined> {
  try {
    const value = JSON.parse(await readFile(stateFile(root), "utf8")) as Partial<Shared>;
    return value.version === 1 && typeof value.gameId === "string" && typeof value.url === "string" ? (value as Shared) : undefined;
  } catch {
    return undefined;
  }
}

/** The game's <title>, else its folder's name. */
async function gameTitle(root: string): Promise<string> {
  const html = await readFile(path.join(root, "index.html"), "utf8").catch(() => "");
  const title = /<title>([^<]*)<\/title>/i
    .exec(html)?.[1]
    ?.replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&(amp|lt|gt|quot);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[name]!)
    .trim();
  return (title || path.basename(root)).slice(0, 200);
}

export function describeContents(contents: GameContents, root: string): string {
  if (contents.source === "unbuilt")
    return `The game hasn't been built yet. Sharing runs \`${contents.build}\` first, then shares what it puts in ${contents.plugin ? `${path.relative(root, contents.folder)}/` : "dist/, build/ or out/"}.`;
  const again = contents.plugin ? `sharing runs \`${contents.build}\` again first if the game changed` : `sharing runs \`${contents.build}\` again first`;
  const from = contents.source === "build" ? `the last build in ${path.relative(root, contents.folder)}/ (${again})` : "the game's folder";
  const lines = [`${contents.files.length} file${contents.files.length === 1 ? "" : "s"}, ${formatBytes(contents.bytes)}, from ${from}:`];
  const width = Math.max(...contents.files.slice(0, LISTED).map((file) => file.path.length));
  for (const file of contents.files.slice(0, LISTED)) lines.push(`  ${file.path.padEnd(width)}  ${formatBytes(file.bytes)}`);
  const rest = contents.files.slice(LISTED);
  if (rest.length) lines.push(`  … and ${rest.length} more, ${formatBytes(rest.reduce((total, file) => total + file.bytes, 0))}`);
  if (contents.bytes > MAX_SHARE_BYTES) lines.push(`That is more than the ${formatBytes(MAX_SHARE_BYTES)} sharing takes.`);
  return lines.join("\n");
}

const who = (user: { name?: string; email?: string; id: string }) => user.name ?? user.email ?? user.id;
const visibility = (listed: boolean | undefined) => (listed ? "Listed: anyone can find it in OhMyGame's community." : "Unlisted: only people with the link can find it.");

export function shareModule(options: { fetch?: typeof fetch } = {}): EngineModule {
  return ({ home, catalog, config, account }) => {
    const cloud = new Cloud(config, account, options.fetch);
    /** The earlier share, if it was to this cloud by this account. */
    const earlier = async (root: string, publisherId: string, url: string) => {
      const shared = await readShared(root);
      return shared && shared.cloud === url && shared.publisherId === publisherId ? shared : undefined;
    };
    const cloudFailure = (cause: unknown) => (cause instanceof CloudError ? cause.toEngineError() : cause);
    const save = async (root: string, state: Shared) => {
      await mkdir(path.dirname(stateFile(root)), { recursive: true });
      await writeFile(stateFile(root), `${JSON.stringify(state, null, 2)}\n`);
    };

    /** What `share` and `publish` would upload, for their previews. */
    const preview = async (cwd: string | undefined, publishing: boolean) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const { url, user } = cloud.ready();
      const contents = await gameContents(root, await webBuildOf(home, catalog, root));
      const before = await earlier(root, user.id, url);
      const title = before?.title ?? (await gameTitle(root));
      const cover = await shareCover(root);
      const coverLine = cover ? `Cover: ${path.relative(root, cover).split(path.sep).join("/")}` : "No cover: choose a picture in the project's assets, or playtest once (omg play).";
      const rooms = localMultiplayer(await readFile(path.join(contents.folder, "manifest.json"), "utf8").then((text) => JSON.parse(text) as unknown, () => undefined));
      const roomsLine = rooms ? [`Rooms for up to ${rooms.maxClients} players go online with it, on OhMyGame's game service.`] : [];
      const head = publishing
        ? `Lists "${title}" in OhMyGame's community as ${who(user)}: anyone can find it and play it there.${before ? ` Uploads this version first, at ${before.url}.` : " Uploads it first."}`
        : before
          ? `Shares a new version of "${title}" as ${who(user)}, at ${before.url}.`
          : `Shares "${title}" as ${who(user)}, unlisted: anyone with the link can play it.`;
      return {
        text: [head, coverLine, ...roomsLine, describeContents(contents, root)].join("\n"),
        data: { title, ...(rooms ? { multiplayer: { mode: rooms.mode, maxClients: rooms.maxClients } } : {}), ...(cover ? { cover: path.relative(root, cover).split(path.sep).join("/") } : {}), ...(before ? { url: before.url, gameId: before.gameId, listed: !!before.listed } : {}), source: contents.source, files: contents.files, bytes: contents.bytes, ...(contents.build ? { build: contents.build } : {}) },
      };
    };

    /** Builds, packs and uploads the game as a new version, making the game first if needed. */
    const upload = async (cwd: string | undefined, context: CallContext) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const { url: cloudUrl, user } = cloud.ready();
      const web = await ensureWebBuild(home, catalog, root, context);
      let contents = await gameContents(root, web);
      if (contents.build && !web) {
        context.progress(`Building: ${contents.build}`);
        await buildGame(root, context.signal);
        contents = await gameContents(root);
        if (contents.source === "unbuilt") throw new EngineError("failed", `${contents.build} finished without an index.html in dist/, build/ or out/.`);
      }
      const temporary = await mkdtemp(path.join(os.tmpdir(), "omg-share-"));
      let made: string | undefined;
      try {
        const before = await earlier(root, user.id, cloudUrl);
        let game = before ? await cloud.game(before.gameId, context.signal) : undefined;
        const again = !!game;
        // A game with the SDK's manifest names itself in it, so the game is made before it is packed.
        const sdk = contents.files.some((entry) => entry.path === "manifest.json");
        if (!game && sdk) made = (game = await cloud.createGame(await gameTitle(root), context.signal)).id;
        context.progress("Packing");
        const file = path.join(temporary, "game.zip");
        const replaced: Record<string, Buffer> = {};
        if (sdk) {
          // Rooms set up on this computer go online with the game, registered as its publisher.
          const register = async (local: MultiplayerManifestConfig, gamesUrl: string) => {
            context.progress("Putting the rooms online");
            return registerDeployment(gamesUrl, game!.id, await account.accessToken(context.signal), local, context.signal, options.fetch);
          };
          replaced["manifest.json"] = (await sharedManifest(contents.folder, { id: game!.id, cloudUrl, gamesUrl: gameService(config.get("games.url").value, cloudUrl) }, register))!;
        }
        // The cover goes where the cloud looks for it; without one (or a browser to draw it) the game still shares.
        const coverFile = await shareCover(root);
        const cover = coverFile ? await coverWebp(coverFile, context.signal) : undefined;
        const files = cover ? [...contents.files.filter((entry) => entry.path !== COVER_PATH), { path: COVER_PATH, bytes: cover.length }] : contents.files;
        if (cover) replaced[COVER_PATH] = cover;
        const zip = { file, ...(await writeZip(contents.folder, files, file, undefined, replaced)) };
        game ??= await cloud.createGame(await gameTitle(root), context.signal);
        context.progress(`Uploading ${formatBytes(zip.bytes)}`);
        const { game: shared, deployment } = await cloud.deploy(game.id, zip, context.signal);
        made = undefined;
        const link = shared.pageUrl ?? shared.playUrl;
        const state: Shared = { version: 1, cloud: cloudUrl, publisherId: user.id, gameId: shared.id, title: shared.title, url: link, sharedAt: deployment.publishedAt, ...(again && before?.listed ? { listed: true } : {}) };
        await save(root, state);
        return { root, state, again, deployment, playUrl: shared.playUrl, files: contents.files.length, bytes: zip.bytes, cover: !!cover };
      } catch (cause) {
        // A game made for this upload that never got a version goes again, so the next try starts clean.
        if (made) await cloud.deleteGame(made).catch(() => {});
        throw cloudFailure(cause);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    };

    const result = (uploaded: Awaited<ReturnType<typeof upload>>, verb: string) => ({
      text: `${verb} "${uploaded.state.title}": ${uploaded.state.url}\n${visibility(uploaded.state.listed)}`,
      links: [uploaded.state.url],
      data: { gameId: uploaded.state.gameId, deploymentId: uploaded.deployment.id, title: uploaded.state.title, url: uploaded.state.url, playUrl: uploaded.playUrl, listed: !!uploaded.state.listed, files: uploaded.files, bytes: uploaded.bytes, cover: uploaded.cover },
    });

    /** The game this project shared from this account, for publish, unpublish and unshare. */
    const sharedGame = async (cwd: string | undefined) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const { url, user } = cloud.ready();
      const before = await earlier(root, user.id, url);
      if (!before) throw new EngineError("not_found", "This project hasn't been shared from this account.", { next: "omg share" });
      return { root, before };
    };

    /** The projects on this computer that shared from this account, by game. */
    const sharedProjects = async (publisherId: string, url: string): Promise<Map<string, { root: string; shared: Shared }>> => {
      const found = new Map<string, { root: string; shared: Shared }>();
      for (const project of await ProjectRegistry.for(home).list()) {
        if (project.missing) continue;
        const shared = await earlier(project.root, publisherId, url);
        if (shared) found.set(shared.gameId, { root: project.root, shared });
      }
      return found;
    };

    const myGames = async (signal: AbortSignal | undefined): Promise<MyGame[]> => {
      try {
        return await cloud.myGames(signal);
      } catch (cause) {
        throw cloudFailure(cause);
      }
    };

    /** The game `unshare` takes down: named by its id from anywhere, else this project's. */
    const unshareTarget = async (game: string | undefined, cwd: string | undefined, signal: AbortSignal | undefined): Promise<{ root?: string; gameId: string; title: string; url: string }> => {
      if (!game) {
        const { root, before } = await sharedGame(cwd);
        return { root, gameId: before.gameId, title: before.title, url: before.url };
      }
      const { url, user } = cloud.ready();
      const local = (await sharedProjects(user.id, url)).get(game);
      if (local) return { root: local.root, gameId: game, title: local.shared.title, url: local.shared.url };
      const listed = (await myGames(signal)).find((each) => each.id === game);
      if (!listed) throw new EngineError("not_found", `You have no shared game ${game}.`, { next: "omg shares" });
      return { gameId: game, title: listed.title, url: listed.pageUrl ?? listed.playUrl };
    };

    catalog.register(gameSdkSetup);
    catalog.register(multiplayerSetup);
    catalog.register(multiplayerTest);
    catalog.register(
      defineEntry({
        name: "share",
        command: ["share"],
        summary: "Share the game as a link anyone can play",
        description:
          "Uploads the game to OhMyGame, unlisted: only people with the link find it. Sharing again uploads a new version behind the same link (a published game stays listed). A static game shares its folder; a game with package.json is built first and shares dist/, build/ or out/. Never .ohmygame/, dotfiles, node_modules, ohmygame.json or agent files. Without --yes it lists what would go, without building or uploading.",
        risk: "public",
        scope: "project",
        input: Type.Object({}),
        preview: (_input, context) => preview(context.cwd, false),
        async run(_input, context) {
          const uploaded = await upload(context.cwd, context);
          return result(uploaded, uploaded.again ? "Shared a new version of" : "Shared");
        },
      }),
      defineEntry({
        name: "publish",
        command: ["publish"],
        summary: "List the game in OhMyGame's community",
        description:
          "Uploads this version, as `omg share` does, and lists the game in the community, where anyone can find it. `omg unpublish` takes it out of the community and keeps the link. Without --yes it only says what would happen.",
        risk: "public",
        scope: "project",
        input: Type.Object({}),
        preview: (_input, context) => preview(context.cwd, true),
        async run(_input, context) {
          const uploaded = await upload(context.cwd, context);
          context.progress("Listing");
          try {
            await cloud.setListing(uploaded.state.gameId, "listed", context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          const state = { ...uploaded.state, listed: true };
          await save(uploaded.root, state);
          return result({ ...uploaded, state }, "Published");
        },
      }),
      defineEntry({
        name: "unpublish",
        command: ["unpublish"],
        summary: "Take the game out of the community, keeping its link",
        description: "The game stays shared: people with the link can still play it. `omg unshare` deletes it. Without --yes it only says what would happen.",
        risk: "public",
        scope: "project",
        input: Type.Object({}),
        async preview(_input, context) {
          const { before } = await sharedGame(context.cwd);
          return { text: `Takes "${before.title}" out of OhMyGame's community. ${before.url} keeps working for people who have it.`, data: { gameId: before.gameId, url: before.url } };
        },
        async run(_input, context) {
          const { root, before } = await sharedGame(context.cwd);
          try {
            await cloud.setListing(before.gameId, "unlisted", context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          const { listed: _listed, ...state } = before;
          await save(root, state);
          return { text: `"${before.title}" is out of the community. ${before.url} still works.\n${visibility(false)}`, links: [before.url], data: { gameId: before.gameId, url: before.url, listed: false } };
        },
      }),
      defineEntry({
        name: "unshare",
        command: ["unshare"],
        summary: "Take a shared game down",
        description: "Deletes the game this project shared from OhMyGame (or the one --game names, from anywhere; `omg shares` lists them): its link stops working. The project itself is untouched. Without --yes it only says what would go.",
        risk: "public",
        scope: "project",
        input: Type.Object({ game: Type.Optional(Type.String({ minLength: 1, description: "A shared game's id, as `omg shares` lists it; this project's by default" })) }),
        async preview(input, context) {
          const target = await unshareTarget(input.game, context.cwd, context.signal);
          return { text: `Deletes "${target.title}" from OhMyGame: ${target.url} stops working.`, data: { gameId: target.gameId, url: target.url } };
        },
        async run(input, context) {
          const target = await unshareTarget(input.game, context.cwd, context.signal);
          try {
            if (await cloud.game(target.gameId, context.signal)) await cloud.deleteGame(target.gameId, context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          if (target.root) await rm(stateFile(target.root), { force: true });
          return { text: `Deleted "${target.title}". ${target.url} no longer works.`, data: { gameId: target.gameId } };
        },
      }),
      defineEntry({
        name: "shares",
        command: ["shares"],
        summary: "List the games you've shared, with their links and the projects they came from",
        description: "Every game this account has shared, listed in the community or not, newest change first, and which project on this computer it came from. `omg unshare --game <id>` takes one down.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run(_input, context) {
          const { url, user } = cloud.ready();
          const [games, local] = await Promise.all([myGames(context.signal), sharedProjects(user.id, url)]);
          const shares = games
            .map((game) => ({
              id: game.id,
              title: game.title,
              url: game.pageUrl ?? game.playUrl,
              listed: game.listingStatus === "listed",
              updatedAt: game.updatedAt,
              ...(game.coverUrl ? { coverUrl: game.coverUrl } : {}),
              ...(local.has(game.id) ? { project: local.get(game.id)!.root } : {}),
            }))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const text = shares.length
            ? shares.map((share) => `${share.id}  ${share.title}  ${share.listed ? "listed" : "unlisted"}  ${share.url}  ${share.project ? path.basename(share.project) : "(not from a project here)"}`).join("\n")
            : "You haven't shared a game yet. `omg share` in a project shares it.";
          return { text, data: { shares } };
        },
      }),
      defineEntry({
        name: "community",
        command: ["community"],
        summary: "List the games people have published to OhMyGame's community",
        description: "The newest listed games in OhMyGame's community, with who made them, their views and likes, and the link to play each. Anyone can look; no sign-in needed.",
        risk: "read",
        scope: "global",
        input: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "How many games, at most 50 (24 when left out)" })) }),
        async run(input, context) {
          let listed: Awaited<ReturnType<Cloud["community"]>>;
          try {
            listed = await cloud.community(input.limit ?? 24, context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          const games = (Array.isArray(listed) ? listed : []).map((game) => ({
            id: game.id,
            title: game.title,
            author: game.author?.displayName ?? "",
            url: game.pageUrl ?? game.playUrl,
            ...(game.coverUrl ? { coverUrl: game.coverUrl } : {}),
            ...(game.author?.avatarUrl ? { avatarUrl: game.author.avatarUrl } : {}),
            ...(game.stats ? { views: game.stats.viewCount, likes: game.stats.likeCount } : {}),
            publishedAt: game.publishedAt,
            // The page filters by when a game was first listed and finds it by its description, as OhMyGame's does.
            ...(game.firstListedAt ? { firstListedAt: game.firstListedAt } : {}),
            ...(game.description ? { description: game.description } : {}),
          }));
          const text = games.length
            ? games.map((game) => `${game.title}  by ${game.author}${game.views === undefined ? "" : `  ${game.views} views, ${game.likes} likes`}  ${game.url}`).join("\n")
            : "No games in the community yet. `omg publish` lists yours there.";
          return { text, data: { games } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
