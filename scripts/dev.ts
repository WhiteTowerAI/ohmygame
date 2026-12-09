// `bun run dev [--desktop]`: OhMyGame from this checkout, for working on it. Builds `omg`, starts a fresh engine on the
// source in a home of its own (OMG_HOME, else omg-dev in the system temp folder, kept between runs, with the file
// keychain: never ~/.ohmygame), starts the web UI's dev server against it and opens it signed in, in the browser or,
// with --desktop, in the desktop shell (apps/desktop, a debug build). Ctrl-C stops all of it. Engine changes need a
// new run; the page reloads by itself. The source has no package defaults (defaults.json): the community comes from
// OhMyGame's cloud, which anyone may read; signing in and sharing need OMG_AUTH_URL and OMG_AUTH_KEY, from .env.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { killProgram } from "../packages/engine/src/core/process.ts";
import { openBrowser } from "../packages/engine/src/core/web.ts";
import { PRODUCTION_CLOUD } from "../packages/engine/src/share/sdk.ts";

const { values } = parseArgs({ options: { desktop: { type: "boolean" } } });
const repo = path.resolve(import.meta.dirname, "..");
const exe = process.platform === "win32" ? ".exe" : "";
const omg = path.join(repo, `crates/omg/target/debug/omg${exe}`);
const home = process.env.OMG_HOME || path.join(os.tmpdir(), "omg-dev");
mkdirSync(home, { recursive: true });
const env = { ...process.env, OMG_HOME: home, OMG_KEYCHAIN: process.env.OMG_KEYCHAIN || "file", OMG_CLOUD_URL: process.env.OMG_CLOUD_URL || PRODUCTION_CLOUD };
const say = (message: string) => process.stderr.write(`${message}\n`);

function run(command: string, args: string[], cwd = repo): string {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.error?.message})`);
  return result.stdout;
}

/** A port nobody is listening on now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

say("Building omg");
run("cargo", ["build", "-q", "--manifest-path", path.join(repo, "crates/omg/Cargo.toml")]);
// The engine runs the source as it was when it started: a new one for this run.
const stopEngine = () => spawnSync(omg, ["stop", "--no-start"], { env, stdio: "ignore" });
stopEngine();
const children: ChildProcess[] = [];
let stopped: Promise<never> | undefined;
/** Stops what this run started, with everything they started, and the engine; exits with `code`. */
const stop = (code = 0): Promise<never> =>
  (stopped ??= (async () => {
    await Promise.all(children.map((child) => killProgram(child)));
    stopEngine();
    process.exit(code);
  })());
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
const signIn = new URL((JSON.parse(run(omg, ["open", "--no-browser", "--json"])) as { result: { data: { url: string } } }).result.data.url);
say(`Engine on ${signIn.origin}, home ${home}`);

const port = await freePort();
const page = `http://127.0.0.1:${port}`;
const vite = spawn(process.execPath, [path.join(repo, "apps/web/node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  cwd: path.join(repo, "apps/web"),
  env: { ...env, OMG_ENGINE_URL: signIn.origin },
  stdio: ["ignore", "inherit", "inherit"],
});
children.push(vite);
// When it stops, so does the rest: before it is ready (the checkout's already in use, say) or after.
vite.once("exit", (code) => {
  if (!stopped) say(`The web UI's dev server stopped (${code}).`);
  void stop(1);
});
// Ready once it answers (what it prints is colored, and may come in pieces).
while (!(await fetch(page).then(() => true, () => false))) await delay(100);

if (values.desktop) {
  say("Building and starting the desktop shell");
  // It signs in by itself through `omg open`, then shows the dev server instead of the engine's page.
  const shell = spawn("cargo", ["run", "-q", "--manifest-path", path.join(repo, "apps/desktop/Cargo.toml")], {
    env: { ...env, OMG_BIN: omg, OMG_DESKTOP_DEV_URL: page },
    stdio: "inherit",
  });
  children.push(shell);
  shell.once("exit", () => void stop());
} else {
  const url = `${page}/login${signIn.hash}`;
  // OMG_NO_BROWSER=1, as for `omg open`: only printed.
  if (process.env.OMG_NO_BROWSER === "1" || !openBrowser(url)) say(`Open ${url}`);
}
say("Ctrl-C stops the dev server and the engine.");
