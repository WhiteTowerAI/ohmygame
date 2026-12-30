// A stand-in for an agent that speaks ACP over stdio (agentclientprotocol.com, protocol version 1), as
// Antigravity and OpenCode do. Its sessions offer a model option (fake-fast, fake-smart), a thought level (low, high)
// and a mode (build, plan; none with FAKE_ACP_NO_MODES), and the commands /init and /review. Each turn answers with
// its tokens and adds a cent to the session's cost (usage_update). Sessions are kept in <FAKE_ACP_STATE>/<id>.json,
// so a new process can resume one. What a turn does depends on words in the message:
//   which model / what effort  says the session's model or thought level
//   edit    reports an edit tool call on notes.txt, writes the file, then "Wrote it."
//   tools   reports execute, other, search, fetch, and read tool calls with partial/empty updates, then "Done."
//   run     asks permission to run `rm -rf build` (allow always, allow once, reject) and says what it was told
//   slow    streams a line every 20 ms until session/cancel
//   die     quits with an error
//   recall  says how many messages its session has had
//   told?   says whether OhMyGame's instructions came with this message
//   what mode  says the session's mode
// In plan mode (the mode, or a message that starts "[Plan mode") a turn asks to edit notes.txt, then answers with a
// plan saying what it was told.
// Anything else: "You said: <message>". FAKE_ACP_SIGNED_OUT makes session/new fail as a signed-out agent's does.
// FAKE_ACP_HOLD_START=<file> makes session/new wait until that file is there.
// FAKE_ACP_REQUIRE_MODEL_SET makes session/prompt fail until session/set_config_option has set the model at least once.
// FAKE_ACP_STALE_RESUME=once|always makes a resumed session report its valid current model but answer prompts with
// agy's plain-text retired-model warning and end_turn instead of replying: once until the model is set in this process,
// always even after (so only a fresh session/new succeeds).
// FAKE_ACP_LOG names a file each request's method and params go to, one JSON line each.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";

type Message = Record<string, any>;
if (process.argv.includes("--version")) {
  console.log("fake-acp 1.2.3");
  process.exit(0);
}

const state = process.env.FAKE_ACP_STATE ?? path.join(process.cwd(), ".fake-acp");
mkdirSync(state, { recursive: true });
const log = process.env.FAKE_ACP_LOG;

interface Session {
  id: string;
  cwd: string;
  model: string;
  effort: string;
  mode: string;
  cost: number;
  messages: string[];
}
const sessions = new Map<string, Session>();
// The executor's model needs to be confirmed in each process, including after a session is resumed.
const confirmedModels = new Set<string>();
const staleResume = process.env.FAKE_ACP_STALE_RESUME;
const resumedSessions = new Set<string>();
const STALE_MODEL_WARNING = "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found";
const save = (session: Session) => writeFileSync(path.join(state, `${session.id}.json`), JSON.stringify(session));
function load(id: string): Session | undefined {
  const file = path.join(state, `${id}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Session) : undefined;
}

const write = (record: Message) => process.stdout.write(`${JSON.stringify(record)}\n`);
const update = (sessionId: string, value: Message) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
const say = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

let next = 0;
const asked = new Map<number, (result: Message) => void>();
function ask(method: string, params: Message): Promise<Message> {
  const id = ++next;
  write({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => asked.set(id, resolve));
}

const configOptions = (session: Session) => [
  ...(process.env.FAKE_ACP_NO_MODES ? [] : [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: session.mode, options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] }]),
  { id: "model", name: "Model", category: "model", type: "select", currentValue: session.model, options: [{ value: "fake-fast", name: "Fake Fast", description: "Quick" }, { value: "fake-smart", name: "Fake Smart" }] },
  ...(process.env.FAKE_ACP_MODEL_LEVELS && session.model === "fake-fast"
    ? []
    : [{ id: "effort", name: "Thinking", category: "thought_level", type: "select", currentValue: session.effort, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }]),
];
const commands = (sessionId: string) =>
  setTimeout(() => update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "init", description: "Make AGENTS.md" }, { name: "review", description: "Review the changes", input: { hint: "what to review" } }] }), 20);

let cancelled: (() => void) | undefined;

async function prompt(session: Session, blocks: Message[]): Promise<Message> {
  if (process.env.FAKE_ACP_REQUIRE_MODEL_SET && !confirmedModels.has(session.id)) throw new Error("plan model not specified; you must specify a valid model");
  if (staleResume && resumedSessions.has(session.id) && (staleResume === "always" || !confirmedModels.has(session.id))) {
    if (blocks[0]?.text === "tool then warning") update(session.id, { sessionUpdate: "tool_call", toolCallId: "written", title: "Write notes.txt", kind: "edit", status: "completed" });
    if (staleResume === "always") {
      say(session.id, STALE_MODEL_WARNING.slice(0, 12));
      say(session.id, STALE_MODEL_WARNING.slice(12));
    } else say(session.id, STALE_MODEL_WARNING);
    if (blocks[0]?.text === "quote warning") say(session.id, " is the warning you asked about.");
    return { stopReason: "end_turn" };
  }
  const texts = blocks.filter((block) => block.type === "text").map((block) => String(block.text));
  const raw = texts.join("");
  const told = texts.some((text) => text.trimStart().startsWith("<instructions from OhMyGame>"));
  const text = texts.filter((each) => !each.trimStart().startsWith("<instructions from OhMyGame>")).join("\n");
  session.messages.push(text);
  session.cost += 0.01;
  save(session);
  const id = session.id;
  update(id, { sessionUpdate: "usage_update", used: 1000 * session.messages.length, size: 200000, cost: { amount: session.cost, currency: "USD" } });
  const usage = { inputTokens: 1000, cachedReadTokens: 800, outputTokens: 50, totalTokens: 1050 };
  // What it does depends on the message's first line: what the chat adds after (a handoff) isn't the person's words.
  const asked = text.split("\n")[0]!;
  if (raw === "/usage") {
    say(id, "Usage: 0 tokens");
    return { stopReason: "end_turn", usage };
  }
  if (raw.startsWith("/goal ")) {
    say(id, `Goal started: ${asked.slice("/goal ".length)} (told=${told})`);
    return { stopReason: "end_turn", usage };
  }
  if (session.mode === "plan" || text.startsWith("[Plan mode")) {
    const toolCall = { toolCallId: `edit-${session.messages.length}`, title: "Write notes.txt", kind: "edit", status: "pending" };
    update(id, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", { sessionId: id, toolCall, options: [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "failed" });
    say(id, `## Plan (mode ${session.mode})\n\n`);
    say(id, `1. Write notes (edit was ${answer.outcome?.optionId})`);
    return { stopReason: "end_turn", usage };
  }
  if (/what mode/.test(asked)) say(id, `Mode: ${session.mode}`);
  else if (/which model/.test(asked)) say(id, `Model: ${session.model}`);
  else if (/what effort/.test(asked)) say(id, `Effort: ${session.effort}`);
  else if (/told\?/.test(asked)) say(id, told ? "Told." : "Not told.");
  else if (/recall/.test(asked)) say(id, `Messages: ${session.messages.length}`);
  else if (/die/.test(asked)) {
    console.error("boom: the fake ran out of luck");
    process.exit(3);
  } else if (/slow/.test(asked)) {
    let count = 0;
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => say(id, `${++count}\n`), 20);
      cancelled = () => {
        clearInterval(timer);
        resolve();
      };
    });
    cancelled = undefined;
    return { stopReason: "cancelled" };
  } else if (/tools/.test(asked)) {
    update(id, { sessionUpdate: "tool_call", toolCallId: "c1", title: "python3 - <<'EOF'\nprint(1)\nEOF", kind: "execute", status: "in_progress", rawInput: { CommandLine: "python3 - <<'EOF'\nprint(1)\nEOF" } });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "c1", title: "", rawInput: {}, status: "completed", content: [{ type: "content", content: { type: "text", text: "1" } }] });
    update(id, { sessionUpdate: "tool_call", toolCallId: "c2", title: "npm test", kind: "execute", status: "in_progress" });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "o1", title: "Run custom helper", name: "custom_helper", kind: "other", status: "in_progress" });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "o1", title: "Run custom helper", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "t_steps", title: "Update steps", name: "update_steps", kind: "other", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "m1", title: "MCP Tool test_slow", kind: "execute", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "m2", title: "MCP Tool github:create_issue", kind: "execute", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "o2", title: "Plan layout", kind: "think", status: "in_progress" });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "o2", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "o3", kind: "other", status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "s1", title: "Search", kind: "search", status: "in_progress", rawInput: { query: "playerSpeed" } });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "s1", locations: [], status: "completed" });
    update(id, { sessionUpdate: "tool_call", toolCallId: "f1", title: "Fetch docs", kind: "fetch", status: "completed", rawInput: { url: "https://example.com/docs" } });
    update(id, { sessionUpdate: "tool_call", toolCallId: "r1", title: "Read main", kind: "read", status: "completed", rawInput: { file_path: path.join(session.cwd, "notes.txt") } });
    say(id, "Done.");
  } else if (/edit/.test(asked)) {
    const file = path.join(session.cwd, "notes.txt");
    update(id, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write notes.txt", kind: "edit", status: "in_progress", locations: [{ path: file }] });
    writeFileSync(file, "notes\n");
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Write notes.txt", locations: [], status: "completed", content: [{ type: "diff", path: file, oldText: null, newText: "notes\n" }] });
    say(id, "Wrote it.");
  } else if (/questions url/.test(asked)) {
    const answer = await ask("elicitation/create", {
      sessionId: id,
      mode: "url",
      message: "Sign in via browser",
      url: "https://example.com/auth",
    });
    say(id, `Elicited: ${JSON.stringify(answer)}`);
  } else if (/questions rich/.test(asked)) {
    update(id, { sessionUpdate: "tool_call", toolCallId: "q_tool", title: "Ask user", name: "question", kind: "other", status: "in_progress" });
    const answer = await ask("elicitation/create", {
      sessionId: id,
      mode: "form",
      message: "Clarify build options.",
      requestedSchema: {
        type: "object",
        properties: {
          env: {
            type: ["string", "null"],
            title: "Target environment?",
            enum: ["staging", "prod"],
            enumNames: ["Staging", "Production"],
          },
          count: {
            title: "How many levels?",
            anyOf: [
              {
                type: "integer",
                oneOf: [
                  { const: 1, title: "One" },
                  { const: 3, title: "Three" },
                ],
              },
              { type: "null" },
            ],
          },
          note: { type: ["string", "null"], title: "Extra note?" },
        },
      },
    });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "q_tool", status: "completed" });
    say(id, `Elicited: ${JSON.stringify(answer)}`);
  } else if (/questions/.test(asked)) {
    const answer = await ask("elicitation/create", {
      sessionId: id,
      mode: "form",
      message: "The agent has a question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Which art style?",
            oneOf: [
              { const: "1", title: "(Recommended) Pixel art" },
              { const: "2", title: "Hand-drawn" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
        },
      },
    });
    say(id, `Elicited: ${JSON.stringify(answer)}`);
  } else if (/mcp-omg/.test(asked)) {
    const toolCall = { toolCallId: `omg-${session.messages.length}`, title: "MCP Tool test_slow", kind: "execute", status: "pending", rawInput: { ms: 0 } };
    update(id, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", {
      sessionId: id,
      toolCall,
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = answer.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
    update(id, { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "completed" });
    say(id, `Told: ${outcome}`);
  } else if (/run/.test(asked)) {
    const toolCall = { toolCallId: `run-${session.messages.length}`, title: "Run rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } };
    update(id, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", {
      sessionId: id,
      toolCall,
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = answer.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
    update(id, { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: outcome === "reject" || outcome === "cancelled" ? "failed" : "completed" });
    say(id, `Told: ${outcome}`);
  } else {
    const pictures = blocks
      .filter((block) => block.type === "image")
      .map((block) => `${String(block.mimeType)} ${Buffer.from(String(block.data ?? ""), "base64").length} B`);
    say(id, `You said: ${text}${pictures.length ? ` (pictures: ${pictures.join(", ")})` : ""}`);
  }
  return { stopReason: "end_turn", usage };
}

async function handle(record: Message): Promise<Message> {
  const params: Message = record.params ?? {};
  switch (record.method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: Boolean(process.env.FAKE_ACP_IMAGES) }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {}, delete: {} } },
        agentInfo: { name: "fake-acp", version: "1.2.3" },
        authMethods: [],
      };
    case "session/new": {
      if (process.env.FAKE_ACP_SIGNED_OUT) throw Object.assign(new Error("Authentication required"), { code: -32000 });
      const hold = process.env.FAKE_ACP_HOLD_START;
      while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
      const session: Session = { id: randomUUID(), cwd: params.cwd, model: process.env.FAKE_ACP_MODEL_LEVELS ? "fake-smart" : "fake-fast", effort: "low", mode: "build", cost: 0, messages: [] };
      sessions.set(session.id, session);
      save(session);
      commands(session.id);
      if (process.env.FAKE_ACP_LEGACY_MODELS) {
        return {
          sessionId: session.id,
          models: {
            currentModelId: session.model,
            availableModels: [
              { modelId: "fake-fast", name: "Fake Fast", description: "Quick" },
              { modelId: "fake-smart", name: "Fake Smart" },
            ],
          },
        };
      }
      if (process.env.FAKE_ACP_MODEL_LEVELS) {
        return {
          sessionId: session.id,
          configOptions: configOptions(session),
          models: {
            currentModelId: session.model,
            availableModels: [
              { modelId: "fake-fast", name: "Fake Fast" },
              { modelId: "fake-smart-low", name: "Fake Smart Low" },
              { modelId: "fake-smart-high", name: "Fake Smart High" },
            ],
          },
        };
      }
      return { sessionId: session.id, configOptions: configOptions(session) };
    }
    case "session/resume": {
      const session = sessions.get(params.sessionId) ?? load(params.sessionId);
      if (!session) throw Object.assign(new Error("No such session"), { code: -32602 });
      sessions.set(session.id, session);
      if (staleResume) resumedSessions.add(session.id);
      commands(session.id);
      return { configOptions: configOptions(session) };
    }
    case "session/set_config_option": {
      const session = sessions.get(params.sessionId)!;
      if (params.configId === "model") {
        session.model = params.value;
        confirmedModels.add(session.id);
      } else if (params.configId === "mode") session.mode = params.value;
      else {
        if (process.env.FAKE_ACP_MODEL_LEVELS && session.model === "fake-fast") {
          throw Object.assign(new Error("thought_level is not supported by fake-fast"), { code: -32602 });
        }
        session.effort = params.value;
      }
      save(session);
      const nextConfig = configOptions(session);
      if (process.env.FAKE_ACP_ECHO_CONFIG) update(session.id, { sessionUpdate: "config_option_update", configOptions: nextConfig });
      return { configOptions: nextConfig };
    }
    case "session/set_model": {
      const session = sessions.get(params.sessionId)!;
      session.model = params.modelId;
      confirmedModels.add(session.id);
      save(session);
      return {};
    }
    case "session/prompt":
      return prompt(sessions.get(params.sessionId)!, params.prompt ?? []);
    case "session/delete":
    case "session/close":
      sessions.delete(params.sessionId);
      confirmedModels.delete(params.sessionId);
      return {};
  }
  throw Object.assign(new Error(`No method ${record.method}`), { code: -32601 });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const record = JSON.parse(line) as Message;
  if (log && record.method) appendFileSync(log, `${JSON.stringify({ method: record.method, params: record.params })}\n`);
  if (record.method === undefined) return asked.get(record.id)?.(record.result ?? {});
  if (record.method === "session/cancel") return cancelled?.();
  if (record.id === undefined) return;
  handle(record).then(
    (result) => write({ jsonrpc: "2.0", id: record.id, result }),
    (error: Error & { code?: number }) => write({ jsonrpc: "2.0", id: record.id, error: { code: error.code ?? -32603, message: error.message } }),
  );
});
