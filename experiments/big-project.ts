// M36 task 2: how long things take in a big project. Makes one in a temp folder (thousands of code files, a few
// hundred MB of pictures and sounds, a canvas board with hundreds of nodes, a long chat with the test entries' fake
// agent) and times what a person waits for: listing its files and assets, a turn that changes a file (the file
// history's snapshot) and undoing it, reading the canvas, exporting it and packing it as `omg share` would, bringing it
// over from the old app with `omg import`, and in a browser: opening the project page, the file tree, filtering it,
// and moving the canvas, with the page's long tasks (main thread busy over 50 ms) counted. Prints a table and fails
// when a target is missed.
//
//   bun run build:web && node experiments/big-project.ts [--files 3000] [--assets-mb 300] [--nodes 300] [--turns 300] [--keep]
//
// Nothing outside the temp folder is touched: HOME is in it too, so `omg import` finds no agent's chats of this computer.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser } from "../packages/engine/src/index.ts";

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(args[at + 1]);
};
const fileCount = option("files", 3000);
const assetsMb = option("assets-mb", 300);
const nodeCount = option("nodes", 300);
const turnCount = option("turns", 300);
const keep = args.includes("--keep");

const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-big-")));
const missing = path.join(work, "not-installed");
const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: path.join(work, "user"),
  OMG_HOME: path.join(work, "home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_TEST_ENTRIES: "1",
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  NO_COLOR: "1",
  OMG_CLAUDE: missing,
  OMG_CODEX: missing,
  OMG_PI: missing,
  OMG_GEMINI: missing,
  OMG_OPENCODE: missing,
  OMG_ANTIGRAVITY: missing,
  OMG_LEGACY_COMMAND: JSON.stringify([process.execPath, path.join(root, "test/fixtures/fake-legacy.ts")]),
  OMG_CLOUD_URL: "http://cloud.invalid",
  OMG_AUTH_URL: "http://auth.invalid",
  OMG_PLUGINS_URL: "http://plugins.invalid",
  OMG_SKILLS_URL: "http://skills.invalid",
};
mkdirSync(env.HOME!, { recursive: true });
const omg = (cwd: string, ...command: string[]) => execFileSync(omgBinary, command, { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
const json = (cwd: string, ...command: string[]) => JSON.parse(omg(cwd, ...command, "--json")).result;

/** A PNG of noise, which doesn't compress: as big on disk as a real picture of its size. */
function noisePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  randomBytes(rows.length).copy(rows);
  for (let row = 0; row < height; row++) rows[row * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}
/** A WAV of noise, `seconds` long, 16-bit mono at 44.1 kHz. */
function noiseWav(seconds: number): Buffer {
  const data = randomBytes(44_100 * 2 * seconds);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(44_100, 24);
  head.writeUInt32LE(88_200, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const size = (target: string): number => {
  const stat = statSync(target);
  return stat.isDirectory() ? readdirSync(target).reduce((sum, name) => sum + size(path.join(target, name)), 0) : stat.size;
};
function time<T>(run: () => T): [number, T] {
  const start = performance.now();
  const result = run();
  return [performance.now() - start, result];
}
/** The middle of `count` runs, in ms. */
function median(count: number, run: () => unknown): number {
  const samples = Array.from({ length: count }, () => time(run)[0]).sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

interface Row {
  name: string;
  ms: number;
  target: number;
  note?: string;
}
const rows: Row[] = [];
const measure = (name: string, ms: number, target: number, note?: string) => {
  rows.push({ name, ms, target, ...(note ? { note } : {}) });
  console.log(`${name}: ${Math.round(ms)} ms${note ? ` (${note})` : ""}`);
};

const browser = await launchBrowser();
try {
  // The project.
  const made = time(() => {
    omg(work, "new", "big");
    const project = path.join(work, "big");
    for (let index = 0; index < fileCount; index++) {
      const folder = path.join(project, "src", `part-${Math.floor(index / 100)}`, `group-${Math.floor(index / 20) % 5}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, `file-${index}.js`), `export const value${index} = ${index};\n${"// filler line\n".repeat(120)}`);
    }
    const pictures = path.join(project, "assets", "pictures");
    const sounds = path.join(project, "assets", "sounds");
    mkdirSync(pictures, { recursive: true });
    mkdirSync(sounds, { recursive: true });
    let bytes = 0;
    for (let index = 0; bytes < (assetsMb * 1024 * 1024) / 2; index++) {
      const png = noisePng(512, 512);
      writeFileSync(path.join(pictures, `picture-${index}.png`), png);
      bytes += png.length;
    }
    for (let index = 0; bytes < assetsMb * 1024 * 1024; index++) {
      const wav = noiseWav(10);
      writeFileSync(path.join(sounds, `sound-${index}.wav`), wav);
      bytes += wav.length;
    }
    return project;
  });
  const project = made[1];
  const pictures = readdirSync(path.join(project, "assets", "pictures"));
  const projectMb = Math.round(size(project) / 1024 / 1024);
  console.log(`Made ${fileCount} code files and ${pictures.length} pictures and ${readdirSync(path.join(project, "assets", "sounds")).length} sounds (${projectMb} MB) in ${Math.round(made[0] / 1000)} s`);

  // The canvas: one board with pictures, texts and groups, wired in a chain.
  const edits = Array.from({ length: nodeCount }, (_, index) =>
    index % 3 === 0
      ? { op: "add", type: "text", position: { x: (index % 20) * 320, y: Math.floor(index / 20) * 320 }, data: { text: `Note ${index}: ${"words ".repeat(20)}` } }
      : { op: "add", type: "asset", position: { x: (index % 20) * 320, y: Math.floor(index / 20) * 320 }, path: `assets/pictures/${pictures[index % pictures.length]}` },
  );
  // An edit takes up to 200 changes.
  const batch = 150;
  const [addMs] = time(() => {
    for (let at = 0; at < edits.length; at += batch) omg(project, "canvas", "edit", "--edits", JSON.stringify(edits.slice(at, at + batch)));
  });
  measure(`add ${batch} canvas nodes in one edit`, addMs / Math.ceil(edits.length / batch), 2000, `${nodeCount} in all`);

  // A long chat.
  const chat = json(project, "chat", "start", "--agent", "fake").data.id as string;
  // The first turn notes every file's content: the file history starts with a copy of the project. A clone takes no
  // room on APFS and du can't tell, so what it takes is how much the disk's free space went down.
  const free = () => Number(execFileSync("df", ["-k", work], { encoding: "utf8" }).trim().split("\n").at(-1)!.split(/\s+/)[3]) / 1024;
  // The project was just written: flush it first, or the disk takes its room during the turn.
  execFileSync("sync");
  const freeBefore = free();
  measure("the project's first turn that writes a file (the first snapshot)", time(() => omg(project, "chat", "send", "--chat", chat, "write src/first.js export const first = 1;"))[0], 5000);
  execFileSync("sync");
  const historyDisk = Math.round(freeBefore - free());
  console.log(`the disk's free space went down ${historyDisk} MB`);
  const [chatMs] = time(() => {
    for (let index = 0; index < turnCount; index++) omg(project, "chat", "send", "--chat", chat, index % 10 === 0 ? `tool step ${index}` : `hello ${index}\n${"some words ".repeat(30)}`);
  });
  console.log(`${turnCount} turns in ${Math.round(chatMs / 1000)} s`);

  // What the engine answers.
  measure(`project files (${fileCount + pictures.length}+ files)`, median(5, () => omg(project, "project", "files", "--json")), 500);
  measure("project assets", median(5, () => omg(project, "project", "assets", "--json")), 500);
  measure("canvas read", median(5, () => omg(project, "canvas", "read", "--json")), 500);
  measure("chat show (long chat)", median(5, () => omg(project, "chat", "show", "--chat", chat, "--json")), 300);
  const [turnMs] = time(() => omg(project, "chat", "send", "--chat", chat, "write src/new.js export const fresh = 1;"));
  measure("a turn that writes a file (with its snapshot)", turnMs, 1500);
  const changes = (json(project, "chat", "show", "--chat", chat).data.items as { id: string; kind: string }[]).findLast((item) => item.kind === "changes")!;
  measure("undo that turn", time(() => omg(project, "chat", "undo", changes.id, "--chat", chat))[0], 1500);
  measure("redo it", time(() => omg(project, "chat", "redo", changes.id, "--chat", chat))[0], 1500);
  const history = json(project, "file", "history").data as { bytes: number };
  console.log(`file history: ${Math.round(history.bytes / 1024 / 1024)} MB as it says; its first snapshot took ${historyDisk} MB of the disk`);
  const zip = path.join(work, "big.zip");
  measure(`export (${projectMb} MB project)`, time(() => omg(project, "export", zip))[0], 30_000, `${Math.round(statSync(zip).size / 1024 / 1024)} MB zip`);
  const webZip = path.join(work, "big-web.zip");
  measure("export --web (what share uploads)", time(() => omg(project, "export", "--web", webZip))[0], 30_000, `${Math.round(statSync(webZip).size / 1024 / 1024)} MB zip`);

  // The old app's copy of it, brought over.
  const app = path.join(work, "app");
  const id = "11111111-1111-4111-8111-111111111111";
  const storage = path.join(app, "data", "projects", id);
  cpSync(project, path.join(storage, "workspace"), { recursive: true, filter: (from) => !from.includes(`${path.sep}.ohmygame`) });
  writeFileSync(path.join(storage, "project.json"), JSON.stringify({ version: 2, id, type: "web-game", name: "Old big", updatedAt: "2026-12-01T00:00:00Z" }));
  measure("omg import (the same project from the old app)", time(() => omg(work, "import", "--from", app, "--into", path.join(work, "Games"), "--yes"))[0], 60_000);

  // The page.
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
  await page.addInitScript(`
    window.__longTasks = [];
    new PerformanceObserver((list) => list.getEntries().forEach((entry) => window.__longTasks.push(entry.duration))).observe({ type: "longtask", buffered: true });
  `);
  const longTasks = async () => {
    const all = (await page.evaluate("window.__longTasks.splice(0)")) as number[];
    return { count: all.length, longest: Math.round(Math.max(0, ...all)) };
  };
  await page.goto(json(work, "open", "--no-browser").data.url as string);
  await page.waitForSelector(".home-continue .project-card");
  await longTasks();
  let start = performance.now();
  await page.goto(new URL("/p/big", page.url()).href);
  await page.getByText(`You said: write src/new.js`).last().waitFor({ timeout: 60_000 });
  let busy = await longTasks();
  measure("open the project page (until the chat shows)", performance.now() - start, 2000, `${busy.count} long tasks, longest ${busy.longest} ms`);
  start = performance.now();
  await page.getByRole("tab", { name: "Canvas", exact: true }).click();
  await page.locator(".react-flow__node").first().waitFor({ timeout: 60_000 });
  busy = await longTasks();
  measure("show the canvas", performance.now() - start, 2000, `${busy.count} long tasks, longest ${busy.longest} ms, ${await page.locator(".react-flow__node").count()} nodes drawn`);

  // The file tree: open its panel, then filter it.
  start = performance.now();
  const tab = page.getByRole("tab", { name: "Code", exact: true });
  if (await tab.count()) await tab.click();
  else {
    await page.click(".dock-area-center button[aria-label='Add panel']");
    await page.click("[role=menuitem]:has-text('Code')");
  }
  await page.locator(".file-tree-row").first().waitFor({ timeout: 60_000 });
  busy = await longTasks();
  measure("open the file tree", performance.now() - start, 2000, `${busy.count} long tasks, longest ${busy.longest} ms`);
  start = performance.now();
  await page.fill(".file-filter input", `file-${Math.floor((fileCount - 1) / 100)}`);
  await page.locator(`.file-tree-row[data-path$='file-${fileCount - 1}.js']`).waitFor({ timeout: 60_000 });
  busy = await longTasks();
  measure("filter the file tree (about a hundred matches)", performance.now() - start, 1000, `${busy.count} long tasks, longest ${busy.longest} ms, ${await page.locator(".file-tree-row").count()} rows`);
  start = performance.now();
  await page.fill(".file-filter input", "file");
  await page.locator(".file-tree-row[data-path$='file-0.js']").waitFor({ timeout: 60_000 });
  busy = await longTasks();
  measure("filter the file tree (every code file matches)", performance.now() - start, 1000, `${busy.count} long tasks, longest ${busy.longest} ms, ${await page.locator(".file-tree-row").count()} rows`);
  await page.fill(".file-filter input", "");

  // The canvas: pan and zoom around.
  await page.getByRole("tab", { name: "Canvas", exact: true }).click();
  await page.locator(".react-flow__node").first().waitFor({ timeout: 60_000 });
  const pane = page.locator(".react-flow__pane").first();
  await pane.waitFor();
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await longTasks();
  start = performance.now();
  for (let step = 0; step < 10; step++) {
    await page.mouse.wheel(0, step < 5 ? 300 : -300);
    await page.waitForTimeout(50);
  }
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 4, { steps: 20 });
  await page.mouse.up();
  busy = await longTasks();
  measure("pan and zoom the canvas (10 wheel steps and a drag)", performance.now() - start, 3000, `${busy.count} long tasks, longest ${busy.longest} ms, ${await page.locator(".react-flow__node").count()} nodes drawn`);
  await page.close();
} finally {
  await browser.close();
  omg(work, "stop", "--no-start");
  if (keep) console.log(`Left in ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(`\n| What | ms | Target | |\n| --- | ---: | ---: | --- |`);
for (const row of rows) console.log(`| ${row.name} | ${Math.round(row.ms)} | < ${row.target}${row.ms > row.target ? " ✗" : ""} | ${row.note ?? ""} |`);
const missed = rows.filter((row) => row.ms > row.target);
if (missed.length) {
  console.error(`\n${missed.length} target${missed.length === 1 ? "" : "s"} missed`);
  process.exit(1);
}
