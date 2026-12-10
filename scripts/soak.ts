// M36 task 1: does the engine get worse the longer it runs? Runs hundreds of chat turns with the test entries' fake
// agent against a fresh engine in a temp folder: several projects, two chats each, all at once, with tool steps,
// file changes, questions, stopping, queueing, editing a sent message and messages set for later; restarts the
// engine a few times on the way. Every so often it samples the engine (heap after a full GC, RSS, open files,
// handles and timers, child processes, after a recorded playtest), the disk (chats, file history, playtests, logs) and two speeds (a plain turn, and a
// project page in a browser until its chat shows), prints the samples as a table and fails when something keeps
// growing that shouldn't over the second half, which the engine runs without a restart.
//
//   bun run build:web && node scripts/soak.ts [--rounds 60] [--projects 3] [--every 10] [--keep]
//
// One round is one action in every chat, so turns ≈ rounds × projects × 2 (plus queued and edited ones).
// --keep leaves the temp folder for a look. Nothing outside it is touched.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser } from "../packages/engine/src/index.ts";
import { noPluginAgents } from "../test/fakes.ts";

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(args[at + 1]);
};
const rounds = option("rounds", 60);
const projectCount = option("projects", 3);
const every = option("every", 10);
const keep = args.includes("--keep");

const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-soak-")));
const missing = path.join(work, "not-installed");
const env: Record<string, string | undefined> = {
  ...process.env,
  OMG_HOME: path.join(work, "home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_TEST_ENTRIES: "1",
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  NO_COLOR: "1",
  // Only the fake agent: none of this computer's agents start, and nothing goes to the real cloud.
  OMG_CLAUDE: missing,
  OMG_CODEX: missing,
  OMG_PI: missing,
  ...noPluginAgents(missing),
  OMG_CLOUD_URL: "http://cloud.invalid",
  OMG_AUTH_URL: "http://auth.invalid",
  OMG_PLUGINS_URL: "http://plugins.invalid",
  OMG_SKILLS_URL: "http://skills.invalid",
};
mkdirSync(env.OMG_HOME!, { recursive: true });
writeFileSync(path.join(env.OMG_HOME!, "ui.json"), `${JSON.stringify({ version: 1, values: { "omg.choicesMoved": "1", "omg.onboarding": "done" } })}\n`);

const omg = (cwd: string, ...command: string[]) => execFileSync(omgBinary, command, { cwd, env, encoding: "utf8" }).trim();
const json = (cwd: string, ...command: string[]) => JSON.parse(omg(cwd, ...command, "--json")).result;
/** Runs omg without blocking, for turns that run side by side. */
function omgAsync(cwd: string, ...command: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(omgBinary, command, { cwd, env });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => (code === 0 || code === 130 ? resolve(out.trim()) : reject(new Error(`omg ${command.join(" ")} (in ${path.basename(cwd)}) exited ${code}: ${err.trim()}`))));
  });
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, check: () => T | undefined, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found !== undefined) return found;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

interface Chat {
  project: string;
  id: string;
}
type Item = { id: string; kind: string; text?: string };
const show = (chat: Chat) => json(chat.project, "chat", "show", "--chat", chat.id).data as { chat: { status: string }; items: Item[]; later: { id: string }[] };

let turns = 0;
const edits: Chat[] = [];
/** Goes back to the chat's last message and sends it changed. */
async function edit(chat: Chat, round: number) {
  const last = show(chat).items.filter((item) => item.kind === "user").at(-1)!;
  turns++;
  await omgAsync(chat.project, "chat", "edit", last.id, `edited at ${round}`, "--chat", chat.id, "--conflicts", "overwrite");
}
/** One action in a chat; which one goes round with the round number. */
async function act(chat: Chat, round: number, index: number) {
  const send = (text: string) => {
    turns++;
    return omgAsync(chat.project, "chat", "send", "--chat", chat.id, text);
  };
  switch ((round + index) % 8) {
    case 0:
      return send(`tool step ${round}`);
    case 1:
      // A handful of files, rewritten over and over: the file history should grow by what changed, not by the project.
      return send(`write notes/${round % 5}.txt round ${round}\\n${"x".repeat(200)}`);
    case 2: {
      const sent = send(`ask before writing ${round}`);
      const question = await until("a question", () => show(chat).items.findLast((item) => item.kind === "confirm" && !("answer" in item)));
      await omgAsync(chat.project, "chat", "answer", question.id, "yes", "--chat", chat.id);
      return sent;
    }
    case 3: {
      const sent = send(`slow ${round}`);
      await until("the turn to start", () => (show(chat).chat.status === "working" ? true : undefined));
      await sleep(60);
      await omgAsync(chat.project, "chat", "stop", "--chat", chat.id);
      return sent;
    }
    case 4:
      // Two at once: the second waits in the queue.
      return Promise.all([send(`first of two ${round}`), sleep(5).then(() => send(`second of two ${round}`))]);
    case 5:
      // Going back to a sent message rolls back files, so it waits until nothing else works in the project.
      edits.push(chat);
      return send(`hello ${round}`);
    case 6: {
      const later = JSON.parse(await omgAsync(chat.project, "chat", "later", "30m", `later ${round}`, "--chat", chat.id, "--json")).result.data.later;
      await omgAsync(chat.project, "chat", "unschedule", later.id, "--chat", chat.id);
      return send(`count ${round}`);
    }
    default:
      return send(`hello ${round}`);
  }
}

const size = (target: string): number => {
  try {
    const stat = statSync(target);
    if (!stat.isDirectory()) return stat.size;
    return readdirSync(target).reduce((sum, name) => sum + size(path.join(target, name)), 0);
  } catch {
    return 0;
  }
};
const kb = (bytes: number) => Math.round(bytes / 1024);
const mb = (bytes: number) => Math.round(bytes / 1024 / 102.4) / 10;

interface Sample {
  round: number;
  turns: number;
  heap: number;
  heapTotal: number;
  external: number;
  rss: number;
  files: number;
  handles: number;
  timers: number;
  children: number;
  chatsKb: number;
  historyKb: number;
  playtestsKb: number;
  logKb: number;
  homeKb: number;
  turnMs: number;
  pageMs: number;
}

const projects: string[] = [];
for (let index = 1; index <= projectCount; index++) {
  omg(work, "new", `soak-${index}`);
  projects.push(path.join(work, `soak-${index}`));
}
const chats: Chat[] = projects.flatMap((project) => [0, 1].map(() => ({ project, id: json(project, "chat", "start", "--agent", "fake").data.id as string })));

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

/** A project page from nothing until its chat shows the latest message. */
async function firstScreen(round: number): Promise<number> {
  const project = projects[0]!;
  // The engine's address changes when it restarts; `omg open` gives the current one, signed in.
  await page.goto(json(work, "open", "--no-browser").data.url as string);
  await page.waitForSelector(".home-continue .project-card");
  const start = performance.now();
  await page.goto(new URL(`/p/${path.basename(project)}`, page.url()).href);
  await page.getByText(`You said: timing ${round}`).last().waitFor({ timeout: 30_000 });
  return performance.now() - start;
}

async function sample(round: number): Promise<Sample> {
  // A recorded playtest first, so what it leaves behind is counted: its runs are kept to the last few, and its browser goes away.
  await omgAsync(projects.at(-1)!, "play", "--record");
  const vitals = json(work, "test", "vitals").data as { pid: number; heapUsed: number; heapTotal: number; external: number; rss: number; resources: Record<string, number> };
  const files = Number(execFileSync("sh", ["-c", `lsof -p ${vitals.pid} 2>/dev/null | wc -l`], { encoding: "utf8" }).trim());
  const children = Number(execFileSync("sh", ["-c", `pgrep -P ${vitals.pid} | wc -l`], { encoding: "utf8" }).trim());
  const handles = Object.entries(vitals.resources).filter(([kind]) => kind !== "Timeout" && kind !== "Immediate").reduce((sum, [, count]) => sum + count, 0);
  // A plain turn, from sending to the reply.
  const chat = chats[0]!;
  const start = performance.now();
  await omgAsync(chat.project, "chat", "send", "--chat", chat.id, `timing ${round}`);
  turns++;
  const turnMs = performance.now() - start;
  const pageMs = await firstScreen(round);
  return {
    round,
    turns,
    heap: mb(vitals.heapUsed),
    heapTotal: mb(vitals.heapTotal),
    external: mb(vitals.external),
    rss: mb(vitals.rss),
    files,
    handles,
    timers: vitals.resources.Timeout ?? 0,
    children,
    chatsKb: kb(projects.reduce((sum, project) => sum + size(path.join(project, ".ohmygame/chats")), 0)),
    historyKb: kb(projects.reduce((sum, project) => sum + size(path.join(project, ".ohmygame/checkpoints")), 0)),
    playtestsKb: kb(size(path.join(projects.at(-1)!, ".ohmygame/playtest"))),
    logKb: kb(size(path.join(env.OMG_HOME!, "run/engine.log"))),
    homeKb: kb(size(env.OMG_HOME!)),
    turnMs: Math.round(turnMs),
    pageMs: Math.round(pageMs),
  };
}

const samples: Sample[] = [];
// Restarts in the first half; the second half is one long run of the engine, to see what grows in it.
const restarts = new Set([Math.round(rounds / 8), Math.round(rounds / 4), Math.round((rounds * 3) / 8)]);
const settled = Math.round(rounds / 2);
const began = Date.now();
try {
  // Warm up before the first sample, so it isn't the engine's first few turns.
  await Promise.all(chats.map((chat, index) => act(chat, 0, index)));
  for (const chat of edits.splice(0)) await edit(chat, 0);
  samples.push(await sample(0));
  for (let round = 1; round <= rounds; round++) {
    if (restarts.has(round)) {
      omg(work, "stop");
      console.log(`round ${round}: engine restarted`);
    }
    await Promise.all(chats.map((chat, index) => act(chat, round, index)));
    for (const chat of edits.splice(0)) await edit(chat, round);
    if (round % every === 0 || round === rounds) {
      const taken = await sample(round);
      samples.push(taken);
      console.log(`round ${round}: ${taken.turns} turns, heap ${taken.heap} MB, rss ${taken.rss} MB, ${taken.files} open files, ${taken.timers} timers, turn ${taken.turnMs} ms, page ${taken.pageMs} ms`);
    }
  }
} finally {
  await browser.close();
  omg(work, "stop", "--no-start");
  if (keep) console.log(`Left in ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const columns: [keyof Sample, string][] = [
  ["round", "Round"],
  ["turns", "Turns"],
  ["heap", "Heap MB"],
  ["heapTotal", "Heap total MB"],
  ["external", "External MB"],
  ["rss", "RSS MB"],
  ["files", "Open files"],
  ["handles", "Handles"],
  ["timers", "Timers"],
  ["children", "Children"],
  ["chatsKb", "Chats KB"],
  ["historyKb", "History KB"],
  ["playtestsKb", "Playtests KB"],
  ["logKb", "Log KB"],
  ["homeKb", "Home KB"],
  ["turnMs", "Turn ms"],
  ["pageMs", "Page ms"],
];
console.log(`\n${turns} turns in ${Math.round((Date.now() - began) / 1000)} s · ${projectCount} projects × 2 chats · restarts at rounds ${[...restarts].join(", ")}\n`);
console.log(`| ${columns.map(([, title]) => title).join(" | ")} |`);
console.log(`| ${columns.map(() => "---:").join(" | ")} |`);
for (const each of samples) console.log(`| ${columns.map(([key]) => each[key]).join(" | ")} |`);

// What shouldn't grow: compare the last sample with the first of the long run, after its warm-up.
const first = samples.find((each) => each.round >= settled) ?? samples[0]!;
const last = samples.at(-1)!;
const problems: string[] = [];
if (last.heap > first.heap * 1.5 + 10) problems.push(`heap grew from ${first.heap} to ${last.heap} MB`);
if (last.files > first.files + 10) problems.push(`open files grew from ${first.files} to ${last.files}`);
if (last.handles > first.handles + 5) problems.push(`handles grew from ${first.handles} to ${last.handles}`);
if (last.timers > first.timers + 5) problems.push(`timers grew from ${first.timers} to ${last.timers}`);
if (last.children > first.children) problems.push(`child processes grew from ${first.children} to ${last.children}`);
if (last.turnMs > first.turnMs * 2 + 200) problems.push(`a turn went from ${first.turnMs} to ${last.turnMs} ms`);
if (last.pageMs > first.pageMs * 2 + 500) problems.push(`the first screen went from ${first.pageMs} to ${last.pageMs} ms`);
if (problems.length) {
  console.error(`\nGrows with use:\n${problems.map((each) => `  ${each}`).join("\n")}`);
  process.exit(1);
}
console.log("\nNothing grows that shouldn't.");
