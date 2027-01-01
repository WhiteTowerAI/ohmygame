// Packing a game to share: which files go, building first, the zip itself, and `omg share publish --dry-run`.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { CHAT_HEADER, CWD_HEADER } from "../packages/protocol/src/index.ts";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { fakeAuth, fakeCloud, FAKE_USER, type FakeCloud, linkIfAllowed } from "./fakes.ts";
import { buildGame, gameContents, previewModule, projectModule, shareModule, startEngine, writePicture, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";
import { unzipFile } from "../packages/engine/src/core/zip.ts";
import { archiveCacheDir, projectArchiveFiles } from "../packages/engine/src/project/archive.ts";
import { coverWebp } from "../packages/engine/src/share/cover.ts";
import { stripImageMetadata } from "../packages/engine/src/share/media.ts";
import { buildEnv, createBuildOutputBuffer, PENDING_INSTALL_MARKER, resolvePackageManager, validateArchivePaths } from "../packages/engine/src/share/pack.ts";
import { ensurePlayable } from "../packages/engine/src/project/web.ts";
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

    // Build failures disable terminal color via env, strip ANSI/VT escape sequences and control chars, and redact secrets.
    const previousForceColor = process.env.FORCE_COLOR;
    const previousCliColorForce = process.env.CLICOLOR_FORCE;
    process.env.FORCE_COLOR = "1";
    process.env.CLICOLOR_FORCE = "1";
    try {
      write(
        "build.js",
        `console.error("NO_COLOR=" + process.env.NO_COLOR + " FORCE_COLOR=" + String(process.env.FORCE_COLOR) + " CLICOLOR_FORCE=" + String(process.env.CLICOLOR_FORCE));
console.error("Cannot find module './missing.js'");
console.error("\\x1b[31m✗\\x1b[39m Build failed in 7ms");
console.error("Bearer super_secret_token_123456 sk-ant-\\x00hidden_secret_987654");
process.exit(1);`,
      );
      let failure: { code?: string; message?: string } | undefined;
      try {
        await buildGame(game, new AbortController().signal);
      } catch (cause) {
        failure = cause as { code?: string; message?: string };
      }
      expect(failure).toMatchObject({
        code: "failed",
        message: expect.stringMatching(/^npm run build failed:\n[\s\S]*Cannot find module '\.\/missing\.js'/),
      });
      expect(failure?.message).toContain("NO_COLOR=1 FORCE_COLOR=undefined CLICOLOR_FORCE=undefined");
      expect(failure?.message).toContain("✗ Build failed in 7ms");
      expect(failure?.message).not.toContain("\u001b");
      expect(failure?.message).not.toMatch(/\[(?:31|39)m/);
      expect(failure?.message).not.toContain("super_secret_token_123456");
      expect(failure?.message).not.toContain("hidden_secret_987654");
      expect(failure?.message).toContain("Bearer [redacted] [redacted]");
    } finally {
      if (previousForceColor === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = previousForceColor;
      if (previousCliColorForce === undefined) delete process.env.CLICOLOR_FORCE;
      else process.env.CLICOLOR_FORCE = previousCliColorForce;
    }
  });

  test("buildEnv deduplicates Windows color variables and build output buffer sanitizes chunk boundaries safely", () => {
    const posixEnv = buildEnv({ PATH: "/bin", FORCE_COLOR: "1", CLICOLOR_FORCE: "1", NO_COLOR: "0" }, "linux");
    expect(posixEnv.FORCE_COLOR).toBeUndefined();
    expect(posixEnv.CLICOLOR_FORCE).toBeUndefined();
    expect(posixEnv.NO_COLOR).toBe("1");
    expect(posixEnv.CI).toBe("1");
    expect(posixEnv.BROWSER).toBe("none");

    const winEnv = buildEnv(
      { Path: "C:\\Windows", force_color: "1", CliColor_Force: "1", no_color: "0", ci: "0", browser: "chrome" },
      "win32",
    );
    expect(Object.keys(winEnv).filter((key) => key.toUpperCase() === "FORCE_COLOR")).toEqual([]);
    expect(Object.keys(winEnv).filter((key) => key.toUpperCase() === "CLICOLOR_FORCE")).toEqual([]);
    expect(Object.keys(winEnv).filter((key) => key.toUpperCase() === "NO_COLOR")).toEqual(["NO_COLOR"]);
    expect(Object.keys(winEnv).filter((key) => key.toUpperCase() === "CI")).toEqual(["CI"]);
    expect(Object.keys(winEnv).filter((key) => key.toUpperCase() === "BROWSER")).toEqual(["BROWSER"]);
    expect(winEnv).toMatchObject({ Path: "C:\\Windows", NO_COLOR: "1", CI: "1", BROWSER: "none" });

    // Empty output produces an empty formatted tail.
    expect(createBuildOutputBuffer().format(30)).toBe("");

    // Control-char and ANSI-split secrets, chunk-split UTF-8 & CRLF, unclosed OSC at EOL, spinner floods, and EOF CSI.
    const buf = createBuildOutputBuffer();
    const mark = Buffer.from("✗", "utf8");
    buf.push("stderr", Buffer.concat([Buffer.from("err "), mark.subarray(0, 2)]));
    buf.push("stderr", Buffer.concat([mark.subarray(2), Buffer.from(" Bearer \u001b[31msplit_token_123456\u001b[0m\r")]));
    buf.push("stderr", Buffer.from("\nsk-ant-\u0000obfuscated_secret_999\nout\u001b]0;title\n"));
    buf.push("stdout", Buffer.from("\r   \r   \r".repeat(100)));
    buf.push("stderr", Buffer.from("tail line\u001b[3"));
    const formatted = buf.format(10);
    expect(formatted).toBe("err ✗ Bearer [redacted]\n[redacted]\nout\n\ntail line");

    // Cross-stream chronology: an older unterminated stdout chunk (even followed by control-only ANSI) never reverses behind newer stderr failures.
    const chrono = createBuildOutputBuffer();
    chrono.push("stdout", Buffer.from("old"));
    chrono.push("stderr", Buffer.from("new\n"));
    chrono.push("stdout", Buffer.from("\u001b[0m"));
    expect(chrono.format(10)).toBe("old\nnew");
    const chronoFlood = createBuildOutputBuffer();
    chronoFlood.push("stdout", Buffer.from("stale stdout"));
    chronoFlood.push("stderr", Buffer.from(Array.from({ length: 70 }, (_, i) => `err-${i}`).join("\n") + "\n"));
    expect(chronoFlood.format(3)).toBe("err-67\nerr-68\nerr-69");

    // Pathological >64 KB single-line bursts fold without leaking split Bearer/URL continuations or breaking split CRLF.
    const huge = createBuildOutputBuffer();
    huge.push("stdout", Buffer.from(`${"a".repeat(65_000)} Bearer abcdef`));
    huge.push("stdout", Buffer.from("ghijkl\r"));
    huge.push("stdout", Buffer.from("\nend\n"));
    const hugeOut = huge.format(10);
    expect(hugeOut.length).toBeLessThanOrEqual(4_000);
    expect(hugeOut).not.toContain("abcdef");
    expect(hugeOut).not.toContain("ghijkl");
    expect(hugeOut).toMatch(/Bearer \[redacted\]\nend$/);

    const hugeToken = createBuildOutputBuffer();
    hugeToken.push("stderr", Buffer.from(`Bearer ${"x".repeat(65_000)}`));
    hugeToken.push("stderr", Buffer.from("hijkl done\n"));
    expect(hugeToken.format(10)).toBe("Bearer [redacted] done");

    const hugeUrl = createBuildOutputBuffer();
    hugeUrl.push("stderr", Buffer.from(`https://user:${"x".repeat(65_000)}`));
    hugeUrl.push("stderr", Buffer.from("hijkl@proxy.local\n"));
    expect(hugeUrl.format(10)).toBe("https://user:[redacted]@proxy.local");

    // Oversized >256-byte OSC stays discarded across chunks until BEL, and odd-offset emoji slicing avoids low surrogates.
    const oscBuf = createBuildOutputBuffer();
    oscBuf.push("stderr", Buffer.from(`before\u001b]0;${"x".repeat(65_000)}`));
    oscBuf.push("stderr", Buffer.from("still_hidden\u0007after\n"));
    expect(oscBuf.format(10)).toBe("beforeafter");

    const surrogateBuf = createBuildOutputBuffer();
    surrogateBuf.push("stderr", Buffer.from(`${"😀".repeat(2_500)}a\n`));
    const surrogateOut = surrogateBuf.format(10);
    expect(surrogateOut).toBe(`${"😀".repeat(1_999)}a`);
    expect(surrogateOut.charCodeAt(0) >= 0xdc00 && surrogateOut.charCodeAt(0) <= 0xdfff).toBe(false);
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

  test("honors packageManager ahead of lockfiles, finds nested workspace lockfiles up to git root, and reports accurate missing package manager hints", async () => {
    write("package.json", JSON.stringify({ packageManager: "pnpm@9.15.0+sha512.abc", scripts: { build: "vite build" } }));
    write("package-lock.json", "{}");
    expect((await resolvePackageManager(game)).manager).toBe("pnpm");
    expect((await gameContents(game)).build).toBe("pnpm run build");

    write("package.json", JSON.stringify({ packageManager: "yarn@4.5.0", scripts: { build: "vite build" } }));
    write("bun.lock", "");
    expect((await resolvePackageManager(game)).manager).toBe("yarn");

    // Nested package inside a workspace inherits workspace manager and installDir.
    const ws = path.join(home, "monorepo");
    const nested = path.join(ws, "games", "pong");
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(ws, "pnpm-workspace.yaml"), "packages:\n  - games/*\n");
    writeFileSync(path.join(ws, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(path.join(nested, "package.json"), JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^8" } }));
    expect(await resolvePackageManager(nested)).toEqual({ manager: "pnpm", installDir: ws, workspaceRoot: ws });
    expect((await gameContents(nested)).build).toBe("pnpm run build");
    // Hoisted workspace dependency satisfies direct dependency check without reinstalling.
    mkdirSync(path.join(ws, "node_modules", "vite"), { recursive: true });
    writeFileSync(path.join(ws, "node_modules", "vite", "package.json"), "{}");
    // A nested standalone git repo does not inherit an outer folder's lockfile.
    const isolated = path.join(ws, "vendor", "standalone");
    mkdirSync(path.join(isolated, ".git"), { recursive: true });
    writeFileSync(path.join(isolated, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
    expect(await resolvePackageManager(isolated)).toEqual({ manager: "npm", installDir: isolated, workspaceRoot: isolated });

    // Missing pnpm/yarn/bun reports the actual package manager and hint instead of naming npm.
    const emptyBin = path.join(home, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const savedPath = process.env.PATH;
    const savedProbe = process.env.OMG_PATH_PROBE;
    process.env.PATH = emptyBin;
    process.env.OMG_PATH_PROBE = "1";
    try {
      for (const [manager, expectedHint] of [
        ["pnpm", "pnpm.io/installation"],
        ["yarn", "yarnpkg.com"],
        ["bun", "bun.sh"],
      ] as const) {
        write("package.json", JSON.stringify({ packageManager: `${manager}@1.0.0`, scripts: { build: "vite build" } }));
        await expect(buildGame(game, new AbortController().signal)).rejects.toMatchObject({
          code: "unavailable",
          message: expect.stringMatching(new RegExp(`This game uses ${manager}[\\s\\S]*${expectedHint}`)),
        });
        await expect(buildGame(game, new AbortController().signal)).rejects.not.toMatchObject({
          message: expect.stringContaining("nodejs.org"),
        });
      }
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedProbe === undefined) delete process.env.OMG_PATH_PROBE;
      else process.env.OMG_PATH_PROBE = savedProbe;
    }
  });

  test("detects pending markers and missing scoped direct dependencies before building, and clears the marker after install", async () => {
    const bin = path.join(home, "fake-bin");
    mkdirSync(bin, { recursive: true });
    const logFile = path.join(home, "pnpm.log");
    const scriptFile = path.join(bin, "fake-pnpm.mjs");
    writeFileSync(
      scriptFile,
      `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), args, hadModules: existsSync("node_modules") }) + "\\n");
if (args[0] === "install") {
  if (process.env.FAKE_PNPM_FAIL_INSTALL === "1") process.exit(1);
  mkdirSync(path.join("node_modules", "@pixi", "core"), { recursive: true });
  writeFileSync(path.join("node_modules", "@pixi", "core", "package.json"), "{}");
  mkdirSync(path.join("node_modules", "vite"), { recursive: true });
  writeFileSync(path.join("node_modules", "vite", "package.json"), "{}");
} else if (args[0] === "run" && args[1] === "build") {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/index.html", "<h1>ok</h1>");
}
`,
    );
    if (process.platform === "win32") {
      writeFileSync(path.join(bin, "pnpm.cmd"), `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`);
    } else {
      const shim = path.join(bin, "pnpm");
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`);
      chmodSync(shim, 0o755);
    }

    write(
      "package.json",
      JSON.stringify({
        packageManager: "pnpm@9.15.0",
        scripts: { build: "vite build" },
        dependencies: { "@pixi/core": "^8.0.0" },
        devDependencies: { vite: "^6.0.0" },
      }),
    );
    // Partial node_modules missing scoped @pixi/core must still trigger install.
    write("node_modules/vite/package.json", "{}");
    await expect(buildGame(game, new AbortController().signal)).rejects.toMatchObject({ code: "invalid_input", next: "pnpm install" });

    const savedPath = process.env.PATH;
    const savedFail = process.env.FAKE_PNPM_FAIL_INSTALL;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
    try {
      // Failed install leaves the pending marker on disk so the next run recovers cleanly.
      process.env.FAKE_PNPM_FAIL_INSTALL = "1";
      await expect(buildGame(game, new AbortController().signal, { install: true })).rejects.toMatchObject({ code: "failed" });
      expect(existsSync(path.join(game, ".ohmygame", PENDING_INSTALL_MARKER))).toBe(true);

      // Recovery wipes stale node_modules, installs cleanly, removes the pending marker, and builds.
      delete process.env.FAKE_PNPM_FAIL_INSTALL;
      write("node_modules/stale.txt", "corrupt");
      await buildGame(game, new AbortController().signal, { install: true });
      expect(existsSync(path.join(game, ".ohmygame", PENDING_INSTALL_MARKER))).toBe(false);
      expect(existsSync(path.join(game, "node_modules", "stale.txt"))).toBe(false);
      expect(existsSync(path.join(game, "node_modules", "@pixi", "core", "package.json"))).toBe(true);
      expect(existsSync(path.join(game, "dist", "index.html"))).toBe(true);

      // Once all direct dependencies exist and no pending marker remains, install is skipped.
      writeFileSync(logFile, "");
      await buildGame(game, new AbortController().signal, { install: true });
      const calls = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[] });
      expect(calls.map((c) => c.args)).toEqual([["run", "build"]]);

      // A pending marker left in .ohmygame/ forces clean reinstall and never leaks into project exports.
      write(`.ohmygame/${PENDING_INSTALL_MARKER}`, "pending");
      expect((await projectArchiveFiles(game)).files.map((file) => file.path)).not.toContain(`.ohmygame/${PENDING_INSTALL_MARKER}`);
      writeFileSync(logFile, "");
      await buildGame(game, new AbortController().signal, { install: true });
      const recovered = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; hadModules: boolean });
      expect(recovered).toEqual([
        { cwd: game, args: ["install"], hadModules: false },
        { cwd: game, args: ["run", "build"], hadModules: true },
      ]);
      expect(existsSync(path.join(game, ".ohmygame", PENDING_INSTALL_MARKER))).toBe(false);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedFail === undefined) delete process.env.FAKE_PNPM_FAIL_INSTALL;
      else process.env.FAKE_PNPM_FAIL_INSTALL = savedFail;
    }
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
    const { bytes, sha256 } = await writeZip(game, files, zip, { hash: true });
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
    expect((await writeZip(game, files, again, { hash: true })).sha256).toBe(sha256);
    const unhashed = await writeZip(game, files, path.join(home, "unhashed.zip"));
    expect(unhashed.bytes).toBe(bytes);
    expect(unhashed.sha256).toBeUndefined();
  });

  test("a game too large to share stops packing and leaves no file", async () => {
    write("index.html", "x".repeat(4000));
    write("big.png", Buffer.alloc(5000, 1));
    const zip = path.join(home, "game.zip");
    await expect(writeZip(game, (await gameContents(game)).files, zip, { maxBytes: 4096 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(existsSync(zip)).toBe(false);

    // 65,535 entries (0xffff) is the ZIP64 sentinel and must be rejected.
    const tooMany = Array.from({ length: 0xffff }, (_, i) => ({ path: `f${i}.txt`, bytes: 0 }));
    await expect(writeZip(game, tooMany, zip)).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("65,534") });
    expect(existsSync(zip)).toBe(false);
  });

  test("streams multi-chunk deflated, stored, empty, and replaced entries through writeZip + unzipFile deterministically", async () => {
    // Larger than the 64 KB stream chunk size so multi-chunk streaming CRC-32 and deflate/inflate are exercised.
    const bigText = "const gravity = 9.81; // deterministic line\n".repeat(4_000);
    const bigPng = Buffer.alloc(150_000);
    for (let i = 0; i < bigPng.length; i++) bigPng[i] = (i * 131 + 17) & 0xff;
    write("index.html", "<!doctype html><title>Stream</title>");
    write("src/big.js", bigText);
    write("assets/sheet.png", bigPng);
    write("empty.txt", "");
    write("assets/empty.png", Buffer.alloc(0));
    write("manifest.json", JSON.stringify({ local: true }));
    const { files } = await gameContents(game);
    const override = Buffer.from(JSON.stringify({ cloud: true }));
    const zip1 = path.join(home, "stream-1.zip");
    const zip2 = path.join(home, "stream-2.zip");
    const first = await writeZip(game, files, zip1, { replaced: { "manifest.json": override }, hash: true });
    const second = await writeZip(game, files, zip2, { replaced: { "manifest.json": override }, hash: true });
    expect(first.sha256).toBe(second.sha256);
    expect(first.bytes).toBe(second.bytes);
    expect(first.sha256).toBe(createHash("sha256").update(readFileSync(zip1)).digest("hex"));

    const out = path.join(home, "unpacked");
    const extracted = await unzipFile(zip1, out, { maxFiles: 100, maxBytes: 10 * 1024 * 1024 });
    expect(extracted).toEqual(files.map((file) => file.path));
    expect(readFileSync(path.join(out, "src/big.js"), "utf8")).toBe(bigText);
    expect(readFileSync(path.join(out, "assets/sheet.png")).equals(bigPng)).toBe(true);
    expect(readFileSync(path.join(out, "empty.txt")).length).toBe(0);
    expect(readFileSync(path.join(out, "assets/empty.png")).length).toBe(0);
    expect(readFileSync(path.join(out, "manifest.json")).equals(override)).toBe(true);
  });

  test("writeZip aborts on AbortSignal and removes any partial archive", async () => {
    write("index.html", "ok");
    write("big.png", Buffer.alloc(256 * 1024, 7));
    const { files } = await gameContents(game);

    const preAborted = new AbortController();
    preAborted.abort();
    const zipPre = path.join(home, "pre-aborted.zip");
    await expect(writeZip(game, files, zipPre, { purpose: "sharing", signal: preAborted.signal })).rejects.toMatchObject({ code: "cancelled" });
    expect(existsSync(zipPre)).toBe(false);

    // Abort mid-stream across multiple chunks.
    const manyFiles = [];
    for (let i = 0; i < 40; i++) {
      const rel = `chunk-${String(i).padStart(2, "0")}.bin`;
      write(rel, Buffer.alloc(64 * 1024, i));
      manyFiles.push({ path: rel, bytes: 64 * 1024 });
    }
    const mid = new AbortController();
    const zipMid = path.join(home, "mid-aborted.zip");
    const packing = writeZip(game, manyFiles, zipMid, { purpose: "sharing", signal: mid.signal });
    setTimeout(() => mid.abort(), 1);
    await expect(packing).rejects.toMatchObject({ code: "cancelled" });
    expect(existsSync(zipMid)).toBe(false);
  });

  test("unzipFile enforces CRC, size/count limits, zip64, traversal, symlinks, duplicates, and abort", async () => {
    const buildRawZip = (entries: { name: string; data: Buffer; method?: 0 | 8; crc?: number; size?: number; unixMode?: number }[], eocdPatch?: (eocd: Buffer) => void) => {
      const parts: Buffer[] = [];
      const central: Buffer[] = [];
      let offset = 0;
      for (const entry of entries) {
        const method = entry.method ?? 0;
        const nameBuf = Buffer.from(entry.name, "utf8");
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE((entry.crc ?? crc32(entry.data)) >>> 0, 14);
        local.writeUInt32LE(entry.data.length, 18);
        local.writeUInt32LE(entry.size ?? entry.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        parts.push(local, nameBuf, entry.data);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE((3 << 8) | 20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE((entry.crc ?? crc32(entry.data)) >>> 0, 16);
        cd.writeUInt32LE(entry.data.length, 20);
        cd.writeUInt32LE(entry.size ?? entry.data.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(((entry.unixMode ?? 0o100644) << 16) >>> 0, 38);
        cd.writeUInt32LE(offset, 42);
        central.push(cd, nameBuf);
        offset += 30 + nameBuf.length + entry.data.length;
      }
      const cdBuf = Buffer.concat(central);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      eocdPatch?.(eocd);
      return Buffer.concat([...parts, cdBuf, eocd]);
    };

    const writeCase = (name: string, buf: Buffer) => {
      const file = path.join(home, name);
      writeFileSync(file, buf);
      return file;
    };

    // 1. CRC mismatch rejects and removes the partial target file.
    const badCrc = writeCase("bad-crc.zip", buildRawZip([{ name: "corrupt.txt", data: Buffer.from("hello"), crc: 0xdeadbeef }]));
    const crcOut = path.join(home, "out-crc");
    await expect(unzipFile(badCrc, crcOut, { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("doesn't match its checksum");
    expect(existsSync(path.join(crcOut, "corrupt.txt"))).toBe(false);

    // 2. Unpacked byte limit rejects (declared size) and count limit rejects.
    const tooBig = writeCase("too-big.zip", buildRawZip([{ name: "a.txt", data: Buffer.alloc(200, 65) }]));
    await expect(unzipFile(tooBig, path.join(home, "out-big"), { maxFiles: 10, maxBytes: 100 })).rejects.toThrow("unpacked");
    await expect(unzipFile(tooBig, path.join(home, "out-count"), { maxFiles: 0, maxBytes: 10_000 })).rejects.toThrow("more than 0 files");

    // 3. Forged header (deflated payload expands larger than declared size) rejects.
    write("index.html", "A".repeat(2000));
    const honestZip = path.join(home, "honest.zip");
    await writeZip(game, [{ path: "index.html", bytes: 2000 }], honestZip);
    const forged = Buffer.from(readFileSync(honestZip));
    const cdAt = forged.readUInt32LE(forged.length - 6);
    forged.writeUInt32LE(10, cdAt + 24); // lie about uncompressed size in CD
    const forgedPath = writeCase("forged.zip", forged);
    const forgedOut = path.join(home, "out-forged");
    await expect(unzipFile(forgedPath, forgedOut, { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("doesn't match its checksum");
    expect(existsSync(path.join(forgedOut, "index.html"))).toBe(false);

    // 4. ZIP64 sentinel rejects.
    const zip64 = writeCase("zip64.zip", buildRawZip([{ name: "a.txt", data: Buffer.from("x") }], (eocd) => eocd.writeUInt16LE(0xffff, 10)));
    await expect(unzipFile(zip64, path.join(home, "out-zip64"), { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("zip64 isn't supported");

    // 5. Path traversal, absolute path, Windows drive, and symlinks reject.
    for (const unsafe of ["../escape.txt", "/etc/passwd", "C:evil.txt"]) {
      const file = writeCase(`unsafe-${unsafe.replace(/[^a-z0-9]/gi, "_")}.zip`, buildRawZip([{ name: unsafe, data: Buffer.from("x") }]));
      await expect(unzipFile(file, path.join(home, "out-unsafe"), { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("an unsafe name");
    }
    const symlinkZip = writeCase("link.zip", buildRawZip([{ name: "badlink", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 }]));
    await expect(unzipFile(symlinkZip, path.join(home, "out-link"), { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("a link, badlink");

    // 6. Duplicate entry rejects while preserving the first file.
    const dupZip = writeCase("dup.zip", buildRawZip([{ name: "same.txt", data: Buffer.from("first") }, { name: "same.txt", data: Buffer.from("second") }]));
    const dupOut = path.join(home, "out-dup");
    await expect(unzipFile(dupZip, dupOut, { maxFiles: 10, maxBytes: 10_000 })).rejects.toThrow("same.txt twice");
    expect(readFileSync(path.join(dupOut, "same.txt"), "utf8")).toBe("first");

    // 7. AbortSignal cancels unzipFile cleanly.
    const aborted = new AbortController();
    aborted.abort();
    await expect(unzipFile(honestZip, path.join(home, "out-abort"), { maxFiles: 10, maxBytes: 10_000 }, aborted.signal)).rejects.toMatchObject({ code: "cancelled" });
  });

  test("writeZip rejects case-insensitive, Unicode NFC/NFD, duplicate, and file-vs-directory path collisions before writing", async () => {
    const srcA = path.join(home, "a.bin");
    const srcB = path.join(home, "b.bin");
    writeFileSync(srcA, "A");
    writeFileSync(srcB, "B");
    const out = path.join(home, "collision.zip");

    // Case-insensitive file collision (Hero.png vs hero.png).
    await expect(
      writeZip(
        game,
        [
          { path: "assets/Hero.png", bytes: 1, source: srcA },
          { path: "assets/hero.png", bytes: 1, source: srcB },
        ],
        out,
      ),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/assets\/Hero\.png[\s\S]*assets\/hero\.png[\s\S]*case-insensitive/),
    });
    expect(existsSync(out)).toBe(false);

    // Case-insensitive directory collision (Assets/ship.png vs assets/ship.png).
    expect(() =>
      validateArchivePaths([
        { path: "Assets/ship.png", bytes: 1 },
        { path: "assets/ship.png", bytes: 1 },
      ]),
    ).toThrow(/Assets\/ship\.png[\s\S]*assets\/ship\.png/);

    // Unicode NFC vs NFD collision (café.png vs café.png) and combined case + NFC/NFD.
    const nfc = "caf\u00e9.png";
    const nfd = "cafe\u0301.png";
    await expect(
      writeZip(
        game,
        [
          { path: nfc, bytes: 1, source: srcA },
          { path: nfd, bytes: 1, source: srcB },
        ],
        out,
        { purpose: "an export" },
      ),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/Unicode normalization \(NFC\/NFD\)/),
    });
    expect(existsSync(out)).toBe(false);

    expect(() =>
      validateArchivePaths([
        { path: "CAF\u00c9.png", bytes: 1 },
        { path: nfd, bytes: 1 },
      ]),
    ).toThrow(/collide/);

    // File vs directory prefix collision (assets vs Assets/ship.png) and exact duplicate.
    expect(() =>
      validateArchivePaths([
        { path: "assets", bytes: 1 },
        { path: "Assets/ship.png", bytes: 1 },
      ]),
    ).toThrow(/assets[\s\S]*Assets\/ship\.png/);
    expect(() =>
      validateArchivePaths([
        { path: "index.html", bytes: 1 },
        { path: "index.html", bytes: 1 },
      ]),
    ).toThrow(/duplicate archive path "index\.html"/);

    // Non-colliding distinct names succeed cleanly.
    await expect(
      writeZip(
        game,
        [
          { path: "assets/hero.png", bytes: 1, source: srcA },
          { path: nfc, bytes: 1, source: srcB },
        ],
        out,
      ),
    ).resolves.toMatchObject({ bytes: expect.any(Number) });
    expect(existsSync(out)).toBe(true);
  });
});

const jpegSegment = (marker: number, payload: Buffer) => {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
};

const buildJpeg = (segments: Buffer[], entropy = Buffer.from([0x01, 0x02, 0x03, 0x04])) => {
  const soi = Buffer.from([0xff, 0xd8]);
  const sos = jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, ...segments, sos, entropy, eoi]);
};

const buildExifPayload = (options: { make?: string; orientation?: number; littleEndian?: boolean } = {}) => {
  const little = options.littleEndian ?? false;
  const entries: { tag: number; type: number; count: number; valueOrOffset: number }[] = [];
  const extraParts: Buffer[] = [];
  const headerSize = 8;
  const count = (options.orientation ? 1 : 0) + (options.make ? 1 : 0);
  const ifdSize = 2 + count * 12 + 4;
  let dataOffset = headerSize + ifdSize;
  if (options.orientation) entries.push({ tag: 0x0112, type: 3, count: 1, valueOrOffset: options.orientation });
  if (options.make) {
    const text = Buffer.from(`${options.make}\0`, "latin1");
    entries.push({ tag: 0x010f, type: 2, count: text.length, valueOrOffset: dataOffset });
    extraParts.push(text);
    dataOffset += text.length;
  }
  const tiff = Buffer.alloc(headerSize + ifdSize);
  tiff.write(little ? "II" : "MM", 0, "latin1");
  if (little) {
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(entries.length, 8);
  } else {
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(entries.length, 8);
  }
  entries.forEach((entry, index) => {
    const at = 10 + index * 12;
    if (little) {
      tiff.writeUInt16LE(entry.tag, at);
      tiff.writeUInt16LE(entry.type, at + 2);
      tiff.writeUInt32LE(entry.count, at + 4);
      if (entry.type === 3) tiff.writeUInt16LE(entry.valueOrOffset, at + 8);
      else tiff.writeUInt32LE(entry.valueOrOffset, at + 8);
    } else {
      tiff.writeUInt16BE(entry.tag, at);
      tiff.writeUInt16BE(entry.type, at + 2);
      tiff.writeUInt32BE(entry.count, at + 4);
      if (entry.type === 3) tiff.writeUInt16BE(entry.valueOrOffset, at + 8);
      else tiff.writeUInt32BE(entry.valueOrOffset, at + 8);
    }
  });
  return Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, ...extraParts]);
};

const pngChunk = (type: string, data: Buffer) => {
  const typeBuf = Buffer.from(type, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
};

const buildPng = (chunks: [string, Buffer][]) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks.map(([type, data]) => pngChunk(type, data))]);

const webpChunk = (fourcc: string, data: Buffer) => {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, "latin1");
  header.writeUInt32LE(data.length, 4);
  return data.length % 2 === 1 ? Buffer.concat([header, data, Buffer.from([0])]) : Buffer.concat([header, data]);
};

const buildWebpVp8x = (flags: number, chunks: [string, Buffer][]) => {
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = flags;
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), webpChunk("VP8X", vp8xPayload), ...chunks.map(([type, data]) => webpChunk(type, data))]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "latin1");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
};

describe("image metadata stripping", () => {

  test("strips JPEG EXIF/XMP/IPTC/COM/other APPn while keeping APP0, APP2 ICC, Adobe APP14, and scan data", () => {
    const app0 = jpegSegment(0xe0, Buffer.from("JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00", "latin1"));
    const exif = jpegSegment(0xe1, buildExifPayload({ make: "SecretPhone GPS=37.77,-122.41" }));
    const xmp = jpegSegment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Author</x:xmpmeta>", "latin1"));
    const icc = jpegSegment(0xe2, Buffer.from("ICC_PROFILE\0\x01\x01display-p3", "latin1"));
    const app12 = jpegSegment(0xec, Buffer.from("Ducky\0secret", "latin1"));
    const iptc = jpegSegment(0xed, Buffer.from("Photoshop 3.0\0IPTC-creator", "latin1"));
    const adobe = jpegSegment(0xee, Buffer.from("Adobe\0d\0\0\0\0\x01", "latin1"));
    const com = jpegSegment(0xfe, Buffer.from("camera-comment", "latin1"));
    const dqt = jpegSegment(0xdb, Buffer.from([0x00, 0x10, 0x20, 0x30]));
    const sof0 = jpegSegment(0xc0, Buffer.from([0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]));
    const jpeg = buildJpeg([app0, Buffer.from([0xff, 0xff]), exif, xmp, icc, app12, iptc, adobe, com, dqt, sof0]);

    const stripped = Buffer.from(stripImageMetadata(jpeg, ".jpg"));
    expect(stripped.length).toBeLessThan(jpeg.length);
    for (const secret of ["SecretPhone", "GPS=37.77", "xmpmeta", "Ducky", "Photoshop", "camera-comment", "Exif"]) {
      expect(stripped.includes(Buffer.from(secret, "latin1")), secret).toBe(false);
    }
    expect(stripped.includes(Buffer.from("JFIF\0", "latin1"))).toBe(true);
    expect(stripped.includes(Buffer.from("ICC_PROFILE\0\x01\x01display-p3", "latin1"))).toBe(true);
    expect(stripped.includes(Buffer.from("Adobe\0d\0\0\0\0\x01", "latin1"))).toBe(true);
    expect(stripped.includes(dqt)).toBe(true);
    expect(stripped.includes(sof0)).toBe(true);
    // Clean JPEG returns the exact same buffer reference; truncated JPEG returns safely unchanged.
    const clean = buildJpeg([app0, icc, dqt, sof0]);
    expect(stripImageMetadata(clean, ".jpeg")).toBe(clean);
    const truncated = jpeg.subarray(0, 32);
    expect(stripImageMetadata(truncated, ".jpg")).toBe(truncated);

    // Rotated EXIF strips camera/GPS metadata while keeping a minimal 36-byte orientation segment.
    const rotated = buildJpeg([app0, jpegSegment(0xe1, buildExifPayload({ make: "SecretPhone", orientation: 6, littleEndian: true })), icc, dqt, sof0]);
    const strippedRotated = Buffer.from(stripImageMetadata(rotated, ".JPG"));
    expect(strippedRotated.includes(Buffer.from("SecretPhone", "latin1"))).toBe(false);
    expect(strippedRotated.includes(Buffer.from("ICC_PROFILE\0\x01\x01display-p3", "latin1"))).toBe(true);
    const orientationIndex = strippedRotated.indexOf(Buffer.from("Exif\0\0MM\0*", "latin1"));
    expect(orientationIndex).toBeGreaterThan(0);
    expect(strippedRotated.readUInt16BE(orientationIndex + 24)).toBe(6);
    expect(Buffer.from(stripImageMetadata(strippedRotated, ".jpg")).equals(strippedRotated)).toBe(true);
  });

  test("strips PNG eXIf/tEXt/zTXt/iTXt/tIME while preserving critical, color, and APNG chunks", () => {
    const ihdr = Buffer.alloc(13);
    const iccp = Buffer.from("sRGB\0\0payload", "latin1");
    const actl = Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]);
    const idat = Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
    const png = buildPng([
      ["IHDR", ihdr],
      ["iCCP", iccp],
      ["acTL", actl],
      ["eXIf", Buffer.from("MM\0*GPS-LOCATION", "latin1")],
      ["tEXt", Buffer.from("Software\0SecretEditor", "latin1")],
      ["zTXt", Buffer.from("Comment\0\0compressed", "latin1")],
      ["iTXt", Buffer.from("Author\0\0\0\0\0Jane Doe", "latin1")],
      ["tIME", Buffer.from([0x07, 0xea, 0x01, 0x01, 0x00, 0x00, 0x00])],
      ["IDAT", idat],
      ["IEND", Buffer.alloc(0)],
    ]);

    const stripped = Buffer.from(stripImageMetadata(png, ".png"));
    expect(stripped.length).toBeLessThan(png.length);
    for (const chunk of ["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "GPS-LOCATION", "SecretEditor", "Jane Doe"]) {
      expect(stripped.includes(Buffer.from(chunk, "latin1")), chunk).toBe(false);
    }
    for (const kept of ["IHDR", "iCCP", "acTL", "IDAT", "IEND"]) {
      expect(stripped.includes(Buffer.from(kept, "latin1")), kept).toBe(true);
    }
    // Clean PNG returns same reference; truncated PNG (missing IEND) returns original unchanged.
    const clean = buildPng([["IHDR", ihdr], ["IDAT", idat], ["IEND", Buffer.alloc(0)]]);
    expect(stripImageMetadata(clean, ".png")).toBe(clean);
    const truncated = png.subarray(0, png.length - 12);
    expect(stripImageMetadata(truncated, ".png")).toBe(truncated);
  });

  test("strips WebP VP8X EXIF and XMP chunks, clears their VP8X flags, and updates RIFF size", () => {
    const flags = 0x20 | 0x08 | 0x04; // ICCP + EXIF + XMP
    const vp8 = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
    const iccp = Buffer.from("icc-data", "latin1");
    const webp = buildWebpVp8x(flags, [
      ["ICCP", iccp],
      ["VP8 ", vp8],
      ["EXIF", Buffer.from("GPS-ODD", "latin1")], // 7 bytes -> odd-sized RIFF chunk with pad byte
      ["XMP ", Buffer.from("<xmp>Author</xmp>", "latin1")],
    ]);
    const snapshot = Buffer.from(webp);

    const stripped = Buffer.from(stripImageMetadata(webp, ".webp"));
    // Never mutates the input buffer.
    expect(webp.equals(snapshot)).toBe(true);
    expect(stripped.toString("latin1", 0, 4)).toBe("RIFF");
    expect(stripped.toString("latin1", 8, 12)).toBe("WEBP");
    expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
    // EXIF (0x08) and XMP (0x04) bits cleared; ICCP (0x20) bit kept.
    expect(stripped[20]).toBe(0x20);
    expect(stripped.includes(Buffer.from("EXIF", "latin1"))).toBe(false);
    expect(stripped.includes(Buffer.from("XMP ", "latin1"))).toBe(false);
    expect(stripped.includes(Buffer.from("GPS-ODD", "latin1"))).toBe(false);
    expect(stripped.includes(Buffer.from("ICCP", "latin1"))).toBe(true);
    expect(stripped.includes(Buffer.from("VP8 ", "latin1"))).toBe(true);

    // Simple WebP and malformed WebP return original unchanged.
    const simpleBody = Buffer.concat([Buffer.from("WEBP", "latin1"), webpChunk("VP8 ", vp8)]);
    const simpleRiff = Buffer.alloc(8);
    simpleRiff.write("RIFF", 0, 4, "latin1");
    simpleRiff.writeUInt32LE(simpleBody.length, 4);
    const simpleWebp = Buffer.concat([simpleRiff, simpleBody]);
    expect(stripImageMetadata(simpleWebp, ".webp")).toBe(simpleWebp);
    const truncated = webp.subarray(0, webp.length - 4);
    expect(stripImageMetadata(truncated, ".webp")).toBe(truncated);
  });

  test("writeZip strips images only when sharing without modifying source files, and coverWebp strips WebP covers", async () => {
    const jpeg = buildJpeg([
      jpegSegment(0xe1, buildExifPayload({ make: "PrivateCamera" })),
      jpegSegment(0xe2, Buffer.from("ICC_PROFILE\0\x01\x01srgb", "latin1")),
    ]);
    const png = buildPng([
      ["IHDR", Buffer.alloc(13)],
      ["tEXt", Buffer.from("Author\0SecretAuthor", "latin1")],
      ["IDAT", Buffer.from([1, 2, 3, 4])],
      ["IEND", Buffer.alloc(0)],
    ]);
    const webp = buildWebpVp8x(0x08 | 0x04, [
      ["VP8 ", Buffer.from([1, 2, 3, 4])],
      ["EXIF", Buffer.from("PrivateGPS", "latin1")],
      ["XMP ", Buffer.from("<xmp>PrivateXMP</xmp>", "latin1")],
    ]);
    write("index.html", "<h1>hi</h1>");
    write("assets/photo.jpg", jpeg);
    write("assets/sprite.png", png);
    write("assets/cover.webp", webp);

    const { files } = await gameContents(game);
    const shareZip = path.join(home, "share.zip");
    await writeZip(game, files, shareZip, { stripImages: true });
    expect(zipRead(shareZip, "assets/photo.jpg").includes(Buffer.from("PrivateCamera", "latin1"))).toBe(false);
    expect(zipRead(shareZip, "assets/photo.jpg").includes(Buffer.from("ICC_PROFILE\0", "latin1"))).toBe(true);
    expect(zipRead(shareZip, "assets/sprite.png").includes(Buffer.from("SecretAuthor", "latin1"))).toBe(false);
    const packedWebp = zipRead(shareZip, "assets/cover.webp");
    expect(packedWebp.includes(Buffer.from("PrivateGPS", "latin1"))).toBe(false);
    expect(packedWebp.includes(Buffer.from("PrivateXMP", "latin1"))).toBe(false);
    expect(packedWebp[20]).toBe(0);
    expect(packedWebp.readUInt32LE(4)).toBe(packedWebp.length - 8);

    // Project source files on disk remain completely untouched.
    expect(readFileSync(path.join(game, "assets/photo.jpg")).equals(jpeg)).toBe(true);
    expect(readFileSync(path.join(game, "assets/sprite.png")).equals(png)).toBe(true);
    expect(readFileSync(path.join(game, "assets/cover.webp")).equals(webp)).toBe(true);

    // Non-share exports preserve image files byte-for-byte.
    const exportZip = path.join(home, "export.zip");
    await writeZip(game, files, exportZip, { purpose: "an export" });
    expect(zipRead(exportZip, "assets/photo.jpg").equals(jpeg)).toBe(true);
    expect(zipRead(exportZip, "assets/sprite.png").equals(png)).toBe(true);
    expect(zipRead(exportZip, "assets/cover.webp").equals(webp)).toBe(true);

    // coverWebp strips metadata from WebP covers before upload without modifying the source file.
    const cleanCover = (await coverWebp(path.join(game, "assets/cover.webp"))).webp;
    expect(cleanCover).toBeDefined();
    expect(cleanCover!.includes(Buffer.from("PrivateGPS", "latin1"))).toBe(false);
    expect(cleanCover!.includes(Buffer.from("PrivateXMP", "latin1"))).toBe(false);
    expect(cleanCover![20]).toBe(0);
    expect(cleanCover!.readUInt32LE(4)).toBe(cleanCover!.length - 8);
    expect(readFileSync(path.join(game, "assets/cover.webp")).equals(webp)).toBe(true);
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

    // Same preview request from inside a chat (X-Omg-Chat, without ?yes=1) stays read-only: no upload, no listing, no share.json.
    const inChatPreview = await fetch(`${engine!.url}/v1/call/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine!.token}`, "content-type": "application/json", [CWD_HEADER]: encodeURIComponent(game), [CHAT_HEADER]: "chat1" },
      body: JSON.stringify({}),
    });
    expect(inChatPreview.status).toBe(428);
    expect(await inChatPreview.json()).toMatchObject({ ok: false, confirm: { data: { files: expect.arrayContaining([expect.objectContaining({ path: "index.html" })]) } } });
    expect(cloud.seen).toEqual([]);
    expect(existsSync(path.join(game, ".ohmygame", "share.json"))).toBe(false);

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

    // Without Chrome/Edge available: non-WebP covers surface a clear warning in preview and publish (sharing proceeds),
    // while an existing .webp cover still uploads cleanly with no warning.
    const savedBrowser = process.env.OMG_BROWSER;
    process.env.OMG_BROWSER = path.join(home, "missing-browser");
    try {
      write("ohmygame.json", JSON.stringify({ type: "general", cover: "assets/cover.png" }));
      const warnedPreview = (await client().run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
      expect(warnedPreview).toBeInstanceOf(ConfirmRequired);
      expect(warnedPreview.confirm.text).toContain("Cover: assets/cover.png\nWarning: ");
      expect(warnedPreview.confirm.text).toContain("Google Chrome or Microsoft Edge");
      expect(warnedPreview.confirm.text).toContain(".webp");
      expect(warnedPreview.confirm.data).toMatchObject({ cover: "assets/cover.png", coverWarning: expect.stringContaining("assets/cover.png") });

      const warnedPublish = await client().run("share", {}, { yes: true });
      expect(warnedPublish.text).toContain("Warning: ");
      expect(warnedPublish.text).toContain("Google Chrome or Microsoft Edge");
      expect(warnedPublish.data).toMatchObject({ cover: false, coverWarning: expect.stringContaining("assets/cover.png") });
      expect(zipNames(cloud.games.get("game-1")!.deployments[2]!)).not.toContain("__ohmygame/cover.webp");

      // Already valid WebP needs no browser and emits no warning.
      write("ohmygame.json", JSON.stringify({ type: "general", cover: "art/cover.webp" }));
      const webpPreview = (await client().run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
      expect(webpPreview.confirm.text).not.toContain("Warning:");
      expect(webpPreview.confirm.data).not.toHaveProperty("coverWarning");
      const webpPublish = await client().run("share", {}, { yes: true });
      expect(webpPublish.text).not.toContain("Warning:");
      expect(webpPublish.data).toMatchObject({ cover: true });
      expect(webpPublish.data).not.toHaveProperty("coverWarning");
      const webpZip = path.join(home, "webp-no-chrome.zip");
      writeFileSync(webpZip, cloud.games.get("game-1")!.deployments[3]!);
      expect(zipRead(webpZip, "__ohmygame/cover.webp").equals(cover)).toBe(true);
    } finally {
      if (savedBrowser === undefined) delete process.env.OMG_BROWSER;
      else process.env.OMG_BROWSER = savedBrowser;
    }
  }, 30_000);

  test("publishing strips EXIF/XMP/PNG metadata from uploaded assets and cover without altering source files", async () => {
    await client(home).run("project_new", { folder: "game" });
    const jpeg = buildJpeg([
      jpegSegment(0xe1, buildExifPayload({ make: "PublishSecretCam" })),
      jpegSegment(0xe2, Buffer.from("ICC_PROFILE\0\x01\x01p3", "latin1")),
    ]);
    const png = buildPng([
      ["IHDR", Buffer.alloc(13)],
      ["eXIf", Buffer.from("MM\0*PublishSecretExif", "latin1")],
      ["tEXt", Buffer.from("Comment\0PublishSecretNote", "latin1")],
      ["IDAT", Buffer.from([1, 2, 3])],
      ["IEND", Buffer.alloc(0)],
    ]);
    const webp = buildWebpVp8x(0x20 | 0x08 | 0x04, [
      ["ICCP", Buffer.from("icc", "latin1")],
      ["VP8 ", Buffer.from([1, 2, 3, 4])],
      ["EXIF", Buffer.from("CoverGPS", "latin1")],
      ["XMP ", Buffer.from("<xmp>CoverXMP</xmp>", "latin1")],
    ]);
    write("assets/scene.jpg", jpeg);
    write("assets/ui.png", png);
    write("assets/cover.webp", webp);
    write("ohmygame.json", JSON.stringify({ type: "general", cover: "assets/cover.webp" }));

    const shared = await client().run("share", {}, { yes: true });
    expect(shared.data).toMatchObject({ cover: true });
    const deployed = path.join(home, "deployed.zip");
    writeFileSync(deployed, cloud.games.get("game-1")!.deployments[0]!);
    const uploadedJpg = zipRead(deployed, "assets/scene.jpg");
    expect(uploadedJpg.includes(Buffer.from("PublishSecretCam", "latin1"))).toBe(false);
    expect(uploadedJpg.includes(Buffer.from("ICC_PROFILE\0\x01\x01p3", "latin1"))).toBe(true);
    const uploadedPng = zipRead(deployed, "assets/ui.png");
    expect(uploadedPng.includes(Buffer.from("PublishSecretExif", "latin1"))).toBe(false);
    expect(uploadedPng.includes(Buffer.from("PublishSecretNote", "latin1"))).toBe(false);
    const uploadedCover = zipRead(deployed, "__ohmygame/cover.webp");
    expect(uploadedCover.includes(Buffer.from("CoverGPS", "latin1"))).toBe(false);
    expect(uploadedCover.includes(Buffer.from("CoverXMP", "latin1"))).toBe(false);
    expect(uploadedCover[20]).toBe(0x20);
    expect(uploadedCover.readUInt32LE(4)).toBe(uploadedCover.length - 8);
    // Original source files remain byte-for-byte untouched.
    expect(readFileSync(path.join(game, "assets/scene.jpg")).equals(jpeg)).toBe(true);
    expect(readFileSync(path.join(game, "assets/ui.png")).equals(png)).toBe(true);
    expect(readFileSync(path.join(game, "assets/cover.webp")).equals(webp)).toBe(true);
  });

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
    expect(existsSync(archiveCacheDir(home)) ? readdirSync(archiveCacheDir(home)) : []).toEqual([]);
  });

  test("share and preview single-flight concurrent builds via ensurePlayable so dist/ is never raced", async () => {
    await engine!.close();
    engine = await startEngine({ home, modules: [projectModule(), previewModule(), shareModule()] });
    write("package.json", JSON.stringify({ scripts: { build: "node build.mjs" } }));
    write(
      "build.mjs",
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
await new Promise((resolve) => setTimeout(resolve, 250));
appendFileSync("builds.log", "1\\n");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<title>Locked Build</title>");
`,
    );
    write("ohmygame.json", "{}");
    const [previewRes, shareRes] = await Promise.all([
      client().run("preview", {}),
      client().run("share", {}, { yes: true }),
    ]);
    expect((previewRes.data as { url: string }).url).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):/);
    expect(shareRes.text).toContain("https://ohmygame.example/g/game-1");
    expect(readFileSync(path.join(game, "builds.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(existsSync(archiveCacheDir(home)) ? readdirSync(archiveCacheDir(home)) : []).toEqual([]);
  }, 30_000);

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

  test("backfills missing name and pageUrl on legacy share.json across preview and share list", async () => {
    write("index.html", "<title>Moon Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    const sharePath = path.join(game, ".ohmygame", "share.json");
    const saved = JSON.parse(readFileSync(sharePath, "utf8")) as Record<string, unknown>;
    delete saved.name;
    saved.url = `${cloud.url}/play/game-1/`;
    writeFileSync(sharePath, JSON.stringify(saved));

    await client(home).run("shares", {});
    expect(JSON.parse(readFileSync(sharePath, "utf8"))).toMatchObject({ name: "game-1", url: "https://ohmygame.example/g/game-1" });

    writeFileSync(sharePath, JSON.stringify(saved));
    const preview = (await client().run("share", {}).catch((cause: unknown) => cause)) as { confirm?: { data?: Record<string, unknown> } };
    expect(preview.confirm?.data).toMatchObject({ name: "game-1", url: "https://ohmygame.example/g/game-1" });
    expect(JSON.parse(readFileSync(sharePath, "utf8"))).toMatchObject({ name: "game-1", url: "https://ohmygame.example/g/game-1" });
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

  test("importing an external folder preserves share.json for automatic updates while duplicating a registered project drops it, and cloud origins normalize", async () => {
    // 1. Trailing slash in saved cloud URL matches and normalizes on read.
    write("index.html", "<title>Imported Hop</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    const sharePath = path.join(game, ".ohmygame", "share.json");
    const saved = JSON.parse(readFileSync(sharePath, "utf8")) as { cloud: string; gameId: string; url: string };
    writeFileSync(sharePath, JSON.stringify({ ...saved, cloud: `${saved.cloud}/` }));
    const normalizedPreview = (await client().run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
    expect(normalizedPreview.confirm.data).toMatchObject({ gameId: saved.gameId, url: saved.url });
    expect(JSON.parse(readFileSync(sharePath, "utf8"))).toMatchObject({ cloud: saved.cloud });

    // 2. Duplicating an already-registered project drops .ohmygame/share.json so two projects don't share one gameId.
    const duplicated = path.join(home, "duplicated");
    await client(home).run("project_new", { folder: duplicated, from: game });
    expect(existsSync(path.join(duplicated, ".ohmygame", "share.json"))).toBe(false);

    // 3. Importing an unregistered external folder preserves .ohmygame/share.json when no registered project claims that gameId.
    const external = path.join(home, "external-source");
    mkdirSync(path.join(external, ".ohmygame"), { recursive: true });
    writeFileSync(path.join(external, "index.html"), "<title>External Hop</title>");
    writeFileSync(path.join(external, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(external, ".ohmygame", "share.json"),
      JSON.stringify({ ...saved, gameId: "game-imported", url: "https://ohmygame.example/g/game-imported" }),
    );
    const imported = path.join(home, "imported-copy");
    await client(home).run("project_new", { folder: imported, from: external });
    expect(JSON.parse(readFileSync(path.join(imported, ".ohmygame", "share.json"), "utf8"))).toMatchObject({
      gameId: "game-imported",
      url: "https://ohmygame.example/g/game-imported",
    });
    const importedPreview = (await client(imported).run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
    expect(importedPreview.confirm.data).toMatchObject({ gameId: "game-imported", url: "https://ohmygame.example/g/game-imported" });

    // 4. Re-importing the same external folder while `imported` already owns `game-imported` drops share.json on the second copy,
    // and two concurrent imports of a fresh external game serialize so only one copy retains share.json.
    const secondImport = path.join(home, "imported-copy-2");
    await client(home).run("project_new", { folder: secondImport, from: external });
    expect(existsSync(path.join(secondImport, ".ohmygame", "share.json"))).toBe(false);

    const raceExternal = path.join(home, "external-race");
    mkdirSync(path.join(raceExternal, ".ohmygame"), { recursive: true });
    writeFileSync(path.join(raceExternal, "index.html"), "<title>Race Hop</title>");
    writeFileSync(path.join(raceExternal, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(raceExternal, ".ohmygame", "share.json"),
      JSON.stringify({ ...saved, gameId: "game-race", name: "race-hop", url: "https://ohmygame.example/g/race-hop" }),
    );
    const raceA = path.join(home, "race-copy-a");
    const raceB = path.join(home, "race-copy-b");
    await Promise.all([
      client(home).run("project_new", { folder: raceA, from: raceExternal }),
      client(home).run("project_new", { folder: raceB, from: raceExternal }),
    ]);
    const retainedCount = [raceA, raceB].filter((dir) => existsSync(path.join(dir, ".ohmygame", "share.json"))).length;
    expect(retainedCount).toBe(1);

    // 5. Against PRODUCTION_CLOUD, beta.5.15 apex/www cloud URLs in share.json match and normalize on read.
    const apexProject = path.join(home, "apex-project");
    mkdirSync(path.join(apexProject, ".ohmygame"), { recursive: true });
    writeFileSync(path.join(apexProject, "index.html"), "<title>Apex Hop</title>");
    writeFileSync(path.join(apexProject, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(apexProject, ".ohmygame", "share.json"),
      JSON.stringify({ ...saved, cloud: "https://ohmygame.ai", gameId: "game-apex", name: "apex-hop", url: "https://ohmygame.ai/g/apex-hop" }),
    );
    process.env.OMG_CLOUD_URL = "https://cloud.ohmygame.ai";
    try {
      const apexPreview = (await client(apexProject).run("share", {}).catch((cause: ConfirmRequired) => cause)) as ConfirmRequired;
      expect(apexPreview.confirm.data).toMatchObject({ gameId: "game-apex", url: "https://ohmygame.ai/g/apex-hop" });
      expect(JSON.parse(readFileSync(path.join(apexProject, ".ohmygame", "share.json"), "utf8"))).toMatchObject({
        cloud: "https://cloud.ohmygame.ai",
      });
    } finally {
      process.env.OMG_CLOUD_URL = cloud.url;
    }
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

  test("deploymentStatus propagates through community_creator, shares, and community, and clears on republish", async () => {
    write("index.html", "<title>Orbit Dash</title>");
    write("ohmygame.json", "{}");
    await client().run("share", {}, { yes: true });
    cloud.games.get("game-1")!.deploymentStatus = "degraded";
    const creator = (await client().run("community_creator", {})).data as { games: { id: string; deploymentStatus?: string }[] };
    expect(creator.games).toEqual([expect.objectContaining({ id: "game-1", deploymentStatus: "degraded" })]);
    const shares = (await client().run("shares", {})).data as { shares: { id: string; deploymentStatus?: string }[] };
    expect(shares.shares).toEqual([expect.objectContaining({ id: "game-1", deploymentStatus: "degraded" })]);
    const listed = (await client().run("community", { refresh: true })).data as { games: { id: string; deploymentStatus?: string }[] };
    expect(listed.games).toEqual([expect.objectContaining({ id: "game-1", deploymentStatus: "degraded" })]);

    await client().run("share", {}, { yes: true });
    const after = (await client().run("community_creator", {})).data as { games: { id: string; deploymentStatus?: string }[] };
    expect(after.games).toEqual([expect.objectContaining({ id: "game-1", deploymentStatus: "ready" })]);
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

  test("share refuses to auto-install missing dependencies, workspace pending recovery preserves shared node_modules, and buildGame times out", async () => {
    // 1. share with missing dependencies fails fast with `npm install` instead of auto-installing.
    write("ohmygame.json", "{}");
    write("package.json", JSON.stringify({ name: "needs-deps", dependencies: { fake: "1.0.0" }, scripts: { build: "node -e 'process.exit(0)'" } }));
    write("index.html", "<h1>hi</h1>");
    await expect(client().run("share", {}, { yes: true })).rejects.toMatchObject({
      body: { code: "invalid_input", next: "npm install", message: expect.stringContaining("dependencies aren't installed") },
    });

    // 2. Pending install recovery inside a workspace member never wipes the shared workspace node_modules.
    const workspace = path.join(home, "mono");
    const appA = path.join(workspace, "packages", "game-a");
    mkdirSync(path.join(workspace, "node_modules", "sibling-pkg"), { recursive: true });
    writeFileSync(path.join(workspace, "node_modules", "sibling-pkg", "keep.txt"), "safe");
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }));
    mkdirSync(path.join(appA, ".ohmygame"), { recursive: true });
    writeFileSync(
      path.join(appA, "package.json"),
      JSON.stringify({
        name: "game-a",
        dependencies: { "sibling-pkg": "1.0.0" },
        scripts: { build: 'node -e "require(\'fs\').mkdirSync(\'dist\',{recursive:true});require(\'fs\').writeFileSync(\'dist/index.html\',\'<h1>ok</h1>\')"' },
      }),
    );
    writeFileSync(path.join(appA, ".ohmygame", PENDING_INSTALL_MARKER), "2026-12-20T00:00:00.000Z\n");
    // Fake npm on PATH: `install` succeeds without network, `run build` writes dist/index.html via Node (portable across POSIX and Windows).
    const fakeBin = path.join(home, "fake-npm-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpmScript = path.join(fakeBin, "fake-npm.mjs");
    writeFileSync(
      fakeNpmScript,
      'import { mkdirSync, writeFileSync } from "node:fs";\nif (process.argv[2] === "run") { mkdirSync("dist", { recursive: true }); writeFileSync("dist/index.html", "<h1>ok</h1>"); }\n',
    );
    const npmBin = path.join(fakeBin, process.platform === "win32" ? "npm.cmd" : "npm");
    writeFileSync(
      npmBin,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${fakeNpmScript}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${fakeNpmScript}" "$@"\n`,
    );
    if (process.platform !== "win32") chmodSync(npmBin, 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${fakeBin}${path.delimiter}${oldPath ?? ""}`;
    try {
      await buildGame(appA, new AbortController().signal, { install: true });
      expect(existsSync(path.join(appA, "dist", "index.html"))).toBe(true);
      expect(readFileSync(path.join(workspace, "node_modules", "sibling-pkg", "keep.txt"), "utf8")).toBe("safe");
      expect(existsSync(path.join(appA, ".ohmygame", PENDING_INSTALL_MARKER))).toBe(false);
    } finally {
      process.env.PATH = oldPath;
    }

    // 3. buildGame enforces buildTimeoutMs and fails cleanly on hung build scripts, and already-aborted ensurePlayable never starts a build.
    const hung = path.join(home, "hung-build");
    mkdirSync(hung, { recursive: true });
    const abortedMarker = path.join(hung, "should-not-run");
    writeFileSync(
      path.join(hung, "hang.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(abortedMarker)}, "x");\nprocess.stderr.write("\\x1b[33mStuck\\x1b[0m Bearer hung_secret_123456\\n");\nsetTimeout(() => {}, 10000);\n`,
    );
    writeFileSync(
      path.join(hung, "package.json"),
      JSON.stringify({ name: "hung", scripts: { build: "node hang.mjs" } }),
    );
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      ensurePlayable(home, engine!.catalog, hung, { home, cwd: hung, signal: alreadyAborted.signal, progress: () => {} }, { rebuild: true }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(existsSync(abortedMarker)).toBe(false);
    let timeoutFailure: { code?: string; message?: string } | undefined;
    try {
      await buildGame(hung, new AbortController().signal, { buildTimeoutMs: 250 });
    } catch (cause) {
      timeoutFailure = cause as { code?: string; message?: string };
    }
    expect(timeoutFailure).toMatchObject({ code: "failed", message: expect.stringContaining("timed out") });
    expect(timeoutFailure?.message).not.toContain("\u001b");
    expect(timeoutFailure?.message).not.toContain("hung_secret_123456");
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
