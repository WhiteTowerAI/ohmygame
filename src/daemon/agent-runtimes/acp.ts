import { randomUUID } from "node:crypto";
import path from "node:path";
import { AcpActivity } from "./acp-activity.js";
import { importCodexImage } from "./codex-images.js";
import type { NativeActivity, QuestionnaireInput } from "../../shared/contracts.js";
import type { ApprovalDecision, ApprovalRequestDetails } from "../../shared/agent-runtimes.js";
import {
  PLANNING_DENIAL,
  record,
  type DriverContext,
} from "./driver-context.js";
import { JsonRpcProcess, rpcErrorCode, rpcErrorData, type JsonRpcHandlers } from "./json-rpc-process.js";
import {
  NativeSessionExpiredError,
  type NativeDriver,
  type NativeToolResult,
  type NativeTurnInput,
  type NativeTurnOutcome,
  type NativeTurnSink,
} from "./native-session.js";
import { AgentRuntimeCompatibilityError } from "./compatibility.js";
import { stageSkills } from "./skills.js";
import { BRIDGE_SERVER_NAME } from "./tool-bridge.js";

// Agent Client Protocol v1 for plugins and v2 for new Codex conversations.
// OhMyGame is the client. It offers no file system or terminal of its own, so
// an agent uses its own tools, and asks before using them as its rules say.

const PROTOCOL_VERSION = 1;
/** The error an agent returns when it needs signing in first. */
const AUTH_REQUIRED = -32000;
/** Codex ACP's error for a missing stored session. */
const SESSION_NOT_FOUND = -32002;
const ACP_CLIENT = { name: "ohmygame", title: "OhMyGame", version: "1" };
/** How long a stopped Codex turn may take to report its end before the conversation stops waiting for it. */
const STOP_GRACE_MS = 1_000;
/** The one model of an agent that offers no choice of model. */
export const ACP_DEFAULT_MODEL = "default";

/** How an ACP agent starts. */
export interface AcpAgent {
  name: string;
  args: readonly string[];
  loginCommand?: string;
  protocolVersion?: 2;
}

export class AcpSignedOutError extends Error {}

/** A connection to an agent that speaks ACP on its stdio. */
export class AcpConnection extends JsonRpcProcess {
  constructor(
    binaryPath: string,
    private readonly agent: AcpAgent,
    cwd: string,
    env: Record<string, string>,
    handlers: JsonRpcHandlers = {},
  ) {
    super(binaryPath, agent.args, cwd, env, agent.name, handlers);
  }

  /** Agrees on the protocol; returns the agent's capabilities. */
  async initialize(timeoutMs?: number): Promise<Record<string, unknown>> {
    const version = this.agent.protocolVersion ?? PROTOCOL_VERSION;
    const result = await this.request(
      "initialize",
      {
        protocolVersion: version,
        ...(version === 2
          ? { capabilities: { elicitation: { form: {} }, session: { compaction: {} } }, info: ACP_CLIENT }
          : {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              clientInfo: ACP_CLIENT,
            }),
      },
      timeoutMs,
    );
    if (result.protocolVersion !== version)
      throw new AgentRuntimeCompatibilityError(
        `${this.name} speaks Agent Client Protocol version ${String(result.protocolVersion)}; OhMyGame needs version ${version}.`,
        `Agent Client Protocol version ${version}`,
      );
    return record(version === 2 ? result.capabilities : result.agentCapabilities) ?? {};
  }
}

/** A session-level choice: a config option, or the older modes and models fields. */
interface Choice {
  /** The config option's id; absent for a mode or model set with its own method. */
  configId?: string;
  current?: string;
  values: Array<{ value: string; name: string }>;
}

/** What a session lets OhMyGame choose. */
export interface AcpChoices {
  model?: Choice;
  thought?: Choice;
  mode?: Choice;
}

/** Reads the model, reasoning and mode choices from a session's answer or update. */
export function acpChoices(session: Record<string, unknown>): AcpChoices {
  const choices: AcpChoices = {};
  const options = Array.isArray(session.configOptions)
    ? session.configOptions
    : [];
  for (const raw of options) {
    const option = record(raw);
    const id = option?.configId ?? option?.id;
    if (option?.type !== "select" || typeof id !== "string") continue;
    const values = selectValues(option.options);
    const choice: Choice = {
      configId: id,
      values,
      ...(typeof option.currentValue === "string"
        ? { current: option.currentValue }
        : {}),
    };
    if (option.category === "model") choices.model ??= choice;
    else if (option.category === "thought_level") choices.thought ??= choice;
    else if (option.category === "mode") choices.mode ??= choice;
  }
  const models = record(session.models);
  if (!choices.model && Array.isArray(models?.availableModels))
    choices.model = {
      values: models.availableModels.flatMap((raw) => {
        const model = record(raw);
        return typeof model?.modelId === "string"
          ? [
              {
                value: model.modelId,
                name: typeof model.name === "string" ? model.name : model.modelId,
              },
            ]
          : [];
      }),
      ...(typeof models.currentModelId === "string"
        ? { current: models.currentModelId }
        : {}),
    };
  const modes = record(session.modes);
  if (!choices.mode && Array.isArray(modes?.availableModes))
    choices.mode = {
      values: modes.availableModes.flatMap((raw) => {
        const mode = record(raw);
        return typeof mode?.id === "string"
          ? [
              {
                value: mode.id,
                name: typeof mode.name === "string" ? mode.name : mode.id,
              },
            ]
          : [];
      }),
      ...(typeof modes.currentModeId === "string"
        ? { current: modes.currentModeId }
        : {}),
    };
  return choices;
}

function selectValues(raw: unknown): Choice["values"] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const item = record(entry);
    if (!item) return [];
    // Grouped options list their own options.
    if (Array.isArray(item.options)) return selectValues(item.options);
    return typeof item.value === "string"
      ? [
          {
            value: item.value,
            name: typeof item.name === "string" ? item.name : item.value,
          },
        ]
      : [];
  });
}

/** A mode that only reads, for planning turns. */
function planningMode(mode: Choice | undefined): string | undefined {
  return mode?.values.find((value) =>
    /^(?:plan|read-?only)$/i.test(value.value) ||
    /^(?:plan|read-?only)$/i.test(value.name),
  )?.value;
}

/** The mode working turns use: the session's own, or, for a session loaded while planning, the first other mode. */
function workingMode(mode: Choice | undefined): string | undefined {
  const plan = planningMode(mode);
  if (mode?.current && mode.current !== plan) return mode.current;
  return mode?.values.find((value) => value.value !== plan)?.value;
}

/**
 * A session's choices after a full list of config options, which replaces the
 * earlier list: a model without thinking levels drops the old model's
 * `thought_level`, which the agent would refuse. Modes and models set with
 * their own methods stay.
 */
function updateChoices(
  previous: AcpChoices,
  update: Record<string, unknown>,
): AcpChoices {
  const kept = Object.entries(previous).filter(([, choice]) => !choice.configId);
  return { ...Object.fromEntries(kept), ...acpChoices(update) };
}

/**
 * The thinking levels each model offers. The config option lists only the
 * current model's; an agent that also names every model and level pair in
 * `models` (Antigravity's `gemini-4-carbon-high`) says which each model has.
 */
function levelsByModel(
  models: Choice["values"],
  levels: string[],
  session: Record<string, unknown>,
): Map<string, string[]> {
  const listed = record(session.models)?.availableModels;
  const variants = new Set(
    (Array.isArray(listed) ? listed : []).flatMap((raw) => {
      const id = record(raw)?.modelId;
      return typeof id === "string" ? [id] : [];
    }),
  );
  const offered = new Map(
    models.map((model) => [
      model.value,
      levels.filter((level) => variants.has(`${model.value}-${level}`)),
    ]),
  );
  // Without any pair listed, every model offers the current one's levels.
  if (![...offered.values()].some((found) => found.length))
    return new Map(models.map((model) => [model.value, levels]));
  for (const [model, found] of offered)
    if (!found.length && !variants.has(model)) offered.set(model, levels);
  return offered;
}

/** The models an agent offers, from a session started only to read them. */
export async function probeAcpModels(
  binaryPath: string,
  agent: AcpAgent,
  env: Record<string, string>,
  directory: string,
  timeoutMs: number,
): Promise<{
  models: Array<{ id: string; name: string; levels: string[] }>;
  signedOut?: true;
}> {
  const connection = new AcpConnection(binaryPath, agent, directory, env);
  try {
    await connection.initialize(timeoutMs);
    let session: Record<string, unknown>;
    try {
      session = await connection.request(
        "session/new",
        { cwd: directory, mcpServers: [] },
        timeoutMs,
      );
    } catch (cause) {
      if (rpcErrorCode(cause) === AUTH_REQUIRED)
        return { models: [], signedOut: true };
      throw cause;
    }
    const choices = acpChoices(session);
    const levels = choices.thought?.values.map((value) => value.value) ?? [];
    const values = choices.model?.values ?? [];
    const byModel = choices.model?.configId
      ? levelsByModel(values, levels, session)
      : undefined;
    const models = values.length
      ? values.map((value) => ({
          id: value.value,
          name: value.name,
          levels: byModel?.get(value.value) ?? levels,
        }))
      : [{ id: ACP_DEFAULT_MODEL, name: agent.name, levels }];
    return { models };
  } finally {
    await connection.stop();
  }
}

interface AcpCall {
  id: string;
  name?: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations: Array<{ path: string }>;
  content: unknown[];
  announced: boolean;
  /** One of OhMyGame's own tools, which the bridge reports instead. */
  bridged: boolean;
  finished: boolean;
  sessionId?: string;
  childTitle?: string;
}

interface AcpTurn {
  sink: NativeTurnSink;
  signal: AbortSignal;
  readOnly: boolean;
  calls: Map<string, AcpCall>;
  /** OhMyGame's tool calls this turn shows, each from when it starts. */
  bridgeCards: Set<string>;
  /** Text and reasoning blocks restart after each tool call. */
  segment: number;
  open: Set<string>;
  complete?: (update: Record<string, unknown>) => void;
  /**
   * Codex recorded this turn's message, so its next idle ends this turn. An
   * idle before then belongs to a turn Codex started or one already stopped.
   */
  inserted?: boolean;
  /** An idle that came before Codex said whether it recorded the message; the answer decides whose it is. */
  pendingIdle?: Record<string, unknown>;
  imports?: Promise<void>[];
  plans?: Map<string, string>;
  terminalOutput?: Map<string, string>;
  /** Codex's own `/compact`, which the driver reports itself. */
  compacting?: boolean;
  /** Compactions Codex started by itself: whether each is still open. */
  compactions?: Map<string, boolean>;
  /** The steps of the agent's own plan last shown, so an unchanged one is not shown again. */
  shownPlan?: string;
  structuredPlanId?: string;
}

/** A turn Codex started by itself, until the conversation takes it. */
interface AgentTurnStart {
  /** The session updates it sent so far. */
  updates: Record<string, unknown>[];
  /** Its end, if it came first. */
  idle?: Record<string, unknown>;
}

interface AcpState {
  connection: AcpConnection;
  sessionId: string;
  capabilities: Record<string, unknown>;
  choices: AcpChoices;
  /** The mode a working turn uses, which a planning turn leaves for a while. */
  workingMode?: string;
  collaboration?: string;
  lifetime: AbortController;
  /**
   * OhMyGame's instructions go with a process's first prompt: as they are to
   * a new session, and as a replacement to a loaded one, since they may have
   * changed since it last heard them (the other agents get them per process).
   */
  instruct: "new" | "again" | false;
  /** Each process stages the Skills afresh, so a continued session hears where they are now. */
  listSkills: boolean;
  /** Whether a turn has heard the session's ID; the agent may start before any turn. */
  reported: boolean;
  /** Codex closed or unloaded the session; the next turn starts the agent again and resumes it. */
  closed?: boolean;
}

/**
 * ACP v2 updates the driver reads, and those it leaves out on purpose. Any
 * other kind is new to OhMyGame and is noted once, so a Codex upgrade that
 * adds one shows in the daemon's log.
 */
const KNOWN_UPDATES = new Set([
  "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update",
  "terminal_update", "terminal_output_chunk", "usage_update", "state_update",
  "subagent_update", "plan_update", "config_option_update", "current_mode_update",
  "compaction_update", "plan",
  // OhMyGame keeps its own copy, title and commands of the conversation.
  "user_message", "user_message_chunk", "agent_message", "agent_thought",
  "session_message", "session_message_chunk", "session_info_update",
  "available_commands_update", "plan_removed", "replay_complete",
  "compaction_summary_chunk", "cursor_update", "prompt_suggestions_update",
]);
const unhandledUpdates = new Set<string>();

function noteUnhandledUpdate(agent: string, kind: unknown): void {
  if (typeof kind !== "string" || KNOWN_UPDATES.has(kind) || unhandledUpdates.has(kind)) return;
  unhandledUpdates.add(kind);
  console.warn(`${agent} sent an ACP session update OhMyGame does not read: ${kind}`);
}

// Tools whose kind says little are matched to OhMyGame's own before they are shown.
const UNCLEAR_KINDS = new Set([undefined, "other", "think"]);

/**
 * Runs a conversation with an agent over the Agent Client
 * Protocol. One process and one ACP session serve the conversation; a later
 * process loads the session again when the agent can.
 */
export class AcpDriver implements NativeDriver {
  #state?: AcpState;
  #starting?: Promise<AcpState>;
  /** The process a start is still setting up, so stopping need not wait for it. */
  #connecting?: AcpConnection;
  #turn?: AcpTurn;
  #loading = false;
  #sessionId?: string;
  #skills?: Promise<string[]>;
  /**
   * Codex's subagents. Each one's tool calls show in the turn that started it
   * (`turn`), while that turn runs; afterwards Codex tasks shows its work.
   */
  #children = new Map<string, { title: string; readOnly: boolean; turn?: AcpTurn }>();
  readonly #activity?: AcpActivity;
  /** A stopped turn that has not reported its end yet; what it still sends is not a turn of Codex's own. */
  #draining = false;
  /** Questions Codex may withdraw, by the id of the request that asked them. */
  readonly #questions = new Map<string | number, AbortController>();
  /** Turns Codex started while the conversation was still closing the preceding turn. */
  readonly #agentTurns: AgentTurnStart[] = [];
  #onAgentTurn?: () => boolean;

  constructor(
    private readonly context: DriverContext,
    private readonly agent: AcpAgent,
  ) {
    this.#sessionId = context.resume;
    if (agent.protocolVersion === 2) this.#activity = context.acpActivity ?? new AcpActivity();
  }

  async runTurn(
    input: NativeTurnInput,
    sink: NativeTurnSink,
    signal: AbortSignal,
  ): Promise<NativeTurnOutcome> {
    const turn: AcpTurn = {
      sink,
      signal,
      readOnly: input.readOnly,
      calls: new Map(),
      bridgeCards: new Set(),
      segment: 0,
      open: new Set(),
      ...(this.agent.protocolVersion === 2 && input.text === "/compact" && !input.images.length ? { compacting: true } : {}),
    };
    this.#turn = turn;
    let submitted = false;
    try {
      const state = await this.#ready();
      if (!state.reported) {
        state.reported = true;
        sink.nativeSession(state.sessionId);
      }
      signal.throwIfAborted();
      await this.#setMode(state, input.readOnly);
      const prompt = await this.#prompt(state, input);
      signal.throwIfAborted();
      state.instruct = false;
      state.listSkills = false;
      const completion = this.agent.protocolVersion === 2
        ? new Promise<Record<string, unknown>>((resolve) => { turn.complete = resolve; })
        : undefined;
      submitted = true;
      this.#draining = false;
      const settled = (async () => {
        const accepted = await state.connection.request(
          "session/prompt",
          { sessionId: state.sessionId, prompt },
          Infinity,
        );
        // Codex reports the message before it answers, so an idle from here on is this turn's.
        turn.inserted = true;
        if (turn.pendingIdle) this.#endTurn(turn, turn.pendingIdle);
        return completion ? await completion : accepted;
      })();
      const response = completion ? await this.#untilStopped(settled, signal) : await settled;
      return await this.#outcome(turn, response);
    } catch (cause) {
      this.#closeText(turn);
      if (cause instanceof NativeSessionExpiredError) throw cause;
      if (signal.aborted) return { status: "aborted" };
      return {
        status: "failed",
        error: cause instanceof Error ? cause.message : String(cause),
        ...(this.agent.protocolVersion === 2 && !submitted && this.#sessionId
          ? { resumable: true, inputAccepted: false as const }
          : {}),
      };
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  /**
   * Runs the turn Codex started by itself, which the conversation took after
   * `onAgentTurn`: what Codex sent before then comes first.
   */
  async runAgentTurn(
    readOnly: boolean,
    sink: NativeTurnSink,
    signal: AbortSignal,
  ): Promise<NativeTurnOutcome> {
    if (this.#turn) return { status: "completed" };
    const pending = this.#agentTurns.shift();
    if (!pending) return { status: "completed" };
    const state = this.#state;
    const turn: AcpTurn = {
      sink,
      signal,
      readOnly,
      calls: new Map(),
      bridgeCards: new Set(),
      segment: 0,
      open: new Set(),
      inserted: true,
    };
    const completion = new Promise<Record<string, unknown>>((resolve) => { turn.complete = resolve; });
    this.#turn = turn;
    try {
      if (state && !state.reported) {
        state.reported = true;
        sink.nativeSession(state.sessionId);
      }
      for (const params of pending.updates) this.#notification("session/update", params, true);
      if (pending.idle) this.#endTurn(turn, pending.idle);
      this.#offerAgentTurn();
      return await this.#outcome(turn, await this.#untilStopped(completion, signal));
    } catch (cause) {
      this.#closeText(turn);
      if (signal.aborted) return { status: "aborted", resumable: true };
      return { status: "failed", error: cause instanceof Error ? cause.message : String(cause), resumable: true };
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  onAgentTurn(handler: (() => boolean) | undefined): void {
    this.#onAgentTurn = handler;
  }

  /** What a turn that reported its end comes to. */
  async #outcome(turn: AcpTurn, response: Record<string, unknown>): Promise<NativeTurnOutcome> {
    const { sink, signal } = turn;
    await Promise.all(turn.imports ?? []);
    this.#closeText(turn);
    for (const [id, markdown] of turn.plans ?? [])
      if (markdown.trim()) sink.proposedPlan(id, markdown);
    const usage = record(response.usage);
    if (usage)
      sink.spent({
        input: count(usage.inputTokens),
        output: count(usage.outputTokens),
        cacheRead: count(usage.cachedReadTokens),
        cacheWrite: count(usage.cachedWriteTokens),
      });
    switch (response.stopReason) {
      case "cancelled":
        return { status: "aborted", resumable: true };
      case "error":
        return { status: "failed", error: String(record(response.error)?.message ?? "Codex did not finish the turn"), resumable: true };
      case "refusal":
        return {
          status: "failed",
          error: `${this.agent.name} refused to continue this request`,
        };
      default:
        // end_turn, or a limit of the agent's own: what it wrote stands.
        return signal.aborted
          ? { status: "aborted", resumable: true }
          : { status: "completed" };
    }
  }

  /**
   * The turn's end, or once the person stops it, the end Codex reports within
   * a moment. A turn still finishing after that ends here without stopping
   * Codex, so the background work it runs carries on.
   */
  async #untilStopped(
    settled: Promise<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    let cleanup = () => {};
    const stopped = new Promise<undefined>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = () => {
        timer = setTimeout(() => resolve(undefined), STOP_GRACE_MS);
        timer.unref?.();
      };
      cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wait);
      };
      if (signal.aborted) wait();
      else signal.addEventListener("abort", wait, { once: true });
    });
    try {
      const response = await Promise.race([settled, stopped]);
      if (response) return response;
    } finally {
      cleanup();
    }
    settled.catch(() => {});
    this.#draining = true;
    return { stopReason: "cancelled" };
  }

  /** Starts the agent and its session; the session's first prompt still carries the instructions. */
  async warm(): Promise<void> {
    await this.#ready();
  }

  async interrupt(): Promise<void> {
    const state = this.#state;
    if (!state || !this.#turn) return;
    try {
      state.connection.notify("session/cancel", { sessionId: state.sessionId });
    } catch {
      // A stopped agent has nothing left to cancel.
    }
  }

  hasBackgroundWork(): boolean {
    return this.#activity?.hasBackgroundWork ?? false;
  }

  nativeActivity(): NativeActivity | undefined {
    return this.#activity?.snapshot();
  }

  answerNativeApproval(requestId: string, decision: ApprovalDecision): boolean {
    return this.#activity?.answer(requestId, decision) ?? false;
  }

  async cancelNativeTask(id: string): Promise<void> {
    const state = this.#state;
    if (!state || !this.#activity) throw new Error("The native agent is disconnected");
    await this.#activity.cancel(id, async ({ sessionId, terminalId }) => {
      if (terminalId !== undefined)
        await state.connection.request("terminal/cancel", { sessionId, terminalId });
      else
        state.connection.notify("session/cancel", { sessionId });
    });
  }

  async dispose(): Promise<void> {
    // A start waiting on the agent ends now; stopping its process fails what it waits for.
    await this.#connecting?.stop();
    const state = this.#state ?? (await this.#starting?.catch(() => undefined));
    this.#state = undefined;
    this.#starting = undefined;
    this.#agentTurns.length = 0;
    if (!state) return;
    state.lifetime.abort();
    this.#activity?.disconnect();
    this.#turn?.complete?.({ stopReason: "cancelled" });
    await state.connection.stop();
  }

  #ready(): Promise<AcpState> {
    const current = this.#state;
    if (current?.connection.process.running && !current.closed) return Promise.resolve(current);
    return (this.#starting ??= (async () => {
      if (current?.closed) {
        this.#state = undefined;
        current.lifetime.abort();
        this.#activity?.disconnect();
        await current.connection.stop();
      }
      return this.#start();
    })().finally(() => {
      this.#starting = undefined;
    }));
  }

  async #start(): Promise<AcpState> {
    const { context, agent } = this;
    const lifetime = new AbortController();
    const v2 = agent.protocolVersion === 2;
    this.#children.clear();
    const env = { ...context.env };
    if (v2) {
      const config = record(JSON.parse(env.CODEX_CONFIG ?? "{}")) ?? {};
      const bridge = await this.#registerBridge(lifetime.signal);
      // Match dynamic tools: OhMyGame's tool bridge applies its own permissions.
      // Configure the HTTP server directly so Codex doesn't add a second approval.
      env.CODEX_CONFIG = JSON.stringify({
        ...config,
        mcp_servers: {
          ...record(config.mcp_servers),
          [BRIDGE_SERVER_NAME]: {
            url: bridge.url,
            http_headers: { Authorization: `Bearer ${bridge.token}` },
            default_tools_approval_mode: "approve",
            required: true,
          },
        },
      });
    }
    const connection = new AcpConnection(
      context.binaryPath,
      agent,
      context.workspacePath,
      env,
      {
        ...(context.processDirectory
          ? { processDirectory: context.processDirectory }
          : {}),
        notification: (method, params) => { if (!lifetime.signal.aborted) this.#notification(method, params); },
        request: (method, params, requestId) => this.#request(method, params, requestId),
        exit: (failure) => {
          lifetime.abort();
          if (this.#state?.connection === connection) {
            this.#activity?.disconnect();
            const pending = this.#agentTurns.at(-1);
            if (pending) pending.idle ??= { stopReason: "error", error: { message: failure } };
            this.#turn?.complete?.({ stopReason: "error", error: { message: failure } });
            this.#state = undefined;
          }
        },
      },
    );
    this.#connecting = connection;
    try {
      const capabilities = await connection.initialize();
      const sessionCapabilities = record(capabilities.session);
      const mcp = record(v2 ? sessionCapabilities?.mcp : capabilities.mcpCapabilities);
      const supportsHttp = v2 ? record(mcp?.http) !== undefined : mcp?.http === true;
      const mcpServers: unknown[] = [];
      if (v2 && (!supportsHttp || !context.httpBridge))
        throw new Error("Codex ACP did not provide the HTTP MCP support required by OhMyGame tools");
      if (!v2 && supportsHttp && context.httpBridge) {
        const bridge = await this.#registerBridge(lifetime.signal);
        mcpServers.push({
          type: "http",
          name: BRIDGE_SERVER_NAME,
          url: bridge.url,
          headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }],
        });
      }
      const resume = this.#sessionId;
      const setup = {
        cwd: context.workspacePath,
        mcpServers,
        ...(v2 && context.instructions.trim() ? { systemPrompt: { mode: "append", content: [{ type: "text", text: context.instructions }] } } : {}),
      };
      let session: Record<string, unknown>;
      let sessionId: string;
      if (resume) {
        const sessions = record(capabilities.sessionCapabilities);
        const method =
          v2 ? "session/resume" :
          capabilities.loadSession === true
            ? "session/load"
            : record(sessions?.resume)
              ? "session/resume"
              : undefined;
        if (!method)
          throw new NativeSessionExpiredError(
            `${agent.name} cannot continue an earlier session`,
          );
        // Loading replays the session's history, which the conversation already shows.
        this.#loading = !v2;
        try {
          session = await connection.request(method, { sessionId: resume, ...setup });
        } catch (cause) {
          const code = rpcErrorCode(cause);
          if (code === AUTH_REQUIRED) throw this.#signedOut();
          // A transient failure or a session held by another client can be retried with the same ID.
          if (v2 && code !== SESSION_NOT_FOUND && record(rpcErrorData(cause))?.reason !== "archived") throw cause;
          throw new NativeSessionExpiredError(
            cause instanceof Error ? cause.message : String(cause),
          );
        } finally {
          this.#loading = false;
        }
        sessionId = resume;
      } else {
        try {
          session = await connection.request("session/new", setup);
        } catch (cause) {
          if (rpcErrorCode(cause) === AUTH_REQUIRED) throw this.#signedOut();
          throw cause;
        }
        if (typeof session.sessionId !== "string")
          throw new Error(`${agent.name} did not start a session`);
        sessionId = session.sessionId;
      }
      const choices = acpChoices(session ?? {});
      const state: AcpState = {
        connection,
        sessionId,
        capabilities,
        choices,
        lifetime,
        instruct: v2 ? false : resume ? "again" : "new",
        listSkills: true,
        reported: false,
        workingMode: v2 ? context.env.INITIAL_AGENT_MODE : workingMode(choices.mode),
      };
      await this.#choose(state, "model", context.model, "session/set_model", "modelId");
      if (context.reasoningLevel)
        await this.#choose(state, "thought", context.reasoningLevel);
      if (v2 && Array.isArray(session.configOptions)) {
        const fast = session.configOptions.map(record).find((option) => option?.configId === "fast-mode");
        if (fast && fast.currentValue !== Boolean(context.fastMode))
          await this.#setConfig(state, "fast-mode", Boolean(context.fastMode));
      }
      this.#sessionId = sessionId;
      this.#state = state;
      return state;
    } catch (cause) {
      lifetime.abort();
      this.#activity?.disconnect();
      await connection.stop();
      throw cause;
    } finally {
      if (this.#connecting === connection) this.#connecting = undefined;
    }
  }

  #registerBridge(signal: AbortSignal) {
    if (!this.context.httpBridge) throw new Error("The OhMyGame MCP bridge is unavailable");
    return this.context.httpBridge({
      signal,
      listAll: true,
      active: () => !!this.#turn && !this.#turn.signal.aborted,
      callSignal: () => this.#turn?.signal,
      onStart: (call) => this.#bridgeStarted(call),
      observe: (call, outcome) => this.#bridged(call, outcome),
    });
  }

  #signedOut(): Error {
    return new AcpSignedOutError(
      `${this.agent.name} is not signed in.${this.agent.loginCommand ? ` Run \`${this.agent.loginCommand}\` in a terminal, then check again in Settings → Agents.` : " Sign in with it in a terminal, then check again in Settings → Agents."}`,
    );
  }

  /** Sets a session choice the agent offers; one it does not offer is left as the agent has it. */
  async #choose(
    state: AcpState,
    key: keyof AcpChoices,
    value: string,
    method?: string,
    field?: string,
  ): Promise<void> {
    const choice = state.choices[key];
    if (choice?.current === value) return;
    if (!choice?.values.some((item) => item.value === value)) {
      if (this.agent.protocolVersion === 2)
        throw new Error(`Codex ACP does not offer ${key} ${value}`);
      return;
    }
    if (choice.configId) {
      await this.#setConfig(state, choice.configId, value);
    } else if (method && field)
      await state.connection.request(method, {
        sessionId: state.sessionId,
        [field]: value,
      });
    else return;
    const updated = state.choices[key];
    if (updated) updated.current = value;
  }

  async #setConfig(state: AcpState, configId: string, value: string | boolean): Promise<void> {
    const answer = await state.connection.request("session/set_config_option", {
      sessionId: state.sessionId,
      configId,
      value,
      ...(this.agent.protocolVersion === 2 ? { type: typeof value === "boolean" ? "boolean" : "id" } : {}),
    });
    if (Array.isArray(answer.configOptions)) state.choices = updateChoices(state.choices, answer);
  }

  /** Planning turns use the agent's planning mode when it has one; other turns return to the working mode. */
  async #setMode(state: AcpState, readOnly: boolean): Promise<void> {
    const plan = planningMode(state.choices.mode);
    const target = readOnly ? plan : state.workingMode;
    if (this.agent.protocolVersion === 2) {
      if (!target) throw new Error("Codex ACP did not offer the required permission mode");
      await this.#choose(state, "mode", target);
      const collaboration = readOnly ? "plan" : "default";
      if (state.collaboration !== collaboration) {
        await this.#setConfig(state, "collaboration_mode", collaboration);
        state.collaboration = collaboration;
      }
      return;
    }
    if (!target) return;
    await this.#choose(state, "mode", target, "session/set_mode", "modeId").catch(
      () => {},
    );
  }

  async #prompt(
    state: AcpState,
    input: NativeTurnInput,
  ): Promise<unknown[]> {
    if (this.agent.protocolVersion === 2 && input.text === "/compact" && !input.images.length)
      return [{ type: "text", text: input.text }];
    const prompt: unknown[] = [];
    const root = path.join(this.context.privateDirectory, "skills");
    const skills = await (this.#skills ??= !this.context.sealed && this.context.skillDirectories.length
      ? stageSkills(this.context.skillDirectories, root).catch(() => [])
      : Promise.resolve([]));
    const listed = skills.length
      ? `Skills you can read when a request calls for one:\n${skills
          .map((name) => `- ${name}: ${path.join(root, name, "SKILL.md")}`)
          .join("\n")}`
      : "";
    if (state.instruct)
      prompt.push({
        type: "text",
        text: `<ohmygame-instructions>\n${this.context.instructions}${listed ? `\n\n${listed}` : ""}\n</ohmygame-instructions>${state.instruct === "again" ? "\n(These instructions replace any OhMyGame instructions given earlier in this session.)" : ""}`,
      });
    else if (state.listSkills && listed)
      prompt.push({
        type: "text",
        text: this.agent.protocolVersion === 2 ? listed : `${listed}\n(These paths replace any given earlier in this session.)`,
      });
    const named = (input.skills ?? []).filter((name) => skills.includes(name));
    if (named.length)
      prompt.push({
        type: "text",
        text: `Read and follow these Skills for this request:\n${named
          .map((name) => `- ${path.join(root, name, "SKILL.md")}`)
          .join("\n")}`,
      });
    // An agent with a plan mode plans in it; one without hears that it is planning.
    if (input.readOnly && !planningMode(state.choices.mode))
      prompt.push({ type: "text", text: `${PLANNING_DENIAL} Propose a plan in your reply; the user carries it out in a later turn.` });
    prompt.push({ type: "text", text: input.text });
    const projectSkills = input.projectSkills ?? [];
    if (this.agent.protocolVersion === 2 && projectSkills.length)
      prompt.unshift({ type: "text", text: `Read and follow these Skills for this request:\n${projectSkills.map((skill) => skill.file).join("\n")}` });
    const images = this.agent.protocolVersion === 2
      ? record(record(record(state.capabilities.session)?.prompt)?.image) !== undefined
      : record(state.capabilities.promptCapabilities)?.image === true;
    if (images)
      for (const image of input.images)
        prompt.push({ type: "image", data: image.data, mimeType: image.mimeType });
    else if (input.images.length)
      prompt.push({
        type: "text",
        text: `(${input.images.length} attached image${input.images.length === 1 ? " was" : "s were"} left out: ${this.agent.name} does not accept images.)`,
      });
    return prompt;
  }

  /** `replay` passes on what a turn Codex started sent before the conversation took it. */
  #notification(method: string, params: Record<string, unknown>, replay = false): void {
    if (method === "$/cancel_request") {
      this.#activity?.cancelRequest(params.requestId);
      if (typeof params.requestId === "string" || typeof params.requestId === "number")
        this.#questions.get(params.requestId)?.abort();
      return;
    }
    if (method !== "session/update" || this.#loading) return;
    const state = this.#state;
    const turn = this.#turn;
    const pending = !turn && !replay ? this.#agentTurns.at(-1) : undefined;
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    const isRoot = sessionId === (state?.sessionId ?? this.#sessionId);
    const child = this.#children.get(sessionId);
    if (!isRoot && child === undefined) return;
    const update = record(params.update);
    if (!update) return;
    if (this.agent.protocolVersion === 2) {
      if (!replay) {
        noteUnhandledUpdate(this.agent.name, update.sessionUpdate);
        this.#activity?.update(sessionId, update);
      }
      if (update.sessionUpdate === "subagent_update" && typeof update.sessionId === "string") {
        const previous = this.#children.get(update.sessionId);
        // One Codex started in a turn the conversation has not taken yet belongs to that turn.
        if (pending && !pending.idle) pending.updates.push(params);
        this.#children.set(update.sessionId, {
          title: typeof update.title === "string" ? update.title : previous?.title ?? "Codex subagent",
          readOnly: previous?.readOnly ?? child?.readOnly ?? turn?.readOnly ?? true,
          // A subagent of a subagent belongs where its parent does.
          turn: previous ? previous.turn ?? (replay ? turn : undefined) : child ? child.turn : turn,
        });
        return;
      }
      if (isRoot && (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "user_message") && turn?.complete) {
        // An idle before the message was recorded ended another turn.
        turn.inserted = true;
        turn.pendingIdle = undefined;
      }
      if (update.sessionUpdate === "state_update") {
        if (!isRoot) return;
        if (update.state === "idle" && typeof update.stopReason === "string") {
          if (pending) {
            pending.idle ??= update;
            return;
          }
          if (!turn?.inserted) {
            this.#draining = false;
            if (turn?.complete) turn.pendingIdle = update;
            return;
          }
          this.#endTurn(turn, update);
        } else if (update.state === "unknown") {
          // Codex closed or unloaded the session, so no end will come; the next turn opens it again.
          this.#draining = false;
          if (state) state.closed = true;
          const failure = { stopReason: "error", error: { message: `${this.agent.name} closed the session before the turn finished` } };
          if (pending) pending.idle ??= failure;
          if (turn?.complete) this.#endTurn(turn, failure);
        } else if (update.state === "running" && !turn && !this.#draining && (!pending || pending.idle) && !replay) {
          this.#agentTurns.push({ updates: [] });
          if (this.#agentTurns.length === 1) this.#offerAgentTurn();
        }
        return;
      }
      if (isRoot && update.sessionUpdate === "plan_update" && turn?.readOnly) {
        const plan = record(update.plan);
        if (plan?.type === "markdown" && typeof plan.content === "string")
          (turn.plans ??= new Map()).set(String(plan.planId ?? "codex-plan"), plan.content);
      }
    }
    if (isRoot && update.sessionUpdate === "config_option_update" && state) {
      if (Array.isArray(update.configOptions))
        state.choices = updateChoices(state.choices, update);
      return;
    }
    if (isRoot && update.sessionUpdate === "current_mode_update" && state?.choices.mode) {
      if (typeof update.currentModeId === "string")
        state.choices.mode.current = update.currentModeId;
      return;
    }
    if (pending && !pending.idle) {
      pending.updates.push(params);
      return;
    }
    // A subagent another turn started shows its work in Codex tasks, not in this turn.
    if (child && child.turn !== turn) return;
    if (!turn || turn.signal.aborted) return;
    switch (update.sessionUpdate) {
      case "terminal_update":
      case "terminal_output_chunk": {
        if (this.agent.protocolVersion !== 2 || typeof update.terminalId !== "string") return;
        const snapshot = record(update.output)?.data;
        const data = snapshot ?? update.data;
        if (typeof data !== "string") return;
        const key = `${sessionId}:${update.terminalId}`;
        const terminals = turn.terminalOutput ??= new Map();
        const previous = snapshot === undefined ? terminals.get(key) ?? "" : "";
        const output = Buffer.from(data, "base64").toString("utf8").replaceAll("\r\n", "\n");
        terminals.set(key, (previous + output).slice(-16_000));
        for (const call of turn.calls.values()) {
          if (call.announced && !call.finished && call.sessionId === sessionId && terminalId(call) === update.terminalId)
            turn.sink.toolUpdate(call.id, toolResult(call, terminals));
        }
        return;
      }
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (!isRoot) return;
        const content = record(update.content);
        if (content?.type !== "text" || typeof content.text !== "string") return;
        const thinking = update.sessionUpdate === "agent_thought_chunk";
        const key = `${thinking ? "thought" : "text"}-${turn.segment}`;
        turn.open.add(key);
        if (thinking) turn.sink.thinking(key, content.text);
        else turn.sink.text(key, content.text);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.#toolCall(turn, this.#scopedTool(update, sessionId, child?.title));
        return;
      case "compaction_update":
        if (isRoot && !turn.compacting) this.#compaction(turn, update);
        return;
      case "plan_update":
      case "plan": {
        if (!isRoot) return;
        const plan = record(update.plan);
        const entries = update.sessionUpdate === "plan" ? update.entries : plan?.type === "items" ? plan.entries : undefined;
        if (Array.isArray(entries)) this.#plan(turn, entries, typeof plan?.planId === "string" ? plan.planId : undefined);
        return;
      }
      case "plan_removed": {
        const id = update.planId;
        if (isRoot && typeof id === "string" && turn.structuredPlanId === id)
          this.#plan(turn, [], id);
        return;
      }
      case "usage_update": {
        if (!isRoot) return;
        const used = count(update.used);
        const size = count(update.size);
        turn.sink.usage(
          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          size || undefined,
          used,
        );
        return;
      }
    }
  }

  /**
   * The agent's own task list, shown as the conversation's plan: Codex keeps
   * it with its built-in update_plan rather than OhMyGame's tool of that name.
   */
  #plan(turn: AcpTurn, entries: unknown[], planId?: string): void {
    const steps = entries.flatMap((raw) => {
      const entry = record(raw);
      const step = typeof entry?.content === "string" ? entry.content.trim().slice(0, 500) : "";
      const status = entry?.status;
      return step && (status === "pending" || status === "in_progress" || status === "completed")
        ? [{ step, status }]
        : [];
    });
    if (steps.length !== entries.length || (!steps.length && turn.shownPlan === undefined)) return;
    turn.structuredPlanId = planId;
    const shown = JSON.stringify(steps);
    if (shown === turn.shownPlan) return;
    turn.shownPlan = shown;
    this.#closeText(turn);
    turn.segment++;
    const id = `native-plan:${randomUUID()}`;
    const completed = steps.filter(({ status }) => status === "completed").length;
    turn.sink.toolCall(id, "update_plan", { plan: steps });
    turn.sink.toolResult(id, {
      content: [{ type: "text", text: steps.length ? `Plan updated: ${completed}/${steps.length} steps completed.` : "Plan cleared." }],
      details: { plan: { steps } },
    }, false);
  }

  /** A compaction Codex started by itself, shown as the conversation's own. */
  #compaction(turn: AcpTurn, update: Record<string, unknown>): void {
    const id = update.compactionId;
    if (typeof id !== "string") return;
    const compactions = turn.compactions ??= new Map();
    const open = compactions.get(id);
    if (open === false) return;
    const status = update.status;
    if (status !== "in_progress" && status !== "completed" && status !== "failed" && status !== "cancelled") return;
    // A compaction Codex reports only once it is over still shows as one.
    if (open === undefined) turn.sink.compaction("start");
    if (status === "in_progress") {
      compactions.set(id, true);
      return;
    }
    compactions.set(id, false);
    turn.sink.compaction("end", status === "failed"
      ? { error: typeof update.error === "string" && update.error ? update.error : `${this.agent.name} could not compact the conversation` }
      : status === "cancelled" ? { aborted: true } : {});
  }

  #scopedTool(update: Record<string, unknown>, sessionId: unknown, child?: string): Record<string, unknown> {
    if (this.agent.protocolVersion !== 2) return update;
    return {
      ...update,
      sessionId,
      ...(child !== undefined && typeof update.toolCallId === "string" ? {
        toolCallId: `${String(sessionId)}:${update.toolCallId}`,
        ...(typeof update.title === "string" ? { childTitle: child } : {}),
      } : {}),
    };
  }

  #closeText(turn: AcpTurn): void {
    for (const key of turn.open)
      if (key.startsWith("thought-")) turn.sink.thinkingDone(key);
      else turn.sink.textDone(key);
    turn.open.clear();
  }

  /** Records what an update says about a tool call; `show` announces it when it is clear what it is. */
  #merge(calls: Map<string, AcpCall>, update: Record<string, unknown>): AcpCall | undefined {
    const id = update.toolCallId;
    if (typeof id !== "string") return undefined;
    let call = calls.get(id);
    if (!call) {
      call = {
        id,
        title: "",
        locations: [],
        content: [],
        announced: false,
        bridged: false,
        finished: false,
      };
      calls.set(id, call);
    }
    if (typeof update.title === "string") call.title = update.title;
    if (typeof update.childTitle === "string") call.childTitle = update.childTitle;
    if (typeof update.sessionId === "string") call.sessionId = update.sessionId;
    // Not in ACP, but Antigravity names the tool here too.
    if (typeof update.name === "string") call.name = update.name;
    if (typeof update.kind === "string") call.kind = update.kind;
    if (typeof update.status === "string") call.status = update.status;
    if (update.rawInput !== undefined) call.rawInput = update.rawInput;
    if (update.rawOutput !== undefined) call.rawOutput = update.rawOutput;
    if (Array.isArray(update.locations))
      call.locations = update.locations.flatMap((raw) => {
        const location = record(raw);
        return typeof location?.path === "string" ? [{ path: location.path }] : [];
      });
    if (Array.isArray(update.content)) call.content = update.content;
    const names = this.context.bridge.names;
    if (this.agent.protocolVersion === 2) {
      const input = record(call.rawInput);
      if (input?.server === BRIDGE_SERVER_NAME && typeof input.tool === "string" && names.includes(input.tool))
        call.bridged = true;
    } else if (bridgedToolName(call.title, names) || (call.name && bridgedToolName(call.name, names))) {
      call.bridged = true;
    }
    return call;
  }

  /** Codex started a turn by itself, such as when its background work ends: the conversation may take it. */
  #offerAgentTurn(): void {
    if (this.#agentTurns.length && !this.#onAgentTurn?.()) this.#agentTurns.length = 0;
  }

  #endTurn(turn: AcpTurn, idle: Record<string, unknown>): void {
    if (this.#turn !== turn) return;
    // Retire the wire turn before reading the next line, even while its transcript is being finalized.
    this.#turn = undefined;
    if (!turn.signal.aborted) this.#finishDetachedLaunches(turn);
    turn.complete?.(idle);
  }

  #finishDetachedLaunches(turn: AcpTurn): void {
    for (const call of turn.calls.values()) {
      if (!call.announced || call.finished || !call.sessionId) continue;
      const terminal = terminalId(call);
      if (!terminal || !this.#activity?.backgroundTerminal(call.sessionId, terminal)) continue;
      // The conversation records the launch. The detached process continues in Codex tasks.
      call.finished = true;
      turn.sink.toolResult(call.id, toolResult(call, turn.terminalOutput), false);
    }
  }

  #announce(turn: AcpTurn, call: AcpCall): void {
    if (call.announced || call.bridged) return;
    call.announced = true;
    this.#closeText(turn);
    turn.segment++;
    const shown = shownTool(call);
    turn.sink.toolCall(call.id, shown.name, shown.args);
  }

  #toolCall(turn: AcpTurn, update: Record<string, unknown>): void {
    const call = this.#merge(turn.calls, update);
    if (!call || call.bridged || call.finished) return;
    const done = call.status === "completed" || call.status === "failed";
    if (!UNCLEAR_KINDS.has(call.kind) || done || call.content.length)
      this.#announce(turn, call);
    if (!call.announced) return;
    if (call.status === "in_progress") turn.sink.toolStarted(call.id);
    if (done) {
      call.finished = true;
      turn.sink.toolStarted(call.id);
      if (call.status === "completed" && call.title === "Image generation" && call.sessionId && this.context.saveGeneratedImage) {
        const job = importCodexImage({ ...record(call.rawOutput), id: call.id }, call.sessionId, this.context)
          .then(
            (result) => turn.sink.toolResult(call.id, result, false),
            (cause: unknown) => turn.sink.toolResult(call.id, { content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }] }, true),
          );
        (turn.imports ??= []).push(job);
      } else turn.sink.toolResult(call.id, toolResult(call, turn.terminalOutput), call.status === "failed");
    } else if (call.content.length)
      turn.sink.toolUpdate(call.id, toolResult(call, turn.terminalOutput));
  }

  /** One of OhMyGame's tools started: its card shows while it runs, since media can take minutes. */
  #bridgeStarted(call: { name: string; args: unknown; callId: string }): void {
    const turn = this.#turn;
    if (!turn || turn.signal.aborted) return;
    const args = record(call.args) ?? {};
    // An agent may report the same call in its own words, before or while it
    // runs; this card replaces that one.
    for (const pending of turn.calls.values())
      if (!pending.announced && !pending.bridged && sameInput(pending, args)) {
        pending.bridged = true;
        break;
      }
    const id = `${BRIDGE_SERVER_NAME}:${call.callId}`;
    if (turn.bridgeCards.has(id)) return;
    turn.bridgeCards.add(id);
    this.#closeText(turn);
    turn.segment++;
    turn.sink.toolCall(id, call.name, args);
    turn.sink.toolStarted(id);
  }

  /** One of OhMyGame's tools ran: its card shows what the tool returned. */
  #bridged(
    call: { name: string; args: unknown; callId: string },
    outcome: { result: NativeToolResult; isError: boolean },
  ): void {
    const turn = this.#turn;
    if (!turn || turn.signal.aborted) return;
    this.#bridgeStarted(call);
    turn.sink.toolResult(`${BRIDGE_SERVER_NAME}:${call.callId}`, outcome.result, outcome.isError);
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    requestId: string | number,
  ): Promise<unknown> {
    const child = typeof params.sessionId === "string" ? this.#children.get(params.sessionId) : undefined;
    if (this.agent.protocolVersion === 2 && method === "elicitation/create") {
      const turn = this.#turn;
      if (!turn || turn.signal.aborted || (params.sessionId !== this.#state?.sessionId && !child))
        return { action: "cancel" };
      return this.#question(turn, params, requestId);
    }
    if (method !== "session/request_permission")
      throw Object.assign(new Error(`Method not found: ${method}`), {
        rpcCode: -32601,
      });
    const cancelled = { outcome: { outcome: "cancelled" } };
    const foreground = this.#turn && !this.#turn.signal.aborted ? this.#turn : undefined;
    const activity = this.#activity;
    const sessionId = params.sessionId;
    if (!this.#state || typeof sessionId !== "string") return cancelled;
    // A child request belongs to that task even if its parent finishes while the person is deciding.
    const nativeChild = child && activity && (foreground || activity.backgroundChild(sessionId))
      ? { activity, sessionId, child } : undefined;
    if (!nativeChild && (!foreground || sessionId !== this.#state.sessionId)) return cancelled;
    const options = (Array.isArray(params.options) ? params.options : []).flatMap(
      (raw) => {
        const option = record(raw);
        return typeof option?.optionId === "string"
          ? [
              {
                optionId: option.optionId,
                name: typeof option.name === "string" ? option.name : "",
                kind: typeof option.kind === "string" ? option.kind : "",
              },
            ]
          : [];
      },
    );
    const pick = (...kinds: string[]) =>
      kinds
        .map((kind) => options.find((option) => option.kind === kind))
        .find(Boolean);
    const select = (option: { optionId: string } | undefined) =>
      option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : cancelled;
    const allow = pick("allow_once", "allow_always");
    const reject = pick("reject_once", "reject_always");
    const tool = record(record(params.subject)?.toolCall) ?? record(params.toolCall) ?? {};
    const call = this.#merge(foreground?.calls ?? new Map(), this.#scopedTool(tool, sessionId, child?.title));
    // OhMyGame's own tools need no permission; the daemon runs them. A
    // sealed turn trusts the title only for a call no tool of the agent's
    // own could be, since an agent names its calls itself.
    if (this.agent.protocolVersion !== 2 && call?.bridged && (!this.context.sealed || !call.kind || call.kind === "other"))
      return select(allow);
    // Planning never stops to ask: what the agent would ask about is not reading.
    // A sealed turn grants nothing beyond the bridge's tools.
    if (foreground?.readOnly || child?.readOnly || this.context.sealed) return select(reject);
    if (this.context.permissionMode === "allow") return select(allow);
    const always = pick("allow_always");
    if (nativeChild) {
      const decision = await nativeChild.activity.ask(nativeChild.sessionId, requestId, nativeChild.child.title, approvalDetails(call, always, true));
      if (!decision) return cancelled;
      if (decision === "deny") return select(reject);
      return select(decision === "allow-always" ? (always ?? allow) : allow);
    }
    const turn = foreground!;
    if (call) this.#announce(turn, call);
    let decision: ApprovalDecision;
    try {
      decision = await turn.sink.requestApproval(approvalDetails(call, always, this.agent.protocolVersion === 2), {
        ...(call?.announced ? { callId: call.id } : {}),
        signal: turn.signal,
      });
    } catch {
      decision = "deny";
    }
    if (turn.signal.aborted || this.#turn !== turn) return cancelled;
    if (decision === "deny") return select(reject);
    return select(decision === "allow-always" ? (always ?? allow) : allow);
  }

  async #question(turn: AcpTurn, params: Record<string, unknown>, requestId: string | number): Promise<unknown> {
    if (params.mode !== "form" || this.context.sealed) return { action: "cancel" };
    const properties = record(record(params.requestedSchema)?.properties);
    if (!properties) return { action: "cancel" };
    const notes = new Map<string, string>();
    const questions: QuestionnaireInput["questions"] = [];
    for (const [id, raw] of Object.entries(properties)) {
      const field = record(raw);
      const meta = record(record(field?._meta)?.codex);
      if (field?.type !== "string" || meta?.isSecret === true) return { action: "cancel" };
      if (meta?.role === "user_note" && typeof meta.questionId === "string") {
        notes.set(meta.questionId, id);
        continue;
      }
      const options = Array.isArray(field.oneOf) ? field.oneOf.flatMap((rawOption) => {
        const option = record(rawOption);
        return typeof option?.const === "string" ? [{
          value: option.const,
          label: typeof option.title === "string" ? option.title : option.const,
          ...(typeof option.description === "string" ? { description: option.description } : {}),
        }] : [];
      }) : [];
      questions.push({
        id,
        prompt: typeof field.title === "string" ? field.title : id,
        options: options.filter(({ value }) => value !== "None of the above" || meta?.isOther !== true),
        allowOther: meta?.isOther === true || !options.length,
      });
    }
    if (!questions.length) return { action: "cancel" };
    const withdrawn = new AbortController();
    this.#questions.set(requestId, withdrawn);
    let result: Awaited<ReturnType<NativeTurnSink["requestUserInput"]>>;
    try {
      result = await turn.sink.requestUserInput({ questions }, {
        callId: `codex-acp:${requestId}`,
        signal: AbortSignal.any([turn.signal, withdrawn.signal]),
        allowAutomatic: true,
      });
    } finally {
      this.#questions.delete(requestId);
    }
    if (result.cancelled || withdrawn.signal.aborted || turn.signal.aborted || this.#turn !== turn) return { action: "cancel" };
    const content: Record<string, string> = {};
    for (const answer of result.answers) {
      const note = notes.get(answer.questionId);
      if (answer.custom && note && questions.find((question) => question.id === answer.questionId)?.options.length) {
        content[answer.questionId] = "None of the above";
        content[note] = answer.value;
      } else content[answer.questionId] = answer.value;
    }
    return { action: "accept", content };
  }
}

/** Codex supports an explicit native compaction through its ACP slash command. */
export class CodexAcpDriver extends AcpDriver {
  async compact(sink: NativeTurnSink, signal: AbortSignal): Promise<void> {
    sink.compaction("start");
    const outcome = await this.runTurn({ text: "/compact", images: [], readOnly: false }, sink, signal);
    sink.compaction("end", outcome.status === "failed" ? { error: outcome.error } : undefined);
    if (outcome.status === "failed") throw new Error(outcome.error);
  }
}

/**
 * OhMyGame's tool an agent names in a tool call's title, as agents prefix MCP
 * tools. A verb may come first, as in Antigravity's `Run mcp_ohmygame_canvas_check`.
 */
export function bridgedToolName(
  title: string,
  names: readonly string[],
): string | undefined {
  const text = title.trim();
  const texts = [text, text.replace(/^\p{L}+\s+/u, "")];
  const server = BRIDGE_SERVER_NAME;
  return names.find((name) =>
    [`mcp__${server}__${name}`, `mcp_${server}_${name}`, `${server}__${name}`, `${server}_${name}`, `${server}.${name}`, `${server}/${name}`, `${server}:${name}`].some(
      (prefixed) =>
        texts.some(
          (candidate) =>
            candidate === prefixed ||
            candidate.startsWith(`${prefixed} `) ||
            candidate.startsWith(`${prefixed}(`),
        ),
    ) || text.startsWith(`${name} (${server}`),
  );
}

function sameInput(call: AcpCall, args: Record<string, unknown>): boolean {
  const expected = canonical(args);
  if (call.rawInput !== undefined && canonical(call.rawInput) === expected)
    return true;
  try {
    return canonical(JSON.parse(call.title)) === expected;
  } catch {
    return false;
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}

/** A tool card in Pi's names where the kind says which, so it looks the same whoever ran it. */
function shownTool(call: AcpCall): {
  name: string;
  args: Record<string, unknown>;
} {
  const input = record(call.rawInput) ?? {};
  const file = call.locations[0]?.path;
  const title = call.title || call.kind || "tool";
  const description = call.childTitle ? `${call.childTitle}: ${title}` : title;
  switch (call.kind) {
    case "execute": {
      const command = Array.isArray(input.command)
        ? input.command.map(String).join(" ")
        : typeof input.command === "string"
          ? input.command
          : title;
      return { name: "bash", args: { command, description } };
    }
    case "read":
      return file ? { name: "read", args: { path: file } } : { name: description, args: input };
    case "edit":
    case "delete":
    case "move":
      return file ? { name: "edit", args: { path: file } } : { name: description, args: input };
    default:
      return { name: description, args: input };
  }
}

function terminalId(call: AcpCall): string | undefined {
  const terminal = call.content.map(record).find((item) => item?.type === "terminal");
  return typeof terminal?.terminalId === "string" ? terminal.terminalId : undefined;
}

function toolResult(call: AcpCall, terminals?: Map<string, string>): NativeToolResult {
  const content: NativeToolResult["content"] = [];
  const id = terminalId(call);
  const output = id && terminals?.get(`${call.sessionId}:${id}`);
  if (output) content.push({ type: "text", text: output });
  for (const raw of call.content) {
    const item = record(raw);
    if (item?.type === "content") {
      const block = record(item.content);
      if (block?.type === "text" && typeof block.text === "string")
        content.push({ type: "text", text: block.text });
      else if (
        block?.type === "image" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
      )
        content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    } else if (item?.type === "diff") {
      const patch = record(item.patch);
      if (patch?.format === "git_patch" && typeof patch.text === "string")
        content.push({ type: "text", text: patch.text });
      else if (typeof item.path === "string")
        content.push({ type: "text", text: `${item.path}\n${typeof item.newText === "string" ? item.newText : ""}` });
    }
  }
  if (!content.length && call.rawOutput !== undefined)
    content.push({
      type: "text",
      text:
        typeof call.rawOutput === "string"
          ? call.rawOutput
          : JSON.stringify(call.rawOutput),
    });
  return { content };
}

function approvalDetails(
  call: AcpCall | undefined,
  always: { name: string; optionId: string } | undefined,
  codex: boolean,
): ApprovalRequestDetails {
  const input = record(call?.rawInput) ?? {};
  const file = call?.locations[0]?.path;
  const command = Array.isArray(input.command)
    ? input.command.map(String).join(" ")
    : typeof input.command === "string"
      ? input.command
      : undefined;
  const title = call?.title && (call.childTitle ? `${call.childTitle}: ${call.title}` : call.title);
  const permissions = record(input.permissions) ?? record(input.additionalPermissions);
  const fileSystem = record(permissions?.fileSystem);
  const paths: NonNullable<ApprovalRequestDetails["paths"]> = [];
  for (const access of ["read", "write"] as const) {
    const values = fileSystem?.[access];
    for (const value of Array.isArray(values) ? values : [])
      if (typeof value === "string") paths.push({ path: value, access });
  }
  for (const raw of Array.isArray(fileSystem?.entries) ? fileSystem.entries : []) {
    const entry = record(raw);
    const location = record(entry?.path);
    if (typeof location?.path === "string" && (entry?.access === "read" || entry?.access === "write"))
      paths.push({ path: location.path, access: entry.access });
  }
  return {
    kind:
      call?.kind === "execute"
        ? "command"
        : call?.kind && ["read", "edit", "delete", "move"].includes(call.kind)
          ? "file"
          : "tool",
    tool: call?.title || call?.kind || "tool",
    ...(title ? { title } : {}),
    ...(command ? { command } : {}),
    ...(file ? { path: file } : {}),
    ...(codex && paths.length ? { paths } : {}),
    ...(codex && (typeof input.url === "string" || record(permissions?.network)?.enabled === true) ? { network: true } : {}),
    ...(always ? { always: {
      scope: always.optionId === "allow_for_session" ? "session" as const : "saved" as const,
      rules: [always.name],
    } } : {}),
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}
