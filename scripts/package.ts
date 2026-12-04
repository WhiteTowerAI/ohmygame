// `bun run package [--out dir] [--no-smoke]`: OhMyGame Next as one folder and a .tar.gz of it (with its SHA-256,
// for install.sh), for this platform.
//
//   omg-<os>-<arch>/
//     bin/omg                    the CLI; finds everything below from its real location
//     lib/omg/node               the Node that runs the engine (this one, or OMG_PACKAGE_NODE)
//     lib/omg/engine/main.mjs    the engine, bundled by Bun
//     lib/omg/engine/defaults.json  settings' defaults, from OMG_DEFAULT_AUTH_URL, _AUTH_KEY, _CLOUD_URL
//     lib/omg/engine/template/   what `omg new` copies
//     lib/omg/engine/web/        the web UI
//     lib/omg/engine/node_modules/playwright-core/  as files: bundled, it reads its own files from the build machine
//
// Why this shape: experiments/H6/RESULT.md. Then it tries the package in a temp home with no Node on the PATH,
// through a symlink to bin/omg as the installer makes, and deletes the temp folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, "no-smoke": { type: "boolean" } } });
const repo = path.resolve(import.meta.dirname, "..");
mkdirSync(path.resolve(values.out ?? path.join(repo, "dist")), { recursive: true });
// Real paths: on macOS the temp folder is behind a symlink, and the CLI resolves its own.
const out = realpathSync(path.resolve(values.out ?? path.join(repo, "dist")));
const name = `omg-${process.platform}-${process.arch}`;
const root = path.join(out, name);
const engine = path.join(root, "lib/omg/engine");
const exe = process.platform === "win32" ? ".exe" : "";

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const result = spawnSync(command, args, { cwd: options.cwd ?? repo, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.join(" ")} failed (${result.status ?? result.signal}):\n${result.stdout}${result.stderr}`);
  return result.stdout;
}
const step = (message: string) => process.stderr.write(`${message}\n`);
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

step("Building the web UI and the CLI");
run("bun", ["run", "build:web"]);
run("bun", ["run", "build:cli"]);

rmSync(root, { recursive: true, force: true });
mkdirSync(path.join(root, "bin"), { recursive: true });
mkdirSync(path.join(engine, "node_modules"), { recursive: true });

step("Bundling the engine");
const bundle = path.join(engine, "main.mjs");
run("bun", ["build", path.join(repo, "packages/engine/src/main.ts"), "--target=node", "--format=esm", "--external", "playwright-core", "--outfile", bundle]);
// A path only this machine has would work here and nowhere else.
if (readFileSync(bundle, "utf8").includes(repo)) throw new Error(`The bundle refers to ${repo}; it would only run on this machine.`);

copyFileSync(path.join(repo, `crates/omg/target/release/omg${exe}`), path.join(root, `bin/omg${exe}`));
const node = process.env.OMG_PACKAGE_NODE || process.execPath;
copyFileSync(node, path.join(root, `lib/omg/node${exe}`));
chmodSync(path.join(root, `lib/omg/node${exe}`), 0o755);
cpSync(path.join(repo, "packages/engine/src/project/template"), path.join(engine, "template"), { recursive: true });
cpSync(path.join(repo, "apps/web/dist"), path.join(engine, "web"), { recursive: true });
cpSync(realpathSync(path.join(repo, "packages/engine/node_modules/playwright-core")), path.join(engine, "node_modules/playwright-core"), { recursive: true, dereference: true });

// Public values (the old app's builds take them from CI variables too), kept out of the repository.
const defaults = Object.fromEntries(
  Object.entries({ "auth.url": "OMG_DEFAULT_AUTH_URL", "auth.key": "OMG_DEFAULT_AUTH_KEY", "cloud.url": "OMG_DEFAULT_CLOUD_URL" })
    .filter(([, variable]) => process.env[variable])
    .map(([key, variable]) => [key, process.env[variable]!]),
);
writeFileSync(path.join(engine, "defaults.json"), `${JSON.stringify(defaults, null, 2)}\n`);
const missing = ["auth.url", "auth.key", "cloud.url"].filter((key) => !(key in defaults));
if (missing.length) step(`No default for ${missing.join(", ")}: people set them with omg config set.`);

step("Packing");
const archive = path.join(out, `${name}.tar.gz`);
// No AppleDouble files from macOS's tar.
run("tar", ["-czf", archive, "-C", out, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
// install.sh checks the download against this.
writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${name}.tar.gz\n`);

if (!values["no-smoke"]) smoke();

const size = Number(run("du", ["-sk", root]).split("\t")[0]) * 1024;
process.stdout.write(`${root}  ${mb(size)}\n${archive}  ${mb(statSync(archive).size)}\n`);

/** Uses the package as someone who just installed it would, without Node on the PATH. */
function smoke() {
  step("Trying the package");
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-package-")));
  const home = path.join(temp, "home");
  mkdirSync(path.join(temp, "bin"));
  mkdirSync(path.join(temp, "games"));
  mkdirSync(home);
  const omgPath = path.join(temp, "bin/omg");
  symlinkSync(path.join(root, "bin/omg"), omgPath);
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: os.tmpdir(), OMG_HOME: path.join(home, ".ohmygame-next"), OMG_LAN_ADDRESS: "127.0.0.1", OMG_NO_BROWSER: "1" };
  const omg = (args: string[], cwd = path.join(temp, "games")) => run(omgPath, args, { cwd, env });
  try {
    const status = JSON.parse(omg(["status", "--json"])) as { result: { data: { pid: number } } };
    const runtime = run("ps", ["-o", "command=", "-p", String(status.result.data.pid)]);
    if (!runtime.startsWith(path.join(root, "lib/omg/node"))) throw new Error(`The engine runs on something else: ${runtime}`);
    const settings = omg(["config", "list"]);
    for (const key of Object.keys(defaults)) if (!settings.includes(`${key} = ${defaults[key]}  (default)`)) throw new Error(`${key}'s default is missing:\n${settings}`);
    omg(["new", "smoke"]);
    if (!existsSync(path.join(temp, "games/smoke/index.html"))) throw new Error("omg new made no game");
    const played = spawnSync(omgPath, ["play", "--settle", "300"], { cwd: path.join(temp, "games/smoke"), env, encoding: "utf8" });
    if (played.stdout.startsWith("Played")) step("  omg play: ok");
    else if (/No Chromium-based browser/.test(played.stderr + played.stdout)) step("  omg play: no browser on this machine, skipped");
    else throw new Error(`omg play failed:\n${played.stdout}${played.stderr}`);
    const endpoint = JSON.parse(readFileSync(path.join(env.OMG_HOME!, "run/endpoint.json"), "utf8")) as { url: string };
    const page = run("curl", ["-s", `${endpoint.url}/`]);
    if (!/<script[^>]+type="module"/.test(page)) throw new Error(`The web UI is missing: ${page.slice(0, 120)}`);
    step("  status, config, new, web UI: ok");
  } finally {
    spawnSync(omgPath, ["stop", "--no-start"], { env });
    for (let tries = 0; tries < 100 && existsSync(path.join(env.OMG_HOME!, "run/endpoint.json")); tries++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    rmSync(temp, { recursive: true, force: true });
  }
}
