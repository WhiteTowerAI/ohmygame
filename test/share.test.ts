// Packing a game to share: which files go, building first, the zip itself, and `omg share --dry-run`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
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

describe("omg share --dry-run", () => {
  test("lists the files and sizes that would upload, and uploads nothing", async () => {
    engine = await startEngine({ home, modules: [projectModule(), shareModule()] });
    const client = (cwd: string) => new EngineClient({ url: engine!.url, token: engine!.token, cwd });
    await client(home).run("project_new", { folder: "game" });
    write(".ohmygame/media/generated/boss.png", "x");
    write("assets/ship.png", "x");
    const { text, data } = await client(path.join(game, "assets")).run("share", { dryRun: true });
    expect(text).toMatch(/^3 files, [\d.]+ KB, from the game's folder:\n {2}assets\/ship\.png {2}1 B\n {2}game\.js {10}[\d.]+ KB\n {2}index\.html {7}[\d.]+ (KB|B)\nNothing was uploaded\.$/);
    expect((data as { files: { path: string }[] }).files.map((file) => file.path)).toEqual(["assets/ship.png", "game.js", "index.html"]);
    await expect(client(game).run("share", {})).rejects.toMatchObject({ body: { code: "unavailable" } });
  });
});
