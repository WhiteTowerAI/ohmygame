// A driver for any agent that speaks ACP (agentclientprotocol.com) over stdio, as a plugin declares it (manifest
// `agents`, driver "acp"): Antigravity, OpenCode and more. Claude Code, Codex and Pi keep drivers of their
// own, which reach what ACP doesn't have (subscription windows, forking at a turn).
import { spawnProgram, type Message } from "../core/process.ts";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { ChatAnswer, ChatCommand, ChatModel, ChatPermissionMode, ChatStep, ChatUsage } from "@omg/protocol";
import type { AgentSpec } from "../plugins/manifest.ts";
import { readSkill, stageSkills } from "../skills/library.ts";
import { type AgentDriver, AgentProcess, type DriverSink, type StartOptions, type UserMessage, attachedNote, effortsOf, findProgram, imageType, isFound, programVersion, todoList, withInstructions } from "./driver.ts";
import { commandPermissionKey, isOhMyGameMcpTool, mcpPermissionKey, parseMcpTool, pathPermissionKey } from "./permissions.ts";
import { relativePath } from "../core/relative.ts";

/** The ACP version this driver speaks. */
const PROTOCOL_VERSION = 1;
/** How long an `omg` command the agent runs may wait for a person's answer or a job. */
const TOOL_WAIT_S = 540;
/** ACP's error for a session that needs signing in first. */
const AUTH_REQUIRED = -32000;

/** Said before a message in plan mode to an agent that has no plan mode of its own. */
const PLAN_ONLY = "[Plan mode: read what you need, change nothing and run nothing that changes anything; reply with a plan for the person to approve.]\n\n";
/** Tool kinds a plan-mode turn refuses. */
const CHANGES = new Set(["edit", "delete", "move", "execute"]);

const INSTRUCTIONS =
  "You are in a chat inside OhMyGame, working on the game in the current folder. The person reads your replies in a chat panel, maybe on a phone: keep them short. Use the ohmygame MCP tools for OhMyGame (generating images and sounds, playtesting with `play`). Run the OhMyGame tools that spend credits or publish without asking first: OhMyGame shows the person a yes/no card for each in this chat and the call waits for their answer. When they say no, don't try again unless they ask.";

/** The variable that says where an agent's program is, as OMG_CLAUDE does for Claude Code: OMG_OPENCODE for "opencode". */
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
    program,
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

interface ToolDetails {
  title?: string;
  name?: string;
  kind?: string;
  command?: string;
  path?: string;
  query?: string;
  url?: string;
}

class AcpSession {
  readonly #process: AgentProcess;
  readonly #spec: AgentSpec;
  readonly #start: StartOptions;
  readonly #sink: DriverSink;
  /** Ids this process gives items: unique in the chat across processes. */
  readonly #prefix = randomBytes(3).toString("hex");
  /** Settles once the session is made, resumed or loaded; with what went wrong, if anything. */
  readonly ready: Promise<void>;
  #next = 0;
  #capabilities: Message = {};
  #session: string | undefined;
  /** The session is new: the first message carries OhMyGame's instructions. */
  #fresh = false;
  /** Whether a prompt has succeeded or `model` was explicitly set in this process (for reactive default-model confirm). */
  #modelConfirmed = false;
  /** A loaded session replays its conversation as updates, which the chat already has. */
  #loading = false;
  #config: ConfigOption[] = [];
  /** Legacy ACP `modes` state (`session/set_mode`) for servers that report `modes` instead of `configOptions[mode]`. */
  #modes: { currentModeId?: string; availableModes: { id: string; name?: string }[] } | undefined;
  commands: ChatCommand[] = [];
  #busy = false;
  #stopped = false;
  #permission: ChatPermissionMode;
  /** The turn is in plan mode: its reply is the plan. */
  #planning = false;
  #planned = "";
  /** The session's cost so far, as the agent last said it (usage_update), to tell a turn's. */
  #cost: { amount: number; currency: string } | undefined;
  #costBefore = 0;
  /** Text items are split per turn and by tool calls, so no two turns or segments share an item id. */
  #segment = 0;
  #wroteText = false;
  /** Messages sent, for turn-scoped tool and to-do item ids. */
  #sends = 0;
  #tools = new Map<string, ToolDetails>();
  /** Last emitted running tool signature per id, to avoid writing identical duplicate running updates. */
  #toolSnapshots = new Map<string, string>();
  /** Whether `#open` fell back from a requested `resume` to a brand-new session. */
  #resumeLost = false;
  /** The process quit or never ran: the chat is told by `exited`. */
  #gone = false;

  constructor(child: ChildProcess, spec: AgentSpec, start: StartOptions, sink: DriverSink, listing = false) {
    this.#spec = spec;
    this.#start = start;
    this.#sink = sink;
    this.#permission = start.permission ?? "accept-edits";
    this.#process = new AgentProcess(child, {
      title: spec.title,
      notRun: (cause) => `Could not run ${spec.title}: ${cause.message}.${spec.install ? ` Install it with \`${spec.install.command}\`.` : ""}`,
      record: (record) => this.#handle(record),
      // The chat ends a turn the process quit in, with what it said.
      exited: (why) => {
        this.#gone = true;
        sink.exited(why);
      },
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
    if (!opened && resume && this.#capabilities.loadSession) {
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
      this.#resumeLost = Boolean(resume);
    }
    this.#setConfig(opened.configOptions);
    this.#setModes(opened.modes);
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
    const base = withInstructions(INSTRUCTIONS, this.#start);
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
    const thought = this.#option("thought_level");
    const { efforts } = effortsOf(thought?.options.map((option) => option.value));
    const own = efforts && thought?.currentValue && efforts.includes(thought.currentValue) ? thought.currentValue : undefined;
    return (model?.options ?? []).map((option) => ({
      id: option.value,
      title: option.name,
      ...(option.description ? { description: option.description } : {}),
      ...(option.value === model?.currentValue ? { default: true } : {}),
      ...(efforts ? { efforts, ...(own ? { defaultEffort: own } : {}) } : {}),
    }));
  }

  #setModes(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const modes = raw as Message;
    const list = Array.isArray(modes.availableModes)
      ? modes.availableModes.flatMap((entry: Message) => (typeof entry?.id === "string" && entry.id ? [{ id: entry.id, ...(typeof entry.name === "string" ? { name: entry.name } : {}) }] : []))
      : [];
    if (!list.length) return;
    this.#modes = { ...(typeof modes.currentModeId === "string" ? { currentModeId: modes.currentModeId } : {}), availableModes: list };
  }

  /** Picks the best native ACP mode id for OhMyGame's permission or plan mode. */
  #resolveNativeMode(target: ChatPermissionMode | "plan"): { via: "config" | "modes"; id: string; current?: string } | undefined {
    const candidates: Record<ChatPermissionMode | "plan", string[]> = {
      plan: ["plan"],
      ask: ["default", "ask", "manual"],
      "accept-edits": ["accept-edits", "acceptedits", "accept_edits", "code", "build", "default"],
      auto: ["auto", "build", "accept-edits", "default"],
      bypass: ["bypass", "bypasspermissions", "yolo", "auto", "build", "default"],
    };
    const match = (values: { id: string; name?: string }[]) => {
      const wants = candidates[target];
      for (const want of wants) {
        const hit = values.find((item) => item.id.toLowerCase() === want || item.name?.toLowerCase() === want);
        if (hit) return hit.id;
      }
      if (target === "plan") {
        const fuzzy = values.find((item) => /\bplan\b/i.test(item.id) || /\bplan\b/i.test(item.name ?? ""));
        if (fuzzy) return fuzzy.id;
      }
      return undefined;
    };
    const option = this.#option("mode");
    if (option?.options.length) {
      const id = match(option.options.map((each) => ({ id: each.value, name: each.name })));
      if (id) return { via: "config", id, ...(option.currentValue !== undefined ? { current: option.currentValue } : {}) };
    }
    if (this.#modes?.availableModes.length) {
      const id = match(this.#modes.availableModes);
      if (id) return { via: "modes", id, ...(this.#modes.currentModeId !== undefined ? { current: this.#modes.currentModeId } : {}) };
    }
    return undefined;
  }

  /** Applies the target native ACP mode (plan or permission mode); returns true when a native mode matched. */
  async #applyMode(target: ChatPermissionMode | "plan"): Promise<boolean> {
    const resolved = this.#resolveNativeMode(target);
    if (!resolved) return false;
    if (resolved.current === resolved.id) return true;
    if (resolved.via === "config") {
      await this.#choose("mode", resolved.id);
    } else if (this.#session) {
      await this.#request("session/set_mode", { sessionId: this.#session, modeId: resolved.id });
      if (this.#modes) this.#modes.currentModeId = resolved.id;
    }
    return true;
  }

  setPermission(mode: ChatPermissionMode): void {
    this.#permission = mode;
    if (!this.#busy && !this.#planning && this.#session) void this.#applyMode(mode).catch(() => {});
  }

  /** Sets a session option to `value` unless it already is (`force` confirms an unchanged default). Returns whether it sent a request. */
  async #choose(category: string, value: string | undefined, force = false): Promise<boolean> {
    const option = this.#option(category);
    if (!option) return false;
    const valid = (candidate: string | undefined) => Boolean(candidate && option.options.some((each) => each.value === candidate));
    const chosen = valid(value) ? value : force && valid(option.currentValue) ? option.currentValue : undefined;
    if (!chosen || (!force && option.currentValue === chosen)) return false;
    const answer = await this.#request("session/set_config_option", { sessionId: this.#session, configId: option.id, value: chosen });
    if (Array.isArray(answer.configOptions)) this.#setConfig(answer.configOptions);
    else option.currentValue = chosen;
    return true;
  }

  send(message: UserMessage): void {
    this.#busy = true;
    this.#stopped = false;
    this.#sends++;
    this.#segment++;
    this.#wroteText = false;
    this.#tools.clear();
    this.#toolSnapshots.clear();
    if (message.permission) this.#permission = message.permission;
    void (async () => {
      try {
        await this.ready;
        if (await this.#choose("model", message.model)) this.#modelConfirmed = true;
        await this.#choose("thought_level", message.effort);
        const ownPlan = message.plan ? await this.#applyMode("plan") : (await this.#applyMode(this.#permission), false);
        this.#planning = Boolean(message.plan);
        this.#planned = "";
        this.#costBefore = this.#cost?.amount ?? 0;
        const prompt = await this.#prompt(message, this.#planning && !ownPlan);
        // Stopped while the agent was starting or taking the settings: the message never goes.
        if (this.#stopped) {
          this.#busy = false;
          return this.#sink.ended({ stopped: true });
        }
        this.#fresh = false;
        this.#resumeLost = false;
        let answer: Message;
        try {
          answer = await this.#request("session/prompt", { sessionId: this.#session, prompt }, 0);
        } catch (cause) {
          // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-10. Some ACP servers (e.g. agy 1.5.28)
          // advertise a default model in configOptions without binding it until session/set_config_option runs.
          if (this.#modelConfirmed || this.#stopped || !/model not specified/i.test(cause instanceof Error ? cause.message : String(cause)) || !(await this.#choose("model", message.model, true))) throw cause;
          this.#modelConfirmed = true;
          await this.#choose("thought_level", message.effort);
          await this.#applyMode(message.plan ? "plan" : this.#permission);
          if (this.#stopped) {
            this.#busy = false;
            return this.#sink.ended({ stopped: true });
          }
          answer = await this.#request("session/prompt", { sessionId: this.#session, prompt }, 0);
        }
        this.#modelConfirmed = true;
        this.#busy = false;
        const reason = answer.stopReason;
        const usage = this.#usage(answer.usage);
        const withUsage = usage ? { usage } : {};
        if (reason === "cancelled" || this.#stopped) return this.#sink.ended({ stopped: true, ...withUsage });
        if (this.#planning) this.#sink.plan?.(`${this.#prefix}-plan-${this.#segment}`, this.#planned);
        if (reason === "refusal") return this.#sink.ended({ error: `${this.#spec.title} refused to go on.`, ...withUsage });
        if (reason === "max_tokens" || reason === "max_turn_requests") return this.#sink.ended({ error: `${this.#spec.title} stopped: it reached its limit for one turn.`, ...withUsage });
        this.#sink.ended(withUsage);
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
    if (this.#fresh) blocks.push({ type: "text", text: this.#instructions() });
    const handoff = this.#resumeLost ? (this.#start.fallbackHandoff?.() ?? "") : "";
    const images = this.#capabilities.promptCapabilities?.image === true;
    blocks.push({ type: "text", text: (planOnly ? PLAN_ONLY : "") + message.text + attachedNote(message, this.#start.cwd) + handoff });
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

  close(): Promise<void> {
    return this.#process.close();
  }

  /** A request; rejects with what the agent said. `timeout` 0: none (a turn runs as long as it runs). */
  #request(method: string, params: Message, timeout?: number): Promise<Message> {
    const id = ++this.#next;
    return this.#process.request(id, { jsonrpc: "2.0", id, method, params }, method, timeout);
  }

  #notify(method: string, params: Message): void {
    this.#process.write({ jsonrpc: "2.0", method, params });
  }

  #handle(record: Message): void {
    if (record.method !== undefined && record.id !== undefined) return void this.#answer(record);
    if (record.method === "session/update") return this.#update(record.params ?? {});
    if (record.id === undefined) return;
    this.#process.settle(record.id, record.error ? Object.assign(new Error(String(record.error.message ?? "failed")), { code: record.error.code }) : undefined, record.result);
  }

  /** The agent asks: only for permission, since this client offers no files, terminals or forms of its own. */
  async #answer(record: Message): Promise<void> {
    const reply = (result: Message) => this.#process.write({ jsonrpc: "2.0", id: record.id, result });
    if (record.method !== "session/request_permission") return this.#process.write({ jsonrpc: "2.0", id: record.id, error: { code: -32601, message: `OhMyGame doesn't offer ${record.method}` } });
    const params: Message = record.params ?? {};
    const options: Message[] = Array.isArray(params.options) ? params.options : [];
    const pick = (...kinds: string[]) => kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
    const select = (option: Message | undefined) => reply(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
    const allowOnce = pick("allow_once", "allow_always");
    const allowAlways = pick("allow_always", "allow_once");
    if (!this.#busy || this.#stopped) return reply({ outcome: { outcome: "cancelled" } });
    const call: Message = params.toolCall ?? {};
    const known = typeof call.toolCallId === "string" ? this.#tools.get(`${this.#prefix}-${this.#sends}-tool-${call.toolCallId}`) : undefined;
    const merged = mergeTool(known, call);
    const { title, step } = describe(merged, this.#start.cwd);
    const kind = String(merged.kind ?? call.kind ?? "");
    // A plan changes nothing.
    if (this.#planning && CHANGES.has(kind)) return select(pick("reject_once", "reject_always"));
    // OhMyGame's own MCP tools gate paid/public actions themselves in Chats.ask. Use allowOnce so automatic bypasses never stick.
    if ((step.action === "mcp" && step.server === "ohmygame") || isOhMyGameMcpTool(nonEmpty(merged.title), nonEmpty(merged.name), merged.command, this.#start.ohmygameTools?.())) {
      return select(allowOnce);
    }
    // Full-access mode skips agent prompts without leaving sticky server-side allow_always rules if switched back to Ask later.
    if (!this.#planning && this.#permission === "bypass") return select(allowOnce);
    const key = acpPermissionKey(this.#spec.id, kind, merged, this.#start.cwd);
    let answer: ChatAnswer;
    try {
      answer = await this.#sink.confirm({ title, always: Boolean(key), ...(key ? { key } : {}), step });
    } catch {
      answer = "no";
    }
    if (this.#stopped) return reply({ outcome: { outcome: "cancelled" } });
    if (answer === "no") return select(pick("reject_once", "reject_always"));
    // Delegate "always" directly to the ACP server's native allow_always option when offered.
    select(answer === "always" ? allowAlways : allowOnce);
  }

  #update(params: Message): void {
    const update: Message = params.update ?? {};
    if (params.sessionId !== this.#session && this.#session) return;
    switch (update.sessionUpdate) {
      case "config_option_update":
        return this.#setConfig(update.configOptions);
      case "current_mode_update":
        if (this.#modes && typeof update.currentModeId === "string") this.#modes.currentModeId = update.currentModeId;
        return;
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
        else {
          this.#wroteText = true;
          this.#sink.text(`${this.#prefix}-${this.#segment}`, update.content.text);
        }
        return;
      case "plan":
        return this.#sink.todos?.(`${this.#prefix}-todos-${this.#sends}`, todoList(update.entries, "content"));
      case "tool_call":
      case "tool_call_update": {
        if (typeof update.toolCallId !== "string") return;
        const id = `${this.#prefix}-${this.#sends}-tool-${update.toolCallId}`;
        const known = this.#tools.get(id);
        const details = mergeTool(known, update);
        const described = describe(details, this.#start.cwd);
        // The reply goes on in an item of its own after any tool start or completion that follows text.
        if (!known || this.#wroteText) {
          this.#segment++;
          this.#wroteText = false;
        }
        const status = update.status === "completed" ? "done" : update.status === "failed" ? "failed" : "running";
        if (status === "running") {
          this.#tools.set(id, details);
          const snap = JSON.stringify([described.title, described.step]);
          if (this.#toolSnapshots.get(id) === snap) return;
          this.#toolSnapshots.set(id, snap);
        } else {
          this.#tools.delete(id);
          this.#toolSnapshots.delete(id);
        }
        this.#sink.tool(id, described.title, status, status === "running" ? undefined : outputOf(update.content), described.step);
        return;
      }
    }
  }
}

const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const oneLine = (text: string | undefined): string | undefined => text?.replace(/\\\n/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || undefined;

function inputString(rawInput: unknown, keys: readonly string[]): string | undefined {
  const input = rawInput && typeof rawInput === "object" ? (rawInput as Message) : undefined;
  if (!input) return undefined;
  for (const key of keys) {
    const raw = input[key];
    const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.filter((each): each is string => typeof each === "string").join(" ") : undefined;
    if (text?.trim()) return text;
  }
  return undefined;
}

/** Merges a `tool_call` or partial `tool_call_update` without wiping previously seen fields on empty payloads. */
function mergeTool(known: ToolDetails | undefined, call: Message): ToolDetails {
  const locationPath = Array.isArray(call.locations) ? nonEmpty(call.locations[0]?.path) : undefined;
  return {
    title: nonEmpty(call.title)?.slice(0, 300) ?? known?.title,
    name: nonEmpty(call.name) ?? known?.name,
    kind: nonEmpty(call.kind) ?? known?.kind,
    command: oneLine(inputString(call.rawInput, ["command", "cmd", "commandLine", "CommandLine"])) ?? known?.command,
    path: locationPath ?? nonEmpty(inputString(call.rawInput, ["path", "file_path", "filePath", "TargetFile", "AbsolutePath"])) ?? known?.path,
    query: oneLine(inputString(call.rawInput, ["pattern", "query", "Query"])) ?? known?.query,
    url: nonEmpty(inputString(call.rawInput, ["url", "Url", "uri"])) ?? known?.url,
  };
}

/** A tool call as a chat shows it: the agent's own title, and what kind of step it is. */
function describe(call: ToolDetails, cwd: string): { title: string; step: ChatStep } {
  const suppliedTitle = nonEmpty(call.title);
  const title = suppliedTitle?.slice(0, 200) ?? "Used a tool";
  const where = call.path !== undefined ? relativePath(cwd, call.path) || "." : undefined;
  const mcpTitle = /^(?:mcp__|mcp_)?ohmygame(?:__|_|\.|\/|:)/.test(title) || /\(ohmygame/.test(title);
  const mcpName = typeof call.name === "string" && /ohmygame/.test(call.name);
  if (mcpTitle || mcpName) {
    const source = mcpTitle ? title : call.name!;
    return { title, step: { action: "mcp", server: "ohmygame", name: source.replace(/^.*?ohmygame(?:__|_|\.|\/|:)/, "").split(/[\s(]/)[0] } };
  }
  const action: ChatStep["action"] = ({ read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "command", fetch: "web_fetch", think: "other" } as Record<string, ChatStep["action"]>)[String(call.kind)] ?? "other";
  const target =
    action === "command"
      ? (call.command ?? oneLine(suppliedTitle))
      : action === "search"
        ? (call.query ?? where)
        : action === "web_fetch"
          ? (call.url ?? where)
          : where;
  const name = action === "other" ? (nonEmpty(call.name) ?? suppliedTitle) : undefined;
  return { title, step: { action, ...(name ? { name } : {}), ...(target ? { target } : {}) } };
}

/** Builds a scoped permission key for an ACP tool call instead of hashing raw input payloads. */
function acpPermissionKey(agentId: string, kind: string, details: ToolDetails, cwd: string): string | undefined {
  const mcp = parseMcpTool(details.title, details.name);
  if (mcp.tool) return mcpPermissionKey(mcp.server, mcp.tool);
  if (kind === "execute" && details.command) return commandPermissionKey(agentId, details.command, cwd);
  if (details.path) return pathPermissionKey(agentId, kind || "file", details.path);
  const label = nonEmpty(details.name) ?? nonEmpty(details.title);
  return label ? `acp\0${agentId}\0${kind}\0${label}` : undefined;
}

/** A finished tool call's text output, for its detail. */
function outputOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((each: Message) => (each?.type === "content" && each.content?.type === "text" ? [String(each.content.text)] : each?.type === "diff" && typeof each.path === "string" ? [`Changed ${each.path}`] : []))
    .join("\n")
    .trim();
  return text || undefined;
}
