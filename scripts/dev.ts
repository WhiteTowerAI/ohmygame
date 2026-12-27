// `bun run dev [--desktop] [--no-browser]`: run this checkout's engine and Vite, opening the page signed in. Ctrl-C stops both.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { listenSteadily } from "../packages/engine/src/core/listen.ts";
import { killProgram } from "../packages/engine/src/core/process.ts";
import { readText, writeStored } from "../packages/engine/src/core/stored.ts";
import { openBrowser } from "../packages/engine/src/core/web.ts";
import { PRODUCTION_CLOUD } from "../packages/engine/src/share/sdk.ts";

const { values } = parseArgs({ options: { desktop: { type: "boolean" }, "no-browser": { type: "boolean" } } });
const repo = path.resolve(import.meta.dirname, "..");
const exe = process.platform === "win32" ? ".exe" : "";
const omg = path.join(repo, `crates/omg/target/debug/omg${exe}`);
const configured = process.env.OMG_HOME?.trim();
const home = path.resolve(configured ? configured.replace(/^~(?=$|[\\/])/, os.homedir()) : path.join(os.homedir(), ".ohmygame-dev"));
mkdirSync(home, { recursive: true });
const siblingExamples = path.resolve(repo, "../ohmygame-examples");
const localExamples = !process.env.OMG_EXAMPLES_URL && existsSync(path.join(siblingExamples, "catalog.json")) ? { OMG_EXAMPLES_URL: siblingExamples } : {};
const env = { ...process.env, OMG_HOME: home, OMG_KEYCHAIN: process.env.OMG_KEYCHAIN || "file", OMG_CLOUD_URL: process.env.OMG_CLOUD_URL || PRODUCTION_CLOUD, ...localExamples };
const say = (message: string) => process.stderr.write(`${message}\n`);

function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.error?.message})`);
  return result.stdout;
}

const children: ChildProcess[] = [];
let stopping: Promise<never> | undefined;

async function closeChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  if (child.connected) child.disconnect();
  else void killProgram(child);
  await exited.catch(() => killProgram(child, "SIGKILL"));
}

const stop = (code: number) => (stopping ??= Promise.all(children.map(closeChild)).then(() => process.exit(code)));

function follow(child: ChildProcess, name: string, service = true): ChildProcess {
  children.push(child);
  child.once("error", (cause) => {
    if (!stopping) say(`${name}: ${cause.message}`);
    void stop(1);
  });
  child.once("exit", (code, signal) => {
    if (!stopping && (service || code !== 0)) say(`${name} stopped (${signal ?? code}).`);
    void stop(service || code !== 0 ? 1 : 0);
  });
  return child;
}

async function ready(child: ChildProcess, name: string): Promise<string> {
  const [address] = (await once(child, "message", { signal: AbortSignal.timeout(60_000) }).catch((cause: unknown) => {
    if ((cause as Error).name === "AbortError") throw new Error(`${name} did not start within 60 seconds.`);
    throw cause;
  })) as unknown[];
  if (typeof address !== "string") throw new Error(`${name} did not report its address.`);
  return address;
}

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
try {
  say(`Home: ${home}`);
  say("Building omg");
  run("cargo", ["build", "-q", "--manifest-path", path.join(repo, "crates/omg/Cargo.toml")]);

  // Own the actual process. The engine's home lock refuses a second launcher or an already-running engine.
  const entry = process.env.OMG_ENGINE || path.join(repo, "packages/engine/src/main.ts");
  const engine = follow(spawn(process.env.OMG_NODE || process.execPath, ["--disable-warning=ExperimentalWarning", entry, "serve", "--idle-timeout", "30"], {
    cwd: home,
    env: { ...env, OMG_CLI: omg },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  }), "The engine");
  const engineUrl = await ready(engine, "The engine");
  const signIn = new URL((JSON.parse(run(omg, ["open", "--no-start", "--no-browser", "--json"])) as { result: { data: { url: string } } }).result.data.url);
  if (signIn.origin !== engineUrl) throw new Error("The engine changed before sign-in.");

  // Reuse the browser's origin when possible, so it finds its saved preferences.
  const portFile = path.join(home, "dev-web-port");
  const saved = Number(readText(portFile));
  const remembered = Number.isInteger(saved) && saved > 0 && saved <= 65_535 ? saved : undefined;
  const socket = createServer();
  const { port, keep } = await listenSteadily(socket, "127.0.0.1", remembered);
  await new Promise<void>((closed) => socket.close(() => closed()));
  if (stopping) await stopping;

  const vite = follow(spawn(process.execPath, [path.join(repo, "apps/web/dev-server.ts"), String(port)], {
    cwd: path.join(repo, "apps/web"),
    env: { ...env, OMG_ENGINE_URL: engineUrl },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  }), "The web UI dev server");
  const page = await ready(vite, "The web UI dev server");
  if (stopping) await stopping;
  if (keep && port !== remembered) writeStored(portFile, port);

  if (values.desktop) {
    say("Building and starting the desktop shell");
    const shell = spawn("cargo", ["run", "-q", "--manifest-path", path.join(repo, "apps/desktop/Cargo.toml")], {
      env: { ...env, OMG_BIN: omg, OMG_DESKTOP_DEV_URL: page },
      stdio: "inherit",
    });
    follow(shell, "The desktop shell", false);
  } else {
    const url = `${page}/login${signIn.hash}`;
    if (values["no-browser"] || process.env.OMG_NO_BROWSER === "1" || !process.stdin.isTTY || !openBrowser(url)) say(`Open ${url}`);
  }
  say("Ctrl-C stops the dev server and the engine.");
} catch (cause) {
  if (!stopping) say(cause instanceof Error ? cause.message : String(cause));
  await stop(1);
}
