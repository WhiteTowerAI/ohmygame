// Sharing a game: `omg share publish` uploads it to OhMyGame and lists it in the
// community, as OhMyGame's Publish does, with a link anyone can play; again, it
// uploads a new version behind the same link. There are no unlisted shares, so
// the cloud isn't free hosting. `omg share remove` deletes it. Both reach other
// people, so both are `public`: without --yes they only preview, without
// building or the network.
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { UNTITLED_PROJECT } from "@omg/protocol";
import { Type } from "typebox";
import type { MultiplayerManifestConfig } from "@ohmygame/game-sdk/protocol";
import { fallbackOf } from "../core/config.ts";
import { defineEntry, type CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { parseStored, refuseUnreadable, writeStoredAsync } from "../core/stored.ts";
import type { EngineModule } from "../core/module.ts";
import { createArchiveTempDir } from "../project/archive.ts";
import { chosenCover, chosenTitle, projectRoot } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { ensurePlayable, webBuildOf } from "../project/web.ts";
import { Cloud, CloudError, type CloudComment, type CloudGame, type CloudProfile, type CommunityGame, type MyGame } from "./cloud.ts";
import { COVER_PATH, coverWebp, fetchExistingCoverWebp, previewCoverWarning, shareCover } from "./cover.ts";
import { discoverLegacySharedProjects, findLegacyProjectForWorkspace, matchesSharedCloudUrl, resolveStartupRoot } from "./legacy.ts";
import { formatBytes, gameContents, latestProjectMtimeMs, MAX_SHARE_BYTES, writeZip, type GameContents } from "./pack.ts";
import { multiplayerSetup, multiplayerTest } from "./multiplayer.ts";
import { gameSdkSetup, gameService, localMultiplayer, registerDeployment, sharedManifest } from "./sdk.ts";
import { isInsidePath, relativePath } from "../core/relative.ts";

const LISTED = 20;

/** Where the shared game is, in the project's .ohmygame/ (never part of what shares). */
interface Shared {
  version: 1;
  cloud: string;
  publisherId: string;
  gameId: string;
  title: string;
  /** What the community shows under the title, as last shared from here. */
  description?: string;
  /** The end of its page's address. */
  name?: string;
  url: string;
  sharedAt: string;
}

/** The title and description a share asks for; left out, a new game takes the page's title and none. */
interface About {
  title?: string;
  description?: string;
}

/** The cloud's rule for a page name (its game-names contract): stored lowercase. */
const PAGE_NAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const PAGE_NAME_RULES = "Use 3 to 32 lowercase letters, digits and hyphens, starting and ending with a letter or digit.";

const stateFile = (root: string) => path.join(root, ".ohmygame", "share.json");

/** The last share; a share.json this version can't read stops sharing, which would list the game again. */
async function readShared(root: string): Promise<Shared | undefined> {
  const text = await readFile(stateFile(root), "utf8").catch(() => undefined);
  const stored = parseStored(text, undefined as Shared | undefined, (value) =>
    value.version === 1 && typeof value.gameId === "string" && typeof value.url === "string" ? (value as unknown as Shared) : undefined);
  refuseUnreadable(stored, ".ohmygame/share.json");
  return stored.value;
}

/** The game's <title> (when customized), else ohmygame.json's title, else its folder's name. */
async function gameTitle(root: string, packRoot = root): Promise<string> {
  const folder = path.basename(root);
  const html = await readFile(path.join(packRoot, "index.html"), "utf8").catch(() => "");
  const pageTitle = /<title>([^<]*)<\/title>/i
    .exec(html)?.[1]
    ?.replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&(amp|lt|gt|quot);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[name]!)
    .trim();
  const projectTitle = (await chosenTitle(root)) ?? (packRoot !== root ? await chosenTitle(packRoot) : undefined);
  const customTitle = projectTitle && projectTitle !== UNTITLED_PROJECT ? projectTitle : undefined;
  const chosen = pageTitle && pageTitle !== folder && pageTitle !== path.basename(packRoot) ? pageTitle : (customTitle ?? (pageTitle || folder));
  return chosen.slice(0, 200);
}

export function describeContents(contents: GameContents, root: string): string {
  if (contents.source === "unbuilt")
    return `The game hasn't been built yet. Sharing runs \`${contents.build}\` first, then shares what it puts in ${contents.plugin ? `${relativePath(root, contents.folder)}/` : "dist/, build/ or out/"}.`;
  const again = contents.plugin ? `sharing runs \`${contents.build}\` again first if the game changed` : `sharing runs \`${contents.build}\` again first`;
  const from = contents.source === "build" ? `the last build in ${relativePath(root, contents.folder)}/ (${again})` : "the game's folder";
  const lines = [`${contents.files.length} file${contents.files.length === 1 ? "" : "s"}, ${formatBytes(contents.bytes)}, from ${from}:`];
  const width = Math.max(...contents.files.slice(0, LISTED).map((file) => file.path.length));
  for (const file of contents.files.slice(0, LISTED)) lines.push(`  ${file.path.padEnd(width)}  ${formatBytes(file.bytes)}`);
  const rest = contents.files.slice(LISTED);
  if (rest.length) lines.push(`  … and ${rest.length} more, ${formatBytes(rest.reduce((total, file) => total + file.bytes, 0))}`);
  if (contents.bytes > MAX_SHARE_BYTES) lines.push(`That is more than the ${formatBytes(MAX_SHARE_BYTES)} sharing takes.`);
  return lines.join("\n");
}

const who = (user: { name?: string; email?: string; id: string }) => user.name ?? user.email ?? user.id;

/** A share's title and description as asked: a title is trimmed (blank is none), a description too. */
const aboutOf = (input: { title?: string; description?: string }): About => ({
  ...(input.title?.trim() ? { title: input.title.trim() } : {}),
  ...(input.description !== undefined ? { description: input.description.trim() } : {}),
});

/** The page address with `name` for the one it has now, when that one ends in its current name. */
function pageAt(url: string, current: string | undefined, name: string): string | undefined {
  if (!current || !url.endsWith(`/${current}`)) return undefined;
  return `${url.slice(0, -current.length)}${name}`;
}

/** Extracts a valid cloud page name from a `<site>/g/<name>` address, if the URL already points to one. */
function pageNameFromUrl(url: string): string | undefined {
  try {
    const match = /^\/g\/([^/]+)\/?$/.exec(new URL(url).pathname);
    const candidate = match?.[1]?.toLowerCase();
    return candidate && PAGE_NAME.test(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function shareModule(options: { fetch?: typeof fetch; legacyDataDirs?: readonly string[] } = {}): EngineModule {
  return ({ home, catalog, config, account }) => {
    interface LocalSharedProject {
      root: string;
      shared: Shared;
      startupDirectory?: string;
    }
    const cloud = new Cloud(config, account, options.fetch);
    const cloudFailure = (cause: unknown) => (cause instanceof CloudError ? cause.toEngineError() : cause);
    const save = (root: string, state: Shared) => writeStoredAsync(stateFile(root), state);
    // compat: since 0.0.0-beta.6.2, remove from 0.0.0-beta.8 and 2027-01-19. Backfills page name on share.json records saved before games had page names.
    /**
     * Backfills `name` (and `pageUrl`) on a legacy `share.json` saved before games had page names.
     * Re-reads before persisting so a concurrent `share_name` rename is never overwritten, and never fails on read-only or missing paths.
     */
    const backfillShare = async (
      root: string,
      before: Shared,
      page: { id: string; name?: string; pageUrl?: string },
    ): Promise<Shared> => {
      if (before.name || !page.name) return before;
      const current = await readShared(root).catch(() => undefined);
      if (!current || current.gameId !== page.id || current.name) return current ?? before;
      const updated: Shared = { ...current, name: page.name, ...(page.pageUrl ? { url: page.pageUrl } : {}) };
      await save(root, updated).catch(() => {});
      return updated;
    };
    const backfillLocalShares = async (
      local: Map<string, LocalSharedProject>,
      games: readonly { id: string; name?: string; pageUrl?: string }[],
    ): Promise<void> => {
      await Promise.all(
        games.map(async (game) => {
          if (!game.name) return;
          const entry = local.get(game.id);
          if (!entry || entry.shared.name) return;
          entry.shared = await backfillShare(entry.root, entry.shared, game);
        }),
      );
    };
    /** The earlier share, if it was to this cloud by this account (accepting beta.5.15 apex production cloud URLs). */
    const earlier = async (root: string, publisherId: string, url: string) => {
      const shared = await readShared(root);
      if (!shared || !matchesSharedCloudUrl(shared.cloud, url) || shared.publisherId !== publisherId) return undefined;
      const inferred = !shared.name ? pageNameFromUrl(shared.url) : undefined;
      if (shared.cloud !== url || inferred) {
        const normalized: Shared = {
          ...shared,
          cloud: url,
          ...(inferred ? { name: inferred } : {}),
        };
        await save(root, normalized).catch(() => {});
        return normalized;
      }
      return shared;
    };
    /** Falls back to beta.5 `.ohmygame/settings.json` `publication` when upgraded while signed out, verifying ownership via `cloud.game`. */
    const earlierOrLegacy = async (
      root: string,
      publisherId: string,
      url: string,
      signal?: AbortSignal,
    ): Promise<{ shared?: Shared; remote?: CloudGame }> => {
      const direct = await earlier(root, publisherId, url);
      if (direct) return { shared: direct };
      if (existsSync(stateFile(root))) return {};
      const legacy = await findLegacyProjectForWorkspace(root, options.legacyDataDirs);
      if (!legacy?.publication) return {};
      const remote = await cloud.game(legacy.publication.gameId, signal).catch(() => undefined);
      if (!remote || (remote.publisherId && remote.publisherId !== publisherId)) return {};
      const migrated: Shared = {
        version: 1,
        cloud: url,
        publisherId,
        gameId: remote.id,
        title: remote.title || legacy.publication.title || legacy.name || path.basename(root),
        description: remote.description ?? legacy.publication.description ?? "",
        ...(remote.name ? { name: remote.name } : legacy.publication.name ? { name: legacy.publication.name } : {}),
        url: remote.pageUrl ?? legacy.publication.pageUrl ?? remote.playUrl,
        sharedAt: legacy.publication.publishedAt,
      };
      await save(root, migrated).catch(() => {});
      return { shared: migrated, remote };
    };
    const existingGame = async (gameId: string, signal: AbortSignal | undefined): Promise<CloudGame> => {
      let existing: CloudGame | undefined;
      try {
        existing = await cloud.game(gameId, signal);
      } catch (cause) {
        throw cloudFailure(cause);
      }
      if (!existing) throw new EngineError("not_found", `You have no shared game ${gameId}.`, { next: "omg share list" });
      return existing;
    };

    /** Registered projects on this computer that already have `.ohmygame/share.json` for this account. */
    const registeredSharedProjects = async (publisherId: string, url: string) => {
      const listed = await ProjectRegistry.for(home).list();
      const found = new Map<string, LocalSharedProject>();
      for (const project of listed) {
        if (project.missing && !existsSync(project.root)) continue;
        const shared = await earlier(project.root, publisherId, url).catch(() => undefined);
        if (shared) found.set(shared.gameId, { root: project.root, shared });
      }
      return { found, registeredRoots: listed.map((project) => project.root) };
    };

    /** Attaches beta.5 / unregistered local projects for any account games not yet matched in `found`. */
    const attachLegacySharedProjects = async (
      found: Map<string, LocalSharedProject>,
      registeredRoots: readonly string[],
      publisherId: string,
      url: string,
      ownedGames: readonly MyGame[],
    ): Promise<void> => {
      if (!ownedGames.length) return;
      const ownedById = new Map(ownedGames.map((game) => [game.id, game]));
      if ([...ownedById.keys()].every((id) => found.has(id))) return;
      const projectsFolder = config.get("projects.folder").value ?? fallbackOf("projects.folder", undefined).fallback;
      const legacyFound = await discoverLegacySharedProjects({
        publisherId,
        cloudUrl: url,
        ownedGameIds: new Set(ownedById.keys()),
        alreadyMatchedGameIds: new Set(found.keys()),
        registeredRoots,
        ...(projectsFolder ? { projectsFolder } : {}),
        ...(options.legacyDataDirs ? { legacyDataDirs: options.legacyDataDirs } : {}),
      });
      for (const [gameId, item] of legacyFound) {
        const owned = ownedById.get(gameId);
        if (!owned || found.has(gameId)) continue;
        const existingShare = await earlier(item.root, publisherId, url).catch(() => undefined);
        const state: Shared = existingShare ?? {
          version: 1,
          cloud: url,
          publisherId,
          gameId,
          title: owned.title || item.publication.title || path.basename(item.root),
          description: owned.description ?? item.publication.description ?? "",
          ...(owned.name ? { name: owned.name } : item.publication.name ? { name: item.publication.name } : {}),
          url: owned.pageUrl ?? item.publication.pageUrl ?? owned.playUrl,
          sharedAt: item.publication.publishedAt,
        };
        if (!existingShare && !existsSync(stateFile(item.root))) {
          await save(item.root, state).catch(() => {});
        }
        found.set(gameId, {
          root: item.root,
          shared: state,
          ...(item.startupDirectory ? { startupDirectory: item.startupDirectory } : {}),
        });
      }
    };

    /** What `share` would upload, for its preview. */
    const preview = async (cwd: string | undefined, about: About = {}, gameId?: string, signal?: AbortSignal) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const packRoot = await resolveStartupRoot(root, undefined, options.legacyDataDirs);
      const { url, user } = cloud.ready();
      const contents = await gameContents(packRoot, await webBuildOf(home, catalog, packRoot));
      const resolvedBefore = await earlierOrLegacy(root, user.id, url, signal);
      let before = resolvedBefore.shared;
      const existing = gameId ? await existingGame(gameId, signal) : undefined;
      let remote: CloudGame | undefined = resolvedBefore.remote;
      if (!existing && before && !before.name) {
        remote ??= await cloud.game(before.gameId, signal).catch(() => undefined);
        if (remote?.name) before = await backfillShare(root, before, remote);
      } else if (existing?.name && before && !before.name && before.gameId === existing.id) {
        before = await backfillShare(root, before, existing);
      }
      const sameBefore = existing ? (before?.gameId === existing.id ? before : undefined) : before;
      const targetUrl = existing ? (existing.pageUrl ?? existing.playUrl) : before?.url;
      const targetId = existing?.id ?? before?.gameId;
      const targetName = existing?.name ?? before?.name;
      const targetDeploymentStatus = existing?.deploymentStatus ?? remote?.deploymentStatus;
      const title = about.title ?? existing?.title ?? before?.title ?? (await gameTitle(root, packRoot));
      const description = about.description ?? existing?.description ?? before?.description ?? "";
      const cover = (await shareCover(root)) ?? (packRoot !== root ? await shareCover(packRoot) : undefined);
      const coverBase = cover && isInsidePath(packRoot, cover) ? packRoot : root;
      const coverRelative = cover ? relativePath(coverBase, cover) : undefined;
      const coverWarning = cover ? await previewCoverWarning(cover, coverRelative) : undefined;
      const coverLine = cover ? `Cover: ${coverRelative}` : "No cover: choose a picture in the project's assets, or playtest once (omg play).";
      const rooms = localMultiplayer(await readFile(path.join(contents.folder, "manifest.json"), "utf8").then((text) => JSON.parse(text) as unknown, () => undefined));
      const roomsLine = rooms ? [`Rooms for up to ${rooms.maxClients} players go online with it, on OhMyGame's game service.`] : [];
      const head = targetUrl
        ? `Shares a new version of "${title}" as ${who(user)}, at ${targetUrl}.`
        : `Shares "${title}" as ${who(user)} in OhMyGame's community: anyone can find it and play it.`;
      return {
        text: [head, coverLine, ...(coverWarning ? [`Warning: ${coverWarning}`] : []), ...roomsLine, describeContents(contents, packRoot)].join("\n"),
        data: { title, description, ...(targetName ? { name: targetName } : {}), ...(targetDeploymentStatus ? { deploymentStatus: targetDeploymentStatus } : {}), ...(sameBefore ? { sharedAt: sameBefore.sharedAt } : {}), ...(cover ? { coverFrom: (await chosenCover(root)) ? "chosen" : "playtest" } : {}), ...(rooms ? { multiplayer: { mode: rooms.mode, maxClients: rooms.maxClients } } : {}), ...(coverRelative ? { cover: coverRelative } : {}), ...(coverWarning ? { coverWarning } : {}), ...(targetUrl && targetId ? { url: targetUrl, gameId: targetId } : {}), source: contents.source, files: contents.files, bytes: contents.bytes, ...(contents.build ? { build: contents.build } : {}) },
      };
    };

    /** Builds, packs and uploads the game as a new version, making the game first if needed, and lists it. */
    const upload = async (cwd: string | undefined, context: CallContext, about: About = {}, gameId?: string) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const packRoot = await resolveStartupRoot(root, undefined, options.legacyDataDirs);
      const { url: cloudUrl, user } = cloud.ready();
      const { shared: before, remote: legacyRemote } = await earlierOrLegacy(root, user.id, cloudUrl, context.signal);
      const target = gameId ? await existingGame(gameId, context.signal) : undefined;
      const built = await ensurePlayable(home, catalog, packRoot, context, { rebuild: true, install: false });
      const contents = await gameContents(packRoot, built?.web);
      if (contents.source === "unbuilt") throw new EngineError("failed", `${contents.build} finished without an index.html in dist/, build/ or out/.`);
      const temporary = await createArchiveTempDir(home, "share-");
      let made: string | undefined;
      try {
        let game = target ?? legacyRemote ?? (before ? await cloud.game(before.gameId, context.signal) : undefined);
        const sameBefore = before && game && before.gameId === game.id ? before : undefined;
        const again = !!game;
        const make = async () => cloud.createGame(about.title ?? (await gameTitle(root, packRoot)), about.description ?? "", context.signal);
        // A game with the SDK's manifest names itself in it, so the game is made before it is packed.
        const sdk = contents.files.some((entry) => entry.path === "manifest.json");
        if (!game && sdk) made = (game = await make()).id;
        context.progress("Packing");
        const file = path.join(temporary, "game.zip");
        const replaced: Record<string, Buffer> = {};
        if (sdk) {
          // Rooms set up on this computer go online with the game, registered as its publisher.
          const register = async (local: MultiplayerManifestConfig, gamesUrl: string) => {
            context.progress("Putting the rooms online");
            return registerDeployment(gamesUrl, game!.id, account, local, context.signal, options.fetch);
          };
          replaced["manifest.json"] = (await sharedManifest(contents.folder, { id: game!.id, cloudUrl, gamesUrl: gameService(config.get("games.url").value, cloudUrl), pageUrl: game!.pageUrl }, register))!;
        }
        // The cover goes where the cloud looks for it; without one (or a browser to draw it) the game still shares.
        const coverFile = (await shareCover(root)) ?? (packRoot !== root ? await shareCover(packRoot) : undefined);
        const coverBase = coverFile && isInsidePath(packRoot, coverFile) ? packRoot : root;
        const coverRelative = coverFile ? relativePath(coverBase, coverFile) : undefined;
        const converted = coverFile ? await coverWebp(coverFile, context.signal, coverRelative) : undefined;
        const cover = converted?.webp;
        const coverWarning = converted?.warning;
        const files = cover ? [...contents.files.filter((entry) => entry.path !== COVER_PATH), { path: COVER_PATH, bytes: cover.length }] : contents.files;
        if (cover) replaced[COVER_PATH] = cover;
        const zip = {
          file,
          ...(await writeZip(contents.folder, files, file, {
            replaced,
            purpose: "sharing",
            stripImages: true,
            hash: true,
            signal: context.signal,
          })),
        };
        if (!game) made = (game = await make()).id;
        context.progress(`Uploading ${formatBytes(zip.bytes)}`);
        const { game: deployed, deployment } = await cloud.deploy(game.id, zip, context.signal);
        let shared = deployed;
        // Update live title or description only after the new version uploads, keeping the other as it is.
        if (again && (about.title !== undefined || about.description !== undefined)) {
          shared = await cloud.updateGame(
            shared.id,
            { title: about.title ?? shared.title, description: about.description ?? shared.description ?? game.description ?? sameBefore?.description ?? "" },
            context.signal,
          );
        }
        // Every share is listed, again too: one shared before listing came in, or taken out on the website, goes back.
        context.progress("Listing");
        await cloud.setListing(shared.id, "listed", context.signal);
        made = undefined;
        const link = shared.pageUrl ?? shared.playUrl;
        const description = shared.description ?? game.description ?? about.description ?? sameBefore?.description ?? "";
        const name = shared.name ?? game.name;
        const state: Shared = { version: 1, cloud: cloudUrl, publisherId: user.id, gameId: shared.id, title: shared.title, description, ...(name ? { name } : {}), url: link, sharedAt: deployment.publishedAt };
        await save(root, state);
        if (gameId) {
          // If another registered project on this computer still pointed at this game, unlink it so this project owns updates now.
          const resolvedRoot = path.resolve(root);
          for (const project of await ProjectRegistry.for(home).list()) {
            if ((project.missing && !existsSync(project.root)) || path.resolve(project.root) === resolvedRoot) continue;
            const linked = await earlier(project.root, user.id, cloudUrl).catch(() => undefined);
            if (linked?.gameId === shared.id) await rm(stateFile(project.root), { force: true }).catch(() => {});
          }
        }
        return { root, state, again, deployment, playUrl: shared.playUrl, files: contents.files.length, bytes: zip.bytes, cover: !!cover, ...(coverWarning ? { coverWarning } : {}) };
      } catch (cause) {
        // A game made for this upload that never got listed goes again: the next try starts clean, and nothing stays unlisted.
        if (made) await cloud.deleteGame(made).catch(() => {});
        throw cloudFailure(cause);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    };

    const result = (uploaded: Awaited<ReturnType<typeof upload>>, verb: string) => ({
      text: `${verb} "${uploaded.state.title}" in OhMyGame's community: ${uploaded.state.url}${uploaded.coverWarning ? `\nWarning: ${uploaded.coverWarning}` : ""}`,
      links: [uploaded.state.url],
      data: { gameId: uploaded.state.gameId, deploymentId: uploaded.deployment.id, title: uploaded.state.title, description: uploaded.state.description ?? "", ...(uploaded.state.name ? { name: uploaded.state.name } : {}), url: uploaded.state.url, playUrl: uploaded.playUrl, files: uploaded.files, bytes: uploaded.bytes, cover: uploaded.cover, ...(uploaded.coverWarning ? { coverWarning: uploaded.coverWarning } : {}) },
    });

    /** The game this project shared from this account, for unshare. */
    const sharedGame = async (cwd: string | undefined, signal?: AbortSignal) => {
      const root = await projectRoot(cwd ?? process.cwd());
      const { url, user } = cloud.ready();
      const { shared: before } = await earlierOrLegacy(root, user.id, url, signal);
      if (!before) throw new EngineError("not_found", "This project hasn't been shared from this account.", { next: "omg share publish" });
      return { root, before };
    };

    const myGames = async (signal: AbortSignal | undefined): Promise<MyGame[]> => {
      try {
        return (await cloud.myProfile(signal)).games;
      } catch (cause) {
        throw cloudFailure(cause);
      }
    };

    /** A comment's text as it would be posted; throws when it can't be, or nobody is signed in to post it. */
    const commentText = (text: string) => {
      if (!account.user()) throw new EngineError("auth_required", "Commenting needs you signed in to OhMyGame.", { next: "omg account login" });
      const trimmed = text.trim();
      if (!trimmed) throw new EngineError("invalid_input", "The comment is empty.");
      if ([...trimmed].length > COMMENT_MAX) throw new EngineError("invalid_input", `A comment is at most ${COMMENT_MAX} characters; this one has ${[...trimmed].length}.`);
      return trimmed;
    };

    /** The shared game `share edit`, `share rename` and `unshare` act on: named by its id from anywhere, else this project's. */
    const sharedTarget = async (game: string | undefined, cwd: string | undefined, signal: AbortSignal | undefined): Promise<{ root?: string; gameId: string; title: string; url: string; name?: string }> => {
      if (!game) {
        const { root, before } = await sharedGame(cwd, signal);
        return { root, gameId: before.gameId, title: before.title, url: before.url, ...(before.name ? { name: before.name } : {}) };
      }
      const { url, user } = cloud.ready();
      const { found: local, registeredRoots } = await registeredSharedProjects(user.id, url);
      const hit = local.get(game);
      if (hit) return { root: hit.root, gameId: game, title: hit.shared.title, url: hit.shared.url, ...(hit.shared.name ? { name: hit.shared.name } : {}) };
      const listed = (await myGames(signal)).find((each) => each.id === game);
      if (!listed) throw new EngineError("not_found", `You have no shared game ${game}.`, { next: "omg share list" });
      await attachLegacySharedProjects(local, registeredRoots, user.id, url, [listed]);
      const legacyHit = local.get(game);
      if (legacyHit) return { root: legacyHit.root, gameId: game, title: listed.title, url: listed.pageUrl ?? listed.playUrl, ...(listed.name ? { name: listed.name } : {}) };
      return { gameId: game, title: listed.title, url: listed.pageUrl ?? listed.playUrl, ...(listed.name ? { name: listed.name } : {}) };
    };

    /** The game `share edit` changes, and its title and description after: the cloud's now, where the input leaves one out. */
    const edit = async (input: { game?: string; title?: string; description?: string }, cwd: string | undefined, signal: AbortSignal | undefined) => {
      const asked = aboutOf(input);
      if (asked.title === undefined && asked.description === undefined) throw new EngineError("invalid_input", "Nothing to change: give --title or --description.");
      const target = await sharedTarget(input.game, cwd, signal);
      const now = await existingGame(target.gameId, signal);
      return { target, now, about: { title: asked.title ?? now.title, description: asked.description ?? now.description ?? "" } };
    };

    catalog.register(gameSdkSetup);
    catalog.register(multiplayerSetup);
    catalog.register(multiplayerTest);
    catalog.register(
      defineEntry({
        name: "share",
        command: ["share", "publish"],
        summary: "Share the game in OhMyGame's community, with a link anyone can play",
        description:
          "Uploads the game to OhMyGame and lists it in the community, where anyone can find and play it; there are no unlisted shares. Sharing again uploads a new version behind the same link; pass --game <id> (from `omg share list`) to update an existing shared game from this project and link it here. `omg share remove` takes it down. A static game shares its folder; a game with package.json is built first and shares dist/, build/ or out/. Never .ohmygame/, dotfiles, node_modules, ohmygame.json or agent files. Without --yes it lists what would go, without building or uploading.",
        risk: "public",
        scope: "project",
        input: Type.Object({
          game: Type.Optional(Type.String({ minLength: 1, description: "An existing shared game's id to update, as `omg share list` lists it; this project's by default" })),
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Its title in the community; a new game takes the page's <title>, and one shared before keeps its own" })),
          description: Type.Optional(Type.String({ maxLength: 2000, description: "What the community shows under the title; one shared before keeps its own" })),
        }),
        preview: (input, context) => preview(context.cwd, aboutOf(input), input.game, context.signal),
        async run(input, context) {
          const uploaded = await upload(context.cwd, context, aboutOf(input), input.game);
          return result(uploaded, uploaded.again ? "Shared a new version of" : "Shared");
        },
      }),
      defineEntry({
        name: "share_name",
        command: ["share", "rename"],
        summary: "Change the end of the shared game's page address",
        description: `Gives the game this project shared (or the one --game names, from anywhere; \`omg share list\` lists them) a new page name, <site>/g/<name>. ${PAGE_NAME_RULES} The address it had keeps leading to it until it is renamed again. Without --yes it only checks that the name is free.`,
        risk: "public",
        scope: "project",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 64, description: "The new name" }),
          game: Type.Optional(Type.String({ minLength: 1, description: "A shared game's id, as `omg share list` lists it; this project's by default" })),
        }),
        async preview(input, context) {
          const target = await sharedTarget(input.game, context.cwd, context.signal);
          const name = input.name.trim().toLowerCase();
          let current = target.name;
          let currentUrl = target.url;
          if (!current) {
            const fetched = await existingGame(target.gameId, context.signal);
            current = fetched.name;
            currentUrl = fetched.pageUrl ?? target.url;
            if (target.root && fetched.name) {
              const before = await readShared(target.root).catch(() => undefined);
              if (before) await backfillShare(target.root, before, fetched);
            }
          }
          if (name === current) return { text: `"${target.title}" is already at ${currentUrl}.`, data: { name, url: currentUrl, available: true } };
          if (!PAGE_NAME.test(name)) throw new EngineError("invalid_input", PAGE_NAME_RULES);
          let answer: Awaited<ReturnType<Cloud["nameAvailability"]>>;
          try {
            answer = await cloud.nameAvailability(name, target.gameId, context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          if (!answer.available)
            throw new EngineError(answer.reason === "taken" ? "conflict" : "invalid_input", answer.reason === "taken" ? "Another game has this name." : answer.reason === "reserved" ? "This name is reserved." : PAGE_NAME_RULES);
          const url = pageAt(currentUrl, current, name);
          return { text: `Moves "${target.title}" to ${url ?? `the page name ${name}`}; ${currentUrl} keeps leading to it until it is renamed again.`, data: { name, available: true, ...(url ? { url } : {}) } };
        },
        async run(input, context) {
          const target = await sharedTarget(input.game, context.cwd, context.signal);
          const name = input.name.trim().toLowerCase();
          if (!PAGE_NAME.test(name)) throw new EngineError("invalid_input", PAGE_NAME_RULES);
          let game: CloudGame;
          try {
            game = await cloud.setName(target.gameId, name, context.signal);
          } catch (cause) {
            if (cause instanceof CloudError) {
              if (cause.cloudCode === "name_taken") throw new EngineError("conflict", "Another game has this name.");
              if (cause.cloudCode === "name_reserved") throw new EngineError("invalid_input", "This name is reserved.");
              if (cause.cloudCode === "name_invalid") throw new EngineError("invalid_input", PAGE_NAME_RULES);
            }
            throw cloudFailure(cause);
          }
          const url = game.pageUrl ?? target.url;
          const before = target.root ? await readShared(target.root) : undefined;
          if (target.root && before) await save(target.root, { ...before, name: game.name ?? name, url });
          return { text: `"${target.title}" is now at ${url}`, links: [url], data: { gameId: target.gameId, name: game.name ?? name, url } };
        },
      }),
      defineEntry({
        name: "share_edit",
        command: ["share", "edit"],
        summary: "Change the shared game's title or description",
        description: "Changes what the community shows for the game this project shared (or the one --game names, from anywhere; `omg share list` lists them), without sharing it again. Without --yes it only says what would change.",
        risk: "public",
        scope: "project",
        input: Type.Object({
          game: Type.Optional(Type.String({ minLength: 1, description: "A shared game's id, as `omg share list` lists it; this project's by default" })),
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Its new title" })),
          description: Type.Optional(Type.String({ maxLength: 2000, description: "Its new description; empty for none" })),
        }),
        async preview(input, context) {
          const { target, about } = await edit(input, context.cwd, context.signal);
          return { text: `Shows "${target.title}" in the community as "${about.title}"${about.description ? `: ${about.description}` : ", with no description"}.`, data: { gameId: target.gameId, ...about } };
        },
        async run(input, context) {
          const { target, now, about } = await edit(input, context.cwd, context.signal);
          try {
            await cloud.updateGame(target.gameId, about, context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          const before = target.root ? await readShared(target.root) : undefined;
          if (target.root && before) {
            await save(target.root, {
              ...before,
              ...about,
              ...(!before.name && now.name ? { name: now.name, ...(now.pageUrl ? { url: now.pageUrl } : {}) } : {}),
            });
          }
          return { text: `"${about.title}" is updated in the community: ${target.url}`, links: [target.url], data: { gameId: target.gameId, ...about, url: target.url } };
        },
      }),
      defineEntry({
        name: "unshare",
        command: ["share", "remove"],
        summary: "Take a shared game down",
        description: "Deletes the game this project shared from OhMyGame (or the one --game names, from anywhere; `omg share list` lists them): its link stops working. The project itself is untouched. Without --yes it only says what would go.",
        risk: "public",
        scope: "project",
        input: Type.Object({ game: Type.Optional(Type.String({ minLength: 1, description: "A shared game's id, as `omg share list` lists it; this project's by default" })) }),
        async preview(input, context) {
          const target = await sharedTarget(input.game, context.cwd, context.signal);
          return { text: `Deletes "${target.title}" from OhMyGame: ${target.url} stops working.`, data: { gameId: target.gameId, url: target.url } };
        },
        async run(input, context) {
          const target = await sharedTarget(input.game, context.cwd, context.signal);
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
        command: ["share", "list"],
        summary: "List the games you've shared, with their links and the projects they came from",
        description: "Every game this account has shared, listed in the community or not, newest change first, and which project on this computer it came from. `omg share remove --game <id>` takes one down.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run(_input, context) {
          const { url, user } = cloud.ready();
          const [games, { found: local, registeredRoots }] = await Promise.all([myGames(context.signal), registeredSharedProjects(user.id, url)]);
          await attachLegacySharedProjects(local, registeredRoots, user.id, url, games);
          await backfillLocalShares(local, games);
          const shares = games
            .map((game) => ({
              id: game.id,
              title: game.title,
              url: game.pageUrl ?? game.playUrl,
              listed: game.listingStatus === "listed",
              updatedAt: game.updatedAt,
              ...(game.deploymentStatus ? { deploymentStatus: game.deploymentStatus } : {}),
              ...(game.coverUrl ? { coverUrl: game.coverUrl } : {}),
              ...(local.has(game.id) ? { project: local.get(game.id)!.root } : {}),
            }))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const text = shares.length
            ? shares.map((share) => `${share.id}  ${share.title}  ${share.listed ? "listed" : "unlisted"}${share.deploymentStatus && share.deploymentStatus !== "ready" ? ` (${share.deploymentStatus})` : ""}  ${share.url}  ${share.project ? path.basename(share.project) : "(not from a project here)"}`).join("\n")
            : "You haven't shared a game yet. `omg share publish` in a project shares it.";
          return { text, data: { shares } };
        },
      }),
      defineEntry({
        name: "share_reconcile",
        command: ["share", "reconcile"],
        agents: false,
        localOnly: true,
        summary: "Restore degraded cloud deployments from matching local projects",
        description:
          "Checks the signed-in account's games for degraded cloud deployments and restores them from matching projects on this computer, keeping each game's listing status, title, description, and cover. With autoOnly (the default), only projects untouched since their last share (or matching the cloud artifact's SHA-256) are uploaded without running build scripts; modified or unbuilt projects are reported in needsConfirmation.",
        risk: "write",
        scope: "global",
        input: Type.Object({
          autoOnly: Type.Optional(Type.Boolean({ description: "Only restore unmodified, already-built local projects (true by default)" })),
          gameIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 200, description: "Specific game ids to reconcile; all degraded games when left out" })),
        }),
        async run(input, context) {
          const autoOnly = input.autoOnly !== false;
          const filterIds = input.gameIds?.length ? new Set(input.gameIds) : undefined;
          const { url: cloudUrl, user } = cloud.ready();
          const [games, { found: local, registeredRoots }] = await Promise.all([myGames(context.signal), registeredSharedProjects(user.id, cloudUrl)]);
          await attachLegacySharedProjects(local, registeredRoots, user.id, cloudUrl, games);
          await backfillLocalShares(local, games);
          const degraded = games.filter((game) => game.deploymentStatus === "degraded" && (!filterIds || filterIds.has(game.id)));
          const repaired: { gameId: string; title: string; deploymentId: string; url: string; playUrl: string; project: string }[] = [];
          const needsConfirmation: { gameId: string; title: string; project: string; reason: "modified" | "unbuilt" }[] = [];
          const unmatched: { gameId: string; title: string }[] = [];
          const failed: { gameId: string; title: string; project: string; error: string }[] = [];
          const fetcher = options.fetch ?? netFetch;

          for (const game of degraded) {
            if (context.signal.aborted) throw new EngineError("cancelled", "Cancelled.");
            const matched = local.get(game.id);
            if (!matched) {
              unmatched.push({ gameId: game.id, title: game.title });
              continue;
            }
            const root = matched.root;
            const packRoot = await resolveStartupRoot(root, matched.startupDirectory, options.legacyDataDirs);
            try {
              let contents: GameContents;
              let unmodifiedByMtime = false;
              if (autoOnly) {
                try {
                  contents = await gameContents(packRoot, await webBuildOf(home, catalog, packRoot));
                } catch (cause) {
                  if (cause instanceof EngineError && cause.code === "invalid_input" && /no index\.html/i.test(cause.message)) {
                    needsConfirmation.push({ gameId: game.id, title: game.title, project: root, reason: "unbuilt" });
                    continue;
                  }
                  throw cause;
                }
                if (contents.source === "unbuilt") {
                  needsConfirmation.push({ gameId: game.id, title: game.title, project: root, reason: "unbuilt" });
                  continue;
                }
                const sharedAtMs = Date.parse(matched.shared.sharedAt);
                const latestPackMtime = await latestProjectMtimeMs(packRoot, contents);
                const latestRootMtime = packRoot !== root && contents.source === "build" ? await latestProjectMtimeMs(root, contents) : 0;
                const latestMtime = Math.max(latestPackMtime, latestRootMtime);
                unmodifiedByMtime = Number.isFinite(sharedAtMs) && sharedAtMs > 0 && latestMtime <= sharedAtMs + 5_000;
                if (!unmodifiedByMtime && (!game.artifactSha256 || contents.bytes > 25 * 1024 * 1024)) {
                  needsConfirmation.push({ gameId: game.id, title: game.title, project: root, reason: "modified" });
                  continue;
                }
              } else {
                context.progress(`Building ${game.title}`);
                const built = await ensurePlayable(home, catalog, packRoot, context, { rebuild: true });
                contents = await gameContents(packRoot, built?.web);
                if (contents.source === "unbuilt") {
                  throw new EngineError("failed", `${contents.build} finished without an index.html in dist/, build/ or out/.`);
                }
              }

              const sdk = contents.files.some((entry) => entry.path === "manifest.json");
              if (autoOnly && !unmodifiedByMtime && sdk) {
                const hasRooms = Boolean(
                  localMultiplayer(await readFile(path.join(contents.folder, "manifest.json"), "utf8").then((text) => JSON.parse(text) as unknown, () => undefined)),
                );
                if (hasRooms) {
                  needsConfirmation.push({ gameId: game.id, title: game.title, project: root, reason: "modified" });
                  continue;
                }
              }

              const temporary = await createArchiveTempDir(home, "share-reconcile-");
              try {
                context.progress(`Packing ${game.title}`);
                const file = path.join(temporary, "game.zip");
                const replaced: Record<string, Buffer> = {};
                if (sdk) {
                  const register = async (localRooms: MultiplayerManifestConfig, gamesUrl: string) => {
                    context.progress(`Putting rooms online for ${game.title}`);
                    return registerDeployment(gamesUrl, game.id, account, localRooms, context.signal, options.fetch);
                  };
                  replaced["manifest.json"] = (await sharedManifest(
                    contents.folder,
                    { id: game.id, cloudUrl, gamesUrl: gameService(config.get("games.url").value, cloudUrl), pageUrl: game.pageUrl },
                    register,
                  ))!;
                }
                const coverFile = (await shareCover(root)) ?? (packRoot !== root ? await shareCover(packRoot) : undefined);
                const coverBase = coverFile && isInsidePath(packRoot, coverFile) ? packRoot : root;
                const coverRelative = coverFile ? relativePath(coverBase, coverFile) : undefined;
                let cover: Buffer | undefined;
                if (autoOnly) {
                  if (coverFile) cover = (await coverWebp(coverFile, context.signal, coverRelative, { allowBrowser: false })).webp;
                  if (!cover && game.coverUrl) cover = await fetchExistingCoverWebp(game.coverUrl, fetcher, context.signal);
                  if (!cover && coverFile) cover = (await coverWebp(coverFile, context.signal, coverRelative)).webp;
                } else {
                  if (coverFile) cover = (await coverWebp(coverFile, context.signal, coverRelative)).webp;
                  if (!cover && game.coverUrl) cover = await fetchExistingCoverWebp(game.coverUrl, fetcher, context.signal);
                }
                const files = cover ? [...contents.files.filter((entry) => entry.path !== COVER_PATH), { path: COVER_PATH, bytes: cover.length }] : contents.files;
                if (cover) replaced[COVER_PATH] = cover;
                const zip = {
                  file,
                  ...(await writeZip(contents.folder, files, file, {
                    replaced,
                    purpose: "sharing",
                    stripImages: true,
                    hash: true,
                    signal: context.signal,
                  })),
                };
                if (autoOnly && !unmodifiedByMtime && zip.sha256 !== game.artifactSha256) {
                  needsConfirmation.push({ gameId: game.id, title: game.title, project: root, reason: "modified" });
                  continue;
                }
                context.progress(`Uploading ${game.title} (${formatBytes(zip.bytes)})`);
                const { game: deployed, deployment } = await cloud.deploy(game.id, zip, context.signal);
                const latestShared = (await readShared(root).catch(() => undefined)) ?? matched.shared;
                const nextName = deployed.name ?? game.name ?? latestShared.name;
                const link = deployed.pageUrl ?? deployed.playUrl;
                await save(root, {
                  ...latestShared,
                  cloud: cloudUrl,
                  title: deployed.title || latestShared.title,
                  description: deployed.description ?? latestShared.description ?? "",
                  ...(nextName ? { name: nextName } : {}),
                  url: link,
                  sharedAt: deployment.publishedAt,
                });
                repaired.push({
                  gameId: game.id,
                  title: deployed.title || game.title,
                  deploymentId: deployment.id,
                  url: link,
                  playUrl: deployed.playUrl,
                  project: root,
                });
              } finally {
                await rm(temporary, { recursive: true, force: true });
              }
            } catch (cause) {
              if (context.signal.aborted || (cause instanceof EngineError && cause.code === "cancelled")) throw cause;
              const error = cause instanceof CloudError ? cause.toEngineError().message : cause instanceof Error ? cause.message : String(cause);
              failed.push({ gameId: game.id, title: game.title, project: root, error });
            }
          }

          const summaryParts = [
            repaired.length ? `Restored ${repaired.length} game${repaired.length === 1 ? "" : "s"}` : "",
            needsConfirmation.length ? `${needsConfirmation.length} modified or unbuilt locally` : "",
            unmatched.length ? `${unmatched.length} not on this computer` : "",
            failed.length ? `${failed.length} failed` : "",
          ].filter(Boolean);
          return {
            text: summaryParts.length ? `${summaryParts.join(", ")}.` : "All shared games are healthy.",
            data: { repaired, needsConfirmation, unmatched, failed },
          };
        },
      }),
      defineEntry({
        name: "community",
        command: ["community"],
        summary: "List the games people have published to OhMyGame's community, or show one",
        description: "Every listed game in OhMyGame's community, newest first, with who made them, their views and likes, and the link to play each; with a game's id, that game. Anyone can look; signed in, each says whether you like it.",
        risk: "read",
        scope: "global",
        positional: ["id"],
        input: Type.Object({
          id: Type.Optional(Type.String({ minLength: 1, description: "One game's id, to show only it" })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Only the newest this many, at most 50; all of them when left out" })),
          refresh: Type.Optional(Type.Boolean({ description: "Bypass the engine cache and reload from the cloud" })),
        }),
        async run(input, context) {
          if (input.id) {
            let game: ReturnType<typeof communityGame>;
            try {
              game = communityGame(await cloud.communityGame(input.id, context.signal));
            } catch (cause) {
              throw cause instanceof CloudError && cause.status === 404 ? new EngineError("not_found", `The community has no game ${input.id}.`, { next: "omg community" }) : cloudFailure(cause);
            }
            const counts = game.views === undefined ? "" : `\n${game.views} views, ${game.likes} likes${game.liked ? " (you like it)" : ""}${game.comments === undefined ? "" : `, ${game.comments} comment${game.comments === 1 ? "" : "s"}`}`;
            return { text: `${game.title}  by ${game.author}${counts}${game.description ? `\n${game.description}` : ""}\n${game.url}`, data: { game } };
          }
          let listed: Awaited<ReturnType<Cloud["community"]>>;
          try {
            listed = await cloud.community(input.limit, context.signal, { fresh: input.refresh === true });
          } catch (cause) {
            throw cloudFailure(cause);
          }
          const games = (Array.isArray(listed) ? listed : []).map(communityGame);
          const text = games.length
            ? games.map((game) => `${game.title}  by ${game.author}${game.views === undefined ? "" : `  ${game.views} views, ${game.likes} likes`}  ${game.url}`).join("\n")
            : "No games in the community yet. `omg share publish` in a project puts yours there.";
          return { text, data: { games } };
        },
      }),
      defineEntry({
        name: "community_like",
        command: ["like"],
        agents: false,
        summary: "Like a game in OhMyGame's community, or take the like back with --off",
        description: "Likes count once per account, so it needs you signed in.",
        risk: "write",
        scope: "global",
        positional: ["id"],
        input: Type.Object({ id: Type.String({ minLength: 1, description: "The game's id" }), off: Type.Boolean({ default: false, description: "Take your like back" }) }),
        async run(input, context) {
          if (!account.user()) throw new EngineError("auth_required", "Liking a game needs you signed in to OhMyGame.", { next: "omg account login" });
          let stats: Awaited<ReturnType<Cloud["like"]>>;
          try {
            stats = await cloud.like(input.id, !input.off, context.signal);
          } catch (cause) {
            throw cause instanceof CloudError && cause.status === 404 ? new EngineError("not_found", `The community has no game ${input.id}.`, { next: "omg community" }) : cloudFailure(cause);
          }
          const liked = stats.liked ?? !input.off;
          return { text: `${liked ? "You like it" : "Took your like back"}: ${stats.likeCount} like${stats.likeCount === 1 ? "" : "s"}.`, data: { id: input.id, liked, likes: stats.likeCount, views: stats.viewCount } };
        },
      }),
      defineEntry({
        name: "community_creator",
        command: ["creator"],
        summary: "List one maker's games in OhMyGame's community, or yours",
        description: "A maker's listed games, newest first, with the likes they have in all; their id is in `omg community --json` (authorId). Without one, the games you shared, listed or not, which needs you signed in.",
        risk: "read",
        scope: "global",
        positional: ["id"],
        input: Type.Object({ id: Type.Optional(Type.String({ minLength: 1, description: "The maker's id; yours when left out" })) }),
        async run(input, context) {
          const mine = !input.id || input.id === account.user()?.id;
          if (mine && !account.user()) throw new EngineError("auth_required", "Your games need you signed in to OhMyGame.", { next: "omg account login" });
          let profile: CloudProfile;
          let local: Map<string, LocalSharedProject> | undefined;
          try {
            if (mine) {
              const { url, user } = cloud.ready();
              const [fetchedProfile, registered] = await Promise.all([cloud.myProfile(context.signal), registeredSharedProjects(user.id, url)]);
              profile = fetchedProfile;
              local = registered.found;
              await attachLegacySharedProjects(local, registered.registeredRoots, user.id, url, profile.games);
              await backfillLocalShares(local, profile.games);
            } else {
              profile = await cloud.author(input.id!, context.signal);
            }
          } catch (cause) {
            throw cause instanceof CloudError && cause.status === 404 ? new EngineError("not_found", `No one with the id ${input.id} has a game in the community.`, { next: "omg community" }) : cloudFailure(cause);
          }
          const games = profile.games
            .map((game) => ({
              ...communityGame({ ...game, author: profile.author, publishedAt: game.publishedAt ?? game.updatedAt }),
              ...(mine ? { listed: game.listingStatus === "listed", ...(local?.has(game.id) ? { project: local.get(game.id)!.root } : {}) } : {}),
            }))
            .sort((a, b) => (b.firstListedAt ?? b.publishedAt).localeCompare(a.firstListedAt ?? a.publishedAt));
          const name = profile.author.displayName || (mine ? "You" : input.id!);
          const text = [
            `${name}: ${games.length} game${games.length === 1 ? "" : "s"}, ${profile.totalLikes} like${profile.totalLikes === 1 ? "" : "s"}`,
            ...games.map((game) => `${game.id}  ${game.title}${"listed" in game && !game.listed ? "  (not listed)" : ""}  ${game.url}`),
          ].join("\n");
          return { text, data: { author: { id: profile.author.id, name: profile.author.displayName, ...(profile.author.avatarUrl ? { avatarUrl: profile.author.avatarUrl } : {}) }, likes: profile.totalLikes, mine, games } };
        },
      }),
      defineEntry({
        name: "community_comment_list",
        command: ["comment", "list"],
        summary: "Read the comments on a game in OhMyGame's community, newest first",
        description: "Twenty at a time; `--cursor` with the nextCursor an answer gave reads the older ones. Anyone can read them.",
        risk: "read",
        scope: "global",
        positional: ["id"],
        input: Type.Object({
          id: Type.String({ minLength: 1, description: "The game's id" }),
          cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Where the last page ended (nextCursor)" })),
        }),
        async run(input, context) {
          let page: Awaited<ReturnType<Cloud["comments"]>>;
          try {
            page = await cloud.comments(input.id, input.cursor, context.signal);
          } catch (cause) {
            throw cause instanceof CloudError && cause.status === 404 ? new EngineError("not_found", `The community has no game ${input.id}.`, { next: "omg community" }) : cloudFailure(cause);
          }
          const comments = page.comments.map(comment);
          const text = comments.length
            ? `${comments.map((each) => `${each.author} (${each.createdAt}, ${each.id}):\n  ${each.body.replaceAll("\n", "\n  ")}`).join("\n")}${page.nextCursor ? `\nOlder: omg comment list ${input.id} --cursor ${page.nextCursor}` : ""}`
            : "No comments yet.";
          return { text, data: { comments, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) } };
        },
      }),
      defineEntry({
        name: "community_comment_add",
        command: ["comment", "add"],
        agents: false,
        summary: "Comment on a game in OhMyGame's community",
        description: `Plain text, at most ${COMMENT_MAX} characters, shown with your name to everyone; it needs you signed in. Without --yes it shows what would be posted.`,
        risk: "public",
        scope: "global",
        positional: ["id", "text"],
        input: Type.Object({
          id: Type.String({ minLength: 1, description: "The game's id" }),
          text: Type.String({ minLength: 1, maxLength: COMMENT_MAX * 2, description: `The comment, at most ${COMMENT_MAX} characters` }),
        }),
        preview: async (input) => {
          const text = commentText(input.text);
          return { text: `Posts this comment on ${input.id} for everyone to read, under your name:\n${text}`, data: { id: input.id, text } };
        },
        async run(input, context) {
          const text = commentText(input.text);
          let added: Awaited<ReturnType<Cloud["addComment"]>>;
          try {
            added = await cloud.addComment(input.id, text, context.signal);
          } catch (cause) {
            if (cause instanceof CloudError && cause.status === 404) throw new EngineError("not_found", `The community has no game ${input.id}.`, { next: "omg community" });
            if (cause instanceof CloudError && cause.status === 429) throw new EngineError("unavailable", "Too many comments: try again in a while.", { retryable: true });
            throw cloudFailure(cause);
          }
          return { text: `Commented (${added.commentCount} comment${added.commentCount === 1 ? "" : "s"} now).`, data: { comment: comment(added.comment), comments: added.commentCount } };
        },
      }),
      defineEntry({
        name: "community_comment_remove",
        command: ["comment", "remove"],
        agents: false,
        summary: "Delete one of your comments in OhMyGame's community",
        description: "Its id is in `omg comment list <game>`. Only your own; it needs you signed in.",
        risk: "write",
        scope: "global",
        positional: ["id"],
        input: Type.Object({ id: Type.String({ minLength: 1, description: "The comment's id" }) }),
        async run(input, context) {
          if (!account.user()) throw new EngineError("auth_required", "Deleting a comment needs you signed in to OhMyGame.", { next: "omg account login" });
          try {
            await cloud.deleteComment(input.id, context.signal);
          } catch (cause) {
            throw cause instanceof CloudError && cause.status === 404 ? new EngineError("not_found", `You have no comment ${input.id}.`) : cloudFailure(cause);
          }
          return { text: "Deleted the comment.", data: { id: input.id } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}

/** The cloud's limit on a comment, in characters (COMMUNITY_COMMENT_MAX_LENGTH). */
const COMMENT_MAX = 500;

/** A comment as `omg comment list` gives it. */
function comment(each: CloudComment) {
  return { id: each.id, body: each.body, createdAt: each.createdAt, author: each.author.displayName, authorId: each.author.id, ...(each.author.avatarUrl ? { avatarUrl: each.author.avatarUrl } : {}) };
}

/** A community game as `omg community` gives it: its page, maker, counts and, signed in, whether it is liked. */
function communityGame(game: CommunityGame) {
  return {
    id: game.id,
    title: game.title,
    author: game.author?.displayName ?? "",
    authorId: game.author?.id ?? "",
    url: game.pageUrl ?? game.playUrl,
    /** The bare game, to play it in a page of one's own. */
    playUrl: game.playUrl,
    ...(game.deploymentStatus ? { deploymentStatus: game.deploymentStatus } : {}),
    ...(game.coverUrl ? { coverUrl: game.coverUrl } : {}),
    ...(game.author?.avatarUrl ? { avatarUrl: game.author.avatarUrl } : {}),
    ...(game.stats ? { views: game.stats.viewCount, likes: game.stats.likeCount } : {}),
    ...(game.stats?.liked ? { liked: true } : {}),
    ...(game.stats?.commentCount !== undefined ? { comments: game.stats.commentCount } : {}),
    publishedAt: game.publishedAt,
    // The page filters by when a game was first listed and finds it by its description, as OhMyGame's does.
    ...(game.firstListedAt ? { firstListedAt: game.firstListedAt } : {}),
    ...(game.description ? { description: game.description } : {}),
  };
}
