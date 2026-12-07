// H6: three ways to ship the engine, each built into the system temp folder, measured and tried, then deleted.
//
//   node experiments/H6/build.ts [--keep] [--runs 5]
//
// A  Node runtime + bundle: a copy of this Node, the engine bundled by Bun into one ESM file.
// B  Node single executable (SEA): the bundle as CommonJS injected into a copy of this Node with postject.
// C  `bun build --compile`: one Bun executable.
//
// All three keep playwright-core as files next to the engine (bundled, it loads its own package.json and
// browsers.json from the build machine's path), and the web UI and the new-game template as files. Bundling
// bakes the build machine's path into `import.meta.dirname` for B and C, so their bundles are patched to look
// next to the executable instead: the change task 2 makes in the engine itself.
//
// Each variant is tried through the real `omg` CLI with its own home: cold `omg status` (engine stopped first),
// warm `omg status`, `omg new`, `omg play` (with Playwright's browser if downloaded, then with the installed Chrome), the web UI. Nothing listens on the
// LAN; no sign-in or cloud is touched.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { keep: { type: "boolean" }, runs: { type: "string", default: "5" } } });
const RUNS = Number(values.runs);
const repo = path.resolve(import.meta.dirname, "../..");
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-h6-")));
const cli = path.join(repo, "crates/omg/target/release/omg");
const web = path.join(repo, "apps/web/dist");
const template = path.join(repo, "packages/engine/src/project/templates");
const playwright = realpathSync(path.join(repo, "packages/engine/node_modules/playwright-core"));
const entry = path.join(repo, "packages/engine/src/main.ts");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const result = spawnSync(command, args, { cwd: options.cwd ?? repo, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

const timed = <T>(work: () => T): [T, number] => {
  const started = performance.now();
  const value = work();
  return [value, performance.now() - started];
};
const median = (numbers: number[]) => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)]!;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const bytesIn = (folder: string) => Number(run("du", ["-sk", folder]).split("\t")[0]) * 1024;
const packed = (folder: string) => Number(execFileSync("sh", ["-c", `tar -czf - -C "${folder}" . | wc -c`], { encoding: "utf8" }).trim());

/** The engine's files that stay files: web UI, template, playwright-core. */
function engineFiles(folder: string) {
  mkdirSync(path.join(folder, "node_modules"), { recursive: true });
  cpSync(web, path.join(folder, "web"), { recursive: true });
  cpSync(template, path.join(folder, "templates"), { recursive: true });
  cpSync(playwright, path.join(folder, "node_modules/playwright-core"), { recursive: true, dereference: true });
}

/** `omg` runs `$OMG_NODE <entry> serve …`; this runs the entry itself, for single executables. */
function launcher(folder: string): string {
  const file = path.join(folder, "launch");
  writeFileSync(file, '#!/bin/sh\nprogram="$1"\nshift\nexec "$program" "$@"\n');
  chmodSync(file, 0o755);
  return file;
}

interface Variant {
  name: string;
  folder: string;
  /** What `omg` needs besides its home. */
  env: NodeJS.ProcessEnv;
  buildMs: number;
  notes: string[];
}

function layout(name: string): { folder: string; engine: string } {
  const folder = path.join(work, name);
  const engine = path.join(folder, "lib/omg/engine");
  mkdirSync(path.join(folder, "bin"), { recursive: true });
  mkdirSync(engine, { recursive: true });
  copyFileSync(cli, path.join(folder, "bin/omg"));
  engineFiles(engine);
  return { folder, engine };
}

function buildA(): Variant {
  const [variant, buildMs] = timed(() => {
    const { folder, engine } = layout("A-node-runtime");
    run("bun", ["build", entry, "--target=node", "--format=esm", "--external", "playwright-core", "--outfile", path.join(engine, "main.mjs")]);
    copyFileSync(process.execPath, path.join(folder, "lib/omg/node"));
    // `omg` finds lib/omg/engine/main.mjs next to itself already.
    return { folder, env: { OMG_NODE: path.join(folder, "lib/omg/node"), OMG_WEB_DIR: path.join(engine, "web") } };
  });
  return { name: "A  Node runtime + bundle", ...variant, buildMs, notes: [] };
}

/** Bundled as CommonJS, `import.meta.dirname` becomes the build machine's folder: each source folder's name. */
function lookNextToExecutable(file: string) {
  const code = readFileSync(file, "utf8");
  const baked = new RegExp(`"${path.join(repo, "packages/engine/src").replace(/[/.]/g, "\\$&")}[^"]*"`, "g");
  const patched = code.replace(baked, 'require("node:path").dirname(process.execPath)');
  if (patched === code) throw new Error(`Nothing to patch in ${file}`);
  writeFileSync(file, patched);
}

function buildB(): Variant {
  const [variant, buildMs] = timed(() => {
    const { folder, engine } = layout("B-node-sea");
    const scratch = path.join(work, "sea");
    mkdirSync(scratch);
    const bundle = path.join(scratch, "main.cjs");
    // Node's single executables only run CommonJS (ESM arrives in Node 25), and `require` there only knows
    // built-in modules: playwright-core needs a real one.
    run("bun", ["build", entry, "--target=node", "--format=cjs", "--external", "playwright-core", "--banner", 'require = require("node:module").createRequire(process.execPath);', "--outfile", bundle]);
    lookNextToExecutable(bundle);
    const blob = path.join(scratch, "sea.blob");
    writeFileSync(path.join(scratch, "sea.json"), JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: true }));
    run(process.execPath, ["--experimental-sea-config", path.join(scratch, "sea.json")]);
    const program = path.join(engine, "omg-engine");
    copyFileSync(process.execPath, program);
    if (process.platform === "darwin") run("codesign", ["--remove-signature", program]);
    run("bunx", ["postject@1.0.0-alpha.6", program, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : [])]);
    if (process.platform === "darwin") run("codesign", ["--sign", "-", program]);
    rmSync(scratch, { recursive: true });
    return { folder, env: { OMG_NODE: launcher(engine), OMG_ENGINE: program, OMG_WEB_DIR: path.join(engine, "web") } };
  });
  return { name: "B  Node single executable", ...variant, buildMs, notes: [] };
}

function buildC(): Variant {
  const [variant, buildMs] = timed(() => {
    const { folder, engine } = layout("C-bun-compile");
    const scratch = path.join(work, "bun");
    mkdirSync(scratch);
    const bundle = path.join(scratch, "main.mjs");
    run("bun", ["build", entry, "--target=node", "--format=esm", "--external", "playwright-core", "--outfile", bundle]);
    // A compiled program resolves packages from Bun's virtual folder, so playwright-core is required from
    // the real one next to it.
    const code = readFileSync(bundle, "utf8")
      .replaceAll("import.meta.dirname", "__executableFolder(process.execPath)")
      .replace('import { chromium } from "playwright-core";', 'const { chromium } = __createRequire(__executableFolder(process.execPath) + "/")("playwright-core");');
    if (!code.includes("__createRequire(")) throw new Error("The playwright-core import changed; update the patch.");
    writeFileSync(bundle, `import { dirname as __executableFolder } from "node:path";\nimport { createRequire as __createRequire } from "node:module";\n${code}`);
    const program = path.join(engine, "omg-engine");
    run("bun", ["build", bundle, "--compile", "--external", "playwright-core", "--outfile", program]);
    rmSync(scratch, { recursive: true });
    return { folder, env: { OMG_NODE: launcher(engine), OMG_ENGINE: program, OMG_WEB_DIR: path.join(engine, "web") } };
  });
  return { name: "C  bun build --compile", ...variant, buildMs, notes: [] };
}

interface Measured {
  name: string;
  bytes: number;
  packedBytes: number;
  largest: string;
  buildMs: number;
  coldMs: number;
  warmMs: number;
  rssKb: number;
  newGame: string;
  play: string;
  playMs: number;
  playChrome: string;
  webUi: string;
  pathsBaked: number;
  notes: string[];
}

function measure(variant: Variant): Measured {
  const home = path.join(work, `home-${variant.name[0]}`);
  const games = path.join(work, `games-${variant.name[0]}`);
  mkdirSync(games, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, OMG_HOME: home, OMG_LAN_ADDRESS: "127.0.0.1", OMG_NO_BROWSER: "1", ...variant.env };
  for (const name of ["OMG_ENGINE", "OMG_NODE", "OMG_WEB_DIR"]) if (!(name in variant.env)) delete env[name];
  const omg = (args: string[], cwd = games) => run(path.join(variant.folder, "bin/omg"), args, { cwd, env });
  const stop = () => {
    spawnSync(path.join(variant.folder, "bin/omg"), ["stop", "--no-start"], { env, encoding: "utf8" });
    for (let tries = 0; tries < 100 && existsSync(path.join(home, "run/endpoint.json")); tries++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  };

  // Once to create the home, then cold starts.
  omg(["status"]);
  const cold: number[] = [];
  for (let index = 0; index < RUNS; index++) {
    stop();
    cold.push(timed(() => omg(["status"]))[1]);
  }
  const warm = Array.from({ length: RUNS }, () => timed(() => omg(["status"]))[1]);
  const status = JSON.parse(omg(["status", "--json"])) as { result: { data: { pid: number } } };
  const rssKb = Number(run("ps", ["-o", "rss=", "-p", String(status.result.data.pid)]).trim());

  let newGame = "ok";
  try {
    omg(["new", "h6-game"]);
    if (!existsSync(path.join(games, "h6-game/index.html"))) newGame = "no index.html";
  } catch (cause) {
    newGame = `failed: ${String(cause).split("\n").slice(0, 3).join(" ")}`;
  }
  let play = "skipped";
  let playMs = 0;
  if (newGame === "ok") {
    try {
      const [out, ms] = timed(() => omg(["play", "--settle", "300", "--step", "press Space"], path.join(games, "h6-game")));
      play = out.startsWith("Played") ? "ok" : out.split("\n")[0]!;
      playMs = ms;
    } catch (cause) {
      play = `failed: ${String(cause).split("\n").slice(0, 4).join(" ")}`;
    }
  }
  // Again with the installed Chrome, as on a machine without Playwright's browsers.
  let playChrome = "no Chrome installed";
  if (newGame === "ok" && existsSync(CHROME)) {
    stop();
    const withChrome = { ...env, OMG_BROWSER: CHROME };
    const result = spawnSync(path.join(variant.folder, "bin/omg"), ["play", "--settle", "300", "--step", "press Space"], { cwd: path.join(games, "h6-game"), env: withChrome, encoding: "utf8" });
    playChrome = result.stdout.startsWith("Played") ? "ok" : `failed: ${(result.stdout + result.stderr).split("\n").slice(0, 3).join(" ")}`;
    stop();
    run(path.join(variant.folder, "bin/omg"), ["status"], { env });
  }
  const endpoint = JSON.parse(readFileSync(path.join(home, "run/endpoint.json"), "utf8")) as { url: string };
  const page = spawnSync("curl", ["-s", endpoint.url + "/"], { encoding: "utf8" }).stdout;
  const webUi = /<script[^>]+type="module"/.test(page) ? "ok" : `unexpected: ${page.slice(0, 80)}`;
  stop();

  // Paths only this machine has: in the engine program itself (not playwright-core's own files).
  const engine = path.join(variant.folder, "lib/omg/engine");
  const program = existsSync(path.join(engine, "main.mjs")) ? path.join(engine, "main.mjs") : path.join(engine, "omg-engine");
  const pathsBaked = Number(spawnSync("sh", ["-c", `strings "${program}" | grep -c "${repo}"`], { encoding: "utf8" }).stdout.trim() || 0);

  const sizes = ["bin/omg", "lib/omg/node", "lib/omg/engine/omg-engine", "lib/omg/engine/main.mjs", "lib/omg/engine/node_modules", "lib/omg/engine/web"]
    .filter((file) => existsSync(path.join(variant.folder, file)))
    .map((file) => `${file.replace("lib/omg/", "")} ${mb(statSync(path.join(variant.folder, file)).isDirectory() ? bytesIn(path.join(variant.folder, file)) : statSync(path.join(variant.folder, file)).size)}`);

  return {
    name: variant.name,
    bytes: bytesIn(variant.folder),
    packedBytes: packed(variant.folder),
    largest: sizes.join(", "),
    buildMs: variant.buildMs,
    coldMs: median(cold),
    warmMs: median(warm),
    rssKb,
    newGame,
    play,
    playMs,
    playChrome,
    webUi,
    pathsBaked,
    notes: variant.notes,
  };
}

try {
  if (!existsSync(path.join(web, "index.html"))) run("bun", ["run", "build:web"]);
  if (!existsSync(cli)) run("bun", ["run", "build:cli"]);
  const results: Measured[] = [];
  for (const build of [buildA, buildB, buildC]) {
    const variant = build();
    process.stderr.write(`built ${variant.name} in ${(variant.buildMs / 1000).toFixed(1)} s; measuring\n`);
    results.push(measure(variant));
  }
  const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  const lines = [
    `${os.type()} ${os.arch()} · Node ${process.versions.node} · Bun ${run("bun", ["--version"]).trim()} · median of ${RUNS}`,
    "",
    row(["", ...results.map((result) => result.name)]),
    row(["---", ...results.map(() => "---")]),
    row(["On disk", ...results.map((result) => mb(result.bytes))]),
    row(["Download (tar.gz)", ...results.map((result) => mb(result.packedBytes))]),
    row(["Parts", ...results.map((result) => result.largest)]),
    row(["Build", ...results.map((result) => `${(result.buildMs / 1000).toFixed(1)} s`)]),
    row(["Cold `omg status`", ...results.map((result) => `${Math.round(result.coldMs)} ms`)]),
    row(["Warm `omg status`", ...results.map((result) => `${Math.round(result.warmMs)} ms`)]),
    row(["Engine memory (RSS)", ...results.map((result) => mb(result.rssKb * 1024))]),
    row(["`omg new`", ...results.map((result) => result.newGame)]),
    row(["`omg play`", ...results.map((result) => (result.play === "ok" ? `ok, ${(result.playMs / 1000).toFixed(1)} s` : result.play))]),
    row(["`omg play`, installed Chrome", ...results.map((result) => result.playChrome)]),
    row(["Web UI", ...results.map((result) => result.webUi)]),
    row(["This machine's paths in the program", ...results.map((result) => result.pathsBaked)]),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
} finally {
  if (values.keep) process.stderr.write(`kept ${work}\n`);
  else rmSync(work, { recursive: true, force: true });
}
