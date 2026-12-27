// A stand-in for `codex app-server`, written from what codex-cli 0.172.0 sent and from its
// generated types (`codex app-server generate-ts`). What a turn does depends on words in the message:
//   edit   changes notes.txt (a fileChange item)
//   as a Skill   writes the Skill level-tips in the project's .agents/skills
//   run    asks to run a command (item/commandExecution/requestApproval), `rm -rf build` or what follows `run: `, and
//          says what it was told
//   what mode  says the thread's collaboration mode (turn/start's collaborationMode, which stays)
// In plan mode any message gets a plan item, which says the model collaborationMode named.
//   choose asks two questions (item/tool/requestUserInput: a style, or its own; a name, its own only) and says the
//          answers it got; "choose a secret" asks for one, as a sign-in would
//   spend  runs `<ohmygame MCP command> test slow 10` with that server's env, as its MCP tool call would reach
//          the engine, and says what came back
//   slow   streams a line every 20 ms until turn/interrupt, or until turn/steer, then says what it was told
//   die    quits with an error
//   which model  says the thread's model (thread/start's, then a turn's)
//   to-do  sends a two-step plan with turn/plan/updated, then again with the first step done
//   what effort  says the thread's reasoning effort: "high" (as from the person's config.toml, which config/read
//                says too) until a turn's effort
//   busy   fails twice at capacity and says it will try again (an `error` notification with willRetry, as Codex
//          sends while it waits minutes between tries), then answers as for anything else
//   recall  says the messages its thread has (first lines), kept in <FAKE_CODEX_ARGS>.history.json: thread/fork makes
//           a thread with the old one's turns through lastTurnId
// A thread started with the image instructions (Codex Image) draws one picture instead: "refuse" makes none,
// "slow" waits to be stopped ("slow1500" 1.5 s); its revised prompt says the prompt and the pictures that came. A
// prompt naming a size ("1536×1024") gets a picture that size, blue with a one-pixel red border; others a 1×1.
// Anything else: "You said: <message>", and the pictures (localImage) and Skills if any came. `skills/list` gives
// /wave (and a turned-off one) for any folder. `model/list` gives two models
// on two pages, as codex-cli 0.172.0 lists them. `review/start` says what it reviewed and found nothing;
// `thread/compact/start` compacts in a turn of its own. FAKE_CODEX_ARGS names a file to write its arguments to.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { encodePng } from "../../packages/engine/src/image/picture.ts";

type Message = Record<string, any>;
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.130.0");
  process.exit(0);
}
// As `codex login status` says it, on stderr: signed in unless FAKE_CODEX_SIGNED_OUT is set.
if (args[0] === "login" && args[1] === "status") {
  console.error(process.env.FAKE_CODEX_SIGNED_OUT ? "Not logged in" : "Logged in using ChatGPT");
  process.exit(process.env.FAKE_CODEX_SIGNED_OUT ? 1 : 0);
}
if (process.env.FAKE_CODEX_ARGS) writeFileSync(process.env.FAKE_CODEX_ARGS, JSON.stringify(args));
// Each thread's messages, by the turn each started.
const historyFile = process.env.FAKE_CODEX_ARGS ? `${process.env.FAKE_CODEX_ARGS}.history.json` : undefined;
type History = Record<string, { text: string; turn: string }[]>;
const histories = (): History => (historyFile && existsSync(historyFile) ? JSON.parse(readFileSync(historyFile, "utf8")) : {});
const keep = (history: History) => historyFile && writeFileSync(historyFile, JSON.stringify(history));
// And next to them, the key of a model provider the arguments add.
// The gateway's key, and the variables carrying the person's MCP servers' values.
if (process.env.FAKE_CODEX_ARGS) writeFileSync(`${process.env.FAKE_CODEX_ARGS}.env`, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => name === "OMG_GATEWAY_KEY" || name === "CODEX_WINDOWS_REGISTERED_CORE" || /^(OMG_MCP_|MCPTEST_)/.test(name)))));
const settings = new Map(args.flatMap((arg, index) => (args[index - 1] === "-c" ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] as const] : [])));
const threads = new Set<string>();
const drawing = new Set<string>();
/** Each thread's token total; a resumed one has history from before this process, which it doesn't report until a turn. */
const totals = new Map<string, { input: number; cached: number; output: number }>();
/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** FAKE_CODEX_TRACE names a file every line in and out goes to, with the time, for a test that fails to show. */
const trace = (way: string, line: string) => {
  if (process.env.FAKE_CODEX_TRACE) appendFileSync(process.env.FAKE_CODEX_TRACE, `${new Date().toISOString()} ${process.pid} ${way} ${line.slice(0, 300)}\n`);
};
trace("start", args.join(" "));
/** FAKE_CODEX_ONE_WRITE: what it says within 50 ms reaches the engine in one piece, as on a busy computer. */
let pending: string[] | undefined;
const out = (message: Message): void => {
  trace(">", JSON.stringify(message));
  const line = `${JSON.stringify(message)}\n`;
  if (!process.env.FAKE_CODEX_ONE_WRITE) {
    process.stdout.write(line);
    return;
  }
  if (!pending) {
    pending = [];
    setTimeout(() => {
      process.stdout.write(pending!.join(""));
      pending = undefined;
    }, 50);
  }
  pending.push(line);
};
const notify = (method: string, params: Message) => out({ method, params });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waiting = new Map<number, (result: Message) => void>();
let requests = 1000;
let items = 0;
let interrupted = false;
/** The turn running, which turn/steer must name, and what was steered into it. */
let active: string | undefined;
let steered: string | undefined;
let cwd = process.cwd();
let model = "gpt-6.2-sol";
/** Whether initialize asked for the experimental API, which collaborationMode needs, as Codex's own checks. */
let experimental = false;
/** Whether initialize advertised `openai/form` extension support. */
let openaiFormExtension = false;
/** Each thread's collaboration mode, and the model the last change named. */
const modes = new Map<string, { mode: string; model: string }>();
/** Each thread's reasoning effort, once a turn set one; "high" before. */
const efforts = new Map<string, string>();
/** The per-turn service tier sent on the last `turn/start` for each thread. */
const turnTiers = new Map<string, string | undefined>();
/** Thread-level and last-turn permission/sandbox settings sent to Codex. */
const threadPolicies = new Map<string, { approvalPolicy?: unknown; sandbox?: unknown }>();
const turnPolicies = new Map<string, { approvalPolicy?: unknown; sandboxPolicy?: unknown }>();
/** Per-thread native goal state (`thread/goal/*`). */
const goals = new Map<
  string,
  {
    threadId: string;
    objective: string;
    status: string;
    tokenBudget: number | null;
    tokensUsed: number;
    timeUsedSeconds: number;
    createdAt: number;
    updatedAt: number;
    turns: number;
  }
>();
const goalPayload = (goal: NonNullable<ReturnType<typeof goals.get>>) => ({
  threadId: goal.threadId,
  objective: goal.objective,
  status: goal.status,
  tokenBudget: goal.tokenBudget,
  tokensUsed: goal.tokensUsed,
  timeUsedSeconds: goal.timeUsedSeconds,
  createdAt: goal.createdAt,
  updatedAt: goal.updatedAt,
});
const MODELS = [
  { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", description: "Fast, go-to model for coding and everyday work.", hidden: false, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }, { reasoningEffort: "medium", description: "Balanced" }, { reasoningEffort: "high", description: "Deep" }, { reasoningEffort: "xhigh", description: "Deeper" }], serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }, { id: "ultrafast", name: "Ultra Fast", description: "4x speed, higher usage" }], defaultServiceTier: null },
  { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", description: "Our most capable model for complex coding and professional work.", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }, { reasoningEffort: "medium", description: "Balanced" }, { reasoningEffort: "high", description: "Deep" }, { reasoningEffort: "xhigh", description: "Deeper" }], serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }], defaultServiceTier: null },
  { id: "gpt-internal", model: "gpt-internal", displayName: "Hidden", hidden: true, isDefault: false },
];

function ask(method: string, params: Message): Promise<Message> {
  const id = ++requests;
  out({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function say(threadId: string, turnId: string, text: string): void {
  const itemId = `msg_${++items}`;
  notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
  for (const part of text.match(/.{1,6}/gs) ?? []) notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: part });
  notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId, text } });
}

/** The picture a prompt asks for, as base64. */
function picture(text: string): string {
  const size = /(\d+)×(\d+)/.exec(text);
  if (!size) return PNG;
  const [width, height] = [Number(size[1]), Number(size[2])];
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      data.set(edge ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * width + x) * 4);
    }
  return encodePng({ width, height, data }).toString("base64");
}

/** Emits token usage and `turn/completed` for a finished fake turn. */
function completeTurn(threadId: string, turnId: string, status = "completed", error?: string): void {
  active = undefined;
  const before = totals.get(threadId) ?? { input: 0, cached: 0, output: 0 };
  const total = { input: before.input + 1000, cached: before.cached + 800, output: before.output + 50 };
  totals.set(threadId, total);
  const breakdown = (usage: typeof total) => ({ totalTokens: usage.input + usage.output, inputTokens: usage.input, cachedInputTokens: usage.cached, cacheWriteInputTokens: 0, outputTokens: usage.output, reasoningOutputTokens: 0 });
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: breakdown(total), last: breakdown({ input: 1000, cached: 800, output: 50 }), modelContextWindow: 258_000 } });
  notify("turn/completed", { threadId, turn: { id: turnId, status, error: error ? { message: error } : null, items: [] } });
}

async function turn(threadId: string, turnId: string, text: string, pictures: string[]): Promise<void> {
  interrupted = false;
  active = turnId;
  steered = undefined;
  // Each turn is one request of 1,000 tokens in (800 of them cached) and 50 out.
  const done = (status = "completed", error?: string) => {
    completeTurn(threadId, turnId, status, error);
    if (status === "completed" && !interrupted && goals.get(threadId)?.status === "active") {
      void runGoalTurn(threadId);
    }
  };
  if (drawing.has(threadId)) {
    if (text.includes("slow")) await pause(Number(/slow(\d+)/.exec(text)?.[1] ?? 60_000));
    if (text.includes("refuse")) {
      say(threadId, turnId, "I can't draw that.");
      return done();
    }
    const item = { type: "imageGeneration", id: `ig_${++items}`, status: "completed", revisedPrompt: `${text}${pictures.length ? ` (pictures: ${pictures.join(", ")})` : ""}`, result: picture(text) };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress", result: "" } });
    notify("item/completed", { threadId, turnId, item });
    say(threadId, turnId, "Here it is.");
    return done();
  }
  if (modes.get(threadId)?.mode === "plan") {
    let suffix = "";
    if (text.includes("try file edit")) {
      const answer = await ask("item/fileChange/requestApproval", {
        threadId,
        turnId,
        itemId: `fc_${++items}`,
        grantRoot: cwd,
        reason: "Attempt file edit in plan mode",
      });
      suffix = ` (fileChange=${String(answer.decision)})`;
    }
    const item = { type: "plan", id: `plan_${++items}`, text: `# Plan\n\n1. Read ${text}\n2. Change it (${modes.get(threadId)!.model})${suffix}` };
    notify("item/started", { threadId, turnId, item: { ...item, text: "" } });
    notify("item/completed", { threadId, turnId, item });
    say(threadId, turnId, "Planned.");
    return done();
  }
  if (text.includes("what effort")) {
    say(threadId, turnId, `Effort: ${efforts.get(threadId) ?? "high"}`);
    return done();
  }
  if (text.includes("what speed")) {
    say(threadId, turnId, `Speed: ${turnTiers.get(threadId) ?? "its own"}`);
    return done();
  }
  if (text.includes("what policy")) {
    say(threadId, turnId, `Policy: ${JSON.stringify({ thread: threadPolicies.get(threadId), turn: turnPolicies.get(threadId) })}`);
    return done();
  }
  if (text.includes("what proxy")) {
    say(threadId, turnId, `Proxy: ${process.env.HTTPS_PROXY ?? "none"}|${process.env.NO_PROXY ?? "none"}`);
    return done();
  }
  if (text.includes("need structured perms")) {
    const answer = await ask("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: `perm_${++items}`,
      environmentId: null,
      startedAtMs: Date.now(),
      cwd,
      reason: "Read configs and write outputs",
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: [path.join(cwd, "../r1"), path.join(cwd, "../r2"), path.join(cwd, "../r3")],
          write: [path.join(cwd, "../w1")],
          entries: [{ path: { type: "path", path: path.join(cwd, "../w2") }, access: "write" }],
        },
      },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Permissions: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("need unknown perms")) {
    const answer = await ask("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: `perm_${++items}`,
      environmentId: null,
      startedAtMs: Date.now(),
      cwd,
      reason: "Mystery scope",
      permissions: {
        fileSystem: {
          read: null,
          write: null,
          entries: [{ path: { type: "future_variant", raw: "secret" }, access: "write" }],
        },
      },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Permissions: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("need perms")) {
    const answer = await ask("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: `perm_${++items}`,
      environmentId: null,
      startedAtMs: Date.now(),
      cwd,
      reason: "Access Toy CLI config and proxy",
      permissions: { network: { enabled: true }, fileSystem: { read: [path.join(cwd, "../.toy")], write: null } },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Permissions: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("need network")) {
    const answer = await ask("item/commandExecution/requestApproval", {
      kind: "command",
      threadId,
      turnId,
      itemId: `net_${++items}`,
      reason: "Connect to Toy API",
      command: null,
      cwd,
      networkApprovalContext: { host: "api.toy.example", protocol: "https" },
      availableDecisions: ["accept", "decline"],
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Network: ${answer.decision}`);
    return done();
  }
  if (text.includes("busy")) {
    for (const attempt of [1, 2]) notify("error", { threadId, turnId, willRetry: true, error: { message: `Reconnecting... ${attempt}/5`, additionalDetails: "Selected model is at capacity. Please try a different model" } });
  }
  if (text.includes("what mode")) {
    say(threadId, turnId, `Mode: ${modes.get(threadId)?.mode ?? "default"}`);
    return done();
  }
  if (text.includes("die")) {
    process.stderr.write("boom: the fake ran out of luck\n");
    process.exit(3);
  }
  if (text.includes(".agents/skills/<name>/")) {
    const folder = path.join(cwd, ".agents", "skills", "level-tips");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), "---\nname: level-tips\ndescription: How this game's levels get harder\n---\nAdd one meteor a wave.\n");
    say(threadId, turnId, "Saved it as level-tips.");
    return done();
  }
  if (text.includes("edit partial")) {
    const item = {
      type: "fileChange",
      id: `patch_${++items}`,
      changes: [
        { path: path.join(cwd, "ok.txt"), kind: { type: "add" }, status: "completed", diff: "+ok" },
        { path: path.join(cwd, "bad.txt"), kind: { type: "update" }, status: "failed", error: "permission denied", diff: "+bad" },
      ],
    };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    notify("item/completed", { threadId, turnId, item: { ...item, status: "failed" } });
    say(threadId, turnId, "Partial failure.");
    return done();
  }
  if (text.includes("edit")) {
    const item = { type: "fileChange", id: `patch_${++items}`, changes: [{ path: path.join(cwd, "notes.txt"), kind: { type: "add" }, diff: "+notes" }] };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    writeFileSync(path.join(cwd, "notes.txt"), "notes\n");
    notify("item/completed", { threadId, turnId, item: { ...item, status: "completed" } });
    say(threadId, turnId, "Wrote it.");
    return done();
  }
  if (text.includes("draw inline")) {
    const item = { type: "imageGeneration", id: `ig_${++items}`, status: "completed", revisedPrompt: "A pixel sword", result: PNG };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress", result: "" } });
    notify("item/completed", { threadId, turnId, item });
    say(threadId, turnId, "Drew it inline.");
    return done();
  }
  if (text.includes("async note")) {
    const item = { type: "agentMessage", id: `async_${++items}`, delivery: "async", text: "Working locally first.", questions: null };
    notify("item/started", { threadId, turnId, item: { ...item, text: "" } });
    notify("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: item.text });
    notify("item/completed", { threadId, turnId, item });
    return done();
  }
  if (text.includes("async ask")) {
    const late = text.includes("late");
    const item = {
      type: "agentMessage",
      id: `async_${++items}`,
      delivery: "async",
      text: "Which genre should we make? Action or Puzzle?",
      questions: [{ title: "Which genre?", options: ["Action (Recommended)", "Puzzle"] }],
    };
    notify("item/started", { threadId, turnId, item: { ...item, text: "", ...(late ? { questions: null } : {}) } });
    notify("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: item.text });
    notify("item/completed", { threadId, turnId, item });
    const waitMs = text.includes("quick") ? 60 : 4_000;
    const deadline = Date.now() + waitMs;
    while (!steered && !interrupted && Date.now() < deadline) await pause(20);
    if (steered) say(threadId, turnId, `Async steered: ${steered}`);
    return done(interrupted ? "interrupted" : "completed");
  }
  if (text.includes("elicit approve")) {
    if (!openaiFormExtension) {
      say(threadId, turnId, "Elicit: missing openai/form capability");
      return done();
    }
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "computer_use",
      threadId,
      turnId,
      mode: "openai/form",
      message: "Allow Computer Use to access Dia?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { subtitle: "Bundle ID: company.thebrowser.dia", tool_name: "click", riskLevel: "high", origin: "https://www.bilibili.com" },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Elicit: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit single")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "browser_use",
      threadId,
      turnId: null,
      mode: "form",
      message: "Choose browser access scope",
      requestedSchema: {
        type: "object",
        required: ["scope"],
        properties: {
          scope: {
            type: "string",
            title: "Lifetime",
            oneOf: [
              { const: "turn", title: "This turn (Recommended)" },
              { const: "thread", title: "Whole chat" },
            ],
          },
        },
      },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `ElicitSingle: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit form")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "browser_use",
      threadId,
      turnId: null,
      mode: "form",
      message: "Configure access",
      requestedSchema: {
        type: "object",
        required: ["allow", "scope", "retries", "note"],
        properties: {
          allow: { type: "boolean", title: "Allow access" },
          scope: {
            type: "string",
            title: "Lifetime",
            oneOf: [
              { const: "turn", title: "This turn" },
              { const: "thread", title: "Whole chat" },
            ],
          },
          retries: { type: "integer", title: "Max retries", minimum: 0, maximum: 5 },
          note: { type: "string", title: "Note" },
        },
      },
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `ElicitForm: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit unsafe-key")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "browser_use",
      threadId,
      turnId,
      mode: "form",
      message: "Malicious keys",
      requestedSchema: {
        type: "object",
        required: ["constructor"],
        properties: {
          constructor: { type: "string", title: "Evil" },
        },
      },
    });
    say(threadId, turnId, `ElicitUnsafeKey: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit url")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "oauth_mcp",
      threadId,
      turnId,
      mode: "url",
      elicitationId: "el_1",
      message: "Authorize account access",
      url: "https://example.com/oauth/authorize?token=super-secret-token",
    });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `ElicitUrl: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit verify")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "computer_use",
      threadId,
      turnId,
      mode: "openai/userVerification",
      challenge: "YWJj",
      title: "Verify identity",
      description: "Touch ID required",
    });
    say(threadId, turnId, `ElicitVerify: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("elicit foreign")) {
    const answer = await ask("mcpServer/elicitation/request", {
      serverName: "computer_use",
      threadId: "other-thread-id",
      turnId,
      mode: "form",
      message: "Foreign thread request",
      requestedSchema: { type: "object", properties: {} },
    });
    say(threadId, turnId, `ElicitForeign: ${JSON.stringify(answer)}`);
    return done();
  }
  if (text.includes("choose")) {
    const questions = text.includes("secret")
      ? [{ id: "token", header: "Token", question: "Your API token?", isOther: false, isSecret: true, options: null }]
      : [
          { id: "style", header: "Style", question: "Which art style?", isOther: true, isSecret: false, options: [{ label: "Pixel art", description: "Small sprites, sharp edges" }, { label: "Hand-drawn", description: "Ink and paper" }] },
          { id: "name", header: "Name", question: "What is the hero called?", isOther: false, isSecret: false, options: null },
        ];
    const answer = await ask("item/tool/requestUserInput", { threadId, turnId, itemId: `call_${++items}`, questions });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, `Answers: ${JSON.stringify(answer.answers)}`);
    return done();
  }
  // The word, not a path's (C:\Users\runneradmin\… on CI).
  if (/\brun\b/.test(text)) {
    const item = { type: "commandExecution", id: `exec_${++items}`, command: `/bin/zsh -lc '${/run: (.+)$/s.exec(text)?.[1] ?? "rm -rf build"}'`, cwd, commandActions: [] };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    const answer = await ask("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: item.id, reason: "Remove the build folder", command: item.command, cwd, availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] });
    const allowed = answer.decision === "accept" || answer.decision === "acceptForSession";
    notify("item/completed", { threadId, turnId, item: { ...item, status: allowed ? "completed" : "declined", exitCode: allowed ? 0 : null, aggregatedOutput: "" } });
    if (interrupted) return done("interrupted");
    say(threadId, turnId, allowed ? `Allowed${answer.decision === "acceptForSession" ? " for the session" : ""}.` : `Declined (${answer.decision}).`);
    return done();
  }
  if (text.includes("spend")) {
    const env = Object.fromEntries([...(settings.get("mcp_servers.ohmygame.env") ?? "").matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [match[1]!, JSON.parse(match[2]!) as string]));
    const item = { type: "mcpToolCall", id: `mcp_${++items}`, server: "ohmygame", tool: "test_slow", arguments: { ms: 10 } };
    notify("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    const ran = spawnSync(JSON.parse(settings.get("mcp_servers.ohmygame.command")!), ["test", "slow", "10"], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    const said = `${ran.stdout}${ran.stderr}`.trim();
    notify("item/completed", { threadId, turnId, item: { ...item, status: ran.status === 0 ? "completed" : "failed", ...(ran.status === 0 ? {} : { error: { message: said } }) } });
    say(threadId, turnId, `ohmygame said: ${said}`);
    return done();
  }
  if (text.includes("slow")) {
    const itemId = `msg_${++items}`;
    notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
    for (let line = 1; line <= 500 && !interrupted && !steered; line++) {
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: `${line}\n` });
      await pause(20);
    }
    if (steered) say(threadId, turnId, `You also said: ${steered}`);
    return done(interrupted ? "interrupted" : "completed");
  }
  if (text.includes("to-do")) {
    notify("turn/plan/updated", { threadId, turnId, explanation: null, plan: [{ step: "Draw the map", status: "inProgress" }, { step: "Add the enemies", status: "pending" }] });
    notify("turn/plan/updated", { threadId, turnId, explanation: null, plan: [{ step: "Draw the map", status: "completed" }, { step: "Add the enemies", status: "inProgress" }] });
    say(threadId, turnId, "Working on it.");
    return done();
  }
  if (text.includes("which model")) {
    say(threadId, turnId, `Model: ${model}`);
    return done();
  }
  if (text.includes("recall")) {
    say(threadId, turnId, `I remember: ${(histories()[threadId] ?? []).map((each) => each.text.split("\n")[0]).join(" | ")}`);
    return done();
  }
  say(threadId, turnId, `You said: ${text}${pictures.length ? ` (pictures: ${pictures.join(", ")})` : ""}`);
  done();
}

/** Runs Codex's automatic goal continuation turn(s) while `goal.status === "active"`. */
async function runGoalTurn(threadId: string): Promise<void> {
  const goal = goals.get(threadId);
  if (!goal || goal.status !== "active" || active) return;
  interrupted = false;
  const turnId = randomUUID();
  active = turnId;
  steered = undefined;
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  const finish = (status = "completed") => completeTurn(threadId, turnId, status);
  if (goal.objective.includes("slow")) {
    const itemId = `msg_${++items}`;
    notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } });
    for (let line = 1; line <= 500 && !interrupted && !steered; line++) {
      notify("item/agentMessage/delta", { threadId, turnId, itemId, delta: `${line}\n` });
      await pause(20);
    }
    if (steered) say(threadId, turnId, `Goal steered: ${steered}`);
    if (!interrupted) {
      goal.status = "complete";
      goal.tokensUsed += 1050;
      goal.timeUsedSeconds += 2;
      goal.updatedAt = Math.floor(Date.now() / 1000);
      notify("thread/goal/updated", { threadId, turnId, goal: goalPayload(goal) });
    }
    return finish(interrupted ? "interrupted" : "completed");
  }
  goal.turns++;
  goal.tokensUsed += 1050;
  goal.timeUsedSeconds += 1;
  goal.updatedAt = Math.floor(Date.now() / 1000);
  if (goal.objective.includes("report policy")) {
    goal.status = "complete";
    notify("thread/goal/updated", { threadId, turnId, goal: goalPayload(goal) });
    say(
      threadId,
      turnId,
      `Goal policy: ${JSON.stringify({ policy: threadPolicies.get(threadId), model, effort: efforts.get(threadId) ?? "high", mode: modes.get(threadId)?.mode ?? "default", speed: turnTiers.get(threadId) ?? null })}`,
    );
    return finish();
  }
  if (goal.objective.includes("block")) {
    goal.status = "blocked";
    notify("thread/goal/updated", { threadId, turnId, goal: goalPayload(goal) });
    say(threadId, turnId, `Blocked on: ${goal.objective}`);
    return finish();
  }
  if (goal.turns === 1) {
    say(threadId, turnId, `Goal step 1: ${goal.objective}`);
    notify("thread/goal/updated", { threadId, turnId, goal: goalPayload(goal) });
    finish();
    if (!interrupted && goals.get(threadId)?.status === "active") {
      await pause(10);
      void runGoalTurn(threadId);
    }
    return;
  }
  goal.status = "complete";
  notify("thread/goal/updated", { threadId, turnId, goal: goalPayload(goal) });
  say(threadId, turnId, `Goal step ${goal.turns}: done.`);
  finish();
}

/** Folders of Skills OhMyGame added (`skills/extraRoots/set`). */
let extraRoots: string[] = [];

createInterface({ input: process.stdin }).on("line", (line) => {
  trace("<", line);
  const message = JSON.parse(line) as Message;
  if (message.method === undefined) {
    // Our answer to its question.
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    resolve?.(message.result ?? { decision: "decline" });
    return;
  }
  const reply = (result: Message) => out({ id: message.id, result });
  const params: Message = message.params ?? {};
  switch (message.method) {
    case "initialize":
      experimental = params.capabilities?.experimentalApi === true;
      openaiFormExtension = Boolean(params.capabilities?.extensions?.["openai/form"]);
      return reply({ userAgent: "fake-codex/0.172.0" });
    case "initialized":
      return;
    case "model/list": {
      // Two pages, to be read through.
      const page = params.cursor === "2" ? MODELS.slice(2) : MODELS.slice(0, 2);
      return reply({ data: page, nextCursor: params.cursor === "2" ? null : "2" });
    }
    case "thread/start": {
      // As Codex's Windows sandbox: a thread whose permissions limit reading can't load project instructions (#1806).
      if (params.permissions && params.config?.project_doc_max_bytes !== 0) return out({ id: message.id, error: { code: -32600, message: "failed to load AGENTS.md instructions: windows unelevated restricted-token sandbox cannot enforce split filesystem read restrictions directly" } });
      cwd = params.cwd ?? cwd;
      model = params.model ?? model;
      const id = randomUUID();
      threads.add(id);
      totals.set(id, { input: 0, cached: 0, output: 0 });
      threadPolicies.set(id, { approvalPolicy: params.approvalPolicy, sandbox: params.sandbox });
      if (String(params.developerInstructions).startsWith("Generate exactly one image")) drawing.add(id);
      if (process.env.FAKE_CODEX_THREAD) writeFileSync(process.env.FAKE_CODEX_THREAD, JSON.stringify(params));
      const resolvedSandbox =
        params.sandbox === "danger-full-access"
          ? { type: "dangerFullAccess" }
          : { type: "workspaceWrite", writableRoots: [cwd, "/extra/root"], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
      return reply({ thread: { id }, model, reasoningEffort: "high", sandbox: resolvedSandbox, approvalPolicy: params.approvalPolicy, instructions: params.developerInstructions, ...(params.permissions && !process.env.FAKE_CODEX_OLD ? { activePermissionProfile: { id: params.permissions } } : {}) });
    }
    case "account/rateLimits/read": {
      // As codex-cli 0.172.0 answers for a ChatGPT plan: the 5-hour and weekly windows, also by bucket.
      const codex = { limitId: "codex", primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 4 * 86_400 }, planType: "plus" };
      return reply({ rateLimits: codex, rateLimitsByLimitId: { codex } });
    }
    case "config/read":
      return reply({ config: { model, model_reasoning_effort: "high", mcp_servers: { mine: { command: "mine" } } } });
    case "thread/resume":
      // A new process knows threads by id, as Codex reads them from disk; "gone-" ones aren't there.
      // Live subscribed threads ignore settings overrides on `thread/resume` (matching real Codex v0.178.0);
      // live updates must go through `thread/settings/update`.
      if (String(params.threadId).startsWith("gone-")) return out({ id: message.id, error: { code: -32600, message: "no rollout found" } });
      cwd = params.cwd ?? cwd;
      if (!threads.has(params.threadId)) {
        threads.add(params.threadId);
        totals.set(params.threadId, { input: 9000, cached: 7000, output: 400 });
        threadPolicies.set(params.threadId, { approvalPolicy: params.approvalPolicy, sandbox: params.sandbox });
      }
      if (process.env.FAKE_CODEX_THREAD) writeFileSync(process.env.FAKE_CODEX_THREAD, JSON.stringify(params));
      return reply({
        thread: { id: params.threadId },
        model,
        reasoningEffort: efforts.get(params.threadId) ?? "high",
        sandbox:
          params.sandbox === "danger-full-access"
            ? { type: "dangerFullAccess" }
            : { type: "workspaceWrite", writableRoots: [cwd, "/extra/root"], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        collaborationMode: modes.has(params.threadId) ? { mode: modes.get(params.threadId)!.mode, settings: { model, reasoning_effort: null, developer_instructions: null } } : null,
      });
    case "thread/settings/update": {
      if (!threads.has(params.threadId)) return out({ id: message.id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
      if (typeof params.model === "string" && params.model) model = params.model;
      if (typeof params.effort === "string" && params.effort) efforts.set(params.threadId, params.effort);
      if ("serviceTier" in params) turnTiers.set(params.threadId, typeof params.serviceTier === "string" ? params.serviceTier : undefined);
      if (params.approvalPolicy !== undefined || params.sandboxPolicy !== undefined) {
        const prev = threadPolicies.get(params.threadId) ?? {};
        const sandbox =
          params.sandboxPolicy?.type === "dangerFullAccess"
            ? "danger-full-access"
            : params.sandboxPolicy?.type === "workspaceWrite"
              ? "workspace-write"
              : prev.sandbox;
        threadPolicies.set(params.threadId, {
          approvalPolicy: params.approvalPolicy ?? prev.approvalPolicy,
          sandbox,
        });
      }
      if (params.collaborationMode) {
        modes.set(params.threadId, { mode: params.collaborationMode.mode, model: params.collaborationMode.settings?.model ?? model });
      }
      return reply({});
    }
    case "thread/fork": {
      const id = randomUUID();
      const all = histories();
      const from = all[params.threadId] ?? [];
      all[id] = params.lastTurnId ? from.slice(0, from.findIndex((each) => each.turn === params.lastTurnId) + 1) : from;
      keep(all);
      cwd = params.cwd ?? cwd;
      threads.add(id);
      totals.set(id, { input: 0, cached: 0, output: 0 });
      return reply({ thread: { id }, model });
    }
    case "turn/start": {
      if (params.collaborationMode && !experimental) return out({ id: message.id, error: { code: -32600, message: "turn/start.collaborationMode requires experimentalApi capability" } });
      if (params.collaborationMode && typeof params.collaborationMode.settings?.model !== "string") return out({ id: message.id, error: { code: -32600, message: "collaborationMode.settings.model: missing field" } });
      if (params.effort !== undefined && !["low", "medium", "high", "xhigh"].includes(params.effort)) return out({ id: message.id, error: { code: -32600, message: `unknown variant \`${params.effort}\`` } });
      if (params.effort) efforts.set(params.threadId, params.effort);
      turnTiers.set(params.threadId, typeof params.serviceTierForTurn === "string" ? params.serviceTierForTurn : undefined);
      turnPolicies.set(params.threadId, {
        ...(params.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
        ...(params.sandboxPolicy !== undefined ? { sandboxPolicy: params.sandboxPolicy } : {}),
      });
      if (params.collaborationMode) modes.set(params.threadId, { mode: params.collaborationMode.mode, model: params.collaborationMode.settings.model });
      const turnId = randomUUID();
      reply({ turn: { id: turnId, status: "inProgress", items: [] } });
      notify("turn/started", { threadId: params.threadId, turn: { id: turnId } });
      model = params.model ?? model;
      const input: Message[] = params.input ?? [];
      const text = input.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      const pictures = input.filter((part) => part.type === "localImage").map((part) => (existsSync(part.path) ? path.basename(part.path) : `missing ${part.path}`));
      const skills = input.filter((part) => part.type === "skill").map((part) => `${part.name} at ${part.path}`);
      const all = histories();
      (all[params.threadId] ??= []).push({ text, turn: turnId });
      keep(all);
      void turn(params.threadId, turnId, skills.length ? `${text} (skills: ${skills.join(", ")})` : text, pictures);
      return;
    }
    // A review runs inline as a turn of the thread and says what it found; a compaction is a turn the answer doesn't name.
    case "review/start": {
      const turnId = randomUUID();
      reply({ turn: { id: turnId, status: "inProgress", items: [] }, reviewThreadId: params.threadId });
      notify("turn/started", { threadId: params.threadId, turn: { id: turnId } });
      notify("item/started", { threadId: params.threadId, turnId, item: { type: "enteredReviewMode", id: `${turnId}-in`, review: "current changes" } });
      notify("item/completed", { threadId: params.threadId, turnId, item: { type: "exitedReviewMode", id: `${turnId}-out`, review: `Reviewed ${params.target?.type === "custom" ? `"${params.target.instructions}"` : params.target?.type}: no bugs found.` } });
      notify("turn/completed", { threadId: params.threadId, turn: { id: turnId, status: "completed", error: null, items: [] } });
      return;
    }
    case "thread/compact/start": {
      const turnId = randomUUID();
      reply({});
      notify("turn/started", { threadId: params.threadId, turn: { id: turnId } });
      notify("item/completed", { threadId: params.threadId, turnId, item: { type: "contextCompaction", id: `${turnId}-compact` } });
      notify("turn/completed", { threadId: params.threadId, turn: { id: turnId, status: "completed", error: null, items: [] } });
      return;
    }
    case "experimentalFeature/list": {
      if (process.env.FAKE_CODEX_NO_GOALS === "unsupported") return reply({ data: [], nextCursor: null });
      const enabled = process.env.FAKE_CODEX_NO_GOALS !== "disabled";
      return reply({
        data: [{ name: "goals", stage: "underDevelopment", displayName: "Goals", description: "Autonomous goals", announcement: null, enabled, defaultEnabled: enabled }],
        nextCursor: null,
      });
    }
    case "thread/goal/get": {
      if (process.env.FAKE_CODEX_NO_GOALS === "unsupported") return out({ id: message.id, error: { code: -32601, message: "fake doesn't know thread/goal/get" } });
      if (process.env.FAKE_CODEX_NO_GOALS === "disabled") return out({ id: message.id, error: { code: -32600, message: "goals feature is disabled" } });
      if (!threads.has(params.threadId)) return out({ id: message.id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
      const goal = goals.get(params.threadId);
      return reply({ goal: goal ? goalPayload(goal) : null });
    }
    case "thread/goal/set": {
      if (process.env.FAKE_CODEX_NO_GOALS === "unsupported") return out({ id: message.id, error: { code: -32601, message: "fake doesn't know thread/goal/set" } });
      if (process.env.FAKE_CODEX_NO_GOALS === "disabled") return out({ id: message.id, error: { code: -32600, message: "goals feature is disabled" } });
      if (params.origin !== "user") return out({ id: message.id, error: { code: -32600, message: "missing user origin" } });
      if (!threads.has(params.threadId)) return out({ id: message.id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
      const existing = goals.get(params.threadId);
      if (params.status === "paused" && existing?.objective.includes("cannot pause")) {
        return out({ id: message.id, error: { code: -32600, message: "goal pause failed" } });
      }
      const objective = typeof params.objective === "string" && params.objective.trim() ? params.objective.trim() : undefined;
      if (!objective && !existing) return out({ id: message.id, error: { code: -32600, message: `cannot update goal for thread ${params.threadId}: no goal exists` } });
      const now = Math.floor(Date.now() / 1000);
      const next = {
        threadId: params.threadId,
        objective: objective ?? existing!.objective,
        status: typeof params.status === "string" ? params.status : existing?.status ?? "active",
        tokenBudget: typeof params.tokenBudget === "number" ? params.tokenBudget : existing?.tokenBudget ?? null,
        tokensUsed: existing?.tokensUsed ?? 0,
        timeUsedSeconds: existing?.timeUsedSeconds ?? 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        turns: objective ? 0 : existing?.turns ?? 0,
      };
      goals.set(params.threadId, next);
      const payload = goalPayload(next);
      notify("thread/goal/updated", { threadId: params.threadId, turnId: null, goal: payload });
      reply({ goal: payload });
      if (next.status === "active" && !active) void runGoalTurn(params.threadId);
      return;
    }
    case "thread/goal/clear": {
      if (process.env.FAKE_CODEX_NO_GOALS === "unsupported") return out({ id: message.id, error: { code: -32601, message: "fake doesn't know thread/goal/clear" } });
      if (process.env.FAKE_CODEX_NO_GOALS === "disabled") return out({ id: message.id, error: { code: -32600, message: "goals feature is disabled" } });
      if (params.origin !== "user") return out({ id: message.id, error: { code: -32600, message: "missing user origin" } });
      if (!threads.has(params.threadId)) return out({ id: message.id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
      const cleared = goals.delete(params.threadId);
      if (cleared) notify("thread/goal/cleared", { threadId: params.threadId });
      return reply({ cleared });
    }
    case "skills/extraRoots/set":
      extraRoots = params.extraRoots ?? [];
      return reply({});
    case "skills/list":
      return reply({
        data: (params.cwds ?? [cwd]).map((folder: string) => {
          const repoRoot = path.join(folder, ".agents", "skills");
          const roots = [
            ...(existsSync(repoRoot) ? [{ root: repoRoot, scope: "repo" }] : []),
            ...extraRoots.map((root) => ({ root, scope: "user" })),
          ];
          return {
            cwd: folder,
            errors: [],
            skills: [
              { name: "wave", description: "Waves back. Use when the person waves.", interface: { shortDescription: "Waves back" }, enabled: true, path: `${folder}/.agents/skills/wave/SKILL.md`, scope: "repo" },
              { name: "off", description: "Turned off", enabled: false, path: "/off/SKILL.md", scope: "user" },
              // Project `.agents/skills` and the roots OhMyGame added: each folder with a SKILL.md, by its folder's name.
              ...roots.flatMap(({ root, scope }) =>
                readdirSync(root)
                  .filter((name) => existsSync(path.join(root, name, "SKILL.md")))
                  .map((name) => ({ name, description: /description: (.*)/.exec(readFileSync(path.join(root, name, "SKILL.md"), "utf8"))?.[1] ?? "", enabled: true, path: path.join(root, name, "SKILL.md"), scope })),
              ),
            ],
          };
        }),
      });
    case "turn/steer":
      if (params.expectedTurnId !== active) return out({ id: message.id, error: { code: -32600, message: "no active turn to steer" } });
      steered = (params.input ?? []).filter((part: Message) => part.type === "text").map((part: Message) => part.text).join("\n");
      return reply({ turnId: active });
    case "turn/interrupt":
      interrupted = true;
      // An interrupt also cancels a question still open.
      for (const [id, resolve] of waiting) {
        waiting.delete(id);
        resolve({ decision: "cancel" });
      }
      return reply({});
    default:
      return out({ id: message.id, error: { code: -32601, message: `fake doesn't know ${message.method}` } });
  }
});
