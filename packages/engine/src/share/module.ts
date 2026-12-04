// Sharing a game: `omg share` uploads it to OhMyGame, unlisted, and gives a
// link anyone can play; again, it uploads a new version behind the same link.
// It reaches other people, so it is `public`: without --yes it only previews
// what would go, without building or the network. `omg unshare` takes it down.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/paths.ts";
import { Cloud, CloudError } from "./cloud.ts";
import { buildGame, formatBytes, gameContents, MAX_SHARE_BYTES, writeZip, type GameContents } from "./pack.ts";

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
    return `The game hasn't been built yet. Sharing runs \`${contents.build}\` first, then shares what it puts in dist/, build/ or out/.`;
  const from = contents.source === "build" ? `the last build in ${path.relative(root, contents.folder)}/ (sharing runs \`${contents.build}\` again first)` : "the game's folder";
  const lines = [`${contents.files.length} file${contents.files.length === 1 ? "" : "s"}, ${formatBytes(contents.bytes)}, from ${from}:`];
  const width = Math.max(...contents.files.slice(0, LISTED).map((file) => file.path.length));
  for (const file of contents.files.slice(0, LISTED)) lines.push(`  ${file.path.padEnd(width)}  ${formatBytes(file.bytes)}`);
  const rest = contents.files.slice(LISTED);
  if (rest.length) lines.push(`  … and ${rest.length} more, ${formatBytes(rest.reduce((total, file) => total + file.bytes, 0))}`);
  if (contents.bytes > MAX_SHARE_BYTES) lines.push(`That is more than the ${formatBytes(MAX_SHARE_BYTES)} sharing takes.`);
  return lines.join("\n");
}

const who = (user: { name?: string; email?: string; id: string }) => user.name ?? user.email ?? user.id;

export function shareModule(options: { fetch?: typeof fetch } = {}): EngineModule {
  return ({ catalog, config, account }) => {
    const cloud = new Cloud(config, account, options.fetch);
    /** The earlier share, if it was to this cloud by this account. */
    const earlier = async (root: string, publisherId: string, url: string) => {
      const shared = await readShared(root);
      return shared && shared.cloud === url && shared.publisherId === publisherId ? shared : undefined;
    };
    const cloudFailure = (cause: unknown) => (cause instanceof CloudError ? cause.toEngineError() : cause);

    catalog.register(
      defineEntry({
        name: "share",
        command: ["share"],
        summary: "Share the game as a link anyone can play",
        description:
          "Uploads the game to OhMyGame, unlisted: only people with the link find it. Sharing again uploads a new version behind the same link. A static game shares its folder; a game with package.json is built first and shares dist/, build/ or out/. Never .ohmygame/, dotfiles, node_modules, ohmygame.json or agent files. Without --yes it lists what would go, without building or uploading.",
        risk: "public",
        scope: "project",
        input: Type.Object({}),
        async preview(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const { url, user } = cloud.ready();
          const contents = await gameContents(root);
          const before = await earlier(root, user.id, url);
          const title = await gameTitle(root);
          const head = before
            ? `Shares a new version of "${before.title}" as ${who(user)}, at ${before.url}.`
            : `Shares "${title}" as ${who(user)}, unlisted: anyone with the link can play it.`;
          return {
            text: `${head}\n${describeContents(contents, root)}`,
            data: { title: before?.title ?? title, ...(before ? { url: before.url, gameId: before.gameId } : {}), source: contents.source, files: contents.files, bytes: contents.bytes, ...(contents.build ? { build: contents.build } : {}) },
          };
        },
        async run(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const { url: cloudUrl, user } = cloud.ready();
          let contents = await gameContents(root);
          if (contents.build) {
            context.progress(`Building: ${contents.build}`);
            await buildGame(root, context.signal);
            contents = await gameContents(root);
            if (contents.source === "unbuilt") throw new EngineError("failed", `${contents.build} finished without an index.html in dist/, build/ or out/.`);
          }
          const temporary = await mkdtemp(path.join(os.tmpdir(), "omg-share-"));
          try {
            context.progress("Packing");
            const file = path.join(temporary, "game.zip");
            const zip = { file, ...(await writeZip(contents.folder, contents.files, file)) };
            const before = await earlier(root, user.id, cloudUrl);
            let game = before ? await cloud.game(before.gameId, context.signal) : undefined;
            game ??= await cloud.createGame(await gameTitle(root), context.signal);
            context.progress(`Uploading ${formatBytes(zip.bytes)}`);
            const { game: shared, deployment } = await cloud.deploy(game.id, zip, context.signal);
            const link = shared.pageUrl ?? shared.playUrl;
            const state: Shared = { version: 1, cloud: cloudUrl, publisherId: user.id, gameId: shared.id, title: shared.title, url: link, sharedAt: deployment.publishedAt };
            await mkdir(path.dirname(stateFile(root)), { recursive: true });
            await writeFile(stateFile(root), `${JSON.stringify(state, null, 2)}\n`);
            return {
              text: `${before?.gameId === shared.id ? "Shared a new version of" : "Shared"} "${shared.title}": ${link}\nUnlisted: only people with the link can find it.`,
              links: [link],
              data: { gameId: shared.id, deploymentId: deployment.id, title: shared.title, url: link, playUrl: shared.playUrl, files: contents.files.length, bytes: zip.bytes },
            };
          } catch (cause) {
            throw cloudFailure(cause);
          } finally {
            await rm(temporary, { recursive: true, force: true });
          }
        },
      }),
      defineEntry({
        name: "unshare",
        command: ["unshare"],
        summary: "Take a shared game down",
        description: "Deletes the game this project shared from OhMyGame: its link stops working. The project itself is untouched. Without --yes it only says what would go.",
        risk: "public",
        scope: "project",
        input: Type.Object({}),
        async preview(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const { url, user } = cloud.ready();
          const before = await earlier(root, user.id, url);
          if (!before) throw new EngineError("not_found", "This project hasn't been shared from this account.", { next: "omg share" });
          return { text: `Deletes "${before.title}" from OhMyGame: ${before.url} stops working.`, data: { gameId: before.gameId, url: before.url } };
        },
        async run(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const { url, user } = cloud.ready();
          const before = await earlier(root, user.id, url);
          if (!before) throw new EngineError("not_found", "This project hasn't been shared from this account.", { next: "omg share" });
          try {
            if (await cloud.game(before.gameId, context.signal)) await cloud.deleteGame(before.gameId, context.signal);
          } catch (cause) {
            throw cloudFailure(cause);
          }
          await rm(stateFile(root), { force: true });
          return { text: `Deleted "${before.title}". ${before.url} no longer works.`, data: { gameId: before.gameId } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
