// Packing a game to share: which files go, building first, the zip itself, and `omg share publish --dry-run`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { fakeAuth, fakeCloud, FAKE_USER, type FakeCloud, linkIfAllowed } from "./fakes.ts";
import { buildGame, gameContents, previewModule, projectModule, shareModule, startEngine, writePicture, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";
import { gameService, PRODUCTION_CLOUD, sharedManifest } from "../packages/engine/src/share/sdk.ts";

let home: string;
let game: string;
let engine: RunningEngine | undefined;

const write = (file: string, text: string | Buffer) => {
  mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
  writeFileSync(path.join(game, file), text);
};

interface ZipEntry {
  name: string;
  method: number;
  utf8: boolean;
  bytes: Buffer;
}

/** Reads every entry from a standard ZIP archive in pure TypeScript, checking headers, UTF-8 flag and CRC32. */
function readZipEntries(archive: Buffer): ZipEntry[] {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > archive.length) throw new Error("ZIP missing end of central directory");
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error("ZIP central directory corrupt");
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const packed = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLen = archive.readUInt16LE(offset + 28);
    const extraLen = archive.readUInt16LE(offset + 30);
    const commentLen = archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;
    if (archive.readUInt32LE(local) !== 0x04034b50) throw new Error(`ZIP local header corrupt for ${name}`);
    const localFlags = archive.readUInt16LE(local + 6);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const raw = archive.subarray(start, start + packed);
    const bytes = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : (() => { throw new Error(`Unsupported ZIP method ${method}`); })();
    if (bytes.length !== size || crc32(bytes) !== crc) throw new Error(`ZIP checksum mismatch for ${name}`);
    entries.push({ name, method, utf8: (flags & 0x0800) !== 0 && (localFlags & 0x0800) !== 0, bytes });
  }
  return entries;
}

const zipRead = (zip: string, entry: string) => {
  const found = readZipEntries(readFileSync(zip)).find((each) => each.name === entry);
  if (!found) throw new Error(`ZIP entry ${entry} not found`);
  return found.bytes;
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-share-")));
  game = path.join(home, "game");
  mkdirSync(game);
});

afterEach(async () => {
  await engine?.close();
  engine = undefined;
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
});

describe("what shares", () => {
  test("a static game shares its folder, without tools, history, OhMyGame's files or symlinks", async () => {
    for (const file of ["index.html", "game.js", "assets/ship.png", "levels/AGENTS.md"]) write(file, "x");
    for (const file of ["ohmygame.json", "AGENTS.md", "CLAUDE.md", "README.md", "DESIGN.md", "docs/design.md", "notes/gdd.md", ".ohmygame/media/generated/boss.png", ".ohmygame/playtests/a/1.png", ".git/HEAD", ".env", "node_modules/lib/index.js", "assets/.DS_Store"]) write(file, "x");
    write("ohmygame.json", JSON.stringify({ design: "notes/gdd.md" }));
    writeFileSync(path.join(home, "secret.txt"), "secret");
    linkIfAllowed(path.join(home, "secret.txt"), path.join(game, "leak.txt"));
    const contents = await gameContents(game);
    expect(contents.source).toBe("files");
    expect(contents.files.map((file) => file.path)).toEqual(["assets/ship.png", "game.js", "index.html", "levels/AGENTS.md"]);
    expect(contents.bytes).toBe(4);
  });

  test("excludes ohmygame.json, docs/, node_modules, and design document case-insensitively", async () => {
    write("index.html", "x");
    write("game.js", "x");
    write("Notes/GDD.md", "# GDD");
    write("DOCS/secret.txt", "doc");
    write("NODE_MODULES/pkg/index.js", "dep");
    write("README.MARKDOWN", "# Readme");
    const caseInsensitive = existsSync(path.join(game, "notes/gdd.md"));
    write("ohmygame.json", JSON.stringify({ design: caseInsensitive ? "notes/gdd.md" : "Notes/GDD.md" }));
    const contents = await gameContents(game);
    expect(contents.files.map((file) => file.path)).toEqual(["game.js", "index.html"]);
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

  test("a cancelled build stops with everything it started, before the cancel is reported", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
    write("build.js", `setTimeout(() => require("fs").writeFileSync("late.txt", ""), 1500);`);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 500);
    await expect(buildGame(game, cancel.signal)).rejects.toMatchObject({ code: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(path.join(game, "late.txt"))).toBe(false);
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
    const entries = readZipEntries(data);
    expect(entries.map((entry) => entry.name)).toEqual(["assets/ship.png", "assets/名字.txt", "index.html", "src/game.js"]);
    expect(entries.find((entry) => entry.name === "assets/名字.txt")?.utf8).toBe(true);
    expect(zipRead(zip, "src/game.js").toString("utf8")).toBe(script);
    expect(zipRead(zip, "assets/ship.png").equals(picture)).toBe(true);
    const methods = Object.fromEntries(entries.map((entry) => [entry.name, entry.method]));
    expect(methods["assets/ship.png"]).toBe(0);
    expect(methods["src/game.js"]).toBe(8);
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

describe("omg share publish", () => {
  let cloud: FakeCloud;
  const previous = { cloud: process.env.OMG_CLOUD_URL, auth: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY };

  beforeEach(async () => {
    cloud = await fakeCloud();
    process.env.OMG_CLOUD_URL = cloud.url;
    process.env.OMG_AUTH_URL = "http://auth.invalid";
    process.env.OMG_AUTH_KEY = "key";
    // Signed in, as `omg account login` leaves it.
    const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
    writeFileSync(path.join(home, "account.json"), JSON.stringify(account), { mode: 0o600 });
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
  });

  afterEach(async () => {
    await cloud.close();
    for (const [name, value] of [["OMG_CLOUD_URL", previous.cloud], ["OMG_AUTH_URL", previous.auth], ["OMG_AUTH_KEY", previous.key]] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  const client = (cwd = game) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
  const zipNames = (zip: Buffer) => readZipEntries(zip).map((entry) => entry.name);

  test("previews what would go, without building or the network; then shares it in the community and remembers the game", async () => {
    await client(home).run("project_new", { folder: "game" });
    write(".ohmygame/media/generated/boss.png", "x");
    write("assets/ship.png", "x");
    const preview = await client(path.join(game, "assets")).run("share", {}).catch((cause: unknown) => cause);
    expect(preview).toBeInstanceOf(ConfirmRequired);
    expect((preview as ConfirmRequired).confirm.text).toMatch(/^Shares "game" as Pat Example in OhMyGame's community: anyone can find it and play it\.\nNo cover: choose a picture in the project's assets, or playtest once \(omg play\)\.\n3 files, [\d.]+ KB, from the game's folder:\n {2}assets\/ship\.png {2}1 B\n {2}game\.js {10}[\d.]+ KB\n {2}index\.html {7}[\d.]+ (KB|B)$/);
    expect(cloud.seen).toEqual([]);

    const shared = await client().run("share", {}, { yes: true });
    expect(shared.text).toBe(`Shared "game" in OhMyGame's community: https://ohmygame.example/g/game-1`);
    expect(shared.links).toEqual(["https://ohmygame.example/g/game-1"]);
    // As OhMyGame's Publish: the first upload is listed; there are no unlisted shares.
    expect(cloud.seen.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/games", "POST /v1/games/game-1/deployments", "PUT /v1/games/game-1/listing"]);
    expect(cloud.games.get("game-1")!.listed).toBe(true);
    expect(cloud.seen[1]!.idempotencyKey).toMatch(/^deploy-game-1-[0-9a-f]{64}$/);
    expect(zipNames(cloud.games.get("game-1")!.deployments[0]!)).toEqual(["assets/ship.png", "game.js", "index.html"]);
    expect(JSON.parse(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ gameId: "game-1", publisherId: "user-1", url: "https://ohmygame.example/g/game-1" });
    expect(JSON.stringify(shared)).not.toContain("access-1");

    // A share.json this version can't read stops sharing (it would list the game again) and is left as it is.
    const state = readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8");
    const asked = cloud.seen.length;
    writeFileSync(path.join(game, ".ohmygame", "share.json"), '{"version":99}');
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { code: "conflict", message: expect.stringContaining("left as it is") } });
    expect(cloud.seen.length).toBe(asked);
    expect(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8")).toBe('{"version":99}');
    writeFileSync(path.join(game, ".ohmygame", "share.json"), state);

    // Again: a new version of the same game.
    write("assets/meteor.png", "y");
    await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringMatching(/^Shares a new version of "game" as Pat Example, at https:\/\/ohmygame\.example\/g\/game-1\./) } });
    // Taken out of the community on the website, it goes back with the new version.
    cloud.games.get("game-1")!.listed = false;
    expect((await client().run("share", {}, { yes: true })).text).toBe(`Shared a new version of "game" in OhMyGame's community: https://ohmygame.example/g/game-1`);
    expect(cloud.games.get("game-1")!.listed).toBe(true);
    expect(cloud.games.size).toBe(1);
    expect(zipNames(cloud.games.get("game-1")!.deployments[1]!)).toContain("assets/meteor.png");
  });

  test("a share takes a title and description, keeps them, and changes its page's name", async () => {
    await client(home).run("project_new", { folder: "game" });
    const first = await client().run("share", { title: "  Meteor Run ", description: "Dodge the rocks." }, { yes: true });
    expect(first.text).toBe(`Shared "Meteor Run" in OhMyGame's community: https://ohmygame.example/g/game-1`);
    expect(cloud.games.get("game-1")).toMatchObject({ title: "Meteor Run", description: "Dodge the rocks." });
    // The dialog's fields start from what was shared.
    const preview = (await client().run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
    expect(preview.confirm.data).toMatchObject({ title: "Meteor Run", description: "Dodge the rocks.", name: "game-1" });
    // A new title alone keeps the description: the cloud would clear one left out.
    await client().run("share", { title: "Meteor Run 2" }, { yes: true });
    expect(cloud.games.get("game-1")).toMatchObject({ title: "Meteor Run 2", description: "Dodge the rocks." });
    expect(cloud.seen.filter((request) => request.method === "PUT" && request.path === "/v1/games/game-1")).toHaveLength(1);

    // The page name: checked first, without changing anything, then changed; the old address still leads there.
    cloud.games.set("other", { id: "other", title: "Other", name: "taken-name", deployments: [] });
    await expect(client().run("share_name", { name: "taken-name" })).rejects.toMatchObject({ body: { code: "conflict", message: "Another game has this name." } });
    await expect(client().run("share_name", { name: "No!" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("3 to 32 lowercase letters") } });
    await expect(client().run("share_name", { name: "admin" })).rejects.toMatchObject({ body: { code: "invalid_input", message: "This name is reserved." } });
    await expect(client().run("share_name", { name: "admin" }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: "This name is reserved." } });
    const check = (await client().run("share_name", { name: "Meteor-Run" }).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
    expect(check.confirm).toMatchObject({ text: 'Moves "Meteor Run 2" to https://ohmygame.example/g/meteor-run; https://ohmygame.example/g/game-1 keeps leading to it until it is renamed again.', data: { name: "meteor-run", available: true } });
    expect(cloud.games.get("game-1")!.name).toBeUndefined();
    const renamed = await client().run("share_name", { name: "meteor-run" }, { yes: true });
    expect(renamed.text).toBe('"Meteor Run 2" is now at https://ohmygame.example/g/meteor-run');
    expect(JSON.parse(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ name: "meteor-run", url: "https://ohmygame.example/g/meteor-run" });
    expect((await client().run("share", {}, { yes: true })).text).toBe(`Shared a new version of "Meteor Run 2" in OhMyGame's community: https://ohmygame.example/g/meteor-run`);
  });

  test("the cover goes where the cloud looks for it, drawn as WebP", async () => {
    await client(home).run("project_new", { folder: "game" });
    mkdirSync(path.join(game, "assets"));
    await writePicture(path.join(game, "assets/cover.png"), { width: 2000, height: 1000, data: new Uint8Array(2000 * 1000 * 4).fill(200) });
    write("ohmygame.json", JSON.stringify({ type: "general", cover: "assets/cover.png" }));
    await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringContaining("\nCover: assets/cover.png\n"), data: { cover: "assets/cover.png" } } });
    expect((await client().run("share", {}, { yes: true })).data).toMatchObject({ cover: true });
    const zip = path.join(home, "cover.zip");
    writeFileSync(zip, cloud.games.get("game-1")!.deployments[0]!);
    expect(zipNames(readFileSync(zip))).toContain("__ohmygame/cover.webp");
    const cover = zipRead(zip, "__ohmygame/cover.webp");
    expect([cover.toString("latin1", 0, 4), cover.toString("latin1", 8, 12)]).toEqual(["RIFF", "WEBP"]);
    // Drawn no wider than a card needs: VP8 or VP8L, its width is in the header.
    const width = cover.toString("latin1", 12, 16) === "VP8L" ? (cover.readUInt16LE(21) & 0x3fff) + 1 : cover.toString("latin1", 12, 16) === "VP8 " ? cover.readUInt16LE(26) & 0x3fff : (cover.readUIntLE(24, 3) + 1);
    expect(width).toBe(1280);
    // A WebP goes as it is.
    write("art/cover.webp", cover);
    write("ohmygame.json", JSON.stringify({ type: "general", cover: "art/cover.webp" }));
    await client().run("share", {}, { yes: true });
    const again = path.join(home, "again.zip");
    writeFileSync(again, cloud.games.get("game-1")!.deployments[1]!);
    expect(zipRead(again, "__ohmygame/cover.webp").equals(cover)).toBe(true);
  }, 30_000);

  test("a game with a build script is built and shares its build; a game deleted elsewhere is made again", async () => {
    write("package.json", JSON.stringify({ scripts: { build: "node build.js" } }));
    write("build.js", `const fs = require("fs"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.html", "<title>Built Game</title>");`);
    write("ohmygame.json", "{}");
    await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringContaining("The game hasn't been built yet. Sharing runs `npm run build` first") } });
    expect((await client().run("share", {}, { yes: true })).text).toContain(`Shared "game" in OhMyGame's community: https://ohmygame.example/g/game-1`);
    expect(zipNames(cloud.games.get("game-1")!.deployments[0]!)).toEqual(["index.html"]);
    cloud.games.clear();
    expect((await client().run("share", {}, { yes: true })).text).toContain(`Shared "game" in OhMyGame's community: https://ohmygame.example/g/game-2`);
    expect(cloud.seen.filter((request) => request.method === "POST" && request.path === "/v1/games")).toHaveLength(2);
  });

  test("omg sdk setup adds the game SDK; sharing names the game and its service in the uploaded manifest only", async () => {
    await client(home).run("project_new", { folder: "game" });
    const setup = await client().run("sdk_setup", {});
    expect(setup.data).toMatchObject({ client: "ohmygame/client.js", guide: "ohmygame/AGENT_GUIDE.md", manifest: "manifest.json", madeManifest: true });
    expect(readFileSync(path.join(game, "ohmygame/client.js"), "utf8")).toContain("@ohmygame/game-sdk");
    // A local test service from elsewhere never ships.
    write("manifest.json", JSON.stringify({ name: "Moon", account: { issuer: "http://127.0.0.1:9" } }));
    process.env.OMG_GAMES_URL = "https://games.example.test";
    try {
      await client().run("share", {}, { yes: true });
    } finally {
      delete process.env.OMG_GAMES_URL;
    }
    expect(cloud.seen.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/games", "POST /v1/games/game-1/deployments", "PUT /v1/games/game-1/listing"]);
    const zip = path.join(home, "sdk.zip");
    writeFileSync(zip, cloud.games.get("game-1")!.deployments[0]!);
    expect(JSON.parse(zipRead(zip, "manifest.json").toString("utf8"))).toEqual({ name: "Moon", cloud: { serverUrl: "https://games.example.test/", gameId: "game-1" } });
    expect(JSON.parse(readFileSync(path.join(game, "manifest.json"), "utf8"))).toEqual({ name: "Moon", account: { issuer: "http://127.0.0.1:9" } });
    expect(zipNames(cloud.games.get("game-1")!.deployments[0]!)).toContain("ohmygame/client.js");
    // Set up again: the client is copied again, the manifest kept.
    expect((await client().run("sdk_setup", {})).data).toMatchObject({ madeManifest: false });
  });

  test("a multiplayer game's rooms are registered with the game service as the publisher, in the upload only", async () => {
    // A fake game service at games.example.test, behind the module's fetch.
    const registered: { path: string; auth: string | null; body: Record<string, unknown> }[] = [];
    let refuse = false;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== "games.example.test") return fetch(input, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      registered.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization"), body });
      if (refuse) return Response.json({ error: "This game isn't yours." }, { status: 403 });
      const gameId = url.pathname.split("/")[3]!;
      return Response.json({ enabled: true, protocolVersion: 1, authPolicy: "guest-or-account", serverUrl: "https://games.example.test", gameId, deploymentId: "d-gomoku-2", ...body }, { status: 201 });
    };
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule({ fetch: fetcher })] });
    await client(home).run("project_new", { folder: "game" });
    await client().run("multiplayer_setup", { rules: "gomoku" });
    const local = readFileSync(path.join(game, "manifest.json"), "utf8");
    // Without a game service for this cloud, nothing goes up.
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { code: "unavailable", message: expect.stringContaining("needs OhMyGame's game service") } });
    process.env.OMG_GAMES_URL = "https://games.example.test";
    try {
      await expect(client().run("share", {})).rejects.toMatchObject({ confirm: { text: expect.stringContaining("Rooms for up to 2 players go online with it, on OhMyGame's game service.") } });
      await client().run("share", {}, { yes: true });
      expect(registered).toEqual([{ path: "/v1/games/game-2/deployments", auth: "Bearer access-1", body: { mode: "turn-based", adapterId: "gomoku", maxClients: 2, roomPolicy: "invite-or-public", reconnectSeconds: 120 } }]);
      const zip = path.join(home, "rooms.zip");
      writeFileSync(zip, cloud.games.get("game-2")!.deployments[0]!);
      expect(JSON.parse(zipRead(zip, "manifest.json").toString("utf8")).multiplayer).toMatchObject({ serverUrl: "https://games.example.test", gameId: "game-2", deploymentId: "d-gomoku-2", adapterId: "gomoku" });
      expect(readFileSync(path.join(game, "manifest.json"), "utf8")).toBe(local);
      // A refusal stops the share and says why; the version isn't uploaded.
      refuse = true;
      await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { message: "OhMyGame's game service refused the game's rooms: This game isn't yours." } });
      expect(cloud.games.get("game-2")!.deployments).toHaveLength(1);
    } finally {
      delete process.env.OMG_GAMES_URL;
    }
  });

  test("the game service is OhMyGame's for OhMyGame's cloud, the setting otherwise, and only over HTTPS", () => {
    expect(gameService(undefined, "https://cloud.ohmygame.ai/")).toBe("https://games.ohmygame.ai/");
    expect(gameService(undefined, "https://cloud.example.test")).toBeUndefined();
    expect(gameService("http://games.example.test", "https://cloud.ohmygame.ai")).toBeUndefined();
  });

  test("sharedManifest includes hostOrigins for HTTPS clouds and embedding page origins", async () => {
    write("manifest.json", JSON.stringify({ name: "Moon" }));
    const prod = JSON.parse((await sharedManifest(game, { id: "g1", cloudUrl: PRODUCTION_CLOUD, gamesUrl: "https://games.ohmygame.ai/" }))!.toString("utf8"));
    expect(prod.account).toEqual({ issuer: PRODUCTION_CLOUD, hostOrigins: [PRODUCTION_CLOUD, "https://ohmygame.ai", "https://www.ohmygame.ai"] });
    const custom = JSON.parse((await sharedManifest(game, { id: "g1", cloudUrl: "https://api.example.test", pageUrl: "https://play.example.test/g/g1" }))!.toString("utf8"));
    expect(custom.account).toEqual({ issuer: "https://api.example.test", hostOrigins: ["https://api.example.test", "https://play.example.test"] });
  });

  test("republish does not mutate live metadata before artifact upload succeeds, and retries 401 on deploy and room registration", async () => {
    const auth = await fakeAuth();
    try {
      process.env.OMG_AUTH_URL = auth.url;
      // Start with an initial token that createGame accepts; registerDeployment and deploy each hit a 401 and rotate.
      const account = { version: 1, service: auth.url, accessToken: "initial-1", refreshToken: "refresh-0", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
      writeFileSync(path.join(home, "account.json"), JSON.stringify(account), { mode: 0o600 });
      let failDeploy = false;
      let rejectFirstDeploy401 = true;
      let rejectFirstRegister401 = true;
      const seenAuth: string[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const bearer = new Headers(init?.headers).get("authorization") ?? "";
        if (url.host === "games.example.test") {
          seenAuth.push(`register:${bearer}`);
          if (rejectFirstRegister401) {
            rejectFirstRegister401 = false;
            return Response.json({ error: "expired" }, { status: 401 });
          }
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          const gameId = url.pathname.split("/")[3]!;
          return Response.json({ enabled: true, protocolVersion: 1, authPolicy: "guest-or-account", serverUrl: "https://games.example.test", gameId, deploymentId: "d-gomoku-2", ...body }, { status: 201 });
        }
        if (url.pathname.endsWith("/deployments") && init?.method === "POST") {
          if (failDeploy) return Response.json({ error: { message: "upload broke" } }, { status: 500 });
          seenAuth.push(`deploy:${bearer}`);
          if (rejectFirstDeploy401) {
            rejectFirstDeploy401 = false;
            return Response.json({ error: { message: "expired" } }, { status: 401 });
          }
          const headers = new Headers(init.headers);
          headers.set("authorization", "Bearer access-1");
          return fetch(input, { ...init, headers });
        }
        if (url.origin === cloud.url && bearer.startsWith("Bearer ")) {
          const headers = new Headers(init?.headers);
          headers.set("authorization", "Bearer access-1");
          return fetch(input, { ...init, headers });
        }
        return fetch(input, init);
      };
      await engine!.close();
      engine = await startEngine({ home, modules: [projectModule(), shareModule({ fetch: fetcher })] });
      await client(home).run("project_new", { folder: "game" });
      await client().run("multiplayer_setup", { rules: "gomoku" });
      process.env.OMG_GAMES_URL = "https://games.example.test";
      try {
        await client().run("share", { title: "Original Title" }, { yes: true });
        expect(seenAuth).toEqual(["register:Bearer access-1", "register:Bearer access-2", "deploy:Bearer access-2", "deploy:Bearer access-3"]);
        expect(cloud.games.get("game-1")!.title).toBe("Original Title");
        // Failing deployment must not update the live title first.
        failDeploy = true;
        await expect(client().run("share", { title: "Broken New Title" }, { yes: true })).rejects.toMatchObject({ body: { message: "upload broke" } });
        expect(cloud.games.get("game-1")!.title).toBe("Original Title");
        expect(cloud.seen.filter((request) => request.method === "PUT" && request.path === "/v1/games/game-1")).toHaveLength(0);
      } finally {
        delete process.env.OMG_GAMES_URL;
      }
    } finally {
      await auth.close();
    }
  });

  test("community_creator includes local project path for own games, and public community reads fall back to anonymous when auth fails", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    const creator = await client(home).run("community_creator", { id: FAKE_USER.id });
    expect((creator.data as { games: { id: string; project?: string }[] }).games[0]).toMatchObject({ id: "game-1", project: game });

    // Network errors on a signed-in public read must not trigger a duplicate anonymous request.
    let attempts = 0;
    const failingFetch: typeof fetch = async () => {
      attempts++;
      throw new TypeError("network down");
    };
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule({ fetch: failingFetch })] });
    await expect(client().run("community", {})).rejects.toMatchObject({ body: { code: "unavailable", retryable: true } });
    expect(attempts).toBe(1);

    // Expired token with unreachable auth service: public community read falls back to anonymous instead of hard-failing.
    cloud.others.push({ id: "game-99", title: "Public Hop", author: "Sam", views: 5, likes: 1 });
    const account = JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"));
    writeFileSync(path.join(home, "account.json"), JSON.stringify({ ...account, accessToken: "stale", expiresAt: Math.floor(Date.now() / 1000) - 60 }));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    const listed = await client().run("community", {});
    expect(listed.text).toContain("Public Hop  by Sam");
    expect(cloud.seen.at(-1)).toEqual({ method: "GET", path: "/v1/community/games" });
  });

  test("unshare deletes the game from the cloud and forgets it here", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    await expect(client().run("unshare", {})).rejects.toMatchObject({ confirm: { text: `Deletes "Moon Hop" from OhMyGame: https://ohmygame.example/g/game-1 stops working.` } });
    expect((await client().run("unshare", {}, { yes: true })).text).toBe(`Deleted "Moon Hop". https://ohmygame.example/g/game-1 no longer works.`);
    expect(cloud.games.size).toBe(0);
    expect(existsSync(path.join(game, ".ohmygame", "share.json"))).toBe(false);
    await expect(client().run("unshare", {})).rejects.toMatchObject({ body: { code: "not_found", next: "omg share publish" } });
  });

  test("omg share list lists the account's games with their projects here; unshare --game takes one down from anywhere", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    // One shared from another computer.
    cloud.games.set("game-9", { id: "game-9", title: "Elsewhere", deployments: [Buffer.from("x")], listed: true, updatedAt: "2026-01-01T00:00:00.000Z" });
    const listed = await client(home).run("shares", {});
    expect(listed.data).toEqual({
      shares: [
        { id: "game-1", title: "Moon Hop", url: "https://ohmygame.example/g/game-1", listed: true, updatedAt: expect.any(String), project: game },
        { id: "game-9", title: "Elsewhere", url: "https://ohmygame.example/g/game-9", listed: true, updatedAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    expect(listed.text).toBe(`game-1  Moon Hop  listed  https://ohmygame.example/g/game-1  game\ngame-9  Elsewhere  listed  https://ohmygame.example/g/game-9  (not from a project here)`);

    await expect(client(home).run("unshare", { game: "game-9" })).rejects.toMatchObject({ confirm: { text: `Deletes "Elsewhere" from OhMyGame: https://ohmygame.example/g/game-9 stops working.` } });
    await client(home).run("unshare", { game: "game-9" }, { yes: true });
    // The project's own game, from outside it: its folder forgets it too.
    expect((await client(home).run("unshare", { game: "game-1" }, { yes: true })).text).toBe(`Deleted "Moon Hop". https://ohmygame.example/g/game-1 no longer works.`);
    expect(existsSync(path.join(game, ".ohmygame", "share.json"))).toBe(false);
    expect(cloud.games.size).toBe(0);
    await expect(client(home).run("unshare", { game: "game-1" })).rejects.toMatchObject({ body: { code: "not_found", next: "omg share list" } });
    expect((await client(home).run("shares", {})).text).toBe("You haven't shared a game yet. `omg share publish` in a project shares it.");
  });

  test("omg share publish --game and omg share rename --game update an existing cloud game without local share.json and transfer local ownership", async () => {
    await client(home).run("project_new", { folder: "game" });
    const replacement = path.join(home, "replacement");
    await client(home).run("project_new", { folder: "replacement" });
    writeFileSync(path.join(replacement, "index.html"), "<title>Fresh Build</title>");

    // A cloud game created elsewhere (no local share.json): preview and update via --game, preserving its title/description unless overridden.
    cloud.games.set("game-9", { id: "game-9", title: "Elsewhere", description: "Made on another laptop.", name: "elsewhere", deployments: [Buffer.from("old")], listed: true, updatedAt: "2026-01-01T00:00:00.000Z" });
    await expect(client(replacement).run("share", { game: "game-missing" })).rejects.toMatchObject({ body: { code: "not_found", next: "omg share list" } });
    await expect(client(replacement).run("share", { game: "game-missing" }, { yes: true })).rejects.toMatchObject({ body: { code: "not_found", next: "omg share list" } });
    const preview = (await client(replacement).run("share", { game: "game-9" }).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
    expect(preview.confirm.text).toMatch(/^Shares a new version of "Elsewhere" as Pat Example, at https:\/\/ohmygame\.example\/g\/elsewhere\./);
    expect(preview.confirm.data).toMatchObject({ gameId: "game-9", title: "Elsewhere", description: "Made on another laptop.", name: "elsewhere", url: "https://ohmygame.example/g/elsewhere" });

    // Rename by --game works from anywhere without a local project.
    await expect(client(home).run("share_name", { name: "elsewhere-v2", game: "game-9" })).rejects.toMatchObject({ confirm: { text: 'Moves "Elsewhere" to https://ohmygame.example/g/elsewhere-v2; https://ohmygame.example/g/elsewhere keeps leading to it until it is renamed again.' } });
    expect((await client(home).run("share_name", { name: "elsewhere-v2", game: "game-9" }, { yes: true })).text).toBe('"Elsewhere" is now at https://ohmygame.example/g/elsewhere-v2');

    // Publishing with --game updates that game and writes .ohmygame/share.json so subsequent publishes need no --game.
    const updated = await client(replacement).run("share", { game: "game-9" }, { yes: true });
    expect(updated.text).toBe('Shared a new version of "Elsewhere" in OhMyGame\'s community: https://ohmygame.example/g/elsewhere-v2');
    expect(cloud.games.get("game-9")!.deployments).toHaveLength(2);
    expect(cloud.games.get("game-9")).toMatchObject({ title: "Elsewhere", description: "Made on another laptop." });
    expect(JSON.parse(readFileSync(path.join(replacement, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ gameId: "game-9", name: "elsewhere-v2", url: "https://ohmygame.example/g/elsewhere-v2" });

    // Taking over a game currently linked to another local project unlinks the old project so `share list` points to the new one.
    await client(game).run("share", { game: "game-9", title: "Elsewhere Reborn" }, { yes: true });
    expect(existsSync(path.join(replacement, ".ohmygame", "share.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ gameId: "game-9", title: "Elsewhere Reborn", description: "Made on another laptop." });
    expect(((await client(home).run("shares", {})).data as { shares: { id: string; project?: string }[] }).shares).toEqual([expect.objectContaining({ id: "game-9", project: game })]);

    // Renaming by --game from outside also updates the linked project's share.json.
    await client(home).run("share_name", { name: "elsewhere-v3", game: "game-9" }, { yes: true });
    expect(JSON.parse(readFileSync(path.join(game, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ name: "elsewhere-v3", url: "https://ohmygame.example/g/elsewhere-v3" });
  });

  test("a game the cloud won't list goes again, so no share stays unlisted", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    cloud.refuseListing = "This title isn't allowed.";
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("This title isn't allowed.") } });
    expect(cloud.seen.map((request) => `${request.method} ${request.path}`)).toEqual(["POST /v1/games", "POST /v1/games/game-1/deployments", "PUT /v1/games/game-1/listing", "DELETE /v1/games/game-1"]);
    expect(cloud.games.size).toBe(0);
    expect(existsSync(path.join(game, ".ohmygame", "share.json"))).toBe(false);
    delete cloud.refuseListing;
    await client().run("share", {}, { yes: true });
    expect([...cloud.games.values()].map((each) => each.listed)).toEqual([true]);
  });

  test("omg community lists the community's games with their makers, views and likes, signed in or not", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    expect((await client().run("community", {})).text).toBe("No games in the community yet. `omg share publish` in a project puts yours there.");
    await client().run("share", {}, { yes: true });
    cloud.others.push({ id: "game-42", title: "Slime Hop", author: "Sam", views: 1200, likes: 31, cover: Buffer.from("png") });
    const listed = await client().run("community", {});
    expect(listed.text).toBe("Moon Hop  by Pat Example  0 views, 0 likes  https://ohmygame.example/g/game-1\nSlime Hop  by Sam  1200 views, 31 likes  https://ohmygame.example/g/game-42");
    expect((listed.data as { games: unknown[] }).games[1]).toEqual({ id: "game-42", title: "Slime Hop", author: "Sam", authorId: "author-0", url: "https://ohmygame.example/g/game-42", playUrl: `${cloud.url}/play/game-42/`, coverUrl: `${cloud.url}/covers/game-42.png`, views: 1200, likes: 31, comments: 0, publishedAt: expect.any(String), firstListedAt: expect.any(String), description: "Slime Hop, a game by Sam" });
    expect(cloud.seen.at(-1)).toEqual({ method: "GET", path: "/v1/community/games", signedIn: true });
    // Repeated reads and smaller-limit reads reuse the engine cache without hitting the cloud again.
    const hitsAfterList = cloud.seen.filter((each) => each.path === "/v1/community/games").length;
    expect(((await client().run("community", { limit: 1 })).data as { games: unknown[] }).games).toHaveLength(1);
    expect(cloud.seen.filter((each) => each.path === "/v1/community/games")).toHaveLength(hitsAfterList);
    // `refresh: true` bypasses the cache; mutating calls like `community_like` invalidate it.
    await client().run("community", { refresh: true });
    expect(cloud.seen.filter((each) => each.path === "/v1/community/games")).toHaveLength(hitsAfterList + 1);
    await client().run("community_like", { id: "game-42" });
    await client().run("community", { limit: 2 });
    expect(cloud.seen.filter((each) => each.path === "/v1/community/games")).toHaveLength(hitsAfterList + 2);
    // Signed out, it still lists them, asking without a sign-in.
    rmSync(path.join(home, "account.json"));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    expect((await client().run("community", {})).text).toContain("Slime Hop  by Sam");
    expect(cloud.seen.at(-1)).toEqual({ method: "GET", path: "/v1/community/games" });
  });

  test("signed out, a refused sign-in or no cloud set up each say what to do", async () => {
    write("index.html", "x");
    write("ohmygame.json", "{}");
    const account = JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"));
    writeFileSync(path.join(home, "account.json"), JSON.stringify({ ...account, accessToken: "stale" }));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({ body: { code: "auth_required", next: "omg account login" } });
    rmSync(path.join(home, "account.json"));
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    await expect(client().run("share", {})).rejects.toMatchObject({ body: { code: "auth_required", message: "Sharing needs you signed in to OhMyGame." } });
    delete process.env.OMG_CLOUD_URL;
    await expect(client().run("share", {})).rejects.toMatchObject({ body: { code: "unavailable", next: "omg config set cloud.url <url>" } });
  });
});

describe("omg multiplayer", () => {
  beforeEach(async () => {
    engine = await startEngine({ home, modules: [projectModule(), shareModule(), previewModule()] });
    await client(home).run("project_new", { folder: "game" });
  });
  const client = (cwd = game) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
  const manifest = () => JSON.parse(readFileSync(path.join(game, "manifest.json"), "utf8")) as { multiplayer: Record<string, unknown> };
  const turnRules = `import { defineGame } from "../ohmygame/define-game.js";
import { LIMIT } from "./limit";
export default defineGame({
  players: { min: 2, max: 3 },
  setup: () => ({ remaining: LIMIT }),
  moves: { take: (G, ctx, { count }) => { if (count < 1 || count > 3) throw new Error("Take 1 to 3."); G.remaining -= count; } },
});
`;

  test("setup writes the SDK, the room client and the deployment for built-in rules, owner rooms and the game's own", async () => {
    const gomoku = await client().run("multiplayer_setup", { rules: "gomoku" });
    expect(gomoku.text).toContain("Set up turn-based rooms for 2 players (invite or public): the gomoku rules run on the game service.");
    for (const file of ["client.js", "multiplayer.js", "AGENT_GUIDE.md", "define-game.js", "testing.js", "testing.d.ts"]) expect(existsSync(path.join(game, "ohmygame", file))).toBe(true);
    expect(manifest().multiplayer).toMatchObject({ mode: "turn-based", adapterId: "gomoku", deploymentId: "local-gomoku-2p-v1", maxClients: 2, serverUrl: "http://127.0.0.1:43139", gameId: expect.stringMatching(/^local-/) });
    expect((await client().run("multiplayer_setup", { rules: "roam" })).data).toMatchObject({ multiplayer: { roomPolicy: "drop-in", deploymentId: "local-roam-4p-dropin-v1", reconnectSeconds: 15 } });
    expect((await client().run("multiplayer_setup", { rules: "owner", players: 3, tick: 50 })).data).toMatchObject({ multiplayer: { adapterId: "owner", tickMs: 50, deploymentId: "local-owner-50ms-3p-v1" } });
    await expect(client().run("multiplayer_setup", { rules: "gomoku", dropIn: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("Drop-in rooms need realtime rules") } });
    await expect(client().run("multiplayer_setup", { rules: "gomoku", players: 4 })).rejects.toMatchObject({ body: { message: "gomoku rooms hold exactly 2 players." } });
    // The game's own rules: read in a worker (TypeScript's ./x import finds x.ts), turn-based ones run on the host.
    await expect(client().run("multiplayer_setup", { rules: "custom" })).rejects.toMatchObject({ body: { message: expect.stringContaining("Write server/rules.js first") } });
    write("server/rules.ts", turnRules);
    write("server/limit.ts", "export const LIMIT: number = 21;\n");
    await expect(client().run("multiplayer_setup", { rules: "custom" })).rejects.toMatchObject({ body: { message: expect.stringContaining("This game has no build step") } });
    rmSync(path.join(game, "server/rules.ts"));
    write("server/rules.js", turnRules);
    expect((await client().run("multiplayer_setup", { rules: "custom" })).data).toMatchObject({ rules: "server/rules.js", multiplayer: { adapterId: "host", mode: "turn-based", maxClients: 3, deploymentId: "local-host-turn-based-3p-v1" } });
    write("server/rules.js", `import { defineRealtimeGame } from "@ohmygame/game-sdk/game";\nexport default defineRealtimeGame({ players: { min: 2, max: 8 }, tickMs: 40, setup: () => ({}), input: () => {}, tick: () => {} });\n`);
    expect((await client().run("multiplayer_setup", { rules: "custom" })).data).toMatchObject({ multiplayer: { adapterId: "lockstep", mode: "realtime", tickMs: 40, deploymentId: "local-lockstep-40ms-4p-v1" } });
    write("server/rules.js", "export default { players: {} };\n");
    await expect(client().run("multiplayer_setup", { rules: "custom" })).rejects.toMatchObject({ body: { message: expect.stringContaining("The rules file must export default defineGame") } });
    write("server/rules.js", "while (true) {}\n");
    const started = Date.now();
    await expect(client().run("multiplayer_setup", { rules: "custom" })).rejects.toMatchObject({ body: { message: expect.stringContaining("took longer than 10 seconds") } });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  test("omg multiplayer test runs the rules' tests and fails with the failures", async () => {
    await expect(client().run("multiplayer_test", {})).rejects.toMatchObject({ body: { message: expect.stringContaining("Write server/rules.test.ts first") } });
    write("server/rules.js", turnRules);
    write("server/limit.js", "export const LIMIT = 21;\n");
    await client().run("multiplayer_setup", { rules: "custom" });
    const tests = (broken: boolean) => `import assert from "node:assert";
import { test, simulateRoom } from "../ohmygame/testing.js";
import rules from "./rules.js";
test("take works", () => { simulateRoom(rules, { players: ["a", "b"] }).start().move("a", "take", { count: 2 }); });
test("too many is refused", () => { const room = simulateRoom(rules, { players: ["a", "b"] }).start(); assert.throws(() => room.move("a", "take", { count: 9 }), /Take 1 to 3/); });
${broken ? 'test("broken", () => assert.equal(1, 2));' : ""}
`;
    write("server/rules.test.ts", tests(false));
    expect((await client().run("multiplayer_test", {})).text).toBe("server/rules.test.ts: 2 passed, 0 failed.\nok - take works\nok - too many is refused");
    write("server/rules.test.ts", tests(true));
    await expect(client().run("multiplayer_test", {})).rejects.toMatchObject({ body: { message: expect.stringContaining("2 passed, 1 failed.") } });
  }, 30_000);

  test("the preview registers the deployment with the local service and serves its address", async () => {
    await client().run("multiplayer_setup", { rules: "arena" });
    const url = (await client().run("preview", {})).text;
    const served = (await (await fetch(new URL("manifest.json", url))).json()) as { multiplayer: { serverUrl: string; gameId: string; deploymentId: string }; cloud: { serverUrl: string } };
    expect(served.multiplayer).toMatchObject({ serverUrl: served.cloud.serverUrl.slice(0, -1), gameId: manifest().multiplayer.gameId, deploymentId: "local-arena-4p-v1" });
    const rooms = (deploymentId: string) => fetch(new URL(`v1/games/${served.multiplayer.gameId}/rooms?deploymentId=${deploymentId}`, served.cloud.serverUrl));
    expect((await rooms("local-arena-4p-v1")).status).toBe(200);
    expect((await rooms("local-gomoku-2p-v1")).status).toBe(404);
  });
});
