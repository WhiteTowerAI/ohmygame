// `bun run check:desktop [--no-build]`: lints and builds the desktop shell (apps/desktop), then tries it in a temp
// home: it must start the engine through `omg` and load the web UI, and show its own page when `omg` is missing.
// Separate from `bun run check`: Tauri's first build takes minutes.
//
// WebKit keeps an unbundled program's data in ~/Library/{Caches,WebKit}/ohmygame-desktop; folders this run made
// there are deleted afterwards.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "no-build": { type: "boolean" } } });
const repo = path.resolve(import.meta.dirname, "..");
const crate = path.join(repo, "apps/desktop");
const shell = path.join(crate, "target/release/ohmygame-desktop");
const omgBinary = path.join(repo, "crates/omg/target/debug/omg");
const step = (message: string) => process.stderr.write(`${message}\n`);

if (!values["no-build"]) {
  step("Linting and building the desktop shell");
  execFileSync("cargo", ["clippy", "-q", "--release", "--", "-D", "warnings"], { cwd: crate, stdio: "inherit" });
  execFileSync("cargo", ["build", "-q", "--release"], { cwd: crate, stdio: "inherit" });
  execFileSync("cargo", ["build", "-q", "--manifest-path", path.join(repo, "crates/omg/Cargo.toml")], { stdio: "inherit" });
}

const webkitData = process.platform === "darwin" ? ["Caches", "WebKit"].map((folder) => path.join(os.homedir(), "Library", folder, "ohmygame-desktop")) : [];
const existed = new Set(webkitData.filter((folder) => existsSync(folder)));
const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-desktop-")));
const env = {
  ...process.env,
  OMG_HOME: path.join(temp, "home"),
  OMG_NODE: process.execPath,
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  OMG_NO_BROWSER: "1",
  OMG_DESKTOP_SMOKE: "1",
};

/** The first page the shell loaded, and the appearance the page told it (Settings → Appearance), if it did. */
function firstPage(extra: Record<string, string>): { page: string; appearance?: string } {
  const result = spawnSync(shell, [], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  const lines = result.stdout.split("\n");
  const line = lines.find((text) => text.startsWith("loaded "));
  if (!line) throw new Error(`The shell loaded nothing (${result.status ?? result.signal}):\n${result.stdout}${result.stderr}`);
  const appearance = lines.find((text) => text.startsWith("appearance "))?.slice("appearance ".length);
  return { page: line.slice("loaded ".length), ...(appearance ? { appearance } : {}) };
}

try {
  const { page, appearance } = firstPage({ OMG_BIN: omgBinary });
  if (!/^http:\/\/127\.0\.0\.1:\d+\/login$/.test(page.replace(/#.*/, ""))) throw new Error(`Expected the engine's sign-in page, got ${page}`);
  if (spawnSync(omgBinary, ["status", "--no-start"], { env }).status !== 0) throw new Error("The engine the shell started isn't running.");
  step(`  started the engine and loaded ${page.replace(/#.*/, "#…")}`);
  // The window's title bar follows the page's appearance: the page says which once the shell marks it.
  if (appearance !== "system") throw new Error(`Expected the page to tell the shell its appearance ("system"), got ${appearance ?? "nothing"}`);
  step("  the page told the shell its appearance");

  const missing = firstPage({ OMG_BIN: path.join(temp, "no-omg") }).page;
  if (!missing.includes("index.html?error=Could+not+run")) throw new Error(`Expected the shell's own error page, got ${missing}`);
  step("  without omg: its own page says so");
} finally {
  spawnSync(omgBinary, ["stop", "--no-start"], { env });
  rmSync(temp, { recursive: true, force: true });
  for (const folder of webkitData) if (!existed.has(folder)) rmSync(folder, { recursive: true, force: true });
}
