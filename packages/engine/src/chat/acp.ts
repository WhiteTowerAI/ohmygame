// A driver for any agent that speaks ACP (agentclientprotocol.com) over stdio, as a plugin declares it (manifest
// `agents`, driver "acp"): Antigravity, OpenCode and more. Claude Code, Codex and Pi keep drivers of their
// own, which reach what ACP doesn't have (subscription windows, forking at a turn).
import { abortError, spawnProgram, type Message } from "../core/process.ts";
import type { ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DEFAULT_CHAT_PERMISSION, type ChatAnswer, type ChatCommand, type ChatModel, type ChatPermissionMode, type ChatQuestion, type ChatQuestionAnswers, type ChatStep, type ChatUsage } from "@omg/protocol";
import type { AgentSpec } from "../plugins/manifest.ts";
import { readSkill, stageSkills } from "../skills/library.ts";
import { type AgentDriver, AgentProcess, CHAT_INTRO, PLAN_ONLY_NOTE, COMPACTION_STEP, COMPACTION_TITLE, chatApprovalInstructions, couldNotRun, type DriverSink, mcpStep, shellStep, type StartOptions, type UserMessage, attachedNote, effortsOf, findProgram, imageType, isFound, isSlashControlCommand, programOutput, programVersion, todoList, withInstructions, withPlanNote } from "./driver.ts";
import { commandPermissionKey, isOhMyGameMcpTool, mcpPermissionKey, parseMcpTool, pathPermissionKey } from "./permissions.ts";
import { isWithinPath, relativePath } from "../core/relative.ts";

/** Built-in ACP status/compaction commands that perform no substantive project work and must stay free of injected blocks. */
const ACP_PURE_CONTROL_COMMANDS = new Set(["compact", "context", "usage"]);
function isPureControlCommand(text: string): boolean {
  const match = /^\/(\S+)(?:\s|$)/.exec(text.trim());
  return Boolean(match && ACP_PURE_CONTROL_COMMANDS.has(match[1]!.toLowerCase()));
}

/** The ACP version this driver speaks. */
const PROTOCOL_VERSION = 1;
/**
 * How long an `omg` command the agent runs may wait for a person's answer or a job.
 * ACP has no protocol option to raise the client's MCP tool timeout (Antigravity CLI
 * times out at 180 s), so the default stays under that ceiling: a long tool returns a
 * job id instead of dying with context deadline exceeded. A spec may set mcpWaitSeconds
 * when its client allows a different wait.
 */
const DEFAULT_TOOL_WAIT_S = 150;
const toolWaitSeconds = (spec: AgentSpec) => spec.mcpWaitSeconds ?? DEFAULT_TOOL_WAIT_S;
/** ACP's error for a session that needs signing in first. */
const AUTH_REQUIRED = -32000;
/** Short limit for deleting/closing a temporary listing session so cleanup never stalls shutdown. */
const DISCARD_TIMEOUT_MS = 2_000;
const AUTH_ERROR = /\b(?:auth(?:entication|oriz(?:ed|ation))?|unauthenticated|unauthorized|sign[\s-]?in|log[\s-]?in|logged\s+out|api[\s-]?key)\b/i;

function isAuthError(cause: unknown): boolean {
  const error = cause as { code?: unknown; message?: unknown } | undefined;
  if (error?.code === AUTH_REQUIRED) return true;
  return typeof error?.message === "string" && AUTH_ERROR.test(error.message);
}

function formatAuthError(spec: AgentSpec, message: string, context: "send" | "list"): string {
  const signIn = spec.install?.signIn;
  const retry = context === "send" ? ", then send the message again" : ", then try again";
  return `${spec.title} isn't signed in${signIn ? `: run \`${signIn}\` in a terminal${retry}` : ""}. (${message})`;
}

/** Whether a `session/resume` or `session/load` error should fall back to creating a fresh session. */
function isRecoverableSessionError(cause: unknown): boolean {
  if (isAuthError(cause)) return false;
  const message = cause instanceof Error ? cause.message : String(cause);
  return !/(?:didn't answer |quit \(|stopped\.|closed output|input is closed)/i.test(message);
}

/** Tool kinds a plan-mode turn refuses. */
const CHANGES = new Set(["edit", "delete", "move", "execute"]);

const INSTRUCTIONS = `${CHAT_INTRO} Use the ohmygame MCP tools for OhMyGame (media generation, playtesting with \`play\`, and public web research with \`search\`). ${chatApprovalInstructions("mcp")}`;

/** The variable that says where an agent's program is, as OMG_CLAUDE does for Claude Code: OMG_OPENCODE for "opencode". */
export const agentSetting = (id: string) => `OMG_${id.toUpperCase().replaceAll("-", "_")}`;

/** The driver for `spec`, an agent a plugin declares. `program` overrides where its program is (tests). */
export function acpDriver(
  spec: AgentSpec,
  options: { program?: string; plugin?: string; icon?: () => Promise<string | undefined> } = {},
): AgentDriver {
  const program = () => options.program ?? findProgram(spec.command!, process.env[agentSetting(spec.id)] || undefined);
  const args = spec.args ?? [];
  const title = spec.title;
  return {
    title,
    instructions: INSTRUCTIONS,
    plans: true,
    usesMcp: true,
    ...(options.plugin ? { plugin: options.plugin } : {}),
    ...(options.icon ? { icon: options.icon } : {}),
    ...(spec.install ? { install: spec.install } : {}),
    installed: () => isFound(program()),
    program,
    version: () => programVersion(program(), ["--version"]),
    ...(spec.id === "antigravity"
      ? {
          async auth() {
            const said = await programOutput(program(), ["login", "--status"]);
            if (!said) return undefined;
            if (/\b(?:not signed in|not logged in|signed out|logged out|unauthenticated)\b/i.test(said.text)) {
              return { signedIn: false };
            }
            if (said.ok) {
              const match = /signed in(?:\s+as\s+([^\s(]+))?(?:\s*\(([^)]+)\))?/i.exec(said.text);
              if (!match) return undefined;
              const account = match[1]?.trim();
              const detail = match[2]?.trim();
              return { signedIn: true, ...(account ? { account } : {}), ...(detail ? { detail } : {}) };
            }
            return undefined;
          },
        }
      : {}),
    async models(start) {
      return (await listed(program(), args, spec, start, false)).models;
    },
    async commands(start) {
      return (await listed(program(), args, spec, start, true)).commands;
    },
    start(start, sink) {
      const resolved = program();
      const child = spawnProgram(resolved, args, { cwd: start.cwd, env: { ...process.env, ...start.env, OMG_WAIT: String(toolWaitSeconds(spec)) }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      return new AcpSession(child, resolved, spec, start, sink);
    },
  };
}

/** What the agent offers in a session made only to ask, then closed (deleted when it can be): no model request. */
async function listed(
  program: string,
  args: string[],
  spec: AgentSpec,
  start: Omit<StartOptions, "resume" | "fork" | "model"> & { signal?: AbortSignal },
  needCommands: boolean,
): Promise<{ models: ChatModel[]; commands: ChatCommand[] }> {
  const signal = start.signal;
  if (signal?.aborted) throw abortError(signal);
  const child = spawnProgram(program, args, { cwd: start.cwd, env: { ...process.env, ...start.env }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  const session = new AcpSession(child, program, spec, { ...start, mcp: [] }, QUIET, true);
  let abortReject: ((cause: Error) => void) | undefined;
  const aborted = signal
    ? new Promise<never>((_resolve, reject) => {
        abortReject = reject;
      })
    : undefined;
  aborted?.catch(() => {});
  const onAbort = () => {
    void session.close();
    abortReject?.(abortError(signal));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await (aborted ? Promise.race([session.ready, aborted]) : session.ready);
    const commands = needCommands ? ((await (aborted ? Promise.race([session.commands(), aborted]) : session.commands())) ?? []) : [];
    return { models: session.models(), commands };
  } catch (cause) {
    if (signal?.aborted) throw cause;
    if (isAuthError(cause)) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw Object.assign(new Error(formatAuthError(spec, message, "list")), { code: AUTH_REQUIRED });
    }
    throw cause;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      if (!signal?.aborted) await session.discard();
    } finally {
      await session.close();
    }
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
  metaName?: string;
  kind?: string;
  command?: string;
  rawCommand?: string;
  path?: string;
  query?: string;
  url?: string;
  rawInput?: Message;
  /** True once at least one tool update for this id has been emitted to `DriverSink.tool`. */
  emitted?: boolean;
  /** True once an OpenCode CodeMode `execute` call has been unwrapped into inner tool steps. */
  unwrapped?: boolean;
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
  // compat: since 0.0.0-beta.6.5, remove from 0.2.0 and 2027-06-01. agy 1.6.4 reports
  // retired model failures as a successful turn. Hold only a possible standalone diagnostic.
  #checkResumedModel = false;
  #agyWarning: string | undefined;
  /** A loaded session replays its conversation as updates, which the chat already has. */
  #loading = false;
  #config: ConfigOption[] = [];
  /** The session's default `thought_level` as reported on open (or after switching models), and the override last applied. */
  #ownThought: string | undefined;
  #effort: string | undefined;
  /** Legacy ACP `modes` state (`session/set_mode`) for servers that report `modes` instead of `configOptions[mode]`. */
  #modes: { currentModeId?: string; availableModes: { id: string; name?: string }[] } | undefined;
  /** Legacy ACP `models` state (`session/set_model`) for servers that report `models` instead of `configOptions[model]`. */
  #models: { currentModelId?: string; availableModels: { id: string; name: string; description?: string }[] } | undefined;
  #commands: ChatCommand[] | undefined;
  #resolveCommands: (() => void) | undefined;
  #commandsReady: Promise<void> | undefined;
  #busy = false;
  #stopped = false;
  #permission: ChatPermissionMode;
  /** The turn is in plan mode: its reply is the plan. */
  #planning = false;
  #planned = "";
  /** A plan markdown file touched during a plan turn (e.g. external plan artifact), for fallback inlining. */
  #planFile: string | undefined;
  /** The session's cost so far, as the agent last said it (usage_update), to tell a turn's. */
  #cost: { amount: number; currency: string } | undefined;
  #costBefore: number | undefined;
  /** Whether the cumulative USD session cost baseline is known (fresh session or observed USD cost via replay/prior turn). */
  #usdCostKnown = false;
  /** Context-window fullness reported by `usage_update` during the current turn (`used` / `size`). */
  #context: ChatUsage["context"];
  /** Text items are split per turn and by tool calls, so no two turns or segments share an item id. */
  #segment = 0;
  /** Messages sent, for turn-scoped tool and to-do item ids. */
  #sends = 0;
  #tools = new Map<string, ToolDetails>();
  /** Settled tool descriptors kept for the active turn so duplicate/sparse terminal updates never lose metadata or split text. */
  #finishedTools = new Map<string, ToolDetails>();
  /** Last emitted running tool signature per id, to avoid writing identical duplicate running updates. */
  #toolSnapshots = new Map<string, string>();
  /** Whether `#open` fell back from a requested `resume` to a brand-new session. */
  #resumeLost = false;
  /** Whether `start.refreshInstructions` has already been injected on a resumed session. */
  #refreshed = false;
  /** The process quit or never ran: the chat is told by `exited`. */
  #gone = false;
  /** Skills copied into `start.skills.staging` once before opening the session. */
  #stagedSkills: string[] | undefined;

  constructor(child: ChildProcess, program: string, spec: AgentSpec, start: StartOptions, sink: DriverSink, listing = false) {
    this.#spec = spec;
    this.#start = start;
    this.#sink = sink;
    this.#permission = start.permission ?? DEFAULT_CHAT_PERMISSION;
    this.#process = new AgentProcess(child, {
      title: spec.title,
      notRun: (cause) => couldNotRun(spec.title, program, cause, spec.install, agentSetting(spec.id)),
      record: (record) => this.#handle(record),
      // The chat ends a turn the process quit in, with what it said.
      exited: (why) => {
        this.#gone = true;
        this.#resolveCommands?.();
        sink.exited(why);
      },
    });
    this.ready = this.#open(listing);
    // A failure to open shows when the first message goes.
    this.ready.catch(() => {});
  }

  async #open(listing: boolean): Promise<void> {
    const init = await this.#request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: "ohmygame", title: "OhMyGame", version: "1" },
    });
    this.#capabilities = init.agentCapabilities ?? {};
    await this.#openSession(listing, this.#start.resume);
  }

  async #openSession(listing: boolean, resume?: string): Promise<void> {
    const sessions: Message = this.#capabilities.sessionCapabilities ?? {};
    const staged = this.#stageSkillsOnce();
    const skillsDir = sessions.additionalDirectories && staged.length ? this.#start.skills!.staging : undefined;
    const params = { cwd: this.#start.cwd, mcpServers: listing ? [] : this.#mcpServers(), ...(skillsDir ? { additionalDirectories: [skillsDir] } : {}) };
    let opened: Message | undefined;
    if (resume && sessions.resume) {
      opened = await this.#request("session/resume", { sessionId: resume, ...params }).catch((cause) => {
        if (!isRecoverableSessionError(cause)) throw cause;
        return undefined;
      });
    }
    if (!opened && resume && this.#capabilities.loadSession) {
      this.#loading = true;
      try {
        opened = await this.#request("session/load", { sessionId: resume, ...params }).catch((cause) => {
          if (!isRecoverableSessionError(cause)) throw cause;
          // Drop any partial state emitted during a failed replay before falling back to a fresh session.
          this.#resetSessionState();
          return undefined;
        });
      } finally {
        this.#loading = false;
      }
    }
    if (opened) {
      this.#session = resume;
      this.#checkResumedModel = this.#spec.id === "antigravity";
    } else {
      if (this.#session) {
        this.#session = undefined;
        this.#resetSessionState();
      }
      this.#loading = true;
      try {
        opened = await this.#request("session/new", params);
      } finally {
        this.#loading = false;
      }
      if (typeof opened.sessionId !== "string" || !opened.sessionId) throw new Error(`${this.#spec.title} made no session.`);
      this.#session = opened.sessionId;
      this.#fresh = true;
      this.#usdCostKnown = true;
      this.#resumeLost = Boolean(this.#start.resume);
    }
    this.#setConfig(opened.configOptions);
    this.#syncThought();
    this.#setModes(opened.modes);
    this.#setModels(opened.models);
    // Defer reporting a brand-new session until its first substantive prompt so a pure control turn (`/usage`)
    // followed by process close or restart never resumes an uninstructed session and drops OhMyGame instructions.
    if (!listing && !this.#fresh) this.#sink.session(this.#session!);
  }

  #resetSessionState(): void {
    this.#config = [];
    this.#modes = undefined;
    this.#models = undefined;
    this.#cost = undefined;
    this.#usdCostKnown = false;
    this.#context = undefined;
    this.#commands = undefined;
    this.#resolveCommands?.();
    this.#commandsReady = undefined;
    this.#resolveCommands = undefined;
    this.#checkResumedModel = false;
    this.#modelConfirmed = false;
    this.#ownThought = undefined;
    this.#effort = undefined;
  }

  /** OhMyGame's MCP server, then the person's, as ACP passes them: values as the server's own variables or headers. */
  #mcpServers(): Message[] {
    const omg = this.#start.env.OMG_CLI ?? process.env.OMG_CLI ?? "omg";
    const pairs = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => ({ name, value }));
    const own = { OMG_HOME: this.#start.env.OMG_HOME, OMG_CHAT: this.#start.env.OMG_CHAT, OMG_WAIT: String(toolWaitSeconds(this.#spec)) };
    const http = Boolean(this.#capabilities.mcpCapabilities?.http);
    return [
      { name: "ohmygame", command: omg, args: ["mcp"], env: pairs(Object.fromEntries(Object.entries(own).filter((entry): entry is [string, string] => Boolean(entry[1])))) },
      ...(this.#start.mcp ?? []).flatMap((server): Message[] => (server.command ? [{ name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) }] : server.url && http ? [{ type: "http", name: server.name, url: server.url, headers: pairs(server.headers) }] : [])),
    ];
  }

  /** Copies the chat's Skills into `staging` once so both `additionalDirectories` and `#instructions` see an existing folder. */
  #stageSkillsOnce(): string[] {
    if (this.#stagedSkills !== undefined) return this.#stagedSkills;
    const skills = this.#start.skills;
    this.#stagedSkills = skills?.folders.length ? stageSkills(skills.folders, skills.staging) : [];
    return this.#stagedSkills;
  }

  /** What the agent is told once, with the first message of a new session (or after workspace Skill updates on resume). */
  #instructions(): string {
    const skills = this.#start.skills;
    const staged = this.#stageSkillsOnce();
    const sessions: Message = this.#capabilities.sessionCapabilities ?? {};
    const allowOutside = Boolean(sessions.additionalDirectories);
    const sourceByName = new Map<string, string>();
    for (const folder of skills?.folders ?? []) {
      const base = path.basename(folder);
      if (!sourceByName.has(base)) sourceByName.set(base, folder);
    }
    const listedSkills = staged.flatMap((name) => {
      const stagedFolder = path.join(skills!.staging, name);
      const skill = readSkill(stagedFolder);
      if (!skill) return [];
      const sourceFolder = sourceByName.get(name);
      // When the ACP agent does not support additionalDirectories, prefer the project-relative SKILL.md path for
      // workspace-local skills (such as `.agents/skills/ohmygame-plugin/SKILL.md`) so sandboxed reads always succeed.
      const skillFile =
        !allowOutside && sourceFolder && isWithinPath(this.#start.cwd, sourceFolder)
          ? relativePath(this.#start.cwd, path.join(sourceFolder, "SKILL.md"))
          : path.join(stagedFolder, "SKILL.md");
      return [`- ${skill.name}: ${skill.description} (${skillFile})`];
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
    return this.#config.find((option) => option.category === category) ?? this.#config.find((option) => option.id === category);
  }

  #currentModel(): string | undefined {
    return this.#option("model")?.currentValue ?? this.#models?.currentModelId ?? this.#start.model;
  }

  /**
   * Syncs `#ownThought` and drops any persisted `#effort` that the current model's `thought_level` option no longer
   * offers (#1249). When `preserveOwn` is true (an in-place `config_option_update` on the same model), keep the
   * model's original default thought level so server echoes of `session/set_config_option` don't clobber reset targets.
   */
  #syncThought(preserveOwn = false): void {
    const thought = this.#option("thought_level");
    const valid = (value: string | undefined) => Boolean(value && thought?.options.some((each) => each.value === value));
    if (!preserveOwn || !valid(this.#ownThought)) {
      this.#ownThought = valid(thought?.currentValue) ? thought!.currentValue : undefined;
    }
    if (this.#effort && !valid(this.#effort)) this.#effort = undefined;
  }

  /** Slash commands reported by this session once `available_commands_update` arrives. */
  async commands(): Promise<ChatCommand[] | undefined> {
    if (this.#commands) return this.#commands;
    if (this.#gone) return undefined;
    await this.ready.catch(() => {});
    if (!this.#commands && !this.#gone && this.#session) {
      let timer: NodeJS.Timeout | undefined;
      this.#commandsReady ??= new Promise<void>((resolve) => {
        this.#resolveCommands = resolve;
      });
      await Promise.race([
        this.#commandsReady,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 500);
        }),
      ]);
      clearTimeout(timer);
    }
    return this.#commands;
  }

  /** The models in the session's model option (or legacy `models` field); each takes only the thinking levels it supports (#1249). */
  models(): ChatModel[] {
    const model = this.#option("model");
    const thought = this.#option("thought_level");
    const rawLevels = thought?.options.map((option) => option.value) ?? [];
    const byModel = model?.options.length ? levelsByModel(model.options, rawLevels, this.#models?.availableModels) : undefined;
    const list = model?.options.length
      ? model.options.map((option) => ({ id: option.value, title: option.name, ...(option.description ? { description: option.description } : {}), default: option.value === model.currentValue }))
      : (this.#models?.availableModels ?? []).map((entry) => ({
          id: entry.id,
          title: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
          default: entry.id === this.#models?.currentModelId,
        }));
    return list.map(({ id, title, description, default: isDefault }) => {
      const { efforts } = effortsOf(byModel?.get(id) ?? rawLevels);
      const own = efforts && thought?.currentValue && efforts.includes(thought.currentValue) ? thought.currentValue : undefined;
      return {
        id,
        title,
        ...(description ? { description } : {}),
        ...(isDefault ? { default: true } : {}),
        ...(efforts ? { efforts, ...(own ? { defaultEffort: own } : {}) } : {}),
      };
    });
  }

  #setModels(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const models = raw as Message;
    const list = Array.isArray(models.availableModels)
      ? models.availableModels.flatMap((entry: Message) => {
          const id = typeof entry?.modelId === "string" && entry.modelId ? entry.modelId : typeof entry?.id === "string" && entry.id ? entry.id : undefined;
          if (!id) return [];
          const name = typeof entry?.name === "string" && entry.name ? entry.name : id;
          return [{ id, name, ...(typeof entry?.description === "string" && entry.description ? { description: entry.description } : {}) }];
        })
      : [];
    if (!list.length) return;
    this.#models = { ...(typeof models.currentModelId === "string" ? { currentModelId: models.currentModelId } : {}), availableModels: list };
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
    if (!this.#planning && this.#session) void this.#applyMode(mode).catch(() => {});
  }

  /** Sets a session option to `value` unless it already is (`force` confirms an unchanged default). Returns whether it sent a request. */
  async #choose(category: string, value: string | undefined, force = false): Promise<boolean> {
    const option = this.#option(category);
    if (!option || (category === "model" && !option.options.length && this.#models)) {
      if (category !== "model" || !this.#models || !this.#session) return false;
      const valid = (candidate: string | undefined) => Boolean(candidate && this.#models!.availableModels.some((each) => each.id === candidate));
      const chosen = valid(value) ? value : force && valid(this.#models.currentModelId) ? this.#models.currentModelId : undefined;
      if (!chosen || (!force && this.#models.currentModelId === chosen)) return false;
      await this.#request("session/set_model", { sessionId: this.#session, modelId: chosen });
      this.#models.currentModelId = chosen;
      return true;
    }
    const valid = (candidate: string | undefined) => Boolean(candidate && option.options.some((each) => each.value === candidate));
    const chosen = valid(value) ? value : force && valid(option.currentValue) ? option.currentValue : undefined;
    if (!chosen || (!force && option.currentValue === chosen)) return false;
    const answer = await this.#request("session/set_config_option", { sessionId: this.#session, configId: option.id, value: chosen });
    if (Array.isArray(answer.configOptions)) this.#setConfig(answer.configOptions);
    else option.currentValue = chosen;
    return true;
  }

  /** An absent answer means cancellation or a resumed agy executor that never started. */
  async #attempt(message: UserMessage, control: boolean, pureControl: boolean, retry?: "retired" | { cause: unknown }): Promise<Message | undefined> {
    if (this.#stopped) return;
    const prevModel = this.#currentModel();
    if (await this.#choose("model", message.model, Boolean(retry))) {
      this.#modelConfirmed = true;
      this.#syncThought(this.#currentModel() === prevModel);
    } else if (retry) {
      if (retry === "retired") return;
      throw retry.cause;
    }
    const thought = this.#option("thought_level");
    const validEffort = message.effort && thought?.options.some((each) => each.value === message.effort) ? message.effort : undefined;
    const targetThought = validEffort ?? (retry || this.#effort !== undefined ? this.#ownThought : undefined);
    if (targetThought !== undefined) await this.#choose("thought_level", targetThought);
    this.#effort = validEffort;
    const ownPlan = message.plan ? await this.#applyMode("plan") : (await this.#applyMode(this.#permission), false);
    this.#planning = Boolean(message.plan);
    this.#planned = "";
    this.#planFile = undefined;
    const prompt = await this.#prompt(message, this.#planning && !ownPlan, control, pureControl);
    if (this.#stopped) return;
    this.#context = undefined;
    this.#costBefore = this.#cost?.currency === "USD" ? this.#cost.amount : !this.#cost && this.#usdCostKnown ? 0 : undefined;
    if (this.#checkResumedModel && !control) this.#agyWarning = "";
    try {
      const answer = await this.#request("session/prompt", { sessionId: this.#session, prompt }, 0);
      if (this.#agyWarning && answer.stopReason === "end_turn" && /^\s*(?:⚠️?\s*)?failed to construct executor: unknown model key MODEL_PLACEHOLDER_\w+: model not found\s*$/.test(this.#agyWarning)) {
        this.#agyWarning = undefined;
        return;
      }
      return answer;
    } catch (cause) {
      // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-10. Some ACP servers (e.g. agy 1.5.28)
      // advertise a default model in configOptions without binding it until session/set_config_option runs.
      if (retry || this.#modelConfirmed || this.#stopped || !/model not specified/i.test(cause instanceof Error ? cause.message : String(cause))) throw cause;
      return this.#attempt(message, control, pureControl, { cause });
    } finally {
      if (this.#stopped) this.#agyWarning = undefined;
      else this.#flushWarning();
    }
  }

  send(message: UserMessage): void {
    this.#busy = true;
    this.#stopped = false;
    this.#sends++;
    this.#segment++;
    this.#tools.clear();
    this.#finishedTools.clear();
    this.#toolSnapshots.clear();
    if (message.permission) this.#permission = message.permission;
    void (async () => {
      try {
        await this.ready;
        const raw = message.rawText ?? message.text;
        const control = isSlashControlCommand(raw, this.#spec.id);
        const pureControl = isPureControlCommand(raw);
        let answer = await this.#attempt(message, control, pureControl);
        if (!answer && !this.#stopped && !this.#modelConfirmed) answer = await this.#attempt(message, control, pureControl, "retired");
        if (!answer && !this.#stopped) {
          await this.#openSession(false);
          answer = await this.#attempt(message, control, pureControl);
        }
        if (!answer) {
          this.#busy = false;
          return this.#sink.ended({ stopped: true });
        }
        if (!pureControl) {
          if (this.#fresh && this.#session) this.#sink.session(this.#session);
          this.#fresh = false;
          this.#refreshed = true;
        }
        if (!control) this.#resumeLost = false;
        if (!control && !this.#stopped && answer.stopReason !== "cancelled") {
          this.#checkResumedModel = false;
          this.#modelConfirmed = true;
        }
        this.#busy = false;
        const reason = answer.stopReason;
        const usage = this.#usage(answer.usage, pureControl);
        const withUsage = usage ? { usage } : {};
        if (reason === "cancelled" || this.#stopped) return this.#sink.ended({ stopped: true, ...withUsage });
        if (this.#planning) {
          const planText = resolveAcpPlanText(this.#planned, this.#planFile, this.#start.cwd);
          this.#sink.plan?.(`${this.#prefix}-plan-${this.#segment}`, planText);
        }
        if (reason === "refusal") {
          return this.#sink.ended({
            error: `${this.#spec.title} refused to go on.`,
            diagnostics: {
              provider: this.#spec.id,
              ...(this.#currentModel() ? { model: this.#currentModel() } : {}),
              code: reason,
            },
            ...withUsage,
          });
        }
        if (reason === "max_tokens" || reason === "max_turn_requests") {
          return this.#sink.ended({
            error: `${this.#spec.title} stopped: it reached its limit for one turn.`,
            diagnostics: {
              provider: this.#spec.id,
              ...(this.#currentModel() ? { model: this.#currentModel() } : {}),
              code: reason,
            },
            ...withUsage,
          });
        }
        this.#sink.ended(withUsage);
      } catch (cause) {
        this.#busy = false;
        if (this.#gone) return;
        if (this.#stopped) return this.#sink.ended({ stopped: true });
        const error = cause as Error & { code?: number; data?: unknown };
        const detail =
          typeof error.data === "string"
            ? error.data
            : error.data && typeof error.data === "object"
              ? JSON.stringify(error.data)
              : error.message;
        const diagnostics = {
          provider: this.#spec.id,
          ...(this.#currentModel() ? { model: this.#currentModel() } : {}),
          ...(error.code !== undefined ? { code: String(error.code) } : {}),
          ...(detail ? { detail } : {}),
        };
        const failedOpen = !this.#session;
        if (isAuthError(error)) {
          this.#sink.ended({
            error: formatAuthError(this.#spec, error.message, "send"),
            signedOut: true,
            diagnostics,
          });
        } else {
          this.#sink.ended({ error: `${this.#spec.title} couldn't take the message: ${error.message}`, diagnostics });
        }
        // Tear down an unusable process whose `#open()` failed while staying alive so the next retry starts fresh.
        if (failedOpen && !this.#gone) void this.close();
      }
    })();
  }

  /** What a turn spent: its tokens, as the agent's answer says them (an ACP draft), and its share of the session's cost. */
  #usage(raw: unknown, pureControl = false): ChatUsage | undefined {
    const usage = (raw ?? {}) as Message;
    const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
    const rawInput = count(usage.inputTokens);
    const cacheRead = count(usage.cachedReadTokens);
    const cacheWrite = count(usage.cachedWriteTokens);
    const output = count(usage.outputTokens);
    const reportedTotal = typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0 ? usage.totalTokens : undefined;
    // ACP peers differ on whether `inputTokens` includes cached reads/writes (e.g. codex-acp prompt responses report
    // fresh-only `inputTokens`, while others include `cachedReadTokens` or both). Reconcile via `totalTokens` when present.
    let input: number;
    if (reportedTotal !== undefined) {
      if (rawInput + cacheRead + cacheWrite + output === reportedTotal) input = rawInput;
      else if (rawInput + output === reportedTotal) input = Math.max(0, rawInput - cacheRead - cacheWrite);
      else input = Math.max(0, rawInput - cacheRead);
    } else {
      input = Math.max(0, rawInput - cacheRead);
    }
    const tokens = input + cacheRead + cacheWrite + output;
    const delta =
      this.#cost?.currency === "USD" && this.#costBefore !== undefined
        ? Math.round((this.#cost.amount - this.#costBefore) * 1e6) / 1e6
        : undefined;
    const cost = delta !== undefined && delta > 0 ? delta : undefined;
    const context = !pureControl ? this.#context : undefined;
    if (tokens === 0 && cost === undefined && !context) return undefined;
    return {
      input,
      cacheRead,
      cacheWrite,
      output,
      ...(cost !== undefined ? { costUsd: cost } : {}),
      ...(context ? { context } : {}),
    };
  }

  async #prompt(message: UserMessage, planOnly: boolean, control = false, pureControl = false): Promise<Message[]> {
    const blocks: Message[] = [];
    const handoff = !control && this.#resumeLost ? (this.#start.fallbackHandoff?.() ?? "") : "";
    const body = pureControl || !planOnly ? message.text : withPlanNote(message.text, PLAN_ONLY_NOTE);
    blocks.push({ type: "text", text: body + attachedNote(message, this.#start.cwd) + handoff });
    // Put first-turn instructions after the user prompt block so ACP servers that parse leading `/<command>`
    // prefixes (e.g. `agy` `/goal`) recognize slash commands on turn 1; skip on pure control commands (`/usage`, `/compact`, `/context`).
    if ((this.#fresh || (this.#start.refreshInstructions && !this.#refreshed)) && !pureControl) {
      blocks.push({ type: "text", text: `\n\n${this.#instructions()}` });
    }
    const images = this.#capabilities.promptCapabilities?.image === true;
    if (images) {
      for (const file of message.images) {
        const bytes = await readFile(file);
        blocks.push({ type: "image", mimeType: imageType(file, bytes), data: bytes.toString("base64") });
      }
    }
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
    if (!this.#session || this.#gone) return;
    if (sessions.delete) await this.#request("session/delete", { sessionId: this.#session }, DISCARD_TIMEOUT_MS).catch(() => {});
    else if (sessions.close) await this.#request("session/close", { sessionId: this.#session }, DISCARD_TIMEOUT_MS).catch(() => {});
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
    const hasId = record.id !== undefined && record.id !== null;
    if (record.method !== undefined && hasId) return void this.#answer(record).catch(() => {});
    if (record.method === "session/update") return this.#update(record.params ?? {});
    if (!hasId) return;
    this.#process.settle(
      record.id,
      record.error
        ? Object.assign(new Error(String(record.error.message ?? "failed")), {
            ...(record.error.code !== undefined ? { code: record.error.code } : {}),
            ...(record.error.data !== undefined ? { data: record.error.data } : {}),
          })
        : undefined,
      record.result,
    );
  }

  /** The agent asks: permission requests (`session/request_permission`) or structured form questions (`elicitation/create`). */
  async #answer(record: Message): Promise<void> {
    // A turn that requested user input or permission has already started work.
    this.#flushWarning();
    const reply = (result: Message) => this.#process.write({ jsonrpc: "2.0", id: record.id, result });
    try {
      if (record.method === "elicitation/create") {
        if (!this.#busy || this.#stopped) return reply({ action: "cancel" });
        const params: Message = record.params ?? {};
        const parsed = params.mode !== "url" && (params.mode === "form" || params.requestedSchema) ? acpElicitationQuestions(params.requestedSchema) : undefined;
        if (!parsed) return reply({ action: "decline" });
        let answers: ChatQuestionAnswers | undefined;
        try {
          answers = await this.#sink.questions(parsed.questions);
        } catch {
          answers = undefined;
        }
        if (this.#stopped || !answers) return reply({ action: "cancel" });
        return reply({ action: "accept", content: parsed.encode(answers) });
      }
      if (record.method !== "session/request_permission") return this.#process.write({ jsonrpc: "2.0", id: record.id, error: { code: -32601, message: `OhMyGame doesn't offer ${record.method}` } });
      const params: Message = record.params ?? {};
      const options: Message[] = Array.isArray(params.options) ? params.options : [];
      const pick = (...kinds: string[]) => kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
      const select = (option: Message | undefined) => reply(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
      const allowOnce = pick("allow_once", "allow_always");
      const allowAlways = pick("allow_always", "allow_once");
      if (!this.#busy || this.#stopped) return reply({ outcome: { outcome: "cancelled" } });
      const call: Message = params.toolCall ?? {};
      const sameSession = Boolean(this.#session) && params.sessionId === this.#session;
      const known = sameSession && typeof call.toolCallId === "string" ? this.#tools.get(`${this.#prefix}-${this.#sends}-tool-${call.toolCallId}`) : undefined;
      const merged = mergeTool(known, call);
      const isOpenCode = this.#spec.id === "opencode";
      const { title, step } = describe(merged, this.#start.cwd, this.#start.ohmygameTools?.(), isOpenCode);
      const kind = String(merged.kind ?? call.kind ?? "");
      const codeMode = isOpenCode && isCodeModeExecuteName(merged);
      // A plan changes nothing.
      const mutates = CHANGES.has(kind) || step.action === "edit" || step.action === "write" || step.action === "command" || codeMode;
      if (this.#planning && mutates) return select(pick("reject_once", "reject_always"));
      // OhMyGame's own MCP tools gate paid/public actions themselves in Chats.ask. Use allowOnce so automatic bypasses never stick.
      // Never auto-approve an OpenCode CodeMode `execute` script based on regex-parsed code previews.
      if (!codeMode && ((step.action === "mcp" && step.server === "ohmygame") || isOhMyGameMcpTool(nonEmpty(merged.title), nonEmpty(merged.name), merged.command, this.#start.ohmygameTools?.()))) {
        return select(allowOnce);
      }
      // Full-access mode skips agent prompts without leaving sticky server-side allow_always rules if switched back to Ask later.
      if (!this.#planning && this.#permission === "bypass") return select(allowOnce);
      const key = acpPermissionKey(this.#spec.id, kind, merged, this.#start.cwd, sameSession, step.action);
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
    } catch (cause) {
      this.#process.write({ jsonrpc: "2.0", id: record.id, error: { code: -32603, message: cause instanceof Error ? cause.message : String(cause) } });
    }
  }

  #flushWarning(): void {
    if (this.#agyWarning) this.#reply(this.#agyWarning);
    this.#agyWarning = undefined;
  }

  #reply(text: string): void {
    if (this.#planning) this.#planned += text;
    else this.#sink.text(`${this.#prefix}-${this.#segment}`, text);
  }

  #update(params: Message): void {
    const update: Message = params.update ?? {};
    if (params.sessionId !== this.#session && this.#session) return;
    switch (update.sessionUpdate) {
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          const prevModel = this.#option("model")?.currentValue;
          this.#setConfig(update.configOptions);
          const nextModel = this.#option("model")?.currentValue;
          this.#syncThought(nextModel === prevModel);
        }
        return;
      case "current_mode_update":
        if (this.#modes && typeof update.currentModeId === "string") this.#modes.currentModeId = update.currentModeId;
        return;
      case "usage_update":
        if (typeof update.cost?.amount === "number" && Number.isFinite(update.cost.amount) && typeof update.cost.currency === "string") {
          this.#cost = { amount: update.cost.amount, currency: update.cost.currency };
          if (update.cost.currency === "USD") this.#usdCostKnown = true;
        }
        if (!this.#loading && this.#busy && typeof update.used === "number" && Number.isFinite(update.used) && typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
          this.#context = { used: Math.max(0, update.used), window: update.size };
        }
        return;
      case "available_commands_update":
        this.#commands = (Array.isArray(update.availableCommands) ? update.availableCommands : []).flatMap((command: Message): ChatCommand[] =>
          typeof command?.name === "string" && command.name ? [{ name: command.name, ...(typeof command.description === "string" && command.description ? { description: command.description } : {}), ...(typeof command.input?.hint === "string" && command.input.hint ? { argument: command.input.hint } : {}) }] : [],
        );
        this.#resolveCommands?.();
        return;
    }
    if (this.#loading || !this.#busy) return;
    if (this.#agyWarning !== undefined) {
      const text = update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && update.content.text;
      if (typeof text === "string" && this.#agyWarning.length + text.length <= 256) {
        const combined = this.#agyWarning + text;
        const body = combined.replace(/^\s*(?:⚠️?\s*)?/, "");
        const prefix = "failed to construct executor: unknown model key MODEL_PLACEHOLDER_";
        if (prefix.startsWith(body) || body.startsWith(prefix)) {
          this.#agyWarning = combined;
          return;
        }
      }
      this.#flushWarning();
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type !== "text" || typeof update.content.text !== "string") return;
        this.#reply(update.content.text);
        return;
      case "plan":
        return this.#sink.todos?.(`${this.#prefix}-todos-${this.#sends}`, todoList(update.entries, "content"));
      case "tool_call":
      case "tool_call_update": {
        if (typeof update.toolCallId !== "string") return;
        const id = `${this.#prefix}-${this.#sends}-tool-${update.toolCallId}`;
        const activeKnown = this.#tools.get(id);
        const finishedKnown = !activeKnown ? this.#finishedTools.get(id) : undefined;
        const known = activeKnown ?? finishedKnown;
        const details = mergeTool(known, update);
        // Structured questions shown via `elicitation/create` are already rendered as a Questions card.
        if (isQuestionTool(details)) return;
        // Internal checklist tools duplicate ACP `plan` updates (which drive the TodoProgress bar).
        if (isTodoTool(details)) return;
        const cancelled = update.status === "cancelled" || update.status === "canceled";
        const status = update.status === "completed" ? "done" : update.status === "failed" || update.status === "error" || cancelled ? "failed" : "running";
        // Ignore a late running tick for an already-settled tool call.
        if (finishedKnown && status === "running") return;
        const ohmygameTools = this.#start.ohmygameTools?.();
        const isOpenCode = this.#spec.id === "opencode";
        const codeMode = isOpenCode && isCodeModeExecuteName(details);
        // OpenCode v2.1+ CodeMode wraps tool invocations inside an outer `execute` tool (`rawInput.code` while
        // running, `rawOutput.metadata.toolCalls` on completion). Defer the empty `pending` frame so the timeline never
        // flashes bare `Execute`, and unwrap completed calls into standard `ChatStep`s.
        if (status === "running" && update.status === "pending" && codeMode && !codeModeScript(details)) {
          this.#tools.set(id, details);
          return;
        }
        const hadEmitted = Boolean(known?.emitted);
        if (status !== "running" && codeMode) {
          const innerCalls = codeModeToolCalls(update.rawOutput);
          // Ignore trailing sparse terminal updates after this CodeMode call has already been unwrapped.
          if (finishedKnown?.unwrapped && innerCalls.length === 0) return;
          if (innerCalls.length > 0) {
            const kept: { details: ToolDetails; desc: { title: string; step: ChatStep }; itemStatus: "done" | "failed" }[] = [];
            for (const entry of innerCalls) {
              const innerDetails = codeModeCallToDetails(entry);
              if (isQuestionTool(innerDetails) || isTodoTool(innerDetails)) continue;
              const innerDesc = describe(innerDetails, this.#start.cwd, ohmygameTools);
              const itemStatus: "done" | "failed" =
                entry.status === "error" || entry.status === "running" || (entry.status === undefined && status === "failed") ? "failed" : "done";
              kept.push({ details: innerDetails, desc: innerDesc, itemStatus });
            }
            if (kept.length > 0 || !hadEmitted) {
              this.#tools.delete(id);
              this.#toolSnapshots.delete(id);
              this.#finishedTools.set(id, { ...details, emitted: true, unwrapped: true });
              if (!kept.length) return;
              if (!hadEmitted) this.#segment++;
              const detail = outputOf(update.content) ?? (status === "failed" ? codeModeError(update.rawOutput) : undefined);
              const firstError = kept.findIndex((item) => item.itemStatus === "failed");
              // Outer script failed after every inner tool call succeeded: keep inner steps `done` and report the outer failure separately.
              const outerOnlyFailed = status === "failed" && firstError < 0;
              const lastWriteIndex = outerOnlyFailed
                ? -1
                : kept.findLastIndex((item) => item.desc.step.action !== "read" && item.desc.step.action !== "list" && item.desc.step.action !== "search");
              const detailIndex = outerOnlyFailed ? -1 : firstError >= 0 ? firstError : lastWriteIndex >= 0 ? lastWriteIndex : kept.length - 1;
              if (kept.some((item) => item.desc.step.action === "helper")) this.#sink.helperProgress?.(id, null);
              for (const [index, item] of kept.entries()) {
                if (item.itemStatus === "done" && this.#planning && item.details.path && /\.md$/i.test(item.details.path) && (item.desc.step.action === "write" || item.desc.step.action === "edit")) {
                  this.#planFile = item.details.path;
                }
                const step: ChatStep =
                  item.desc.step.action === "helper" && item.desc.step.helper?.mode === "tracked"
                    ? { ...item.desc.step, helper: { ...item.desc.step.helper, outcome: cancelled ? "interrupted" : item.itemStatus === "failed" ? "failed" : "completed", finishedAt: new Date().toISOString() } }
                    : item.desc.step;
                const itemId = index === 0 ? id : `${this.#prefix}-${this.#sends}-cm-${update.toolCallId}-${index}`;
                this.#sink.tool(itemId, item.desc.title, item.itemStatus, index === detailIndex ? detail : undefined, step);
              }
              if (outerOnlyFailed) {
                this.#sink.tool(`${this.#prefix}-${this.#sends}-cm-${update.toolCallId}-outer`, "execute", "failed", detail, { action: "other", name: "execute" });
              }
              return;
            }
          }
        }
        const described = describe(details, this.#start.cwd, ohmygameTools, isOpenCode);
        if (status === "done" && this.#planning && details.path && /\.md$/i.test(details.path) && (described.step.action === "write" || described.step.action === "edit")) {
          this.#planFile = details.path;
        }
        if (status === "running") {
          const snap = JSON.stringify([described.title, described.step]);
          if (this.#toolSnapshots.get(id) !== snap) {
            this.#toolSnapshots.set(id, snap);
            // Only start a new text segment when introducing a new tool call; updating or completing a known tool must not split streaming text.
            if (!hadEmitted) this.#segment++;
            this.#tools.set(id, { ...details, emitted: true });
            this.#sink.tool(id, described.title, status, undefined, described.step);
          } else {
            this.#tools.set(id, details);
          }
          if (described.step.action === "helper" && described.step.helper?.mode === "tracked") {
            const liveText = oneLine(nonEmpty(update.title) ?? outputOf(update.content));
            this.#sink.helperProgress?.(id, {
              state: update.status === "pending" ? "starting" : "running",
              ...(liveText ? { activityTitle: liveText } : {}),
              lastActivityAt: new Date().toISOString(),
            });
          }
          return;
        }
        this.#tools.delete(id);
        this.#toolSnapshots.delete(id);
        this.#finishedTools.set(id, { ...details, emitted: true });
        if (described.step.action === "helper") this.#sink.helperProgress?.(id, null);
        // Only start a new text segment when introducing a new tool call; updating or completing a known tool must not split streaming text.
        if (!hadEmitted) this.#segment++;
        const finalStep: ChatStep =
          described.step.action === "helper" && described.step.helper?.mode === "tracked"
            ? { ...described.step, helper: { ...described.step.helper, outcome: cancelled ? "interrupted" : status === "failed" ? "failed" : "completed", finishedAt: new Date().toISOString() } }
            : described.step;
        const detail = outputOf(update.content) ?? (status === "failed" && codeMode ? codeModeError(update.rawOutput) : undefined);
        this.#sink.tool(id, described.title, status, detail, finalStep);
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

/** Reads an explicit display tool name from ACP `_meta` (top-level or 1-level vendor namespace such as `opencode`, `claudeCode`, `antigravity`). */
function metaToolName(meta: unknown): string | undefined {
  const bag = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Message) : undefined;
  if (!bag) return undefined;
  const direct = nonEmpty(bag.toolName) ?? nonEmpty(bag.tool_name) ?? nonEmpty(bag.tool);
  if (direct) return direct;
  for (const value of Object.values(bag)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const nested = value as Message;
    const found = nonEmpty(nested.toolName) ?? nonEmpty(nested.tool_name) ?? nonEmpty(nested.tool);
    if (found) return found;
  }
  return undefined;
}

/** Merges a `tool_call` or partial `tool_call_update` without wiping previously seen fields on empty payloads. */
function mergeTool(known: ToolDetails | undefined, call: Message): ToolDetails {
  const locationPath = Array.isArray(call.locations) ? nonEmpty(call.locations[0]?.path) : undefined;
  const incomingRaw = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? (call.rawInput as Message) : undefined;
  const rawInput =
    incomingRaw && Object.keys(incomingRaw).length > 0
      ? known?.rawInput
        ? { ...known.rawInput, ...incomingRaw }
        : incomingRaw
      : known?.rawInput;
  const rawCommand = inputString(call.rawInput, ["command", "cmd", "commandLine", "CommandLine"]);
  return {
    title: nonEmpty(call.title)?.slice(0, 300) ?? known?.title,
    name: nonEmpty(call.name) ?? nonEmpty(call.toolName) ?? known?.name,
    metaName: metaToolName(call._meta) ?? known?.metaName,
    kind: nonEmpty(call.kind) ?? known?.kind,
    command: oneLine(rawCommand) ?? known?.command,
    rawCommand: rawCommand ?? known?.rawCommand,
    path: locationPath ?? nonEmpty(inputString(call.rawInput, ["path", "Path", "file_path", "filePath", "notebook_path", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchPath", "dir_path", "directory", "file", "filename"])) ?? known?.path,
    query: oneLine(inputString(call.rawInput, ["pattern", "query", "Query", "searchTerm", "SearchTerm"])) ?? known?.query,
    url: nonEmpty(inputString(call.rawInput, ["url", "Url", "TargetUrl", "uri"])) ?? known?.url,
    rawInput,
    ...(known?.emitted ? { emitted: true } : {}),
    ...(known?.unwrapped ? { unwrapped: true } : {}),
  };
}

// compat: since 0.0.0-beta.6.5, remove from 0.2.0 and 2027-06-01. OpenCode v2.1+ CodeMode (`@opencode/CodeModeTool/Run`)
// wraps tool invocations inside an outer `execute` tool instead of emitting individual ACP tool_call updates.
interface CodeModeToolCall {
  tool: string;
  status?: "running" | "completed" | "error";
  input?: Message;
}

const CODE_MODE_CALL_RE = /\btools((?:\.[A-Za-z_$][\w$-]*|\[\s*(?:"[^"\n]+"|'[^'\n]+')\s*\])+)\s*\(/g;
const CODE_MODE_SEGMENT_RE = /\.([A-Za-z_$][\w$-]*)|\[\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*\]/g;
const CODE_MODE_PATCH_PATH_RE = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m;

function isCodeModeExecuteName(call: ToolDetails): boolean {
  if (call.kind && call.kind !== "other") return false;
  return normalizeToolName(nonEmpty(call.name) ?? nonEmpty(call.metaName) ?? nonEmpty(call.title)) === "execute";
}

function codeModeScript(call: ToolDetails): string | undefined {
  return nonEmpty(call.rawInput?.code);
}

function codeModeToolCalls(rawOutput: unknown): CodeModeToolCall[] {
  const metadata = rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput) ? (rawOutput as Message).metadata : undefined;
  const list = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Message).toolCalls : undefined;
  if (!Array.isArray(list)) return [];
  const out: CodeModeToolCall[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const tool = nonEmpty((entry as Message).tool);
    if (!tool) continue;
    const rawStatus = (entry as Message).status;
    const status = rawStatus === "running" || rawStatus === "completed" || rawStatus === "error" ? rawStatus : undefined;
    const rawInput = (entry as Message).input;
    const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Message) : undefined;
    out.push({ tool, ...(status ? { status } : {}), ...(input ? { input } : {}) });
  }
  return out;
}

function codeModeError(rawOutput: unknown): string | undefined {
  const error = rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput) ? (rawOutput as Message).error : undefined;
  return nonEmpty(error) ?? (error && typeof error === "object" && !Array.isArray(error) ? nonEmpty((error as Message).message) : undefined);
}

/** Extracts distinct `tools.<...>(...)` call paths from an OpenCode CodeMode JS snippet while it is still running. */
function parseCodeModeCallsFromCode(code: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of code.matchAll(CODE_MODE_CALL_RE)) {
    const segments: string[] = [];
    for (const seg of match[1]!.matchAll(CODE_MODE_SEGMENT_RE)) {
      const part = seg[1] ?? seg[2] ?? seg[3];
      if (part) segments.push(part);
    }
    const name = segments.join(".");
    if (name && !seen.has(name)) {
      seen.add(name);
      found.push(name);
      if (found.length >= 12) break;
    }
  }
  return found;
}

/** Converts one unwrapped OpenCode CodeMode call into standard `ToolDetails` so `describe()` handles classification uniformly. */
function codeModeCallToDetails(entry: CodeModeToolCall): ToolDetails {
  const rawName = entry.tool.trim();
  const dot = rawName.indexOf(".");
  if (dot > 0 && dot < rawName.length - 1) {
    const server = rawName.slice(0, dot);
    const tool = rawName.slice(dot + 1).replaceAll(".", "_");
    return mergeTool(undefined, { name: `${server}:${tool}`, kind: "other", ...(entry.input ? { rawInput: entry.input } : {}) });
  }
  const normalized = normalizeToolName(rawName) ?? rawName.toLowerCase();
  const mappedKind =
    normalized === "shell" || normalized === "bash"
      ? "execute"
      : normalized === "read"
        ? "read"
        : normalized === "edit" || normalized === "patch" || normalized === "apply_patch"
          ? "edit"
          : normalized === "grep" || normalized === "glob" || normalized === "websearch" || normalized === "web_search"
            ? "search"
            : normalized === "webfetch" || normalized === "web_fetch" || normalized === "fetch"
              ? "fetch"
              : "other";
  const mappedName = normalized === "websearch" ? "web_search" : normalized === "webfetch" ? "web_fetch" : rawName;
  const details = mergeTool(undefined, { name: mappedName, kind: mappedKind, ...(entry.input ? { rawInput: entry.input } : {}) });
  if (!details.path && typeof entry.input?.patchText === "string") {
    const patched = CODE_MODE_PATCH_PATH_RE.exec(entry.input.patchText)?.[1]?.trim();
    if (patched) details.path = patched;
  }
  return details;
}

const normalizeToolName = (value: string | undefined) => value?.trim().toLowerCase().replace(/[\s-]+/g, "_");

const QUESTION_TOOL_NAMES = new Set(["ask_question", "ask_questions", "ask_user_question", "askuserquestion", "question"]);

/** Question tools whose interactive card is already rendered via `elicitation/create`. */
function isQuestionTool(call: ToolDetails): boolean {
  if (call.kind && call.kind !== "other") return false;
  return QUESTION_TOOL_NAMES.has(normalizeToolName(nonEmpty(call.name) ?? nonEmpty(call.metaName)) ?? "");
}

const TODO_TOOL_NAMES = new Set(["update_steps", "todo_write", "todowrite", "update_plan", "task_create", "task_update", "task_list", "task_get"]);

/** Internal checklist/plan bookkeeping calls that duplicate ACP `plan` updates and shouldn't clutter the step list. */
function isTodoTool(call: ToolDetails): boolean {
  if (call.kind && call.kind !== "other" && call.kind !== "plan") return false;
  return (
    TODO_TOOL_NAMES.has(normalizeToolName(nonEmpty(call.name) ?? nonEmpty(call.metaName)) ?? "") ||
    TODO_TOOL_NAMES.has(normalizeToolName(call.title) ?? "")
  );
}

/** Resolves a structured step action when an ACP agent reports `kind: "other"` (or `search` for web search). */
function resolveAction(rawAction: ChatStep["action"], normalizedTool: string | undefined, call: ToolDetails, where: string | undefined): ChatStep["action"] {
  if (!normalizedTool) return rawAction;
  if (call.query && (rawAction === "other" || rawAction === "search") && /^(?:web_?search|search_?web)$/.test(normalizedTool)) return "web_search";
  if (rawAction !== "other") return rawAction;
  if (where && /^(?:read|read_?file|view_?file|view_?image)$/.test(normalizedTool)) return "read";
  if (where && /^(?:write|write_?file|write_to_file)$/.test(normalizedTool)) return "write";
  if (where && /^(?:edit|edit_?file|replace_file_content|multi_replace_file_content|notebook_?edit)$/.test(normalizedTool)) return "edit";
  if (where && /^(?:ls|list_?dir|list_?directory)$/.test(normalizedTool)) return "list";
  if ((call.query || where) && /^(?:grep|grep_?search|glob|find_by_name|find_files|search_files)$/.test(normalizedTool)) return "search";
  if (call.url && /^(?:web_?fetch|fetch_?url|read_url_content)$/.test(normalizedTool)) return "web_fetch";
  if (call.command && /^(?:bash|shell|run_?command|execute_?command|terminal)$/.test(normalizedTool)) return "command";
  return "other";
}

/** A tool call as a chat shows it: the agent's own title, and what kind of step it is. */
function describe(call: ToolDetails, cwd: string, ohmygameTools?: ReadonlySet<string>, allowCodeMode = false): { title: string; step: ChatStep } {
  // OpenCode v2.1+ CodeMode `execute` while running (or when failing without `metadata.toolCalls`).
  if (allowCodeMode && isCodeModeExecuteName(call)) {
    const script = codeModeScript(call);
    if (script) {
      const invoked = parseCodeModeCallsFromCode(script);
      if (invoked.length === 1) return describe(codeModeCallToDetails({ tool: invoked[0]! }), cwd, ohmygameTools);
      if (invoked.length > 1) {
        const label = invoked
          .slice(0, 3)
          .map((name) => name.split(".").at(-1) ?? name)
          .join(", ");
        const title = invoked.length > 3 ? `${label} (+${invoked.length - 3})` : label;
        return { title, step: { action: "other", name: title } };
      }
    }
  }
  const suppliedTitle = nonEmpty(call.title);
  const trustedName = nonEmpty(call.name);
  const displayName = trustedName ?? nonEmpty(call.metaName);
  const where = call.path !== undefined ? (path.isAbsolute(call.path) ? relativePath(cwd, call.path) || "." : call.path.replaceAll("\\", "/")) : undefined;
  const fallbackTarget = where ?? call.command ?? call.query ?? call.url;
  const title = (suppliedTitle ?? displayName ?? fallbackTarget)?.slice(0, 200) ?? "Used a tool";
  // Keep vendor `_meta` names out of MCP identification and parse explicit `mcp__<server>__<tool>` / `<server>:<tool>`
  // first so third-party servers like `mcp__ohmygame_extra__sync` can never match as first-party OhMyGame MCP.
  if (!call.command) {
    const parsed = parseMcpTool(suppliedTitle, trustedName);
    if (parsed.tool && (parsed.explicitMcp || (parsed.server && (!call.kind || call.kind === "other" || call.kind === "execute")))) {
      const server =
        parsed.server?.toLowerCase() === "ohmygame" || isOhMyGameMcpTool(suppliedTitle, trustedName, call.command, ohmygameTools)
          ? "ohmygame"
          : parsed.server;
      return { title, step: server ? mcpStep(server, parsed.tool, call.rawInput) : { action: "mcp", name: parsed.tool } };
    }
    const legacyPrefix = /^(?:mcp_ohmygame_|ohmygame(?:\.|\/))/i;
    const mcpTitle = suppliedTitle !== undefined && (legacyPrefix.test(suppliedTitle) || /\(ohmygame\)/i.test(suppliedTitle));
    const mcpName = trustedName !== undefined && legacyPrefix.test(trustedName);
    if (mcpTitle || mcpName) {
      const source = mcpTitle ? suppliedTitle! : trustedName!;
      const tool = /\(ohmygame\)/i.test(source) ? source.split(/\s*\(/)[0]!.trim() : source.replace(/^.*?ohmygame(?:_|\.|\/)/i, "").split(/[\s(]/)[0]!;
      if (tool) return { title, step: mcpStep("ohmygame", tool, call.rawInput) };
    }
  }
  const rawAction: ChatStep["action"] = ({ read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "command", fetch: "web_fetch", think: "other" } as Record<string, ChatStep["action"]>)[String(call.kind)] ?? "other";
  const normalizedTool = normalizeToolName(displayName ?? suppliedTitle);
  if (rawAction === "other" && (normalizedTool === "context_compaction" || normalizedTool === "compact_context")) {
    return { title: suppliedTitle?.slice(0, 200) ?? COMPACTION_TITLE, step: COMPACTION_STEP };
  }
  if (rawAction === "other" && normalizedTool === "invoke_subagent") {
    const role = oneLine(inputString(call.rawInput, ["Role", "role", "description", "TypeName", "typeName"]));
    return {
      title: role ? `Started a helper: ${role}` : "Started a helper",
      step: {
        action: "helper",
        name: "start",
        ...(role ? { target: role } : {}),
        helper: { mode: "launch", ...(role ? { role: role.slice(0, 80) } : {}) },
      },
    };
  }
  if (rawAction === "other" && (normalizedTool === "subagent" || normalizedTool === "run_subagent" || normalizedTool === "task" || normalizedTool === "agent")) {
    const role = oneLine(inputString(call.rawInput, ["subagent_type", "role", "Role", "agent", "type"]));
    const target = oneLine(inputString(call.rawInput, ["description", "prompt", "task"])) ?? role;
    const isAsync =
      call.rawInput?.run_in_background === true ||
      call.rawInput?.background === true ||
      call.rawInput?.async === true;
    if (role || target || normalizedTool === "subagent" || normalizedTool === "run_subagent") {
      return {
        title: target ? `${isAsync ? "Started a helper" : "Asked a helper"}: ${target}` : isAsync ? "Started a helper" : "Asked a helper",
        step: {
          action: "helper",
          ...(isAsync ? { name: "start" } : {}),
          ...(target ? { target } : {}),
          helper: { mode: isAsync ? "launch" : "tracked", ...(role ? { role: role.slice(0, 80) } : {}) },
        },
      };
    }
  }
  const action = resolveAction(rawAction, normalizedTool, call, where);
  if (action === "command") return { title, step: shellStep(call.command ?? suppliedTitle ?? "") };
  const target =
    action === "search" || action === "web_search"
      ? (call.query ?? where)
      : action === "web_fetch"
        ? (call.url ?? where)
        : action === "other"
          ? fallbackTarget
          : where;
  const name = action === "other" ? (displayName ?? suppliedTitle) : undefined;
  return { title, step: { action, ...(name ? { name } : {}), ...(target ? { target } : {}) } };
}

/** Builds a scoped permission key for an ACP tool call instead of hashing raw input payloads. */
function acpPermissionKey(
  agentId: string,
  kind: string,
  details: ToolDetails,
  cwd: string,
  sameSession = true,
  action?: ChatStep["action"],
): string | undefined {
  // Never offer "always" on foreign or unscoped session requests whose tool context belongs to a child/other session.
  if (!sameSession) return undefined;
  // Never offer a sticky "always" rule for an OpenCode CodeMode `execute` tool (even before `rawInput.code` arrives).
  if (agentId === "opencode" && isCodeModeExecuteName(details)) return undefined;
  const fullCommand = details.rawCommand ?? details.command;
  if (kind === "execute" || action === "command" || fullCommand) {
    return fullCommand ? commandPermissionKey(agentId, fullCommand, cwd) : undefined;
  }
  const mcp = parseMcpTool(details.title, details.name);
  if (mcp.tool) return mcpPermissionKey(mcp.server, mcp.tool);
  if (details.path) {
    const scopeKind = kind && kind !== "other" ? kind : action && action !== "other" ? action : "file";
    return pathPermissionKey(agentId, scopeKind, details.path);
  }
  const label = nonEmpty(details.name) ?? nonEmpty(details.metaName) ?? nonEmpty(details.title);
  return label ? `acp\0${agentId}\0${kind}\0${label}` : undefined;
}

/** Allowed root directories for inlining agent-authored markdown plan artifacts (never arbitrary local files or symlinks). */
function isWithinRoot(file: string, root: string): boolean {
  try {
    const resolvedRoot = realpathSync(root);
    return isWithinPath(resolvedRoot, file);
  } catch {
    return false;
  }
}

/** Reads a small non-symlink markdown plan artifact (<= 64 KB) confined to authorized plan directories or the project. */
function readPlanMarkdown(filePath: string, cwd: string): string | undefined {
  if (!/\.md$/i.test(filePath) || !existsSync(filePath)) return undefined;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > 65_536) return undefined;
    const real = realpathSync(filePath);
    const allowedRoots = [cwd, path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"), path.join(os.homedir(), ".claude", "plans")];
    if (!allowedRoots.some((root) => isWithinRoot(real, root))) return undefined;
    const text = readFileSync(real, "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** Inlines an external markdown plan file when the ACP plan reply is empty or only a short pointer to a `file://…/*.md` plan. */
function resolveAcpPlanText(planned: string, touchedPlanFile: string | undefined, cwd: string): string {
  const trimmed = planned.trim();
  const fileUrlMatch = /file:\/\/[^\s)>\]"']+\.md/i.exec(trimmed);
  if (fileUrlMatch && trimmed.length < 500) {
    try {
      const inlined = readPlanMarkdown(fileURLToPath(fileUrlMatch[0]), cwd);
      if (inlined) return inlined;
    } catch {}
  }
  if ((!trimmed || trimmed.length < 200) && touchedPlanFile) {
    const inlined = readPlanMarkdown(touchedPlanFile, cwd);
    if (inlined) return inlined;
  }
  return planned;
}

const isNullSchema = (value: unknown): boolean => Boolean(value && typeof value === "object" && (value as Message).type === "null");

/** Resolves a JSON Schema `type` (including nullable `["string", "null"]` unions) to its single non-null type name. */
function schemaType(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw === "null" ? undefined : raw;
  if (!Array.isArray(raw)) return undefined;
  const types = raw.filter((each): each is string => typeof each === "string" && each !== "null");
  return types.length === 1 ? types[0] : undefined;
}

/** Unwraps a nullable `anyOf`/`oneOf` wrapper (e.g. `[{ type: "string", enum: [...] }, { type: "null" }]`) while keeping parent labels. */
function unwrapNullableSchema(prop: Message): Message {
  if (prop.type !== undefined) return prop;
  const branches = Array.isArray(prop.anyOf) ? prop.anyOf : Array.isArray(prop.oneOf) ? prop.oneOf : undefined;
  if (!branches || !branches.some(isNullSchema)) return prop;
  const real = branches.filter((branch) => !isNullSchema(branch));
  if (real.length !== 1 || !real[0] || typeof real[0] !== "object") return prop;
  const inner = real[0] as Message;
  if (inner.const !== undefined) return prop;
  return {
    ...inner,
    ...(nonEmpty(prop.title) ? { title: prop.title } : {}),
    ...(nonEmpty(prop.description) ? { description: prop.description } : {}),
  };
}

const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);
const isScalarChoice = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";

/**
 * Converts an ACP `elicitation/create` JSON Schema form (such as `agy`'s `ask_question` schema with `q1` + `q1_other`)
 * into OhMyGame's `ChatQuestion[]` and an encoder that maps selected labels back to schema values. Declines schemas
 * with types or field counts (> 4) that OhMyGame's card cannot faithfully represent.
 */
function acpElicitationQuestions(rawSchema: unknown): { questions: ChatQuestion[]; encode: (answers: ChatQuestionAnswers) => Record<string, unknown> } | undefined {
  if (!rawSchema || typeof rawSchema !== "object") return undefined;
  const schema = rawSchema as Message;
  const props = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, Message>) : undefined;
  if (!props) return undefined;
  const keys = Object.keys(props);
  // Companion `<key>_other` fields fold into `other: true` on their parent question.
  const otherKeys = new Set(keys.filter((key) => key.endsWith("_other") && keys.includes(key.slice(0, -6))));
  const primaryKeys = keys.filter((key) => !otherKeys.has(key));
  if (!primaryKeys.length || primaryKeys.length > 4) return undefined;
  const questions: ChatQuestion[] = [];
  const encoders: Array<(answers: ChatQuestionAnswers, out: Record<string, unknown>) => void> = [];
  for (const key of primaryKeys) {
    const rawProp = props[key];
    if (!rawProp || typeof rawProp !== "object") return undefined;
    const prop = unwrapNullableSchema(rawProp);
    const propType = schemaType(prop.type);
    if (prop.type !== undefined && propType === undefined) return undefined;
    if (propType !== undefined && propType !== "array" && !SCALAR_TYPES.has(propType)) return undefined;
    const questionText = nonEmpty(prop.title) ?? nonEmpty(prop.description) ?? key;
    const otherKey = otherKeys.has(`${key}_other`) ? `${key}_other` : undefined;
    const isArray = propType === "array";
    const choiceSource = isArray && prop.items && typeof prop.items === "object" ? unwrapNullableSchema(prop.items as Message) : prop;
    const choiceType = schemaType(choiceSource.type);
    if (isArray && choiceSource.type !== undefined && (!choiceType || !SCALAR_TYPES.has(choiceType))) return undefined;
    const rawOneOf = Array.isArray(choiceSource.oneOf) ? choiceSource.oneOf : Array.isArray(choiceSource.anyOf) ? choiceSource.anyOf : undefined;
    const oneOfList = rawOneOf ? rawOneOf.filter((entry) => !isNullSchema(entry)) : undefined;
    const rawEnum = Array.isArray(choiceSource.enum) ? (choiceSource.enum as unknown[]) : undefined;
    const enumNames = Array.isArray(choiceSource.enumNames) && rawEnum && choiceSource.enumNames.length === rawEnum.length ? (choiceSource.enumNames as unknown[]) : undefined;
    const labelToValue = new Map<string, unknown>();
    const options: { label: string; description?: string }[] = [];
    if (oneOfList) {
      if (!oneOfList.length) return undefined;
      for (const item of oneOfList as Message[]) {
        if (!item || typeof item !== "object" || !isScalarChoice(item.const)) return undefined;
        const label = nonEmpty(item.title) ?? String(item.const).trim();
        if (!label || label.length > 2000) return undefined;
        if (labelToValue.has(label)) continue;
        labelToValue.set(label, item.const);
        options.push({ label, ...(nonEmpty(item.description) ? { description: nonEmpty(item.description) } : {}) });
      }
    } else if (rawEnum) {
      for (const [index, value] of rawEnum.entries()) {
        if (value === null) continue;
        if (!isScalarChoice(value)) return undefined;
        const label = (enumNames ? nonEmpty(enumNames[index]) : undefined) ?? String(value).trim();
        if (!label || label.length > 2000) return undefined;
        if (labelToValue.has(label)) continue;
        labelToValue.set(label, value);
        options.push({ label });
      }
      if (!options.length) return undefined;
    } else if (propType === "boolean") {
      labelToValue.set("Yes", true);
      labelToValue.set("No", false);
      options.push({ label: "Yes" }, { label: "No" });
    } else if (propType !== "string") {
      return undefined;
    }
    if (options.length > 20) return undefined;
    const other = Boolean(otherKey) || options.length === 0;
    const header = nonEmpty(prop.description) && nonEmpty(prop.title) && prop.description.length <= 40 ? nonEmpty(prop.description) : undefined;
    questions.push({ id: key, question: questionText, ...(header ? { header } : {}), options, ...(isArray ? { multiple: true } : {}), other });
    encoders.push((answers, out) => {
      const picked = answers[key] ?? [];
      if (isArray) {
        const mapped: unknown[] = [];
        const custom: string[] = [];
        for (const item of picked) {
          if (labelToValue.has(item)) mapped.push(labelToValue.get(item));
          else custom.push(item);
        }
        if (mapped.length) out[key] = mapped;
        if (custom.length) {
          if (otherKey) out[otherKey] = custom.join(", ");
          else out[key] = [...mapped, ...custom];
        }
      } else {
        const first = picked[0];
        if (first === undefined) return;
        if (labelToValue.has(first)) out[key] = labelToValue.get(first);
        else if (otherKey) out[otherKey] = first;
        else out[key] = first;
      }
    });
  }
  return {
    questions,
    encode(answers) {
      const out: Record<string, unknown> = {};
      for (const encode of encoders) encode(answers, out);
      return out;
    },
  };
}

/**
 * The thinking levels each model offers (#1249). The `thought_level` config option lists only the
 * current model's; an agent that also names every model+level variant in `models.availableModels`
 * (e.g. `gemini-4-carbon-high`) tells which levels each model supports.
 */
function levelsByModel(
  models: readonly { value: string }[],
  levels: readonly string[],
  availableModels: readonly { id: string }[] | undefined,
): Map<string, string[]> {
  const variants = new Set((availableModels ?? []).map((entry) => entry.id));
  const offered = new Map(
    models.map((model) => [
      model.value,
      levels.filter((level) => variants.has(`${model.value}-${level}`)),
    ]),
  );
  // Without any `<model>-<level>` variant listed, every model inherits the current one's levels.
  if (![...offered.values()].some((found) => found.length)) {
    return new Map(models.map((model) => [model.value, [...levels]]));
  }
  for (const [model, found] of offered) {
    if (!found.length && !variants.has(model)) offered.set(model, [...levels]);
  }
  return offered;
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
