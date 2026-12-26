// A scripted stand-in for a coding agent, for tests (`OMG_TEST_ENTRIES=1` adds it as agent `fake`). What it does
// depends on words in the message:
//   tool   runs a pretend tool call
//   to-do  keeps a three-step to-do list: the first step done, the second under way
//   ask    asks for a yes to write notes.txt (or the .txt file the message names) before going on, and says what it got
//   (plan mode)  proposes a two-step plan for the message and changes nothing
//   choose asks two questions with choices (an art style, one or your own; levels, several) and says the answers
//   slow   writes a line every 20 ms, up to 500, until stopped
//   ponder says nothing for 1.5 s, then "Let me think.", then nothing again until stopped
//   draw a dot  makes .ohmygame/media/dot.png with a pretend OhMyGame entry that says where it saved it
//   crash  quits mid-turn
//   which model  says the model it is on
//   what effort  says the effort it thinks at ("its own" when none was set)
//   write <file> <text>  writes the file in the project (once per message; \\n and \\0 in the text are a newline and a NUL); delete <file> removes it
//   count  reports what the turn spent: 12,000 tokens in (10,000 from cache) and 340 out
//   (Save as a Skill)  writes .agents/skills/level-tips/SKILL.md and says so
//   exhausted  stops at a usage limit that resets in an hour, as Claude Code and Codex report one
//   recall  says the messages its session has (their first lines), and whether it was told what was said before
//   your instructions  says the instructions it was started with
// Anything else: it replies "You said: <message>", how many pictures came with it and where the other files and folders are. A resumed session says so
// in its first reply. Its models: Fake Small (the default) and Fake Large, which thinks at low, medium or high; its `/` commands: /wave and /compact
// (said back like any message). When a message includes "call it <name>" and ohmygame.json still carries the
// "Untitled Project" placeholder title, it updates ohmygame.json's title in place (mirroring real agents).
// Its sessions go back "through" a turn, as Claude Code's do.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UNTITLED_PROJECT } from "@omg/protocol";
import { PROJECT_FILE } from "../project/paths.ts";
import { type AgentDriver, withInstructions } from "./driver.ts";
import { relativePath, shownPath } from "../core/relative.ts";

let sessions = 0;
/** Each session's messages, with the mark of the turn each started. */
const histories = new Map<string, { mark: string; text: string }[]>();

/** A 1×1 orange PNG, the picture `draw a dot` makes. */
const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const INSTRUCTIONS = "You are a fake agent in a test, working on the game in the current folder.";

export const fakeDriver: AgentDriver = {
  title: "Fake agent",
  instructions: INSTRUCTIONS,
  forks: "through",
  plans: true,
  models: async () => [
    { id: "fake-small", title: "Fake Small", description: "Quick", default: true },
    { id: "fake-large", title: "Fake Large", description: "Careful", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ],
  // Its subscription: 42% of the 5-hour window, resetting in two hours, and 85% of the week's, in three days.
  limits: async () => [
    { id: "fake/five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 2 * 3600 },
    { id: "fake/seven_day", usedPercent: 85, windowMinutes: 7 * 24 * 60, resetsAt: Math.floor(Date.now() / 1000) + 3 * 24 * 3600 },
  ],
  commands: async () => [
    { name: "wave", description: "Waves back" },
    { name: "compact", description: "Free up context by summarizing the conversation so far", argument: "[instructions]" },
  ],
  answer: async ({ prompt }) => `Fake answer: ${prompt}`,
  start(options, sink) {
    let model = options.model ?? "fake-small";
    let effort: string | undefined;
    const session = (!options.fork && options.resume) || `fake-${++sessions}`;
    if (options.fork) {
      const from = histories.get(options.fork.session) ?? [];
      const through = options.fork.through ? from.findIndex((each) => each.mark === options.fork!.through) : from.length - 1;
      histories.set(session, from.slice(0, through + 1));
    }
    const history = histories.get(session) ?? histories.set(session, []).get(session)!;
    let resumed = Boolean(options.resume) && !options.fork;
    let turn = 0;
    let stopped = false;
    let closed = false;
    sink.session(session);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    async function run(text: string, images: string[], plan = false, files: string[] = [], folders: string[] = []): Promise<void> {
      const id = `t${++turn}`;
      stopped = false;
      const mark = `${session}#${history.length + 1}`;
      history.push({ mark, text });
      sink.mark?.(mark);
      if (resumed) {
        sink.text(`${id}-resumed`, `Resumed ${session}.`);
        resumed = false;
      }
      if (plan) {
        sink.plan?.(`${id}-plan`, `## Plan for: ${text}\n\n1. Draw the hero\n2. Add a jump`);
        sink.text(id, "That's the plan; say go to build it.");
        return sink.ended({});
      }
      if (text.includes("crash")) {
        closed = true;
        sink.exited("The fake agent crashed.");
        return;
      }
      const named = /call it ([^\n.]+)/.exec(text);
      if (named) {
        const metaPath = path.join(options.cwd, PROJECT_FILE);
        try {
          const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
          if (parsed.title === UNTITLED_PROJECT) {
            parsed.title = named[1]!.trim();
            writeFileSync(metaPath, `${JSON.stringify(parsed, null, 2)}\n`);
          }
        } catch {
          // Ignore when the test directory has no ohmygame.json.
        }
      }
      if (text.includes("tool")) {
        sink.tool(`${id}-tool`, "Ran omg status", "running", undefined, { action: "command", target: "omg status" });
        await pause(10);
        sink.tool(`${id}-tool`, "Ran omg status", "done", "engine running", { action: "command", target: "omg status" });
      }
      if (text.includes("to-do")) sink.todos?.(`${id}-todos`, [{ text: "Draw the boss sprite", status: "done" }, { text: "Save it in assets", status: "running" }, { text: "Playtest the fight", status: "pending" }]);
      if (text.includes("draw a dot")) {
        const file = path.join(options.cwd, ".ohmygame", "media", "dot.png");
        sink.tool(`${id}-picture`, "Used OhMyGame: gen_image", "running", undefined, { action: "mcp", server: "ohmygame", name: "gen_image" });
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, Buffer.from(DOT, "base64"));
        sink.tool(`${id}-picture`, "Used OhMyGame: gen_image", "done", `Made a picture: a dot\n${file}`, { action: "mcp", server: "ohmygame", name: "gen_image" });
      }
      if (text.includes("ask")) {
        const file = /[\w-]+\.txt/.exec(text)?.[0] ?? "notes.txt";
        const answer = await sink.confirm({ title: `Write ${file}`, detail: `${file} in the project`, always: true, key: `fake\0write\0${file}`, step: { action: "write", target: file } });
        if (stopped) return sink.ended({ stopped: true });
        sink.text(`${id}-answer`, `Got ${answer}.`);
      }
      if (text.includes("choose")) {
        const answers = await sink.questions([
          { id: "0", header: "Style", question: "Which art style?", options: [{ label: "Pixel art", description: "Small sprites, sharp edges" }, { label: "Hand-drawn" }], other: true },
          { id: "1", header: "Levels", question: "Which levels first?", options: [{ label: "Forest" }, { label: "Cave" }, { label: "Sky" }], multiple: true, other: false },
        ]);
        if (stopped) return sink.ended({ stopped: true });
        sink.text(`${id}-choices`, answers ? `Style: ${answers["0"]!.join(", ")}. Levels: ${answers["1"]!.join(", ")}.` : "Skipped.");
      }
      if (text.includes("ponder")) {
        await pause(1500);
        if (!stopped && !closed) sink.text(id, "Let me think.");
        while (!stopped && !closed) await pause(20);
        return sink.ended({ stopped: true });
      }
      if (text.includes("slow")) {
        for (let line = 1; line <= 500 && !stopped && !closed; line++) {
          sink.text(id, `${line}\n`);
          await pause(20);
        }
        return sink.ended(stopped ? { stopped: true } : {});
      }
      if (text.includes("Create or update a reusable project Skill under .agents/skills/<name>/")) {
        mkdirSync(path.join(options.cwd, ".agents/skills/level-tips"), { recursive: true });
        writeFileSync(path.join(options.cwd, ".agents/skills/level-tips/SKILL.md"), "---\nname: level-tips\ndescription: How this game's levels get harder\n---\n\nEach level adds one enemy.\n");
        sink.text(id, text.includes("This Skill captures the art style of the pictures selected") ? "Saved the style as level-tips." : "Saved it as level-tips.");
        return sink.ended({});
      }
      const write = /\bwrite (\S+) (.+)$/.exec(text.split("\n")[0] ?? "");
      if (write) {
        mkdirSync(path.dirname(path.join(options.cwd, write[1]!)), { recursive: true });
        writeFileSync(path.join(options.cwd, write[1]!), write[2]!.replace(/\\n/g, "\n").replace(/\\0/g, "\0"));
      }
      const remove = /\bdelete (\S+)/.exec(text);
      if (remove) rmSync(path.join(options.cwd, remove[1]!), { force: true });
      const move = /^move (\S+) (\S+)$/.exec(text.split("\n")[0] ?? "");
      if (move) {
        const dest = path.join(options.cwd, move[2]!);
        mkdirSync(path.dirname(dest), { recursive: true });
        renameSync(path.join(options.cwd, move[1]!), dest);
      }
      if (text.includes("exhausted")) {
        sink.limits?.([{ id: "fake/five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }]);
        return sink.ended({ error: "You've hit your usage limit." });
      }
      if (text.includes("neterr")) return sink.ended({ error: "Connection reset by peer (502)." });
      if (text.includes("recall")) {
        sink.text(id, `I remember: ${history.map((each) => each.text.split("\n")[0]).join(" | ")}${text.includes("This chat resumed from an earlier point") ? " (told what was said)" : ""}`);
        return sink.ended({});
      }
      if (text.includes("your instructions")) {
        sink.text(id, withInstructions(INSTRUCTIONS, options));
        return sink.ended({});
      }
      if (text.includes("which model")) {
        sink.text(id, `Model: ${model}`);
        return sink.ended({});
      }
      if (text.includes("what effort")) {
        sink.text(id, `Effort: ${effort ?? "its own"}`);
        return sink.ended({});
      }
      sink.text(id, "You said: ");
      sink.text(id, text);
      if (images.length) sink.text(id, ` (with ${images.length === 1 ? "a picture" : `${images.length} pictures`})`);
      if (files.length) sink.text(id, ` (files: ${files.map((file) => relativePath(options.cwd, file)).join(", ")})`);
      if (folders.length) sink.text(id, ` (folders: ${folders.map((folder) => shownPath(options.cwd, folder)).join(", ")})`);
      sink.ended(text.includes("count") ? { usage: { input: 1500, cacheRead: 10_000, cacheWrite: 500, output: 340 } } : {});
    }

    return {
      send: (message) => {
        model = message.model ?? model;
        effort = message.effort;
        void run(message.text, message.images, message.plan, message.files, message.folders);
      },
      stop: () => {
        stopped = true;
      },
      close: async () => {
        closed = true;
        stopped = true;
      },
    };
  },
};
