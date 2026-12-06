// A driver for any agent that speaks ACP (agentclientprotocol.com) over stdio, as a plugin declares it (manifest
// `agents`, driver "acp"): Gemini CLI, Antigravity, OpenCode and more. Claude Code, Codex and Pi keep drivers of their
// own, which reach what ACP doesn't have (subscription windows, forking at a turn). docs/research/agents.zh-CN.md.
import { killProgram, spawnProgram } from "../process.ts";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ChatAnswer, ChatCommand, ChatModel, ChatStep, ChatUsage } from "@omg/protocol";
import type { AgentSpec } from "../plugins/manifest.ts";
import { readSkill, stageSkills } from "../skills/library.ts";
import { type AgentDriver, type DriverSink, type StartOptions, type UserMessage, attachedNote, findProgram, imageType, isFound, programVersion, withInstructions } from "./driver.ts";
import { relativePath } from "../relative.ts";

type Message = Record<string, any>;

/** The ACP version this driver speaks. */
const PROTOCOL_VERSION = 1;
/** How long an `omg` command the agent runs may wait for a person's answer or a job. */
const TOOL_WAIT_S = 540;
const STOP_GRACE_MS = 3_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** ACP's error for a session that needs signing in first. */
const AUTH_REQUIRED = -32000;

/** Said before a message in plan mode to an agent that has no plan mode of its own. */
const PLAN_ONLY = "[Plan mode: read what you need, change nothing and run nothing that changes anything; reply with a plan for the person to approve.]\n\n";
/** Tool kinds a plan-mode turn refuses. */
const CHANGES = new Set(["edit", "delete", "move", "execute"]);

const INSTRUCTIONS =
  "You are in a chat inside OhMyGame, working on the game in the current folder. The person reads your replies in a chat panel, maybe on a phone: keep them short. Use the ohmygame MCP tools for OhMyGame (generating images and sounds, playtesting with `play`). Run the OhMyGame tools that spend credits or publish without asking first: OhMyGame shows the person a yes/no card for each in this chat and the call waits for their answer. When they say no, don't try again unless they ask.";

/** The variable that says where an agent's program is, as OMG_CLAUDE does for Claude Code: OMG_GEMINI for "gemini". */
export const agentSetting = (id: string) => `OMG_${id.toUpperCase().replaceAll("-", "_")}`;

/** The driver for `spec`, an agent a plugin declares. `program` overrides where its program is (tests). */
export function acpDriver(spec: AgentSpec, options: { program?: string } = {}): AgentDriver {
  const program = () => options.program ?? findProgram(spec.command!, process.env[agentSetting(spec.id)] || undefined);
  const args = spec.args ?? [];
  const title = spec.title;
  return {
    title,
    instructions: INSTRUCTIONS,
    plans: true,
    ...(spec.install ? { install: spec.install } : {}),
    installed: () => isFound(program()),
    version: () => programVersion(program(), ["--version"]),
    async models(start) {
      return (await listed(program(), args, title, start)).models;
    },
    async commands(start) {
      return (await listed(program(), args, title, start)).commands;
    },
    start(start, sink) {
      const child = spawnProgram(program(), args, { cwd: start.cwd, env: { ...process.env, ...start.env, OMG_WAIT: String(TOOL_WAIT_S) }, stdio: ["pipe", "pipe", "pipe"] });
      return new AcpSession(child, spec, start, sink);
    },
  };
}

/** What the agent offers in a session made only to ask, then closed (deleted when it can be): no model request. */
async function listed(program: string, args: string[], title: string, start: Omit<StartOptions, "resume" | "fork" | "model">): Promise<{ models: ChatModel[]; commands: ChatCommand[] }> {
  const child = spawnProgram(program, args, { cwd: start.cwd, env: { ...process.env, ...start.env }, stdio: ["pipe", "pipe", "pipe"] });
  const session = new AcpSession(child, { id: "list", title, driver: "acp" }, { ...start, mcp: [] }, QUIET, true);
  try {
    await session.ready;
    // Commands come in an update just after the session is made.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { models: session.models(), commands: session.commands };
  } finally {
    await session.discard();
    await session.close();
  }
}

const QUIET: DriverSink = { session() {}, text() {}, tool() {}, confirm: async () => "no", questions: async () => undefined, ended() {}, exited() {} };

interface ConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options: { value: string; name: string; description?: string }[];
}

class AcpSession {
  readonly #child: ChildProcess;
  readonly #spec: AgentSpec;
  readonly #start: StartOptions;
  readonly #sink: DriverSink;
  readonly #pending = new Map<number, { resolve(result: Message): void; reject(error: Error & { code?: number }): void }>();
  readonly #exited: Promise<void>;
  /** Ids this process gives items: unique in the chat across processes. */
  readonly #prefix = randomBytes(3).toString("hex");
  /** Settles once the session is made, resumed or loaded; with what went wrong, if anything. */
  readonly ready: Promise<void>;
  #next = 0;
  #capabilities: Message = {};
  #session: string | undefined;
  /** The session is new: the first message carries OhMyGame's instructions. */
  #fresh = false;
  /** A loaded session replays its conversation as updates, which the chat already has. */
  #loading = false;
  #config: ConfigOption[] = [];
  commands: ChatCommand[] = [];
  #busy = false;
  #stopped = false;
  /** The turn is in plan mode: its reply is the plan. */
  #planning = false;
  #planned = "";
  /** The mode to go back to after plan mode, when the agent has a plan mode of its own. */
  #modeBefore: string | undefined;
  /** The session's cost so far, as the agent last said it (usage_update), to tell a turn's. */
  #cost: { amount: number; currency: string } | undefined;
  #costBefore = 0;
  /** Text items are split by tool calls, as the agent's reply goes on after each. */
  #segment = 0;
  #tools = new Map<string, { title: string; step: ChatStep }>();
  /** Tool kinds answered "always" in this process. */
  readonly #allowed = new Set<string>();
  #closing = false;
  /** The process quit or never ran: the chat is told by `exited`. */
  #gone = false;
  #stderr = "";

  constructor(child: ChildProcess, spec: AgentSpec, start: StartOptions, sink: DriverSink, listing = false) {
    this.#child = child;
    this.#spec = spec;
    this.#start = start;
    this.#sink = sink;
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-2_000);
    });
    // Records end at "\n" only: a reply may hold U+2028, which Node's readline would take for a line end.
    const decoder = new StringDecoder("utf8");
    let buffered = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffered += decoder.write(chunk);
      let end: number;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end).replace(/\r$/, "");
        buffered = buffered.slice(end + 1);
        if (!line.trim()) continue;
        let record: Message;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        this.#handle(record);
      }
    });
    let failed = false;
    this.#exited = new Promise((resolve) => {
      child.once("error", (cause) => {
        failed = true;
        this.#gone = true;
        this.#failPending(cause.message);
        sink.exited(`Could not run ${spec.title}: ${cause.message}.${spec.install ? ` Install it with \`${spec.install.command}\`.` : ""}`);
        resolve();
      });
      child.once("exit", (code, signal) => {
        if (failed) return;
        // The chat ends a turn the process quit in, with what it said.
        this.#gone = true;
        this.#failPending(`${spec.title} quit`);
        if (!this.#closing) {
          const said = this.#stderr.trim().split("\n").slice(-3).join(" ");
          sink.exited(`${spec.title} quit (${code ?? signal})${said ? `: ${said}` : "."}`);
        } else sink.exited();
        resolve();
      });
    });
    this.ready = this.#open(listing);
    // A failure to open shows when the first message goes.
    this.ready.catch(() => {});
  }

  async #open(listing: boolean): Promise<void> {
    const init = await this.#request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "ohmygame", title: "OhMyGame", version: "1" } });
    this.#capabilities = init.agentCapabilities ?? {};
    const sessions: Message = this.#capabilities.sessionCapabilities ?? {};
    const params = { cwd: this.#start.cwd, mcpServers: listing ? [] : this.#mcpServers(), ...(sessions.additionalDirectories && this.#skillsFolder() ? { additionalDirectories: [this.#skillsFolder()] } : {}) };
    const resume = this.#start.resume;
    let opened: Message | undefined;
    if (resume && sessions.resume) opened = await this.#request("session/resume", { sessionId: resume, ...params }).catch(() => undefined);
    else if (resume && this.#capabilities.loadSession) {
      this.#loading = true;
      opened = await this.#request("session/load", { sessionId: resume, ...params }).catch(() => undefined);
      this.#loading = false;
    }
    if (opened) this.#session = resume;
    else {
      opened = await this.#request("session/new", params);
      if (typeof opened.sessionId !== "string" || !opened.sessionId) throw new Error(`${this.#spec.title} made no session.`);
      this.#session = opened.sessionId;
      this.#fresh = true;
    }
    this.#setConfig(opened.configOptions);
    if (!listing) this.#sink.session(this.#session!);
  }

  /** OhMyGame's MCP server, then the person's, as ACP passes them: values as the server's own variables or headers. */
  #mcpServers(): Message[] {
    const omg = this.#start.env.OMG_CLI ?? process.env.OMG_CLI ?? "omg";
    const pairs = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => ({ name, value }));
    const own = { OMG_HOME: this.#start.env.OMG_HOME, OMG_CHAT: this.#start.env.OMG_CHAT, OMG_WAIT: String(TOOL_WAIT_S) };
    const http = Boolean(this.#capabilities.mcpCapabilities?.http);
    return [
      { name: "ohmygame", command: omg, args: ["mcp"], env: pairs(Object.fromEntries(Object.entries(own).filter((entry): entry is [string, string] => Boolean(entry[1])))) },
      ...(this.#start.mcp ?? []).flatMap((server): Message[] => (server.command ? [{ name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) }] : server.url && http ? [{ type: "http", name: server.name, url: server.url, headers: pairs(server.headers) }] : [])),
    ];
  }

  /** The chat's Skills, copied to a folder of the engine's the agent is told about (and may read, when it takes more folders). */
  #skillsFolder(): string | undefined {
    const skills = this.#start.skills;
    return skills?.folders.length ? skills.staging : undefined;
  }

  /** What the agent is told once, with the first message of a new session. */
  #instructions(): string {
    const skills = this.#start.skills;
    const staged = skills?.folders.length ? stageSkills(skills.folders, skills.staging) : [];
    const listedSkills = staged.flatMap((name) => {
      const folder = path.join(skills!.staging, name);
      const skill = readSkill(folder);
      return skill ? [`- ${skill.name}: ${skill.description} (${path.join(folder, "SKILL.md")})`] : [];
    });
    const base = withInstructions(INSTRUCTIONS, this.#start.instructions);
    return `<instructions from OhMyGame>\n${base}${listedSkills.length ? `\n\nSkills: read one's SKILL.md when the task needs it.\n${listedSkills.join("\n")}` : ""}\n</instructions from OhMyGame>`;
  }

  #setConfig(options: unknown): void {
    if (!Array.isArray(options)) return;
    this.#config = options.flatMap((raw: Message): ConfigOption[] => {
      if (typeof raw?.id !== "string" || raw.type !== "select") return [];
      // Options may be grouped, by provider for one.
      const flat = (Array.isArray(raw.options) ? raw.options : []).flatMap((each: Message) => (Array.isArray(each?.options) ? each.options : [each]));
      const values = flat.filter((each: Message) => typeof each?.value === "string").map((each: Message) => ({ value: each.value, name: typeof each.name === "string" && each.name ? each.name : each.value, ...(typeof each.description === "string" && each.description ? { description: each.description } : {}) }));
      return [{ id: raw.id, ...(typeof raw.category === "string" ? { category: raw.category } : {}), ...(typeof raw.currentValue === "string" ? { currentValue: raw.currentValue } : {}), options: values }];
    });
  }

  #option(category: string): ConfigOption | undefined {
    return this.#config.find((option) => option.category === category);
  }

  /** The models in the session's model option; each takes the levels of its thought-level option. */
  models(): ChatModel[] {
    const model = this.#option("model");
    const levels = this.#option("thought_level")?.options.map((option) => option.value) ?? [];
    return (model?.options ?? []).map((option) => ({ id: option.value, title: option.name, ...(option.description ? { description: option.description } : {}), ...(option.value === model?.currentValue ? { default: true } : {}), ...(levels.length > 1 ? { efforts: levels } : {}) }));
  }

  /** Sets a session option to `value` unless it already is: the agent answers with every option as it now is. */
  async #choose(category: string, value: string | undefined): Promise<void> {
    const option = this.#option(category);
    if (!value || !option || option.currentValue === value || !option.options.some((each) => each.value === value)) return;
    const answer = await this.#request("session/set_config_option", { sessionId: this.#session, configId: option.id, value });
    if (Array.isArray(answer.configOptions)) this.#setConfig(answer.configOptions);
    else option.currentValue = value;
  }

  send(message: UserMessage): void {
    this.#busy = true;
    this.#stopped = false;
    void (async () => {
      try {
        await this.ready;
        await this.#choose("model", message.model);
        await this.#choose("thought_level", message.effort);
        const ownPlan = await this.#planMode(Boolean(message.plan));
        this.#planning = Boolean(message.plan);
        this.#planned = "";
        this.#costBefore = this.#cost?.amount ?? 0;
        const prompt = await this.#prompt(message, this.#planning && !ownPlan);
        // Stopped while the agent was starting or taking the settings: the message never goes.
        if (this.#stopped) {
          this.#busy = false;
          return this.#sink.ended({ stopped: true });
        }
        const answer = await this.#request("session/prompt", { sessionId: this.#session, prompt }, 0);
        this.#busy = false;
        const reason = answer.stopReason;
        if (reason === "cancelled" || this.#stopped) return this.#sink.ended({ stopped: true });
        if (this.#planning) this.#sink.plan?.(`${this.#prefix}-plan-${this.#segment}`, this.#planned);
        if (reason === "refusal") return this.#sink.ended({ error: `${this.#spec.title} refused to go on.` });
        if (reason === "max_tokens" || reason === "max_turn_requests") return this.#sink.ended({ error: `${this.#spec.title} stopped: it reached its limit for one turn.` });
        const usage = this.#usage(answer.usage);
        this.#sink.ended(usage ? { usage } : {});
      } catch (cause) {
        this.#busy = false;
        if (this.#gone) return;
        if (this.#stopped) return this.#sink.ended({ stopped: true });
        const error = cause as Error & { code?: number };
        const signIn = this.#spec.install?.signIn;
        if (error.code === AUTH_REQUIRED || /auth|sign.?in|log.?in|api key/i.test(error.message))
          return this.#sink.ended({ error: `${this.#spec.title} isn't signed in${signIn ? `: run \`${signIn}\` in a terminal, then send the message again` : ""}. (${error.message})`, signedOut: true });
        this.#sink.ended({ error: `${this.#spec.title} couldn't take the message: ${error.message}` });
      }
    })();
  }

  /**
   * Into the agent's own plan mode for a plan-mode turn, and back to the mode it had for the next turn. True when the
   * agent has one (a mode option with a value called plan); else the turn is told, and refused what changes things.
   */
  async #planMode(plan: boolean): Promise<boolean> {
    const mode = this.#option("mode");
    const own = mode?.options.find((option) => /^plan$/i.test(option.value) || /^plan$/i.test(option.name));
    if (!mode || !own) return false;
    if (plan && mode.currentValue !== own.value) {
      this.#modeBefore = mode.currentValue;
      await this.#choose("mode", own.value);
    } else if (!plan && this.#modeBefore !== undefined) {
      const before = this.#modeBefore;
      this.#modeBefore = undefined;
      await this.#choose("mode", before);
    }
    return true;
  }

  /** What a turn spent: its tokens, as the agent's answer says them (an ACP draft), and its share of the session's cost. */
  #usage(raw: unknown): ChatUsage | undefined {
    const usage = (raw ?? {}) as Message;
    const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
    const cost = this.#cost?.currency === "USD" ? this.#cost.amount - this.#costBefore : undefined;
    if (typeof usage.inputTokens !== "number" && cost === undefined) return undefined;
    const cacheRead = count(usage.cachedReadTokens);
    return { input: Math.max(0, count(usage.inputTokens) - cacheRead), cacheRead, cacheWrite: count(usage.cachedWriteTokens), output: count(usage.outputTokens), ...(cost !== undefined && cost > 0 ? { costUsd: cost } : {}) };
  }

  async #prompt(message: UserMessage, planOnly: boolean): Promise<Message[]> {
    const blocks: Message[] = [];
    if (this.#fresh) {
      this.#fresh = false;
      blocks.push({ type: "text", text: this.#instructions() });
    }
    const images = this.#capabilities.promptCapabilities?.image === true;
    blocks.push({ type: "text", text: (planOnly ? PLAN_ONLY : "") + message.text + attachedNote(message, this.#start.cwd) });
    if (images) for (const file of message.images) blocks.push({ type: "image", mimeType: imageType(file), data: (await readFile(file)).toString("base64") });
    return blocks;
  }

  stop(): void {
    if (!this.#busy) return;
    this.#stopped = true;
    if (this.#session) this.#notify("session/cancel", { sessionId: this.#session });
  }

  /** Removes a session made only to list what the agent offers, when the agent can. */
  async discard(): Promise<void> {
    const sessions: Message = this.#capabilities.sessionCapabilities ?? {};
    if (!this.#session) return;
    if (sessions.delete) await this.#request("session/delete", { sessionId: this.#session }).catch(() => {});
    else if (sessions.close) await this.#request("session/close", { sessionId: this.#session }).catch(() => {});
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#child.stdin!.end();
    const timer = setTimeout(() => void killProgram(this.#child, "SIGKILL"), STOP_GRACE_MS);
    void killProgram(this.#child);
    await this.#exited;
    clearTimeout(timer);
  }

  /** A request; rejects with what the agent said. `timeout` 0: none (a turn runs as long as it runs). */
  #request(method: string, params: Message, timeout = REQUEST_TIMEOUT_MS): Promise<Message> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${this.#spec.title} didn't answer ${method}`));
      }, timeout) : undefined;
      this.#pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  #notify(method: string, params: Message): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  #write(record: Message): void {
    if (this.#child.stdin!.writable) this.#child.stdin!.write(`${JSON.stringify(record)}\n`);
  }

  #failPending(reason: string): void {
    for (const { reject } of this.#pending.values()) reject(new Error(reason));
    this.#pending.clear();
  }

  #handle(record: Message): void {
    if (record.method !== undefined && record.id !== undefined) return void this.#answer(record);
    if (record.method === "session/update") return this.#update(record.params ?? {});
    if (record.id === undefined) return;
    const pending = this.#pending.get(record.id);
    this.#pending.delete(record.id);
    if (record.error) pending?.reject(Object.assign(new Error(String(record.error.message ?? "failed")), { code: record.error.code }));
    else pending?.resolve(record.result ?? {});
  }

  /** The agent asks: only for permission, since this client offers no files, terminals or forms of its own. */
  async #answer(record: Message): Promise<void> {
    const reply = (result: Message) => this.#write({ jsonrpc: "2.0", id: record.id, result });
    if (record.method !== "session/request_permission") return this.#write({ jsonrpc: "2.0", id: record.id, error: { code: -32601, message: `OhMyGame doesn't offer ${record.method}` } });
    const params: Message = record.params ?? {};
    const options: Message[] = Array.isArray(params.options) ? params.options : [];
    const pick = (...kinds: string[]) => kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
    const select = (option: Message | undefined) => reply(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
    const allow = pick("allow_once", "allow_always");
    if (!this.#busy || this.#stopped) return reply({ outcome: { outcome: "cancelled" } });
    const call: Message = params.toolCall ?? {};
    const { title, step } = describe(call, this.#start.cwd);
    // A plan changes nothing.
    if (this.#planning && CHANGES.has(String(call.kind))) return select(pick("reject_once", "reject_always"));
    // OhMyGame's own tools ask the person themselves about anything that spends or publishes.
    if (step.action === "mcp" && step.server === "ohmygame") return select(allow);
    const key = `${call.kind ?? ""}\0${step.target ?? title}`;
    if (this.#allowed.has(key)) return select(allow);
    const always = Boolean(pick("allow_always"));
    let answer: ChatAnswer;
    try {
      answer = await this.#sink.confirm({ title, always, step });
    } catch {
      answer = "no";
    }
    if (this.#stopped) return reply({ outcome: { outcome: "cancelled" } });
    if (answer === "no") return select(pick("reject_once", "reject_always"));
    if (answer === "always") this.#allowed.add(key);
    select(answer === "always" ? pick("allow_always", "allow_once") : allow);
  }

  #update(params: Message): void {
    const update: Message = params.update ?? {};
    if (params.sessionId !== this.#session && this.#session) return;
    switch (update.sessionUpdate) {
      case "config_option_update":
        return this.#setConfig(update.configOptions);
      case "usage_update":
        if (typeof update.cost?.amount === "number" && typeof update.cost.currency === "string") this.#cost = { amount: update.cost.amount, currency: update.cost.currency };
        return;
      case "available_commands_update":
        this.commands = (Array.isArray(update.availableCommands) ? update.availableCommands : []).flatMap((command: Message): ChatCommand[] =>
          typeof command?.name === "string" && command.name ? [{ name: command.name, ...(typeof command.description === "string" && command.description ? { description: command.description } : {}), ...(typeof command.input?.hint === "string" && command.input.hint ? { argument: command.input.hint } : {}) }] : [],
        );
        return;
    }
    if (this.#loading || !this.#busy) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type !== "text" || typeof update.content.text !== "string") return;
        // In plan mode the reply is the plan, shown once whole.
        if (this.#planning) this.#planned += update.content.text;
        else this.#sink.text(`${this.#prefix}-${this.#segment}`, update.content.text);
        return;
      case "tool_call":
      case "tool_call_update": {
        if (typeof update.toolCallId !== "string") return;
        const id = `${this.#prefix}-tool-${update.toolCallId}`;
        const known = this.#tools.get(id);
        const described = update.title || update.kind || !known ? describe({ ...update, title: update.title ?? known?.title }, this.#start.cwd) : known;
        this.#tools.set(id, described);
        // The reply goes on in an item of its own after the tool.
        if (!known) this.#segment++;
        const status = update.status === "completed" ? "done" : update.status === "failed" ? "failed" : "running";
        this.#sink.tool(id, described.title, status, status === "running" ? undefined : outputOf(update.content), described.step);
        return;
      }
    }
  }
}

/** A tool call as a chat shows it: the agent's own title, and what kind of step it is. */
function describe(call: Message, cwd: string): { title: string; step: ChatStep } {
  const title = typeof call.title === "string" && call.title.trim() ? call.title.trim().slice(0, 200) : "Used a tool";
  const where = Array.isArray(call.locations) && typeof call.locations[0]?.path === "string" ? relativePath(cwd, call.locations[0].path) || "." : undefined;
  const mcp = /^(?:mcp__|mcp_)?ohmygame(?:__|_|\.|\/|:)/.test(title) || /\(ohmygame/.test(title) || (typeof call.name === "string" && /ohmygame/.test(call.name));
  if (mcp) return { title, step: { action: "mcp", server: "ohmygame", name: title.replace(/^.*?ohmygame(?:__|_|\.|\/|:)/, "").split(/[\s(]/)[0] } };
  const action: ChatStep["action"] = ({ read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "command", fetch: "web_fetch", think: "other" } as Record<string, ChatStep["action"]>)[String(call.kind)] ?? "other";
  const command = typeof call.rawInput?.command === "string" ? call.rawInput.command : Array.isArray(call.rawInput?.command) ? call.rawInput.command.join(" ") : undefined;
  return { title, step: { action, ...(action === "command" && command ? { target: command } : where ? { target: where } : {}) } };
}

/** A finished tool call's text output, for its detail. */
function outputOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((each: Message) => (each?.type === "content" && each.content?.type === "text" ? [String(each.content.text)] : each?.type === "diff" && typeof each.path === "string" ? [`Changed ${each.path}`] : []))
    .join("\n")
    .trim();
  return text ? text.slice(0, 4_000) : undefined;
}
