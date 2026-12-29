// A stand-in for `claude -p --input-format stream-json --output-format stream-json`, written from what Claude Code
// 2.1.336 sent. What it does depends on words in the message:
//   edit   writes notes.txt (no question: the chat runs in acceptEdits)
//   as a Skill   writes the Skill level-tips in the project's .agents/skills
//   run    asks to run a command (can_use_tool), `rm -rf build` or what follows `run: `, and says what it was told
//   what mode  says its permission mode (from --permission-mode, then set_permission_mode)
// In plan mode (set_permission_mode plan) any message gets a plan: ExitPlanMode's tool call and its permission
// request, then what it was told.
//   choose asks two questions with AskUserQuestion (an art style; levels, several) and says the answers it got
//   spend  runs `$OMG_BIN test slow 10`, a paid entry, as Claude's Bash tool would, and says what omg printed
//   slow   streams a line every 20 ms until interrupted
//   die    quits with an error
//   which model  says the model it is on (from --model, then set_model)
//   to-do  writes a two-step to-do list with TodoWrite, then again with the first step done
//   what effort  says its effort level (from --effort, then apply_flag_settings' effortLevel; null takes it back off)
//   recall  says the messages its session has (first lines), kept in <FAKE_CLAUDE_ARGS>.history.json: --resume with
//           --fork-session makes a new session with the old one's, through the reply --resume-session-at names
// Anything else: "You said: <message>", and the pictures' types if any came. `initialize` lists two models, and
// commands (a Skill and built-ins, some only for its terminal) as Claude Code 2.1.336 does. FAKE_CLAUDE_ARGS names a file to write its arguments to.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

type Message = Record<string, any>;
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2.9.0 (Claude Code)");
  process.exit(0);
}
// Signed in unless FAKE_CLAUDE_SIGNED_OUT is set, as `claude auth status` says it; "slow" takes a moment to say so.
const signedOut = Boolean(process.env.FAKE_CLAUDE_SIGNED_OUT);
if (args[0] === "auth" && args[1] === "status") {
  if (process.env.FAKE_CLAUDE_SIGNED_OUT === "slow") await new Promise((resolve) => setTimeout(resolve, 500));
  console.log(JSON.stringify({ loggedIn: !signedOut, ...(signedOut ? {} : { email: "pat@example.com", subscriptionType: "max" }), authMethod: signedOut ? "none" : "claude.ai", apiProvider: "firstParty" }, null, 2));
  process.exit(signedOut ? 1 : 0);
}
// With how long the `omg` it runs waits, which the chat sets: the last argument, after the real ones.
if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify([...args, `OMG_WAIT=${process.env.OMG_WAIT}`]));
// And next to them, where its Anthropic API is and how it signs in there.
const API_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"];
const CLIENT_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_DISABLE_ARTIFACT"];
// And the variables carrying the person's MCP servers' values.
const MCP_ENV = Object.keys(process.env).filter((name) => /^(OMG_MCP_|MCPTEST_)/.test(name));
if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(`${process.env.FAKE_CLAUDE_ARGS}.env`, JSON.stringify(Object.fromEntries([...API_ENV, ...CLIENT_ENV, ...MCP_ENV].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))));
const resume = args.indexOf("--resume");
const forked = args.includes("--fork-session");
const session = resume >= 0 && !forked ? args[resume + 1]! : randomUUID();
// Each session's messages, with the uuid of the reply that ended each one's turn.
const historyFile = process.env.FAKE_CLAUDE_ARGS ? `${process.env.FAKE_CLAUDE_ARGS}.history.json` : undefined;
type History = Record<string, { text: string; reply?: string }[]>;
const histories = (): History => (historyFile && existsSync(historyFile) ? JSON.parse(readFileSync(historyFile, "utf8")) : {});
const keep = (history: History) => historyFile && writeFileSync(historyFile, JSON.stringify(history));
if (forked) {
  const all = histories();
  const from = all[args[resume + 1]!] ?? [];
  const at = args.includes("--resume-session-at") ? args[args.indexOf("--resume-session-at") + 1] : undefined;
  all[session] = at ? from.slice(0, from.findIndex((each) => each.reply === at) + 1) : from;
  keep(all);
}
let lastReply: string | undefined;
const out = (message: Message): void => void process.stdout.write(`${JSON.stringify(message)}\n`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waiting = new Map<string, (response: Message) => void>();
let interrupted = false;
let mode = args.includes("--permission-mode") ? args[args.indexOf("--permission-mode") + 1]! : "default";
let model = args.includes("--model") ? args[args.indexOf("--model") + 1]! : "default";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** `--effort`, which a flag setting overlays; null in a flag setting goes back to it. */
const flagEffort = args.includes("--effort") ? args[args.indexOf("--effort") + 1]! : undefined;
let effort: string | undefined;
let fastMode: boolean | undefined;
const COMMANDS = [
  { name: "wave", description: "Waves back. Use when the person waves.", argumentHint: "" },
  { name: "compact", description: "Free up context by summarizing the conversation so far", argumentHint: "<optional custom summarization instructions>", builtin: true, hostLineRunsOwn: true },
  { name: "color", description: "Set the prompt bar color for this session", argumentHint: "[red|blue]", builtin: true },
  { name: "init", description: "Initialize a new CLAUDE.md file with codebase documentation", argumentHint: "", builtin: true },
  { name: "security-review", description: "Complete a security review of the pending changes on the current branch", argumentHint: "", builtin: true },
  { name: "debug", description: "Enable debug logging for this session and help diagnose issues", argumentHint: "[issue description]", builtin: true },
  { name: "usage", description: "Show session cost, plan usage, and what's contributing to your limits", argumentHint: "", builtin: true, menuDescription: "Show plan usage" },
];
// A plugin's Skills, as Claude Code lists them: `<plugin>:<skill>`.
const pluginDir = args.includes("--plugin-dir") ? args[args.indexOf("--plugin-dir") + 1]! : undefined;
if (pluginDir) {
  const plugin = (JSON.parse(readFileSync(path.join(pluginDir, ".claude-plugin/plugin.json"), "utf8")) as { name: string }).name;
  for (const name of readdirSync(path.join(pluginDir, "skills")).filter((each) => existsSync(path.join(pluginDir, "skills", each, "SKILL.md"))))
    COMMANDS.push({ name: `${plugin}:${name}`, description: /description: (.*)/.exec(readFileSync(path.join(pluginDir, "skills", name, "SKILL.md"), "utf8"))?.[1] ?? "", argumentHint: "" });
}
const MODELS = process.env.FAKE_CLAUDE_MODELS ? JSON.parse(process.env.FAKE_CLAUDE_MODELS) : [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsFastMode: true },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Most efficient for simpler tasks", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsFastMode: false },
];
// `get_usage` on a subscription, as Claude Code 2.1.337 describes it: each window's percentage and ISO reset.
const hence = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const USAGE = { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 12, resets_at: hence(2) }, seven_day: { utilization: 40, resets_at: hence(72) }, seven_day_opus: null } };
let requests = 0;
let messages = 0;

function say(text: string, stream = true): void {
  const id = `msg_${++messages}`;
  if (stream) {
    out({ type: "stream_event", event: { type: "message_start", message: { id } } });
    // Claude Code streams a thinking block first; the complete message below leaves it out, so indexes differ.
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
    out({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } });
    for (const part of text.match(/.{1,6}/gs) ?? []) out({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: part } } });
  }
  lastReply = randomUUID();
  // Each request's usage: its prompt (cached or not) and reply, how full the context is.
  out({ type: "assistant", uuid: lastReply, session_id: session, message: { id, model, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 9_980, output_tokens: 0 } } });
}

function tool(name: string, input: Message, result: string, isError = false): void {
  const id = `toolu_${++messages}`;
  lastReply = randomUUID();
  out({ type: "assistant", uuid: lastReply, session_id: session, message: { id: `msg_${messages}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
}

// A turn's usage, as Claude Code adds up its requests; its cost is the session's so far, resumed ones included.
const done = (subtype = "success"): void => {
  const all = histories();
  const turns = all[session] ?? (all[session] = []);
  if (turns.length) turns.at(-1)!.reply = lastReply;
  keep(all);
  out({ type: "result", subtype, is_error: subtype !== "success", session_id: session, total_cost_usd: Math.max(1, turns.length) * 0.0123, usage: { input_tokens: 120, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 55 }, modelUsage: { [model]: { contextWindow: 200_000 } } });
};

function ask(request: Message): Promise<Message> {
  const id = `req-${++requests}`;
  out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", ...request } });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function turn(text: string, pictures: string[]): Promise<void> {
  interrupted = false;
  const all = histories();
  (all[session] ??= []).push({ text });
  keep(all);
  out({ type: "system", subtype: "init", session_id: session, cwd: process.cwd(), model: "fake" });
  if (mode === "plan") {
    const input = { plan: `# Plan\n\n1. Read ${text}\n2. Change it` };
    lastReply = randomUUID();
    out({ type: "assistant", uuid: lastReply, session_id: session, message: { id: `msg_${++messages}`, role: "assistant", content: [{ type: "tool_use", id: "toolu_plan", name: "ExitPlanMode", input }] } });
    const answer = await ask({ tool_name: "ExitPlanMode", display_name: "ExitPlanMode", input, tool_use_id: "toolu_plan" });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_plan", content: answer.message ?? "", is_error: answer.behavior !== "allow" }] } });
    say(answer.behavior === "allow" ? "Leaving plan mode." : `Told: ${answer.message}`);
    return done();
  }
  if (text.includes("what effort")) {
    say(`Effort: ${effort ?? flagEffort ?? "its own"}`);
    return done();
  }
  if (text.includes("what speed")) {
    say(`Speed: ${fastMode === true ? "fast" : fastMode === false ? "standard" : "its own"}`);
    return done();
  }
  if (text.includes("what mode")) {
    say(`Mode: ${mode}`);
    return done();
  }
  if (text.includes("busy")) {
    for (const attempt of [1, 2]) {
      out({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 33051, error_status: 429, error: "rate_limit" });
    }
  }
  if (text.includes("die")) {
    process.stderr.write("boom: the fake ran out of luck\n");
    process.exit(3);
  }
  if (text.includes(".agents/skills/<name>/")) {
    const folder = path.join(process.cwd(), ".agents", "skills", "level-tips");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), "---\nname: level-tips\ndescription: How this game's levels get harder\n---\nAdd one meteor a wave.\n");
    tool("Write", { file_path: path.join(folder, "SKILL.md"), content: "…" }, "File created");
    say("Saved it as level-tips.");
    return done();
  }
  if (text.includes("edit")) {
    writeFileSync(path.join(process.cwd(), "notes.txt"), "notes\n");
    tool("Write", { file_path: path.join(process.cwd(), "notes.txt"), content: "notes\n" }, "File created");
    say("Wrote it.");
    return done();
  }
  if (text.includes("choose")) {
    const input = {
      questions: [
        { question: "Which art style?", header: "Style", multiSelect: false, options: [{ label: "Pixel art", description: "Small sprites, sharp edges" }, { label: "Hand-drawn", description: "Ink and paper" }] },
        { question: "Which levels first?", header: "Levels", multiSelect: true, options: [{ label: "Forest", description: "Trees" }, { label: "Cave", description: "Dark" }, { label: "Sky", description: "Clouds" }] },
      ],
    };
    // As Claude Code does: the tool call, then the permission request its answers come back in.
    lastReply = randomUUID();
    out({ type: "assistant", uuid: lastReply, session_id: session, message: { id: `msg_${++messages}`, role: "assistant", content: [{ type: "tool_use", id: "toolu_questions", name: "AskUserQuestion", input }] } });
    const answer = await ask({ tool_name: "AskUserQuestion", display_name: "AskUserQuestion", input, tool_use_id: "toolu_questions" });
    if (interrupted) return done("error_during_execution");
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_questions", content: answer.behavior === "allow" ? "answered" : answer.message, is_error: answer.behavior !== "allow" }] } });
    say(answer.behavior === "allow" ? `Answers: ${JSON.stringify(answer.updatedInput.answers)}` : `Denied: ${answer.message}`);
    return done();
  }
  if (text.includes("run")) {
    const command = /run: (.+)$/s.exec(text)?.[1] ?? "rm -rf build";
    const input = { command, description: "Remove the build folder" };
    const answer = await ask({ tool_name: "Bash", display_name: "Bash", input, description: "Remove the build folder", permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: command }], behavior: "allow", destination: "session" }], tool_use_id: "toolu_ask" });
    if (interrupted) return done("error_during_execution");
    if (answer.behavior === "allow") tool("Bash", answer.updatedInput, "");
    say(answer.behavior === "allow" ? `Allowed${answer.updatedPermissions ? " always" : ""}.` : `Denied: ${answer.message}`);
    return done();
  }
  if (text.includes("spend")) {
    const ran = spawnSync(process.env.OMG_BIN!, ["test", "slow", "10"], { encoding: "utf8" });
    const said = `${ran.stdout}${ran.stderr}`.trim();
    tool("Bash", { command: "omg test slow 10" }, said, ran.status !== 0);
    say(`omg said: ${said}`);
    return done();
  }
  if (text.includes("slow")) {
    out({ type: "stream_event", event: { type: "message_start", message: { id: `msg_${++messages}` } } });
    for (let line = 1; line <= 500 && !interrupted; line++) {
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${line}\n` } } });
      await pause(20);
    }
    return done(interrupted ? "error_during_execution" : "success");
  }
  if (text.includes("to-do")) {
    tool("TodoWrite", { todos: [{ content: "Draw the map", status: "in_progress", activeForm: "Drawing the map" }, { content: "Add the enemies", status: "pending", activeForm: "Adding the enemies" }] }, "Todos have been modified successfully.");
    tool("TodoWrite", { todos: [{ content: "Draw the map", status: "completed", activeForm: "Drawing the map" }, { content: "Add the enemies", status: "in_progress", activeForm: "Adding the enemies" }] }, "Todos have been modified successfully.");
    say("Working on it.");
    return done();
  }
  if (text.includes("which model")) {
    say(`Model: ${model}`);
    return done();
  }
  if (text.includes("recall")) {
    say(`I remember: ${(histories()[session] ?? []).map((each) => each.text.split("\n")[0]).join(" | ")}`);
    return done();
  }
  say(`You said: ${text}${pictures.length ? ` (pictures: ${pictures.join(", ")})` : ""}`);
  done();
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as Message;
  if (message.type === "control_request") {
    if (message.request.subtype === "interrupt") interrupted = true;
    if (message.request.subtype === "set_model") model = message.request.model;
    if (message.request.subtype === "set_permission_mode") mode = message.request.mode;
    if (message.request.subtype === "apply_flag_settings") {
      const settings = message.request.settings ?? {};
      if ("effortLevel" in settings) {
        const level = settings.effortLevel;
        if (level !== null && !EFFORTS.includes(level)) return out({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: `invalid_effort_level: ${level}` } });
        effort = level ?? undefined;
      }
      if ("fastMode" in settings) {
        fastMode = settings.fastMode === null ? undefined : Boolean(settings.fastMode);
      }
    }
    const fastState = process.env.FAKE_CLAUDE_FAST_MODE_STATE ?? "off";
    const fastDisabled = process.env.FAKE_CLAUDE_FAST_MODE_DISABLED_REASON;
    const initResponse = {
      models: process.env.FAKE_CLAUDE_LIST_MODELS ? [] : MODELS,
      commands: COMMANDS,
      fast_mode_state: fastState,
      ...(fastDisabled !== "none" ? { fast_mode_disabled_reason: fastDisabled ?? "sdk_opt_in_required" } : {}),
    };
    const response =
      message.request.subtype === "initialize"
        ? initResponse
        : message.request.subtype === "list_models"
          ? { models: MODELS }
          : message.request.subtype === "set_model"
            ? { model }
            : message.request.subtype === "get_usage"
              ? USAGE
              : {};
    out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
    // An interrupt also answers a question still open, as Claude Code cancels it.
    if (interrupted)
      for (const [id, resolve] of waiting) {
        waiting.delete(id);
        resolve({ behavior: "deny", message: "interrupted" });
      }
  } else if (message.type === "control_response") {
    const resolve = waiting.get(message.response.request_id);
    waiting.delete(message.response.request_id);
    resolve?.(message.response.response);
  } else if (message.type === "user") {
    const content = message.message.content;
    const blocks: Message[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
    const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    // Pictures come as base64 blocks; say their type and size so tests see what arrived.
    const pictures = blocks.filter((block) => block.type === "image").map((block) => `${block.source.media_type} ${Buffer.from(block.source.data, "base64").length} B`);
    // Signed out, Claude Code makes up a reply saying so and ends the turn with the same words.
    if (signedOut) {
      const said = "Not logged in · Please run /login";
      out({ type: "assistant", message: { id: "synthetic", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: said }] }, error: "authentication_failed", is_api_error_message: true, session_id: session });
      out({ type: "result", subtype: "success", is_error: true, result: said, session_id: session, total_cost_usd: 0 });
    } else void turn(text, pictures);
  }
});
