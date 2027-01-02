// Chats with coding agents: the engine drives an agent's own program (driver.ts) for a project and puts what it
// says and does on the event stream, so the web UI, a phone and `omg chat` all follow the same chat and any of them
// can answer the agent's questions. One agent process per chat, started when the chat is, stopped after a while
// with nothing to do; the next message resumes the agent's own session.
import { isOwnModel, readRelaySnapshot, recentRelayErrors, relayCatalogFor, relayModel } from "../gateway/module.ts";
import { OHMYGAME_PROVIDER, readDisabledProviders, readHiddenModels } from "../providers/custom.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { canSteerMessage, DEFAULT_CHAT_PERMISSION, queuedEffectiveOverrides, UNTITLED_PROJECT, type ChatAnswer, type ChatChangedEvent, type ChatDelegateRef, type ChatDelivery, type ChatErrorDiagnostics, type ChatHelperEvent, type ChatHelperMeta, type ChatHelperProgress, type ChatHelperStep, type ChatImmediateDelivery, type ChatQuestion, type ChatQuestionAnswers, type ChatCommand, type ChatItem, type ChatItemEvent, type ChatModel, type ChatPermissionMode, type ChatQueued, type ChatQueueEvent, type ChatStatus, type ChatStatusEvent, type ChatStep, type ChatSummary, type ChatUsage, type ChatDeltaEvent, type ChatFinishedEvent, type JobState, type ProjectChangedEvent } from "@omg/protocol";
import { EngineError, fileProblem } from "../core/errors.ts";
import { normalizeProxyUrl, proxyInUse } from "../core/network.ts";
import { abortError, inheritedPath, refreshUserPath } from "../core/process.ts";
import type { ModuleContext } from "../core/module.ts";
import { disabledProviderOwners, providerKeys } from "../providers/module.ts";
import { KeepAwake } from "../core/keep-awake.ts";
import { expandTilde, isWithinPath, relativePath, samePath, shownPath } from "../core/relative.ts";
import { mcpServers } from "../mcp/module.ts";
import { chosenPluginSync, chosenSkillSync, chosenTitle, PROJECT_FILE, projectFileText } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { activeProjectPlugins, builtinSkill, parseFrontMatter, PROJECT_SKILLS, readSkill, sessionSkills, studioSkillFolders } from "../skills/library.ts";
import { stagingFolder } from "../skills/module.ts";
import { applyCheckpoint, checkpointDiff, clearHistory, diff, forgetProjectHashes, pruneUnreferencedObjects, saveCheckpoint, snapshot, type Snapshot, type SnapshotResult } from "./checkpoints.ts";
import { invalidatePluginAgents } from "./agents.ts";
import { type AgentDriver, type AgentLimit, type DriverSession, type DriverSink, isSlashControlCommand } from "./driver.ts";
import { LIMIT_MARGIN_MS } from "./later.ts";
import { appendItem, appendMeta, appendTurn, chatExists, createChat, deleteChat, extractDiagnosticsFromText, forgetProjectChats, handoffOf, listChatIds, MAX_LOADED_CHATS, readChat, readChatSummaryById, redactDiagnosticText, sanitizeDiagnostics, type AgentStay, type ChatMeta, type TurnPoint } from "./store.ts";
import { addProjectPermission, clearProjectPermissions, mcpToolName, permissionOf, readProjectPermissions } from "./permissions.ts";
import { TITLE_LENGTH, foldedItems, oneLine, speakers } from "./describe.ts";
import { stripThinking, ThinkingStripper } from "./thinking.ts";
import type { PluginSnapshot } from "../plugins/inventory.ts";
import { wordsIn } from "../plugins/manifest.ts";
import { pluginAuthoringInstructions, pluginStudioDigest, syncPluginSkill } from "../plugins/plugin-skill.ts";

/** Context notice delivered to the agent on the turn after an explicit user stop (never shown as visible user text). */
export const INTERRUPTED_NOTICE = "[Note: The previous turn was stopped before finishing.]";
/** Coalescing interval for ephemeral `chat.helper` SSE progress updates per helper tool item. */
const HELPER_PROGRESS_THROTTLE_MS = 250;
/** Maximum delegation nesting depth: orchestrators may delegate workers (depth 1), workers cannot delegate further. */
const MAX_DELEGATE_DEPTH = 1;
/** Maximum concurrent active (admitting, working, or waiting) delegated workers per parent chat. */
const MAX_ACTIVE_DELEGATES = 8;
/** Maximum final reply characters returned from a completed delegated worker job. */
const DELEGATE_REPLY_LIMIT = 8_000;
/** Recent inner tool steps streamed to a parent chat's delegated helper row. */
const MAX_DELEGATE_RECENT_STEPS = 5;

const PERMISSION_RANK: Record<ChatPermissionMode, number> = { ask: 0, "accept-edits": 1, auto: 2, bypass: 3 };

function minPermission(a: ChatPermissionMode, b: ChatPermissionMode): ChatPermissionMode {
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

export interface DelegateRequest {
  project: string;
  text: string;
  agent?: string;
  model?: string;
  effort?: string;
  speed?: string;
  child?: string;
  title?: string;
}

export interface DelegateDispatch {
  chat: string;
  project: string;
  projectName: string;
  agent: string;
  model?: string;
  effort?: string;
  jobId: string;
  itemId: string;
  status: "working";
}

export interface ListedDelegate {
  chat: string;
  project: string;
  projectName: string;
  agent: string;
  model?: string;
  effort?: string;
  title: string;
  status: ChatStatus;
  outcome?: ChatHelperMeta["outcome"];
  jobId?: string;
  waiting?: string;
  updatedAt: string;
}

interface HelperProgressBucket {
  progress: Map<string, ChatHelperProgress>;
  timers: Map<string, NodeJS.Timeout>;
  lastSent: Map<string, number>;
  pending: Map<string, ChatHelperProgress | null>;
}

function createHelperProgressBucket(): HelperProgressBucket {
  return { progress: new Map(), timers: new Map(), lastSent: new Map(), pending: new Map() };
}

interface ActiveDelegation {
  jobId: string;
  parentProject: string;
  parentChatId: string;
  parentItemId: string;
  childProject: string;
  childChatId: string;
  steps: number;
  recent: { id: string; entry: ChatHelperStep }[];
  settled: boolean;
}

export const SKILL_LAB_PANEL = "ohmygame/skill-lab";
export const SKILL_LAB_BASELINE_PANEL = "ohmygame/skill-lab-baseline";

/** True when a chat runs inside a Skill Studio's clean-room Sandbox Lab. */
export function isSkillLabPanel(panel: string | undefined): panel is typeof SKILL_LAB_PANEL | typeof SKILL_LAB_BASELINE_PANEL {
  return panel === SKILL_LAB_PANEL || panel === SKILL_LAB_BASELINE_PANEL;
}

/** Ensures `<studio>/sandbox/ohmygame.json` exists (`{ "sandbox": true }`) so sandbox runs can use `omg gen`/`play`/`preview` without polluting the project list. */
function ensureSkillSandbox(project: string): string {
  const dir = path.join(project, "sandbox");
  mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, PROJECT_FILE);
  if (!existsSync(marker)) writeFileSync(marker, projectFileText({ sandbox: true }), "utf8");
  return dir;
}

/** Skills handed to a chat: in a Skill Studio Sandbox Lab, stages ONLY `ohmygame` + the studio's candidate Skill(s) (or `ohmygame` alone for baseline). */
function chatSkills(home: string, project: string, panel: string | undefined, snapshot?: PluginSnapshot): string[] {
  if (isSkillLabPanel(panel) && chosenSkillSync(project)) {
    const builtin = builtinSkill();
    const base = builtin ? [builtin] : [];
    return panel === SKILL_LAB_BASELINE_PANEL ? base : [...base, ...studioSkillFolders(project)];
  }
  return sessionSkills(home, project, snapshot);
}

/** Best-effort removal of a staged skills folder: Windows can hold files briefly while an agent exits. */
function removeStaging(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Next engine start sweeps remaining folders in `<home>/chat-skills`.
  }
}

/** Without a message, an agent process stops after this long. */
const IDLE_MS = 10 * 60_000;
/** How long `stop()` waits for cooperative cancellation before forcing the hung agent process closed. */
const STOP_FORCE_MS = 15_000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long an agent's list of models is kept before asking it again. */
const MODELS_TTL_MS = 10 * 60_000;
/** How long an agent's subscription windows are kept before its program is asked again. */
const LIMITS_TTL_MS = 60_000;
/** Commands change as the person adds Skills, so they are asked again sooner. */
const COMMANDS_TTL_MS = 30_000;
/** Error phrases indicating an agent turn actually failed due to a usage/rate limit (rather than an unrelated network or 403 error). */
const LIMIT_ERROR = /\b(?:rate.?limit|usage.?limit|quota|too many requests|429|limit reached|out of (?:extra )?usage|hit your .*limit|weekly limit|5.?hour limit|resets? (?:at|in))\b/i;
/** Error phrases indicating a resumed or forked native session no longer exists on disk. */
const MISSING_SESSION = /no conversation found|session.*not found|could not resume|could not fork|cannot fork|couldn't go back|invalid session|resume-session-at/i;

export interface ChatOptions {
  /** The agents chats can use, by name; the first is the default. */
  drivers: Record<string, AgentDriver>;
  /** More agents, as installed and bundled plugins declare them now (chat/agents.ts); the ones in `drivers` win. */
  more?: (home: string, snapshot?: PluginSnapshot) => Record<string, AgentDriver>;
  idleMs?: number;
  /** How long `stop()` waits before closing a hung agent process; 15 s. */
  stopForceMs?: number;
  /** How often scheduled messages are looked at; 30 s. */
  laterTickMs?: number;
}

export interface CanvasStamp {
  board: string;
  revision: string;
  selected: string;
}

/** A message waiting for the turn to end; `release` lets it go (true) or takes it out (false). */
/**
 * A message to send. `context`: told to the agent after the text, not shown; `canvas`: the board it was about, and
 * `elements`: what was picked in the game, shown.
 */
export interface Outgoing {
  text: string;
  /** Another agent for this message and later ones: the chat moves to it first (`switched`). */
  agent?: string;
  images?: string[];
  /** Other files, absolute paths in the chat's folder. */
  files?: string[];
  /** Folders, absolute paths anywhere: not copied. */
  folders?: string[];
  model?: string;
  /** An effort level for this turn and later ones; "default" for the agent's own. */
  effort?: string;
  /** A speed tier for this turn and later ones (one of the model's `speeds`, or `"standard"`); "default" for the agent's own. */
  speed?: string;
  context?: string | ((usesMcp: boolean) => string);
  canvas?: { name: string; selected: number };
  /** Pending `chat.canvasTold` stamp to commit only once the message is delivered to the agent session. */
  canvasStamp?: CanvasStamp;
  elements?: string[];
  /** Asks for what the chat worked out to be saved as a Skill; the turn then notes the Skills it wrote. */
  skill?: boolean;
  /** With `skill`: the Skill keeps the art style of the selected canvas pictures. */
  style?: boolean;
  /** The title of the canvas document the message carries a copy of. */
  document?: string;
  /** A turn in plan mode: the agent plans and changes nothing. */
  plan?: boolean;
  /** Busy-delivery policy: "queue" waits for next turn, "steer" injects mid-turn without stopping, "interrupt" stops and goes next, "now" is legacy steer-or-interrupt. */
  delivery?: ChatDelivery | "now";
  /** True when this turn was dispatched via `chat_delegate` (disables auto-continue scheduling). */
  delegated?: boolean;
}

interface Waiting extends ChatQueued {
  message: Outgoing;
  cancelled?: boolean;
  /** Lets it go (true), takes it out (false), or ends it with the turn it was added to (that turn's result). */
  release(go: boolean | Promise<TurnResult>): void;
}

type TurnResult = { items: ChatItem[]; error?: string };

interface Turn {
  /** Items added or changed during it, by id. */
  items: Map<string, ChatItem>;
  /** When the turn started (epoch ms), used to detect media files created during this turn. */
  startedAt: number;
  /** When each running tool step began (epoch ms), keyed by item id. */
  toolStarted: Map<string, number>;
  /** Media files reported by chat jobs before any tool item existed in this turn. */
  pendingFiles: string[];
  /** Per-turn sha256 cache (`relPath\0size\0mtimeMs` -> hex), populated only on same-size collisions. */
  fileHashes: Map<string, string>;
  /** Tool item IDs in this turn that currently hold media files, avoiding O(N) scans across thousands of steps. */
  mediaItems: Set<string>;
  /** The person's message that started it, once added; and the agent's last mark for it. */
  user?: string;
  mark?: string;
  /** True once the prompt has been handed to `session.send`, so pre-send stops never reuse a prior turn's spend. */
  sent?: boolean;
  /** True once this turn's usage item has been persisted, guaranteeing at-most-once recording across `ended`/`exited`/close. */
  usageRecorded?: boolean;
  /** The turn is running in read-only plan mode: never auto-approve spending or publishing. */
  plan?: boolean;
  /** True when dispatched by `chat_delegate` (suppresses automatic after-limit continuation). */
  delegated?: boolean;
  /** The agent reported an exhausted usage window during this turn. */
  limitHit?: boolean;
  /** Stop was asked for before the agent had the message: it is stopped as soon as it has it. */
  stopWanted?: boolean;
  /** Escalation timer that forces a hung agent closed if cooperative cancel never finishes. */
  stopTimer?: NodeJS.Timeout;
  /** The chat's file couldn't be written during it, and a note has said so. */
  unsaved?: boolean;
  /** Active transient retry notice (held in memory & SSE only, never written to `.jsonl`). */
  retrying?: { id: string; key: string };
  /** Ephemeral live progress & coalesced SSE timers for running helper tool items (never written to `.jsonl`). */
  helpers: HelperProgressBucket;
  /** Number of transient retry events reported by the driver during this turn. */
  retries: number;
  progress(message: string): void;
  done(error?: string): void;
  /** What its `send` resolves with, once what it changed is noted too. */
  whole: Promise<TurnResult>;
}

/** A chat the engine has touched since it started. */
export class Chat {
  readonly project: string;
  meta: ChatMeta;
  readonly items: Map<string, ChatItem>;
  /** Where the agent's session was at each turn, by the user item that started it. */
  readonly turns: Map<string, TurnPoint>;
  updatedAt: string;
  status: ChatStatus = "off";
  agent?: { session: DriverSession; ids: Map<string, string> };
  /** Sessions still closing after a replacement or a change to the account. */
  readonly endingAgents = new Set<Promise<void>>();
  turn?: Turn;
  /** Active read-only plan turn state (spanning both the turn and its post-turn snapshot settling) so sibling mutations cancel checkpointing. */
  activePlan?: { mutated: boolean };
  /** Noting what the last turn changed; the next turn waits for it. */
  settling?: Promise<unknown>;
  readonly confirms = new Map<string, (answer: ChatAnswer) => void>();
  /** Questions items waiting for answers: item id → what takes them (undefined: skipped). */
  readonly questions = new Map<string, (answers: ChatQuestionAnswers | undefined) => void>();
  /** Questions items whose recommended answers go in by themselves (`answerAt`), by item id. */
  readonly answerTimers = new Map<string, NodeJS.Timeout>();
  /** Agent replies still being written: our item id → visible text so far. */
  readonly open = new Map<string, string>();
  /** Incremental `<thinking>`/`<thought>` strippers for agent replies still streaming, by our item id. */
  readonly strippers = new Map<string, ThinkingStripper>();
  /** Leading whitespace held until a new agent reply gets non-whitespace text. */
  readonly pendingWs = new Map<string, string>();
  idle?: NodeJS.Timeout;
  /** What the person answered "always" for (`ChatMeta.allowed`): asked again, the chat answers it. */
  readonly allowed: Set<string>;
  /** Open questions "always" can answer: question id → its key. One answer covers the others with the same key. */
  readonly keys = new Map<string, string>();
  /** Open questions about publishing, which auto doesn't answer. */
  readonly publishing = new Set<string>();
  /** Open confirmations requiring explicit human participation (never auto-answered by `auto`, `bypass`, or mode switches). */
  readonly explicitConfirms = new Set<string>();
  /** Messages sent while the agent was busy, first to go first. */
  queue: Waiting[] = [];
  queued = 0;
  /** The queued message let go that hasn't started its turn yet: nothing else may start meanwhile, and it stays in `visibleQueue()` until `#turn()` commits its metadata. */
  handoff?: Waiting;
  /** A launch setting changed during the turn: the agent starts again once it ends. */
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
  /** The open canvas board as the agent was last told of it (board id, revision hash, and selected node ids). */
  canvasTold?: CanvasStamp;
  /** Digest of Plugin Studio authoring instructions + Skill files loaded into the current agent session. */
  pendingStudioDigest?: string;
  /** Live ephemeral progress for delegated worker items (persists across parent turn completion until each child settles). */
  readonly delegateHelpers = createHelperProgressBucket();
  /** Monotonic next numeric item id so torn-JSONL gaps never collide with existing ids. */
  #nextId: number;

  constructor(project: string, meta: ChatMeta, items: ChatItem[], updatedAt: string, turns = new Map<string, TurnPoint>()) {
    this.project = project;
    this.meta = meta;
    this.allowed = new Set(meta.allowed);
    this.items = new Map(items.map((item) => [item.id, item]));
    this.#nextId = items.reduce((max, item) => Math.max(max, /^\d+$/.test(item.id) ? Number(item.id) : 0), 0) + 1;
    this.turns = turns;
    this.updatedAt = updatedAt;
  }

  takeId(): string {
    return String(this.#nextId++);
  }

  visibleQueue(): ChatQueued[] {
    return (this.handoff ? [this.handoff, ...this.queue] : this.queue).map(queuedOf);
  }

  summary(): ChatSummary {
    const queued = this.visibleQueue();
    return { ...summaryOf(this.project, this.meta, this.updatedAt), status: this.status, ...(queued.length ? { queued } : {}) };
  }
}

type ChatContext = Pick<ModuleContext, "home" | "publish" | "activity" | "log" | "config" | "catalog" | "chatJob" | "job"> & Partial<Pick<ModuleContext, "subscribe" | "plugins">>;

export class Chats {
  readonly #builtIn: Record<string, AgentDriver>;
  readonly #more: ((home: string, snapshot?: PluginSnapshot) => Record<string, AgentDriver>) | undefined;
  readonly #idleMs: number;
  readonly #stopForceMs: number;
  readonly #context: ChatContext;
  readonly #chats = new Map<string, Chat>();
  /** Active delegated worker runs keyed by worker `jobId`. */
  readonly #delegations = new Map<string, ActiveDelegation>();
  /** Active delegated worker runs keyed by `key(childProject, childChatId)`. */
  readonly #childDelegations = new Map<string, ActiveDelegation>();
  /** Target project roots atomically reserved for in-flight or admitting delegations (canonical root → reservation token). */
  readonly #reservedProjects = new Map<string, { token: string; chatId?: string; admitting?: boolean }>();
  /** Number of active + admitting delegations per parent chat (`key(parentProject, parentChatId)`). */
  readonly #parentReservations = new Map<string, number>();
  /** Called after a delegation reservation releases so deferred scheduled messages can dispatch immediately. */
  onReservationReleased?: () => void;
  readonly #models = new Map<string, { at: number; models: Promise<ChatModel[]>; resolved?: ChatModel[]; controller?: AbortController; waiters?: number }>();
  readonly #commands = new Map<string, { at: number; commands: Promise<ChatCommand[]> }>();
  /** Each agent's usage limits as it last reported them: they are the account's, shared by its chats. */
  readonly #limits = new Map<string, AgentLimit[]>();
  /** When each agent's windows were last reported (a turn or asking), and when its program was last asked. */
  readonly #limitsAt = new Map<string, number>();
  readonly #limitsAsked = new Map<string, { at: number; asking: Promise<void> }>();
  readonly #unwatch: () => void;
  readonly #awake: KeepAwake;
  /** File history being cleared or pruned, by project: a turn's snapshot waits for it. */
  readonly #clearing = new Map<string, Promise<unknown>>();
  /** Snapshots currently being taken, by project: orphan pruning waits for them before scanning references. */
  readonly #snapshotting = new Map<string, Set<Promise<unknown>>>();
  /** Snapshots held by turns in flight (before a checkpoint is saved), by project. */
  readonly #inFlightSnapshots = new Map<string, Set<Snapshot>>();
  /** Projects where an earlier turn deferred orphan pruning while another turn was in flight. */
  readonly #dirtyObjects = new Set<string>();
  /** Projects currently undergoing `release()`, blocking new message admissions until release settles. */
  readonly #releasing = new Set<string>();
  #lastPlugins: string | undefined;
  readonly #lastActiveProjectPlugins = new Map<string, string>();

  constructor(options: ChatOptions, context: ChatContext) {
    this.#builtIn = options.drivers;
    this.#more = options.more;
    this.#idleMs = options.idleMs ?? IDLE_MS;
    this.#stopForceMs = options.stopForceMs ?? STOP_FORCE_MS;
    this.#context = context;
    this.#awake = new KeepAwake(() => context.config.get("power.keepAwake").value !== "off");
    const unwatchKeys = providerKeys(context.home).onChange((id) => this.#keysChanged(id));
    // Changed MCP connections reach every agent: its process starts over, now or after its turn.
    const unwatchMcp = mcpServers(context.home).onChange(() => this.#restartAgents());
    // Installed plugin changes reach agents as they start: restart only when the summary actually changed.
    this.#lastPlugins = this.#pluginInstructions();
    context.subscribe?.((event) => {
      if (event.type === "skills.changed") {
        const { project } = event.data as { project?: string };
        this.#clearCommands(project);
        this.#restartAgents(project ? (_agent, chatProject) => chatProject === project : undefined);
        return;
      }
      if (event.type === "project.plugins") {
        const { project } = event.data as { project?: string };
        if (project) {
          const nextActive = [...activeProjectPlugins(this.#context.home, project)].sort().join("\0");
          const hadPrev = this.#lastActiveProjectPlugins.has(project);
          const prevActive = this.#lastActiveProjectPlugins.get(project);
          this.#lastActiveProjectPlugins.set(project, nextActive);
          if (hadPrev && prevActive === nextActive) return;
        }
        this.#clearCommands(project);
        this.#restartAgents(project ? (_agent, chatProject) => chatProject === project : undefined);
        return;
      }
      if (event.type === "plugin.changed") {
        const data = event.data as {
          name?: string;
          scope?: "studio" | "global";
          studio?: string;
          changed?: { pages?: boolean; entries?: boolean; skills?: boolean; agents?: boolean; metadata?: boolean };
          installed?: boolean;
          removed?: boolean;
          enabled?: boolean;
          startup?: boolean;
          agents?: string[];
        };
        const lifecycle = Boolean(data.installed || data.removed || data.enabled !== undefined);
        const agentsChanged = Boolean(data.agents?.length || data.changed?.agents || (!data.changed && data.scope !== "studio") || lifecycle || data.startup);
        if (agentsChanged) {
          invalidatePluginAgents(this.#context.home);
          this.#evictPluginAgents();
        }
        if (data.startup) return;
        // Studio-only dev reloads never affect external projects, and routine UI/entry edits inside the owning Studio
        // must not tear down the agent actively developing the plugin.
        if (data.scope === "studio") {
          const nextGlobal = this.#pluginInstructions();
          if (nextGlobal !== this.#lastPlugins) {
            this.#lastPlugins = nextGlobal;
            this.#clearCommands();
            this.#restartAgents((_agent, chatProject) => chatProject !== data.studio);
          }
          if (data.studio && (data.changed?.skills || data.changed?.agents)) {
            this.#clearCommands(data.studio);
            if (data.changed?.agents) {
              this.#restartAgents((agent, chatProject) => chatProject === data.studio && !(agent in this.#builtIn));
            }
          }
          return;
        }
        // Global page-only / metadata-only dev reloads do not change commands, skills, or agents.
        if (!lifecycle && data.changed && !data.changed.entries && !data.changed.skills && !data.changed.agents) {
          return;
        }
        const next = this.#pluginInstructions();
        const instructionsChanged = next !== this.#lastPlugins;
        this.#lastPlugins = next;
        if (!lifecycle && !data.changed?.skills && !data.changed?.agents && !instructionsChanged) return;
        this.#clearCommands();
        this.#restartAgents();
        return;
      }
      if (event.type !== "catalog.changed") return;
      const next = this.#pluginInstructions();
      if (next === this.#lastPlugins) return;
      this.#lastPlugins = next;
      this.#clearCommands();
      this.#restartAgents();
    });
    // Launch-time settings reach agents as they start: each starts over, now or after its turn.
    context.config.onChange((changed) => {
      if (changed === "chat.instructions" || changed === "network.proxy" || changed === "network.bypass") this.#restartAgents();
      if (changed === "chat.claude.identifyAsOhMyGame") this.#restartAgents((agent) => agent === "claude");
    });
    this.#unwatch = () => {
      unwatchKeys();
      unwatchMcp();
    };
  }

  /** Evicts cached `/` command lists for `project`, or all projects when omitted. */
  #clearCommands(project?: string): void {
    if (!project) {
      this.#commands.clear();
      return;
    }
    for (const cachedKey of this.#commands.keys()) {
      if (cachedKey.startsWith(`${project}\0`)) this.#commands.delete(cachedKey);
    }
  }

  /** Affected agents start over: idle ones now (the next message starts them), working ones after their turn. */
  #restartAgents(matches: (agent: string, project: string) => boolean = () => true): void {
    for (const chat of this.#chats.values()) {
      if (!chat.agent || !matches(chat.meta.agent, chat.project)) continue;
      if (chat.turn) chat.restart = true;
      else void this.#closeAgent(chat);
    }
  }

  /** Drops cached model list for `agent`; aborts an in-flight probe only when forced or no caller is waiting on it. */
  #dropModels(agent: string, forceAbort = false): void {
    const cached = this.#models.get(agent);
    if (!cached) return;
    if (forceAbort || (cached.waiters ?? 0) === 0) cached.controller?.abort();
    this.#models.delete(agent);
  }

  /** Drops cached discovery/auth/model/limit state for plugin-contributed agents after a plugin install, removal, or reload. */
  #evictPluginAgents(): void {
    const isPluginAgent = (agent: string) => !(agent in this.#builtIn);
    for (const agent of this.#installed.keys()) if (isPluginAgent(agent)) this.#installed.delete(agent);
    for (const agent of this.#auth.keys()) if (isPluginAgent(agent)) this.#auth.delete(agent);
    for (const agent of this.#asking.keys()) if (isPluginAgent(agent)) this.#asking.delete(agent);
    for (const agent of this.#models.keys()) if (isPluginAgent(agent)) this.#dropModels(agent, true);
    for (const agent of this.#limits.keys()) if (isPluginAgent(agent)) this.#limits.delete(agent);
    for (const agent of this.#limitsAt.keys()) if (isPluginAgent(agent)) this.#limitsAt.delete(agent);
    for (const agent of this.#limitsAsked.keys()) if (isPluginAgent(agent)) this.#limitsAsked.delete(agent);
  }

  /** An agent's program changed: drop its cached auth, models, limits and commands, and restart its processes. */
  programChanged(agent: string): void {
    this.#installed.delete(agent);
    this.#auth.delete(agent);
    this.#asking.delete(agent);
    this.#dropModels(agent, true);
    this.#limits.delete(agent);
    this.#limitsAt.delete(agent);
    this.#limitsAsked.delete(agent);
    for (const cachedKey of this.#commands.keys()) {
      if (cachedKey.endsWith(`\0${agent}`)) this.#commands.delete(cachedKey);
    }
    this.#restartAgents((each) => each === agent);
  }

  /** A provider key changed: agents that read them list their models again, and their processes start over (now, or after the turn). */
  #keysChanged(id: string): void {
    // Health-only updates are overlaid dynamically in `#visibleModels()` from RelayCatalog;
    // keep cached model lists warm so health-only updates never respawn Pi or other agent CLIs.
    if (id === "ohmygame-health") return;
    // OhMyGame's models are in every agent's list.
    const drivers = this.#drivers;
    for (const [agent, driver] of Object.entries(drivers)) {
      if (driver.providerKeys || id === OHMYGAME_PROVIDER) this.#dropModels(agent);
    }
    this.#restartAgents((agent) => drivers[agent]?.providerKeys === true);
    if (id === OHMYGAME_PROVIDER) {
      // Also restart idle/post-turn Claude Code or Codex sessions bound to an `ohmygame/*` model
      // when OhMyGame is disabled, signed out, or their bound model was removed from the catalog.
      const disabled = readDisabledProviders(this.#context.home).has(OHMYGAME_PROVIDER);
      const liveCatalog = relayCatalogFor(this.#context.home);
      const entitledIds = new Set(liveCatalog?.entitledModels().map((m) => m.id) ?? []);
      for (const chat of this.#chats.values()) {
        if (!chat.agent || drivers[chat.meta.agent]?.providerKeys) continue;
        if (!isOwnModel(chat.meta.model ?? undefined)) continue;
        const bare = relayModel(chat.meta.model!);
        if (disabled || !entitledIds.has(bare)) {
          if (chat.turn) chat.restart = true;
          else void this.#closeAgent(chat);
        }
      }
    }
    if (id === "pi-catalog") this.#context.publish("providers.changed", { provider: "pi-catalog" });
  }

  /** Every agent chats can use now: the engine's own, then the ones plugins declare. */
  get drivers(): Record<string, AgentDriver> {
    return this.#drivers;
  }

  get #drivers(): Record<string, AgentDriver> {
    const more = Object.entries(this.#more?.(this.#context.home, this.#context.plugins?.snapshot()) ?? {}).filter(([id]) => !(id in this.#builtIn));
    return { ...this.#builtIn, ...Object.fromEntries(more) };
  }

  get agents(): string[] {
    return Object.keys(this.#drivers);
  }

  get identifyClaudeAsOhMyGame(): boolean {
    return this.#context.config.get("chat.claude.identifyAsOhMyGame").value !== "off";
  }

  readonly #installed = new Map<string, { at: number; path: string | undefined; value: boolean }>();

  /**
   * Whether an agent's program is on this computer now. Looked for once in two seconds while the PATH stays the same:
   * one list asks it of every agent several times, and on Windows each look tries every PATH folder and extension.
   * `again`: look now, for what acts on the answer (it may have been installed a moment ago).
   */
  installed(agent: string, again = false): boolean {
    const known = this.#installed.get(agent);
    const pathNow = inheritedPath();
    if (!again && known && known.path === pathNow && Date.now() - known.at < 2_000) return known.value;
    const driver = this.#drivers[agent];
    const value = driver ? (driver.installed?.() ?? true) : false;
    this.#installed.set(agent, { at: Date.now(), path: pathNow, value });
    return value;
  }

  readonly #auth = new Map<string, { at: number; value: import("./driver.ts").AgentAuth | undefined }>();
  readonly #asking = new Map<string, Promise<import("./driver.ts").AgentAuth | undefined>>();

  /**
   * Whether an agent's program is signed in (and its account/method), as it says (`AgentDriver.auth`), asked at most
   * once a minute and once at a time; undefined when it isn't installed, can't tell, or has no sign-in of its own (Pi).
   * Signed in a minute ago is said at once while it is asked again: asking starts the program, seconds on Windows.
   */
  async auth(agent: string): Promise<import("./driver.ts").AgentAuth | undefined> {
    const driver = this.#drivers[agent];
    if (!driver?.auth) {
      const recorded = this.#auth.get(agent)?.value;
      return recorded?.signedIn === false ? recorded : undefined;
    }
    if (!this.installed(agent)) {
      await refreshUserPath();
      if (!this.installed(agent, true)) return undefined;
    }
    const known = this.#auth.get(agent);
    // Signed out is asked again sooner, and waited for: the person may be signing in in a terminal now.
    if (known && Date.now() - known.at < (known.value?.signedIn === false ? 5_000 : 60_000)) return known.value;
    let asking = this.#asking.get(agent);
    if (!asking) {
      const started = Date.now();
      asking = driver
        .auth()
        .catch(() => undefined)
        .then((value) => {
          // Not over what a turn said meanwhile (signed out) or a program change (which drops this ask).
          const now = this.#auth.get(agent);
          if (this.#asking.get(agent) === asking && (now === known || (now && now.at < started))) {
            const prevSignedIn = known?.value?.signedIn;
            this.#auth.set(agent, { at: Date.now(), value });
            const signedInChanged = prevSignedIn !== undefined && value?.signedIn !== undefined && prevSignedIn !== value.signedIn;
            const cached = this.#models.get(agent);
            const needsNativeRefresh = value?.signedIn === true && Boolean(cached?.resolved) && !cached!.resolved!.some((model) => !isOwnModel(model.id));
            if (signedInChanged || needsNativeRefresh) this.#dropModels(agent);
          }
          return value;
        })
        .finally(() => this.#asking.get(agent) === asking && this.#asking.delete(agent));
      this.#asking.set(agent, asking);
    }
    return known?.value?.signedIn ? known.value : asking;
  }

  /** Whether the agent said it is signed out the last time it was asked. */
  signedOut(agent: string): boolean {
    return this.#auth.get(agent)?.value?.signedIn === false;
  }

  /** The one new chats use when none is named: the first installed and not signed out, else the first installed, else the first; Pi last. */
  get defaultAgent(): string | undefined {
    const hidden = this.hidden;
    // Pi, listed first, is always here but answers only with a model's key or OhMyGame's sign-in: an agent the person
    // installed comes before it. Hidden ones only when no other is installed.
    const pick = (agents: string[]) => agents.find((agent) => this.installed(agent) && !this.signedOut(agent)) ?? agents.find((agent) => this.installed(agent));
    const shown = this.agents.filter((agent) => !hidden.has(agent));
    const order = [...shown.filter((agent) => agent !== "pi"), ...shown.filter((agent) => agent === "pi")];
    return pick(order) ?? pick(this.agents.filter((agent) => hidden.has(agent))) ?? order[0] ?? this.agents[0];
  }

  /** The agents the chat.hidden setting leaves out of pickers. */
  get hidden(): Set<string> {
    return new Set(this.#context.config.get("chat.hidden").value?.split(",") ?? []);
  }

  /** A turn ended at its agent's usage limit with chat.autoContinue on: the module sets a message for when it resets. */
  onLimit?: (chat: Chat, at: number) => void;
  /** The person sent a message or switched model/agent: clear any pending after-limit continuation for this chat. */
  onClearLimit?: (chat: Chat) => void;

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

  /**
   * One answer to `prompt` from an agent's model (the one new chats use, unless `agent` says), with no tools, no
   * project and nothing kept: a plugin's `ai_answer`.
   */
  async answerOnce(prompt: string, options: { agent?: string; signal: AbortSignal }): Promise<{ agent: string; text: string }> {
    let agent = options.agent ?? this.defaultAgent;
    if (!options.agent && (!agent || !this.#drivers[agent]?.answer)) {
      const hidden = this.hidden;
      const shown = this.agents.filter((each) => !hidden.has(each) && this.#drivers[each]?.answer);
      const order = [...shown.filter((each) => each !== "pi"), ...shown.filter((each) => each === "pi")];
      const pick = (list: string[]) => list.find((each) => this.installed(each) && !this.signedOut(each)) ?? list.find((each) => this.installed(each));
      const fallback = pick(order) ?? pick(this.agents.filter((each) => hidden.has(each) && this.#drivers[each]?.answer));
      if (fallback) agent = fallback;
    }
    const driver = this.#driver(agent);
    if (!driver.answer) {
      const can = this.agents.filter((each) => this.#drivers[each]?.answer && this.installed(each)).map((each) => this.#drivers[each]!.title);
      throw new EngineError("invalid_input", `${driver.title} can't give a single answer${can.length ? `; ${can.join(", ")} can` : ""}.`, { next: "omg chat agents" });
    }
    const text = await driver.answer({ prompt, cwd: path.join(this.#context.home, "answering"), env: { OMG_HOME: this.#context.home, ...agentPath() }, signal: options.signal });
    return { agent: agent!, text: stripThinking(text).trim() };
  }

  /** Every chat summary in `project`, reading active in-memory chats directly without re-parsing their `.jsonl` files. */
  #projectSummaries(project: string): ChatSummary[] {
    const summaries: ChatSummary[] = [];
    for (const id of listChatIds(project)) {
      const live = this.#chats.get(key(project, id));
      if (live) {
        summaries.push(live.summary());
        continue;
      }
      const stored = readChatSummaryById(project, id);
      if (stored) summaries.push(summaryOf(project, stored.meta, stored.updatedAt));
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** The project's chats, newest first: the ones in use, or with `archived` the archived ones; a plugin page's (`panel`) only for it. */
  list(project: string, archived = false, panel?: string): ChatSummary[] {
    return this.#projectSummaries(project).filter((chat) => !!chat.archivedAt === archived && chat.panel === panel);
  }

  /** The chat named (archived or not), or the project's latest in use; undefined when the project has none. */
  find(project: string, id?: string): Chat | undefined {
    if (id === undefined) {
      const latest = this.#projectSummaries(project).find((chat) => !chat.archivedAt && !chat.panel);
      return latest && this.find(project, latest.id);
    }
    const known = this.#chats.get(key(project, id));
    if (known) {
      // Refresh LRU order when accessed.
      this.#chats.delete(key(project, id));
      this.#chats.set(key(project, id), known);
      return known;
    }
    if (!chatExists(project, id)) throw new EngineError("not_found", `No chat ${id} in ${project}`, { next: "omg chat list" });
    const stored = readChat(project, id);
    if (!stored) throw new EngineError("failed", `Chat ${id} was saved by a newer OhMyGame, or is damaged; it is left as it is.`);
    const chat = new Chat(project, stored.meta, stored.items, stored.updatedAt, stored.turns);
    const idKey = key(project, id);
    this.#chats.set(idKey, chat);
    // Jobs and native child agents do not survive engine restarts. Never leave interrupted runs spinning on disk.
    for (const item of chat.items.values()) {
      if (item.kind === "tool" && item.generation && item.status === "running") {
        const job = this.#generationJob(chat, item.generation);
        if (job) this.#save(chat, this.#trackGeneration(chat, item, job));
        else this.#save(chat, { ...item, status: "failed", detail: "Generation interrupted. The job is no longer available." });
      } else if (item.kind === "tool" && item.status === "running" && item.step?.action === "helper" && item.step.helper?.delegate) {
        const delegate = item.step.helper.delegate;
        if (!delegate.jobId || !this.#ownsDelegation(chat, this.#delegations.get(delegate.jobId), item.id, delegate)) {
          this.#save(chat, {
            ...item,
            status: "failed",
            detail: "Delegated worker interrupted when the engine restarted.",
            step: {
              ...item.step,
              helper: {
                ...item.step.helper,
                mode: "tracked",
                outcome: "interrupted",
                finishedAt: item.step.helper.finishedAt ?? now(),
              },
            },
          });
        }
      } else if (item.kind === "tool" && !item.generation && item.status === "running" && item.step?.action === "helper") {
        const isLaunch = item.step.helper?.mode === "launch" || item.step.name === "start";
        this.#save(chat, {
          ...item,
          status: "failed",
          step: {
            ...item.step,
            helper: {
              ...(item.step.helper ?? { mode: isLaunch ? "launch" : "tracked" }),
              mode: isLaunch ? "launch" : "tracked",
              outcome: "interrupted",
              ...(!isLaunch ? { finishedAt: item.step.helper?.finishedAt ?? now() } : {}),
            },
          },
        });
      }
    }
    this.#evictIdleChats(idKey);
    return chat;
  }

  /** Drops inactive chats beyond a small cache cap so long-running engines don't hold every transcript in RAM. */
  #evictIdleChats(keep?: string): void {
    if (this.#chats.size <= MAX_LOADED_CHATS) return;
    for (const [idKey, chat] of this.#chats) {
      if (this.#chats.size <= MAX_LOADED_CHATS) break;
      if (idKey === keep) continue;
      if (chat.agent || chat.turn || chat.settling || chat.handoff || chat.queue.length || chat.preparing || chat.endingAgents.size) continue;
      if ((this.#parentReservations.get(idKey) ?? 0) > 0 || chat.delegateHelpers.progress.size > 0) continue;
      if (this.#isReservedTarget(chat.project, chat.meta.id)) continue;
      this.#chats.delete(idKey);
    }
  }

  #changed(chat: Chat, deleted = false): void {
    this.#context.publish("chat.changed", { chat: chat.meta.id, project: chat.project, ...(deleted ? { deleted: true as const } : { summary: chat.summary() }) } satisfies ChatChangedEvent);
  }

  /** Sets the chat's permission mode (`ask`, `accept-edits`, `auto`, `bypass`), syncing its running agent live. */
  setMode(chat: Chat, mode: ChatPermissionMode): void {
    const current = permissionOf(chat.meta);
    if (current === mode && chat.meta.permission === mode) return;
    const auto = mode === "auto" || mode === "bypass" ? true : null;
    chat.meta.permission = mode;
    chat.meta.auto = auto;
    appendMeta(chat.project, chat.meta.id, { permission: mode, auto });
    chat.agent?.session.setPermission?.(mode);
    // Open questions allowed under the new mode are answered at once, except during read-only plan turns or explicit prompts.
    if (!chat.turn?.plan) {
      if (mode === "bypass") {
        for (const [id, resolve] of chat.confirms) if (!chat.explicitConfirms.has(id)) this.#answer(chat, id, "yes", resolve);
      } else if (mode === "auto") {
        for (const [id, resolve] of chat.confirms) if (!chat.publishing.has(id) && !chat.explicitConfirms.has(id)) this.#answer(chat, id, "yes", resolve);
      }
    }
    this.#changed(chat);
  }

  /** Auto on or off: legacy alias for `setMode(chat, on ? "auto" : "accept-edits")`. */
  setAuto(chat: Chat, on: boolean): void {
    this.setMode(chat, on ? "auto" : "accept-edits");
  }

  /** Project-scoped fallback "always allow" rules kept in engine-owned `<home>/permissions.json`. */
  projectPermissions(project: string): string[] {
    return readProjectPermissions(this.#context.home, project);
  }

  /** Clears all project-scoped fallback "always allow" rules, in-memory chat sets, and native session grants for `project`. */
  clearProjectPermissions(project: string): void {
    let cleared = readProjectPermissions(this.#context.home, project).length > 0;
    clearProjectPermissions(this.#context.home, project);
    for (const chat of this.#chats.values()) {
      if (chat.project === project && chat.allowed.size) {
        cleared = true;
        chat.allowed.clear();
        appendMeta(chat.project, chat.meta.id, { allowed: [] });
      }
    }
    if (cleared) this.#restartAgents((_agent, chatProject) => chatProject === project);
  }

  rename(chat: Chat, title: string): void {
    const named = title.replace(/\s+/g, " ").trim().slice(0, TITLE_LENGTH);
    if (!named) throw new EngineError("invalid_input", "A chat's name can't be empty.");
    chat.meta.title = named;
    appendMeta(chat.project, chat.meta.id, { title: named });
    this.#changed(chat);
  }

  /** Out of the list, its agent closed; or brought back. Not while its agent works or delegated workers are active. */
  async archive(chat: Chat, archived: boolean): Promise<void> {
    if (!!chat.meta.archived === archived) return;
    if (archived && (chat.turn || chat.settling || chat.handoff || chat.queue.length || chat.preparing))
      throw new EngineError("conflict", "This chat's agent is working; stop it before archiving the chat.", { next: "omg chat stop" });
    if (archived && (this.#parentReservations.get(key(chat.project, chat.meta.id)) ?? 0) > 0) {
      throw new EngineError("conflict", "This chat has active delegated workers; stop them before archiving the chat.");
    }
    if (archived && this.#isReservedTarget(chat.project, chat.meta.id)) {
      throw new EngineError("conflict", "This chat is currently reserved by an active or pending delegation; wait for it or stop it first.");
    }
    if (archived) await this.#closeAgent(chat);
    chat.meta.archived = archived ? new Date().toISOString() : null;
    appendMeta(chat.project, chat.meta.id, { archived: chat.meta.archived });
    this.#changed(chat);
  }

  /** Gone for good, record and all; only an archived chat, so nothing in use goes by mistake. */
  async delete(chat: Chat): Promise<void> {
    if (!chat.meta.archived) throw new EngineError("conflict", "Only an archived chat can be deleted; archive it first.", { next: `omg chat archive --chat ${chat.meta.id}` });
    if ((this.#parentReservations.get(key(chat.project, chat.meta.id)) ?? 0) > 0) {
      throw new EngineError("conflict", "This chat has active delegated workers; stop them before deleting the chat.");
    }
    if (this.#isReservedTarget(chat.project, chat.meta.id)) {
      throw new EngineError("conflict", "This chat is currently reserved by an active or pending delegation; wait for it or stop it first.");
    }
    await this.#closeAgent(chat);
    deleteChat(chat.project, chat.meta.id);
    this.#chats.delete(key(chat.project, chat.meta.id));
    this.#changed(chat, true);
  }

  /** Resolves per-message hidden context for the agent actually receiving `message`. */
  #resolveContext(chat: Chat, message: Outgoing): string {
    return typeof message.context === "function" ? message.context(Boolean(this.#drivers[chat.meta.agent]?.usesMcp)) : (message.context ?? "");
  }

  /** What OhMyGame tells the chat's agent, with the person's own instructions, and what else it gets (Skills, MCP servers). */
  instructions(chat: Chat): { agent: string; instructions?: string; own?: string; skills: string[]; mcp: string[] } {
    const own = this.#ownInstructions();
    const driver = this.#drivers[chat.meta.agent];
    const plugins = this.#pluginInstructions(chat.project, driver?.usesMcp);
    const pluginFolder = !chat.meta.panel ? chosenPluginSync(chat.project) : undefined;
    const studio = pluginFolder ? pluginAuthoringInstructions({ relativeFolder: relativePath(chat.project, pluginFolder) || "plugin", usesMcp: Boolean(driver?.usesMcp) }) : undefined;
    const base = [driver?.instructions, plugins, studio].filter(Boolean).join("\n\n") || undefined;
    return {
      agent: driver?.title ?? chat.meta.agent,
      ...(base ? { instructions: base } : {}),
      ...(own ? { own } : {}),
      skills: chatSkills(this.#context.home, chat.project, chat.meta.panel, this.#context.plugins?.snapshot()).map((folder) => path.basename(folder)),
      mcp: mcpServers(this.#context.home)
        .forAgents()
        .map((server) => server.name),
    };
  }

  #ownInstructions(): string | undefined {
    return this.#context.config.get("chat.instructions").value?.trim() || undefined;
  }

  /**
   * Summary of installed command plugins: expands commands and descriptions only for plugins active in `project`
   * (starred in ohmygame.json or open as a panel), listing the rest by bare name so unstarred plugins stay discoverable
   * without bloating every turn.
   */
  #pluginInstructions(project?: string, usesMcp = false): string | undefined {
    const installed = [...(this.#context.plugins?.snapshot().installed.values() ?? [])].filter((record) => record.enabled && record.compatible);
    if (!installed.length) return undefined;
    const byPlugin = new Map<string, string[]>();
    for (const entry of this.#context.catalog.document().entries) {
      if (entry.provides || entry.agents === false || entry.risk === "secret") continue;
      const [group, ...rest] = entry.command;
      if (!group || !rest.length) continue;
      (byPlugin.get(group) ?? byPlugin.set(group, []).get(group)!).push(usesMcp ? mcpToolName(entry.command) : rest.join(" "));
    }
    const active = project ? activeProjectPlugins(this.#context.home, project) : undefined;
    const detailed: string[] = [];
    const library: string[] = [];
    for (const plugin of installed) {
      const commands = byPlugin.get(plugin.name);
      if (!commands?.length) continue;
      if (active && !active.has(plugin.name)) {
        library.push(plugin.name);
        continue;
      }
      const about = plugin.manifest ? wordsIn(plugin.manifest.description).replace(/\s+/g, " ").trim().slice(0, 120) : "";
      detailed.push(`${plugin.name} (${commands.join(", ")}${about ? ` — ${about}` : ""})`);
    }
    if (!detailed.length && !library.length) return undefined;
    const tail = usesMcp
      ? "Call these via the ohmygame MCP tools (`plugin_list` for all plugins, `panels` for open plugin panels)."
      : "Run `omg <plugin>` for details, `omg plugin list` for all plugins, or `omg panels` for open plugin panels.";
    if (!active) return `Installed plugins: ${detailed.join("; ")}. ${tail}`;
    const parts: string[] = [];
    if (detailed.length) parts.push(`Project plugins: ${detailed.join("; ")}.`);
    if (library.length) parts.push(`${detailed.length ? "Other installed plugins" : "Installed plugins"}: ${library.join(", ")}.`);
    parts.push(tail);
    return parts.join(" ");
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
      const startedAt = Date.now();
      const asking = driver.limits({ cwd: this.#context.home, env: { OMG_HOME: this.#context.home, ...agentPath() } }).then(
        (limits) => {
          if ((this.#limitsAt.get(agent) ?? 0) > startedAt) return;
          this.#reportLimits(agent, limits, true);
        },
        (cause: unknown) => this.#context.log(`${agent}: usage limits not read: ${cause instanceof Error ? cause.message : String(cause)}`),
      );
      this.#limitsAsked.set(agent, { at: startedAt, asking });
    }
    await this.#limitsAsked.get(agent)?.asking;
    const at = this.#limitsAt.get(agent);
    return { limits: this.#limits.get(agent) ?? [], ...(at !== undefined ? { at } : {}) };
  }

  /** Windows an agent reported: all it has (`whole`), or some, each replacing its own. */
  #reportLimits(agent: string, limits: AgentLimit[], whole: boolean): void {
    if (!whole && !limits.length) return;
    const known = whole ? [] : (this.#limits.get(agent) ?? []).filter((limit) => !limits.some((each) => each.id === limit.id));
    this.#limits.set(agent, [...known, ...limits]);
    this.#limitsAt.set(agent, Date.now());
  }

  /** The agent's models, asked once in a while: listing starts the agent's program. Hidden models and disabled providers are omitted unless `all` is true; `refresh` bypasses the cache. */
  async models(agent: string, all = false, refresh = false, signal?: AbortSignal): Promise<ChatModel[]> {
    if (signal?.aborted) throw abortError(signal);
    const driver = this.#driver(agent);
    const previous = this.#models.get(agent);
    let known = previous;
    const dropFailed = (entry: NonNullable<typeof known>) => {
      if (this.#models.get(agent) !== entry) return;
      if (entry.resolved) this.#models.set(agent, { at: 0, models: Promise.resolve(entry.resolved), resolved: entry.resolved });
      else this.#models.delete(agent);
    };
    if (refresh || !known || Date.now() - known.at >= MODELS_TTL_MS) {
      if (previous?.controller && (previous.waiters ?? 0) === 0) previous.controller.abort();
      const controller = new AbortController();
      const models = driver.models({ cwd: this.#context.home, env: { OMG_HOME: this.#context.home, ...agentPath() }, signal: controller.signal });
      const entry: { at: number; models: Promise<ChatModel[]>; resolved?: ChatModel[]; controller?: AbortController; waiters?: number } = {
        at: Date.now(),
        models,
        controller,
        waiters: 0,
        ...(previous?.resolved ? { resolved: previous.resolved } : {}),
      };
      known = entry;
      this.#models.set(agent, entry);
      // A failure, empty list, or native-auth CLI returning only `ohmygame/*` while not signed out is asked again next time;
      // keep the last resolved list on failure so cachedModels stays warm.
      models.then(
        (list) => {
          entry.controller = undefined;
          const missingNative = Boolean(driver.auth) && !driver.providerKeys && !this.signedOut(agent) && !list.some((model) => !isOwnModel(model.id));
          if (list.length && !missingNative) {
            entry.resolved = list;
            // Listing succeeded: clear any stale runtime signed-out flag on drivers without a dedicated auth probe.
            if (!driver.auth && this.#auth.get(agent)?.value?.signedIn === false) this.#auth.delete(agent);
          } else if (this.#models.get(agent) === entry) {
            this.#models.delete(agent);
          }
        },
        () => {
          entry.controller = undefined;
          dropFailed(entry);
        },
      );
    }
    if (!known.controller) return this.#visibleModels(driver, await known.models, all);
    known.waiters = (known.waiters ?? 0) + 1;
    let decremented = false;
    const release = () => {
      if (decremented) return;
      decremented = true;
      known.waiters = Math.max(0, (known.waiters ?? 1) - 1);
    };
    let onAbort: (() => void) | undefined;
    try {
      const list = signal
        ? await Promise.race([
            known.models,
            new Promise<never>((_resolve, reject) => {
              onAbort = () => {
                release();
                if ((known.waiters ?? 0) === 0 && known.controller) {
                  known.controller.abort();
                  dropFailed(known);
                }
                reject(abortError(signal));
              };
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ])
        : await known.models;
      return this.#visibleModels(driver, list, all);
    } finally {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      release();
    }
  }

  /** Models last listed for `agent`, without spawning its program (stale entries still apply). */
  cachedModels(agent: string, all = false): ChatModel[] {
    const driver = this.#drivers[agent];
    const resolved = this.#models.get(agent)?.resolved;
    return driver && resolved ? this.#visibleModels(driver, resolved, all) : [];
  }

  #visibleModels(driver: AgentDriver, raw: ChatModel[], all: boolean): ChatModel[] {
    const hidden = all ? undefined : readHiddenModels(this.#context.home);
    let filtered: ChatModel[];
    if (!driver.providerKeys) {
      filtered = hidden?.size ? raw.filter((model) => !(isOwnModel(model.id) && hidden.has(model.id))) : raw;
    } else {
      const disabledPi = disabledProviderOwners(this.#context.home, "pi");
      filtered = raw.filter((model) => {
        const owner = model.id.slice(0, model.id.indexOf("/"));
        if (owner && disabledPi.has(owner)) return false;
        if (hidden?.has(model.id)) return false;
        return true;
      });
    }
    if (!filtered.some((model) => isOwnModel(model.id))) return filtered;
    const relayModels = relayCatalogFor(this.#context.home)?.models() ?? readRelaySnapshot(this.#context.home)?.models;
    if (!relayModels?.length) return filtered;
    const byId = new Map(relayModels.map((spec) => [spec.id, spec]));
    return filtered.map((model) => {
      if (!isOwnModel(model.id)) return model;
      const spec = byId.get(relayModel(model.id));
      if (!spec) return model;
      const { multiplier: _prevMultiplier, ...rest } = model;
      return {
        ...rest,
        ...(spec.active_multiplier !== null ? { multiplier: spec.active_multiplier } : {}),
        health: spec.health,
        routable: spec.routable,
        vendor: spec.vendor,
      };
    });
  }

  /** The `/` commands `agent` runs in `project`; merges agent-reported commands with project command/skill folders. */
  async commands(agent: string, project: string): Promise<ChatCommand[]> {
    const driver = this.#driver(agent);
    const localPromise = discoverAgentCommands(agent, project);
    if (!driver.commands) return localPromise;
    const at = key(project, agent);
    const now = Date.now();
    const known = this.#commands.get(at);
    if (known && now - known.at < COMMANDS_TTL_MS) {
      const [reported, local] = await Promise.all([known.commands, localPromise]);
      return mergeCommands(reported, local);
    }
    // Reuse commands already reported by a live session for this project + agent (avoids cold-spawning a CLI).
    for (const chat of this.#chats.values()) {
      if (chat.project === project && chat.meta.agent === agent && chat.agent && !chat.restart && chat.agent.session.commands) {
        const live = await chat.agent.session.commands();
        if (live) return mergeCommands(live, await localPromise);
      }
    }
    for (const [cachedKey, cached] of this.#commands) {
      if (now - cached.at >= COMMANDS_TTL_MS) this.#commands.delete(cachedKey);
    }
    const staging = stagingFolder(this.#context.home, `list-${agent}-${randomBytes(4).toString("hex")}`);
    const commands = driver
      .commands({ cwd: project, env: { OMG_HOME: this.#context.home, ...agentPath() }, skills: { folders: sessionSkills(this.#context.home, project, this.#context.plugins?.snapshot()), staging } })
      .finally(() => removeStaging(staging));
    this.#commands.set(at, { at: now, commands });
    commands.catch(() => {
      if (this.#commands.get(at)?.commands === commands) this.#commands.delete(at);
    });
    const [reported, local] = await Promise.all([commands, localPromise]);
    return mergeCommands(reported, local);
  }

  #driver(agent: string | undefined): AgentDriver {
    if (!agent || !this.#drivers[agent])
      throw new EngineError("invalid_input", this.agents.length ? `No agent ${agent}; choose ${this.agents.join(" or ")}.` : "No coding agent can be used for chats yet.");
    if (!this.installed(agent, true)) throw this.#notInstalled(agent);
    return this.#drivers[agent];
  }

  /** Default permission mode for new chats: `chat.permission`, else `accept-edits` when `chat.auto=off`, else `DEFAULT_CHAT_PERMISSION`. */
  defaultPermission(): ChatPermissionMode {
    const configured = this.#context.config.get("chat.permission").value;
    if (configured === "ask" || configured === "accept-edits" || configured === "auto" || configured === "bypass") return configured;
    return this.#context.config.get("chat.auto").value === "off" ? "accept-edits" : DEFAULT_CHAT_PERMISSION;
  }

  /** Makes a chat and starts its agent, so the first message doesn't wait for the agent to start. */
  start(
    project: string,
    options: {
      agent?: string;
      title?: string;
      model?: string;
      effort?: string;
      speed?: string;
      panel?: string;
      permission?: ChatPermissionMode;
      parent?: NonNullable<ChatMeta["parent"]>;
    } = {},
  ): Chat {
    const agent = options.agent ?? this.defaultAgent;
    this.#driver(agent);
    const id = randomBytes(4).toString("hex");
    const mode = options.permission ?? this.defaultPermission();
    const auto = mode === "auto" || mode === "bypass";
    const effort = options.effort && options.effort !== "default" ? options.effort : undefined;
    const speed = options.speed && options.speed !== "default" ? options.speed : undefined;
    const meta = createChat(project, {
      id,
      agent: agent!,
      title: options.title ?? "",
      createdAt: new Date().toISOString(),
      ...(options.model ? { model: options.model } : {}),
      ...(effort ? { effort } : {}),
      ...(speed ? { speed } : {}),
      permission: mode,
      ...(auto ? { auto } : {}),
      ...(options.panel ? { panel: options.panel } : {}),
      ...(options.parent ? { parent: options.parent } : {}),
    });
    const chat = new Chat(project, meta, [], meta.createdAt);
    this.#chats.set(key(project, id), chat);
    this.#changed(chat);
    this.#ensureAgent(chat);
    return chat;
  }

  /** True when `active` is a live delegation owned by `chat` (matching parent project, parent chat, and optional item/child identity). */
  #ownsDelegation(chat: Chat, active: ActiveDelegation | undefined, itemId?: string, child?: { project: string; chat: string }): active is ActiveDelegation {
    if (!active) return false;
    if (active.parentChatId !== chat.meta.id || !samePath(active.parentProject, chat.project)) return false;
    if (itemId !== undefined && active.parentItemId !== itemId) return false;
    if (child && (active.childChatId !== child.chat || !samePath(active.childProject, child.project))) return false;
    return true;
  }

  /** True when `project` overlaps an in-flight delegation target owned by a different chat (or any admitting delegation). */
  #reservedForOtherChat(project: string, chatId?: string): boolean {
    for (const [reservedRoot, reservation] of this.#reservedProjects) {
      if (isWithinPath(reservedRoot, project) || isWithinPath(project, reservedRoot)) {
        if (reservation.admitting || !chatId || !samePath(reservedRoot, project) || reservation.chatId !== chatId) return true;
      }
    }
    return false;
  }

  /** True when `(project, chatId)` is itself the target of an admitting or active delegation reservation. */
  #isReservedTarget(project: string, chatId: string): boolean {
    for (const [reservedRoot, reservation] of this.#reservedProjects) {
      if (samePath(reservedRoot, project) && reservation.chatId === chatId) return true;
    }
    return false;
  }

  /** Public read-only check: true when `(project, chatId)` cannot accept non-delegated chat work due to a delegation or project release. */
  isReserved(project: string, chatId?: string): boolean {
    return this.#releasing.has(project) || this.#reservedForOtherChat(project, chatId);
  }

  /** Throws a specific `conflict` error when `project` is being moved/removed or reserved by an active/pending delegation. */
  assertWritable(project: string, chatId?: string): void {
    if (this.#releasing.has(project)) {
      throw new EngineError("conflict", `${path.basename(project)} is currently being moved or removed; try again once it finishes.`);
    }
    if (this.#reservedForOtherChat(project, chatId)) {
      throw new EngineError("conflict", `${path.basename(project)} is currently reserved by an active delegated worker; wait for it or stop it first.`);
    }
  }

  /** Marks any active or settling read-only plan turns in `project` as mutated by a sibling so they skip checkpointing. */
  #markSiblingPlansMutated(project: string, ignore?: Chat): void {
    for (const other of this.#chats.values()) {
      if (other !== ignore && other.project === project && other.activePlan) other.activePlan.mutated = true;
    }
  }

  /** True when any loaded chat in an overlapping project root is currently active. */
  #projectHasBusyWork(project: string, ignoreKey?: string): boolean {
    for (const [idKey, chat] of this.#chats) {
      if (idKey === ignoreKey) continue;
      if (!isWithinPath(chat.project, project) && !isWithinPath(project, chat.project)) continue;
      if (chat.turn || chat.settling || chat.handoff || chat.queue.length || chat.preparing) return true;
    }
    return false;
  }

  /**
   * Delegates a task from an active parent chat turn to a worker chat in a distinct, non-overlapping registered project.
   * Owns admission, explicit human confirmation, engine-created parent helper item, live progress bridging, and
   * independent settlement after the parent turn finishes.
   */
  async delegate(
    parentProject: string,
    parentChatId: string,
    input: DelegateRequest,
    options: {
      signal: AbortSignal;
      validateTurn?: (agent: string, opts: { model?: string; effort?: string; speed?: string }) => void;
    },
  ): Promise<DelegateDispatch> {
    const parentKey = key(parentProject, parentChatId);
    const parent = this.#chats.get(parentKey);
    if (!parent?.turn) {
      throw new EngineError("unauthorized", "Delegation must be invoked from an active chat turn.");
    }
    const parentTurn = parent.turn;
    if (parentTurn.plan) {
      throw new EngineError("invalid_input", "Cannot delegate worker chats during a plan turn.");
    }
    if (parent.meta.panel) {
      throw new EngineError("invalid_input", "Plugin panel and Skill Lab chats cannot delegate worker chats.");
    }
    if (parent.meta.parent && parent.meta.parent.depth >= MAX_DELEGATE_DEPTH) {
      throw new EngineError("unauthorized", "Delegated worker chats cannot delegate further sub-chats.");
    }

    const rawProject = input.project.trim();
    if (!rawProject) throw new EngineError("invalid_input", "Specify a registered target project folder for delegation.");
    const resolvedInput = path.resolve(parentProject, expandTilde(rawProject));
    const targetRoot = await realpath(resolvedInput).catch(() => {
      throw new EngineError("not_found", `Target project folder does not exist: ${rawProject}`);
    });
    if (!existsSync(path.join(targetRoot, PROJECT_FILE))) {
      throw new EngineError("invalid_input", `${rawProject} is not an OhMyGame project (missing ${PROJECT_FILE}).`, { next: `omg new ${rawProject}` });
    }
    if (!(await ProjectRegistry.for(this.#context.home).has(targetRoot))) {
      throw new EngineError("invalid_input", `${rawProject} is not a registered OhMyGame project.`, { next: "omg project list" });
    }
    if (samePath(targetRoot, parentProject) || isWithinPath(parentProject, targetRoot) || isWithinPath(targetRoot, parentProject)) {
      throw new EngineError("invalid_input", "Delegate to a distinct, non-overlapping registered project folder so file checkpoints stay isolated.");
    }

    const workerAgent = input.agent?.trim() || parent.meta.agent;
    const driver = this.#driver(workerAgent);
    if (!this.installed(workerAgent)) {
      throw new EngineError("unavailable", `${driver.title} is not installed on this computer.`);
    }
    options.validateTurn?.(workerAgent, { model: input.model, effort: input.effort, speed: input.speed });

    let existingChild: Chat | undefined;
    if (input.child) {
      existingChild = this.find(targetRoot, input.child);
      if (!existingChild) throw new EngineError("not_found", `No chat ${input.child} in ${targetRoot}.`);
      if (existingChild.meta.parent?.chat !== parent.meta.id || !samePath(existingChild.meta.parent.project, parentProject)) {
        throw new EngineError("unauthorized", `Chat ${input.child} does not belong to this parent chat.`);
      }
      if (existingChild.meta.agent !== workerAgent) {
        throw new EngineError("invalid_input", `Delegated child ${input.child} runs ${existingChild.meta.agent}, not ${workerAgent}.`);
      }
      if (existingChild.turn || existingChild.settling || existingChild.handoff || existingChild.queue.length || existingChild.preparing) {
        throw new EngineError("conflict", `Delegated child ${input.child} is still busy; wait for it or stop it first.`);
      }
    }

    // Atomic reservation BEFORE async human confirmation so concurrent calls cannot oversubscribe capacity or target roots.
    const currentCount = this.#parentReservations.get(parentKey) ?? 0;
    if (currentCount >= MAX_ACTIVE_DELEGATES) {
      throw new EngineError("conflict", `At most ${MAX_ACTIVE_DELEGATES} active delegated workers are allowed per chat; wait for one to finish first.`);
    }
    if (this.#reservedForOtherChat(targetRoot) || this.#projectHasBusyWork(targetRoot, existingChild ? key(targetRoot, existingChild.meta.id) : undefined)) {
      throw new EngineError("conflict", `${path.basename(targetRoot)} already has an active agent or pending delegation.`);
    }

    const token = randomBytes(8).toString("hex");
    this.#parentReservations.set(parentKey, currentCount + 1);
    // Mark `admitting: true` until the worker actually launches so even `existingChild` cannot be mutated, sent to,
    // switched, archived, or deleted while the human approval card is open.
    this.#reservedProjects.set(targetRoot, { token, admitting: true, ...(existingChild ? { chatId: existingChild.meta.id } : {}) });

    let released = false;
    const releaseReservation = () => {
      if (released) return;
      released = true;
      const held = this.#reservedProjects.get(targetRoot);
      if (held?.token === token) this.#reservedProjects.delete(targetRoot);
      const count = (this.#parentReservations.get(parentKey) ?? 1) - 1;
      if (count <= 0) this.#parentReservations.delete(parentKey);
      else this.#parentReservations.set(parentKey, count);
      this.#evictIdleChats();
      this.onReservationReleased?.();
    };

    try {
      const [parentTitle, childTitle] = await Promise.all([
        chosenTitle(parentProject).catch(() => undefined),
        chosenTitle(targetRoot).catch(() => undefined),
      ]);
      const parentProjectName = parentTitle && parentTitle !== UNTITLED_PROJECT ? parentTitle : path.basename(parentProject);
      const childProjectName = childTitle && childTitle !== UNTITLED_PROJECT ? childTitle : path.basename(targetRoot);
      const taskTitle = oneLine(input.title?.trim() || input.text, TITLE_LENGTH);

      // Permission ceiling: never exceed parent, and cap bypass to auto unless explicitly changed by the human in the child chat.
      const parentMode = permissionOf(parent.meta);
      const approvedWorkerMode: ChatPermissionMode = parentMode === "bypass" ? "auto" : parentMode;

      const confirmLines = [
        `Target project: ${childProjectName} (${targetRoot})`,
        `Worker: ${driver.title}${input.model ? ` · ${input.model}` : ""}${input.effort ? ` · effort ${input.effort}` : ""}`,
        `Permission ceiling: ${approvedWorkerMode}`,
        existingChild ? `Continuing worker chat: ${existingChild.meta.id}` : "Starting a new worker chat",
        "",
        oneLine(input.text, 280),
      ];
      const approved = await this.ask(
        parent,
        {
          title: `Delegate to ${driver.title} in ${childProjectName}: ${taskTitle}`,
          detail: confirmLines.join("\n"),
          always: false,
          explicit: true,
          step: { action: "helper", target: taskTitle, helper: { mode: "tracked", role: workerAgent } },
        },
        options.signal,
      );
      if (approved !== "yes") {
        throw new EngineError("cancelled", "Delegation declined.");
      }

      // Revalidate parent turn, permission ceiling, and target/child state after human approval.
      if (parent.turn !== parentTurn || parentTurn.stopWanted || parent.closing || options.signal.aborted) {
        throw new EngineError("cancelled", "Parent turn ended before delegation could start.");
      }
      const liveParentMode = permissionOf(parent.meta);
      const liveWorkerMode: ChatPermissionMode = liveParentMode === "bypass" ? "auto" : liveParentMode;
      const workerMode = minPermission(approvedWorkerMode, liveWorkerMode);

      if (existingChild) {
        if (
          this.#chats.get(key(targetRoot, existingChild.meta.id)) !== existingChild ||
          existingChild.closing ||
          !chatExists(targetRoot, existingChild.meta.id)
        ) {
          throw new EngineError("not_found", `Delegated child ${existingChild.meta.id} is no longer available.`);
        }
        if (existingChild.meta.agent !== workerAgent) {
          throw new EngineError("conflict", `Delegated child ${existingChild.meta.id} now runs ${existingChild.meta.agent}, not ${workerAgent}.`);
        }
        if (existingChild.turn || existingChild.settling || existingChild.handoff || existingChild.queue.length || existingChild.preparing) {
          throw new EngineError("conflict", `Delegated child ${existingChild.meta.id} became busy before delegation could start.`);
        }
      }
      if (this.#projectHasBusyWork(targetRoot, existingChild ? key(targetRoot, existingChild.meta.id) : undefined)) {
        throw new EngineError("conflict", `${path.basename(targetRoot)} became busy before delegation could start.`);
      }

      const child =
        existingChild ??
        this.start(targetRoot, {
          agent: workerAgent,
          title: taskTitle,
          model: input.model,
          effort: input.effort,
          speed: input.speed,
          permission: workerMode,
          parent: {
            project: parentProject,
            chat: parent.meta.id,
            agent: parent.meta.agent,
            projectName: parentProjectName,
            depth: (parent.meta.parent?.depth ?? 0) + 1,
          },
        });
      if (existingChild) {
        const clamped = minPermission(permissionOf(existingChild.meta), workerMode);
        if (clamped !== permissionOf(existingChild.meta)) this.setMode(existingChild, clamped);
      }
      this.#reservedProjects.set(targetRoot, { token, chatId: child.meta.id });

      const helperItemId = parent.takeId();
      const childKey = key(targetRoot, child.meta.id);
      let active!: ActiveDelegation;
      let finishWorker!: () => void;
      const workerDone = new Promise<void>((resolve) => (finishWorker = resolve));

      const handle = this.#context.job(
        "chat_delegate",
        { cwd: targetRoot, subject: `${driver.title} · ${childProjectName}: ${taskTitle}`.slice(0, 200) },
        async (workerSignal, workerProgress) => {
          try {
            const turn = await this.prepareAndSend(
              child,
              async () => ({
                text: input.text,
                ...(input.model ? { model: input.model } : {}),
                ...(input.effort ? { effort: input.effort } : {}),
                ...(input.speed ? { speed: input.speed } : {}),
                delegated: true,
              }),
              (message) => workerProgress(message),
              workerSignal,
            );
            const stopped = workerSignal.aborted || turn.items.some((item) => item.kind === "note" && item.about === "stopped");
            if (stopped) {
              throw new EngineError("cancelled", `Delegated worker ${child.meta.id} (${driver.title} in ${childProjectName}) was stopped.`);
            }
            if (turn.error) {
              throw new EngineError("failed", turn.error, { next: `omg chat show --chat ${child.meta.id}` });
            }
            const reply = [...turn.items]
              .reverse()
              .find((item): item is Extract<ChatItem, { kind: "agent" }> => item.kind === "agent" && Boolean(item.text.trim()))
              ?.text.trim();
            const changesItem = [...turn.items].reverse().find((item): item is Extract<ChatItem, { kind: "changes" }> => item.kind === "changes");
            const changedFiles = changesItem?.files.map((file) => file.path) ?? [];
            const clippedReply = reply && reply.length > DELEGATE_REPLY_LIMIT ? `${reply.slice(0, DELEGATE_REPLY_LIMIT)}\n… (truncated; inspect chat ${child.meta.id} for full transcript)` : reply;
            const summaryLines = [
              `Worker ${driver.title} finished in ${childProjectName} (chat ${child.meta.id}).`,
              ...(changedFiles.length ? [`Changed ${changesItem?.count ?? changedFiles.length} file${(changesItem?.count ?? changedFiles.length) === 1 ? "" : "s"}: ${changedFiles.slice(0, 12).join(", ")}${changedFiles.length > 12 ? ", …" : ""}`] : []),
              ...(clippedReply ? ["", clippedReply] : []),
            ];
            return {
              text: summaryLines.join("\n"),
              data: {
                chat: child.meta.id,
                project: targetRoot,
                projectName: childProjectName,
                agent: child.meta.agent,
                ...(child.meta.model ? { model: child.meta.model } : {}),
                status: child.status,
                outcome: "completed",
                ...(clippedReply ? { reply: clippedReply } : {}),
                changedFiles,
              },
            };
          } finally {
            finishWorker();
          }
        },
        { owner: { chat: parent.meta.id, project: parentProject } },
      );

      const resolvedModel = input.model ?? child.meta.model ?? undefined;
      const resolvedEffort = input.effort ?? child.meta.effort ?? undefined;
      const delegateRef: ChatDelegateRef = {
        project: targetRoot,
        chat: child.meta.id,
        agent: workerAgent,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        jobId: handle.state.id,
        projectName: childProjectName,
      };
      active = {
        jobId: handle.state.id,
        parentProject,
        parentChatId: parent.meta.id,
        parentItemId: helperItemId,
        childProject: targetRoot,
        childChatId: child.meta.id,
        steps: 0,
        recent: [],
        settled: false,
      };
      this.#delegations.set(handle.state.id, active);
      this.#childDelegations.set(childKey, active);

      // Persist the authoritative engine-owned helper item on the parent chat BEFORE returning.
      this.#clearRetrying(parent);
      this.#flush(parent);
      const helperItem: ToolChatItem = {
        id: helperItemId,
        at: now(),
        kind: "tool",
        title: `${driver.title} · ${childProjectName}: ${taskTitle}`,
        status: "running",
        step: {
          action: "helper",
          target: taskTitle,
          helper: {
            mode: "tracked",
            role: workerAgent,
            delegate: delegateRef,
          },
        },
      };
      this.#save(parent, helperItem);
      this.#publishHelperBucket(parent, parent.delegateHelpers, helperItemId, {
        state: "starting",
        lastActivityAt: now(),
      }, true);

      void handle.settled
        .finally(() => {
          active.settled = true;
          this.#delegations.delete(handle.state.id);
          if (this.#childDelegations.get(childKey) === active) this.#childDelegations.delete(childKey);
          this.#settleDelegation(active, handle.state);
        })
        .catch((cause: unknown) => {
          this.#context.log(`delegation ${handle.state.id} settle failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      // Keep the target project reservation until the child turn and checkpoint settling have truly stopped,
      // even when `jobs.cancel()` settles `handle.settled` immediately.
      void Promise.allSettled([handle.settled, workerDone])
        .finally(() => {
          releaseReservation();
        })
        .catch((cause: unknown) => {
          this.#context.log(`delegation ${handle.state.id} release failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });

      return {
        chat: child.meta.id,
        project: targetRoot,
        projectName: childProjectName,
        agent: workerAgent,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        jobId: handle.state.id,
        itemId: helperItemId,
        status: "working",
      };
    } catch (cause) {
      releaseReservation();
      throw cause;
    }
  }

  /** Lists outgoing delegated workers from durable parent helper records, enriched with live status. */
  listDelegates(parent: Chat): ListedDelegate[] {
    const byChild = new Map<string, ListedDelegate>();
    for (const item of parent.items.values()) {
      if (item.kind !== "tool" || item.step?.action !== "helper" || !item.step.helper?.delegate) continue;
      const d = item.step.helper.delegate;
      const liveChild = this.#chats.get(key(d.project, d.chat));
      const candidate = d.jobId ? this.#delegations.get(d.jobId) : undefined;
      const active = this.#ownsDelegation(parent, candidate, item.id, d) ? candidate : undefined;
      const progress = parent.delegateHelpers.progress.get(item.id);
      const status: ChatStatus = liveChild?.status ?? (active ? "working" : "off");
      byChild.set(key(d.project, d.chat), {
        chat: d.chat,
        project: d.project,
        projectName: d.projectName ?? path.basename(d.project),
        agent: d.agent,
        ...(d.model ? { model: d.model } : {}),
        ...(d.effort ? { effort: d.effort } : {}),
        title: item.step.target ?? item.title,
        status,
        ...(item.step.helper.outcome ? { outcome: item.step.helper.outcome } : {}),
        ...(d.jobId && active ? { jobId: d.jobId } : {}),
        ...(status === "waiting" && progress?.activityTitle ? { waiting: progress.activityTitle } : {}),
        updatedAt: liveChild?.updatedAt ?? item.step.helper.finishedAt ?? item.at,
      });
    }
    return [...byChild.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Bridges a delegated child chat's status/step update into the parent chat's ephemeral `chat.helper` progress. */
  #syncDelegateProgress(child: Chat, latestItem?: ChatItem): void {
    const active = this.#childDelegations.get(key(child.project, child.meta.id));
    if (!active || active.settled) return;
    const parent = this.#chats.get(key(active.parentProject, active.parentChatId));
    if (!parent || parent.closing) return;
    if (latestItem?.kind === "tool") {
      const entry: ChatHelperStep = {
        title: latestItem.title,
        status: latestItem.status,
        ...(latestItem.step ? { step: latestItem.step } : {}),
      };
      const existingIdx = active.recent.findIndex((each) => each.id === latestItem.id);
      if (existingIdx >= 0) {
        active.recent[existingIdx] = { id: latestItem.id, entry };
      } else {
        active.steps += 1;
        active.recent.push({ id: latestItem.id, entry });
        if (active.recent.length > MAX_DELEGATE_RECENT_STEPS) active.recent.shift();
      }
    }
    const waitingPrompt =
      child.status === "waiting"
        ? [...child.items.values()]
            .reverse()
            .find((item) => (item.kind === "confirm" && !item.answer) || (item.kind === "questions" && !item.answers && !item.skipped))
        : undefined;
    const waitingTitle =
      waitingPrompt?.kind === "confirm"
        ? waitingPrompt.title
        : waitingPrompt?.kind === "questions"
          ? waitingPrompt.questions[0]?.question
          : undefined;
    const latestTool = [...active.recent].reverse().find((each) => each.entry.status === "running")?.entry;
    const progress: ChatHelperProgress = {
      state: child.status === "waiting" ? "waiting" : "running",
      ...(child.status === "waiting"
        ? { activityTitle: waitingTitle ? oneLine(waitingTitle, 100) : "Needs input" }
        : latestTool?.step
          ? { activity: latestTool.step, activityTitle: oneLine(latestTool.title, 100) }
          : latestTool
            ? { activityTitle: oneLine(latestTool.title, 100) }
            : {}),
      ...(active.steps > 0 ? { steps: active.steps } : {}),
      ...(active.recent.length ? { recent: active.recent.map((each) => ({ ...each.entry })) } : {}),
      lastActivityAt: now(),
    };
    this.#publishHelperBucket(parent, parent.delegateHelpers, active.parentItemId, progress, child.status === "waiting");
  }

  /** Settles a delegated worker's parent helper item once the worker job and its checkpoints finish. */
  #settleDelegation(active: ActiveDelegation, state: JobState): void {
    const parent = this.#chats.get(key(active.parentProject, active.parentChatId));
    if (!parent || parent.closing) return;
    // Clear any pending throttled progress timer BEFORE publishing terminal state so stale live updates never follow settlement.
    this.#publishHelperBucket(parent, parent.delegateHelpers, active.parentItemId, null, true);
    const existing = parent.items.get(active.parentItemId);
    if (existing?.kind !== "tool" || existing.step?.action !== "helper" || !existing.step.helper?.delegate) return;
    const outcome: ChatHelperMeta["outcome"] =
      state.status === "succeeded" ? "completed" : state.status === "cancelled" ? "interrupted" : "failed";
    const status: "done" | "failed" = state.status === "succeeded" ? "done" : "failed";
    const detail =
      state.status === "succeeded"
        ? shortened(state.result?.text ?? "")
        : shortened(state.error?.message ?? (state.status === "cancelled" ? "Delegated worker stopped." : "Delegated worker failed."));
    const finished: ToolChatItem = {
      ...existing,
      status,
      ...(detail ? { detail } : {}),
      step: {
        ...existing.step,
        helper: {
          ...existing.step.helper,
          mode: "tracked",
          outcome,
          ...(active.steps > 0 ? { steps: active.steps } : {}),
          finishedAt: state.finishedAt ?? now(),
        },
      },
    };
    this.#save(parent, finished);
  }

  /** Sends the person's message; resolves when the agent's turn ends, with what changed during it. */
  /** While the agent is busy, the message waits in the chat's queue and goes when the turns before it end. */
  /** Gets a message ready (pictures saved, context read) and sends it; stopped meanwhile, the turn it starts stops at once. */
  async prepareAndSend(chat: Chat, prepare: () => Promise<Outgoing>, progress: (message: string) => void, signal: AbortSignal): Promise<TurnResult> {
    if (this.#releasing.has(chat.project)) {
      throw new EngineError("conflict", `${path.basename(chat.project)} is currently being moved or removed; try again once it finishes.`);
    }
    chat.preparing++;
    const before = chat.placed;
    let placed!: () => void;
    chat.placed = new Promise((resolve) => (placed = resolve));
    let released = false;
    const markPlaced = () => {
      if (released) return;
      released = true;
      placed();
      if (--chat.preparing === 0) chat.stopPrepared = false;
    };
    let message: Outgoing;
    try {
      message = await prepare();
      await before;
    } catch (cause) {
      markPlaced();
      throw cause;
    }
    const sent = this.send(chat, message, progress, signal, markPlaced);
    // In place once queued or its turn begun; also when it ends first (an error before either).
    void sent.then(markPlaced, markPlaced);
    return sent;
  }

  async send(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void): Promise<TurnResult> {
    if (message.delegated) {
      if (this.#releasing.has(chat.project)) {
        throw new EngineError("conflict", `${path.basename(chat.project)} is currently being moved or removed; try again once it finishes.`);
      }
    } else {
      this.assertWritable(chat.project, chat.meta.id);
    }
    // A message to an archived chat brings it back.
    if (chat.meta.archived) await this.archive(chat, false);
    if (chat.turn || chat.settling || chat.handoff || chat.queue.length) {
      const delivery = message.delivery ?? "queue";
      let into: Promise<TurnResult> | undefined;
      if (delivery === "steer" || delivery === "now") {
        const steered = await this.#trySteer(chat, message);
        if (steered) {
          this.onClearLimit?.(chat);
          placed?.();
          progress("Sent into the turn: the agent reads it after its current step.");
          into = steered.into;
        } else if (signal.aborted) {
          throw new EngineError("failed", "Cancelled before it was sent.");
        }
      }
      if (!into && (chat.turn || chat.settling || chat.handoff || chat.queue.length)) {
        const interrupt = delivery === "interrupt" || delivery === "now";
        // Sent now into the turn running (`sendNow`): it ends with that turn; otherwise use any updated queued message.
        const waited = await this.#wait(chat, message, progress, signal, placed, { front: interrupt });
        if ("into" in waited) into = waited.into;
        else message = waited.message;
      }
      if (into) {
        if (signal.aborted) {
          this.stop(chat);
          return into;
        }
        const stop = () => this.stop(chat);
        signal.addEventListener("abort", stop, { once: true });
        return into.finally(() => signal.removeEventListener("abort", stop));
      }
    }
    try {
      return await this.#turn(chat, message, progress, signal, placed);
    } finally {
      this.#next(chat);
      void this.#autoClear(chat.project);
    }
  }

  async #turn(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void): Promise<TurnResult> {
    const { text } = message;
    if (signal.aborted) throw new EngineError("failed", "Cancelled before it was sent.");
    const targetAgent = message.agent && message.agent !== chat.meta.agent ? message.agent : chat.meta.agent;
    const targetModel = message.model ?? (targetAgent !== chat.meta.agent ? chat.meta.others?.[targetAgent]?.model : chat.meta.model);
    if (targetModel?.includes("/")) {
      const owner = targetModel.slice(0, targetModel.indexOf("/"));
      if (
        (this.#drivers[targetAgent]?.providerKeys && disabledProviderOwners(this.#context.home, "pi").has(owner)) ||
        (owner === OHMYGAME_PROVIDER && readDisabledProviders(this.#context.home).has(OHMYGAME_PROVIDER))
      ) {
        throw new EngineError("invalid_input", `Provider ${owner} is disabled in Settings › Providers. Enable it or choose another model.`);
      }
    }
    const prevAgent = chat.meta.agent;
    const prevModel = chat.meta.model ?? null;
    const prevEffort = chat.meta.effort ?? null;
    const prevSpeed = chat.meta.speed ?? null;
    const switched = message.agent && message.agent !== chat.meta.agent ? await this.#switchAgent(chat, message.agent) : undefined;
    if (message.model && message.model !== chat.meta.model) {
      // From the person's own sign-in to OhMyGame's models or back: the agent starts again, set up for the other.
      if (chat.agent && !chat.turn && !this.#drivers[chat.meta.agent]?.providerKeys && isOwnModel(message.model) !== isOwnModel(chat.meta.model ?? undefined)) this.#letGo(chat);
      chat.meta.model = message.model;
      appendMeta(chat.project, chat.meta.id, { model: message.model });
      // Another model has levels and speed tiers of its own: it starts at its own unless the message says otherwise.
      if (chat.meta.effort && message.effort === undefined) message = { ...message, effort: "default" };
      if (chat.meta.speed && message.speed === undefined) message = { ...message, speed: "default" };
    }
    const effort = message.effort === "default" ? null : message.effort;
    if (effort !== undefined && effort !== (chat.meta.effort ?? null)) {
      chat.meta.effort = effort;
      appendMeta(chat.project, chat.meta.id, { effort });
    }
    const speed = message.speed === "default" ? null : message.speed;
    if (speed !== undefined && speed !== (chat.meta.speed ?? null)) {
      chat.meta.speed = speed;
      appendMeta(chat.project, chat.meta.id, { speed });
    }
    const handedOff = chat.handoff;
    chat.handoff = undefined;
    if (
      chat.meta.agent !== prevAgent ||
      (chat.meta.model ?? null) !== prevModel ||
      (chat.meta.effort ?? null) !== prevEffort ||
      (chat.meta.speed ?? null) !== prevSpeed
    ) {
      this.#changed(chat);
    }
    if (handedOff) this.#publishQueue(chat);
    if (!chat.meta.title) {
      chat.meta.title = oneLine(text, TITLE_LENGTH);
      appendMeta(chat.project, chat.meta.id, { title: chat.meta.title });
    }
    this.#ensureAgent(chat);
    this.onClearLimit?.(chat);
    clearTimeout(chat.idle);
    let whole!: (result: TurnResult) => void;
    const finished = new Promise<TurnResult>((resolve) => {
      const items = new Map<string, ChatItem>();
      chat.turn = {
        items,
        startedAt: Date.now(),
        toolStarted: new Map(),
        pendingFiles: [],
        fileHashes: new Map(),
        mediaItems: new Set(),
        helpers: createHelperProgressBucket(),
        retries: 0,
        progress,
        done: (error) => {
          clearTimeout(chat.turn?.stopTimer);
          this.#clearAllHelperProgress(chat);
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
    const folders = message.folders ?? [];
    const agent = chat.agent!;
    const user = this.#add(chat, { kind: "user", text, ...(images.length ? { images: images.map((file) => relativeTo(chat.project, file)) } : {}), ...(files.length ? { files: files.map((file) => relativeTo(chat.project, file)) } : {}), ...(folders.length ? { folders: folders.map((folder) => shownPath(chat.project, folder)) } : {}), ...(message.canvas ? { canvas: message.canvas } : {}), ...(message.elements ? { elements: message.elements } : {}), ...(message.skill ? { skill: true as const } : {}), ...(message.skill && message.style ? { style: true as const } : {}), ...(message.document ? { document: message.document } : {}), ...(message.plan ? { plan: true as const } : {}) }, true);
    this.#status(chat, "working");
    const turn = chat.turn;
    if (turn) {
      turn.user = user.id;
      turn.plan = Boolean(message.plan);
      turn.delegated = Boolean(message.delegated);
      turn.progress("Sent.");
    }
    const planState = message.plan ? { mutated: false } : undefined;
    if (planState) chat.activePlan = planState;
    else this.#markSiblingPlansMutated(chat.project, chat);
    this.#point(chat, { item: user.id, ...(chat.meta.session ? { session: chat.meta.session } : {}) });
    // A session started again without the conversation (chat_edit) is told it with the first message;
    // keep slash control commands (`/compact`, `/review`, …) clean without consuming handoff.
    const control = isSlashControlCommand(text, chat.meta.agent);
    const handoff = control ? "" : (chat.meta.handoff ?? "");
    if (handoff) {
      chat.meta.handoff = null;
      appendMeta(chat.project, chat.meta.id, { handoff: null });
    }
    const stop = () => this.stop(chat);
    signal.addEventListener("abort", stop, { once: true });
    // What the project was before, so the turn's changes can be undone; a failure here doesn't hold up the chat.
    // Skip snapshots for plan turns that overlap a sibling chat working in the same project so the sibling's
    // file edits are never attributed to this read-only plan turn's undo history.
    const skipSnapshot = Boolean(message.plan && this.#otherWorking(chat));
    const beforeResult = skipSnapshot
      ? undefined
      : await this.#takeSnapshot(chat.project).catch((cause: unknown) => {
          this.#dirtyObjects.add(chat.project);
          this.#context.log(`chat ${chat.meta.id}: files not noted: ${cause instanceof Error ? cause.message : String(cause)}`);
          return undefined;
        });
    let createdObjects = (beforeResult?.created ?? 0) > 0;
    let savedCheckpoint = false;
    let settling: Promise<{ item?: ChatItem; created: number; saved: boolean }> | undefined;
    try {
      const skillsBefore = message.skill ? projectSkillFiles(chat.project) : undefined;
      // If the agent was already detached (e.g. stop forced close during snapshot), don't send to the dead session.
      if (chat.agent === agent) {
        // Tell the agent once when the previous turn was stopped by the user; keep slash control commands clean
        // and leave the visible user chat item untouched.
        const interrupted = !control && Boolean(chat.meta.interrupted);
        if (interrupted) this.#clearInterrupted(chat);
        const interruptedNote = interrupted ? (text ? `\n\n${INTERRUPTED_NOTICE}` : INTERRUPTED_NOTICE) : "";
        if (turn) turn.sent = true;
        agent.session.send({ text: text + interruptedNote + this.#resolveContext(chat, message) + handoff, rawText: text, images, ...(files.length ? { files } : {}), ...(folders.length ? { folders } : {}), ...(chat.meta.model ? { model: chat.meta.model } : {}), ...(chat.meta.effort ? { effort: chat.meta.effort } : {}), ...(chat.meta.speed ? { speed: chat.meta.speed } : {}), permission: permissionOf(chat.meta), ...(message.plan ? { plan: true } : {}) });
        if (message.canvasStamp) chat.canvasTold = message.canvasStamp;
        if (!control && chat.pendingStudioDigest && chat.meta.studioDigest !== chat.pendingStudioDigest) {
          chat.meta.studioDigest = chat.pendingStudioDigest;
          try {
            appendMeta(chat.project, chat.meta.id, { studioDigest: chat.pendingStudioDigest });
          } catch (cause) {
            this.#context.log(`chat ${chat.meta.id}: studioDigest not written: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
        // Stopped while the files were noted: the agent had nothing to stop then, so it is stopped now it has the message.
        if (signal.aborted || chat.turn?.stopWanted) this.stop(chat);
      }
      let result: TurnResult;
      try {
        result = await finished;
      } finally {
        signal.removeEventListener("abort", stop);
      }
      if (skillsBefore) result = { ...result, items: [...result.items, ...this.#noteSkills(chat, skillsBefore)] };
      if (!beforeResult || planState?.mutated) return result;
      settling = this.#noteChanges(
        chat,
        beforeResult.files,
        planState ? () => planState.mutated || this.#otherWorking(chat) : undefined,
      );
      chat.settling = settling;
      const settled = await settling;
      if (settled.created > 0) createdObjects = true;
      savedCheckpoint = settled.saved;
      return settled.item ? { ...result, items: [...result.items, settled.item] } : result;
    } finally {
      signal.removeEventListener("abort", stop);
      if (planState && chat.activePlan === planState) chat.activePlan = undefined;
      if (beforeResult) this.#unpinSnapshot(chat.project, beforeResult.files);
      if (!savedCheckpoint && (createdObjects || this.#dirtyObjects.has(chat.project))) {
        await this.#pruneOrphanObjects(chat.project);
      }
      if (settling && chat.settling === settling) chat.settling = undefined;
    }
  }

  /**
   * Waits in the queue until the turns before end; throws when taken out or cancelled first. Resolves with the
   * result of the turn it was sent into instead, when it was (`sendNow`). With `front`, jumps to the head of the queue
   * and stops the active turn so it goes next.
   */
  #wait(chat: Chat, message: Outgoing, progress: (message: string) => void, signal: AbortSignal, placed?: () => void, options?: { front?: boolean }): Promise<{ into: Promise<TurnResult> } | { message: Outgoing }> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        placed?.();
        reject(new EngineError("failed", "Cancelled before it was sent."));
        return;
      }
      const waiting: Waiting = {
        id: `q${++chat.queued}`,
        text: message.text,
        ...(message.images?.length ? { images: message.images.map((file) => relativeTo(chat.project, file)) } : {}),
        ...(message.files?.length ? { files: message.files.map((file) => relativeTo(chat.project, file)) } : {}),
        ...(message.folders?.length ? { folders: message.folders.map((folder) => shownPath(chat.project, folder)) } : {}),
        ...(message.agent ? { agent: message.agent } : {}),
        ...(message.model ? { model: message.model } : {}),
        ...(message.effort ? { effort: message.effort } : {}),
        ...(message.speed ? { speed: message.speed } : {}),
        ...(message.plan ? { plan: true as const } : {}),
        ...(message.skill ? { skill: true as const } : {}),
        at: new Date().toISOString(),
        message,
        release: (go) => {
          signal.removeEventListener("abort", cancel);
          if (go === true) resolve({ message: waiting.message });
          // Wrapped: a promise resolved with a promise would wait for it.
          else if (go) resolve({ into: go });
          else reject(new EngineError("failed", "Taken out of the queue before it was sent.", { reason: "unqueued" }));
        },
      };
      const cancel = () => {
        waiting.cancelled = true;
        this.#unqueue(chat, waiting.id);
        reject(new EngineError("failed", "Cancelled before it was sent."));
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (options?.front) chat.queue.unshift(waiting);
      else chat.queue.push(waiting);
      this.onClearLimit?.(chat);
      placed?.();
      this.#publishQueue(chat);
      if (options?.front) {
        progress(`Stopping the turn; ${waiting.id} goes next.`);
        if (!chat.turn && !chat.settling && !chat.handoff) this.#next(chat);
        else this.stop(chat);
      } else {
        progress(`Queued as ${waiting.id}: it goes when ${chat.queue.length === 1 ? "the agent's turn ends" : "the messages before it are done"} (omg chat unqueue ${waiting.id} --chat ${chat.meta.id} takes it out).`);
      }
    });
  }

  /** After a turn: lets the next queued message go. */
  #next(chat: Chat): void {
    if (chat.handoff) {
      chat.handoff = undefined;
      this.#publishQueue(chat);
    }
    if (!chat.turn && !chat.preparing) chat.stopPrepared = false;
    if (chat.turn || chat.settling) return;
    const next = chat.queue.shift();
    if (!next) return;
    // Keep `next` in `visibleQueue()` until `#turn()` commits its metadata (`chat.changed`) so frontends never see a gap.
    chat.handoff = next;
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

  #hasBlockingPrompt(chat: Chat): boolean {
    if (chat.confirms.size > 0) return true;
    for (const id of chat.questions.keys()) {
      const item = chat.items.get(id);
      if (item?.kind === "questions" && !item.async) return true;
    }
    return false;
  }

  #canSteer(chat: Chat, message: Outgoing): boolean {
    const turn = chat.turn;
    const session = chat.agent?.session;
    // Active read-only plan turns, blocking confirmation/question prompts, slash commands, plan/Skill messages,
    // and agent/model/effort/speed switches all require their own turn.
    return Boolean(turn && !turn.stopWanted && !turn.plan && session?.steer && !this.#hasBlockingPrompt(chat) && canSteerMessage(chat.meta.agent, message));
  }

  /**
   * Attempts to inject `message` into the active turn via the driver's `steer` hook.
   * Returns `{ into }` (wrapped so `async` does not unwrap `turn.whole`) when accepted, or `undefined` when it must run as its own turn.
   */
  async #trySteer(chat: Chat, message: Outgoing): Promise<{ into: Promise<TurnResult> } | undefined> {
    if (!this.#canSteer(chat, message)) return undefined;
    const turn = chat.turn!;
    const session = chat.agent!.session;
    const images = message.images ?? [];
    const files = message.files ?? [];
    const folders = message.folders ?? [];
    const shownImages = images.length ? images.map((file) => relativeTo(chat.project, file)) : undefined;
    const shownFiles = files.length ? files.map((file) => relativeTo(chat.project, file)) : undefined;
    const shownFolders = folders.length ? folders.map((folder) => shownPath(chat.project, folder)) : undefined;
    let recorded = false;
    const record = () => {
      if (recorded || chat.turn !== turn) return;
      recorded = true;
      this.#flush(chat);
      this.#add(chat, {
        kind: "user",
        text: message.text,
        ...(shownImages ? { images: shownImages } : {}),
        ...(shownFiles ? { files: shownFiles } : {}),
        ...(shownFolders ? { folders: shownFolders } : {}),
        ...(message.canvas ? { canvas: message.canvas } : {}),
        ...(message.elements ? { elements: message.elements } : {}),
        ...(message.document ? { document: message.document } : {}),
        steered: true,
      });
    };
    // The reply and the turn's later events can arrive in one read: record at the reply, before those events run.
    const steered = await session
      .steer!(
        {
          text: message.text + this.#resolveContext(chat, message),
          images,
          ...(files.length ? { files } : {}),
          ...(folders.length ? { folders } : {}),
        },
        record,
      )
      .catch(() => false);
    if (!recorded && !(steered && chat.turn === turn)) return undefined;
    if (message.canvasStamp) chat.canvasTold = message.canvasStamp;
    record();
    // Wrapped: resolving an async function directly with `turn.whole` would wait for the turn to finish.
    return { into: turn.whole };
  }

  /**
   * Sends a queued message now. With `delivery: "steer"`, injects into the active turn when eligible without ever
   * stopping it (leaving the item queued if ineligible or refused). With `delivery: "interrupt"`, stops the active
   * turn and puts the message next. When `delivery` is omitted, steers when eligible else stops and sends next.
   */
  async sendNow(chat: Chat, id: string, delivery?: ChatImmediateDelivery): Promise<{ queued: ChatQueued; steered: boolean }> {
    const index = chat.queue.findIndex((waiting) => waiting.id === id);
    if (index < 0) throw new EngineError("not_found", `Chat ${chat.meta.id} has no queued message ${id}; \`omg chat show\` lists them.`);
    const waiting = chat.queue[index]!;
    const effectiveOverrides = queuedEffectiveOverrides(chat.meta, chat.visibleQueue(), index + (chat.handoff ? 1 : 0));
    const { agent: _a, model: _m, effort: _e, speed: _s, ...baseMessage } = waiting.message;
    const effectiveMessage: Outgoing = { ...baseMessage, ...effectiveOverrides };
    const steerable = delivery !== "interrupt" && this.#canSteer(chat, effectiveMessage);
    if (delivery === "steer" && !steerable) {
      return { queued: queuedOf(waiting), steered: false };
    }
    chat.queue.splice(index, 1);
    if (steerable) {
      this.#publishQueue(chat);
      const steered = await this.#trySteer(chat, effectiveMessage);
      if (steered) {
        waiting.release(steered.into);
        return { queued: queuedOf(waiting), steered: true };
      }
      if (waiting.cancelled) {
        if (!chat.turn && !chat.settling && !chat.handoff) this.#next(chat);
        return { queued: queuedOf(waiting), steered: false };
      }
      if (delivery === "steer") {
        chat.queue.splice(Math.min(index, chat.queue.length), 0, waiting);
        this.#publishQueue(chat);
        if (!chat.turn && !chat.settling && !chat.handoff) this.#next(chat);
        return { queued: queuedOf(waiting), steered: false };
      }
    }
    if (index > 0) {
      waiting.message = effectiveMessage;
      if (effectiveOverrides.agent) waiting.agent = effectiveOverrides.agent;
      else delete waiting.agent;
      if (effectiveOverrides.model) waiting.model = effectiveOverrides.model;
      else delete waiting.model;
      if (effectiveOverrides.effort) waiting.effort = effectiveOverrides.effort;
      else delete waiting.effort;
      if (effectiveOverrides.speed) waiting.speed = effectiveOverrides.speed;
      else delete waiting.speed;
    }
    chat.queue.unshift(waiting);
    this.#publishQueue(chat);
    // The turn may have ended while the agent was asked; then nothing else lets the queue move.
    if (!chat.turn && !chat.settling && !chat.handoff) this.#next(chat);
    // When no turn runs, one is settling or starting, and the queue moves on when it ends.
    else this.stop(chat);
    return { queued: queuedOf(waiting), steered: false };
  }

  #publishQueue(chat: Chat): void {
    this.#context.publish("chat.queue", { chat: chat.meta.id, project: chat.project, queued: chat.visibleQueue() } satisfies ChatQueueEvent);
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

  /** Project-relative paths of attachments belonging to queued messages not started yet, so the running turn doesn't claim them. */
  #queuedFiles(project: string): Set<string> {
    const paths = new Set<string>();
    for (const chat of this.#chats.values()) {
      if (chat.project !== project) continue;
      for (const waiting of chat.queue) {
        for (const file of waiting.message.images ?? []) paths.add(relativeTo(project, file));
        for (const file of waiting.message.files ?? []) paths.add(relativeTo(project, file));
      }
    }
    return paths;
  }

  #pinSnapshot(project: string, snap: Snapshot): void {
    let held = this.#inFlightSnapshots.get(project);
    if (!held) this.#inFlightSnapshots.set(project, (held = new Set()));
    held.add(snap);
  }

  #unpinSnapshot(project: string, snap: Snapshot): void {
    const held = this.#inFlightSnapshots.get(project);
    if (!held) return;
    held.delete(snap);
    if (!held.size) this.#inFlightSnapshots.delete(project);
  }

  /** Takes a project snapshot after any history clear/prune, pinning it in `#inFlightSnapshots` before settling. */
  async #takeSnapshot(project: string): Promise<SnapshotResult> {
    while (this.#clearing.has(project)) await this.#clearing.get(project)?.catch(() => {});
    const pending = snapshot(project, this.#queuedFiles(project)).then((result) => {
      this.#pinSnapshot(project, result.files);
      return result;
    });
    let active = this.#snapshotting.get(project);
    if (!active) this.#snapshotting.set(project, (active = new Set()));
    active.add(pending);
    try {
      return await pending;
    } finally {
      active.delete(pending);
      if (!active.size) this.#snapshotting.delete(project);
    }
  }

  /** Reclaims checkpoint objects written by a turn that saved no checkpoint, sparing any held by active turns. */
  async #pruneOrphanObjects(project: string): Promise<void> {
    while (this.#clearing.has(project)) await this.#clearing.get(project)?.catch(() => {});
    const pruning = (async () => {
      const active = this.#snapshotting.get(project);
      if (active?.size) await Promise.allSettled(active);
      const keepShas = new Set<string>();
      for (const held of this.#inFlightSnapshots.get(project) ?? []) {
        for (const sha of Object.values(held)) keepShas.add(sha);
      }
      const { keptInFlight } = await pruneUnreferencedObjects(project, keepShas);
      if (keptInFlight > 0) this.#dirtyObjects.add(project);
      else this.#dirtyObjects.delete(project);
    })().catch((cause: unknown) => {
      this.#context.log(`${project}: unreferenced checkpoint objects not pruned: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
    this.#clearing.set(project, pruning);
    try {
      await pruning;
    } finally {
      if (this.#clearing.get(project) === pruning) this.#clearing.delete(project);
    }
  }

  /** Adds what the turn changed in the project's files, if anything, as an item that can be undone. */
  async #noteChanges(chat: Chat, before: Snapshot, shouldSkip?: () => boolean): Promise<{ item?: ChatItem; created: number; saved: boolean }> {
    let after: Snapshot | undefined;
    let created = 0;
    try {
      const taken = await this.#takeSnapshot(chat.project);
      after = taken.files;
      created = taken.created;
      if (shouldSkip?.()) return { created, saved: false };
      const files = diff(before, after);
      if (!files.length) return { created, saved: false };
      if (files.some((file) => file.path === PROJECT_FILE)) {
        this.#context.publish("project.changed", { project: chat.project, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
      }
      const studioDir = chosenSkillSync(chat.project);
      if (studioDir) {
        const prefix = `${path.relative(chat.project, studioDir).split(path.sep).join("/")}/`;
        if (files.some((file) => file.path.startsWith(prefix))) {
          this.#context.publish("skills.changed", { project: chat.project });
        }
      }
      const checkpoint = await saveCheckpoint(chat.project, before, after);
      // The lines, as OhMyGame's summary shows them (+36 −1), kept per file as well as for the whole turn.
      const diffs = await checkpointDiff(chat.project, checkpoint, undefined, { countsOnly: true });
      const lines = diffs.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 });
      const summary = diffs.slice(0, 200).map((file) => ({
        path: file.path,
        change: file.change,
        ...(file.from ? { from: file.from } : {}),
        ...(file.binary ? { binary: true as const } : {}),
        ...(file.large ? { large: true as const } : {}),
        ...(!file.binary && !file.large && file.change !== "renamed" ? { added: file.added, removed: file.removed } : {}),
        ...(file.binary || file.large || file.change === "renamed" ? { bytes: file.bytes } : {}),
      }));
      return { item: this.#add(chat, { kind: "changes", checkpoint, files: summary, count: files.length, ...lines }), created, saved: true };
    } catch (cause) {
      this.#context.log(`chat ${chat.meta.id}: changes not noted: ${cause instanceof Error ? cause.message : String(cause)}`);
      return { created, saved: false };
    } finally {
      if (after) this.#unpinSnapshot(chat.project, after);
    }
  }

  /** Puts back what a turn changed (undo) or puts the turn's versions again (redo); see checkpoints.ts. */
  async undo(chat: Chat, id: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite"): Promise<{ item: ChatItem; changed: string[]; kept: string[] }> {
    const item = chat.items.get(id);
    if (item?.kind !== "changes") throw new EngineError("not_found", `Chat ${chat.meta.id} has no file changes ${id}; \`omg chat show\` lists them.`);
    this.assertWritable(chat.project, chat.meta.id);
    const working = this.working(chat.project);
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
    this.#markSiblingPlansMutated(chat.project, chat);
    const { changed, kept } = await applyCheckpoint(chat.project, item.checkpoint, direction, conflicts);
    if (changed.includes(PROJECT_FILE)) {
      this.#context.publish("project.changed", { project: chat.project, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
    }
    const updated = this.#change(chat, id, (current) => ({ ...current, undone: direction === "undo", kept: kept.length }) as ChatItem);
    return { item: updated, changed, kept };
  }

  /** Whether another chat in the same project currently has an active or settling turn. */
  #otherWorking(chat: Chat): boolean {
    for (const other of this.#chats.values()) {
      if (other !== chat && other.project === chat.project && (other.turn || other.settling)) return true;
    }
    return false;
  }

  /** Whether an agent is working in the project: its files may be changing, and a snapshot being taken. */
  working(project: string): Chat | undefined {
    return [...this.#chats.values()].find((other) => other.project === project && (other.turn || other.settling));
  }

  /** Chats currently running a turn (`working`) or waiting on the person (`waiting`). */
  active(): ChatStatusEvent[] {
    const out: ChatStatusEvent[] = [];
    for (const chat of this.#chats.values()) {
      if (chat.status === "working" || chat.status === "waiting") {
        out.push({ chat: chat.meta.id, project: chat.project, status: chat.status });
      }
    }
    return out;
  }

  /** Clears the project's file history from before `before` (a time); not while an agent works there. */
  async clearHistory(project: string, before: number): Promise<{ turns: number; bytes: number }> {
    this.assertWritable(project);
    const working = this.working(project);
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
    while (this.#clearing.has(project)) await this.#clearing.get(project)?.catch(() => {});
    const clearing = clearHistory(project, before);
    this.#clearing.set(project, clearing);
    try {
      const result = await clearing;
      this.#dirtyObjects.delete(project);
      return result;
    } finally {
      if (this.#clearing.get(project) === clearing) this.#clearing.delete(project);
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
    if (chat.turn || chat.settling || chat.handoff || chat.queue.length || chat.preparing)
      throw new EngineError("conflict", "The agent is working in this chat; wait for it, or stop it first.", { next: `omg chat stop --chat ${chat.meta.id}` });
    const working = [...this.#chats.values()].find((other) => other.project === chat.project && (other.turn || other.settling || other.handoff || other.queue.length || other.preparing));
    if (working) throw new EngineError("conflict", "An agent is working in this project; wait for it, or stop it first.", { next: `omg chat stop --chat ${working.meta.id}` });
  }

  /**
   * Goes back to just before the person's message `id` and sends it again, as `text` when given: the items since are
   * folded (kept to read), what later turns changed in the files is put back (newest first, as `chat_undo` does), and
   * the agent carries on from that point of its own session when it can, else in a new session told what was said.
   */
  async edit(
    chat: Chat,
    id: string,
    text: string | undefined,
    conflicts: "keep" | "overwrite" | undefined,
    progress: (message: string) => void,
    signal: AbortSignal,
    overrides: Pick<Outgoing, "agent" | "plan" | "model" | "effort" | "speed"> = {},
  ): Promise<TurnResult> {
    const folded = foldedItems(chat.items.values());
    const item = chat.items.get(id);
    if (item?.kind !== "user" || folded.has(id)) throw new EngineError("not_found", `Chat ${chat.meta.id} has no message ${id} to go back to; \`omg chat show\` lists them.`);
    if (item.steered) {
      throw new EngineError("invalid_input", "Mid-turn steered messages share their parent turn's checkpoint and can't be edited on their own; edit the message that started the turn instead.");
    }
    this.assertWritable(chat.project, chat.meta.id);
    if ((this.#parentReservations.get(key(chat.project, chat.meta.id)) ?? 0) > 0) {
      throw new EngineError("conflict", "This chat has active delegated workers; wait for them or stop them before editing earlier messages.");
    }
    this.#mustBeFree(chat);
    const switching = Boolean(overrides.agent && overrides.agent !== chat.meta.agent);
    if (switching) this.#driver(overrides.agent);
    const visible = [...chat.items.values()].filter((each) => !folded.has(each.id));
    for (const changes of visible.filter((each) => Number(each.id) > Number(id) && each.kind === "changes" && !each.undone).reverse()) await this.undo(chat, changes.id, "undo", conflicts);
    await this.#closeAgent(chat);
    const earlier = visible.filter((each) => Number(each.id) < Number(id));
    // A message from before turns were noted has no point to fork at.
    // When switching agents at the rewind point, #switchAgent builds the fresh handoff for the new agent instead.
    const from = switching ? {} : chat.turns.has(id) ? this.#carryOn(chat, earlier, id) : earlier.some((each) => each.kind === "user") ? { handoff: handoffOf(earlier, WENT_BACK, CHECK_FILES, this.#who(chat)) } : {};
    chat.meta.session = null;
    chat.meta.fork = from.fork ?? null;
    chat.meta.handoff = from.handoff ?? null;
    chat.meta.interrupted = null;
    // The other agents' sessions went on past this point: one the chat goes back to starts again, told what was said.
    chat.meta.others = null;
    chat.canvasTold = undefined;
    chat.designTold = undefined;
    appendMeta(chat.project, chat.meta.id, { session: null, fork: chat.meta.fork, handoff: chat.meta.handoff, interrupted: null, others: null });
    const rewound = this.#add(chat, { kind: "rewound", from: id, edited: text !== undefined && text !== item.text });
    const images = (item.images ?? []).map((file) => path.join(chat.project, file));
    const files = (item.files ?? []).map((file) => path.join(chat.project, file));
    const folders = (item.folders ?? []).map((folder) => path.resolve(chat.project, folder));
    const targetPlans = Boolean(this.#drivers[overrides.agent ?? chat.meta.agent]?.plans);
    const plan = overrides.plan !== undefined ? overrides.plan : Boolean(item.plan) && targetPlans;
    const result = await this.send(
      chat,
      {
        text: text ?? item.text,
        images,
        ...(files.length ? { files } : {}),
        ...(folders.length ? { folders } : {}),
        ...(switching ? { agent: overrides.agent } : {}),
        ...(plan ? { plan: true } : {}),
        ...(overrides.model ? { model: overrides.model } : {}),
        ...(overrides.effort ? { effort: overrides.effort } : {}),
        ...(overrides.speed ? { speed: overrides.speed } : {}),
      },
      progress,
      signal,
    );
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
    // Turns start at the messages noted as starting one; a chat from before they were noted, at every non-steered user message.
    const starts = (each: ChatItem) => each.kind === "user" && !each.steered && (chat.turns.size === 0 || chat.turns.has(each.id));
    const at = visible.findIndex((each) => each.id === id);
    const next = visible.findIndex((each, index) => index > at && starts(each));
    const kept = next < 0 ? visible : visible.slice(0, next);
    if (!kept.some((each) => each.kind === "user")) throw new EngineError("invalid_input", "There is nothing to branch from before the first message.");
    const from = this.#carryOn(chat, kept, next < 0 ? undefined : visible[next]!.id);
    const permission = permissionOf(chat.meta);
    const auto = permission === "auto" || permission === "bypass";
    const meta = createChat(chat.project, {
      id: randomBytes(4).toString("hex"),
      agent: chat.meta.agent,
      title: oneLine(`${chat.meta.title || "Chat"} (branch)`, TITLE_LENGTH + 9),
      createdAt: now(),
      ...(chat.meta.model ? { model: chat.meta.model } : {}),
      ...(chat.meta.effort ? { effort: chat.meta.effort } : {}),
      ...(chat.meta.speed ? { speed: chat.meta.speed } : {}),
      permission,
      ...(auto ? { auto: true } : {}),
      ...(chat.meta.panel ? { panel: chat.meta.panel } : {}),
      ...(chat.allowed.size ? { allowed: [...chat.allowed] } : {}),
      ...from,
    });
    // Numbered again from 1: a chat numbers what it adds after what it has.
    // Strip live delegation ownership/running state so a branched chat never controls or duplicates the original's workers.
    const ids = new Map(kept.map((each, index) => [each.id, String(index + 1)]));
    const items = kept.map((each) => {
      const copied = { ...each, id: ids.get(each.id)! } as ChatItem;
      if (copied.kind === "usage") {
        return { ...copied, inherited: true as const };
      }
      if (copied.kind === "tool" && copied.step?.action === "helper" && copied.step.helper?.delegate) {
        const { jobId: _droppedJob, ...delegateRest } = copied.step.helper.delegate;
        const wasRunning = copied.status === "running";
        return {
          ...copied,
          ...(wasRunning ? { status: "done" as const } : {}),
          step: {
            ...copied.step,
            helper: {
              ...copied.step.helper,
              ...(wasRunning && !copied.step.helper.outcome ? { outcome: "unknown" as const } : {}),
              delegate: delegateRest,
            },
          },
        };
      }
      return copied;
    });
    for (const each of items) appendItem(chat.project, meta.id, each);
    const turns = new Map<string, TurnPoint>();
    for (const [item, point] of chat.turns) {
      const copied = ids.get(item);
      if (!copied) continue;
      turns.set(copied, { ...point, item: copied });
      appendTurn(chat.project, meta.id, { ...point, item: copied });
    }
    const branched = new Chat(chat.project, meta, items, items.at(-1)?.at ?? meta.createdAt, turns);
    this.#chats.set(key(chat.project, meta.id), branched);
    this.#changed(branched);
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
    return { handoff: handoffOf(earlier, WENT_BACK, CHECK_FILES, this.#who(chat)) };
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
    if (!this.installed(to, true)) throw this.#notInstalled(to);
    await this.#closeAgent(chat);
    const from = chat.meta.agent;
    const items = [...chat.items.values()];
    const others: Record<string, AgentStay> = { ...chat.meta.others };
    if (chat.meta.session && items.length) others[from] = { session: chat.meta.session, seen: items.at(-1)!.id, ...(chat.meta.model ? { model: chat.meta.model } : {}), ...(chat.meta.effort ? { effort: chat.meta.effort } : {}), ...(chat.meta.speed ? { speed: chat.meta.speed } : {}) };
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
      const changed = [...new Set(since.flatMap((each) => (each.kind === "changes" && !each.undone ? each.files.flatMap((file) => (file.from ? [file.from, file.path] : [file.path])) : [])))];
      if (since.some((each) => each.kind === "user")) handoff = handoffOf(since, BACK, changed.length ? `Files changed since: ${changed.slice(0, 50).join(", ")}${changed.length > 50 ? `, and ${changed.length - 50} more` : ""}. Read them again before relying on what you remember of them.` : "No file changes were recorded in this chat since your last turn.", who, "What was said since you left");
    } else if (visible.some((each) => each.kind === "user")) handoff = handoffOf(visible, JOINED, CHECK_FILES, who);
    const resumed = back && chat.items.has(back.seen) ? back : undefined;
    Object.assign(chat.meta, { session: resumed?.session ?? null, model: resumed?.model ?? null, effort: resumed?.effort ?? null, speed: resumed?.speed ?? null, fork: null, handoff, interrupted: null, others });
    appendMeta(chat.project, chat.meta.id, { agent: to, session: chat.meta.session, model: chat.meta.model, effort: chat.meta.effort, speed: chat.meta.speed, fork: null, handoff, interrupted: null, others });
    return this.#add(chat, { kind: "switched", agent: to, from });
  }

  /** Asks the person during a turn; "no" when there is no turn, or when `signal` aborts first. */
  /**
   * Asks the person in the chat. A question that can be answered "always" has a key, the same for the same thing asked
   * again: the entry, or what the agent's request does exactly (`DriverSink.confirm`). "Always" holds for the rest of
   * the chat, whatever the agent, and the chat answers it from then on: agents are only ever told yes for this once.
   */
  ask(chat: Chat, request: { title: string; detail?: string; always: boolean; key?: string; step?: ChatStep; publishes?: boolean; explicit?: boolean }, signal?: AbortSignal): Promise<ChatAnswer> {
    const key = request.always && !request.explicit ? request.key : undefined;
    if (!chat.turn || signal?.aborted) return Promise.resolve("no");
    // Plan mode is read-only, and explicit prompts (e.g. MCP elicitations) always require direct human confirmation.
    if (!chat.turn.plan && !request.explicit) {
      if (key && (chat.allowed.has(key) || readProjectPermissions(this.#context.home, chat.project).includes(key))) return Promise.resolve("always");
      const mode = permissionOf(chat.meta);
      if (mode === "bypass" || (mode === "auto" && !request.publishes)) {
        chat.turn.progress(`Allowed in ${mode}: ${request.title}`);
        return Promise.resolve("yes");
      }
    }
    this.#clearRetrying(chat);
    this.#flush(chat);
    const item = this.#add(chat, { kind: "confirm", title: request.title, always: Boolean(key), ...(request.detail ? { detail: request.detail } : {}), ...(request.step ? { step: request.step } : {}) });
    this.#status(chat, "waiting");
    chat.turn.progress(`Waiting for a yes: ${request.title} (omg chat answer ${item.id} yes --chat ${chat.meta.id})`);
    if (key) chat.keys.set(item.id, key);
    if (request.publishes) chat.publishing.add(item.id);
    if (request.explicit) chat.explicitConfirms.add(item.id);
    return new Promise<ChatAnswer>((resolve) => {
      chat.confirms.set(item.id, resolve);
      signal?.addEventListener("abort", () => chat.confirms.has(item.id) && this.#answer(chat, item.id, "no", resolve), { once: true });
    });
  }

  /** Stops the current turn; questions still open are answered no, and a hung agent is closed after a grace timeout. */
  stop(chat: Chat): boolean {
    if (!chat.turn || !chat.agent) {
      if (!chat.preparing && !chat.handoff) return false;
      chat.stopPrepared = true;
      return true;
    }
    const turn = chat.turn;
    turn.stopWanted = true;
    chat.agent.session.stop();
    this.#closeQuestions(chat);
    if (!turn.stopTimer) {
      turn.stopTimer = setTimeout(() => {
        if (chat.turn !== turn) return;
        this.#context.log(`chat ${chat.meta.id}: stop timed out after ${this.#stopForceMs}ms; closing agent`);
        void this.#closeAgent(chat);
      }, this.#stopForceMs);
      turn.stopTimer.unref();
    }
    return true;
  }

  /** The agent's questions with choices, during a turn; undefined when there is no turn, or it ends first. */
  askQuestions(chat: Chat, questions: ChatQuestion[], options?: { async?: boolean; explicit?: boolean }): Promise<ChatQuestionAnswers | undefined> {
    if (!chat.turn) return Promise.resolve(undefined);
    this.#clearRetrying(chat);
    this.#flush(chat);
    // The chat.answerAfter setting (default 5 min): each question's one recommended option, picked once no one has answered in time.
    const configured = this.#context.config.get("chat.answerAfter").value;
    const after = configured === "off" ? 0 : Number(configured ?? 300) * 1000;
    const picks = !options?.async && !options?.explicit && after ? recommended(questions) : undefined;
    const item = this.#add(chat, { kind: "questions", questions, ...(picks ? { answerAt: new Date(Date.now() + after).toISOString() } : {}), ...(options?.async ? { async: true as const } : {}) });
    if (picks) {
      const timer = setTimeout(() => chat.questions.has(item.id) && this.#answerQuestions(chat, item.id, picks, true), after);
      timer.unref();
      chat.answerTimers.set(item.id, timer);
    }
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

  /** The person is answering: the recommended answers don't go in by themselves. */
  holdQuestions(chat: Chat, id: string): ChatItem {
    if (!chat.questions.has(id)) throw new EngineError("conflict", `Questions ${id} are no longer waiting.`);
    clearTimeout(chat.answerTimers.get(id));
    chat.answerTimers.delete(id);
    return this.#change(chat, id, (item) => ({ ...item, answerAt: undefined }) as ChatItem);
  }

  #answerQuestions(chat: Chat, id: string, answers: ChatQuestionAnswers | undefined, auto = false): ChatItem {
    const resolve = chat.questions.get(id)!;
    chat.questions.delete(id);
    clearTimeout(chat.answerTimers.get(id));
    chat.answerTimers.delete(id);
    const item = this.#change(chat, id, (item) => ({ ...item, answerAt: undefined, answeredAt: now(), ...(answers ? { answers } : { skipped: true }), ...(auto ? { auto } : {}) }) as ChatItem);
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
      this.#clearRetrying(chat);
      this.#flush(chat);
      this.#closeQuestions(chat);
      this.#finishRunningTools(chat, "failed", true);
      const waiting = chat.queue.map((each) => `"${oneLine(each.text, TITLE_LENGTH)}"`);
      const text = [chat.turn ? "OhMyGame closed during this reply; send again to carry on." : "", waiting.length ? `Not sent before OhMyGame closed: ${waiting.join(", ")}.` : ""];
      this.#add(chat, { kind: "note", text: text.filter(Boolean).join(" ") });
      chat.closing = true;
    }
  }

  async close(): Promise<void> {
    this.#unwatch();
    this.#awake.set(false);
    for (const entry of this.#models.values()) entry.controller?.abort();
    this.#models.clear();
    for (const chat of this.#chats.values()) {
      for (const timer of chat.delegateHelpers.timers.values()) clearTimeout(timer);
      chat.delegateHelpers.timers.clear();
      chat.delegateHelpers.pending.clear();
    }
    await Promise.allSettled([...this.#chats.values()].map((chat) => this.#closeAgent(chat)));
  }

  /** Attaches media files produced by an in-chat job immediately as each job completes, before `job wait` finishes. */
  noteGeneratedFiles(chat: Chat, rawFiles: readonly string[]): void {
    const turn = chat.turn;
    if (!turn || !rawFiles.length) return;
    const valid = mediaFiles(chat.project, rawFiles);
    if (!valid.length) return;
    let target: ToolChatItem | undefined;
    let lastTool: ToolChatItem | undefined;
    for (const item of turn.items.values()) {
      if (item.kind !== "tool" || item.generation) continue;
      lastTool = item;
      if (item.status === "running") target = item;
    }
    target ??= lastTool;
    if (!target) {
      for (const file of valid) {
        if (turn.pendingFiles.length < MAX_STEP_MEDIA && !turn.pendingFiles.includes(file)) turn.pendingFiles.push(file);
      }
      return;
    }
    const merged = uniqueLimited([...(target.files ?? []), ...valid], MAX_STEP_MEDIA);
    const reconciled = this.#reconcileTurnMedia(chat, withFiles(target, merged)) ?? withFiles(target, merged);
    if (!sameStringList(target.files, reconciled.files)) this.#save(chat, reconciled);
  }

  #hasVanishedTurnMedia(chat: Chat): boolean {
    const turn = chat.turn;
    if (!turn || turn.mediaItems.size === 0) return false;
    for (const id of turn.mediaItems) {
      const item = turn.items.get(id);
      if (!item || item.kind !== "tool" || !item.files?.length) continue;
      for (const file of item.files) {
        if (!mediaFileStat(path.join(chat.project, file))) return true;
      }
    }
    return false;
  }

  /**
   * Prunes vanished media files and deduplicates identical copies (e.g. `--save-as` or `cp` from `.ohmygame/media/`
   * into `assets/`) across the active turn's media-bearing tool items. Saves any earlier items whose `files` changed
   * and returns the reconciled `draft` (if given) so the caller saves `draft` once.
   */
  #reconcileTurnMedia(chat: Chat, draft?: ToolChatItem): ToolChatItem | undefined {
    const turn = chat.turn;
    if (!turn) return draft;
    if (turn.mediaItems.size === 0 && !draft?.files?.length) return draft;
    const tools: ToolChatItem[] = [];
    let sawDraft = false;
    for (const id of turn.mediaItems) {
      const item = turn.items.get(id);
      if (!item || item.kind !== "tool") continue;
      const current = draft && item.id === draft.id ? ((sawDraft = true), draft) : item;
      tools.push(current);
    }
    if (draft && !sawDraft && draft.files?.length) {
      tools.push(draft);
    }
    if (!tools.length) return draft;
    const kept = reconcileMediaFiles(
      chat.project,
      tools.map((item) => ({ id: item.id, files: item.files ?? [] })),
      turn.fileHashes,
    );
    for (const item of tools) {
      if (draft && item.id === draft.id) continue;
      const nextFiles = kept.get(item.id) ?? [];
      if (nextFiles.length) turn.mediaItems.add(item.id);
      else turn.mediaItems.delete(item.id);
      if (!sameStringList(item.files, nextFiles)) this.#save(chat, withFiles(item, nextFiles));
    }
    if (!draft) return undefined;
    const draftFiles = kept.get(draft.id) ?? [];
    if (draftFiles.length) turn.mediaItems.add(draft.id);
    else turn.mediaItems.delete(draft.id);
    return withFiles(draft, draftFiles);
  }

  /** Non-empty when a chat in `project` is actively running or owns/is reserved by active delegated workers. */
  busyReason(project: string): string | undefined {
    if (this.#reservedForOtherChat(project)) return "a delegated worker is using it; stop the worker first";
    const held = [...this.#chats.values()].filter((chat) => chat.project === project);
    if (held.some((chat) => chat.turn || chat.settling || chat.handoff || chat.queue.length || chat.preparing)) return "an agent is working in it; stop its chat first";
    if (held.some((chat) => (this.#parentReservations.get(key(chat.project, chat.meta.id)) ?? 0) > 0)) {
      return "one of its chats has active delegated workers; stop them first";
    }
    return undefined;
  }

  /**
   * Before the project's folder moves: not while a turn is running; otherwise its idle agents stop and its chats are
   * forgotten here, to be read again from wherever the project is next.
   */
  async release(project: string): Promise<string | undefined> {
    const busy = this.busyReason(project);
    if (busy) return busy;
    this.#releasing.add(project);
    try {
      const held = [...this.#chats.values()].filter((chat) => chat.project === project);
      await Promise.allSettled(held.map((chat) => this.#closeAgent(chat)));
      const busyAfter = this.busyReason(project);
      if (busyAfter) return busyAfter;
      for (const chat of held) this.#chats.delete(key(project, chat.meta.id));
      for (const cachedKey of this.#commands.keys()) {
        if (cachedKey.startsWith(`${project}\0`)) this.#commands.delete(cachedKey);
      }
      forgetProjectHashes(project);
      forgetProjectChats(project);
      this.#dirtyObjects.delete(project);
      this.#lastActiveProjectPlugins.delete(project);
      return undefined;
    } finally {
      this.#releasing.delete(project);
    }
  }

  #answer(chat: Chat, id: string, answer: ChatAnswer, resolve: (answer: ChatAnswer) => void): ChatItem {
    chat.confirms.delete(id);
    const wasPublishing = chat.publishing.delete(id);
    chat.explicitConfirms.delete(id);
    const key = chat.keys.get(id);
    chat.keys.delete(id);
    const item = this.#change(chat, id, (item) => ({ ...item, answer, answeredAt: now() }) as ChatItem);
    if (chat.turn && chat.confirms.size === 0 && chat.questions.size === 0) this.#status(chat, "working");
    resolve(answer);
    // "Always" persists in engine-owned `<home>/permissions.json` (single authoritative fallback store) and answers matching open questions.
    if (answer === "always" && key) {
      if (!wasPublishing) {
        try {
          addProjectPermission(this.#context.home, chat.project, key);
        } catch (cause) {
          this.#context.log(`chat ${chat.meta.id}: permission rule not saved: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      for (const [other, same] of chat.keys) if (same === key && chat.confirms.has(other)) this.#answer(chat, other, "always", chat.confirms.get(other)!);
    }
    return item;
  }

  /** Agent-exposed OhMyGame MCP tool names (matching `omg mcp`'s `command.join("_").replace('-', "_")`). */
  #ohmygameTools(): Set<string> {
    const tools = new Set<string>();
    for (const entry of this.#context.catalog.document().entries) {
      if (entry.agents === false) continue;
      tools.add(mcpToolName(entry.command));
    }
    return tools;
  }

  #handoffForLostResume(chat: Chat): string | null {
    const items = [...chat.items.values()];
    const folded = foldedItems(items);
    const prior = items.filter((each) => !folded.has(each.id) && each.id !== chat.turn?.user);
    return prior.some((each) => (each.kind === "agent" && Boolean(each.text.trim())) || each.kind === "plan" || each.kind === "changes" || each.kind === "questions")
      ? handoffOf(prior, RESUMED_LOST, CHECK_FILES, this.#who(chat))
      : null;
  }

  #ensureAgent(chat: Chat): { session: DriverSession; ids: Map<string, string> } {
    if (chat.agent) return chat.agent;
    const driver = this.#drivers[chat.meta.agent];
    if (!driver) throw new EngineError("unavailable", `This chat's agent, ${chat.meta.agent}, can't be used here.`);
    if (!this.installed(chat.meta.agent, true)) throw this.#notInstalled(chat.meta.agent);
    const ids = new Map<string, string>();
    const handle = { session: undefined as unknown as DriverSession, ids };
    // Reports from a process that has since been replaced are dropped. Drivers may report while starting.
    const live = () => chat.agent === handle;
    chat.agent = handle;
    chat.restart = false;
    const ours = (item: string) => ids.get(item) ?? ids.set(item, chat.takeId()).get(item)!;
    const forking = Boolean(chat.meta.fork);
    const resuming = Boolean(!forking && chat.meta.session);
    let pendingRestore = resuming || forking;
    const resetLostRestore = () => {
      pendingRestore = false;
      const handoff = this.#handoffForLostResume(chat);
      chat.meta.session = null;
      chat.meta.fork = null;
      chat.meta.handoff = handoff;
      chat.canvasTold = undefined;
      chat.designTold = undefined;
      appendMeta(chat.project, chat.meta.id, { session: null, fork: null, handoff });
    };
    const fallbackHandoff = !chat.meta.handoff ? () => this.#handoffForLostResume(chat) ?? "" : undefined;
    let session: DriverSession;
    const labRun = isSkillLabPanel(chat.meta.panel) && Boolean(chosenSkillSync(chat.project));
    const runCwd = labRun ? ensureSkillSandbox(chat.project) : chat.project;
    const sink: DriverSink = {
      session: (id) => {
        if (!live()) return;
        pendingRestore = false;
        if (chat.meta.session === id && !chat.meta.fork) return;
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
      limits: (limits) => {
        this.#reportLimits(chat.meta.agent, limits, false);
        if (live() && chat.turn && limits.some((limit) => limit.usedPercent >= 100 && limit.resetsAt !== undefined && limit.resetsAt * 1000 > Date.now())) {
          chat.turn.limitHit = true;
        }
      },
      text: (item, delta) => {
        if (!live()) return;
        const id = ours(item);
        let stripper = chat.strippers.get(id);
        if (!stripper) {
          this.#flush(chat);
          stripper = new ThinkingStripper();
          chat.strippers.set(id, stripper);
        }
        const visible = stripper.push(delta);
        if (!visible) return;
        this.#appendAgentText(chat, id, visible, true);
      },
      plan: (item, text) => {
        const cleaned = stripThinking(text);
        if (!live() || !cleaned.trim()) return;
        this.#clearRetrying(chat);
        this.#flush(chat);
        const id = ours(item);
        this.#save(chat, { id, at: chat.items.get(id)?.at ?? now(), kind: "plan", text: cleaned });
        chat.turn?.progress("Proposed a plan");
      },
      todos: (item, todos) => {
        // An empty list clears one the turn has; it doesn't start one.
        if (!live() || (!todos.length && !ids.has(item))) return;
        this.#clearRetrying(chat);
        this.#flush(chat);
        const id = ours(item);
        this.#save(chat, { id, at: chat.items.get(id)?.at ?? now(), kind: "todos", todos });
      },
      retrying: (item, message) => {
        if (!live() || !chat.turn) return;
        chat.turn.retries++;
        this.#flush(chat);
        const id = ours(item);
        const safe = redactDiagnosticText(message, 500, activeProxySecrets(activeProxyRaw())) ?? message;
        const note: ChatItem = { id, at: chat.items.get(id)?.at ?? now(), kind: "note", text: safe, about: "retrying" };
        chat.turn.retrying = { id, key: item };
        // Transient notice: emitted on SSE and held in memory while retrying, never written to `.jsonl`.
        this.#publishItem(chat, this.#remember(chat, note));
        chat.turn.progress(oneLine(safe, 80));
      },
      tool: (item, title, status, detail, step) => {
        if (!live()) return;
        const id = ours(item);
        const existing = chat.items.get(id);
        const upgradingLaunchHelper =
          existing?.kind === "tool" &&
          existing.step?.action === "helper" &&
          (existing.step.helper?.mode === "launch" || existing.step.name === "start") &&
          step?.action === "helper" &&
          step.helper?.mode === "tracked";
        // Once a non-generation tool has settled, a late or reordered `running` tick must never resurrect it or clear its detail,
        // except when a launch-only background helper upgrades into a tracked lifecycle (`task_started`).
        if (existing?.kind === "tool" && !existing.generation && existing.status !== "running" && status === "running" && !upgradingLaunchHelper) return;
        // Never let a trailing `done` update downgrade an already-confirmed failure on a non-generation tool.
        if (existing?.kind === "tool" && !existing.generation && existing.status === "failed" && status === "done") return;
        const late = Boolean(existing && (!chat.turn || !chat.turn.items.has(id)));
        if (!late && status === "running" && chat.turn && !chat.turn.toolStarted.has(id)) chat.turn.toolStarted.set(id, Date.now());
        const started = !late ? chat.turn?.toolStarted.get(id) : undefined;
        if (!late && status !== "running") chat.turn?.toolStarted.delete(id);
        const liveHelper = !late ? chat.turn?.helpers.progress.get(id) : undefined;
        if (!late && status !== "running" && liveHelper) this.#publishHelperProgress(chat, id, null, true);
        const cleanDetail = detail ? stripEncodedMedia(detail) : undefined;
        const receipt = status !== "running" && cleanDetail && generationReceipt(step, cleanDetail);
        const job = receipt && this.#generationJob(chat, receipt);
        const prevFiles = !job && existing?.kind === "tool" ? (existing.files ?? []) : [];
        const pending = !late && !job && chat.turn?.pendingFiles.length ? chat.turn.pendingFiles.splice(0) : [];
        const canMutateFiles = !step?.action || !READ_ONLY_STEP_ACTIONS.has(step.action);
        const produced =
          !late && !job && status === "done"
            ? producedMediaFiles(chat.project, step, cleanDetail, chat.turn?.startedAt, started, canMutateFiles && this.#hasVanishedTurnMedia(chat))
            : [];
        const viewed = !late && !job && status === "done" ? readImageFiles(chat.project, step) : [];
        const merged = uniqueLimited([...prevFiles, ...pending, ...produced, ...viewed], MAX_STEP_MEDIA);
        const persistedDetail = cleanDetail ? shortened(cleanDetail) : existing?.kind === "tool" ? existing.detail : undefined;
        const delegateWait = status !== "running" && cleanDetail ? delegateReceipt(step, cleanDetail, (jobId) => this.#ownsDelegation(chat, this.#delegations.get(jobId))) : undefined;
        const enrichedStep = this.#enrichHelperStep(step, existing?.kind === "tool" ? existing.step : undefined, status, liveHelper?.steps);
        const resolvedStep = delegateWait && enrichedStep ? { ...enrichedStep, waitForJobs: [delegateWait] } : enrichedStep;
        const rawChanged: ToolChatItem = { id, at: existing?.at ?? now(), kind: "tool", title, status, ...(persistedDetail ? { detail: persistedDetail } : {}), ...(resolvedStep ? { step: resolvedStep } : {}), ...(merged.length ? { files: merged } : {}) };
        const tool = job ? this.#trackGeneration(chat, rawChanged, job) : rawChanged;
        const shouldReconcile = !late && (Boolean(tool.files?.length) || (status !== "running" && canMutateFiles && (chat.turn?.mediaItems.size ?? 0) > 0));
        const changed = shouldReconcile ? (this.#reconcileTurnMedia(chat, tool) ?? tool) : tool;
        // Skip redundant identical running writes before flushing open text so noisy ticks never split or corrupt streaming replies.
        if (
          existing?.kind === "tool" &&
          existing.status === "running" &&
          changed.status === "running" &&
          existing.title === changed.title &&
          existing.detail === changed.detail &&
          sameStringList(existing.files, changed.files) &&
          JSON.stringify(existing.step) === JSON.stringify(changed.step) &&
          JSON.stringify(existing.generation) === JSON.stringify(changed.generation)
        ) {
          if (!late) chat.turn?.progress(title);
          return;
        }
        if (!late) {
          this.#clearRetrying(chat);
          // Only flush open streaming text when introducing a new tool item; updating an existing tool in place preserves streaming offsets.
          if (!existing) this.#flush(chat);
          if (changed.files?.length) chat.turn?.mediaItems.add(changed.id);
        }
        this.#save(chat, changed);
        if (!late) chat.turn?.progress(title);
      },
      helperProgress: (item, progress) => {
        if (!live() || !chat.turn) return;
        const id = ours(item);
        const existing = chat.items.get(id);
        if (progress === null) {
          if (chat.turn.helpers.progress.has(id) || chat.turn.helpers.pending.has(id)) {
            this.#publishHelperProgress(chat, id, null, true);
          }
          return;
        }
        if (existing?.kind !== "tool" || existing.status !== "running") return;
        this.#publishHelperProgress(chat, id, progress);
        if (progress.activityTitle) chat.turn.progress(oneLine(`${existing.title} · ${progress.activityTitle}`, 100));
      },
      confirm: (request) => (live() ? this.ask(chat, request) : Promise.resolve("no")),
      questions: (questions, options) => (live() ? this.askQuestions(chat, questions, options) : Promise.resolve(undefined)),
      ended: (outcome) => {
        if (!live()) return;
        this.#clearRetrying(chat);
        this.#flush(chat);
        this.#closeQuestions(chat);
        this.#finishRunningTools(chat, outcome.stopped || outcome.error ? "failed" : "done", Boolean(outcome.stopped));
        this.#reconcileTurnMedia(chat);
        if (outcome.stopped && !chat.closing) {
          this.#add(chat, { kind: "note", text: "Stopped.", about: "stopped" });
          this.#markInterrupted(chat);
        }
        // At a usage limit only on the agent's own subscription (never OhMyGame relay models) and when the turn itself
        // hit a limit (or reported a limit-related error), so stale cached 100% windows never misclassify network/403 errors.
        const isLimitError = Boolean(outcome.error && !outcome.signedOut && !isOwnModel(chat.meta.model ?? undefined) && (chat.turn?.limitHit || LIMIT_ERROR.test(outcome.error)));
        const limitResets = isLimitError ? this.limitAt(chat.meta.agent) : undefined;
        let reportedError = outcome.error;
        if (outcome.error) {
          const { text, diagnostics } = this.#failurePayload(chat, outcome.error, chat.turn?.retries ?? 0, outcome.diagnostics);
          reportedError = text;
          this.#add(chat, {
            kind: "note",
            text,
            about: outcome.signedOut ? "signedOut" : isLimitError ? "limit" : "error",
            ...(limitResets ? { resets: new Date(limitResets).toISOString() } : {}),
            ...(diagnostics ? { diagnostics } : {}),
          });
        }
        // Known at once, not at the next minute's asking: the composer says how to sign in.
        if (outcome.signedOut) {
          this.#auth.set(chat.meta.agent, { at: Date.now(), value: { signedIn: false } });
          chat.restart = true;
        } else if (!outcome.error && !outcome.stopped && !this.#drivers[chat.meta.agent]?.auth && this.#auth.get(chat.meta.agent)?.value?.signedIn === false) {
          this.#auth.delete(chat.meta.agent);
        }
        if (outcome.error && !chat.meta.session) chat.restart = true;
        this.#recordUsage(chat, outcome.usage, chat.turn);
        if (chat.turn?.user && chat.turn.mark && chat.meta.session) this.#point(chat, { item: chat.turn.user, session: chat.meta.session, mark: chat.turn.mark });
        if (pendingRestore && outcome.error && MISSING_SESSION.test(outcome.error)) {
          resetLostRestore();
          chat.restart = true;
        } else if (!outcome.error) {
          pendingRestore = false;
        }
        // Let go before the turn ends, so a queued message starts the agent again with the new settings.
        if (chat.restart) this.#letGo(chat);
        else this.#status(chat, "idle");
        // Cut short by the limit, not a turn that finished as a window filled up. Never auto-continue delegated worker turns.
        if (limitResets !== undefined && !outcome.stopped && !chat.turn?.delegated && this.#context.config.get("chat.autoContinue").value !== "off") this.onLimit?.(chat, limitResets);
        chat.turn?.done(reportedError);
        if (chat.agent) this.#idleLater(chat);
      },
      exited: (error) => {
        if (!live()) return;
        this.#clearRetrying(chat);
        this.#flush(chat);
        const turn = chat.turn;
        const pendingUsage = turn?.sent ? chat.agent?.session.pendingUsage?.() : undefined;
        chat.agent = undefined;
        this.#closeQuestions(chat);
        this.#finishRunningTools(chat, "failed");
        this.#reconcileTurnMedia(chat);
        // If a resumed or forked native session disappeared (e.g. pruned or folder moved), clear it and prepare a handoff so the next retry recovers.
        if (pendingRestore && error && MISSING_SESSION.test(error)) resetLostRestore();
        let reportedError = error;
        if (error) {
          const { text, diagnostics } = this.#failurePayload(chat, error, chat.turn?.retries ?? 0);
          reportedError = text;
          this.#add(chat, { kind: "note", text, about: "error", ...(diagnostics ? { diagnostics } : {}) });
        }
        this.#recordUsage(chat, pendingUsage, turn);
        clearTimeout(chat.idle);
        this.#status(chat, "off");
        chat.turn?.done(reportedError ?? "The agent stopped.");
        if (!chat.agent) removeStaging(stagingFolder(this.#context.home, chat.meta.id, chat.project));
      },
    };
    try {
      this.#lastActiveProjectPlugins.set(chat.project, [...activeProjectPlugins(this.#context.home, chat.project)].sort().join("\0"));
      const plugins = this.#pluginInstructions(chat.project, driver.usesMcp);
      const pluginFolder = !chat.meta.panel ? chosenPluginSync(chat.project) : undefined;
      if (pluginFolder) syncPluginSkill(chat.project);
      const studioOptions = pluginFolder
        ? { relativeFolder: relativePath(chat.project, pluginFolder) || "plugin", usesMcp: Boolean(driver.usesMcp) }
        : undefined;
      const studio = studioOptions ? pluginAuthoringInstructions(studioOptions) : undefined;
      const studioDigest = studioOptions ? pluginStudioDigest(chat.project, studioOptions) : undefined;
      const resuming = Boolean(!chat.meta.fork && chat.meta.session);
      const refreshInstructions = Boolean(resuming && studioDigest && chat.meta.studioDigest !== studioDigest);
      session = driver.start(
        {
          cwd: runCwd,
          ...(chat.meta.fork ? { fork: chat.meta.fork } : chat.meta.session ? { resume: chat.meta.session } : {}),
          ...(fallbackHandoff ? { fallbackHandoff } : {}),
          ...(chat.meta.model ? { model: chat.meta.model } : {}),
          permission: permissionOf(chat.meta),
          ohmygameTools: () => this.#ohmygameTools(),
          env: { OMG_HOME: this.#context.home, OMG_CHAT: chat.meta.id, ...agentPath() },
          ...(chat.meta.agent === "claude" ? { identifyAsOhMyGame: this.identifyClaudeAsOhMyGame } : {}),
          skills: { folders: chatSkills(this.#context.home, chat.project, chat.meta.panel, this.#context.plugins?.snapshot()), staging: stagingFolder(this.#context.home, chat.meta.id, chat.project) },
          mcp: mcpServers(this.#context.home).forAgents(),
          ...(this.#ownInstructions() ? { instructions: this.#ownInstructions() } : {}),
          ...(plugins ? { plugins } : {}),
          ...(studio ? { studio } : {}),
          ...(refreshInstructions ? { refreshInstructions: true } : {}),
        },
        sink,
      );
      chat.pendingStudioDigest = studioDigest;
    } catch (cause) {
      chat.agent = undefined;
      throw cause;
    }
    handle.session = session;
    this.#status(chat, "idle");
    this.#idleLater(chat);
    return chat.agent;
  }

  #markInterrupted(chat: Chat): void {
    chat.meta.interrupted = true;
    try {
      appendMeta(chat.project, chat.meta.id, { interrupted: true });
    } catch (cause) {
      this.#context.log(`chat ${chat.meta.id}: interrupted flag not written: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  #clearInterrupted(chat: Chat): void {
    if (!chat.meta.interrupted) return;
    chat.meta.interrupted = null;
    try {
      appendMeta(chat.project, chat.meta.id, { interrupted: null });
    } catch (cause) {
      this.#context.log(`chat ${chat.meta.id}: interrupted flag not cleared: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  #failurePayload(chat: Chat, error: string, retries: number, driverDiag?: ChatErrorDiagnostics): { text: string; diagnostics?: ChatErrorDiagnostics } {
    const proxyRaw = activeProxyRaw();
    const secrets = activeProxySecrets(proxyRaw);
    const text = redactDiagnosticText(error, 4_000, secrets) ?? error;
    const fromText = extractDiagnosticsFromText(error);
    const model = driverDiag?.model ?? chat.meta.model ?? undefined;
    const inferredProvider = model && model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined;
    const provider = driverDiag?.provider ?? inferredProvider ?? chat.meta.agent;
    const totalRetries = Math.max(driverDiag?.retries ?? 0, retries);
    const detail = driverDiag?.detail && redactDiagnosticText(driverDiag.detail, 1_000, secrets) !== redactDiagnosticText(error, 1_000, secrets) ? driverDiag.detail : undefined;
    const relayMatch = isOwnModel(model)
      ? recentRelayErrors(this.#context.home).match(model, driverDiag?.requestId ?? fromText.requestId)
      : undefined;
    const diagnostics = sanitizeDiagnostics(
      {
        status: driverDiag?.status ?? relayMatch?.status ?? fromText.status,
        provider,
        model,
        requestId: driverDiag?.requestId ?? relayMatch?.requestId ?? fromText.requestId,
        proxy: driverDiag?.proxy ?? proxyRaw,
        retries: totalRetries || undefined,
        code: driverDiag?.code ?? relayMatch?.code ?? fromText.code,
        detail,
        ...(driverDiag?.meta || relayMatch?.meta ? { meta: { ...relayMatch?.meta, ...driverDiag?.meta } } : {}),
      },
      secrets,
    );
    return { text, ...(diagnostics ? { diagnostics } : {}) };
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
    if (agent) this.#endAgent(chat, agent.session);
  }

  #endAgent(chat: Chat, session: DriverSession): void {
    const closing = session
      .close()
      .catch((cause: unknown) => this.#context.log(`chat ${chat.meta.id}: ${cause instanceof Error ? cause.message : String(cause)}`))
      .finally(() => {
        chat.endingAgents.delete(closing);
        if (!chat.agent && chat.endingAgents.size === 0) removeStaging(stagingFolder(this.#context.home, chat.meta.id, chat.project));
      });
    chat.endingAgents.add(closing);
  }

  async #closeAgent(chat: Chat): Promise<void> {
    clearTimeout(chat.idle);
    const agent = chat.agent;
    const turn = chat.turn;
    const userStopped = Boolean(turn?.stopWanted);
    if (agent) {
      if (turn) {
        clearTimeout(turn.stopTimer);
        turn.stopTimer = undefined;
        turn.stopWanted = true;
        agent.session.stop();
      }
      this.#clearRetrying(chat);
      this.#flush(chat);
      this.#closeQuestions(chat);
      this.#finishRunningTools(chat, "failed", userStopped);
      if (turn && userStopped && !chat.closing) {
        this.#add(chat, { kind: "note", text: "Stopped.", about: "stopped" });
        this.#markInterrupted(chat);
      }
      const pendingUsage = turn?.sent && !turn.usageRecorded ? agent.session.pendingUsage?.() : undefined;
      this.#recordUsage(chat, pendingUsage, turn);
      chat.agent = undefined;
      this.#status(chat, "off");
      this.#endAgent(chat, agent.session);
    }
    await Promise.all(chat.endingAgents);
    if (agent) turn?.done(userStopped ? undefined : "The agent was stopped.");
    // Its copies of the Skills go with it; the next start makes them again. Not when a message has started the next
    // process meanwhile (a restart for changed settings): the folder is that one's now.
    if (agent && !chat.agent) removeStaging(stagingFolder(this.#context.home, chat.meta.id, chat.project));
    // Keep the chat being closed pinned so callers like `edit()` can resume it on the same Chat instance.
    this.#evictIdleChats(key(chat.project, chat.meta.id));
  }

  #recordUsage(chat: Chat, usage: ChatUsage | undefined, turn: Turn | undefined): void {
    if (!usage || turn?.usageRecorded) return;
    if (turn) turn.usageRecorded = true;
    this.#add(chat, { kind: "usage", usage, agent: chat.meta.agent, ...(chat.meta.model ? { model: chat.meta.model } : {}) });
  }

  #generationJob(chat: Chat, receipt: { jobId: string; entry: string }) {
    const job = this.#context.chatJob({ chat: chat.meta.id, project: chat.project }, receipt.jobId);
    if (!job || job.state.entry !== receipt.entry || !job.state.cwd || path.isAbsolute(shownPath(chat.project, job.state.cwd))) return;
    job.generation.linked = true;
    return job;
  }

  /** Shell success can mean only that a job was queued, or that the last program in a pipe exited cleanly. */
  #trackGeneration(chat: Chat, item: ToolChatItem, job: { state: JobState; settled: Promise<void> }): ToolChatItem {
    const { state, settled } = job;
    const generation = { jobId: state.id, entry: state.entry };
    if (state.status === "running") {
      void settled
        .then(() => {
          if (chat.closing || this.#chats.get(key(chat.project, chat.meta.id)) !== chat) return;
          const current = chat.items.get(item.id);
          if (current?.kind !== "tool" || current.status !== "running" || current.generation?.jobId !== state.id) return;
          const finished = generationResult(chat.project, current, state);
          this.#save(chat, chat.turn?.items.has(item.id) ? this.#reconcileTurnMedia(chat, finished) ?? finished : finished);
        })
        .catch((cause: unknown) => {
          this.#context.log(`chat ${chat.meta.id}: generation settle failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      return { ...item, generation, status: "running" };
    }
    return generationResult(chat.project, item, state);
  }

  /** Agent tools end with the turn. Generations and delegated workers with engine-owned jobs settle independently. */
  #finishRunningTools(chat: Chat, status: "done" | "failed", stopped = false): void {
    const scope = chat.turn ? [...chat.turn.items.values()] : [...chat.items.values()];
    for (const item of scope) {
      if (item.kind === "tool" && item.status === "running" && !item.generation && !(item.step?.action === "helper" && item.step.helper?.delegate)) {
        const observedSteps = chat.turn?.helpers.progress.get(item.id)?.steps;
        if (chat.turn?.helpers.progress.has(item.id) || chat.turn?.helpers.pending.has(item.id)) {
          this.#publishHelperProgress(chat, item.id, null, true);
        }
        if (item.step?.action === "helper") {
          const isLaunch = item.step.helper?.mode === "launch" || item.step.name === "start";
          // A parent turn ending without a terminal signal from a tracked helper must not fabricate confirmed completion.
          const outcome: ChatHelperMeta["outcome"] | undefined = stopped
            ? "interrupted"
            : status === "failed"
              ? "failed"
              : isLaunch
                ? undefined
                : "unknown";
          const helper: ChatHelperMeta = {
            ...(item.step.helper ?? { mode: isLaunch ? "launch" : "tracked" }),
            mode: isLaunch ? "launch" : "tracked",
            ...(outcome ? { outcome } : {}),
            ...(observedSteps && !item.step.helper?.steps ? { steps: observedSteps } : {}),
            ...(!isLaunch ? { finishedAt: item.step.helper?.finishedAt ?? now() } : {}),
          };
          this.#save(chat, { ...item, status, step: { ...item.step, helper } });
          continue;
        }
        this.#save(chat, { ...item, status });
      }
    }
  }

  /** Preserves durable helper metadata (`role`, `mode`, `steps`, `finishedAt`) across tool updates without writing live ticks to `.jsonl`. */
  #enrichHelperStep(
    step: ChatStep | undefined,
    existingStep: ChatStep | undefined,
    status: "running" | "done" | "failed",
    observedSteps?: number,
  ): ChatStep | undefined {
    const base = step ?? existingStep;
    if (!base || base.action !== "helper") return base;
    const prevMeta = existingStep?.action === "helper" ? existingStep.helper : undefined;
    const nextMeta = step?.action === "helper" ? step.helper : undefined;
    const mode: ChatHelperMeta["mode"] = nextMeta?.mode ?? prevMeta?.mode ?? (base.name === "start" ? "launch" : "tracked");
    const role = nextMeta?.role ?? prevMeta?.role;
    const delegate = nextMeta?.delegate ?? prevMeta?.delegate;
    const steps = nextMeta?.steps ?? (observedSteps && observedSteps > 0 ? observedSteps : prevMeta?.steps);
    const outcome =
      status === "running"
        ? undefined
        : (nextMeta?.outcome ??
            prevMeta?.outcome ??
            (status === "failed" ? "failed" : mode === "tracked" ? "completed" : undefined));
    const finishedAt =
      status === "running"
        ? undefined
        : mode === "tracked"
          ? (nextMeta?.finishedAt ?? prevMeta?.finishedAt ?? now())
          : (nextMeta?.finishedAt ?? prevMeta?.finishedAt);
    if (!nextMeta && !prevMeta && status === "running" && !observedSteps) return base;
    return {
      ...base,
      helper: {
        mode,
        ...(role ? { role } : {}),
        ...(outcome ? { outcome } : {}),
        ...(steps ? { steps } : {}),
        ...(finishedAt ? { finishedAt } : {}),
        ...(delegate ? { delegate } : {}),
      },
    };
  }

  /** Publishes coalesced ephemeral `chat.helper` progress updates for a turn-scoped helper without writing to `.jsonl`. */
  #publishHelperProgress(chat: Chat, id: string, progress: ChatHelperProgress | null, immediate = false): void {
    const turn = chat.turn;
    if (!turn) return;
    this.#publishHelperBucket(chat, turn.helpers, id, progress, immediate, () => chat.turn === turn);
  }

  /** Shared coalesced publisher for both turn-scoped native helpers and cross-turn delegated workers. */
  #publishHelperBucket(
    chat: Chat,
    bucket: HelperProgressBucket,
    id: string,
    progress: ChatHelperProgress | null,
    immediate = false,
    stillValid?: () => boolean,
  ): void {
    if (progress === null) {
      const timer = bucket.timers.get(id);
      if (timer) clearTimeout(timer);
      bucket.timers.delete(id);
      bucket.pending.delete(id);
      bucket.lastSent.delete(id);
      bucket.progress.delete(id);
      this.#context.publish("chat.helper", { chat: chat.meta.id, project: chat.project, item: id, progress: null } satisfies ChatHelperEvent);
      return;
    }
    bucket.progress.set(id, progress);
    const ts = Date.now();
    const last = bucket.lastSent.get(id) ?? 0;
    const remaining = HELPER_PROGRESS_THROTTLE_MS - (ts - last);
    if (immediate || last === 0 || remaining <= 0) {
      const timer = bucket.timers.get(id);
      if (timer) clearTimeout(timer);
      bucket.timers.delete(id);
      bucket.pending.delete(id);
      bucket.lastSent.set(id, ts);
      this.#context.publish("chat.helper", { chat: chat.meta.id, project: chat.project, item: id, progress } satisfies ChatHelperEvent);
      return;
    }
    bucket.pending.set(id, progress);
    if (!bucket.timers.has(id)) {
      const timer = setTimeout(() => {
        bucket.timers.delete(id);
        const queued = bucket.pending.get(id);
        bucket.pending.delete(id);
        if (queued === undefined || (stillValid && !stillValid())) return;
        bucket.lastSent.set(id, Date.now());
        this.#context.publish("chat.helper", { chat: chat.meta.id, project: chat.project, item: id, progress: queued } satisfies ChatHelperEvent);
      }, remaining);
      timer.unref();
      bucket.timers.set(id, timer);
    }
  }

  #clearAllHelperProgress(chat: Chat): void {
    const turn = chat.turn;
    if (!turn) return;
    for (const timer of turn.helpers.timers.values()) clearTimeout(timer);
    turn.helpers.timers.clear();
    turn.helpers.pending.clear();
    turn.helpers.lastSent.clear();
    const ids = [...turn.helpers.progress.keys()];
    turn.helpers.progress.clear();
    for (const id of ids) {
      this.#context.publish("chat.helper", { chat: chat.meta.id, project: chat.project, item: id, progress: null } satisfies ChatHelperEvent);
    }
  }

  /** Removes any active transient retry notice once the turn recovers or ends. */
  #clearRetrying(chat: Chat): void {
    const active = chat.turn?.retrying;
    if (!active) return;
    chat.turn!.retrying = undefined;
    chat.agent?.ids.delete(active.key);
    const previous = chat.items.get(active.id);
    chat.items.delete(active.id);
    chat.turn?.items.delete(active.id);
    if (previous) this.#publishItem(chat, { id: active.id, at: previous.at, kind: "note", text: "", about: "retrying" });
  }

  /** Appends stripped assistant text; opens a new reply only once it has non-whitespace characters, preserving whitespace on real replies. */
  #appendAgentText(chat: Chat, id: string, chunk: string, emitDelta: boolean): void {
    if (!chunk) return;
    const existing = chat.items.get(id);
    if (!chat.open.has(id) && existing?.kind !== "agent") {
      const combined = (chat.pendingWs.get(id) ?? "") + chunk;
      if (!combined.trim()) {
        if (emitDelta) chat.pendingWs.set(id, combined);
        else chat.pendingWs.delete(id);
        return;
      }
      chat.pendingWs.delete(id);
      this.#clearRetrying(chat);
      chat.open.set(id, "");
      const opened = this.#remember(chat, { id, at: now(), kind: "agent", text: "" });
      if (emitDelta) this.#publishItem(chat, opened);
      chunk = combined;
    } else {
      this.#clearRetrying(chat);
      if (!chat.open.has(id)) chat.open.set(id, existing?.kind === "agent" ? existing.text : "");
    }
    const before = chat.open.get(id)!;
    const text = before + chunk;
    chat.open.set(id, text);
    if (emitDelta) {
      this.#context.publish("chat.delta", { chat: chat.meta.id, project: chat.project, item: id, offset: before.length, text: chunk } satisfies ChatDeltaEvent);
    }
  }

  /** Saves the agent's replies still being written, so the record has them before anything after them. */
  #flush(chat: Chat): void {
    for (const [id, stripper] of chat.strippers) {
      const tail = stripper.flush();
      if (tail) this.#appendAgentText(chat, id, tail, false);
    }
    chat.strippers.clear();
    chat.pendingWs.clear();
    for (const [id, text] of chat.open) {
      const item = chat.items.get(id);
      if (item) this.#save(chat, { ...item, text } as ChatItem);
    }
    chat.open.clear();
  }

  #add(chat: Chat, item: DistributiveOmit<ChatItem, "id" | "at">, strict = false): ChatItem {
    const full = { ...item, id: chat.takeId(), at: now() } as ChatItem;
    this.#save(chat, full, strict);
    return full;
  }

  #change(chat: Chat, id: string, change: (item: ChatItem) => ChatItem): ChatItem {
    const item = change(chat.items.get(id)!);
    this.#save(chat, item);
    return item;
  }

  #remember(chat: Chat, item: ChatItem): ChatItem {
    // Late tool updates (such as settled generation jobs or prior-turn tools) must not appear as new activity in the next turn.
    const late = item.kind === "tool" && chat.items.has(item.id) && !chat.turn?.items.has(item.id);
    chat.items.set(item.id, item);
    if (!late) {
      chat.turn?.items.set(item.id, item);
      chat.updatedAt = item.at;
    }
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
        this.#publishItem(chat, this.#remember(chat, { id: chat.takeId(), at: now(), kind: "note", text: `${why} This reply isn't kept.` }));
      }
      return;
    }
    this.#publishItem(chat, this.#remember(chat, item));
    if (chat.meta.parent && (item.kind === "tool" || item.kind === "confirm" || item.kind === "questions")) {
      this.#syncDelegateProgress(chat, item);
    }
  }

  #publishItem(chat: Chat, item: ChatItem): void {
    this.#context.publish("chat.item", { chat: chat.meta.id, project: chat.project, item } satisfies ChatItemEvent);
  }

  #status(chat: Chat, status: ChatStatus): void {
    if (chat.status === status) return;
    const ended = status === "idle" && (chat.status === "working" || chat.status === "waiting");
    chat.status = status;
    this.#awake.set([...this.#chats.values()].some((each) => each.status === "working"));
    this.#context.publish("chat.status", { chat: chat.meta.id, project: chat.project, status } satisfies ChatStatusEvent);
    if (chat.meta.parent && (status === "working" || status === "waiting")) {
      this.#syncDelegateProgress(chat);
    }
    if (ended) this.#context.publish("chat.finished", { chat: chat.meta.id, project: chat.project } satisfies ChatFinishedEvent);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** How a session that starts again from an earlier point is told the conversation before it. */
const WENT_BACK = "This chat resumed from an earlier point without its previous session";
const JOINED = "Another agent had this chat until now, and you join it without its session";
const RESUMED_LOST = "The previous agent session could not be resumed, so you continue in a fresh session with this summary";
const BACK = "You're back in this chat after another agent worked in it; your session has what was said before you left";
const CHECK_FILES = "Check current project files before relying on earlier conclusions.";

/** The folder of the omg that started the engine (`OMG_CLI`) first on the agent's PATH, so its `omg` reaches this engine. */
function agentPath(): { PATH?: string } {
  const cli = process.env.OMG_CLI;
  return cli ? { PATH: [path.dirname(cli), inheritedPath()].filter(Boolean).join(path.delimiter) } : {};
}

const key = (project: string, id: string) => `${project}\0${id}`;
const now = () => new Date().toISOString();
/** What a step returned, as long as a chat keeps it. */
const DETAIL_LENGTH = 2_000;
/** Collapses recognized inline base64 media payloads (data URIs or JSON `"type":"image"|"audio"` `"data"` blobs) before truncation. */
function stripEncodedMedia(text: string): string {
  if (!text.includes("base64,") && !text.includes('"data"')) return text;
  return text
    .replace(/data:(image|audio|video)\/([a-z0-9.+-]+);base64,[A-Za-z0-9+/=\s]{200,}/gi, (_m, kind, subtype) => `[${kind}/${subtype} data omitted]`)
    .replace(/("type"\s*:\s*"(?:image|audio|video)"[^{}]{0,120}"data"\s*:\s*")([A-Za-z0-9+/=]{200,})(")/g, (_m, head, payload, tail) => `${head}[omitted ${payload.length} base64 chars]${tail}`);
}
const shortened = (text: string) => (text.length > DETAIL_LENGTH ? `${text.slice(0, DETAIL_LENGTH - 1)}…` : text);

type ToolChatItem = ChatItem & { kind: "tool" };

/** Pictures, models, sounds and videos a page can show. */
const MEDIA = /\.(?:png|jpe?g|webp|gif|glb|gltf|mp3|wav|ogg|m4a|mp4|webm|mov)$/i;
/** Project images surfaced when an agent explicitly reads them via a `Read` tool call. */
const READ_IMAGE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
/** Read-only step actions never produce new media artifacts. */
const READ_ONLY_STEP_ACTIONS = new Set<ChatStep["action"]>(["read", "list", "search", "web_search", "web_fetch", "todo"]);
/** Slack for filesystems with coarse mtime granularity. */
const MTIME_SLACK_MS = 1_000;
/** Cap on media files attached to a single tool step. */
const MAX_STEP_MEDIA = 16;
/** Only hash files up to 32 MB on same-size collisions so large videos/models never block the event loop. */
const MAX_HASH_BYTES = 32 * 1024 * 1024;

const isInternalMedia = (relPath: string) => relPath.toLowerCase().startsWith(".ohmygame/media/");

function uniqueLimited(files: readonly string[], limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    out.push(file);
    if (out.length >= limit) break;
  }
  return out;
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

function withFiles(item: ToolChatItem, files: readonly string[]): ToolChatItem {
  const { files: _old, ...rest } = item;
  return files.length ? { ...rest, files: [...files] } : rest;
}

function projectRoots(project: string): string[] {
  try {
    const real = realpathSync(project);
    return real === project ? [project] : [project, real];
  } catch {
    return [project];
  }
}

function mediaFiles(project: string, files: readonly string[]): string[] {
  const roots = projectRoots(project);
  return uniqueLimited(files.map((raw) => resolveMediaFile(project, roots, raw)).filter((file): file is string => Boolean(file)), MAX_STEP_MEDIA);
}

/** Tool output can contain media-like names that the filesystem cannot represent or read. */
export function mediaFileStat(file: string) {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    return info?.isFile() ? info : undefined;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ERR_INVALID_ARG_VALUE" || (typeof code === "string" && !code.startsWith("ERR_"))) return undefined;
    throw cause;
  }
}

/** Validates a candidate path as an existing non-empty project media file (excluding ephemeral internal folders). */
function resolveMediaFile(project: string, roots: readonly string[], named: string, since?: number, pattern: RegExp = MEDIA): string | undefined {
  if (!pattern.test(named)) return undefined;
  const full = path.resolve(project, expandTilde(named));
  const relative = roots.map((root) => path.relative(root, full)).find((each) => each && !each.startsWith("..") && !path.isAbsolute(each));
  if (!relative) return undefined;
  const normalized = relative.split(path.sep).join("/");
  const lower = normalized.toLowerCase();
  // Inside .ohmygame/, only .ohmygame/media/ holds generated assets; playtest/browser/chats/checkpoints are ephemeral or internal.
  if ((lower.startsWith(".ohmygame/") && !lower.startsWith(".ohmygame/media/")) || lower.startsWith(".tmp/")) return undefined;
  const st = mediaFileStat(full);
  if (!st || st.size === 0 || (since !== undefined && st.mtimeMs < since)) return undefined;
  return normalized;
}

/**
 * Project image file explicitly read by a completed `read` tool step (project-relative).
 * Checks only `step.target` (never scraping text output) so reading source code that mentions an image path
 * never attaches unrelated thumbnails.
 */
export function readImageFiles(project: string, step: ChatStep | undefined): string[] {
  if (step?.action !== "read" || !step.target) return [];
  const normalized = resolveMediaFile(project, projectRoots(project), step.target.trim(), undefined, READ_IMAGE);
  return normalized ? [normalized] : [];
}

/** Store the job outcome once, with the message in the regular tool detail. */
function generationResult(project: string, item: ToolChatItem, state: JobState): ToolChatItem {
  const generation = { jobId: state.id, entry: state.entry };
  if (state.status === "succeeded" && state.result) {
    const files = mediaFiles(project, state.result.files ?? []);
    return withFiles({ ...item, generation, status: "done", detail: shortened(state.result.text) }, files);
  }
  const error = { code: state.error?.code ?? ("cancelled" as const), provider: state.error?.provider };
  return withFiles({ ...item, generation: { ...generation, error }, status: "failed", detail: shortened(state.error?.message ?? "Generation cancelled.") }, []);
}

/** Matches a driver's raw `chat_delegate` call to its engine-owned delegated worker job id for UI consolidation. */
function delegateReceipt(step: ChatStep | undefined, detail: string, owns: (jobId: string) => boolean): string | undefined {
  const isDelegate =
    (step?.action === "mcp" && (!step.server || step.server === "ohmygame") && step.name === "chat_delegate") ||
    (step?.action === "command" && /^omg\s+chat\s+delegate\b/.test(step.target ?? ""));
  if (!isDelegate) return undefined;
  const ids = new Set(Array.from(detail.matchAll(/(?:\bjob |jobId["']?\s*[:=]\s*["']?|job_id["']?\s*[:=]\s*["']?)([\da-f-]{36})\b/gi), (match) => match[1]!));
  if (ids.size !== 1) return undefined;
  const id = [...ids][0]!;
  return owns(id) ? id : undefined;
}

/** Only use the job id for correlation. The job itself, never the agent's output, supplies its status and error. */
function generationReceipt(step: ChatStep | undefined, detail: string) {
  const media = step?.action === "command" && /^omg\s+gen\s+(\w+)\b/.exec(step.target ?? "")?.[1];
  const canvasGen = step?.action === "command" && /^omg\s+canvas\s+gen\b/.test(step.target ?? "");
  const entry = media ? `gen_${media}` : canvasGen ? "canvas_gen" : step?.action === "mcp" && step.server === "ohmygame" ? step.name : undefined;
  if (!entry || (!entry.startsWith("gen_") && entry !== "canvas_gen")) return;
  const ids = new Set(Array.from(detail.matchAll(/(?:\[job |[Rr]unning as job |omg job wait |"jobId":"|"job_id":")([\da-f-]{36})\b/g), (match) => match[1]!));
  if (ids.size === 1) return { entry, jobId: [...ids][0]! };
}

/** Whether a step collects output from async jobs started earlier in the same turn (e.g. `omg gen image --wait 0` + `omg job wait`). */
function isJobWaitStep(step?: ChatStep): boolean {
  if (!step) return false;
  if (step.action === "mcp" && step.name === "job_wait") return true;
  return step.action === "command" && /\bomg\s+job\s+wait\b/.test(step.target ?? "");
}

/**
 * Media files newly created or modified by a completed tool step (project-relative).
 * Skips read-only steps, untouched pre-existing files, empty files, and ephemeral internal folders
 * (such as `.ohmygame/playtest/`, `.ohmygame/browser/`, `.ohmygame/chats/`, and `.tmp/`).
 * When `includeTurnWindow` is true (e.g. a previously tracked file in this turn vanished during `mv`),
 * widens the mtime window to `turnStartedAt` so renamed files whose `mtime` was preserved are still picked up.
 */
export function producedMediaFiles(
  project: string,
  step: ChatStep | undefined,
  detail: string | undefined,
  turnStartedAt?: number,
  toolStartedAt?: number,
  includeTurnWindow = false,
): string[] {
  if (step && READ_ONLY_STEP_ACTIONS.has(step.action)) return [];
  const since = (includeTurnWindow || isJobWaitStep(step) ? (turnStartedAt ?? toolStartedAt ?? Date.now()) : (toolStartedAt ?? turnStartedAt ?? Date.now())) - MTIME_SLACK_MS;
  const found = new Set<string>();
  // An agent may name the project by its real path (macOS's /private/var for /var).
  const roots = projectRoots(project);
  for (const text of [step?.target, detail])
    for (const word of text?.match(/[^\s"'`()<>[\]{},;]+/g) ?? []) {
      const named = word.replace(/[.:]+$/, "");
      if (found.size >= MAX_STEP_MEDIA) break;
      const normalized = resolveMediaFile(project, roots, named, since);
      if (normalized) found.add(normalized);
    }
  return [...found];
}

/**
 * Reconciles media files across a turn's tool items:
 * 1. Drops paths that no longer exist on disk (e.g. moved or deleted intermediate files).
 * 2. Deduplicates exact paths (anchoring to the earliest step so live tiles don't jump).
 * 3. On exact byte-size collisions (`<= 32 MB`), hashes content with sha256 and collapses duplicate copies
 *    (such as `--save-as` or `cp` from `.ohmygame/media/` to `assets/`), preferring non-`.ohmygame/media/` paths.
 */
export function reconcileMediaFiles(
  project: string,
  entries: readonly { id: string; files: readonly string[] }[],
  hashCache: Map<string, string> = new Map(),
): Map<string, string[]> {
  interface SeenFile {
    itemId: string;
    relPath: string;
    size: number;
    mtimeMs: number;
  }
  const seenPaths = new Set<string>();
  const kept: SeenFile[] = [];
  const bySize = new Map<number, SeenFile[]>();
  for (const entry of entries) {
    for (const relPath of entry.files) {
      if (seenPaths.has(relPath)) continue;
      const st = mediaFileStat(path.join(project, relPath));
      if (!st || st.size === 0) continue;
      seenPaths.add(relPath);
      const record: SeenFile = { itemId: entry.id, relPath, size: st.size, mtimeMs: st.mtimeMs };
      kept.push(record);
      const bucket = bySize.get(st.size);
      if (bucket) bucket.push(record);
      else bySize.set(st.size, [record]);
    }
  }
  const dropped = new Set<string>();
  for (const [size, bucket] of bySize) {
    if (bucket.length < 2 || size > MAX_HASH_BYTES) continue;
    const byHash = new Map<string, SeenFile[]>();
    for (const record of bucket) {
      const cacheKey = `${record.relPath}\0${record.size}\0${record.mtimeMs}`;
      let digest = hashCache.get(cacheKey);
      if (!digest) {
        try {
          digest = createHash("sha256").update(readFileSync(path.join(project, record.relPath))).digest("hex");
          hashCache.set(cacheKey, digest);
        } catch {
          dropped.add(record.relPath);
          continue;
        }
      }
      const group = byHash.get(digest);
      if (group) group.push(record);
      else byHash.set(digest, [record]);
    }
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const nonInternal = group.filter((record) => !isInternalMedia(record.relPath));
      const winner = nonInternal.length ? nonInternal.at(-1)! : group[0]!;
      for (const record of group) {
        if (record.relPath !== winner.relPath) dropped.add(record.relPath);
      }
    }
  }
  const result = new Map<string, string[]>();
  for (const entry of entries) result.set(entry.id, []);
  for (const record of kept) {
    if (!dropped.has(record.relPath)) result.get(record.itemId)!.push(record.relPath);
  }
  return result;
}

function queuedOf({ id, text, images, files, folders, agent, model, effort, speed, plan, skill, at }: ChatQueued): ChatQueued {
  return {
    id,
    text,
    ...(images ? { images } : {}),
    ...(files ? { files } : {}),
    ...(folders ? { folders } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(speed ? { speed } : {}),
    ...(plan ? { plan } : {}),
    ...(skill ? { skill } : {}),
    at,
  };
}

function summaryOf(project: string, meta: ChatMeta, updatedAt: string): ChatSummary {
  const { id, agent, model, effort, speed, title, createdAt, archived, panel, parent } = meta;
  const permission = permissionOf(meta);
  const auto = permission === "auto" || permission === "bypass";
  const parentRef = parent ? { project: parent.project, chat: parent.chat, ...(parent.agent ? { agent: parent.agent } : {}), ...(parent.projectName ? { projectName: parent.projectName } : {}) } : undefined;
  return { id, project, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(speed ? { speed } : {}), title, createdAt, updatedAt, status: "off", permission, ...(auto ? { auto: true as const } : {}), ...(archived ? { archivedAt: archived } : {}), ...(panel ? { panel } : {}), ...(parentRef ? { parent: parentRef } : {}) };
}

/**
 * Each question's recommended option, as the agent marks it in its label ("(Recommended)", Claude Code's and Codex's
 * convention); undefined unless every question takes one answer and has exactly one.
 */
function recommended(questions: ChatQuestion[]): ChatQuestionAnswers | undefined {
  const picks: ChatQuestionAnswers = {};
  for (const question of questions) {
    const marked = question.options.filter((option) => /\((?:recommended|推荐)\)|（推荐）/i.test(option.label));
    if (question.multiple || marked.length !== 1) return undefined;
    picks[question.id] = [marked[0]!.label];
  }
  return picks;
}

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

/** A project-relative path with forward slashes, as items keep them. */
function relativeTo(project: string, file: string): string {
  return path.relative(project, file).split(path.sep).join("/");
}

function activeProxyRaw(): string | undefined {
  return proxyInUse() ?? process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
}

function activeProxySecrets(raw: string | undefined): string[] {
  const candidate = raw ? normalizeProxyUrl(raw) : "";
  if (!candidate) return [];
  try {
    const url = new URL(candidate);
    if (!url.password) return [];
    const secrets = [url.password];
    try {
      const decoded = decodeURIComponent(url.password);
      if (decoded && decoded !== url.password) secrets.push(decoded);
    } catch {
      // Malformed percent-encoding: raw password is already captured.
    }
    return secrets;
  } catch {
    return [];
  }
}

const DISCOVERED_COMMAND_NAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9._:-]*[a-zA-Z0-9_-])?$/;
const OPENCODE_IGNORED_DIRS = new Set(["node_modules", "venv", "__pycache__"]);

function mergeCommands(primary: readonly ChatCommand[], extra: readonly ChatCommand[]): ChatCommand[] {
  if (!extra.length) return [...primary];
  const out = [...primary];
  const seen = new Set(primary.map((command) => command.name.toLowerCase()));
  for (const command of extra) {
    const keyName = command.name.toLowerCase();
    if (seen.has(keyName)) continue;
    seen.add(keyName);
    out.push(command);
  }
  return out;
}

async function readDiscoveredCommand(file: string, fallbackName: string, kind: "skill" | "command" | "opencode"): Promise<ChatCommand | undefined> {
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const { fields: rawFields, body } = parseFrontMatter(content);
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFields)) fields[k.toLowerCase()] = v;
  if (fields["user-invocable"]?.toLowerCase() === "false") return undefined;
  const name = kind === "skill" ? (fields.name?.trim() || fallbackName) : fallbackName;
  if (!DISCOVERED_COMMAND_NAME.test(name)) return undefined;
  const description =
    fields.description?.trim() ||
    (kind === "command"
      ? (body
          .split(/\r?\n/)
          .map((line) => line.replace(/^#+\s*/, "").trim())
          .find(Boolean) ?? "")
      : "");
  const argument = fields["argument-hint"] || undefined;
  return {
    name,
    ...(description ? { description: oneLine(description, 200) } : {}),
    ...(argument ? { argument: oneLine(argument, 80) } : {}),
  };
}

async function sortedEntries(folder: string) {
  try {
    return (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function walkCommandMarkdown(root: string, prefix = "", depth = 0, visited = new Set<string>()): Promise<{ file: string; name: string }[]> {
  if (depth > 4) return [];
  try {
    const real = await realpath(root);
    if (visited.has(real)) return [];
    visited.add(real);
  } catch {
    return [];
  }
  const found: { file: string; name: string }[] = [];
  for (const entry of await sortedEntries(root)) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(root, entry.name);
    const info = entry.isSymbolicLink() ? await stat(full).catch(() => undefined) : entry;
    if (!info) continue;
    if (info.isDirectory()) {
      const nextPrefix = prefix ? `${prefix}:${entry.name}` : entry.name;
      found.push(...(await walkCommandMarkdown(full, nextPrefix, depth + 1, visited)));
    } else if (info.isFile() && entry.name.endsWith(".md")) {
      const base = entry.name.slice(0, -3);
      found.push({ file: full, name: prefix ? `${prefix}:${base}` : base });
    }
  }
  return found;
}

async function walkOpenCodeSkillFiles(directory: string, depth = 0, visited = new Set<string>()): Promise<string[]> {
  try {
    const real = await realpath(directory);
    if (visited.has(real)) return [];
    visited.add(real);
  } catch {
    return [];
  }
  const entries = (await sortedEntries(directory)).filter((entry) => !entry.name.startsWith(".") && !OPENCODE_IGNORED_DIRS.has(entry.name));
  const children = await Promise.all(
    entries.map(async (entry) => {
      const file = path.join(directory, entry.name);
      const info = entry.isSymbolicLink() ? await stat(file).catch(() => undefined) : entry;
      return { name: entry.name, file, isFile: info?.isFile() ?? false, isDirectory: info?.isDirectory() ?? false };
    }),
  );
  const skill = children.find((child) => child.isFile && child.name === "SKILL.md");
  if (skill) return [skill.file];
  const flat = depth === 0 ? children.filter((child) => child.isFile && child.name.endsWith(".md")).map((child) => child.file) : [];
  if (depth >= 6) return flat;
  const nested: string[] = [];
  for (const child of children) {
    if (child.isDirectory) nested.push(...(await walkOpenCodeSkillFiles(child.file, depth + 1, visited)));
  }
  return [...flat, ...nested];
}

/**
 * Discovers project-local agent commands and skills (`.claude/commands`, `.claude/skills`, `.codex/skills`,
 * `.opencode/skills`, `.opencode/skill`, `.opencode/commands`) so slash menus stay complete even when a CLI
 * omits them or runs without a live session.
 */
export async function discoverAgentCommands(agent: string, project: string): Promise<ChatCommand[]> {
  const found: ChatCommand[] = [];
  const push = (command: ChatCommand | undefined) => {
    if (command) found.push(command);
  };
  if (agent === "claude") {
    for (const entry of await walkCommandMarkdown(path.join(project, ".claude", "commands"))) {
      push(await readDiscoveredCommand(entry.file, entry.name, "command"));
    }
    const skillsDir = path.join(project, ".claude", "skills");
    for (const entry of await sortedEntries(skillsDir)) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(skillsDir, entry.name);
      const info = entry.isSymbolicLink() ? await stat(full).catch(() => undefined) : entry;
      if (info?.isDirectory()) push(await readDiscoveredCommand(path.join(full, "SKILL.md"), entry.name, "skill"));
    }
  } else if (agent === "codex") {
    for (const folder of [path.join(project, ".codex", "skills"), path.join(project, PROJECT_SKILLS)]) {
      for (const entry of await sortedEntries(folder)) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(folder, entry.name);
        const info = entry.isSymbolicLink() ? await stat(full).catch(() => undefined) : entry;
        if (info?.isDirectory()) push(await readDiscoveredCommand(path.join(full, "SKILL.md"), entry.name, "skill"));
      }
    }
  } else if (agent === "opencode") {
    for (const entry of await walkCommandMarkdown(path.join(project, ".opencode", "commands"))) {
      push(await readDiscoveredCommand(entry.file, entry.name, "command"));
    }
    for (const root of [
      path.join(project, ".opencode", "skills"),
      path.join(project, ".opencode", "skill"),
      path.join(project, ".claude", "skills"),
      path.join(project, PROJECT_SKILLS),
    ]) {
      for (const file of (await walkOpenCodeSkillFiles(root)).sort()) {
        const id = path.basename(file) === "SKILL.md" ? path.basename(path.dirname(file)) : path.basename(file, ".md");
        push(await readDiscoveredCommand(file, id, "opencode"));
      }
    }
  }
  return mergeCommands([], found);
}
