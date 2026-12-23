// Deployment health status propagation, Community soft-demotion sorting, and graded safe `share_reconcile` tests.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Account } from "../packages/engine/src/account/module.ts";
import { EntryCatalog } from "../packages/engine/src/core/catalog.ts";
import { builtInDefaults, Config } from "../packages/engine/src/core/config.ts";
import type { CallContext } from "../packages/engine/src/core/entry.ts";
import type { ModuleContext } from "../packages/engine/src/core/module.ts";
import { projectModule } from "../packages/engine/src/project/module.ts";
import type { DeploymentStatus } from "../packages/engine/src/share/cloud.ts";
import { COVER_PATH } from "../packages/engine/src/share/cover.ts";
import { defaultLegacyElectronDataDirs, matchesSharedCloudUrl } from "../packages/engine/src/share/legacy.ts";
import { shareModule } from "../packages/engine/src/share/module.ts";
import { gameContents, latestProjectMtimeMs, writeZip } from "../packages/engine/src/share/pack.ts";
import { PRODUCTION_CLOUD } from "../packages/engine/src/share/sdk.ts";
import enLocale from "../apps/web/src/locales/en.ts";
import zhCNLocale from "../apps/web/src/locales/zh-CN.ts";
import { filterCommunityGames, type SortableCommunityGame } from "../apps/web/src/pages/community-health.ts";

const SCHEME = ["https", "://"].join("");
const CLOUD_ORIGIN = `${SCHEME}${["cloud", "ohmygame", "local"].join(".")}`;
const SITE_ORIGIN = `${SCHEME}${["www", "ohmygame", "local"].join(".")}`;
const ASSETS_ORIGIN = `${SCHEME}${["assets", "ohmygame", "local"].join(".")}`;
const AUTH_ORIGIN = `${SCHEME}${["auth", "ohmygame", "local"].join(".")}`;
const USER = { id: "user-heal-1", name: "Heal Tester" };

interface InMemoryCloudGame {
  id: string;
  publisherId?: string;
  name: string;
  title: string;
  description: string;
  listingStatus: "listed" | "unlisted";
  deploymentStatus: DeploymentStatus;
  coverUrl?: string;
  deployments: { id: string; zip: Buffer; sha256: string; publishedAt: string }[];
  updatedAt: string;
  firstListedAt?: string;
  views: number;
  likes: number;
}

function makeMinimalWebp(payload = "webp-cover"): Buffer {
  const vp8 = Buffer.from(payload, "latin1");
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write("VP8 ", 0, 4, "latin1");
  chunkHeader.writeUInt32LE(vp8.length, 4);
  const padded = vp8.length % 2 === 1 ? Buffer.concat([chunkHeader, vp8, Buffer.from([0])]) : Buffer.concat([chunkHeader, vp8]);
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), padded]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "latin1");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function readZipEntryNames(archive: Buffer): string[] {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("Missing EOCD");
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error("Corrupt CD");
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const packed = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLen = archive.readUInt16LE(offset + 28);
    const extraLen = archive.readUInt16LE(offset + 30);
    const commentLen = archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const raw = archive.subarray(start, start + packed);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`Checksum mismatch on ${name}`);
    names.push(name);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function createInMemoryCloud() {
  const games = new Map<string, InMemoryCloudGame>();
  const covers = new Map<string, Buffer>();
  const seen: { method: string; path: string }[] = [];
  let seq = 0;

  const publicGame = (game: InMemoryCloudGame) => {
    const latest = game.deployments.at(-1);
    return {
      id: game.id,
      publisherId: game.publisherId ?? USER.id,
      title: game.title,
      description: game.description,
      name: game.name,
      playUrl: `${CLOUD_ORIGIN}/play/${game.id}/`,
      pageUrl: `${SITE_ORIGIN}/g/${game.name}`,
      ...(game.coverUrl ? { coverUrl: game.coverUrl } : {}),
      currentDeploymentId: latest?.id ?? null,
      deploymentStatus: game.deploymentStatus,
      ...(latest ? { currentArtifactSha256: latest.sha256 } : {}),
    };
  };

  const fetcher: typeof fetch = async (input, init) => {
    const requestUrl = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (requestUrl.origin === ASSETS_ORIGIN) {
      const asset = covers.get(requestUrl.pathname);
      if (!asset) return Response.json({ error: "not_found" }, { status: 404 });
      return new Response(new Uint8Array(asset), { status: 200, headers: { "content-type": "image/webp", "content-length": String(asset.length) } });
    }
    seen.push({ method, path: requestUrl.pathname });

    if (method === "GET" && requestUrl.pathname === "/v1/me/games") {
      const ownGames = [...games.values()].filter((game) => (game.publisherId ?? USER.id) === USER.id);
      return Response.json({
        author: { id: USER.id, displayName: USER.name },
        totalLikes: ownGames.reduce((sum, g) => sum + g.likes, 0),
        games: ownGames.map((game) => {
          const latest = game.deployments.at(-1);
          return {
            ...publicGame(game),
            deploymentId: latest?.id ?? "dep-0",
            listingStatus: game.listingStatus,
            ...(latest ? { artifactSha256: latest.sha256 } : {}),
            publishedAt: latest?.publishedAt ?? game.updatedAt,
            ...(game.firstListedAt ? { firstListedAt: game.firstListedAt } : {}),
            updatedAt: game.updatedAt,
            stats: { viewCount: game.views, likeCount: game.likes, commentCount: 0 },
          };
        }),
      });
    }

    if (method === "GET" && requestUrl.pathname === "/v1/community/games") {
      const listed = [...games.values()]
        .filter((game) => game.listingStatus === "listed" && game.deploymentStatus !== "suspended")
        .map((game) => ({
          ...publicGame(game),
          deploymentId: game.deployments.at(-1)?.id ?? "dep-0",
          publishedAt: game.deployments.at(-1)?.publishedAt ?? game.updatedAt,
          ...(game.firstListedAt ? { firstListedAt: game.firstListedAt } : {}),
          author: { id: USER.id, displayName: USER.name },
          stats: { viewCount: game.views, likeCount: game.likes, commentCount: 0 },
        }));
      return Response.json(listed);
    }

    const gameMatch = /^\/v1\/games\/([\w-]+)(?:\/(deployments|listing))?$/.exec(requestUrl.pathname);
    if (gameMatch) {
      const game = games.get(gameMatch[1]!);
      const sub = gameMatch[2];
      if (!game || (game.publisherId ?? USER.id) !== USER.id) {
        return Response.json({ error: { code: "not_found", message: "Game not found" } }, { status: 404 });
      }
      if (method === "GET" && !sub) return Response.json(publicGame(game));
      if (method === "PUT" && !sub) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; description?: string };
        game.title = body.title;
        game.description = body.description ?? "";
        return Response.json(publicGame(game));
      }
      if (method === "PUT" && sub === "listing") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { status: "listed" | "unlisted" };
        game.listingStatus = body.status;
        return Response.json({ status: game.listingStatus });
      }
      if (method === "POST" && sub === "deployments") {
        const form = init?.body as FormData;
        const metadata = JSON.parse(String(form.get("metadata"))) as { artifactSha256: string; artifactBytes: number };
        const blob = form.get("artifact") as Blob;
        const zip = Buffer.from(await blob.arrayBuffer());
        const sha256 = createHash("sha256").update(zip).digest("hex");
        if (sha256 !== metadata.artifactSha256 || zip.length !== metadata.artifactBytes) {
          return Response.json({ error: { code: "validation_failed", message: "Digest mismatch" } }, { status: 400 });
        }
        const depId = `dep-${++seq}`;
        const publishedAt = new Date(Date.UTC(2026, 11, 23, 5, 0, seq)).toISOString();
        const names = readZipEntryNames(zip);
        if (!names.includes(COVER_PATH)) {
          game.coverUrl = undefined;
        } else {
          game.coverUrl = `${ASSETS_ORIGIN}/covers/${game.id}/${depId}.webp`;
        }
        game.deployments.push({ id: depId, zip, sha256, publishedAt });
        game.deploymentStatus = "ready";
        game.updatedAt = publishedAt;
        return Response.json({ game: publicGame(game), deployment: { id: depId, gameId: game.id, artifactSha256: sha256, status: "ready", publishedAt } }, { status: 201 });
      }
    }

    if (method === "POST" && requestUrl.pathname === "/v1/games") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; description?: string };
      const id = `game-${++seq}`;
      const now = new Date(Date.UTC(2026, 11, 10, 0, 0, seq)).toISOString();
      const created: InMemoryCloudGame = {
        id,
        name: id,
        title: body.title,
        description: body.description ?? "",
        listingStatus: "unlisted",
        deploymentStatus: "ready",
        deployments: [],
        updatedAt: now,
        views: 0,
        likes: 0,
      };
      games.set(id, created);
      return Response.json(publicGame(created), { status: 201 });
    }

    return Response.json({ error: { code: "not_found", message: `Unhandled ${method} ${requestUrl.pathname}` } }, { status: 404 });
  };

  return { games, covers, seen, fetcher };
}

describe("deployment health sorting & graded safe share_reconcile", () => {
  let home: string;
  let legacyElectronDir: string;
  let projectsFolder: string;
  let catalog: EntryCatalog;
  let cloud: ReturnType<typeof createInMemoryCloud>;
  const savedEnv = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY, browser: process.env.OMG_BROWSER };

  const callContext = (cwd?: string): CallContext => ({
    ...(cwd ? { cwd } : {}),
    signal: new AbortController().signal,
    progress: () => {},
    home,
  });

  const runEntry = async (name: string, input: Record<string, unknown>, cwd?: string) => {
    const entry = catalog.get(name);
    if (!entry) throw new Error(`Missing entry ${name}`);
    return entry.run(input, callContext(cwd));
  };

  const previewEntry = async (name: string, input: Record<string, unknown>, cwd?: string) => {
    const entry = catalog.get(name);
    if (!entry?.preview) throw new Error(`Missing preview on ${name}`);
    return entry.preview(input, callContext(cwd));
  };

  const writeProjectFile = (dir: string, rel: string, content: string | Buffer, mtimeIso?: string) => {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    if (mtimeIso) {
      const when = new Date(mtimeIso);
      utimesSync(full, when, when);
    }
  };

  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-share-heal-")));
    legacyElectronDir = path.join(home, "legacy-electron-userdata");
    projectsFolder = path.join(home, "Games");
    mkdirSync(legacyElectronDir, { recursive: true });
    mkdirSync(projectsFolder, { recursive: true });
    cloud = createInMemoryCloud();
    process.env.OMG_CLOUD_URL = CLOUD_ORIGIN;
    process.env.OMG_AUTH_URL = AUTH_ORIGIN;
    process.env.OMG_AUTH_KEY = "test-anon-key";
    process.env.OMG_BROWSER = path.join(home, "no-headless-browser");

    writeFileSync(
      path.join(home, "account.json"),
      JSON.stringify({
        version: 1,
        service: AUTH_ORIGIN,
        accessToken: "token-1",
        refreshToken: "refresh-1",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: USER,
      }),
      { mode: 0o600 },
    );

    catalog = new EntryCatalog("0.0.0-test");
    const config = new Config(home, builtInDefaults());
    config.set("projects.folder", projectsFolder);
    const account = new Account(home, config, cloud.fetcher);
    const holders: { release: (root: string) => Promise<string | undefined> | string | undefined }[] = [];
    const ctx: ModuleContext = {
      home,
      catalog,
      config,
      account,
      log: () => {},
      loading: () => {},
      publish: () => {},
      subscribe: () => {},
      activity: () => {},
      job: () => {},
      onCall: () => {},
      route: () => {},
      files: () => {},
      askInChat: () => {},
      chatJob: () => {},
      onChatFiles: () => {},
      pageCalls: () => {},
      ask: async () => false,
      lan: {} as ModuleContext["lan"],
      check: () => {},
      onRelease: (release) => void holders.push({ release }),
      releaseProject: async (root) => {
        for (const h of holders) await h.release(root);
      },
      projectMoved: async () => {},
    };
    projectModule()(ctx);
    shareModule({ fetch: cloud.fetcher, legacyDataDirs: [legacyElectronDir] })(ctx);
  });

  afterEach(() => {
    for (const [key, val] of [
      ["OMG_CLOUD_URL", savedEnv.cloud],
      ["OMG_AUTH_URL", savedEnv.auth],
      ["OMG_AUTH_KEY", savedEnv.key],
      ["OMG_BROWSER", savedEnv.browser],
    ] as const) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  });

  test("filterCommunityGames soft-demotes degraded games below ready across latest, views, and likes while preserving search and owner chronological order", () => {
    const games: SortableCommunityGame[] = [
      {
        id: "degraded-hit",
        title: "Starfall Odyssey",
        author: "Alice",
        description: "Viral arcade hit temporarily degraded",
        deploymentStatus: "degraded",
        likes: 950,
        views: 12_000,
        publishedAt: "2026-12-20T00:00:00.000Z",
        firstListedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        id: "ready-newer",
        title: "Pixel Orchard",
        author: "Bob",
        deploymentStatus: "ready",
        likes: 12,
        views: 80,
        publishedAt: "2026-12-18T00:00:00.000Z",
        firstListedAt: "2026-12-18T00:00:00.000Z",
      },
      {
        id: "ready-older-popular",
        title: "Dungeon Grid",
        author: "Cara",
        likes: 140,
        views: 2_400,
        publishedAt: "2026-12-05T00:00:00.000Z",
        firstListedAt: "2026-12-05T00:00:00.000Z",
      },
    ];

    // Public Community sorts keep ready (and legacy undefined) ahead of degraded across all 3 sort tabs.
    expect(filterCommunityGames(games, { search: "", sort: "latest", period: "all" }).map((g) => g.id)).toEqual([
      "ready-newer",
      "ready-older-popular",
      "degraded-hit",
    ]);
    expect(filterCommunityGames(games, { search: "", sort: "likes", period: "all" }).map((g) => g.id)).toEqual([
      "ready-older-popular",
      "ready-newer",
      "degraded-hit",
    ]);
    expect(filterCommunityGames(games, { search: "", sort: "views", period: "all" }).map((g) => g.id)).toEqual([
      "ready-older-popular",
      "ready-newer",
      "degraded-hit",
    ]);

    // Degraded games remain 100% searchable by title/description/author.
    expect(filterCommunityGames(games, { search: "starfall", sort: "likes", period: "all" }).map((g) => g.id)).toEqual(["degraded-hit"]);

    // On the creator's own Personal Page (demoteDegraded: false), chronological and metric order is preserved so broken games stand out immediately.
    expect(filterCommunityGames(games, { search: "", sort: "latest", period: "all" }, { demoteDegraded: false }).map((g) => g.id)).toEqual([
      "degraded-hit",
      "ready-newer",
      "ready-older-popular",
    ]);
  });

  test("autoOnly share_reconcile silently restores unmodified projects while preserving unlisted status, cloud title/description, and existing WebP cover without headless Chrome", async () => {
    const sharedAt = "2026-12-10T12:00:00.000Z";
    const fileTime = "2026-12-10T11:59:30.000Z";

    // Project 1: Unlisted static game with a PNG local cover (no headless Chrome installed!) and an existing cloud WebP cover.
    await runEntry("project_new", { folder: "unlisted-static" }, home);
    const staticRoot = path.join(home, "unlisted-static");
    writeProjectFile(staticRoot, "index.html", "<!doctype html><title>Local Old Title</title><canvas></canvas>", fileTime);
    writeProjectFile(staticRoot, "game.js", "console.log('ready');", fileTime);
    writeProjectFile(staticRoot, "assets/cover.png", Buffer.from([1, 2, 3, 4]), fileTime);
    writeProjectFile(staticRoot, "ohmygame.json", JSON.stringify({ cover: "assets/cover.png" }), fileTime);

    const existingCover = makeMinimalWebp("preserved-cloud-cover");
    cloud.covers.set("/covers/game-unlisted/old.webp", existingCover);
    cloud.games.set("game-unlisted", {
      id: "game-unlisted",
      name: "secret-link",
      title: "Edited On Website",
      description: "Kept description",
      listingStatus: "unlisted",
      deploymentStatus: "degraded",
      coverUrl: `${ASSETS_ORIGIN}/covers/game-unlisted/old.webp`,
      deployments: [{ id: "dep-old", zip: Buffer.from("legacy-zip"), sha256: "0".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 15,
      likes: 0,
    });
    writeProjectFile(
      staticRoot,
      ".ohmygame/share.json",
      JSON.stringify({
        version: 1,
        cloud: CLOUD_ORIGIN,
        publisherId: USER.id,
        gameId: "game-unlisted",
        title: "Local Old Title",
        url: `${SITE_ORIGIN}/g/secret-link`,
        sharedAt,
      }),
    );

    // Project 2: Listed pre-built project (has package.json + dist/index.html, untouched since sharedAt).
    await runEntry("project_new", { folder: "built-untouched" }, home);
    const builtRoot = path.join(home, "built-untouched");
    writeProjectFile(builtRoot, "package.json", JSON.stringify({ scripts: { build: "exit 1" } }), fileTime);
    writeProjectFile(builtRoot, "src/main.ts", "export const v = 1;", fileTime);
    writeProjectFile(builtRoot, "dist/index.html", "<!doctype html><title>Built Clean</title>", fileTime);
    rmSync(path.join(builtRoot, "index.html"), { force: true });
    rmSync(path.join(builtRoot, "game.js"), { force: true });

    cloud.games.set("game-built", {
      id: "game-built",
      name: "built-clean",
      title: "Built Clean",
      description: "Prebuilt",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "dep-old-2", zip: Buffer.from("legacy-2"), sha256: "1".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 42,
      likes: 9,
    });
    writeProjectFile(
      builtRoot,
      ".ohmygame/share.json",
      JSON.stringify({
        version: 1,
        cloud: CLOUD_ORIGIN,
        publisherId: USER.id,
        gameId: "game-built",
        title: "Built Clean",
        name: "built-clean",
        url: `${SITE_ORIGIN}/g/built-clean`,
        sharedAt,
      }),
    );

    cloud.seen.length = 0;
    const reconciled = await runEntry("share_reconcile", { autoOnly: true });
    const data = reconciled.data as {
      repaired: { gameId: string; project: string }[];
      needsConfirmation: unknown[];
      unmatched: unknown[];
      failed: unknown[];
    };

    expect(data.repaired.map((r) => r.gameId)).toEqual(["game-unlisted", "game-built"]);
    expect(data.needsConfirmation).toEqual([]);
    expect(data.unmatched).toEqual([]);
    expect(data.failed).toEqual([]);

    // Never mutated listing status or overwrote cloud title/description!
    expect(cloud.seen.some((req) => req.method === "PUT")).toBe(false);
    const restoredUnlisted = cloud.games.get("game-unlisted")!;
    expect(restoredUnlisted.listingStatus).toBe("unlisted");
    expect(restoredUnlisted.deploymentStatus).toBe("ready");
    expect(restoredUnlisted.title).toBe("Edited On Website");
    expect(restoredUnlisted.description).toBe("Kept description");
    // Reused the existing cloud WebP cover without needing headless Chrome, so coverUrl was NOT wiped!
    expect(restoredUnlisted.coverUrl).toBeDefined();
    expect(readZipEntryNames(restoredUnlisted.deployments.at(-1)!.zip)).toContain(COVER_PATH);

    // Built project restored from dist/ without running its failing `exit 1` build script!
    expect(cloud.games.get("game-built")!.deploymentStatus).toBe("ready");
    const updatedShareJson = JSON.parse(readFileSync(path.join(staticRoot, ".ohmygame", "share.json"), "utf8")) as { name?: string; sharedAt: string };
    expect(updatedShareJson.name).toBe("secret-link");
    expect(Date.parse(updatedShareJson.sharedAt)).toBeGreaterThan(Date.parse(sharedAt));
  });

  test("autoOnly share_reconcile never silently publishes WIP edits or unbuilt projects, except when packed SHA-256 matches cloud artifactSha256", async () => {
    const sharedAt = "2026-12-10T12:00:00.000Z";
    const oldTime = "2026-12-10T11:50:00.000Z";
    const wipTime = "2026-12-22T09:00:00.000Z";

    // 1. Modified static project -> needsConfirmation ("modified")
    await runEntry("project_new", { folder: "wip-static" }, home);
    const wipStatic = path.join(home, "wip-static");
    writeProjectFile(wipStatic, "index.html", "<!doctype html><h1>WIP Unfinished Level</h1>", wipTime);
    writeProjectFile(wipStatic, "game.js", "// half refactored", oldTime);
    cloud.games.set("g-wip-static", {
      id: "g-wip-static",
      name: "wip-static",
      title: "WIP Static",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d1", zip: Buffer.from("old"), sha256: "a".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 0,
      likes: 0,
    });
    writeProjectFile(wipStatic, ".ohmygame/share.json", JSON.stringify({ version: 1, cloud: CLOUD_ORIGIN, publisherId: USER.id, gameId: "g-wip-static", title: "WIP Static", name: "wip-static", url: `${SITE_ORIGIN}/g/wip-static`, sharedAt }));

    // 2. Built project where dist/ is old, but src/game.ts has WIP edits after sharedAt -> needsConfirmation ("modified")
    await runEntry("project_new", { folder: "wip-src" }, home);
    const wipSrc = path.join(home, "wip-src");
    rmSync(path.join(wipSrc, "index.html"), { force: true });
    rmSync(path.join(wipSrc, "game.js"), { force: true });
    writeProjectFile(wipSrc, "package.json", JSON.stringify({ scripts: { build: "node build.mjs" } }), oldTime);
    writeProjectFile(wipSrc, "dist/index.html", "<!doctype html><title>Old Dist</title>", oldTime);
    writeProjectFile(wipSrc, "src/game.ts", "export const brokenWip = true;", wipTime);
    expect(await latestProjectMtimeMs(wipSrc, await gameContents(wipSrc))).toBeGreaterThan(Date.parse(sharedAt) + 5_000);
    cloud.games.set("g-wip-src", {
      id: "g-wip-src",
      name: "wip-src",
      title: "WIP Source",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d2", zip: Buffer.from("old"), sha256: "b".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 0,
      likes: 0,
    });
    writeProjectFile(wipSrc, ".ohmygame/share.json", JSON.stringify({ version: 1, cloud: CLOUD_ORIGIN, publisherId: USER.id, gameId: "g-wip-src", title: "WIP Source", name: "wip-src", url: `${SITE_ORIGIN}/g/wip-src`, sharedAt }));

    // 3. Unbuilt project -> needsConfirmation ("unbuilt")
    await runEntry("project_new", { folder: "unbuilt-proj" }, home);
    const unbuiltRoot = path.join(home, "unbuilt-proj");
    rmSync(path.join(unbuiltRoot, "index.html"), { force: true });
    rmSync(path.join(unbuiltRoot, "game.js"), { force: true });
    writeProjectFile(unbuiltRoot, "package.json", JSON.stringify({ scripts: { build: "node build.mjs" } }), oldTime);
    writeProjectFile(
      unbuiltRoot,
      "build.mjs",
      `import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", { recursive: true }); writeFileSync("dist/index.html", "<title>Freshly Built</title>");`,
      oldTime,
    );
    cloud.games.set("g-unbuilt", {
      id: "g-unbuilt",
      name: "unbuilt-proj",
      title: "Unbuilt Project",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d3", zip: Buffer.from("old"), sha256: "c".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 0,
      likes: 0,
    });
    writeProjectFile(unbuiltRoot, ".ohmygame/share.json", JSON.stringify({ version: 1, cloud: CLOUD_ORIGIN, publisherId: USER.id, gameId: "g-unbuilt", title: "Unbuilt Project", name: "unbuilt-proj", url: `${SITE_ORIGIN}/g/unbuilt-proj`, sharedAt }));

    // 4. Touched mtime after sharedAt, BUT packed ZIP SHA-256 matches cloud artifactSha256 -> safely auto-repaired!
    await runEntry("project_new", { folder: "hash-match" }, home);
    const hashRoot = path.join(home, "hash-match");
    writeProjectFile(hashRoot, "index.html", "<!doctype html><title>Exact Hash</title>", wipTime);
    writeProjectFile(hashRoot, "game.js", "console.log('exact');", wipTime);
    const exactZipPath = path.join(home, "exact.zip");
    const { sha256: exactSha } = await writeZip(hashRoot, (await gameContents(hashRoot)).files, exactZipPath, {
      purpose: "sharing",
      stripImages: true,
      hash: true,
    });
    cloud.games.set("g-hash-match", {
      id: "g-hash-match",
      name: "hash-match",
      title: "Exact Hash",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d4", zip: readFileSync(exactZipPath), sha256: exactSha, publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 0,
      likes: 0,
    });
    writeProjectFile(hashRoot, ".ohmygame/share.json", JSON.stringify({ version: 1, cloud: CLOUD_ORIGIN, publisherId: USER.id, gameId: "g-hash-match", title: "Exact Hash", name: "hash-match", url: `${SITE_ORIGIN}/g/hash-match`, sharedAt }));

    // 5. Degraded game from another computer -> unmatched
    cloud.games.set("g-other-pc", {
      id: "g-other-pc",
      name: "other-pc",
      title: "Other Laptop Game",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d5", zip: Buffer.from("old"), sha256: "e".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 0,
      likes: 0,
    });

    const autoRes = (await runEntry("share_reconcile", { autoOnly: true })).data as {
      repaired: { gameId: string }[];
      needsConfirmation: { gameId: string; reason: string }[];
      unmatched: { gameId: string }[];
      failed: { gameId: string }[];
    };

    expect(autoRes.repaired.map((r) => r.gameId)).toEqual(["g-hash-match"]);
    expect(autoRes.needsConfirmation).toEqual([
      { gameId: "g-wip-static", title: "WIP Static", project: wipStatic, reason: "modified" },
      { gameId: "g-wip-src", title: "WIP Source", project: wipSrc, reason: "modified" },
      { gameId: "g-unbuilt", title: "Unbuilt Project", project: unbuiltRoot, reason: "unbuilt" },
    ]);
    expect(autoRes.unmatched).toEqual([{ gameId: "g-other-pc", title: "Other Laptop Game" }]);
    expect(autoRes.failed).toEqual([]);

    // Explicit user confirmation (autoOnly: false) builds `g-unbuilt` and isolates a broken build on `g-wip-src` without aborting `g-wip-static`!
    writeProjectFile(wipSrc, "build.mjs", "console.error('syntax error in wip'); process.exit(1);", wipTime);
    const manualRes = (await runEntry("share_reconcile", {
      autoOnly: false,
      gameIds: ["g-wip-static", "g-wip-src", "g-unbuilt"],
    })).data as {
      repaired: { gameId: string }[];
      failed: { gameId: string; error: string }[];
    };

    expect(manualRes.repaired.map((r) => r.gameId)).toEqual(["g-wip-static", "g-unbuilt"]);
    expect(manualRes.failed).toHaveLength(1);
    expect(manualRes.failed[0]).toMatchObject({ gameId: "g-wip-src", error: expect.stringContaining("syntax error in wip") });
    expect(cloud.games.get("g-wip-static")!.deploymentStatus).toBe("ready");
    expect(cloud.games.get("g-unbuilt")!.deploymentStatus).toBe("ready");
    expect(cloud.games.get("g-wip-src")!.deploymentStatus).toBe("degraded");

    // Health status propagates across `shares`, `community`, `community_creator`, and `share` --game preview.
    const sharesList = ((await runEntry("shares", {})).data as { shares: { id: string; deploymentStatus?: string }[] }).shares;
    expect(sharesList.find((s) => s.id === "g-wip-src")?.deploymentStatus).toBe("degraded");
    expect(sharesList.find((s) => s.id === "g-unbuilt")?.deploymentStatus).toBe("ready");

    const communityList = ((await runEntry("community", { refresh: true })).data as { games: { id: string; deploymentStatus?: string }[] }).games;
    expect(communityList.find((g) => g.id === "g-wip-src")?.deploymentStatus).toBe("degraded");

    const creatorProfile = ((await runEntry("community_creator", {})).data as { games: { id: string; deploymentStatus?: string }[] }).games;
    expect(creatorProfile.find((g) => g.id === "g-other-pc")?.deploymentStatus).toBe("degraded");

    const gamePreview = await previewEntry("share", { game: "g-wip-src" }, wipStatic);
    expect((gamePreview as { data?: { deploymentStatus?: string } }).data?.deploymentStatus).toBe("degraded");
  });

  test("beta.5 -> beta.6 redesign compatibility: apex share.json cloud URL, signed-out settings.json publication, legacy .ohmygame covers, root canvas/ exclusions, Electron userData + startupDirectory, and ownership security", async () => {
    const sharedAt = "2026-12-08T10:00:00.000Z";
    const fileTime = "2026-12-08T09:58:00.000Z";
    const wipTime = "2026-12-22T15:00:00.000Z";

    // 1. Production apex / www cloud alias matching (beta.5.15 move-over-projects default cloud URL).
    const prodParsed = new URL(PRODUCTION_CLOUD);
    const apexHost = prodParsed.hostname.replace(/^cloud\./i, "");
    const apexProdOrigin = `${prodParsed.protocol}//${apexHost}`;
    const wwwProdOrigin = `${prodParsed.protocol}//www.${apexHost}`;
    expect(matchesSharedCloudUrl(apexProdOrigin, PRODUCTION_CLOUD)).toBe(true);
    expect(matchesSharedCloudUrl(`${wwwProdOrigin}/`, `${PRODUCTION_CLOUD}/`)).toBe(true);
    // Never cross-matches production apex against a non-production / staging cloud URL.
    expect(matchesSharedCloudUrl(apexProdOrigin, CLOUD_ORIGIN)).toBe(false);

    process.env.OMG_CLOUD_URL = PRODUCTION_CLOUD;

    // Project A: Migrated project whose share.json saved apexProdOrigin instead of PRODUCTION_CLOUD.
    await runEntry("project_new", { folder: "apex-migrated" }, home);
    const apexRoot = path.join(home, "apex-migrated");
    writeProjectFile(apexRoot, "index.html", "<!doctype html><title>Apex Migrated</title>", fileTime);
    writeProjectFile(apexRoot, "game.js", "console.log('apex');", fileTime);
    cloud.games.set("g-apex", {
      id: "g-apex",
      name: "apex-migrated",
      title: "Apex Migrated",
      description: "From 5.15 move-over",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-apex", zip: Buffer.from("old"), sha256: "1".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 10,
      likes: 2,
    });
    writeProjectFile(
      apexRoot,
      ".ohmygame/share.json",
      JSON.stringify({
        version: 1,
        cloud: apexProdOrigin,
        publisherId: USER.id,
        gameId: "g-apex",
        title: "Apex Migrated",
        url: `${apexProdOrigin}/g/apex-migrated`,
        sharedAt,
      }),
    );

    // Project B: Upgraded 5.15 -> 6 while signed out (registered in ProjectRegistry, NO share.json, ONLY .ohmygame/settings.json),
    // with legacy .ohmygame/cover.webp AND root beta.5 canvas/ design boards touched at wipTime + real game canvas/renderer.js.
    await runEntry("project_new", { folder: "signed-out-upgrade" }, home);
    const signedOutRoot = path.join(home, "signed-out-upgrade");
    writeProjectFile(signedOutRoot, "index.html", "<!doctype html><title>Signed Out Upgrade</title>", fileTime);
    writeProjectFile(signedOutRoot, "game.js", "console.log('main');", fileTime);
    writeProjectFile(signedOutRoot, "canvas/renderer.js", "export const draw = () => {};", fileTime);
    // Beta.5 Asset Canvas metadata files at root canvas/ with newer timestamps must be excluded from both ZIP and WIP mtime!
    writeProjectFile(signedOutRoot, "canvas/index.json", JSON.stringify({ boards: [] }), wipTime);
    writeProjectFile(signedOutRoot, "canvas/assets.json", JSON.stringify({}), wipTime);
    writeProjectFile(signedOutRoot, "canvas/boards/main.json", JSON.stringify({ nodes: [] }), wipTime);
    writeProjectFile(signedOutRoot, "canvas/documents/design.md", "# Old Design Notes", wipTime);
    writeProjectFile(signedOutRoot, "canvas/schemas/item.schema.json", JSON.stringify({ type: "object" }), wipTime);
    writeProjectFile(signedOutRoot, ".ohmygame/cover.webp", makeMinimalWebp("legacy-dot-ohmygame-cover"), fileTime);
    writeProjectFile(
      signedOutRoot,
      ".ohmygame/settings.json",
      JSON.stringify({
        name: "Signed Out Upgrade",
        publication: {
          gameId: "g-signed-out",
          deploymentId: "d-old",
          playUrl: `${PRODUCTION_CLOUD}/play/g-signed-out/`,
          publishedAt: sharedAt,
        },
      }),
      fileTime,
    );
    // Also place a dormant duplicate backup in legacyElectronDir for g-signed-out to verify Tier 1 (registered) beats Tier 3 (Electron).
    const dormantDupWorkspace = path.join(legacyElectronDir, "projects", "uuid-dup", "workspace");
    writeProjectFile(dormantDupWorkspace, "index.html", "<!doctype html><title>Stale Electron Copy</title>", wipTime);
    writeProjectFile(
      path.join(legacyElectronDir, "projects", "uuid-dup"),
      "project.json",
      JSON.stringify({ version: 2, publication: { gameId: "g-signed-out", publishedAt: sharedAt } }),
      fileTime,
    );
    cloud.games.set("g-signed-out", {
      id: "g-signed-out",
      name: "signed-out-upgrade",
      title: "Signed Out Upgrade",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-so", zip: Buffer.from("old"), sha256: "2".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 5,
      likes: 1,
    });

    // Project C: Unmigrated beta.5 Electron userData project (never in projects.json, no ohmygame.json) with startupDirectory: "web" & cover-frozen.webp.
    const electronCleanDir = path.join(legacyElectronDir, "projects", "uuid-electron-clean");
    const electronCleanWs = path.join(electronCleanDir, "workspace");
    writeProjectFile(electronCleanWs, "web/index.html", "<!doctype html><title>Electron Subdir Game</title>", fileTime);
    writeProjectFile(electronCleanWs, "web/app.js", "console.log('subdir');", fileTime);
    writeProjectFile(electronCleanWs, ".ohmygame/cover-frozen.webp", makeMinimalWebp("frozen-beta5-cover"), fileTime);
    writeProjectFile(
      electronCleanDir,
      "project.json",
      JSON.stringify({
        version: 2,
        name: "Electron Subdir Game",
        settings: {
          startupDirectory: "web",
          publication: {
            gameId: "g-electron-clean",
            deploymentId: "d-ec",
            playUrl: `${PRODUCTION_CLOUD}/play/g-electron-clean/`,
            publishedAt: sharedAt,
          },
        },
      }),
      fileTime,
    );
    cloud.games.set("g-electron-clean", {
      id: "g-electron-clean",
      name: "electron-subdir",
      title: "Electron Subdir Game",
      description: "Unmigrated beta.5 workspace",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-ec", zip: Buffer.from("old"), sha256: "3".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 20,
      likes: 4,
    });

    // Project D: Unmigrated beta.5 Electron userData project with WIP edits after publishedAt -> must enter needsConfirmation!
    const electronWipDir = path.join(legacyElectronDir, "projects", "uuid-electron-wip");
    const electronWipWs = path.join(electronWipDir, "workspace");
    writeProjectFile(electronWipWs, "index.html", "<!doctype html><title>WIP Beta 5</title>", wipTime);
    writeProjectFile(
      electronWipDir,
      "project.json",
      JSON.stringify({
        version: 1,
        name: "WIP Beta 5",
        publication: {
          gameId: "g-electron-wip",
          deploymentId: "d-ew",
          playUrl: `${PRODUCTION_CLOUD}/play/g-electron-wip/`,
          publishedAt: sharedAt,
        },
      }),
      fileTime,
    );
    cloud.games.set("g-electron-wip", {
      id: "g-electron-wip",
      name: "electron-wip",
      title: "WIP Beta 5",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-ew", zip: Buffer.from("old"), sha256: "4".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 1,
      likes: 0,
    });

    // Project E: Custom beta.5 project-location.json directory.
    const customLocationRoot = path.join(home, "custom-beta5-folder");
    const customGameWs = path.join(customLocationRoot, "retro-quest");
    writeProjectFile(legacyElectronDir, "project-location.json", JSON.stringify({ version: 1, location: customLocationRoot }));
    writeProjectFile(customGameWs, "index.html", "<!doctype html><title>Retro Quest</title>", fileTime);
    writeProjectFile(
      customGameWs,
      ".ohmygame/settings.json",
      JSON.stringify({ publication: { gameId: "g-custom-loc", publishedAt: sharedAt } }),
      fileTime,
    );
    cloud.games.set("g-custom-loc", {
      id: "g-custom-loc",
      name: "retro-quest",
      title: "Retro Quest",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-cl", zip: Buffer.from("old"), sha256: "5".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 8,
      likes: 3,
    });

    // Project F (Security check): A downloaded/shared folder whose .ohmygame/settings.json names ANOTHER user's gameId!
    const foreignGameWs = path.join(projectsFolder, "downloaded-friend-project");
    writeProjectFile(foreignGameWs, "index.html", "<!doctype html><title>Friend Game</title>", fileTime);
    writeProjectFile(
      foreignGameWs,
      ".ohmygame/settings.json",
      JSON.stringify({ publication: { gameId: "g-foreign-owner", publishedAt: sharedAt } }),
      fileTime,
    );
    cloud.games.set("g-foreign-owner", {
      id: "g-foreign-owner",
      publisherId: "other-creator-999",
      name: "friend-game",
      title: "Friend Game",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-fo", zip: Buffer.from("old"), sha256: "6".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 99,
      likes: 50,
    });

    const res = (await runEntry("share_reconcile", { autoOnly: true })).data as {
      repaired: { gameId: string; project: string }[];
      needsConfirmation: { gameId: string; project: string; reason: string }[];
      unmatched: { gameId: string }[];
      failed: { gameId: string; error: string }[];
    };

    expect(res.failed).toEqual([]);
    expect(res.unmatched).toEqual([]);
    expect(res.repaired.map((r) => r.gameId)).toEqual(["g-apex", "g-signed-out", "g-electron-clean", "g-custom-loc"]);
    expect(res.repaired.find((r) => r.gameId === "g-signed-out")?.project).toBe(realpathSync(signedOutRoot));
    expect(res.needsConfirmation).toEqual([
      { gameId: "g-electron-wip", title: "WIP Beta 5", project: realpathSync(electronWipWs), reason: "modified" },
    ]);

    // Apex share.json cloud URL normalized to PRODUCTION_CLOUD.
    const normalizedApex = JSON.parse(readFileSync(path.join(apexRoot, ".ohmygame", "share.json"), "utf8")) as { cloud: string; name?: string };
    expect(normalizedApex.cloud).toBe(PRODUCTION_CLOUD);
    expect(normalizedApex.name).toBe("apex-migrated");

    // Signed-out upgrade excluded root canvas/ design boards while keeping canvas/renderer.js and packing .ohmygame/cover.webp.
    const signedOutZip = cloud.games.get("g-signed-out")!.deployments.at(-1)!.zip;
    expect(readZipEntryNames(signedOutZip).sort()).toEqual([COVER_PATH, "canvas/renderer.js", "game.js", "index.html"]);
    expect(existsSync(path.join(signedOutRoot, ".ohmygame", "share.json"))).toBe(true);

    // Electron startupDirectory: "web" packed web/index.html & web/app.js at archive root + .ohmygame/cover-frozen.webp!
    const electronCleanZip = cloud.games.get("g-electron-clean")!.deployments.at(-1)!.zip;
    expect(readZipEntryNames(electronCleanZip).sort()).toEqual([COVER_PATH, "app.js", "index.html"]);

    // Foreign user's game was NEVER matched, deployed, or given a share.json under USER's account, and previewing inside it starts fresh.
    expect(cloud.games.get("g-foreign-owner")!.deploymentStatus).toBe("degraded");
    expect(existsSync(path.join(foreignGameWs, ".ohmygame", "share.json"))).toBe(false);
    const foreignPreview = (await previewEntry("share", {}, foreignGameWs)) as { data?: { gameId?: string } };
    expect(foreignPreview.data?.gameId).toBeUndefined();
  });

  test("beta.5 real project.json + moved-over.json layout: matches registered ~/Games folders without settings.json publication or share.json", async () => {
    const sharedAt = "2026-12-09T08:44:19.860Z";
    const fileTime = "2026-12-09T08:40:00.000Z";
    const staleTime = "2026-12-20T00:00:00.000Z";

    // Case 1: External beta.5 workspace inside ~/Games, registered in ProjectRegistry (`omg init`),
    // where .ohmygame/settings.json has ONLY `name` (no `publication`, as in real beta.5 PROJECT_SETTING_KEYS)
    // and `publication` + `workspacePath` live solely in Electron userData `projects/<id>/project.json`.
    const foldtownRoot = path.join(projectsFolder, "-Paperfold-Journey");
    writeProjectFile(foldtownRoot, "index.html", "<!doctype html><title>Foldtown</title>", fileTime);
    writeProjectFile(foldtownRoot, "app.js", "console.log('foldtown');", fileTime);
    writeProjectFile(foldtownRoot, "ohmygame.json", JSON.stringify({ title: "Foldtown", type: "general" }), fileTime);
    writeProjectFile(foldtownRoot, ".ohmygame/settings.json", JSON.stringify({ version: 1, name: "Foldtown", kind: "web-game" }), fileTime);
    await runEntry("project_init", {}, foldtownRoot);

    writeProjectFile(
      path.join(legacyElectronDir, "projects", "uuid-foldtown"),
      "project.json",
      JSON.stringify({
        version: 2,
        id: "uuid-foldtown",
        updatedAt: sharedAt,
        workspacePath: realpathSync(foldtownRoot),
        publication: {
          gameId: "g-foldtown",
          deploymentId: "d-ft",
          playUrl: `${CLOUD_ORIGIN}/play/g-foldtown/`,
          pageUrl: `${SITE_ORIGIN}/g/foldtown`,
          publishedAt: sharedAt,
          title: "Foldtown",
          name: "foldtown",
        },
      }),
      fileTime,
    );
    cloud.games.set("g-foldtown", {
      id: "g-foldtown",
      name: "foldtown",
      title: "Foldtown",
      description: "Origami town",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-ft", zip: Buffer.from("old"), sha256: "7".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 267,
      likes: 5,
    });

    // Case 2: Managed beta.5 workspace copied to ~/Games by beta.5.15 `move-over` while cloudUserId was unset:
    // `project.json` has NO `workspacePath` (managed), `moved-over.json` maps `uuid-kalpa -> movedKalpaRoot`,
    // and a dormant modified `<projectDir>/workspace` copy still exists (must NOT win over active movedKalpaRoot).
    const movedKalpaRoot = path.join(projectsFolder, "kalpa-of-buzhou");
    writeProjectFile(movedKalpaRoot, "client/index.html", "<!doctype html><title>Kalpa</title>", fileTime);
    writeProjectFile(movedKalpaRoot, "client/main.js", "console.log('kalpa');", fileTime);
    writeProjectFile(movedKalpaRoot, "ohmygame.json", JSON.stringify({ title: "Kalpa", type: "general" }), fileTime);
    await runEntry("project_init", {}, movedKalpaRoot);

    const kalpaElectronDir = path.join(legacyElectronDir, "projects", "uuid-kalpa");
    writeProjectFile(path.join(kalpaElectronDir, "workspace"), "client/index.html", "<!doctype html><title>Dormant Modified</title>", staleTime);
    writeProjectFile(
      kalpaElectronDir,
      "project.json",
      JSON.stringify({
        version: 2,
        id: "uuid-kalpa",
        updatedAt: sharedAt,
        settings: { startupDirectory: "client", name: "Kalpa" },
        publication: {
          gameId: "g-kalpa",
          deploymentId: "d-kp",
          playUrl: `${CLOUD_ORIGIN}/play/g-kalpa/`,
          pageUrl: `${SITE_ORIGIN}/g/kalpa`,
          publishedAt: sharedAt,
          title: "Kalpa",
          name: "kalpa",
        },
      }),
      fileTime,
    );
    writeProjectFile(
      legacyElectronDir,
      "moved-over.json",
      JSON.stringify({
        version: 1,
        projects: {
          "uuid-kalpa": realpathSync(movedKalpaRoot),
        },
      }),
      fileTime,
    );
    cloud.games.set("g-kalpa", {
      id: "g-kalpa",
      name: "kalpa",
      title: "Kalpa",
      description: "Buzhou",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-kp", zip: Buffer.from("old"), sha256: "8".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 113,
      likes: 0,
    });

    // Direct single-project `share` preview inside movedKalpaRoot BEFORE global reconcile bridges `moved-over.json` + `project.json` + `startupDirectory`.
    const singlePreview = (await previewEntry("share", {}, movedKalpaRoot)) as {
      data?: { gameId?: string; files?: { path: string }[] };
    };
    expect(singlePreview.data?.gameId).toBe("g-kalpa");
    expect(singlePreview.data?.files?.map((f) => f.path).sort()).toEqual(["index.html", "main.js"]);
    // Remove the backfilled share.json so global `share_reconcile` tests discovery from scratch too.
    rmSync(path.join(movedKalpaRoot, ".ohmygame", "share.json"), { force: true });

    const reconciled = (await runEntry("share_reconcile", { autoOnly: true })).data as {
      repaired: { gameId: string; project: string }[];
      needsConfirmation: unknown[];
      unmatched: unknown[];
      failed: unknown[];
    };

    expect(reconciled.failed).toEqual([]);
    expect(reconciled.unmatched).toEqual([]);
    expect(reconciled.needsConfirmation).toEqual([]);
    expect(reconciled.repaired).toEqual([
      expect.objectContaining({ gameId: "g-foldtown", project: realpathSync(foldtownRoot) }),
      expect.objectContaining({ gameId: "g-kalpa", project: realpathSync(movedKalpaRoot) }),
    ]);
    expect(existsSync(path.join(foldtownRoot, ".ohmygame", "share.json"))).toBe(true);
    expect(existsSync(path.join(movedKalpaRoot, ".ohmygame", "share.json"))).toBe(true);
  });

  test("beta.5 Electron <userData>/data path, dist-only prebuilt workspace, and manual copy loopback projectId fallback", async () => {
    // 1. Verify defaultLegacyElectronDataDirs prioritizes <userData>/data (matching beta.5 src/desktop/main.ts) across OSes.
    const darwinDirs = defaultLegacyElectronDataDirs("darwin", {}, "/Users/tester");
    expect(darwinDirs[0]).toBe(path.resolve("/Users/tester/Library/Application Support/OhMyGame/data"));
    expect(darwinDirs).toContain(path.resolve("/Users/tester/Library/Application Support/OhMyGame"));
    const winDirs = defaultLegacyElectronDataDirs("win32", { APPDATA: "C:\\Users\\tester\\AppData\\Roaming" }, "C:\\Users\\tester");
    expect(winDirs[0]).toBe(path.resolve("C:\\Users\\tester\\AppData\\Roaming", "OhMyGame", "data"));
    const linuxDirs = defaultLegacyElectronDataDirs("linux", {}, "/home/tester");
    expect(linuxDirs[0]).toBe(path.resolve("/home/tester/.config/OhMyGame/data"));

    const sharedAt = "2026-12-01T03:10:19.690Z";
    const fileTime = "2026-12-01T03:09:00.000Z";

    // 2. External workspace containing ONLY prebuilt dist/index.html (no root index.html or package.json, like sky-relay).
    const skyRelayRoot = path.join(home, "external-examples", "sky-relay");
    writeProjectFile(skyRelayRoot, "dist/index.html", "<!doctype html><title>Sky Relay</title>", fileTime);
    writeProjectFile(skyRelayRoot, "dist/assets/game.js", "console.log('sky');", fileTime);
    writeProjectFile(skyRelayRoot, "ohmygame.json", JSON.stringify({ type: "general" }), fileTime);
    writeProjectFile(
      path.join(legacyElectronDir, "projects", "uuid-sky-relay"),
      "project.json",
      JSON.stringify({
        version: 2,
        id: "uuid-sky-relay",
        updatedAt: sharedAt,
        workspacePath: realpathSync(skyRelayRoot),
        publication: {
          gameId: "g-sky-relay",
          deploymentId: "d-sky",
          playUrl: `${CLOUD_ORIGIN}/play/g-sky-relay/`,
          pageUrl: `${SITE_ORIGIN}/g/sky-relay`,
          publishedAt: sharedAt,
          title: "sky",
          name: "sky-relay",
        },
      }),
      fileTime,
    );
    cloud.games.set("g-sky-relay", {
      id: "g-sky-relay",
      name: "sky-relay",
      title: "sky",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-sky", zip: Buffer.from("old"), sha256: "9".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 371,
      likes: 0,
    });

    // 3. Manually moved project whose original Electron managed `workspace/` folder was deleted, linked via local loopback multiplayer.json projectId.
    const manualMovedRoot = path.join(projectsFolder, "manual-copied-game");
    writeProjectFile(manualMovedRoot, "index.html", "<!doctype html><title>Manual Copy</title>", fileTime);
    writeProjectFile(
      manualMovedRoot,
      "multiplayer.json",
      JSON.stringify({
        multiplayer: {
          enabled: true,
          mode: "realtime",
          gameId: "uuid-orphan-moved",
          deploymentId: "local-owner-v1",
          protocolVersion: 1,
          serverUrl: "http://127.0.0.1:43139",
          authPolicy: "anonymous",
          roomPolicy: "drop-in",
          maxClients: 4,
          reconnectSeconds: 15,
          adapterId: "owner",
        },
      }),
      fileTime,
    );
    writeProjectFile(
      path.join(legacyElectronDir, "projects", "uuid-orphan-moved"),
      "project.json",
      JSON.stringify({
        version: 2,
        id: "uuid-orphan-moved",
        updatedAt: sharedAt,
        publication: {
          gameId: "g-orphan-moved",
          deploymentId: "d-om",
          playUrl: `${CLOUD_ORIGIN}/play/g-orphan-moved/`,
          publishedAt: sharedAt,
          title: "Manual Copy",
        },
      }),
      fileTime,
    );
    cloud.games.set("g-orphan-moved", {
      id: "g-orphan-moved",
      name: "orphan-moved",
      title: "Manual Copy",
      description: "",
      listingStatus: "listed",
      deploymentStatus: "degraded",
      deployments: [{ id: "d-om", zip: Buffer.from("old"), sha256: "a".repeat(64), publishedAt: sharedAt }],
      updatedAt: sharedAt,
      views: 12,
      likes: 1,
    });

    const res = (await runEntry("share_reconcile", { autoOnly: true })).data as {
      repaired: { gameId: string; project: string }[];
      needsConfirmation: unknown[];
      unmatched: unknown[];
      failed: unknown[];
    };
    expect(res.failed).toEqual([]);
    expect(res.unmatched).toEqual([]);
    expect(res.needsConfirmation).toEqual([]);
    expect(res.repaired).toEqual([
      expect.objectContaining({ gameId: "g-sky-relay", project: realpathSync(skyRelayRoot) }),
      expect.objectContaining({ gameId: "g-orphan-moved", project: realpathSync(manualMovedRoot) }),
    ]);
    const skyZip = cloud.games.get("g-sky-relay")!.deployments.at(-1)!.zip;
    expect(readZipEntryNames(skyZip).sort()).toEqual(["assets/game.js", "index.html"]);
  });

  test("en and zh-CN locale trees keep exact key parity across community and share health keys", () => {
    const leafKeys = (node: Record<string, unknown>, prefix = ""): string[] =>
      Object.entries(node).flatMap(([key, value]) => {
        const full = prefix ? `${prefix}.${key}` : key;
        return typeof value === "object" && value !== null ? leafKeys(value as Record<string, unknown>, full) : [full];
      });
    expect(leafKeys(zhCNLocale).sort()).toEqual(leafKeys(enLocale).sort());
  });
});
