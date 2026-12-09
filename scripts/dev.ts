// `bun run dev [--desktop]`: OhMyGame from this checkout, for working on it. Builds `omg`, starts a fresh engine on the
// source in a home of its own (OMG_HOME, else omg-dev in the system temp folder, kept between runs, with the file
// keychain: never ~/.ohmygame), starts the web UI's dev server against it and opens it signed in, in the browser or,
// with --desktop, in the desktop shell (apps/desktop, a debug build). Ctrl-C stops all of it. Engine changes need a
// new run; the page reloads by itself. The source has no package defaults (defaults.json): the community comes from
// OhMyGame's cloud, which anyone may read; signing in and sharing need OMG_AUTH_URL and OMG_AUTH_KEY, from .env.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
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
const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

function run(command: string, args: string[], cwd = repo): string {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.error?.message})`);
  return result.stdout;
}

/** `wanted` when nobody is listening on it now, else any free port. */
const freePort = (wanted = 0): Promise<number> =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", (cause) => (wanted ? resolve(freePort()) : reject(cause)));
    server.listen(wanted, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

say("Building omg");
run("cargo", ["build", "-q", "--manifest-path", path.join(repo, "crates/omg/Cargo.toml")]);
// The engine runs the source as it was when it started: a new one for this run.
const stopEngine = () => spawnSync(omg, ["stop", "--no-start"], { env, stdio: "ignore" });
stopEngine();
const signIn = new URL((JSON.parse(run(omg, ["open", "--no-browser", "--json"])) as { result: { data: { url: string } } }).result.data.url);
say(`Engine on ${signIn.origin}, home ${home}`);

// The page keeps its choices (language, appearance, the sidebar's width, layouts) in the browser, for its address: the
// same port as last run keeps them.
const portFile = path.join(home, "dev-web-port");
const port = await freePort(Number(readText(portFile)) || 0);
writeFileSync(portFile, String(port));
const page = `http://127.0.0.1:${port}`;
const children: ChildProcess[] = [];
const vite = spawn(process.execPath, [path.join(repo, "apps/web/node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  cwd: path.join(repo, "apps/web"),
  env: { ...env, OMG_ENGINE_URL: signIn.origin },
  stdio: ["ignore", "pipe", "inherit"],
});
children.push(vite);
await new Promise<void>((resolve, reject) => {
  vite.once("exit", (code) => reject(new Error(`The web UI's dev server stopped (${code})`)));
  vite.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    process.stdout.write(chunk);
    if (chunk.includes(page)) resolve();
  });
});

if (values.desktop) {
  say("Building and starting the desktop shell");
  // It signs in by itself through `omg open`, then shows the dev server instead of the engine's page.
  const shell = spawn("cargo", ["run", "-q", "--manifest-path", path.join(repo, "apps/desktop/Cargo.toml")], {
    env: { ...env, OMG_BIN: omg, OMG_DESKTOP_DEV_URL: page },
    stdio: "inherit",
  });
  children.push(shell);
  shell.once("exit", () => stop());
} else {
  const url = `${page}/login${signIn.hash}`;
  // OMG_NO_BROWSER=1, as for `omg open`: only printed.
  if (process.env.OMG_NO_BROWSER === "1" || !openBrowser(url)) say(`Open ${url}`);
}
say("Ctrl-C stops the dev server and the engine.");

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill();
  stopEngine();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
