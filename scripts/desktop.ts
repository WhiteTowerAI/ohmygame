// `bun run check:desktop [--no-build] [--shot <file.png>]`: lints and builds the desktop shell (apps/desktop), then
// tries it in a temp home: it must start the engine through `omg` and load the web UI, and show its own page when
// `omg` is missing. Separate from `bun run check`: Tauri's first build takes minutes. --shot (Windows; CI uses it)
// saves the screen with the shell's window on it, a few seconds after it loaded.
//
// WebKit keeps an unbundled program's data in ~/Library/{Caches,WebKit}/ohmygame-desktop, WebView2 in
// %LOCALAPPDATA%\ai.ohmygame.desktop; folders this run made there are deleted afterwards.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "no-build": { type: "boolean" }, shot: { type: "string" } } });
const exe = process.platform === "win32" ? ".exe" : "";
const repo = path.resolve(import.meta.dirname, "..");
const crate = path.join(repo, "apps/desktop");
// An unoptimized build without debug assertions (apps/desktop/Cargo.toml): as quick as a dev build, no console as shipped.
const PROFILE = "check-desktop";
const shell = path.join(crate, `target/${PROFILE}/ohmygame-desktop${exe}`);
const omgBinary = path.join(repo, `crates/omg/target/debug/omg${exe}`);
const step = (message: string) => process.stderr.write(`${message}\n`);

if (!values["no-build"]) {
  step("Linting, testing, and building the desktop shell");
  execFileSync("cargo", ["clippy", "-q", "--profile", PROFILE, "--", "-D", "warnings"], { cwd: crate, stdio: "inherit" });
  execFileSync("cargo", ["test", "-q"], { cwd: crate, stdio: "inherit" });
  execFileSync("cargo", ["build", "-q", "--profile", PROFILE], { cwd: crate, stdio: "inherit" });
  execFileSync("cargo", ["build", "-q", "--manifest-path", path.join(repo, "crates/omg/Cargo.toml")], { stdio: "inherit" });
}

const webkitData =
  process.platform === "darwin"
    ? ["Caches", "WebKit"].map((folder) => path.join(os.homedir(), "Library", folder, "ohmygame-desktop"))
    : process.platform === "win32" && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "ai.ohmygame.desktop")]
      : [];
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

/** The first page the shell loaded and the appearance notifications it received. */
function firstPage(extra: Record<string, string>): { page: string; appearances: string[] } {
  const result = spawnSync(shell, [], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`The shell failed (${result.status ?? result.signal}):\n${result.stderr}`);
  const lines = result.stdout.split("\n");
  if (extra.OMG_DESKTOP_SMOKE_TRAY && !lines.some((line) => line.trimEnd() === "checked game view in the tray")) throw new Error("The shell did not finish the tray check.");
  const line = lines.find((text) => text.startsWith("loaded "));
  if (!line) throw new Error(`The shell loaded nothing (${result.status ?? result.signal}):\n${result.stdout}${result.stderr}`);
  const appearances = lines.filter((text) => text.startsWith("appearance ")).map((text) => text.slice("appearance ".length).trimEnd());
  return { page: line.slice("loaded ".length), appearances };
}

try {
  const { page, appearances } = firstPage({ OMG_BIN: omgBinary });
  if (!/^http:\/\/127\.0\.0\.1:\d+\/login$/.test(page.replace(/#.*/, ""))) throw new Error(`Expected the engine's sign-in page, got ${page}`);
  if (spawnSync(omgBinary, ["status", "--no-start"], { env }).status !== 0) throw new Error("The engine the shell started isn't running.");
  step(`  started the engine and loaded ${page.replace(/#.*/, "#…")}`);
  // Reporting the appearance once must not trigger extra page loads and send it again.
  if (appearances.length !== 1 || appearances[0] !== "system") throw new Error(`Expected one "system" appearance notification, got ${JSON.stringify(appearances)}`);
  step("  the page told the shell its appearance once");

  const missing = firstPage({ OMG_BIN: path.join(temp, "no-omg") }).page;
  if (!missing.includes("index.html?error=Could+not+run")) throw new Error(`Expected the shell's own error page, got ${missing}`);
  step("  without omg: its own page says so");
  if (process.platform === "win32" && !values["no-build"]) {
    firstPage({ OMG_BIN: omgBinary, OMG_DESKTOP_SMOKE_TRAY: "1" });
    step("  the native game view hides and restores with the window");
  }
  if (values.shot) await shot(values.shot);
} finally {
  spawnSync(omgBinary, ["stop", "--no-start"], { env });
  rmSync(temp, { recursive: true, force: true });
  for (const folder of webkitData) if (!existed.has(folder)) rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
}

/** The screen, a few seconds after the shell's window loaded the web UI. */
async function shot(file: string): Promise<void> {
  if (process.platform !== "win32") throw new Error("--shot is for Windows");
  const child = spawn(shell, [], { env: { ...env, OMG_BIN: omgBinary, OMG_DESKTOP_SMOKE_HOLD: "15000" }, stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      said += chunk;
      if (said.includes("loaded ")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`The shell quit (${code}) before it loaded:\n${said}`)));
  });
  // Signed in, the page goes on to Home and draws it.
  await new Promise((resolve) => setTimeout(resolve, 6000));
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const target = path.resolve(file).replaceAll("'", "''");
  execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $p = New-Object System.Drawing.Bitmap $b.Width, $b.Height; [System.Drawing.Graphics]::FromImage($p).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $p.Save('${target}')`]);
  step(`  screenshot: ${file}`);
  await new Promise((resolve) => child.once("exit", resolve));
}
