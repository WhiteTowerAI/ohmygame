// H8: how thin a desktop shell can be. Builds the smallest Electron and Tauri shells that open a page, in the system
// temp folder, and measures them opening a game's preview; then renders the web UI in WebKit (what Tauri uses on
// macOS and Linux, and what iPhones use), since a Tauri shell would show it there. Deletes everything afterwards.
//
//   cargo build --manifest-path crates/omg/Cargo.toml && node experiments/H8/run.ts [--runs 5] [--webkit <pw_run.sh>]
//
// Needs network once for Electron (npm) and Tauri's crates, unless cached; the first Tauri build takes minutes.
// Screenshots go to experiments/H8/screens. Electron's profile stays in the temp folder; WebKit's data for the
// Tauri shell (~/Library/Caches/h8-tauri, ~/Library/WebKit/h8-tauri) is deleted at the end.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { writePicture } from "../../packages/engine/src/index.ts";

const { values } = parseArgs({ options: { runs: { type: "string", default: "5" }, webkit: { type: "string" } } });
const RUNS = Number(values.runs);
// The version the old app ships, already in Electron's download cache here.
const ELECTRON = "44.9.0";
const repo = path.resolve(import.meta.dirname, "../..");
// The engine's playwright-core: only the engine lists it.
const { webkit } = createRequire(path.join(repo, "packages/engine/package.json"))("playwright-core") as typeof import("../../packages/engine/node_modules/playwright-core/index.js");
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-h8-")));
const screens = path.join(import.meta.dirname, "screens");
const env = { ...process.env, OMG_HOME: path.join(work, "home"), OMG_NODE: process.execPath, OMG_NO_BROWSER: "1", OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1" };
const omgBinary = path.join(repo, "crates/omg/target/debug/omg");
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();
const median = (numbers: number[]) => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)]!;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const bytesIn = (target: string) => Number(execFileSync("du", ["-sk", target], { encoding: "utf8" }).split("\t")[0]) * 1024;

function electronShell(): { command: string; args: string[]; bytes: number; buildMs: number } {
  const started = performance.now();
  const folder = path.join(work, "electron");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "h8-electron", private: true, main: "main.js" }));
  writeFileSync(
    path.join(folder, "main.js"),
    `const { app, BrowserWindow, Tray, nativeImage } = require("electron");
// Its profile stays in the temp folder, not in ~/Library/Application Support.
app.setPath("userData", require("node:path").join(__dirname, "profile"));
app.whenReady().then(() => {
  new Tray(nativeImage.createEmpty());
  const win = new BrowserWindow({ width: 1200, height: 800, title: "H8" });
  win.webContents.once("did-finish-load", () => {
    console.log("loaded");
    setTimeout(() => {
      const kb = app.getAppMetrics().reduce((sum, metric) => sum + metric.memory.workingSetSize, 0);
      console.log("memory " + kb);
      app.quit();
    }, 3000);
  });
  win.loadURL(process.env.H8_URL);
});
`,
  );
  execFileSync("npm", ["install", "--no-save", "--no-audit", "--no-fund", `electron@${ELECTRON}`], { cwd: folder, stdio: "ignore" });
  // npm doesn't always run its install script; it fetches the app (from the cache when there).
  execFileSync(process.execPath, [path.join(folder, "node_modules/electron/install.js")], { cwd: folder, stdio: "ignore" });
  const appBundle = path.join(folder, "node_modules/electron/dist/Electron.app");
  return { command: path.join(appBundle, "Contents/MacOS/Electron"), args: [folder], bytes: bytesIn(appBundle), buildMs: performance.now() - started };
}

const icon = (file: string) => writePicture(file, { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).fill(255) });

async function tauriShell(): Promise<{ command: string; args: string[]; bytes: number; buildMs: number }> {
  const started = performance.now();
  const folder = path.join(work, "tauri");
  mkdirSync(path.join(folder, "src"), { recursive: true });
  mkdirSync(path.join(folder, "icons"));
  mkdirSync(path.join(folder, "dist"));
  await icon(path.join(folder, "icons/icon.png"));
  writeFileSync(path.join(folder, "dist/index.html"), "<!doctype html>");
  writeFileSync(
    path.join(folder, "Cargo.toml"),
    `[package]
name = "h8-tauri"
version = "0.0.0"
edition = "2021"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = ["tray-icon"] }

[profile.release]
strip = true
lto = true
codegen-units = 1
`,
  );
  writeFileSync(path.join(folder, "build.rs"), "fn main() { tauri_build::build() }\n");
  writeFileSync(
    path.join(folder, "tauri.conf.json"),
    JSON.stringify({ productName: "H8", version: "0.0.0", identifier: "ai.ohmygame.next.h8", build: { frontendDist: "dist" }, app: { windows: [], security: { csp: null } }, bundle: { active: false, icon: ["icons/icon.png"] } }),
  );
  writeFileSync(
    path.join(folder, "src/main.rs"),
    `use tauri::{tray::TrayIconBuilder, webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};

fn main() {
    let url: tauri::Url = std::env::var("H8_URL").expect("H8_URL").parse().expect("a URL");
    tauri::Builder::default()
        .setup(move |app| {
            TrayIconBuilder::new().icon(app.default_window_icon().unwrap().clone()).build(app)?;
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.clone()))
                .title("H8")
                .inner_size(1200.0, 800.0)
                .on_page_load(move |_, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        println!("loaded");
                        let handle = handle.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_secs(3));
                            println!("measure");
                            std::thread::sleep(std::time::Duration::from_secs(1));
                            handle.exit(0);
                        });
                    }
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri");
}
`,
  );
  execFileSync("cargo", ["build", "--release", "-q"], { cwd: folder, stdio: "ignore", env: { ...process.env, CARGO_TARGET_DIR: path.join(folder, "target") } });
  const binary = path.join(folder, "target/release/h8-tauri");
  return { command: binary, args: [], bytes: statSync(binary).size, buildMs: performance.now() - started };
}

const webkitProcesses = () =>
  new Map(
    execFileSync("ps", ["-axo", "pid=,rss=,comm="], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(/\s+/, 3))
      .filter((parts) => parts[2]?.includes("com.apple.WebKit."))
      .map((parts) => [Number(parts[0]), Number(parts[1])]),
  );

/** Spawn to "loaded", and memory 3 s later: Electron counts its own processes; for Tauri, its process and the WebKit ones that appeared. */
function launch(shell: { command: string; args: string[] }, url: string): Promise<{ loadMs: number; memoryKb: number }> {
  const before = webkitProcesses();
  const started = performance.now();
  const child = spawn(shell.command, shell.args, { env: { ...process.env, H8_URL: url }, stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve, reject) => {
    let loadMs = 0;
    let buffered = "";
    const timer = setTimeout(() => (child.kill(), reject(new Error(`${shell.command} did not load ${url}`))), 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      for (;;) {
        const end = buffered.indexOf("\n");
        if (end < 0) break;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        if (line === "loaded") loadMs = performance.now() - started;
        if (line.startsWith("memory ")) resolve({ loadMs, memoryKb: Number(line.slice(7)) });
        if (line === "measure") {
          const own = Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).trim());
          const added = [...webkitProcesses()].filter(([pid]) => !before.has(pid)).reduce((sum, [, rss]) => sum + rss, 0);
          resolve({ loadMs, memoryKb: own + added });
        }
      }
    });
    child.once("exit", () => clearTimeout(timer));
  });
}

async function measure(name: string, shell: { command: string; args: string[]; bytes: number; buildMs: number }, url: string) {
  const runs: { loadMs: number; memoryKb: number }[] = [];
  for (let index = 0; index < RUNS; index++) {
    runs.push(await launch(shell, url));
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return { name, bytes: shell.bytes, buildMs: shell.buildMs, loadMs: median(runs.map((run) => run.loadMs)), memoryKb: median(runs.map((run) => run.memoryKb)) };
}

/** The web UI in WebKit: projects and a project with its game, light and dark, and anything it complains about. */
async function webkitPages(executable: string) {
  const browser = await webkit.launch({ executablePath: executable });
  const complaints: string[] = [];
  try {
    for (const scheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      const page = await context.newPage();
      page.on("pageerror", (error) => complaints.push(`${scheme}: page error: ${error.message}`));
      page.on("console", (message) => message.type() === "error" && complaints.push(`${scheme}: console: ${message.text()}`));
      const login = (JSON.parse(omg(["open", "--no-browser", "--json"])) as { result: { data: { url: string } } }).result.data.url;
      await page.goto(login);
      await page.getByText("meteor-run").first().waitFor({ timeout: 10_000 });
      await page.screenshot({ path: path.join(screens, `webkit-projects-${scheme}.png`) });
      await page.getByText("meteor-run").first().click();
      await page.waitForTimeout(2500);
      await page.screenshot({ path: path.join(screens, `webkit-project-${scheme}.png`) });
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return complaints;
}

function findWebkit(): string {
  if (values.webkit) return values.webkit;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const newest = readdirSync(cache).filter((name) => name.startsWith("webkit-")).sort().at(-1);
  if (!newest) throw new Error("No Playwright WebKit downloaded; pass --webkit <pw_run.sh>.");
  return path.join(cache, newest, "pw_run.sh");
}

try {
  mkdirSync(screens, { recursive: true });
  for (const name of ["meteor-run", "tiny-farm"]) {
    omg(["new", name]);
    omg(["play", "--step", "hold right 400", "--settle", "300"], path.join(work, name));
  }
  const preview = (JSON.parse(omg(["preview", "--json"], path.join(work, "meteor-run"))) as { result: { data: { url: string } } }).result.data.url;

  const complaints = await webkitPages(findWebkit());
  process.stderr.write("building the Electron shell\n");
  const electron = electronShell();
  process.stderr.write("building the Tauri shell\n");
  const tauri = await tauriShell();
  const results = [await measure(`Electron ${ELECTRON}`, electron, preview), await measure("Tauri 2", tauri, preview)];

  const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  process.stdout.write(
    [
      `${os.type()} ${os.arch()} · median of ${RUNS} · the page is a game's preview (${preview})`,
      "",
      row(["", ...results.map((result) => result.name)]),
      row(["---", ...results.map(() => "---")]),
      row(["Shell on disk", ...results.map((result) => mb(result.bytes))]),
      row(["Build", ...results.map((result) => `${(result.buildMs / 1000).toFixed(0)} s`)]),
      row(["Start to page loaded", ...results.map((result) => `${Math.round(result.loadMs)} ms`)]),
      row(["Memory, 3 s after", ...results.map((result) => mb(result.memoryKb * 1024))]),
      "",
      `WebKit complaints about the web UI: ${complaints.length ? `\n${complaints.map((line) => `- ${line}`).join("\n")}` : "none"}`,
      "",
    ].join("\n"),
  );
} finally {
  spawnSync(omgBinary, ["stop", "--no-start"], { env });
  rmSync(work, { recursive: true, force: true });
  // WebKit keeps a window's data under the program's name when it isn't an app bundle.
  for (const folder of ["Caches", "WebKit"]) rmSync(path.join(os.homedir(), "Library", folder, "h8-tauri"), { recursive: true, force: true });
}
