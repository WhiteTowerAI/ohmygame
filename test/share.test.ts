// Packing a game to share: which files go, building first, the zip itself, and `omg share --dry-run`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { buildGame, gameContents, projectModule, shareModule, startEngine, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";

let home: string;
let game: string;
let engine: RunningEngine | undefined;

const write = (file: string, text: string | Buffer) => {
  mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
  writeFileSync(path.join(game, file), text);
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-share-")));
  game = path.join(home, "game");
  mkdirSync(game);
});

afterEach(async () => {
  await engine?.close();
  engine = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("what shares", () => {
  test("a static game shares its folder, without tools, history, OhMyGame's files or symlinks", async () => {
    for (const file of ["index.html", "game.js", "assets/ship.png", "levels/AGENTS.md"]) write(file, "x");
    for (const file of ["ohmygame.json", "AGENTS.md", "CLAUDE.md", ".ohmygame/media/generated/boss.png", ".ohmygame/playtests/a/1.png", ".git/HEAD", ".env", "node_modules/lib/index.js", "assets/.DS_Store"]) write(file, "x");
    writeFileSync(path.join(home, "secret.txt"), "secret");
    symlinkSync(path.join(home, "secret.txt"), path.join(game, "leak.txt"));
    const contents = await gameContents(game);
    expect(contents.source).toBe("files");
    expect(contents.files.map((file) => file.path)).toEqual(["assets/ship.png", "game.js", "index.html", "levels/AGENTS.md"]);
    expect(contents.bytes).toBe(4);
  });

  test("a game with a build script shares its last build, and says so when there is none", async () => {
    write("index.html", "<script src=src/main.ts>");
    write("package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
    expect(await gameContents(game)).toMatchObject({ source: "unbuilt", build: "npm run build", files: [] });
    write("dist/index.html", "built");
    write("dist/assets/app.js", "built");
    expect(await gameContents(game)).toMatchObject({ source: "build", folder: path.join(game, "dist"), files: [{ path: "assets/app.js" }, { path: "index.html" }] });
    write("bun.lock", "");
    expect((await gameContents(game)).build).toBe("bun run build");
  });

  test("nothing to share says why", async () => {
    await expect(gameContents(game)).rejects.toMatchObject({ code: "invalid_input", message: "This game has no index.html, so there is nothing to share yet." });
    write("package.json", JSON.stringify({ scripts: {} }));
    await expect(gameContents(game)).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("without a build script") });
    write("package.json", "{");
    await expect(gameContents(game)).rejects.toMatchObject({ message: "package.json is not valid JSON." });
  });
});

describe("building", () => {
  test("runs the build script, and shows its last output when it fails", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
    write("build.js", `require("fs").mkdirSync("out"); require("fs").writeFileSync("out/index.html", "built");`);
    await buildGame(game, new AbortController().signal);
    expect(await gameContents(game)).toMatchObject({ source: "build", folder: path.join(game, "out") });

    write("build.js", `console.error("Cannot find module './missing.js'"); process.exit(1);`);
    await expect(buildGame(game, new AbortController().signal)).rejects.toMatchObject({ code: "failed", message: expect.stringMatching(/^npm run build failed:\n[\s\S]*Cannot find module '\.\/missing\.js'/) });
  });

  test("dependencies that aren't installed stop the build before it runs", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^8" } }));
    await expect(buildGame(game, new AbortController().signal)).rejects.toMatchObject({ code: "invalid_input", next: "npm install" });
  });
});

describe("the zip", () => {
  test("holds the files as they are, deflating text and storing pictures; the same files give the same zip", async () => {
    const script = "const speed = 4;\n".repeat(500);
    const picture = Buffer.from(Array.from({ length: 2000 }, (_, index) => (index * 37) % 256));
    write("index.html", "<canvas></canvas>");
    write("src/game.js", script);
    write("assets/ship.png", picture);
    write("assets/名字.txt", "unicode names");
    const { files } = await gameContents(game);
    const zip = path.join(home, "game.zip");
    const { bytes, sha256 } = await writeZip(game, files, zip);
    const data = readFileSync(zip);
    expect(bytes).toBe(data.length);
    expect(sha256).toBe(createHash("sha256").update(data).digest("hex"));
    // Python's zipfile reads the UTF-8 name flag; macOS's unzip lists such names garbled.
    expect(JSON.parse(execFileSync("python3", ["-c", "import json, sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(z.namelist()))", zip], { encoding: "utf8" }))).toEqual(["assets/ship.png", "assets/名字.txt", "index.html", "src/game.js"]);
    expect(execFileSync("unzip", ["-p", zip, "src/game.js"], { encoding: "utf8" })).toBe(script);
    expect(execFileSync("unzip", ["-p", zip, "assets/ship.png"]).equals(picture)).toBe(true);
    const listing = execFileSync("unzip", ["-v", zip], { encoding: "utf8" });
    expect(listing).toMatch(/Stored.*assets\/ship\.png/);
    expect(listing).toMatch(/Defl:N.*src\/game\.js/);
    expect(bytes).toBeLessThan(script.length);

    const again = path.join(home, "again.zip");
    expect((await writeZip(game, files, again)).sha256).toBe(sha256);
  });

  test("a game too large to share stops packing and leaves no file", async () => {
    write("index.html", "x".repeat(4000));
    write("big.png", Buffer.alloc(5000, 1));
    const zip = path.join(home, "game.zip");
    await expect(writeZip(game, (await gameContents(game)).files, zip, 4096)).rejects.toMatchObject({ code: "invalid_input" });
    expect(existsSync(zip)).toBe(false);
  });
});

describe("omg share", () => {
  /** A fake of the cloud's publish v1 API, for the account with the token access-1. */
  let cloud: Server;
  let cloudUrl: string;
  let seen: { method: string; path: string; idempotencyKey?: string }[];
  let games: Map<string, { id: string; title: string; deployments: Buffer[]; listed?: boolean }>;
  let made: number;
  const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };

  beforeEach(async () => {
    seen = [];
    games = new Map();
    made = 0;
    cloud = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const url = new URL(request.url ?? "/", "http://cloud");
        seen.push({ method: request.method!, path: url.pathname, ...(request.headers["idempotency-key"] ? { idempotencyKey: String(request.headers["idempotency-key"]) } : {}) });
        const json = (status: number, value?: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(value === undefined ? undefined : JSON.stringify(value));
        };
        if (request.headers.authorization !== "Bearer access-1") return json(401, { error: { code: "unauthorized", message: "Sign in again" } });
        const shown = (game: { id: string; title: string; deployments: Buffer[] }) => ({ id: game.id, publisherId: "user-1", title: game.title, playUrl: `${cloudUrl}/play/${game.id}/`, pageUrl: `https://ohmygame.example/g/${game.id}`, currentDeploymentId: game.deployments.length ? `deployment-${game.deployments.length}` : null });
        const [, , what, id, sub] = url.pathname.split("/");
        if (what !== "games") return json(404, { error: { code: "not_found", message: "No route" } });
        if (request.method === "POST" && !id) {
          if (!request.headers["idempotency-key"]) return json(400, { error: { code: "validation_failed", message: "Idempotency-Key header is required" } });
          const game = { id: `game-${++made}`, title: JSON.parse(Buffer.concat(chunks).toString()).title, deployments: [] };
          games.set(game.id, game);
          return json(201, shown(game));
        }
        const game = games.get(id!);
        if (!game) return json(404, { error: { code: "not_found", message: "Game not found" } });
        if (request.method === "GET" && !sub) return json(200, shown(game));
        if (request.method === "DELETE" && !sub) {
          games.delete(game.id);
          return json(204);
        }
        if (request.method === "PUT" && sub === "listing") {
          if (!game.deployments.length) return json(409, { error: { code: "conflict", message: "Game must be published before it can be listed" } });
          game.listed = JSON.parse(Buffer.concat(chunks).toString()).status === "listed";
          return json(200, { status: game.listed ? "listed" : "unlisted" });
        }
        if (request.method === "POST" && sub === "deployments") {
          const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": String(request.headers["content-type"]) } }).formData();
          const metadata = JSON.parse(String(form.get("metadata"))) as { artifactSha256: string; artifactBytes: number };
          const artifact = form.get("artifact") as File;
          const zip = Buffer.from(await artifact.arrayBuffer());
          if (artifact.type !== "application/zip" || createHash("sha256").update(zip).digest("hex") !== metadata.artifactSha256 || zip.length !== metadata.artifactBytes)
            return json(400, { error: { code: "validation_failed", message: "Artifact digest or byte length does not match metadata" } });
          game.deployments.push(zip);
          return json(201, { game: shown(game), deployment: { id: `deployment-${game.deployments.length}`, gameId: game.id, publishedAt: new Date().toISOString() } });
        }
        json(404, { error: { code: "not_found", message: "No route" } });
      });
    });
    await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
    cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
    process.env.OMG_CLOUD_URL = cloudUrl;
    process.env.OMG_AUTH_URL = "http://auth.invalid";
    process.env.OMG_AUTH_KEY = "key";
    // Signed in, as `omg login` leaves it.
    const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: "user-1", name: "Pat Example" } };
    writeFileSync(path.join(home, "account.json"), JSON.stringify(account), { mode: 0o600 });
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
  });

  afterEach(async () => {
    await new Promise((resolve) => cloud.close(resolve));
    for (const [name, value] of [["OMG_CLOUD_URL", previous.cloud], ["OMG_AUTH_URL", previous.auth], ["OMG_AUTH_KEY", previous.key]] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  const client = (cwd = game) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
  const zipNames = (zip: Buffer) => {
    const file = path.join(home, "check.zip");
    writeFileSync(file, zip);
    return JSON.parse(execFileSync("python3", ["-c", "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))", file], { encoding: "utf8" })) as string[];
  };

  test("previews what would go, without building or the network; then shares unlisted and remembers the game", async () => {
    await client(home).run("project_new", { folder: "game" });
    write(".ohmygame/media/generated/boss.png", "x");
    write("assets/ship.png", "x");
    const preview = await client(path.join(game, "assets")).run("share", {}).catch((cause: unknown) => cause);
    expect(preview).toBeInstanceOf(ConfirmRequired);
    expect((preview as ConfirmRequired).confirm.text).toMatch(/^Shares "game" as Pat Example, unlisted: anyone with the link can play it\.\n3 files, [\d.]+ KB, from the game's folder:\n {2}assets\/ship\.png {2}1 B\n {2}game\.js {10}[\d.]+ KB\n {2}index\.html {7}[\d.]+ (KB|B)$/);
    expect(seen).toEqual([]);

    const shared = await client().run("share", {}, { yes: true });
    expect(shared.text).toBe(`Shared "game": https://ohmygame.example/g/game-1\nUnlisted: only people with the link can find it.`);
    expect(shared.links).toEqual(["https://ohmygame.example/g/game-1"]);
    expect(seen.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/games", "POST /v1/games/game-1/deployments"]);
    expect(seen[1]!.idempotencyKey).toMatch(/^deploy-game-1-[0-9a-f]{64}$/);
    expect(zipNames(games.get("game-1")!.deployments[0]!)).toEqual(["assets/ship.png", "game.js", "index.html"]);
    expect(JSON.parse(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ gameId: "game-1", publisherId: "user-1", url: "https://ohmygame.example/g/game-1" });
    expect(JSON.stringify(shared)).not.toContain("access-1");

    // Again: a new version of the same game.
    write("assets/meteor.png", "y");
    await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringMatching(/^Shares a new version of "game" as Pat Example, at https:\/\/ohmygame\.example\/g\/game-1\./) } });
    expect((await client().run("share", {}, { yes: true })).text).toBe(`Shared a new version of "game": https://ohmygame.example/g/game-1\nUnlisted: only people with the link can find it.`);
    expect(games.size).toBe(1);
    expect(zipNames(games.get("game-1")!.deployments[1]!)).toContain("assets/meteor.png");
  });

  test("a game with a build script is built and shares its build; a game deleted elsewhere is made again", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
    write("build.js", `const fs = require("fs"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.html", "<title>Built Game</title>");`);
    write("ohmygame.json", "{}");
    await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringContaining("The game hasn't been built yet. Sharing runs `npm run build` first") } });
    expect((await client().run("share", {}, { yes: true })).text).toContain(`Shared "game": https://ohmygame.example/g/game-1`);
    expect(zipNames(games.get("game-1")!.deployments[0]!)).toEqual(["index.html"]);
    games.clear();
    expect((await client().run("share", {}, { yes: true })).text).toContain(`Shared "game": https://ohmygame.example/g/game-2`);
    expect(seen.filter((request) => request.method === "POST" && request.path === "/v1/games")).toHaveLength(2);
  });

  test("unshare deletes the game from the cloud and forgets it here", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    await expect(client().run("unshare", {})).rejects.toMatchObject({ confirm: { text: `Deletes "Moon Hop" from OhMyGame: https://ohmygame.example/g/game-1 stops working.` } });
    expect((await client().run("unshare", {}, { yes: true })).text).toBe(`Deleted "Moon Hop". https://ohmygame.example/g/game-1 no longer works.`);
    expect(games.size).toBe(0);
    expect(existsSync(path.join(game, ".ohmygame", "share.json"))).toBe(false);
    await expect(client().run("unshare", {})).rejects.toMatchObject({ body: { code: "not_found", next: "omg share" } });
  });

  test("publish uploads this version and lists it; sharing again keeps it listed; unpublish keeps the link", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await expect(client().run("unpublish", {})).rejects.toMatchObject({ body: { code: "not_found", next: "omg share" } });
    await expect(client().run("publish", {})).rejects.toMatchObject({ confirm: { text: expect.stringMatching(/^Lists "Moon Hop" in OhMyGame's community as Pat Example: anyone can find it and play it there\. Uploads it first\.\n1 file, /) } });
    expect(seen).toEqual([]);
    const published = await client().run("publish", {}, { yes: true });
    expect(published.text).toBe(`Published "Moon Hop": https://ohmygame.example/g/game-1\nListed: anyone can find it in OhMyGame's community.`);
    expect(seen.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/games", "POST /v1/games/game-1/deployments", "PUT /v1/games/game-1/listing"]);
    expect(games.get("game-1")!.listed).toBe(true);

    expect((await client().run("share", {}, { yes: true })).text).toBe(`Shared a new version of "Moon Hop": https://ohmygame.example/g/game-1\nListed: anyone can find it in OhMyGame's community.`);
    await expect(client().run("unpublish", {})).rejects.toMatchObject({ confirm: { text: `Takes "Moon Hop" out of OhMyGame's community. https://ohmygame.example/g/game-1 keeps working for people who have it.` } });
    expect((await client().run("unpublish", {}, { yes: true })).text).toBe(`"Moon Hop" is out of the community. https://ohmygame.example/g/game-1 still works.\nUnlisted: only people with the link can find it.`);
    expect(games.get("game-1")!.listed).toBe(false);
    expect((await client().run("share", {}, { yes: true })).text).toContain("Unlisted: only people with the link can find it.");
  });

  test("signed out, a refused sign-in or no cloud set up each say what to do", async () => {
    write("index.html", "x");
    write("ohmygame.json", "{}");
    const account = JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"));
    writeFileSync(path.join(home, "account.json"), JSON.stringify({ ...account, accessToken: "stale" }));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { code: "auth_required", next: "omg login" } });
    rmSync(path.join(home, "account.json"));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    await expect(client().run("share", {})).rejects.toMatchObject({ body: { code: "auth_required", message: "Sharing needs you signed in to OhMyGame." } });
    delete process.env.OMG_CLOUD_URL;
    await expect(client().run("share", {})).rejects.toMatchObject({ body: { code: "unavailable", next: "omg config set cloud.url <url>" } });
  });
});
