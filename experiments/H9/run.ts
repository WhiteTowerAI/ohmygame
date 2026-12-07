// H9: drives Claude Code (`claude -p` stream-json) and Codex (`codex app-server`) the way an engine module would:
// one long-lived process per chat, three turns each: one that needs a person's yes, a plain reply in the same
// process, and one stopped halfway. Prints timings and the shape of what came back; RESULT.md records them.
//
//   node experiments/H9/run.ts [claude|codex]
//
// Works in a system temp folder and deletes it. Claude runs with --no-session-persistence and Codex with an
// ephemeral thread; anything either still saved for this run's folder (found by its path) is deleted afterwards.
// Uses the person's own sign-ins of both CLIs and spends a few cents of their usage.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

type Message = Record<string, any>;
interface Turn {
  name: string;
  firstText?: number;
  confirmAt?: number;
  stopAt?: number;
  endedAfterStop?: number;
  total: number;
  text: string;
  outcome: string;
}
interface Report {
  agent: string;
  ready: number;
  turns: Turn[];
  kinds: Record<string, number>;
  confirm?: Message;
}

const which = process.argv[2];
const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-h9-")));
const project = path.join(temp, "game");
mkdirSync(project);
writeFileSync(path.join(project, "index.html"), "<!doctype html><title>h9</title><canvas></canvas>\n");
const TURN_MS = 180_000;
const PROMPTS = {
  confirm: (tool: string) => `Use ${tool} to create a file named h9.txt in the current folder containing exactly h9-ok. Then reply with only: done`,
  plain: "Reply with exactly: second",
  stop: "Write the numbers from 1 to 400, one per line, and nothing else.",
};

function lines(child: ChildProcess, on: (message: Message) => void): void {
  createInterface({ input: child.stdout! }).on("line", (line) => {
    if (!line.trim()) return;
    try {
      on(JSON.parse(line));
    } catch {
      process.stderr.write(`  (not JSON) ${line.slice(0, 200)}\n`);
    }
  });
  child.stderr!.on("data", () => {});
}

/** Keys of an object, a level down, to record a message's shape without its contents. */
function shape(value: unknown, depth = 2): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0], depth - 1)] : [];
  if (value && typeof value === "object")
    return depth <= 0 ? "{…}" : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shape(inner, depth - 1)]));
  return typeof value === "string" && value.length > 60 ? "string" : value;
}

async function claude(): Promise<Report> {
  const started = performance.now();
  const child = spawn(
    "claude",
    [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool", "stdio",
      "--permission-mode", "default",
      "--setting-sources", "project",
      "--strict-mcp-config",
      "--no-session-persistence",
    ],
    { cwd: project, stdio: ["pipe", "pipe", "pipe"] },
  );
  const kinds: Record<string, number> = {};
  let ready = 0;
  let confirm: Message | undefined;
  let turn: (Turn & { at: number; done: () => void }) | undefined;
  const write = (message: Message) => child.stdin!.write(`${JSON.stringify(message)}\n`);

  lines(child, (message) => {
    const kind = [message.type, message.subtype ?? message.event?.type ?? message.request?.subtype].filter(Boolean).join(":");
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    const now = performance.now();
    if (message.type === "system" && message.subtype === "init" && !ready) ready = now - started;
    if (!turn) return;
    if (message.type === "stream_event" && message.event?.delta?.type === "text_delta") {
      turn.firstText ??= now - turn.at;
      turn.text += message.event.delta.text;
      if (turn.name === "stop" && turn.stopAt === undefined) {
        turn.stopAt = now - turn.at;
        write({ type: "control_request", request_id: "stop-1", request: { subtype: "interrupt" } });
      }
    }
    if (message.type === "control_request" && message.request?.subtype === "can_use_tool") {
      // The engine would put this in the chat and wait for a click; here the click comes at once.
      turn.confirmAt ??= now - turn.at;
      confirm ??= shape(message, 3) as Message;
      write({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response: { behavior: "allow", updatedInput: message.request.input } },
      });
    }
    if (message.type === "result") {
      turn.total = now - turn.at;
      if (turn.stopAt !== undefined) turn.endedAfterStop = now - turn.at - turn.stopAt;
      turn.outcome = `${message.subtype}${message.is_error ? " (error)" : ""}, cost $${Number(message.total_cost_usd ?? 0).toFixed(4)}`;
      turn.done();
    }
  });

  write({ type: "control_request", request_id: "init-1", request: { subtype: "initialize" } });
  const turns: Turn[] = [];
  for (const [name, text] of [
    ["confirm", PROMPTS.confirm("the Write tool")],
    ["plain", PROMPTS.plain],
    ["stop", PROMPTS.stop],
  ] as const) {
    turns.push(
      await new Promise<Turn>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Claude Code: turn ${name} took over ${TURN_MS} ms`)), TURN_MS);
        const current = { name, at: performance.now(), total: 0, text: "", outcome: "", done: () => {} };
        current.done = () => {
          clearTimeout(timer);
          turn = undefined;
          const { at: _at, done: _done, ...rest } = current;
          resolve(rest);
        };
        turn = current;
        write({ type: "user", message: { role: "user", content: text } });
      }),
    );
  }
  child.stdin!.end();
  child.kill();
  return { agent: "Claude Code", ready, turns, kinds, confirm };
}

async function codex(): Promise<Report> {
  const started = performance.now();
  const child = spawn("codex", ["app-server"], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
  const kinds: Record<string, number> = {};
  const pending = new Map<number, (result: Message) => void>();
  let next = 1;
  let confirm: Message | undefined;
  let turn: (Turn & { at: number; id?: string; done: () => void }) | undefined;
  let thread = "";
  const write = (message: Message) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  const request = (method: string, params: Message) =>
    new Promise<Message>((resolve, reject) => {
      const id = next++;
      pending.set(id, (message) => (message.error ? reject(new Error(`${method}: ${JSON.stringify(message.error)}`)) : resolve(message.result)));
      write({ id, method, params });
    });

  lines(child, (message) => {
    const kind = message.method ?? (message.id !== undefined ? "response" : "other");
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (message.id !== undefined && !message.method) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    const now = performance.now();
    if (!turn) return;
    if (message.method === "item/agentMessage/delta") {
      turn.firstText ??= now - turn.at;
      turn.text += message.params.delta;
      if (turn.name === "stop" && turn.stopAt === undefined && turn.id) {
        turn.stopAt = now - turn.at;
        void request("turn/interrupt", { threadId: thread, turnId: turn.id });
      }
    }
    if (message.id !== undefined && String(message.method).endsWith("requestApproval")) {
      turn.confirmAt ??= now - turn.at;
      confirm ??= { method: message.method, params: shape(message.params, 2) };
      write({ id: message.id, result: { decision: "accept" } });
    }
    if (message.method === "turn/completed") {
      turn.total = now - turn.at;
      if (turn.stopAt !== undefined) turn.endedAfterStop = now - turn.at - turn.stopAt;
      turn.outcome = String(message.params.turn?.status ?? "completed");
      turn.done();
    }
  });

  await request("initialize", { clientInfo: { name: "omg-h9", title: "OhMyGame Next H9", version: "0.0.0" }, capabilities: null });
  write({ method: "initialized" });
  const startedThread = await request("thread/start", { cwd: project, approvalPolicy: "on-request", sandbox: "read-only", ephemeral: true });
  thread = startedThread.thread.id;
  const ready = performance.now() - started;
  const model = `${startedThread.model ?? "?"} (${startedThread.reasoningEffort ?? "default effort"})`;

  const turns: Turn[] = [];
  for (const [name, text] of [
    ["confirm", PROMPTS.confirm("a shell command or a patch")],
    ["plain", PROMPTS.plain],
    ["stop", PROMPTS.stop],
  ] as const) {
    turns.push(
      await new Promise<Turn>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Codex: turn ${name} took over ${TURN_MS} ms`)), TURN_MS);
        const current: Turn & { at: number; id?: string; done: () => void } = { name, at: performance.now(), total: 0, text: "", outcome: "", done: () => {} };
        current.done = () => {
          clearTimeout(timer);
          turn = undefined;
          const { at: _at, id: _id, done: _done, ...rest } = current;
          resolve(rest);
        };
        turn = current;
        request("turn/start", { threadId: thread, input: [{ type: "text", text, text_elements: [] }] }).then(
          (result) => (current.id = result.turn.id),
          reject,
        );
      }),
    );
  }
  child.stdin!.end();
  child.kill();
  return { agent: `Codex, ${model}`, ready, turns, kinds, confirm };
}

/** Session files either CLI still saved for this run's folder. */
function leftovers(): string[] {
  const found: string[] = [];
  const claudeProjects = path.join(os.homedir(), ".claude", "projects");
  if (existsSync(claudeProjects))
    for (const name of readdirSync(claudeProjects)) if (name.includes("omg-h9-")) found.push(path.join(claudeProjects, name));
  const today = new Date();
  const day = path.join(os.homedir(), ".codex", "sessions", String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"));
  if (existsSync(day))
    for (const name of readdirSync(day)) {
      const file = path.join(day, name);
      if (statSync(file).mtimeMs > runStarted && readFileSync(file, "utf8").includes(temp)) found.push(file);
    }
  return found;
}

const runStarted = Date.now();
const ms = (value?: number) => (value === undefined ? "–" : `${Math.round(value)} ms`);
try {
  const reports: Report[] = [];
  if (!which || which === "claude") reports.push(await claude());
  if (!which || which === "codex") reports.push(await codex());
  for (const report of reports) {
    console.log(`\n## ${report.agent}\nready ${ms(report.ready)}`);
    for (const turn of report.turns)
      console.log(
        `- ${turn.name}: first text ${ms(turn.firstText)}, confirm asked ${ms(turn.confirmAt)}, stop sent ${ms(turn.stopAt)}, ended ${ms(turn.endedAfterStop)} after stop, total ${ms(turn.total)}; ${turn.outcome}; text ${JSON.stringify(turn.text.slice(0, 40))}`,
      );
    console.log(`file made: ${existsSync(path.join(project, "h9.txt")) ? readFileSync(path.join(project, "h9.txt"), "utf8").trim() : "no"}`);
    console.log("message kinds:", JSON.stringify(report.kinds));
    console.log("confirm request:", JSON.stringify(report.confirm));
    rmSync(path.join(project, "h9.txt"), { force: true });
  }
} finally {
  const left = leftovers();
  for (const file of left) rmSync(file, { recursive: true, force: true });
  if (left.length) console.log(`\nDeleted what the CLIs saved for this run: ${left.join(", ")}`);
  rmSync(temp, { recursive: true, force: true });
}
