// Chats with coding agents (M6, H9): the engine drives Claude Code or Codex for a project and puts what they
// say and do on the event stream, so the web UI, a phone and `omg chat` all follow the same chat and any of them
// can answer the agent's questions. One agent process per chat, started when the chat is, stopped after a while
// with nothing to do; the next message resumes the agent's own session.
import { isOwnModel } from "../gateway/module.ts";
import { OHMYGAME_PROVIDER } from "../providers/custom.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { UPLOADS } from "../core/server.ts";
import path from "node:path";
import type { ChatAnswer, ChatChangedEvent, ChatQuestion, ChatQuestionAnswers, ChatCommand, ChatItem, ChatItemEvent, ChatLater, ChatLaterEvent, ChatModel, ChatQueued, ChatQueueEvent, ChatStatus, ChatStatusEvent, ChatStep, ChatSummary, ChatDeltaEvent, ChatUsage } from "@omg/protocol";
import { type Static, Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import { EngineError, fileProblem } from "../core/errors.ts";
import type { EngineModule, ModuleContext } from "../core/module.ts";
import { projectRoot } from "../project/module.ts";
import { piHasKey, providerKeys } from "../providers/module.ts";
import { KeepAwake } from "../core/keep-awake.ts";
import { mcpServers } from "../mcp/module.ts";
import { UNNAMED_FILE } from "../project/paths.ts";
import { PROJECT_SKILLS, readSkill, sessionSkills } from "../skills/library.ts";
import { stagingFolder } from "../skills/module.ts";
import { folderFor, retitle, suggestName } from "./naming.ts";
import { applyCheckpoint, checkpointDiff, clearHistory, diff, type FileDiff, history, saveCheckpoint, snapshot, type Snapshot } from "./checkpoints.ts";
import { unified } from "../core/line-diff.ts";
import { type AgentDriver, type AgentInstall, type AgentLimit, type DriverSession, IMAGE_TYPES } from "./driver.ts";
import { CONTINUE, LIMIT_MARGIN_MS, Later, laterTime } from "./later.ts";
import { mainDocument, readBoard, readDocument, readIndex } from "../canvas/store.ts";
import { formatBytes } from "../share/pack.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { dayIn, describeUsageRows, usageRows } from "./usage.ts";
import { appendItem, appendMeta, appendTurn, CHATS_FOLDER, chatExists, createChat, deleteChat, handoffOf, listChats, readChat, type AgentStay, type ChatMeta, type TurnPoint } from "./store.ts";

export type { AgentDriver, AgentInstall, DriverSession, DriverSink, StartOptions, UserMessage } from "./driver.ts";

/** Without a message, an agent process stops after this long. */
const IDLE_MS = 10 * 60_000;
const TITLE_LENGTH = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
/** What agents take per picture (Claude's limit), and how many a message may carry. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 4;
/** Other files with a message, as OhMyGame's attachments: each up to 500 MB, a thousand and 1 GB at a time. */
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 500 * 1024 ** 2;
const MAX_FILES_BYTES = 1024 ** 3;
/** How long an agent's list of models is kept before asking it again. */
const MODELS_TTL_MS = 10 * 60_000;
/** How long an agent's subscription windows are kept before its program is asked again. */
const LIMITS_TTL_MS = 60_000;
/** Commands change as the person adds Skills, so they are asked again sooner. */
const COMMANDS_TTL_MS = 30_000;

export interface ChatOptions {
  /** The agents chats can use, by name; the first is the default. */
  drivers: Record<string, AgentDriver>;
  /** More agents, as installed and bundled plugins declare them now (chat/agents.ts); the ones in `drivers` win. */
  more?: (home: string) => Record<string, AgentDriver>;
  idleMs?: number;
  /** How often scheduled messages are looked at; 30 s. */
  laterTickMs?: number;
}

/** A message waiting for the turn to end; `release` lets it go (true) or takes it out (false). */
/**
 * A message to send. `context`: told to the agent after the text, not shown; `canvas`: the board it was about, and
 * `elements`: what was picked in the game, shown.
 */
interface Outgoing {
  text: string;
  /** Another agent for this message and later ones: the chat moves to it first (`switched`). */
  agent?: string;
  images?: string[];
  /** Other files, absolute paths in the chat's folder. */
  files?: string[];
  model?: string;
  /** An effort level for this turn and later ones; "default" for the agent's own. */
  effort?: string;
  context?: string;
  canvas?: { name: string; selected: number };
  elements?: string[];
  /** Asks for what the chat worked out to be saved as a Skill; the turn then notes the Skills it wrote. */
  skill?: boolean;
  /** With `skill`: the Skill keeps the art style of the selected canvas pictures. */
  style?: boolean;
  /** The title of the canvas document the message carries a copy of. */
  document?: string;
  /** A turn in plan mode: the agent plans and changes nothing. */
  plan?: boolean;
}

interface Waiting extends ChatQueued {
  message: Outgoing;
  /** Lets it go (true), takes it out (false), or ends it with the turn it was added to (that turn's result). */
  release(go: boolean | Promise<TurnResult>): void;
}

type TurnResult = { items: ChatItem[]; error?: string };

interface Turn {
  /** Items added or changed during it, by id. */
  items: Map<string, ChatItem>;
  /** The person's message that started it, once added; and the agent's last mark for it. */
  user?: string;
  mark?: string;
  /** Stop was asked for before the agent had the message: it is stopped as soon as it has it. */
  stopWanted?: boolean;
  /** The chat's file couldn't be written during it, and a note has said so. */
  unsaved?: boolean;
  progress(message: string): void;
  done(error?: string): void;
  /** What its `send` resolves with, once what it changed is noted too. */
  whole: Promise<TurnResult>;
}

/** A chat the engine has touched since it started. */
class Chat {
  readonly project: string;
  meta: ChatMeta;
  readonly items: Map<string, ChatItem>;
  /** Where the agent's session was at each turn, by the user item that started it. */
  readonly turns: Map<string, TurnPoint>;
  updatedAt: string;
  status: ChatStatus = "off";
  agent?: { session: DriverSession; ids: Map<string, string> };
  turn?: Turn;
  /** Noting what the last turn changed; the next turn waits for it. */
  settling?: Promise<unknown>;
  readonly confirms = new Map<string, (answer: ChatAnswer) => void>();
  /** Questions items waiting for answers: item id → what takes them (undefined: skipped). */
  readonly questions = new Map<string, (answers: ChatQuestionAnswers | undefined) => void>();
  /** Agent replies still being written: our item id → text so far. */
  readonly open = new Map<string, string>();
  idle?: NodeJS.Timeout;
  /** Paid entries the person answered "always" for: they don't ask again while the engine runs. */
  readonly allowed = new Set<string>();
  /** Open questions that "always" covers together: question id → the entry it is for. */
  readonly groups = new Map<string, string>();
  /** Open questions about publishing, which auto doesn't answer. */
  readonly publishing = new Set<string>();
  /** Messages sent while the agent was busy, first to go first. */
  queue: Waiting[] = [];
  queued = 0;
  /** A queued message let go that hasn't started its turn yet: nothing else may start meanwhile. */
  handoff = false;
  /** A provider key changed during the turn: the agent starts again once it ends. */
  restart = false;
  /** Messages being got ready to send (pictures saved, context read), and whether a stop came meanwhile: the turn they
   * start stops at once. */
  preparing = 0;
  stopPrepared = false;
  /** Settles once the last message sent has taken its place (queued or its turn begun): messages get ready together
   * but take their places in the order they were sent. */
  placed: Promise<void> = Promise.resolve();
  /** The engine is closing: the chat has said so, and a stop isn't noted again. */
  closing = false;
  /** The main design document as the agent was last told of it (id, title and text's hash); "" for none. */
  designTold?: string;

  constructor(project: string, meta: ChatMeta, items: ChatItem[], updatedAt: string, turns = new Map<string, TurnPoint>()) {
    this.project = project;
    this.meta = meta;
    this.items = new Map(items.map((item) => [item.id, item]));
    this.turns = turns;
    this.updatedAt = updatedAt;
  }

  summary(): ChatSummary {
    return { ...summaryOf(this.project, this.meta, this.updatedAt), status: this.status, ...(this.queue.length ? { queued: this.queue.map(queuedOf) } : {}) };
  }
}

export class Chats {
  readonly #builtIn: Record<string, AgentDriver>;
  readonly #more: ((home: string) => Record<string, AgentDriver>) | undefined;
  readonly #idleMs: number;
  readonly #context: Pick<ModuleContext, "home" | "publish" | "activity" | "log" | "config" | "catalog">;
  readonly #chats = new Map<string, Chat>();
  /** Names for projects their first message named while an agent was working there; taken when the work ends. */
  readonly #names = new Map<string, string>();
  readonly #models = new Map<string, { at: number; models: Promise<ChatModel[]> }>();
  readonly #commands = new Map<string, { at: number; commands: Promise<ChatCommand[]> }>();
  /** Each agent's usage limits as it last reported them: they are the account's, shared by its chats. */
  readonly #limits = new Map<string, AgentLimit[]>();
  /** When each agent's windows were last reported (a turn or asking), and when its program was last asked. */
  readonly #limitsAt = new Map<string, number>();
  readonly #limitsAsked = new Map<string, { at: number; asking: Promise<void> }>();
  readonly #unwatch: () => void;
  readonly #awake: KeepAwake;
  /** File history being cleared, by project: a turn's snapshot waits for it. */
  readonly #clearing = new Map<string, Promise<unknown>>();

  constructor(options: ChatOptions, context: Pick<ModuleContext, "home" | "publish" | "activity" | "log" | "config" | "catalog">) {
    this.#builtIn = options.drivers;
    this.#more = options.more;
    this.#idleMs = options.idleMs ?? IDLE_MS;
    this.#context = context;
    this.#awake = new KeepAwake(() => context.config.get("power.keepAwake").value !== "off");
    const unwatchKeys = providerKeys(context.home).onChange((id) => this.#keysChanged(id));
    // Changed MCP connections reach every agent: its process starts over, now or after its turn.
    const unwatchMcp = mcpServers(context.home).onChange(() => this.#restartAll());
    // The person's own instructions reach agents as they start: each starts over, now or after its turn.
    context.config.onChange((changed) => {
      if (changed === "chat.instructions") this.#restartAll();
    });
    this.#unwatch = () => {
      unwatchKeys();
      unwatchMcp();
    };
  }

  /** Every agent starts over: idle ones now (the next message starts them), working ones after their turn. */
  #restartAll(): void {
    for (const chat of this.#chats.values()) {
      if (!chat.agent) continue;
      if (chat.turn) chat.restart = true;
      else void this.#closeAgent(chat);
    }
  }

  /** A provider key changed: agents that read them list their models again, and their processes start over (now, or after the turn). */
  #keysChanged(id: string): void {
    // OhMyGame's models are in every agent's list.
    for (const [agent, driver] of Object.entries(this.#drivers)) if (driver.providerKeys || id === OHMYGAME_PROVIDER) this.#models.delete(agent);
    for (const chat of this.#chats.values()) {
      if (!chat.agent || !this.#drivers[chat.meta.agent]?.providerKeys) continue;
      if (chat.turn) chat.restart = true;
      else void this.#closeAgent(chat);
    }
  }

  /** Every agent chats can use now: the engine's own, then the ones plugins declare. */
  get drivers(): Record<string, AgentDriver> {
    return this.#drivers;
  }

  get #drivers(): Record<string, AgentDriver> {
    const more = Object.entries(this.#more?.(this.#context.home) ?? {}).filter(([id]) => !(id in this.#builtIn));
    return { ...this.#builtIn, ...Object.fromEntries(more) };
  }

  get agents(): string[] {
    return Object.keys(this.#drivers);
  }

  /** Whether an agent's program is on this computer now. */
  installed(agent: string): boolean {
    return this.#drivers[agent]?.installed?.() ?? true;
  }

  readonly #signedIn = new Map<string, { at: number; value: boolean | undefined }>();

  /**
   * Whether an agent's program is signed in, as it says (`AgentDriver.signedIn`), asked at most once a minute;
   * undefined when it isn't installed, can't tell, or has no sign-in of its own (Pi).
   */
  async signedIn(agent: string): Promise<boolean | undefined> {
    const driver = this.#drivers[agent];
    if (!driver?.signedIn || !this.installed(agent)) return undefined;
    const known = this.#signedIn.get(agent);
    // Signed out is asked again sooner: the person may be signing in in a terminal now.
    if (known && Date.now() - known.at < (known.value === false ? 5_000 : 60_000)) return known.value;
    const value = await driver.signedIn().catch(() => undefined);
    this.#signedIn.set(agent, { at: Date.now(), value });
    return value;
  }

  /** Whether the agent said it is signed out the last time it was asked. */
  signedOut(agent: string): boolean {
    return this.#signedIn.get(agent)?.value === false;
  }

  /**
   * The one the chat.agent setting names while it is installed, else the first installed and not signed out, else
   * the first installed, else the first.
   */
  get defaultAgent(): string | undefined {
    const chosen = this.#context.config.get("chat.agent").value;
    if (chosen && this.agents.includes(chosen) && this.installed(chosen)) return chosen;
    return this.agents.find((agent) => this.installed(agent) && !this.signedOut(agent)) ?? this.agents.find((agent) => this.installed(agent)) ?? this.agents[0];
  }

  /** What to do about an agent that isn't installed: its official install command, then signing in. */
  #notInstalled(agent: string): EngineError {
    const driver = this.#drivers[agent]!;
    const install = driver.install;
    return new EngineError(
      "unavailable",
      `${driver.title} isn't installed on this computer.${install ? ` Install it with \`${install.command}\` (${install.url}), sign in with \`${install.signIn}\`, then try again.` : ""}`,
      install ? { next: install.command } : {},
    );
  }

  /** The project's chats, newest first: the ones in use, or with `archived` the archived ones. */
  list(project: string, archived = false): ChatSummary[] {
    const stored = listChats(project).map((chat) => this.#chats.get(key(project, chat.meta.id))?.summary() ?? summaryOf(project, chat.meta, chat.updatedAt));
    return stored.filter((chat) => !!chat.archivedAt === archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** The chat named (archived or not), or the project's latest in use; undefined when the project has none. */
  find(project: string, id?: string): Chat | undefined {
    if (id === undefined) {
      const latest = listChats(project).find((chat) => !chat.meta.archived);
      return latest && this.find(project, latest.meta.id);
    }
    const known = this.#chats.get(key(project, id));
    if (known) return known;
    if (!chatExists(project, id)) throw new EngineError("not_found", `No chat ${id} in ${project}`, { next: "omg chat list" });
    const stored = readChat(project, id);
    if (!stored) throw new EngineError("failed", `Chat ${id} was saved by a newer OhMyGame, or is damaged; it is left as it is.`);
    const chat = new Chat(project, stored.meta, stored.items, stored.updatedAt, stored.turns);
    this.#chats.set(key(project, id), chat);
    return chat;
  }

  #changed(chat: Chat, deleted = false): void {
    this.#context.publish("chat.changed", { chat: chat.meta.id, project: chat.project, ...(deleted ? { deleted: true as const } : { summary: chat.summary() }) } satisfies ChatChangedEvent);
  }

  /** Auto on or off: the agent's questions and spending answered yes without asking, publishing still asked. */
  setAuto(chat: Chat, on: boolean): void {
    if (Boolean(chat.meta.auto) === on) return;
    chat.meta.auto = on || null;
    appendMeta(chat.project, chat.meta.id, { auto: on || null });
    // Questions open now are answered as auto would have; publishing waits for the person.
    if (on) for (const [id, resolve] of chat.confirms) if (!chat.publishing.has(id)) this.#answer(chat, id, "yes", resolve);
    this.#changed(chat);
  }

  rename(chat: Chat, title: string): void {
    const named = title.replace(/\s+/g, " ").trim().slice(0, TITLE_LENGTH);
    if (!named) throw new EngineError("invalid_input", "A chat's name can't be empty.");
    chat.meta.title = named;
    appendMeta(chat.project, chat.meta.id, { title: named });
    this.#changed(chat);
  }

  /** Out of the list, its agent closed; or brought back. Not while its agent works. */
  async archive(chat: Chat, archived: boolean): Promise<void> {
    if (!!chat.meta.archived === archived) return;
    if (archived && chat.turn) throw new EngineError("conflict", "This chat's agent is working; stop it before archiving the chat.", { next: "omg chat stop" });
    if (archived) await this.#closeAgent(chat);
    chat.meta.archived = archived ? new Date().toISOString() : null;
    appendMeta(chat.project, chat.meta.id, { archived: chat.meta.archived });
    this.#changed(chat);
  }

  /** Gone for good, record and all; only an archived chat, so nothing in use goes by mistake. */
  async delete(chat: Chat): Promise<void> {
    if (!chat.meta.archived) throw new EngineError("conflict", "Only an archived chat can be deleted; archive it first.", { next: `omg chat archive --chat ${chat.meta.id}` });
    await this.#closeAgent(chat);
    deleteChat(chat.project, chat.meta.id);
    this.#chats.delete(key(chat.project, chat.meta.id));
    this.#changed(chat, true);
  }

  /** What OhMyGame tells the chat's agent, with the person's own instructions, and what else it gets (Skills, MCP servers). */
  instructions(chat: Chat): { agent: string; instructions?: string; own?: string; skills: string[]; mcp: string[] } {
    const own = this.#ownInstructions();
    const driver = this.#drivers[chat.meta.agent];
    return {
      agent: driver?.title ?? chat.meta.agent,
      ...(driver?.instructions ? { instructions: driver.instructions } : {}),
      ...(own ? { own } : {}),
      skills: sessionSkills(this.#context.home, chat.project).map((folder) => path.basename(folder)),
      mcp: mcpServers(this.#context.home)
        .forAgents()
        .map((server) => server.name),
    };
  }

  #ownInstructions(): string | undefined {
    return this.#context.config.get("chat.instructions").value?.trim() || undefined;
  }

  /**
   * When `agent`'s usage limit resets, with a margin, while it is at one: the latest reset of the windows it reported
   * full. Undefined when none is.
   */
  limitAt(agent: string): number | undefined {
    const now = Date.now();
    const resets = (this.#limits.get(agent) ?? []).filter((limit) => limit.usedPercent >= 100 && limit.resetsAt !== undefined && limit.resetsAt * 1000 > now).map((limit) => limit.resetsAt! * 1000);
    return resets.length ? Math.max(...resets) + LIMIT_MARGIN_MS : undefined;
  }

  /**
   * The agent's subscription windows: asked from its program (no model request) at most once a minute, else as a turn
   * last reported them. `at`: when they were reported; none for an agent with no subscription.
   */
  async limits(agent: string): Promise<{ limits: AgentLimit[]; at?: number }> {
    const driver = this.#driver(agent);
    const asked = this.#limitsAsked.get(agent);
    if (driver.limits && (!asked || Date.now() - asked.at > LIMITS_TTL_MS)) {
      const asking = driver.limits({ cwd: this.#context.home, env: { OMG_HOME: this.#context.home, ...agentPath() } }).then(
        (limits) => this.#reportLimits(agent, limits, true),
        (cause: unknown) => this.#context.log(`${agent}: usage limits not read: ${cause instanceof Error ? cause.message : String(cause)}`),
      );
      this.#limitsAsked.set(agent, { at: Date.now(), asking });
    }
    await this.#limitsAsked.get(agent)?.asking;
    const at = this.#limitsAt.get(agent);
    return { limits: this.#limits.get(agent) ?? [], ...(at !== undefined ? { at } : {}) };
  }

  /** Windows an agent reported: all it has (`whole`), or some, each replacing its own. */
  #reportLimits(agent: string, limits: AgentLimit[], whole: boolean): void {
    const known = whole ? [] : (this.#limits.get(agent) ?? []).filter((limit) => !limits.some((each) => each.id === limit.id));
    this.#limits.set(agent, [...known, ...limits]);
    this.#limitsAt.set(agent, Date.now());
  }

  /** The agent's models, asked once in a while: listing starts the agent's program. */
  models(agent: string): Promise<ChatModel[]> {
    const driver = this.#driver(agent);
    const known = this.#models.get(agent);
    if (known && Date.now() - known.at < MODELS_TTL_MS) return known.models;
    const models = driver.models({ cwd: this.#context.home, env: { OMG_HOME: this.#context.home, ...agentPath() } });
    this.#models.set(agent, { at: Date.now(), models });
    // A failure is asked again next time.
    models.catch(() => this.#models.delete(agent));
    return models;
  }

  /** The `/` commands `agent` runs in `project`; none when its driver can't say. */
  commands(agent: string, project: string): Promise<ChatCommand[]> {
    const driver = this.#driver(agent);
    if (!driver.commands) return Promise.resolve([]);
    const at = key(project, agent);
    const known = this.#commands.get(at);
    if (known && Date.now() - known.at < COMMANDS_TTL_MS) return known.commands;
    const commands = driver.commands({ cwd: project, env: { OMG_HOME: this.#context.home, ...agentPath() }, skills: { folders: sessionSkills(this.#context.home, project), staging: stagingFolder(this.#context.home, `list-${agent}-${createHash("sha256").update(project).digest("hex").slice(0, 12)}`) } });
    this.#commands.set(at, { at: Date.now(), commands });
    commands.catch(() => this.#commands.delete(at));
    return commands;
  }

  #driver(agent: string | undefined): AgentDriver {
    if (!agent || !this.#drivers[agent])
      throw new EngineError("invalid_input", this.agents.length ? `No agent ${agent}; choose ${this.agents.join(" or ")}.` : "No coding agent can be used for chats yet.");
    if (!this.installed(agent)) throw this.#notInstalled(agent);
    return this.#drivers[agent];
  }

  /** Makes a chat and starts its agent, so the first message doesn't wait for the agent to start. */
  start(project: string, agent = this.defaultAgent, title = "", model?: string): Chat {
    this.#driver(agent);
    const id = randomBytes(4).toString("hex");
    const auto = this.#context.config.get("chat.auto").value === "on";
    const meta = createChat(project, { id, agent: agent!, title, createdAt: new Date().toISOString(), ...(model ? { model } : {}), ...(auto ? { auto } : {}) });
    const chat = new Chat(project, meta, [], meta.createdAt);
    this.#chats.set(key(project, id), chat);
    this.#ensureAgent(chat);
    return chat;
  }

  /** Sends the person's message; resolves when the agent's turn ends, with what changed during it. */
  /** While the agent is busy, the message waits in the chat's queue and goes when the turns before it end. */
  /** Gets a message ready (pictures saved, context read) and sends it; stopped meanwhile, the turn it starts stops at once. */
  async prepareAndSend(chat: Chat, prepare: () => Promise<Outgoing>, progress: (message: string) => void, signal: AbortSignal): Promise<TurnResult> {
    chat.preparing++;
    const before = chat.placed;
    let placed!: () => void;
    chat.placed = new Promise((resolve) => (placed = resolve));
    let message: Outgoing;
    try {
      message = await prepare();
      await before;
    } catch (cause) {
      placed();
      if (--chat.preparing === 0) chat.stopPrepared = false;
      throw cause;
    }
    chat.preparing--;
    const sent = this.send(chat, message, progress, signal, placed);
    // In place once queued or its turn begun; also when it ends first (an error before either).
    void sent.then(placed, placed);
    return sent;
  }

  async send(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void): Promise<TurnResult> {
    // A message to an archived chat brings it back.
    if (chat.meta.archived) await this.archive(chat, false);
    if (chat.turn || chat.settling || chat.handoff || chat.queue.length) {
      // Sent now into the turn running (`sendNow`): it ends with that turn.
      const sent = await this.#wait(chat, message, progress, signal, placed);
      if (sent) {
        const stop = () => this.stop(chat);
        signal.addEventListener("abort", stop, { once: true });
        return sent.into.finally(() => signal.removeEventListener("abort", stop));
      }
    }
    try {
      return await this.#turn(chat, message, progress, signal, placed);
    } finally {
      this.#next(chat);
      void this.#renameWhenFree(chat.project);
      void this.#autoClear(chat.project);
    }
  }

  async #turn(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void): Promise<TurnResult> {
    const { text } = message;
    if (signal.aborted) throw new EngineError("failed", "Cancelled before it was sent.");
    const switched = message.agent && message.agent !== chat.meta.agent ? await this.#switchAgent(chat, message.agent) : undefined;
    if (message.model && message.model !== chat.meta.model) {
      // From the person's own sign-in to OhMyGame's models or back: the agent starts again, set up for the other.
      if (chat.agent && !chat.turn && !this.#drivers[chat.meta.agent]?.providerKeys && isOwnModel(message.model) !== isOwnModel(chat.meta.model ?? undefined)) this.#letGo(chat);
      chat.meta.model = message.model;
      appendMeta(chat.project, chat.meta.id, { model: message.model });
      // Another model has levels of its own: it starts at its own unless the message says one.
      if (chat.meta.effort && message.effort === undefined) message = { ...message, effort: "default" };
    }
    const effort = message.effort === "default" ? null : message.effort;
    if (effort !== undefined && effort !== (chat.meta.effort ?? null)) {
      chat.meta.effort = effort;
      appendMeta(chat.project, chat.meta.id, { effort });
    }
    if (!chat.meta.title) {
      chat.meta.title = oneLine(text, TITLE_LENGTH);
      appendMeta(chat.project, chat.meta.id, { title: chat.meta.title });
    }
    this.#ensureAgent(chat);
    clearTimeout(chat.idle);
    let whole!: (result: TurnResult) => void;
    const finished = new Promise<TurnResult>((resolve) => {
      const items = new Map<string, ChatItem>();
      chat.handoff = false;
      chat.turn = {
        items,
        progress,
        done: (error) => {
          chat.turn = undefined;
          resolve({ items: [...items.values()], ...(error ? { error } : {}) });
        },
        whole: new Promise((resolve) => (whole = resolve)),
        ...(chat.stopPrepared ? { stopWanted: true } : {}),
      };
      chat.stopPrepared = false;
      placed?.();
      if (switched) items.set(switched.id, switched);
    });
    try {
      const result = await this.#run(chat, message, signal, finished);
      whole(result);
      return result;
    } catch (cause) {
      // Whatever went wrong, the turn is over: the chat isn't left busy with its queue waiting behind it.
      const error = fileProblem(cause) ?? (cause instanceof Error ? cause.message : String(cause));
      if (chat.turn) {
        this.#status(chat, chat.agent ? "idle" : "off");
        chat.turn.done(error);
      }
      whole({ items: [], error });
      throw fileProblem(cause) ? new EngineError("failed", error) : cause;
    }
  }

  /** A turn from the person's message to what it changed. */
  async #run(chat: Chat, message: Outgoing, signal: AbortSignal, finished: Promise<TurnResult>): Promise<TurnResult> {
    const { text } = message;
    const images = message.images ?? [];
    const files = message.files ?? [];
    const agent = chat.agent!;
    const user = this.#add(chat, { kind: "user", text, ...(images.length ? { images: images.map((file) => relativeTo(chat.project, file)) } : {}), ...(files.length ? { files: files.map((file) => relativeTo(chat.project, file)) } : {}), ...(message.canvas ? { canvas: message.canvas } : {}), ...(message.elements ? { elements: message.elements } : {}), ...(message.skill ? { skill: true as const } : {}), ...(message.skill && message.style ? { style: true as const } : {}), ...(message.document ? { document: message.document } : {}), ...(message.plan ? { plan: true as const } : {}) }, true);
    this.#status(chat, "working");
    if (chat.turn) chat.turn.user = user.id;
    this.#point(chat, { item: user.id, ...(chat.meta.session ? { session: chat.meta.session } : {}) });
    // A session started again without the conversation (chat_edit) is told it with the first message.
    const handoff = chat.meta.handoff ?? "";
    if (handoff) {
      chat.meta.handoff = null;
      appendMeta(chat.project, chat.meta.id, { handoff: null });
    }
    if (existsSync(path.join(chat.project, UNNAMED_FILE))) void this.#nameProject(chat, text);
    const stop = () => this.stop(chat);
    signal.addEventListener("abort", stop, { once: true });
    // What the project was before, so the turn's changes can be undone; a failure here doesn't hold up the chat.
    // A clearing of the file history running now goes first: it may remove contents the snapshot would keep.
    await this.#clearing.get(chat.project);
    const before = await snapshot(chat.project).catch((cause: unknown) => void this.#context.log(`chat ${chat.meta.id}: files not noted: ${cause instanceof Error ? cause.message : String(cause)}`));
    const skillsBefore = message.skill ? projectSkillFiles(chat.project) : undefined;
    agent.session.send({ text: text + (message.context ?? "") + handoff, images, ...(files.length ? { files } : {}), ...(chat.meta.model ? { model: chat.meta.model } : {}), ...(chat.meta.effort ? { effort: chat.meta.effort } : {}), ...(message.plan ? { plan: true } : {}) });
    // Stopped while the files were noted: the agent had nothing to stop then, so it is stopped now it has the message.
    if (signal.aborted || chat.turn?.stopWanted) this.stop(chat);
    let result: TurnResult;
    try {
      result = await finished;
    } finally {
      signal.removeEventListener("abort", stop);
    }
    if (skillsBefore) result = { ...result, items: [...result.items, ...this.#noteSkills(chat, skillsBefore)] };
    if (!before) return result;
    const settling = this.#noteChanges(chat, before);
    chat.settling = settling;
    const changes = await settling;
    if (chat.settling === settling) chat.settling = undefined;
    return changes ? { ...result, items: [...result.items, changes] } : result;
  }

  /** Asks the chat's agent for the project's name (once: the mark goes first), then renames it when it can. */
  async #nameProject(chat: Chat, text: string): Promise<void> {
    const project = chat.project;
    rmSync(path.join(project, UNNAMED_FILE), { force: true });
    const driver = this.#drivers[chat.meta.agent];
    if (!driver) return;
    try {
      const name = await suggestName(driver, text, { home: this.#context.home, env: { OMG_HOME: this.#context.home, ...agentPath() } });
      if (!name) return this.#context.log(`${path.basename(project)}: the first message gave no name`);
      this.#names.set(project, name);
    } catch (cause) {
      return this.#context.log(`${path.basename(project)}: not named: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    await this.#renameWhenFree(project);
  }

  /** Renames a project its first message named, unless an agent is still working in it (its turn's end comes back here). */
  async #renameWhenFree(project: string): Promise<void> {
    const name = this.#names.get(project);
    if (!name) return;
    if ([...this.#chats.values()].some((chat) => chat.project === project && (chat.turn || chat.settling || chat.handoff || chat.queue.length))) return;
    this.#names.delete(project);
    const folder = folderFor(name, project);
    const entry = this.#context.catalog.get("project_rename");
    if (!folder || folder === path.basename(project) || !entry) return;
    try {
      // The title first, so the project is whole when the rename is announced.
      await retitle(project, path.basename(project), name);
      await entry.run({ name: folder }, { cwd: project, signal: AbortSignal.timeout(30_000), progress() {}, home: this.#context.home });
    } catch (cause) {
      this.#context.log(`${path.basename(project)}: not renamed to ${folder}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /**
   * Waits in the queue until the turns before end; throws when taken out or cancelled first. Resolves with the
   * result of the turn it was sent into instead, when it was (`sendNow`).
   */
  #wait(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void): Promise<{ into: Promise<TurnResult> } | undefined> {
    return new Promise((resolve, reject) => {
      const waiting: Waiting = {
        id: `q${++chat.queued}`,
        text: message.text,
        ...(message.images?.length ? { images: message.images.map((file) => relativeTo(chat.project, file)) } : {}),
        ...(message.files?.length ? { files: message.files.map((file) => relativeTo(chat.project, file)) } : {}),
        at: new Date().toISOString(),
        message,
        release: (go) => {
          signal.removeEventListener("abort", cancel);
          if (go === true) resolve(undefined);
          // Wrapped: a promise resolved with a promise would wait for it.
          else if (go) resolve({ into: go });
          else reject(new EngineError("failed", "Taken out of the queue before it was sent."));
        },
      };
      const cancel = () => {
        this.#unqueue(chat, waiting.id);
        reject(new EngineError("failed", "Cancelled before it was sent."));
      };
      signal.addEventListener("abort", cancel, { once: true });
      chat.queue.push(waiting);
      placed?.();
      this.#publishQueue(chat);
      progress(`Queued as ${waiting.id}: it goes when ${chat.queue.length === 1 ? "the agent's turn ends" : "the messages before it are done"} (omg chat unqueue ${waiting.id} --chat ${chat.meta.id} takes it out).`);
    });
  }

  /** After a turn: lets the next queued message go. */
  #next(chat: Chat): void {
    chat.handoff = false;
    if (chat.turn || chat.settling) return;
    const next = chat.queue.shift();
    if (!next) return;
    chat.handoff = true;
    this.#publishQueue(chat);
    next.release(true);
  }

  #unqueue(chat: Chat, id: string): Waiting | undefined {
    const index = chat.queue.findIndex((waiting) => waiting.id === id);
    if (index < 0) return undefined;
    const [gone] = chat.queue.splice(index, 1);
    this.#publishQueue(chat);
    return gone;
  }

  /** Takes a queued message out; its `send` ends without sending it. */
  unqueue(chat: Chat, id: string): ChatQueued {
    const gone = this.#unqueue(chat, id);
    if (!gone) throw new EngineError("not_found", `Chat ${chat.meta.id} has no queued message ${id}; \`omg chat show\` lists them.`);
    gone.release(false);
    return queuedOf(gone);
  }

  /**
   * Sends a queued message now. An agent that reads messages between its steps (`steer`) gets it in the turn
   * running; otherwise it moves to the front and the turn stops, so it goes as soon as the agent stops.
   */
  async sendNow(chat: Chat, id: string): Promise<{ queued: ChatQueued; steered: boolean }> {
    const index = chat.queue.findIndex((waiting) => waiting.id === id);
    if (index < 0) throw new EngineError("not_found", `Chat ${chat.meta.id} has no queued message ${id}; \`omg chat show\` lists them.`);
    const [waiting] = chat.queue.splice(index, 1);
    this.#publishQueue(chat);
    const turn = chat.turn;
    const session = chat.agent?.session;
    // A message in plan mode makes a turn of its own: the running turn's mode can't change.
    if (turn && session?.steer && !waiting!.message.plan && !(waiting!.message.agent && waiting!.message.agent !== chat.meta.agent)) {
      const { message } = waiting!;
      const images = message.images ?? [];
      const steered = await session.steer({ text: message.text + (message.context ?? ""), images, ...(message.files?.length ? { files: message.files } : {}) }).catch(() => false);
      if (steered) {
        this.#flush(chat);
        this.#add(chat, { kind: "user", text: message.text, ...(waiting!.images ? { images: waiting!.images } : {}), ...(waiting!.files ? { files: waiting!.files } : {}), ...(message.canvas ? { canvas: message.canvas } : {}), ...(message.elements ? { elements: message.elements } : {}), ...(message.document ? { document: message.document } : {}) });
        waiting!.release(turn.whole);
        return { queued: queuedOf(waiting!), steered: true };
      }
    }
    chat.queue.unshift(waiting!);
    this.#publishQueue(chat);
    // The turn may have ended while the agent was asked; then nothing else lets the queue move.
    if (!chat.turn && !chat.settling && !chat.handoff) this.#next(chat);
    // When no turn runs, one is settling or starting, and the queue moves on when it ends.
    else this.stop(chat);
    return { queued: queuedOf(waiting!), steered: false };
  }

  #publishQueue(chat: Chat): void {
    this.#context.publish("chat.queue", { chat: chat.meta.id, project: chat.project, queued: chat.queue.map(queuedOf) } satisfies ChatQueueEvent);
  }

  /** Adds the Skills a turn asked to save one wrote or changed in the project, each as an item. */
  #noteSkills(chat: Chat, before: Map<string, string>): ChatItem[] {
    const after = projectSkillFiles(chat.project);
    return [...after]
      .filter(([name, text]) => before.get(name) !== text)
      .flatMap(([name]) => {
        const skill = readSkill(path.join(chat.project, PROJECT_SKILLS, name));
        return skill ? [this.#add(chat, { kind: "skill", name, description: skill.description, updated: before.has(name) })] : [];
      });
  }

  /** Adds what the turn changed in the project's files, if anything, as an item that can be undone. */
  async #noteChanges(chat: Chat, before: Snapshot): Promise<ChatItem | undefined> {
    try {
      const after = await snapshot(chat.project);
      const files = diff(before, after);
      if (!files.length) return undefined;
      const checkpoint = await saveCheckpoint(chat.project, before, after);
      // The lines, as OhMyGame's summary shows them (+36 −1).
      const lines = (await checkpointDiff(chat.project, checkpoint)).reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 });
      return this.#add(chat, { kind: "changes", checkpoint, files: files.slice(0, 200), count: files.length, ...lines });
    } catch (cause) {
      this.#context.log(`chat ${chat.meta.id}: changes not noted: ${cause instanceof Error ? cause.message : String(cause)}`);
      return undefined;
    }
  }

  /** Puts back what a turn changed (undo) or puts the turn's versions again (redo); see checkpoints.ts. */
  async undo(chat: Chat, id: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite"): Promise<{ item: ChatItem; changed: string[]; kept: string[] }> {
    const item = chat.items.get(id);
    if (item?.kind !== "changes") throw new EngineError("not_found", `Chat ${chat.meta.id} has no file changes ${id}; \`omg chat show\` lists them.`);
    const working = this.working(chat.project);
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
    const { changed, kept } = await applyCheckpoint(chat.project, item.checkpoint, direction, conflicts);
    const updated = this.#change(chat, id, (current) => ({ ...current, undone: direction === "undo", kept: kept.length }) as ChatItem);
    return { item: updated, changed, kept };
  }

  /** Whether an agent is working in the project: its files may be changing, and a snapshot being taken. */
  working(project: string): Chat | undefined {
    return [...this.#chats.values()].find((other) => other.project === project && (other.turn || other.settling));
  }

  /** Clears the project's file history from before `before` (a time); not while an agent works there. */
  async clearHistory(project: string, before: number): Promise<{ turns: number; bytes: number }> {
    const working = this.working(project);
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
    const running = this.#clearing.get(project);
    if (running) await running;
    const clearing = clearHistory(project, before);
    this.#clearing.set(project, clearing);
    try {
      return await clearing;
    } finally {
      this.#clearing.delete(project);
    }
  }

  /**
   * Settings › General's automatic clearing (`files.historyDays`): once a day at most for a project, when its agents
   * are done, the history older than that many days goes. The last day is always kept.
   */
  async #autoClear(project: string): Promise<void> {
    const days = Number(this.#context.config.get("files.historyDays").value ?? 0);
    if (!days || this.working(project)) return;
    const marker = path.join(project, ".ohmygame", "checkpoints", "cleared");
    const last = Date.parse((await readFile(marker, "utf8").catch(() => "")).trim());
    if (Date.now() - last < DAY_MS) return;
    try {
      const { turns, bytes } = await this.clearHistory(project, Date.now() - Math.max(days, 1) * DAY_MS);
      await mkdir(path.dirname(marker), { recursive: true });
      await writeFile(marker, `${new Date().toISOString()}\n`);
      if (turns || bytes) this.#context.log(`${project}: cleared ${turns} turns of file history older than ${days} days`);
    } catch (cause) {
      this.#context.log(`${project}: file history not cleared: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /** Notes where the agent's session is at a turn. */
  #point(chat: Chat, point: TurnPoint): void {
    chat.turns.set(point.item, point);
    // Not written, going back to this turn starts the agent afresh; the turn itself goes on.
    try {
      appendTurn(chat.project, chat.meta.id, point);
    } catch (cause) {
      this.#context.log(`chat ${chat.meta.id}: turn point not written: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /** Throws unless the chat is free and no agent is working in its project: going back changes the project's files. */
  #mustBeFree(chat: Chat): void {
    if (chat.turn || chat.settling || chat.handoff || chat.queue.length)
      throw new EngineError("conflict", "The agent is working in this chat; wait for it, or stop it first.", { next: `omg chat stop --chat ${chat.meta.id}` });
    const working = [...this.#chats.values()].find((other) => other.project === chat.project && (other.turn || other.settling));
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
  }

  /**
   * Goes back to just before the person's message `id` and sends it again, as `text` when given: the items since are
   * folded (kept to read), what later turns changed in the files is put back (newest first, as `chat_undo` does), and
   * the agent carries on from that point of its own session when it can, else in a new session told what was said.
   */
  async edit(chat: Chat, id: string, text: string | undefined, conflicts: "keep" | "overwrite" | undefined, progress: (message: string) => void, signal: AbortSignal): Promise<TurnResult> {
    const folded = foldedItems(chat.items.values());
    const item = chat.items.get(id);
    if (item?.kind !== "user" || folded.has(id)) throw new EngineError("not_found", `Chat ${chat.meta.id} has no message ${id} to go back to; \`omg chat show\` lists them.`);
    this.#mustBeFree(chat);
    const visible = [...chat.items.values()].filter((each) => !folded.has(each.id));
    for (const changes of visible.filter((each) => Number(each.id) > Number(id) && each.kind === "changes" && !each.undone).reverse()) await this.undo(chat, changes.id, "undo", conflicts);
    await this.#closeAgent(chat);
    const earlier = visible.filter((each) => Number(each.id) < Number(id));
    // A message not noted as starting a turn (sent into one, or before turns were noted) has no point to fork at.
    const from = chat.turns.has(id) ? this.#carryOn(chat, earlier, id) : earlier.some((each) => each.kind === "user") ? { handoff: handoffOf(earlier, WENT_BACK, AS_THEN, this.#who(chat)) } : {};
    chat.meta.session = null;
    chat.meta.fork = from.fork ?? null;
    chat.meta.handoff = from.handoff ?? null;
    // The other agents' sessions went on past this point: one the chat goes back to starts again, told what was said.
    chat.meta.others = null;
    appendMeta(chat.project, chat.meta.id, { session: null, fork: chat.meta.fork, handoff: chat.meta.handoff, others: null });
    const rewound = this.#add(chat, { kind: "rewound", from: id, edited: text !== undefined && text !== item.text });
    const images = (item.images ?? []).map((file) => path.join(chat.project, file));
    const files = (item.files ?? []).map((file) => path.join(chat.project, file));
    const result = await this.send(chat, { text: text ?? item.text, images, ...(files.length ? { files } : {}), ...(item.plan ? { plan: true } : {}) }, progress, signal);
    return { ...result, items: [rewound, ...result.items] };
  }

  /**
   * A new chat with this one's conversation through the turn item `id` is in, where the agent carries on from the
   * end of that turn. This chat and the project's files stay as they are.
   */
  branch(chat: Chat, id: string): Chat {
    const folded = foldedItems(chat.items.values());
    if (!chat.items.has(id) || folded.has(id)) throw new EngineError("not_found", `Chat ${chat.meta.id} has no item ${id}; \`omg chat show\` lists them.`);
    if (chat.turn || chat.settling || chat.handoff) throw new EngineError("conflict", "The agent is working in this chat; branch once its turn ends.", { next: `omg chat stop --chat ${chat.meta.id}` });
    const visible = [...chat.items.values()].filter((each) => !folded.has(each.id) && each.kind !== "rewound");
    // Turns start at the messages noted as starting one; a chat from before they were noted, at every message.
    const starts = (each: ChatItem) => each.kind === "user" && (chat.turns.size === 0 || chat.turns.has(each.id));
    const at = visible.findIndex((each) => each.id === id);
    const next = visible.findIndex((each, index) => index > at && starts(each));
    const kept = next < 0 ? visible : visible.slice(0, next);
    if (!kept.some((each) => each.kind === "user")) throw new EngineError("invalid_input", "There is nothing to branch from before the first message.");
    const from = this.#carryOn(chat, kept, next < 0 ? undefined : visible[next]!.id);
    const meta = createChat(chat.project, {
      id: randomBytes(4).toString("hex"),
      agent: chat.meta.agent,
      title: oneLine(`${chat.meta.title || "Chat"} (branch)`, TITLE_LENGTH + 9),
      createdAt: now(),
      ...(chat.meta.model ? { model: chat.meta.model } : {}),
      ...(chat.meta.effort ? { effort: chat.meta.effort } : {}),
      ...(chat.meta.auto ? { auto: true } : {}),
      ...from,
    });
    // Numbered again from 1: a chat numbers what it adds after what it has.
    const ids = new Map(kept.map((each, index) => [each.id, String(index + 1)]));
    const items = kept.map((each) => ({ ...each, id: ids.get(each.id)! }) as ChatItem);
    for (const each of items) appendItem(chat.project, meta.id, each);
    const turns = new Map<string, TurnPoint>();
    for (const [item, point] of chat.turns) {
      const copied = ids.get(item);
      if (!copied) continue;
      turns.set(copied, { ...point, item: copied });
      appendTurn(chat.project, meta.id, { ...point, item: copied });
    }
    const branched = new Chat(chat.project, meta, items, meta.createdAt, turns);
    this.#chats.set(key(chat.project, meta.id), branched);
    return branched;
  }

  /**
   * How the agent carries on after `earlier` (the conversation it should have): a fork of its own session when its
   * driver can make one there, else a new session told what was said; nothing for a chat with no message yet.
   * `next` is the message that started the turn after it, if there is one.
   */
  #carryOn(chat: Chat, earlier: ChatItem[], next: string | undefined): Pick<ChatMeta, "fork" | "handoff"> {
    if (!earlier.some((each) => each.kind === "user")) return {};
    // A point in another agent's turns: that session isn't this agent's to fork.
    const at = next ?? earlier.findLast((each) => each.kind === "user")!.id;
    const forks = speakers(chat.items.values(), chat.meta.agent)(at) === chat.meta.agent ? this.#drivers[chat.meta.agent]?.forks : undefined;
    if (forks === "before") {
      const point = next ? chat.turns.get(next) : undefined;
      if (next === undefined && chat.meta.session) return { fork: { session: chat.meta.session } };
      if (point?.session && point.mark) return { fork: { session: point.session, before: point.mark } };
    } else if (forks === "through") {
      const last = earlier.findLast((each) => each.kind === "user" && chat.turns.has(each.id));
      const point = last ? chat.turns.get(last.id) : undefined;
      if (point?.session && point.mark && (next === undefined || chat.turns.has(next))) return { fork: { session: point.session, through: point.mark } };
      if (next === undefined && chat.meta.session) return { fork: { session: chat.meta.session } };
    }
    return { handoff: handoffOf(earlier, WENT_BACK, AS_THEN, this.#who(chat)) };
  }

  /** Who said an agent item, as the chat's agent is told it: "You" for its own, the other agent's title else. */
  #who(chat: Chat): (item: ChatItem) => string {
    const of = speakers(chat.items.values(), chat.meta.agent);
    return (item) => {
      const agent = of(item.id);
      return agent === chat.meta.agent ? "You" : (this.#drivers[agent]?.title ?? agent);
    };
  }

  /**
   * Moves the chat to agent `to`, from the next message on. The one it leaves keeps its session for when the chat comes
   * back to it; `to` carries on in its own session, told what happened since it left, or starts one told the chat.
   */
  async #switchAgent(chat: Chat, to: string): Promise<ChatItem> {
    if (!this.#drivers[to]) throw new EngineError("invalid_input", `There is no agent ${to}; \`omg chat agents\` lists them.`, { next: "omg chat agents" });
    if (!this.installed(to)) throw this.#notInstalled(to);
    await this.#closeAgent(chat);
    const from = chat.meta.agent;
    const items = [...chat.items.values()];
    const others: Record<string, AgentStay> = { ...chat.meta.others };
    if (chat.meta.session && items.length) others[from] = { session: chat.meta.session, seen: items.at(-1)!.id, ...(chat.meta.model ? { model: chat.meta.model } : {}), ...(chat.meta.effort ? { effort: chat.meta.effort } : {}) };
    const back = others[to];
    delete others[to];
    const folded = foldedItems(items);
    const visible = items.filter((each) => !folded.has(each.id) && each.kind !== "rewound");
    // Who said what, before this switch is noted: up to here the chat was `from`'s.
    const said = speakers(items, from);
    const who = (item: ChatItem) => (said(item.id) === to ? "You" : (this.#drivers[said(item.id)]?.title ?? said(item.id)));
    chat.meta.agent = to;
    let handoff: string | null = null;
    if (back && chat.items.has(back.seen)) {
      const since = visible.filter((each) => Number(each.id) > Number(back.seen));
      const changed = [...new Set(since.flatMap((each) => (each.kind === "changes" && !each.undone ? each.files.map((file) => file.path) : [])))];
      if (since.some((each) => each.kind === "user")) handoff = handoffOf(since, BACK, changed.length ? `Files changed since: ${changed.slice(0, 50).join(", ")}${changed.length > 50 ? `, and ${changed.length - 50} more` : ""}. Read them again before relying on what you remember of them.` : "No project files changed since.", who, "What was said since you left");
    } else if (visible.some((each) => each.kind === "user")) handoff = handoffOf(visible, JOINED, AS_NOW, who);
    const resumed = back && chat.items.has(back.seen) ? back : undefined;
    Object.assign(chat.meta, { session: resumed?.session ?? null, model: resumed?.model ?? null, effort: resumed?.effort ?? null, fork: null, handoff, others });
    appendMeta(chat.project, chat.meta.id, { agent: to, session: chat.meta.session, model: chat.meta.model, effort: chat.meta.effort, fork: null, handoff, others });
    return this.#add(chat, { kind: "switched", agent: to, from });
  }

  /** Asks the person during a turn; "no" when there is no turn, or when `signal` aborts first. */
  ask(chat: Chat, request: { title: string; detail?: string; always: boolean; group?: string; step?: ChatStep; publishes?: boolean }, signal?: AbortSignal): Promise<ChatAnswer> {
    if (request.group && chat.allowed.has(request.group)) return Promise.resolve("always");
    if (!chat.turn || signal?.aborted) return Promise.resolve("no");
    if (chat.meta.auto && !request.publishes) {
      chat.turn.progress(`Allowed in auto: ${request.title}`);
      return Promise.resolve("yes");
    }
    this.#flush(chat);
    const item = this.#add(chat, { kind: "confirm", title: request.title, always: request.always, ...(request.detail ? { detail: request.detail } : {}), ...(request.step ? { step: request.step } : {}) });
    this.#status(chat, "waiting");
    chat.turn.progress(`Waiting for a yes: ${request.title} (omg chat answer ${item.id} yes --chat ${chat.meta.id})`);
    if (request.group) chat.groups.set(item.id, request.group);
    if (request.publishes) chat.publishing.add(item.id);
    return new Promise<ChatAnswer>((resolve) => {
      chat.confirms.set(item.id, resolve);
      signal?.addEventListener("abort", () => chat.confirms.has(item.id) && this.#answer(chat, item.id, "no", resolve), { once: true });
    });
  }

  /** Stops the current turn; questions still open are answered no. */
  stop(chat: Chat): boolean {
    if (!chat.turn || !chat.agent) {
      if (!chat.preparing) return false;
      chat.stopPrepared = true;
      return true;
    }
    chat.turn.stopWanted = true;
    chat.agent.session.stop();
    this.#closeQuestions(chat);
    return true;
  }

  /** The agent's questions with choices, during a turn; undefined when there is no turn, or it ends first. */
  askQuestions(chat: Chat, questions: ChatQuestion[]): Promise<ChatQuestionAnswers | undefined> {
    if (!chat.turn) return Promise.resolve(undefined);
    this.#flush(chat);
    const item = this.#add(chat, { kind: "questions", questions });
    this.#status(chat, "waiting");
    chat.turn.progress(`Waiting for answers: ${oneLine(questions[0]!.question, 80)} (omg chat answer ${item.id} --answers '{…}' --chat ${chat.meta.id})`);
    return new Promise((resolve) => chat.questions.set(item.id, resolve));
  }

  /** Answers a questions item: every question, with its options' labels or (where it takes one) the person's own words. */
  answerQuestions(chat: Chat, id: string, answers: ChatQuestionAnswers | undefined): ChatItem {
    const item = chat.items.get(id);
    if (item?.kind !== "questions") throw new EngineError("not_found", `Chat ${chat.meta.id} has no questions ${id}.`);
    if (!chat.questions.has(id)) throw new EngineError("conflict", item.answers || item.skipped ? `Questions ${id} were already answered.` : `Questions ${id} are no longer waiting.`);
    if (answers) {
      const unknown = Object.keys(answers).find((key) => !item.questions.some((question) => question.id === key));
      if (unknown !== undefined) throw new EngineError("invalid_input", `Questions ${id} have no question ${unknown}; they are ${item.questions.map((question) => question.id).join(", ")}.`);
      for (const question of item.questions) {
        const given = (answers[question.id] ?? []).map((answer) => answer.trim()).filter(Boolean);
        if (!given.length) throw new EngineError("invalid_input", `Answer question ${question.id}: ${question.question}`);
        if (given.length > 1 && !question.multiple) throw new EngineError("invalid_input", `Question ${question.id} takes one answer.`);
        const own = given.filter((answer) => !question.options.some((option) => option.label === answer));
        if (own.length > (question.other ? 1 : 0)) throw new EngineError("invalid_input", `Question ${question.id}'s answers are ${question.options.map((option) => option.label).join(", ")}${question.other ? ", or one of your own" : ""}.`);
        answers[question.id] = given;
      }
    }
    return this.#answerQuestions(chat, id, answers);
  }

  #answerQuestions(chat: Chat, id: string, answers: ChatQuestionAnswers | undefined): ChatItem {
    const resolve = chat.questions.get(id)!;
    chat.questions.delete(id);
    const item = this.#change(chat, id, (item) => ({ ...item, ...(answers ? { answers } : { skipped: true }) }) as ChatItem);
    if (chat.turn && chat.confirms.size === 0 && chat.questions.size === 0) this.#status(chat, "working");
    resolve(answers);
    return item;
  }

  /** The turn ended or stopped: questions still open are answered no, and questions with choices skipped. */
  #closeQuestions(chat: Chat): void {
    for (const [id, answer] of chat.confirms) this.#answer(chat, id, "no", answer);
    for (const id of chat.questions.keys()) this.#answerQuestions(chat, id, undefined);
  }

  answer(chat: Chat, id: string, answer: ChatAnswer): ChatItem {
    const item = chat.items.get(id);
    if (item?.kind !== "confirm") throw new EngineError("not_found", `Chat ${chat.meta.id} has no question ${id}.`);
    const resolve = chat.confirms.get(id);
    if (!resolve) throw new EngineError("conflict", item.answer ? `Question ${id} was already answered ${item.answer}.` : `Question ${id} is no longer waiting.`);
    if (answer === "always" && !item.always) throw new EngineError("invalid_input", `Question ${id} can't be always allowed; answer yes or no.`);
    return this.#answer(chat, id, answer, resolve);
  }

  /** Before the engine cancels its jobs (the turns and queued messages among them). */
  closing(): void {
    // Said in the chat, so a reply cut short reads as cut short, and messages that were waiting aren't lost silently.
    for (const chat of this.#chats.values()) {
      if (!chat.turn && !chat.queue.length) continue;
      this.#flush(chat);
      const waiting = chat.queue.map((each) => `"${oneLine(each.text, TITLE_LENGTH)}"`);
      const text = [chat.turn ? "OhMyGame closed during this reply; send again to carry on." : "", waiting.length ? `Not sent before OhMyGame closed: ${waiting.join(", ")}.` : ""];
      this.#add(chat, { kind: "note", text: text.filter(Boolean).join(" ") });
      chat.closing = true;
    }
  }

  async close(): Promise<void> {
    this.#unwatch();
    this.#awake.set(false);
    await Promise.allSettled([...this.#chats.values()].map((chat) => this.#closeAgent(chat)));
  }

  /**
   * Before the project's folder moves: not while a turn is running; otherwise its idle agents stop and its chats are
   * forgotten here, to be read again from wherever the project is next.
   */
  async release(project: string): Promise<string | undefined> {
    const held = [...this.#chats.values()].filter((chat) => chat.project === project);
    if (held.some((chat) => chat.turn || chat.handoff || chat.queue.length)) return "an agent is working in it; stop its chat first";
    await Promise.allSettled(held.map((chat) => this.#closeAgent(chat)));
    for (const chat of held) this.#chats.delete(key(project, chat.meta.id));
    return undefined;
  }

  #answer(chat: Chat, id: string, answer: ChatAnswer, resolve: (answer: ChatAnswer) => void): ChatItem {
    chat.confirms.delete(id);
    chat.publishing.delete(id);
    const group = chat.groups.get(id);
    chat.groups.delete(id);
    const item = this.#change(chat, id, (item) => ({ ...item, answer }) as ChatItem);
    if (chat.turn && chat.confirms.size === 0 && chat.questions.size === 0) this.#status(chat, "working");
    resolve(answer);
    // "Always" also answers the same entry's other open questions: an agent often starts several at once.
    if (answer === "always" && group) {
      chat.allowed.add(group);
      for (const [other, entry] of chat.groups) if (entry === group && chat.confirms.has(other)) this.#answer(chat, other, "always", chat.confirms.get(other)!);
    }
    return item;
  }

  #ensureAgent(chat: Chat): { session: DriverSession; ids: Map<string, string> } {
    if (chat.agent) return chat.agent;
    const driver = this.#drivers[chat.meta.agent];
    if (!driver) throw new EngineError("unavailable", `This chat's agent, ${chat.meta.agent}, can't be used here.`);
    if (!this.installed(chat.meta.agent)) throw this.#notInstalled(chat.meta.agent);
    const ids = new Map<string, string>();
    const handle = { session: undefined as unknown as DriverSession, ids };
    // Reports from a process that has since been replaced are dropped. Drivers may report while starting.
    const live = () => chat.agent === handle;
    chat.agent = handle;
    chat.restart = false;
    const ours = (item: string) => ids.get(item) ?? ids.set(item, String(chat.items.size + 1)).get(item)!;
    let session: DriverSession;
    try {
      session = driver.start(
      {
        cwd: chat.project,
        ...(chat.meta.fork ? { fork: chat.meta.fork } : chat.meta.session ? { resume: chat.meta.session } : {}),
        ...(chat.meta.model ? { model: chat.meta.model } : {}),
        env: { OMG_HOME: this.#context.home, OMG_CHAT: chat.meta.id, ...agentPath() },
        skills: { folders: sessionSkills(this.#context.home, chat.project), staging: stagingFolder(this.#context.home, chat.meta.id) },
        mcp: mcpServers(this.#context.home).forAgents(),
        ...(this.#ownInstructions() ? { instructions: this.#ownInstructions() } : {}),
      },
      {
        session: (id) => {
          if (!live() || (chat.meta.session === id && !chat.meta.fork)) return;
          // A fork is made once: from here on the chat resumes the new session.
          chat.meta.session = id;
          chat.meta.fork = null;
          try {
            appendMeta(chat.project, chat.meta.id, { session: id, fork: null });
          } catch (cause) {
            this.#context.log(`chat ${chat.meta.id}: session not written: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        },
        mark: (mark) => {
          if (live() && chat.turn) chat.turn.mark = mark;
        },
        limits: (limits) => this.#reportLimits(chat.meta.agent, limits, false),
        text: (item, delta) => {
          if (!live()) return;
          const id = ours(item);
          if (!chat.open.has(id)) {
            this.#flush(chat);
            chat.open.set(id, "");
            this.#publishItem(chat, this.#remember(chat, { id, at: now(), kind: "agent", text: "" }));
          }
          const before = chat.open.get(id)!;
          const text = before + delta;
          chat.open.set(id, text);
          this.#context.publish("chat.delta", { chat: chat.meta.id, project: chat.project, item: id, offset: before.length, text: delta } satisfies ChatDeltaEvent);
          chat.turn?.progress(oneLine(text.split("\n").filter(Boolean).at(-1) ?? "", 80));
        },
        plan: (item, text) => {
          if (!live() || !text.trim()) return;
          this.#flush(chat);
          const id = ours(item);
          this.#save(chat, { id, at: chat.items.get(id)?.at ?? now(), kind: "plan", text });
          chat.turn?.progress("Proposed a plan");
        },
        tool: (item, title, status, detail, step) => {
          if (!live()) return;
          this.#flush(chat);
          const id = ours(item);
          const changed: ChatItem = { id, at: chat.items.get(id)?.at ?? now(), kind: "tool", title, status, ...(detail ? { detail } : {}), ...(step ? { step } : {}) };
          this.#save(chat, changed);
          chat.turn?.progress(title);
        },
        confirm: (request) => (live() ? this.ask(chat, request) : Promise.resolve("no")),
        questions: (questions) => (live() ? this.askQuestions(chat, questions) : Promise.resolve(undefined)),
        ended: (outcome) => {
          if (!live()) return;
          this.#flush(chat);
          this.#closeQuestions(chat);
          if (outcome.stopped && !chat.closing) this.#add(chat, { kind: "note", text: "Stopped." });
          if (outcome.error) this.#add(chat, { kind: "note", text: outcome.error });
          // Known at once, not at the next minute's asking: the composer says how to sign in.
          if (outcome.signedOut) this.#signedIn.set(chat.meta.agent, { at: Date.now(), value: false });
          if (outcome.usage) this.#add(chat, { kind: "usage", usage: outcome.usage, ...(chat.meta.model ? { model: chat.meta.model } : {}) });
          if (chat.turn?.user && chat.turn.mark && chat.meta.session) this.#point(chat, { item: chat.turn.user, session: chat.meta.session, mark: chat.turn.mark });
          // Let go before the turn ends, so a queued message starts the agent again with the new key.
          if (chat.restart) this.#letGo(chat);
          else this.#status(chat, "idle");
          chat.turn?.done(outcome.error);
          if (chat.agent) this.#idleLater(chat);
        },
        exited: (error) => {
          if (!live()) return;
          this.#flush(chat);
          chat.agent = undefined;
          this.#closeQuestions(chat);
          if (error) this.#add(chat, { kind: "note", text: error });
          clearTimeout(chat.idle);
          this.#status(chat, "off");
          chat.turn?.done(error ?? "The agent stopped.");
        },
      },
      );
    } catch (cause) {
      chat.agent = undefined;
      throw cause;
    }
    handle.session = session;
    this.#status(chat, "idle");
    this.#idleLater(chat);
    return chat.agent;
  }

  #idleLater(chat: Chat): void {
    clearTimeout(chat.idle);
    chat.idle = setTimeout(() => void this.#closeAgent(chat), this.#idleMs);
    chat.idle.unref();
  }

  /** Lets the agent's process go after a turn that has ended: the next message starts a new one. */
  #letGo(chat: Chat): void {
    const agent = chat.agent;
    chat.agent = undefined;
    chat.restart = false;
    clearTimeout(chat.idle);
    this.#status(chat, "off");
    if (agent) void agent.session.close().catch((cause: unknown) => this.#context.log(`chat ${chat.meta.id}: ${cause instanceof Error ? cause.message : String(cause)}`));
  }

  async #closeAgent(chat: Chat): Promise<void> {
    clearTimeout(chat.idle);
    const agent = chat.agent;
    if (!agent) return;
    if (chat.turn) this.stop(chat);
    this.#flush(chat);
    chat.agent = undefined;
    chat.turn?.done("The agent was stopped.");
    this.#status(chat, "off");
    await agent.session.close().catch((cause: unknown) => this.#context.log(`chat ${chat.meta.id}: ${cause instanceof Error ? cause.message : String(cause)}`));
    // Its copies of the Skills go with it; the next start makes them again. Not when a message has started the next
    // process meanwhile (a restart for changed settings): the folder is that one's now.
    if (!chat.agent) rmSync(stagingFolder(this.#context.home, chat.meta.id), { recursive: true, force: true });
  }

  /** Saves the agent's replies still being written, so the record has them before anything after them. */
  #flush(chat: Chat): void {
    for (const [id, text] of chat.open) {
      const item = chat.items.get(id);
      if (item) this.#save(chat, { ...item, text } as ChatItem);
    }
    chat.open.clear();
  }

  #add(chat: Chat, item: DistributiveOmit<ChatItem, "id" | "at">, strict = false): ChatItem {
    const full = { ...item, id: String(chat.items.size + 1), at: now() } as ChatItem;
    this.#save(chat, full, strict);
    return full;
  }

  #change(chat: Chat, id: string, change: (item: ChatItem) => ChatItem): ChatItem {
    const item = change(chat.items.get(id)!);
    this.#save(chat, item);
    return item;
  }

  #remember(chat: Chat, item: ChatItem): ChatItem {
    chat.items.set(item.id, item);
    chat.turn?.items.set(item.id, item);
    chat.updatedAt = item.at;
    this.#context.activity();
    return item;
  }

  /**
   * Keeps an item and writes it to the chat's file. When the file can't be written, strict throws (the person's
   * message: it isn't sent); otherwise the agent's work goes on and shows, and a note says once a turn that it isn't
   * kept, so a failed write never leaves the chat busy.
   */
  #save(chat: Chat, item: ChatItem, strict = false): void {
    try {
      appendItem(chat.project, chat.meta.id, item);
    } catch (cause) {
      if (strict) throw cause;
      this.#context.log(`chat ${chat.meta.id}: not written: ${cause instanceof Error ? cause.message : String(cause)}`);
      this.#publishItem(chat, this.#remember(chat, item));
      if (chat.turn && !chat.turn.unsaved) {
        chat.turn.unsaved = true;
        const why = fileProblem(cause) ?? `Can't write this chat: ${cause instanceof Error ? cause.message : String(cause)}`;
        this.#publishItem(chat, this.#remember(chat, { id: String(chat.items.size + 1), at: now(), kind: "note", text: `${why} This reply isn't kept.` }));
      }
      return;
    }
    this.#publishItem(chat, this.#remember(chat, item));
  }

  #publishItem(chat: Chat, item: ChatItem): void {
    this.#context.publish("chat.item", { chat: chat.meta.id, project: chat.project, item } satisfies ChatItemEvent);
  }

  #status(chat: Chat, status: ChatStatus): void {
    if (chat.status === status) return;
    chat.status = status;
    this.#awake.set([...this.#chats.values()].some((each) => each.status === "working"));
    this.#context.publish("chat.status", { chat: chat.meta.id, project: chat.project, status } satisfies ChatStatusEvent);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The ids of the items a later `rewound` item folds: kept to read, no longer the conversation. */
export function foldedItems(items: Iterable<ChatItem>): Set<string> {
  const list = [...items];
  const folded = new Set<string>();
  for (const rewound of list) {
    if (rewound.kind !== "rewound") continue;
    for (const each of list) if (Number(each.id) >= Number(rewound.from) && Number(each.id) < Number(rewound.id)) folded.add(each.id);
  }
  return folded;
}

/** How a session that starts again from an earlier point is told the conversation before it. */
const WENT_BACK = "This chat went back to an earlier point, and you start it again without its conversation";
const JOINED = "Another agent had this chat until now, and you join it without its conversation";
const AS_NOW = "The project's files are as that conversation left them.";
const BACK = "You're back in this chat after another agent worked in it; your session has what was said before you left";
const AS_THEN = "The project's files are as they were at that point.";

/** The folder of the omg that started the engine (`OMG_CLI`) first on the agent's PATH, so its `omg` reaches this engine. */
function agentPath(): { PATH?: string } {
  const cli = process.env.OMG_CLI;
  return cli ? { PATH: [path.dirname(cli), process.env.PATH].filter(Boolean).join(path.delimiter) } : {};
}

const key = (project: string, id: string) => `${project}\0${id}`;
const now = () => new Date().toISOString();
const oneLine = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

/** `2026-12-04 21:51` in this computer's time zone. */
function localTime(iso: string): string {
  const date = new Date(iso);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Nodes named one by one in the agent's note; the rest are counted, as OhMyGame's app does. */
const NAMED_NODES = 25;

/**
 * What the agent is told about the canvas board the person has open and the nodes selected on it, and what the chat
 * shows. Undefined for a board the canvas doesn't have (removed meanwhile): the message goes without it.
 */
async function canvasContext(root: string, board: string, selected: string[]): Promise<Pick<Outgoing, "context" | "canvas"> | undefined> {
  const listed = (await readIndex(root).catch(() => undefined))?.boards.find((option) => option.id === board);
  if (!listed) return undefined;
  const nodes = new Map((await readBoard(root, board).catch(() => undefined))?.nodes.map((node) => [String(node.id), node]) ?? []);
  const chosen = selected.filter((id) => nodes.has(id));
  const named = chosen.slice(0, NAMED_NODES).map((id) => {
    const node = nodes.get(id)!;
    const title = typeof node.title === "string" && node.title ? ` "${oneLine(node.title, 80)}"` : "";
    return `${id}${title} (${String(node.type)})`;
  });
  const more = chosen.length > NAMED_NODES ? `, and ${chosen.length - NAMED_NODES} more` : "";
  const nodesNote = chosen.length ? `, with ${chosen.length === 1 ? "this node" : `these ${chosen.length} nodes`} selected: ${named.join(", ")}${more}. The selection shows what the message is about; it doesn't limit the work` : "";
  return {
    context: `\n\n(The person has canvas board "${listed.name}" (${board}) open${nodesNote}. canvas_read (\`omg canvas read --board ${board}\`) reads it.)`,
    canvas: { name: listed.name, selected: chosen.length },
  };
}

/**
 * The game's main design document, told when it is new to the agent or has changed since (renamed, rewritten or another
 * chosen), not every turn: the agent reads it when the work needs it.
 */
async function designContext(chat: Chat): Promise<string> {
  const index = await readIndex(chat.project).catch(() => undefined);
  const id = index ? mainDocument(index) : undefined;
  const document = id ? index!.documents.find((each) => each.id === id) : undefined;
  const markdown = id ? await readDocument(chat.project, id) : undefined;
  const now = document && markdown !== undefined ? `${document.id}:${document.title}:${createHash("sha256").update(markdown).digest("hex")}` : "";
  const before = chat.designTold;
  if (now === (before ?? "")) return "";
  chat.designTold = now;
  if (!now) return "\n\n(This project has no main game design document now.)";
  const told = before ? "changed since you were last told; " : "";
  return `\n\n(The game's main design document is "${oneLine(document!.title, 80)}", canvas/documents/${document!.id}.md (${told}\`omg canvas documents --main\` reads it). Follow it where the work touches the game's design.)`;
}

/** A copy of a canvas document the person sent with the message, as it was when sent. */
async function documentContext(root: string, id: string): Promise<{ context: string; title: string }> {
  const index = await readIndex(root).catch(() => undefined);
  const document = index?.documents.find((each) => each.id === id);
  const markdown = document ? await readDocument(root, id) : undefined;
  if (!document || markdown === undefined) throw new EngineError("not_found", `There is no document ${id}.`, { next: "omg canvas documents" });
  const title = oneLine(document.title, 80);
  return {
    title,
    context: `\n\n(The person sent the canvas document "${title}" (canvas/documents/${id}.md) with this message; here it is as it was when sent. Their request comes first; leave the document as it is unless they want it changed, and read the file again before editing it.\n\n${markdown.length > MAX_DOCUMENT_CONTEXT ? `${markdown.slice(0, MAX_DOCUMENT_CONTEXT)}\n\n… (cut short; the file has the rest)` : markdown})`,
  };
}
const MAX_DOCUMENT_CONTEXT = 100_000;

/** "Later [l1a2b3c] at 2026-12-06 03:00: Continue…", or missed. */
function describeLater(item: ChatLater): string {
  return `Later [${item.id}] ${item.missed ? "missed, was due" : "at"} ${localTime(item.at)}${item.afterLimit ? " (when the usage limit resets)" : ""}: ${oneLine(item.text, TITLE_LENGTH)}`;
}

function queuedOf({ id, text, images, files, at }: ChatQueued): ChatQueued {
  return { id, text, ...(images ? { images } : {}), ...(files ? { files } : {}), at };
}

function summaryOf(project: string, meta: ChatMeta, updatedAt: string): ChatSummary {
  const { id, agent, model, effort, title, createdAt, archived, auto } = meta;
  return { id, project, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), title, createdAt, updatedAt, status: "off", ...(auto ? { auto: true as const } : {}), ...(archived ? { archivedAt: archived } : {}) };
}

/** An element picked in the game preview, as the preview's bridge describes it (OhMyGame's preview pick). */
const PickedElement = Type.Object({
  tag: Type.String({ pattern: "^[a-z][a-z0-9-]{0,40}$" }),
  text: Type.Optional(Type.String({ maxLength: 120, description: "Its label: aria-label, alt, title or text" })),
  selector: Type.String({ minLength: 1, maxLength: 500, description: "A CSS path to it" }),
  box: Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() }, { description: "Where it is in the page, in CSS pixels" }),
  page: Type.String({ minLength: 1, maxLength: 2000, description: "The page's path in the project" }),
});
const MAX_ELEMENTS = 6;

/**
 * What the agent is told when the person asks for a chat to be saved as a Skill (OhMyGame's skill request). The agent
 * writes it in the project; the Skills page or `omg skill move` makes it every project's.
 */
/** With SAVE_SKILL when the Skill is the style of the selected canvas pictures, as OhMyGame's "Save as style Skill". */
const SAVE_STYLE = `\n\n(This Skill is the art style of the pictures selected on the canvas, so agents can make new pictures in the same style: read the picture files (\`omg canvas read --nodes\` gives their paths) and describe the style exactly: the palette as hex values, line and outline, shading and lighting, proportions, texture, perspective, detail or pixel density, and what to avoid. Copy the pictures into the Skill's folder as style references and tell agents to pass them as reference pictures when generating. Add the prompts and models that made them if .ohmygame/assets.json records them.)`;
const SAVE_SKILL = `\n\n(Save what this chat worked out as a Skill, so an agent can do it the same way next time: a folder .agents/skills/<name>/ in the project, where <name> is lowercase letters, digits and hyphens, at most 64. It holds SKILL.md, starting with front matter: name: <name>, and description: one or two sentences, under 300 characters, on what it does and when to use it (agents read every Skill's description on every turn, the rest only when they use it); then the steps, rules and values that made it work, in plain Markdown, written for an agent. Put files it needs (palettes, reference pictures, scripts) beside SKILL.md in that folder and refer to them by relative path. No keys, secrets or absolute paths. If a Skill there is about the same thing, update it instead. When done, say the Skill's name.)`;

/** Each of the project's own Skills by folder name, with its SKILL.md, to tell which a turn wrote. */
function projectSkillFiles(project: string): Map<string, string> {
  const root = path.join(project, PROJECT_SKILLS);
  const found = new Map<string, string>();
  for (const name of readdirSafe(root)) {
    try {
      found.set(name, readFileSync(path.join(root, name, "SKILL.md"), "utf8"));
    } catch {
      // Not a Skill (yet).
    }
  }
  return found;
}

const readdirSafe = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** What the agent is told about elements picked in the game, and how the chat names them (`<button> "Start"`). */
export function elementContext(elements: Static<typeof PickedElement>[]): Pick<Outgoing, "context" | "elements"> {
  const label = (element: Static<typeof PickedElement>) => `<${element.tag}>${element.text?.trim() ? ` "${element.text.trim()}"` : ""}`;
  const lines = elements.map((element) => `- ${label(element)} on page ${element.page}; CSS path: ${element.selector}; box in page pixels: x ${Math.round(element.box.x)}, y ${Math.round(element.box.y)}, ${Math.round(element.box.width)}×${Math.round(element.box.height)}`);
  const one = elements.length === 1;
  return {
    context: `\n\n(The person picked ${one ? "this element" : "these elements"} in the game preview:\n${lines.join("\n")}\nFind ${one ? "it" : "them"} in the project's source from the text, classes and structure; elements a script creates have no markup of their own.)`,
    elements: elements.map(label),
  };
}

/**
 * Which agent each item of a chat came in with, by its id: the agent before the chat's first switch (its first
 * agent), then the one each `switched` item names. `current` is the chat's agent, for a chat that never switched.
 */
export function speakers(items: Iterable<ChatItem>, current: string): (id: string) => string {
  const list = [...items];
  const switches = list.filter((item): item is ChatItem & { kind: "switched" } => item.kind === "switched");
  const first = switches[0]?.from ?? current;
  return (id) => switches.findLast((each) => Number(each.id) <= Number(id))?.agent ?? first;
}

/** A chat as text: what people and agents read. `agent`: the title of the agent that said the item. */
export function describeItem(item: ChatItem, agent: string, titleOf: (name: string) => string = (name) => name): string {
  switch (item.kind) {
    case "user":
      // Numbered, as `omg chat edit` and `branch` take it.
      return `You [${item.id}]: ${item.text}${item.images?.length ? ` [${item.images.length === 1 ? "a picture" : `${item.images.length} pictures`}: ${item.images.join(", ")}]` : ""}${item.files?.length ? ` [${item.files.length === 1 ? "a file" : `${item.files.length} files`}: ${item.files.join(", ")}]` : ""}${item.canvas ? ` [board "${item.canvas.name}"${item.canvas.selected ? `, ${item.canvas.selected} selected` : ""}]` : ""}${item.elements?.length ? ` [picked in the game: ${item.elements.join(", ")}]` : ""}${item.document ? ` [document "${item.document}"]` : ""}${item.skill ? (item.style ? " [save the style as a Skill]" : " [save as a Skill]") : ""}${item.plan ? " [plan mode]" : ""}`;
    case "agent":
      return `${agent}: ${item.text}`;
    case "tool":
      return `  · ${item.title}${item.status === "running" ? " (running)" : item.status === "failed" ? " (failed)" : ""}`;
    case "confirm":
      return `  ? [${item.id}] ${item.title}${item.detail ? ` (${item.detail})` : ""}: ${item.answer ?? "waiting"}`;
    case "questions":
      return item.questions
        .map((question) => {
          const choices = question.options.map((option) => option.label).join(" / ");
          const answer = item.skipped ? "skipped" : item.answers ? (item.answers[question.id] ?? []).join(", ") : "waiting";
          return `  ? [${item.id}${item.questions.length > 1 ? ` ${question.id}` : ""}] ${question.question}${choices ? ` (${choices}${question.other ? " / your own" : ""}${question.multiple ? "; several" : ""})` : ""}: ${answer}`;
        })
        .join("\n");
    case "plan":
      return `${agent}'s plan:\n${item.text.split("\n").map((line) => `  | ${line}`).join("\n")}`;
    case "note":
      return `  — ${item.text}`;
    case "changes": {
      const shown = item.files.slice(0, 5).map((file) => `${file.change === "added" ? "+" : file.change === "removed" ? "-" : "~"}${file.path}`);
      const state = item.undone ? (item.kept ? `; undone, ${item.kept} kept` : "; undone") : item.kept ? `; ${item.kept} kept` : "";
      return `  ~ [${item.id}] ${item.count === 1 ? "1 file" : `${item.count} files`} changed: ${shown.join(", ")}${item.count > 5 ? `, and ${item.count - 5} more` : ""}${state}`;
    }
    case "usage":
      return `  # ${describeUsage(item.usage)}`;
    case "rewound":
      return `  ↺ Went back to before [${item.from}] and ${item.edited ? "sent the message changed" : "sent it again"}; what came after is folded above`;
    case "switched":
      return `  ⇄ ${titleOf(item.agent)} from here on (was ${titleOf(item.from)})`;
    case "skill":
      return `  * ${item.updated ? "Updated" : "Saved"} the Skill ${item.name} in .agents/skills (omg skill move ${item.name} --to global for every project)`;
  }
}

/** 950, 12.3k, 1.2M. */
const tokens = (count: number) => (count < 1000 ? String(count) : count < 1_000_000 ? `${Number((count / 1000).toFixed(1))}k` : `${Number((count / 1_000_000).toFixed(1))}M`);

/** "152.3k tokens in (140k from cache), 1.2k out; $0.04 at API prices". */
export function describeUsage(usage: ChatUsage): string {
  const read = usage.input + usage.cacheRead + usage.cacheWrite;
  return `${tokens(read)} tokens in${usage.cacheRead ? ` (${tokens(usage.cacheRead)} from cache)` : ""}, ${tokens(usage.output)} out${usage.costUsd ? `; $${usage.costUsd < 0.01 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(2)} at API prices` : ""}`;
}

/** What a chat's turns spent together, by what their agents reported; undefined when none reported. */
export function chatUsage(items: Iterable<ChatItem>): (ChatUsage & { turns: number }) | undefined {
  let total: (ChatUsage & { turns: number }) | undefined;
  for (const item of items) {
    if (item.kind !== "usage") continue;
    total ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
    total.input += item.usage.input;
    total.output += item.usage.output;
    total.cacheRead += item.usage.cacheRead;
    total.cacheWrite += item.usage.cacheWrite;
    if (item.usage.costUsd) total.costUsd = (total.costUsd ?? 0) + item.usage.costUsd;
    total.turns++;
  }
  return total;
}

/**
 * Keeps the pictures sent with a message in the chat's folder, `.ohmygame/chats/<id>/files/`: a `data:` URL (from
 * a browser) or a file (from `omg chat send --images`, relative to `cwd`). Returns where they are now.
 */
async function savePictures(project: string, chat: string, cwd: string, images: string[]): Promise<string[]> {
  if (images.length > MAX_IMAGES) throw new EngineError("invalid_input", `A message takes at most ${MAX_IMAGES} pictures.`);
  const folder = path.join(project, CHATS_FOLDER, chat, "files");
  const saved: string[] = [];
  for (const [index, image] of images.entries()) {
    let bytes: Buffer;
    let extension: string;
    const url = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(image);
    if (url) {
      bytes = Buffer.from(url[2]!, "base64");
      extension = url[1] === "image/jpeg" ? ".jpg" : `.${url[1]!.slice(6)}`;
    } else if (image.startsWith("data:")) throw new EngineError("invalid_input", "A picture must be PNG, JPEG, WebP or GIF.");
    else {
      const file = path.resolve(cwd, image);
      extension = path.extname(file).toLowerCase();
      if (!IMAGE_TYPES[extension]) throw new EngineError("invalid_input", `${image} isn't a PNG, JPEG, WebP or GIF picture.`);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) throw new EngineError("invalid_input", `There is no picture at ${image}.`);
      if (info.size > MAX_IMAGE_BYTES) throw new EngineError("invalid_input", `${image} is larger than 5 MB; send a smaller picture.`);
      bytes = await readFile(file);
    }
    if (bytes.length > MAX_IMAGE_BYTES) throw new EngineError("invalid_input", "A picture is larger than 5 MB; send a smaller one.");
    await mkdir(folder, { recursive: true });
    const target = path.join(folder, `${Date.now().toString(36)}-${index + 1}${extension}`);
    await writeFile(target, bytes);
    saved.push(target);
  }
  return saved;
}

/** "5-hour", "weekly": what a window covers, from its length; a bucket other than the agent's own is named. */
function limitWindow(limit: AgentLimit, agent: string): string {
  const minutes = limit.windowMinutes ?? 0;
  const window = minutes <= 0 ? "limit" : minutes === 7 * 24 * 60 ? "weekly" : minutes === 24 * 60 ? "daily" : minutes % (24 * 60) === 0 ? `${minutes / (24 * 60)}-day` : minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
  const bucket = limit.id.split("/")[0] ?? "";
  return bucket && bucket !== agent ? `${bucket} ${window}` : window;
}

/** "5-hour 12% used (resets in 2h 27m)": a window whose reset has passed counts as empty. */
function describeLimit(limit: AgentLimit, agent: string, now: number): string {
  const reset = limit.resetsAt === undefined ? undefined : limit.resetsAt * 1000 - now;
  if (reset !== undefined && reset <= 0) return `${limitWindow(limit, agent)} 0% used (reset since)`;
  const minutes = reset === undefined ? 0 : Math.max(1, Math.ceil(reset / 60_000));
  const [days, hours, rest] = [Math.floor(minutes / (24 * 60)), Math.floor((minutes % (24 * 60)) / 60), minutes % 60];
  const time = days ? `${days}d ${hours}h` : hours ? `${hours}h ${rest}m` : `${rest}m`;
  return `${limitWindow(limit, agent)} ${Math.round(limit.usedPercent)}% used${reset === undefined ? "" : ` (resets in ${time})`}`;
}

/** A project-relative path with forward slashes, as items keep them. */
function relativeTo(project: string, file: string): string {
  return path.relative(project, file).split(path.sep).join("/");
}

/**
 * Keeps the other files sent with a message in the chat's folder, by their own names (`-2` added when taken): a page's
 * upload (in the engine's uploads, named by `names`) is moved there, any other file copied. A picture small enough
 * joins `pictures` instead while there is room, so the agent sees it. Returns where the rest are now.
 */
async function saveFiles(project: string, chat: string, cwd: string, home: string, given: string[], names: string[], pictures: string[]): Promise<string[]> {
  const uploads = path.join(home, UPLOADS);
  const found = await Promise.all(
    given.map(async (each, index) => {
      const source = path.resolve(cwd, each);
      const uploaded = path.dirname(source) === uploads;
      const name = path.basename(uploaded ? names[index] || source : source).replace(/[\\/:*?"<>|]/g, "_").replace(/\p{Cc}/gu, "_").replace(/^\.+/, "") || "file";
      const info = await stat(source).catch(() => undefined);
      if (info?.isDirectory()) throw new EngineError("invalid_input", `${each} is a folder; send the files in it, or a ZIP of it.`);
      if (!info?.isFile()) throw new EngineError("invalid_input", `There is no file ${uploaded ? name : each}.`);
      if (info.size > MAX_FILE_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_FILE_BYTES / 1024 ** 2} MB.`);
      return { source, uploaded, name, size: info.size };
    }),
  );
  const total = found.reduce((sum, each) => sum + each.size, 0);
  if (total > MAX_FILES_BYTES) throw new EngineError("invalid_input", `The files come to more than ${MAX_FILES_BYTES / 1024 ** 3} GB; send fewer at a time.`);
  const folder = path.join(project, CHATS_FOLDER, chat, "files");
  await mkdir(folder, { recursive: true });
  const saved: string[] = [];
  for (const file of found) {
    const extension = path.extname(file.name).toLowerCase();
    if (IMAGE_TYPES[extension] && file.size <= MAX_IMAGE_BYTES && pictures.length < MAX_IMAGES) {
      pictures.push(...(await savePictures(project, chat, cwd, [file.source])));
      if (file.uploaded) await rm(file.source, { force: true });
      continue;
    }
    const stem = file.name.slice(0, file.name.length - extension.length) || file.name;
    let target = path.join(folder, file.name);
    for (let count = 2; existsSync(target); count++) target = path.join(folder, `${stem}-${count}${extension}`);
    if (file.uploaded) await rename(file.source, target).catch(async () => {
      await copyFile(file.source, target);
      await rm(file.source, { force: true });
    });
    else await copyFile(file.source, target);
    saved.push(target);
  }
  return saved;
}

const beforeInput = Type.String({ pattern: "^([0-9]+d?|[0-9]{4}-[0-9]{2}-[0-9]{2})$", description: "A number of days ago (30 or 30d), or a date (2026-11-01, from its start on this computer's clock)" });

/** The time `before` names: that many days ago, or a date's midnight here; never later than now. */
export function cutoffOf(before: string, now = Date.now()): number {
  const days = /^([0-9]+)d?$/.exec(before);
  const time = days ? now - Number(days[1]) * DAY_MS : new Date(`${before}T00:00:00`).getTime();
  if (!Number.isFinite(time)) throw new EngineError("invalid_input", `${before} isn't a date.`);
  if (time > now) throw new EngineError("invalid_input", `${before} is in the future.`);
  return time;
}

function describeClear(clearing: { turns: number; bytes: number }): string {
  if (!clearing.turns && !clearing.bytes) return "nothing to clear.";
  if (!clearing.turns) return `no turn loses its undo; ${formatBytes(clearing.bytes)} of files no turn uses freed.`;
  return `${clearing.turns} turn${clearing.turns === 1 ? "" : "s"} can no longer be undone, ${formatBytes(clearing.bytes)} freed.`;
}

const chatInput = Type.Optional(Type.String({ pattern: "^[a-z0-9]+$", description: "Which chat; the project's latest by default (see `omg chat list`)" }));

export function chatModule(options: ChatOptions): EngineModule {
  return (context) => {
    const chats = new Chats(options, context);
    context.onRelease((root) => chats.release(root));
    const later = new Later(
      context.home,
      {
        due(item) {
          let chat: Chat | undefined;
          try {
            chat = chats.find(item.project, item.chat);
          } catch (cause) {
            return context.log(`scheduled message ${item.id} not sent: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
          if (!chat) return;
          // Waits in the queue when the agent is busy, as a message the person sends does.
          void chats.send(chat, { text: item.text }, () => {}, new AbortController().signal).catch((cause: unknown) => context.log(`scheduled message ${item.id}: ${cause instanceof Error ? cause.message : String(cause)}`));
        },
        changed(project, chat) {
          context.publish("chat.later", { chat, project, later: later.list(project, chat) } satisfies ChatLaterEvent);
        },
        activity: () => context.activity(),
        log: (message) => context.log(message),
      },
      options.laterTickMs,
    );
    later.start();
    // Whether Claude Code and Codex are signed in, known before the first chat picks its agent.
    for (const agent of chats.agents) void chats.signedIn(agent);
    // omg doctor: which agents are here, asked fresh as the chat page does.
    context.check(async () => {
      const agents = await Promise.all(Object.entries(chats.drivers).map(async ([id, driver]) => ({ id, driver, here: driver.installed?.() ?? true, signedIn: await chats.signedIn(id) })));
      const here = agents.filter((agent) => agent.here).map((agent) => agent.driver.title);
      const missing = agents.filter((agent) => !agent.here);
      // Signed out ones run only OhMyGame's models; said with how to sign in.
      const out = agents.filter((agent) => agent.here && agent.signedIn === false);
      const signIn = out.map((agent) => ({ label: agent.driver.title, command: agent.driver.install?.signIn ?? agent.id }));
      if (!here.length)
        return [{ name: "Agents", status: "fail", detail: "none is on this computer, so chats can't start", commands: missing.flatMap((agent) => (agent.driver.install ? [{ label: agent.driver.title, command: agent.driver.install.command }] : [])), code: "agents.none" }];
      // Pi alone, with no key for a language model: there, but no chat can start.
      const keyless = agents.filter((agent) => agent.here && agent.driver.providerKeys);
      const noKey = keyless.length > 0 && !piHasKey(context.home);
      if (keyless.length === here.length && noKey)
        return [{ name: "Agents", status: "fail", detail: `only ${here.join(", ")} is here, and it has no language model yet, so chats can't start`, fix: "Sign in to OhMyGame to use its models, or add a key in Settings → Providers.", commands: [{ command: "omg account login" }, { command: "omg provider key <provider> <key>" }], code: "agents.noKey", values: { found: here.join(", ") } }];
      // Every one either signed out or (Pi) without a key: no chat starts with the agent's own models.
      if (out.length && out.length + keyless.length === here.length && (noKey || !keyless.length)) {
        const names = out.map((agent) => agent.driver.title).join(", ");
        return [{ name: "Agents", status: "fail", detail: `${names} ${out.length > 1 ? "aren't" : "isn't"} signed in${keyless.length ? `, and ${keyless.map((agent) => agent.driver.title).join(", ")} has no language model yet` : ""}, so chats can't start`, fix: `Sign in to ${names} in a terminal, or sign in to OhMyGame to use its models.`, commands: [...signIn, { command: "omg account login" }], code: "agents.signedOut", values: { found: here.join(", "), signedOut: names } }];
      }
      if (out.length) {
        const names = out.map((agent) => agent.driver.title).join(", ");
        return [{ name: "Agents", status: "warn", detail: `${here.join(", ")}; ${names} ${out.length > 1 ? "aren't" : "isn't"} signed in`, fix: `Sign in to use ${out.length > 1 ? "them" : "it"} with ${out.length > 1 ? "their" : "its"} own models.`, commands: signIn, code: "agents.someSignedOut", values: { found: here.join(", "), signedOut: names } }];
      }
      const absent = missing.map((agent) => agent.driver.title).join(", ");
      const values: Record<string, string> = missing.length ? { found: here.join(", "), missing: absent } : { found: here.join(", ") };
      return [{ name: "Agents", status: "ok", detail: `${here.join(", ")}${missing.length ? ` (not installed: ${absent}; one is enough)` : ""}`, code: missing.length ? "agents.some" : "agents.all", values }];
    });
    const project = (cwd: string | undefined) => projectRoot(cwd ?? process.cwd());
    /**
     * What an installed agent still needs before its own models answer: signing in to its program (Claude Code,
     * Codex), or a key for a language model (Pi). OhMyGame's models need neither.
     */
    const needsOf = async (name: string): Promise<"signIn" | "key" | undefined> => {
      if (!chats.installed(name)) return undefined;
      if (chats.drivers[name]?.providerKeys) return piHasKey(context.home) ? undefined : "key";
      return (await chats.signedIn(name)) === false ? "signIn" : undefined;
    };
    // Paid and public calls an agent makes from a chat wait for the person there. A paid one can be allowed for
    // the rest of the chat (H9: three images were three questions); publishing asks every time.
    context.askInChat(async (request) => {
      const known = chats.find(await project(request.cwd), request.chat);
      if (!known) return false;
      const paid = request.entry.risk === "paid";
      const answer = await chats.ask(known, { title: request.title, ...(request.detail ? { detail: request.detail } : {}), always: paid, ...(paid ? { group: request.entry.name } : {}), publishes: request.entry.risk === "public" }, request.signal);
      return answer !== "no";
    });
    const named = async (cwd: string | undefined, id: string | undefined) => {
      const root = await project(cwd);
      const chat = chats.find(root, id);
      if (!chat) throw new EngineError("not_found", "This project has no chats yet.", { next: 'omg chat send "<message>"' });
      return chat;
    };
    const agentInput = Type.Optional(Type.String({ description: `Which agent: ${chats.agents.join(", ") || "none yet"}; the first installed one by default` }));
    const titleOf = (agent: string) => chats.drivers[agent]?.title ?? agent;
    const modelInput = Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The agent's model, by its id (see `omg chat models`); kept for the chat's later messages" }));

    context.catalog.register(
      defineEntry({
        name: "usage_stats",
        command: ["chat", "usage"],
        agents: false,
        summary: "Show the tokens agents used in chats on this computer, by model and project",
        description:
          'Adds up what each turn\'s agent reported in the chats of every project on the projects list: the last --days days (0 for all), the models and projects that used the most, and the agents\' time. --json has every day\'s rows for the whole history, by project, agent and model ("" for the agent\'s default); --time-zone sets which day a turn falls on, this computer\'s by default. The API-price figure is the agent\'s own; a subscription isn\'t charged it.',
        risk: "read",
        scope: "global",
        input: Type.Object({
          days: Type.Integer({ minimum: 0, maximum: 3660, default: 30, description: "How many days back the summary covers, today included; 0 for all" }),
          timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "An IANA time zone, such as Asia/Shanghai" })),
        }),
        async run(input) {
          let today: string;
          try {
            today = dayIn(input.timeZone)(new Date());
          } catch {
            throw new EngineError("invalid_input", `${input.timeZone} isn't a time zone.`);
          }
          const projects = (await ProjectRegistry.for(context.home).list()).filter((project) => !project.missing);
          const rows = usageRows(
            projects.map((project) => project.root),
            input.timeZone,
          );
          const names = Object.fromEntries(projects.map((project) => [project.root, project.name]));
          const agents = Object.fromEntries(Object.entries(chats.drivers).map(([id, driver]) => [id, driver.title]));
          return { text: describeUsageRows(rows, input.days, today, names, agents), data: { rows, today, projects: projects.map((project) => ({ root: project.root, name: project.name })), agents } };
        },
      }),
      defineEntry({
        name: "chats",
        command: ["chat", "list"],
        agents: false,
        summary: "List this project's chats with coding agents",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ archived: Type.Optional(Type.Boolean({ description: "List the archived chats instead" })) }),
        async run(input, call) {
          const list = chats.list(await project(call.cwd), input.archived ?? false);
          const text = list.length
            ? list.map((chat) => `${chat.id}  ${chat.agent.padEnd(8)}  ${chat.status.padEnd(7)}  ${localTime(chat.updatedAt)}  ${chat.title || "(no messages)"}`).join("\n")
            : input.archived
              ? "No archived chats."
              : 'No chats yet. Start one with omg chat send "<message>".';
          const needs = await Promise.all(chats.agents.map((name) => needsOf(name)));
          // The default once every agent has said whether it is signed in: one asked later may change it.
          const chosen = chats.defaultAgent;
          const agents = chats.agents.map((name, index) => {
            const install: AgentInstall | undefined = chats.drivers[name]?.install;
            const need = needs[index];
            return { name, title: titleOf(name), installed: chats.installed(name), default: name === chosen, ...(install ? { install } : {}), ...(chats.drivers[name]?.steers ? { steers: true } : {}), ...(chats.drivers[name]?.plans ? { plans: true } : {}), ...(need ? { needs: need } : {}) };
          });
          const missing = agents.filter((agent) => !agent.installed);
          const notes = !missing.length ? "" : missing.length === agents.length ? `\n\nNo coding agent is installed. ${missing.flatMap((agent) => (agent.install ? [`${agent.title}: ${agent.install.command}`] : [])).join("; ")}.` : "";
          return { text: text + notes, data: { chats: list, agents } };
        },
      }),
      defineEntry({
        name: "agents",
        command: ["chat", "agents"],
        agents: false,
        summary: "List the coding agents chats can use: installed or not, their versions, and which one new chats use",
        description: "New chats use the chat.agent setting's agent while it is installed (`omg config set chat.agent codex`), else the first one installed. One not installed comes with its official install command.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run() {
          const found = await Promise.all(
            chats.agents.map(async (name) => {
              const driver = chats.drivers[name];
              const installed = chats.installed(name);
              const version = installed ? await driver?.version?.().catch(() => undefined) : undefined;
              const needs = await needsOf(name);
              return { name, title: titleOf(name), installed, ...(version ? { version } : {}), ...(driver?.install ? { install: driver.install } : {}), ...(needs ? { needs } : {}) };
            }),
          );
          // The default once every agent has said whether it is signed in: one asked later may change it.
          const chosen = chats.defaultAgent;
          const agents = found.map((agent) => ({ ...agent, default: agent.name === chosen }));
          const width = Math.max(0, ...agents.map((agent) => agent.name.length));
          const needed = (agent: (typeof agents)[number]) => (agent.needs === "signIn" ? `  not signed in${agent.install ? `: ${agent.install.signIn}` : ""}` : agent.needs === "key" ? "  no language model yet: omg account login, or omg provider key <provider> <key>" : "");
          const text = agents
            .map((agent) => `${agent.name.padEnd(width)}  ${agent.title}${agent.installed ? `${agent.version ? `  ${agent.version}` : ""}${agent.default ? "  (new chats)" : ""}${needed(agent)}` : `  not installed${agent.install ? `: ${agent.install.command}` : ""}`}`)
            .join("\n");
          return { text: text || "No agents.", data: { agents, setting: context.config.get("chat.agent").value ?? null } };
        },
      }),
      defineEntry({
        name: "chat_models",
        command: ["chat", "models"],
        agents: false,
        summary: "List the models a chat's agent offers",
        description: "Asks the agent's own program (no model request, so no cost). Pass one to `omg chat start --model` or `omg chat send --model`, and one of its effort levels to `omg chat send --effort`.",
        risk: "read",
        scope: "global",
        experimental: true,
        input: Type.Object({ agent: agentInput }),
        async run(input) {
          const agent = input.agent ?? chats.defaultAgent ?? "";
          let models: ChatModel[];
          try {
            models = await chats.models(agent);
          } catch (cause) {
            if (cause instanceof EngineError) throw cause;
            throw new EngineError("unavailable", cause instanceof Error ? cause.message : String(cause));
          }
          const text = models.length ? models.map((model) => `${model.id.padEnd(16)}  ${model.title}${model.default ? " (default)" : ""}${model.description ? `: ${model.description}` : ""}${model.efforts ? ` · effort ${model.efforts.map((level) => (level === model.defaultEffort ? `${level} (default)` : level)).join(", ")}` : ""}`).join("\n") : `${titleOf(agent)} lists no models.`;
          return { text, data: { agent, models } };
        },
      }),
      defineEntry({
        name: "chat_limits",
        command: ["chat", "limits"],
        agents: false,
        summary: "Show how much of the agents' subscription limits is used",
        description: "Claude Code's and Codex's 5-hour and weekly windows on the person's subscription: asked from the agent's own program (no model request) at most once a minute, else as its last turn reported them. An agent signed in with an API key has none.",
        risk: "read",
        scope: "global",
        experimental: true,
        input: Type.Object({ agent: Type.Optional(Type.String({ minLength: 1, description: "One agent (see `omg chat agents`); all that are installed when absent" })) }),
        async run(input) {
          const names = input.agent ? [input.agent] : chats.agents.filter((name) => chats.installed(name));
          const now = Date.now();
          const agents = await Promise.all(
            names.map(async (agent) => {
              try {
                return { agent, title: titleOf(agent), ...(await chats.limits(agent)) };
              } catch (cause) {
                if (input.agent) throw cause;
                return { agent, title: titleOf(agent), limits: [] };
              }
            }),
          );
          const width = Math.max(0, ...agents.map((each) => each.title.length));
          const text = agents
            .filter((each) => input.agent || each.limits.length)
            .map((each) => `${each.title.padEnd(width)}  ${each.limits.length ? each.limits.map((limit) => describeLimit(limit, each.agent, now)).join(" · ") : "no subscription limits"}`)
            .join("\n");
          return { text: text || "No agent has subscription limits.", data: { agents } };
        },
      }),
      defineEntry({
        name: "chat_commands",
        command: ["chat", "commands"],
        agents: false,
        summary: "List the / commands a chat's agent runs in this project",
        description: "Its Skills, the person's own commands and the built-in ones that work in a chat, asked from the agent's own program (no model request). A message that starts with `/<name>` runs one.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ agent: agentInput }),
        async run(input, call) {
          const agent = input.agent ?? chats.defaultAgent ?? "";
          let commands: ChatCommand[];
          try {
            commands = await chats.commands(agent, await project(call.cwd));
          } catch (cause) {
            if (cause instanceof EngineError) throw cause;
            throw new EngineError("unavailable", cause instanceof Error ? cause.message : String(cause));
          }
          const width = Math.max(0, ...commands.map((command) => command.name.length + 1));
          const text = commands.length ? commands.map((command) => `${`/${command.name}`.padEnd(width)}  ${oneLine(command.description ?? "", 100)}`.trimEnd()).join("\n") : `${titleOf(agent)} has no / commands here.`;
          return { text, data: { agent, commands } };
        },
      }),
      defineEntry({
        name: "chat_start",
        command: ["chat", "start"],
        agents: false,
        summary: "Start a chat with a coding agent in this project",
        description: "Makes a chat and starts its agent, ready for the first message. Chats are kept in .ohmygame/chats/ in the project.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ agent: agentInput, model: modelInput }),
        async run(input, call) {
          const chat = chats.start(await project(call.cwd), input.agent, "", input.model);
          return { text: `Started chat ${chat.meta.id} with ${titleOf(chat.meta.agent)}.`, data: chat.summary() };
        },
      }),
      defineEntry({
        name: "chat_send",
        command: ["chat", "send"],
        agents: false,
        summary: "Send a message to a chat's agent and wait for its reply",
        description:
          "Sends the message to the chat (the project's latest, or a new one with --agent when there is none) and waits until the agent's turn ends. With --chat and another --agent, the chat moves to that agent from this message on: each agent keeps its own session in the chat, and one coming back is told what happened since it left. While the agent is busy the message waits in the chat's queue and goes when the turns before it end (`omg chat unqueue`, `omg chat send-now`). Its reply, tool calls and questions are also events (chat.item, chat.delta) for every frontend. When the agent asks for a yes, answer with `omg chat answer`. Cancelling the job stops the turn.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["text"],
        input: Type.Object({
          text: Type.String({ minLength: 1, description: "The message" }),
          images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_IMAGES, description: "Pictures to send with it: files, or data: URLs (PNG, JPEG, WebP, GIF; up to 5 MB each)" })),
          files: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_FILES, description: "Other files to send with it (documents, ZIPs, sounds…, up to 500 MB each and 1 GB in all): copied into the chat's folder, and the agent told where; a small picture among them is sent as a picture" })),
          names: Type.Optional(Type.Array(Type.String({ maxLength: 255 }), { maxItems: MAX_FILES, description: "The files' own names, in the same order, for ones a page uploaded (PUT /v1/uploads)" })),
          chat: chatInput,
          agent: agentInput,
          model: modelInput,
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The canvas board the person has open: the agent is told which it is" })),
          nodes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 500, description: "The nodes selected on that board, which the message is about" })),
          elements: Type.Optional(Type.Array(PickedElement, { maxItems: MAX_ELEMENTS, description: "Elements the person picked in the game preview, which the message is about" })),
          skill: Type.Optional(Type.Boolean({ description: "Save what the chat worked out as a Skill in the project's .agents/skills; the reply lists the Skills written" })),
          style: Type.Optional(Type.Boolean({ description: "With --skill and --nodes: the Skill keeps the art style of the selected pictures" })),
          document: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "A canvas document (see `omg canvas documents`) to send a copy of with the message" })),
          plan: Type.Optional(Type.Boolean({ description: "Plan mode (Claude Code and Codex): the agent reads and plans, changes nothing, and proposes a plan; send again without it to have the plan carried out" })),
          effort: Type.Optional(Type.String({ pattern: "^[a-z]{1,20}$", description: "How hard the model thinks: one of its levels (see `omg chat models`), or `default` for the agent's own; kept for the chat's later messages until the model changes" })),
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          const found = input.chat === undefined && input.agent !== undefined ? undefined : chats.find(root, input.chat);
          const named = input.agent ?? found?.meta.agent ?? chats.defaultAgent;
          // Another agent for this chat: its models and levels are its own, from where the chat left it if it had it.
          const switching = found && input.agent && input.agent !== found.meta.agent ? input.agent : undefined;
          if (input.plan && !(named && chats.drivers[named]?.plans)) throw new EngineError("invalid_input", `${named ? titleOf(named) : "This agent"} has no plan mode; Claude Code and Codex do.`);
          if (named && input.effort && input.effort !== "default") {
            // Checked against the model's own levels when the agent lists them; when it can't, the agent itself says.
            const model = input.model ?? (switching ? found?.meta.others?.[switching]?.model : found?.meta.model) ?? undefined;
            const offered = (await Promise.resolve(named).then((agent) => chats.models(agent)).catch((): ChatModel[] => [])).find((each) => (model ? each.id === model : each.default));
            if (offered && !offered.efforts?.includes(input.effort))
              throw new EngineError("invalid_input", offered.efforts ? `${offered.title} thinks at ${offered.efforts.join(", ")}, or "default"; not ${input.effort}.` : `${offered.title} has no effort levels to choose from.`, { next: "omg chat models" });
          }
          const chat = found ?? chats.start(root, input.agent, "", input.model);
          const prepare = async (): Promise<Outgoing> => {
            const images = input.images?.length ? await savePictures(root, chat.meta.id, call.cwd ?? root, input.images) : [];
            const files = input.files?.length ? await saveFiles(root, chat.meta.id, call.cwd ?? root, call.home, input.files, input.names ?? [], images) : [];
            const canvas = input.board ? await canvasContext(root, input.board, input.nodes ?? []) : undefined;
            const picked = input.elements?.length ? elementContext(input.elements) : undefined;
            if (input.style && !(input.skill && input.nodes?.length)) throw new EngineError("invalid_input", "--style goes with --skill and the pictures' --nodes.");
            const sent = input.document ? await documentContext(root, input.document) : undefined;
            const context = (await designContext(chat)) + (sent?.context ?? "") + (canvas?.context ?? "") + (picked?.context ?? "") + (input.skill ? SAVE_SKILL + (input.style ? SAVE_STYLE : "") : "");
            const outgoing: Outgoing = { text: input.text, ...(switching ? { agent: switching } : {}), images, ...(files.length ? { files } : {}), ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), ...(context ? { context } : {}), ...(canvas ? { canvas: canvas.canvas } : {}), ...(picked ? { elements: picked.elements } : {}), ...(input.skill ? { skill: true } : {}), ...(input.style ? { style: true } : {}), ...(sent ? { document: sent.title } : {}), ...(input.plan ? { plan: true } : {}) };
            return outgoing;
          };
          const turn = await chats.prepareAndSend(chat, prepare, (message) => call.progress(message), call.signal);
          const agent = titleOf(chat.meta.agent);
          const said = turn.items.filter((item) => item.kind !== "user").map((item) => describeItem(item, agent, titleOf));
          const text = said.length ? said.join("\n") : `${agent} said nothing.`;
          if (turn.error && !turn.items.some((item) => item.kind === "agent")) throw new EngineError("failed", turn.error, { next: `omg chat show --chat ${chat.meta.id}` });
          return { text, data: { chat: chat.summary(), items: turn.items } };
        },
      }),
      defineEntry({
        name: "chat_edit",
        command: ["chat", "edit"],
        agents: false,
        summary: "Go back to one of your messages in a chat and send it again, changed or as it was",
        description:
          "Everything after the message is folded (still there to read) and the files later turns changed are put back, as `omg chat undo` does: a file edited since is a conflict, and nothing goes until you choose --conflicts keep or overwrite. The agent carries on from just before the message in its own session (Pi, Claude Code and Codex can), else in a new one told what was said. Waits for the reply as `omg chat send` does.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["item", "text"],
        input: Type.Object({
          item: Type.String({ pattern: "^[0-9]+$", description: "Your message's number, as `omg chat show` lists it" }),
          text: Type.Optional(Type.String({ minLength: 1, description: "The message as it should be now; sent again as it was when absent" })),
          conflicts: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("overwrite")], { description: "For files changed since a turn: keep them as they are, or overwrite them" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const turn = await chats.edit(chat, input.item, input.text, input.conflicts, (message) => call.progress(message), call.signal);
          const agent = titleOf(chat.meta.agent);
          const said = turn.items.filter((item) => item.kind !== "user").map((item) => describeItem(item, agent, titleOf));
          if (turn.error && !turn.items.some((item) => item.kind === "agent")) throw new EngineError("failed", turn.error, { next: `omg chat show --chat ${chat.meta.id}` });
          return { text: said.length ? said.join("\n") : `${agent} said nothing.`, data: { chat: chat.summary(), items: turn.items } };
        },
      }),
      defineEntry({
        name: "chat_branch",
        command: ["chat", "branch"],
        agents: false,
        summary: "Start a new chat from a chat's conversation up to the end of one turn",
        description: "The new chat has the messages through the turn the item is in (the latest turn by default) and its agent carries on from there; this chat and the project's files stay as they are.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["item"],
        input: Type.Object({
          item: Type.Optional(Type.String({ pattern: "^[0-9]+$", description: "Any item of the turn to branch after, as `omg chat show` lists it" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const folded = foldedItems(chat.items.values());
          const item = input.item ?? [...chat.items.values()].findLast((each) => !folded.has(each.id))?.id ?? "1";
          const branched = chats.branch(chat, item);
          return { text: `Started chat ${branched.meta.id}: ${branched.meta.title}`, data: { chat: branched.summary() } };
        },
      }),
      defineEntry({
        name: "chat_later",
        command: ["chat", "later"],
        agents: false,
        summary: "Send a message to a chat later: at a time, or once the agent's usage limit resets",
        description:
          "when: 30m, 2h, 1d (a plain number is hours) or 02:30 (its next time on this computer's clock), or limit: once the usage limit the agent reported resets. The engine keeps running while messages wait. One that comes due while the engine is stopped isn't sent by itself: `omg chat show` lists it as missed, to send or take out (`omg chat unschedule`). Without text it says to continue where it left off.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["when", "text"],
        input: Type.Object({
          when: Type.String({ minLength: 1, maxLength: 20, description: "30m, 2h, 1d, 02:30, or limit" }),
          text: Type.Optional(Type.String({ minLength: 1, description: "The message; to continue where it left off by default" })),
          chat: chatInput,
          agent: agentInput,
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          const chat = (input.chat === undefined && input.agent !== undefined ? undefined : chats.find(root, input.chat)) ?? chats.start(root, input.agent);
          const { at, afterLimit } = laterTime(input.when, Date.now(), () => chats.limitAt(chat.meta.agent));
          const item = later.add(chat.project, chat.meta.id, input.text?.trim() || CONTINUE, at, afterLimit);
          return { text: `${describeLater(item)} (omg chat unschedule ${item.id} takes it out)`, data: { later: item, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_unschedule",
        command: ["chat", "unschedule"],
        agents: false,
        summary: "Take out a message set to go later",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({ id: Type.String({ pattern: "^l[0-9a-f]+$", description: "The scheduled message, as `omg chat show` lists it (l…)" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const gone = later.remove(chat.project, chat.meta.id, input.id);
          return { text: `Took out ${gone.id}: ${oneLine(gone.text, TITLE_LENGTH)}`, data: { later: gone } };
        },
      }),
      defineEntry({
        name: "chat_unqueue",
        command: ["chat", "unqueue"],
        agents: false,
        summary: "Take a queued message out before it is sent",
        description: "A message sent while the agent is busy waits in the chat's queue (`omg chat show` lists it as [q1]) and goes when the turn ends. Taken out, it isn't sent; its `omg chat send` ends.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({ id: Type.String({ pattern: "^q[0-9]+$", description: "The queued message, as `omg chat show` lists it (q1)" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const gone = chats.unqueue(chat, input.id);
          return { text: `Took ${gone.id} out of the queue: ${oneLine(gone.text, TITLE_LENGTH)}`, data: { queued: gone, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_send_now",
        command: ["chat", "send-now"],
        agents: false,
        summary: "Send a queued message now: into the agent's turn when it can take one (Pi), else stop the turn and send it next",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({ id: Type.String({ pattern: "^q[0-9]+$", description: "The queued message, as `omg chat show` lists it (q1)" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const { queued: moved, steered } = await chats.sendNow(chat, input.id);
          return { text: steered ? `Sent ${moved.id} into the turn: the agent reads it after its current step.` : `Stopping the turn; ${moved.id} goes next.`, data: { queued: moved, steered, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_auto",
        command: ["chat", "auto"],
        agents: false,
        summary: "Turn auto on or off: the chat answers its agent's questions and spending yes by itself; publishing still asks",
        description: "In auto, what the agent asks to do (run a command, change files) and the OhMyGame tools it runs that spend go ahead without a question; open questions are answered yes when it turns on. Sharing and publishing still ask. New chats start as the chat.auto setting says.",
        risk: "write",
        scope: "project",
        positional: ["state"],
        input: Type.Object({ state: Type.Union([Type.Literal("on"), Type.Literal("off")], { description: "on or off" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          chats.setAuto(chat, input.state === "on");
          return { text: input.state === "on" ? `Chat ${chat.meta.id} is in auto: its agent's questions and spending are answered yes; publishing still asks.` : `Chat ${chat.meta.id} asks again.`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_rename",
        command: ["chat", "rename"],
        agents: false,
        summary: "Rename a chat",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["title"],
        input: Type.Object({ title: Type.String({ minLength: 1, maxLength: 200, description: `The chat's new name (up to ${TITLE_LENGTH} characters are kept)` }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          chats.rename(chat, input.title);
          return { text: `Renamed chat ${chat.meta.id}: ${chat.meta.title}`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_archive",
        command: ["chat", "archive"],
        agents: false,
        summary: "Archive a chat: out of the list, its agent closed; or bring one back",
        description: "The record stays in .ohmygame/chats/ (`omg chat list --archived` lists them). Sending a message to an archived chat brings it back too. Not while its agent works.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput, restore: Type.Optional(Type.Boolean({ description: "Bring the archived chat back instead" })) }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          await chats.archive(chat, !input.restore);
          return { text: input.restore ? `Brought back chat ${chat.meta.id}: ${chat.meta.title || "(no messages)"}` : `Archived chat ${chat.meta.id}: ${chat.meta.title || "(no messages)"} (omg chat archive --restore --chat ${chat.meta.id} brings it back)`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_delete",
        command: ["chat", "delete"],
        agents: false,
        summary: "Delete an archived chat for good",
        description: "Its record in .ohmygame/chats/ and its scheduled messages go; the project's files and the agent's own session files (Claude Code's, Codex's, Pi's) stay. Only an archived chat: `omg chat archive` first.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: Type.String({ pattern: "^[a-z0-9]+$", description: "Which archived chat (see `omg chat list --archived`)" }) }),
        async preview(input, call) {
          const chat = await named(call.cwd, input.chat);
          if (!chat.meta.archived) throw new EngineError("conflict", "Only an archived chat can be deleted; archive it first.", { next: `omg chat archive --chat ${chat.meta.id}` });
          return { text: `Delete chat ${chat.meta.id} for good: ${chat.meta.title || "(no messages)"}, ${chat.items.size} items. It can't be brought back.`, data: { chat: chat.summary() } };
        },
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          await chats.delete(chat);
          later.drop(chat.project, chat.meta.id);
          return { text: `Deleted chat ${chat.meta.id}.`, data: { deleted: chat.meta.id } };
        },
      }),
      defineEntry({
        name: "chat_instructions",
        command: ["chat", "instructions"],
        agents: false,
        summary: "Show what OhMyGame tells a chat's agent: its instructions, yours, and the Skills and MCP servers it gets",
        description: "The agent's own system prompt isn't included: Claude Code, Codex and Pi keep it themselves. Your instructions for every agent are the chat.instructions setting.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const shown = chats.instructions(chat);
          const text = [
            `OhMyGame's instructions for ${shown.agent}:\n${shown.instructions ?? "(none)"}`,
            `Yours (chat.instructions):\n${shown.own ?? "(none)"}`,
            `Skills: ${shown.skills.join(", ") || "none"}`,
            `MCP servers: ${shown.mcp.join(", ") || "none"}`,
          ].join("\n\n");
          return { text, data: shown };
        },
      }),
      defineEntry({
        name: "chat_stop",
        command: ["chat", "stop"],
        agents: false,
        summary: "Stop what a chat's agent is doing",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const stopped = chats.stop(chat);
          return { text: stopped ? `Stopping chat ${chat.meta.id}.` : `Chat ${chat.meta.id} wasn't doing anything.`, data: { stopped, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_answer",
        command: ["chat", "answer"],
        agents: false,
        summary: "Answer a chat agent's question: yes, always or no, or its questions with choices",
        description:
          "A yes-or-no question (`?` in `omg chat show`) takes yes, always (don't ask again for this) or no. Questions with choices take --answers, a JSON object from each question's id (as `omg chat show` lists them; 0 when there is one) to a list of its options' labels, or the person's own words where the question takes them, e.g. --answers '{\"0\":[\"Pixel art\"]}'; or --skip to tell the agent they weren't answered.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["question", "answer"],
        input: Type.Object({
          question: Type.String({ pattern: "^[0-9]+$", description: "The question's number, as `omg chat show` lists it" }),
          answer: Type.Optional(Type.Union([Type.Literal("yes"), Type.Literal("always"), Type.Literal("no")], { description: "For a yes-or-no question: yes, always (don't ask again for this), or no" })),
          answers: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String({ maxLength: 4000 }), { maxItems: 20 }), { description: "For questions with choices: each question's id to the labels picked or the person's own words" })),
          skip: Type.Boolean({ default: false, description: "For questions with choices: skip them" }),
          chat: chatInput,
        }),
        async run(input, call) {
          if (call.chat) throw new EngineError("unauthorized", "Only the person answers questions in a chat; an agent in one can't.");
          const chat = await named(call.cwd, input.chat);
          if (chat.items.get(input.question)?.kind === "questions") {
            if (input.answer || (input.answers ? input.skip : !input.skip)) throw new EngineError("invalid_input", `${input.question} is questions with choices: give --answers or --skip.`);
            const item = chats.answerQuestions(chat, input.question, input.skip ? undefined : { ...input.answers });
            return { text: input.skip ? "Skipped the questions." : "Answered the questions.", data: { item } };
          }
          if (!input.answer) throw new EngineError("invalid_input", "Answer yes, always or no.");
          const item = chats.answer(chat, input.question, input.answer);
          return { text: `Answered ${input.answer}: ${item.kind === "confirm" ? item.title : ""}`, data: { item } };
        },
      }),
      ...(["undo", "redo"] as const).map((direction) =>
        defineEntry({
          name: `chat_${direction}`,
          command: ["chat", direction],
          agents: false,
          summary: direction === "undo" ? "Put back the project files a chat turn changed" : "Put a turn's file changes back after undoing them",
          description:
            direction === "undo"
              ? "Each turn that changed files ends with a changes item (`omg chat show` lists it as ~ [<id>]). Undo puts those files back as they were before the turn. A file changed again since is a conflict: nothing changes until you choose --conflicts keep (leave those files) or overwrite."
              : "Puts the files of a turn undone with `omg chat undo` back as the turn left them. Files changed since the undo are conflicts, as for undo.",
          risk: "write",
          scope: "project",
          experimental: true,
          positional: ["item"],
          input: Type.Object({
            item: Type.String({ pattern: "^[0-9]+$", description: "The changes item's number, as `omg chat show` lists it" }),
            conflicts: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("overwrite")], { description: "For files changed since: keep them as they are, or overwrite them" })),
            chat: chatInput,
          }),
          async run(input, call) {
            const chat = await named(call.cwd, input.chat);
            const { item, changed, kept } = await chats.undo(chat, input.item, direction, input.conflicts);
            const done = direction === "undo" ? "Put back" : "Redid";
            const text = [
              changed.length ? `${done} ${changed.length === 1 ? "1 file" : `${changed.length} files`}: ${changed.join(", ")}` : "Nothing to change: the files are already that way.",
              ...(kept.length ? [`Kept as they are: ${kept.join(", ")}`] : []),
            ].join("\n");
            return { text, data: { item, changed, kept } };
          },
        }),
      ),
      defineEntry({
        name: "file_history",
        command: ["file", "history"],
        agents: false,
        summary: "Show the project's file history: the turns whose file changes can be undone, and the disk they take",
        description: "Every chat turn that changed files is kept so it can be undone, until you clear that time's history (`omg file history-clear`) or the files.historyDays setting clears it. With --before, also what clearing would take.",
        risk: "read",
        scope: "project",
        input: Type.Object({ before: Type.Optional(beforeInput) }),
        async run(input, call) {
          const root = await project(call.cwd);
          const cutoff = input.before === undefined ? undefined : cutoffOf(input.before);
          const kept = await history(root, cutoff);
          const lines = [kept.turns ? `${kept.turns} turn${kept.turns === 1 ? "" : "s"} kept, ${formatBytes(kept.bytes)}, since ${localTime(kept.oldest!)}` : `No turns kept${kept.bytes ? ` (${formatBytes(kept.bytes)} of files no turn uses)` : ""}.`];
          if (kept.clearable && cutoff !== undefined) lines.push(`Clearing before ${localTime(new Date(cutoff).toISOString())}: ${describeClear(kept.clearable)}`);
          return { text: lines.join("\n"), data: kept };
        },
      }),
      defineEntry({
        name: "file_history_clear",
        command: ["file", "history-clear"],
        agents: false,
        summary: "Clear the project's file history from before a time: those turns can no longer be undone",
        description: "Your files and chats stay as they are. Not while an agent works in the project.",
        risk: "write",
        scope: "project",
        positional: ["before"],
        input: Type.Object({ before: beforeInput }),
        async preview(input, call) {
          const cutoff = cutoffOf(input.before);
          const { clearable } = await history(await project(call.cwd), cutoff);
          return { text: `Clear the file history from before ${localTime(new Date(cutoff).toISOString())}: ${describeClear(clearable!)} This can't be undone.`, data: { before: new Date(cutoff).toISOString(), ...clearable } };
        },
        async run(input, call) {
          const cutoff = cutoffOf(input.before);
          const cleared = await chats.clearHistory(await project(call.cwd), cutoff);
          return { text: `Cleared the file history: ${describeClear(cleared)}`, data: { before: new Date(cutoff).toISOString(), ...cleared } };
        },
      }),
      defineEntry({
        name: "chat_diff",
        command: ["chat", "diff"],
        agents: false,
        summary: "Show what a chat turn changed in the project's files, line by line",
        description:
          "The turn's changes item (`omg chat show` lists it as ~ [<id>]; the chat's latest by default), as a unified diff of each file or of the one named, from the contents kept when the turn ran: what the turn did, not what the files are now. A binary file, or one over 1 MB, is told in sizes only; past 2,000 lines a file's diff is cut short.",
        risk: "read",
        scope: "project",
        experimental: true,
        positional: ["item", "file"],
        input: Type.Object({
          item: Type.Optional(Type.String({ pattern: "^[0-9]+$", description: "The changes item's number; the chat's latest by default" })),
          file: Type.Optional(Type.String({ minLength: 1, description: "Only this file, as the changes item names it" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const item = input.item ? chat.items.get(input.item) : [...chat.items.values()].findLast((each) => each.kind === "changes");
          if (item?.kind !== "changes")
            throw new EngineError("not_found", input.item ? `Chat ${chat.meta.id} has no file changes ${input.item}; \`omg chat show\` lists them.` : `Chat ${chat.meta.id} hasn't changed any files yet.`);
          const files = await checkpointDiff(chat.project, item.checkpoint, input.file);
          const size = (bytes: number | undefined) => (bytes === undefined ? "nothing" : bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);
          const describe = (file: FileDiff) => {
            if (file.binary || file.large) return `${file.binary ? "Binary file" : "Large file"} ${file.path} ${file.change}: ${size(file.bytes.before)} → ${size(file.bytes.after)}`;
            if (!file.hunks?.length) return `${file.path} ${file.change}: ${file.bytes.before === 0 || file.bytes.after === 0 ? "empty" : "only line endings differ"}`;
            return unified(file.path, file.change, file.hunks) + (file.clipped ? `\n… cut short: ${file.added} lines added and ${file.removed} removed in all` : "");
          };
          const head = `Changes [${item.id}]: ${files.reduce((total, file) => total + file.added, 0)} lines added, ${files.reduce((total, file) => total + file.removed, 0)} removed in ${files.length === 1 ? "1 file" : `${files.length} files`}${item.undone ? " (undone since)" : ""}`;
          return { text: [head, ...files.map(describe)].join("\n\n"), data: { item: item.id, files } };
        },
      }),
      defineEntry({
        name: "chat_show",
        command: ["chat", "show"],
        agents: false,
        summary: "Show a chat: messages, tool calls and questions",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const agent = titleOf(chat.meta.agent);
          const said = speakers(chat.items.values(), chat.meta.agent);
          const items = [...chat.items.values()].map((item) => (item.kind === "agent" && chat.open.has(item.id) ? { ...item, text: chat.open.get(item.id)! } : item));
          const head = `Chat ${chat.meta.id} with ${agent} (${chat.status})${chat.meta.title ? `: ${chat.meta.title}` : ""}`;
          // What a chat went back from is left out of the text; `data.items` has it, `data.folded` says which.
          const folded = foldedItems(items);
          const usage = chatUsage(items);
          const queued = chat.queue.map((waiting) => `Queued [${waiting.id}]: ${oneLine(waiting.text, TITLE_LENGTH)}`);
          const scheduled = later.list(chat.project, chat.meta.id);
          const foot = [...queued, ...scheduled.map(describeLater), ...(usage ? [`Used ${describeUsage(usage)}, over ${usage.turns} turn${usage.turns === 1 ? "" : "s"} that reported it.`] : [])];
          return { text: [head, ...items.filter((item) => !folded.has(item.id)).map((item) => describeItem(item, titleOf(said(item.id)), titleOf)), ...foot].join("\n"), data: { chat: chat.summary(), items, folded: [...folded], later: scheduled, ...(usage ? { usage } : {}) } };
        },
      }),
    );
    return {
      closing: () => chats.closing(),
      stop: () => {
        later.stop();
        return chats.close();
      },
    };
  };
}
