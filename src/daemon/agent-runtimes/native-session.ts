import { randomUUID } from "node:crypto";
import type {
  AgentSessionEvent,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentContextUsage,
  AgentUsageLimit,
  NativeActivity,
  QuestionnaireInput,
  QuestionnaireResult,
} from "../../shared/contracts.js";
import type {
  AgentRuntimeId,
  ApprovalDecision,
  ApprovalRequestDetails,
} from "../../shared/agent-runtimes.js";
import { CHECKPOINT_ENTRY, recordCheckpoint } from "../checkpoint-extension.js";
import type { CodingSession, CodingSessionEvent, DeliverQuestionnaireAnswers, NativeRetryDetails, SkillCatalogItem } from "../agent.js";
import { handoffSummary } from "./handoff.js";
import { invokedSkills } from "./skills.js";
import type { ProjectSkill } from "./project-skills.js";
import { AGENT_TURN_ENTRY, NATIVE_API } from "./replay.js";
import { PROPOSED_PLAN_TOOL } from "./driver-context.js";

/** The custom entry that records which native session a conversation's branch continues. */
export const NATIVE_SESSION_ENTRY = "ohmygame-native-session";
/**
 * Tokens a coding agent spent, stored apart from its messages: a stored
 * message carries the latest request's usage for the context meter, so
 * adding those up would count requests again or miss them.
 */
export const NATIVE_USAGE_ENTRY = "ohmygame-native-usage";

export interface StoredNativeUsage extends NativeUsage {
  version: 1;
  runtime: string;
  model: string;
  /** Unix milliseconds. */
  at: number;
}

export interface StoredNativeSession {
  version: 2;
  runtime: AgentRuntimeId;
  state: "active" | "ready" | "invalid";
  sessionId?: string;
  profileId?: string;
  /** The person stopped the turn that ended here, and the next message has not said so yet. */
  interrupted?: true;
  /** First user message whose delivery has not been confirmed. */
  pendingUserMessageId?: string;
}

/** What the agent is told when it continues after the person stopped its turn. */
const INTERRUPTED_NOTICE =
  "The user stopped the previous turn on purpose. A tool may have stopped partway, or a command may still be running in the background, so check the affected files and processes before relying on them, and do not resume the stopped work unless this message asks for it.";

/** A native context was removed; the shared session must rebuild it from the current branch. */
export class NativeSessionExpiredError extends Error {}

export interface PromptImage {
  type: "image";
  mimeType: string;
  data: string;
}

export interface NativeTurnInput {
  text: string;
  images: PromptImage[];
  /** Planning turns may read but not change the workspace. */
  readOnly: boolean;
  /** The Skills the person named with `$name`; each agent loads them its own way. */
  skills?: string[];
  /** Named Skills from the project's own folders, which the agent loaded itself. */
  projectSkills?: ProjectSkill[];
}

/** A tool result in the shape OhMyGame's own tools return, so artifacts and images show the same way. */
export interface NativeToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  details?: unknown;
  /** The result as data, matching the tool's output schema. */
  structuredContent?: unknown;
}

export type NativeTurnOutcome =
  | { status: "completed" }
  /**
   * `resumable` says the adapter confirmed the native session can take the
   * next message without a history handoff.
   */
  | { status: "aborted"; resumable?: boolean }
  | { status: "failed"; error: string; resumable?: boolean; inputAccepted?: false };

export interface NativeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * What a protocol adapter reports while a turn runs. Text and reasoning are
 * keyed by the adapter's own block ids; a tool call is announced with its
 * arguments, then started and finished by its call id.
 */
export interface NativeTurnSink {
  limits?(limits: AgentUsageLimit[]): void;
  text(key: string, delta: string): void;
  textDone(key: string, text?: string): void;
  thinking(key: string, delta: string): void;
  thinkingDone(key: string, text?: string): void;
  toolCall(callId: string, name: string, args: Record<string, unknown>): void;
  toolStarted(callId: string): void;
  toolUpdate(callId: string, result: NativeToolResult): void;
  toolResult(callId: string, result: NativeToolResult, isError: boolean): void;
  /** A plan the agent proposed in its own plan mode, which the conversation shows as the plan for the person to read. */
  proposedPlan(callId: string, markdown: string): void;
  usage(
    usage: NativeUsage,
    contextWindow?: number,
    contextTokens?: number,
    /** The turn's own measured figures, reported once the turn is over. */
    turnFigures?: { tokensPerSecond?: number; cacheHitPercent?: number },
  ): void;
  /**
   * Tokens spent since the last report, once for each request or turn, for
   * the totals in Settings → Account. `model` names a model other than the
   * turn's, such as the one the agent reports it used.
   */
  spent(usage: NativeUsage, model?: string): void;
  /** Shows a terminal error while the adapter waits for the turn to settle. */
  error?(message: string): void;
  retryStart?(details: NativeRetryDetails): void;
  /** The provider resumed streaming. Turn settlement handles any remaining retry. */
  retryRecovered?(): void;
  compaction(
    phase: "start" | "end",
    result?: {
      summary?: string;
      tokensBefore?: number;
      error?: string;
      aborted?: boolean;
    },
  ): void;
  nativeSession(sessionId: string): void;
  /** Asks the person; `callId` names the tool call the request is about, when the agent says. */
  requestUserInput(
    input: QuestionnaireInput,
    options: { callId: string; signal: AbortSignal; allowAutomatic: boolean; deliver?: DeliverQuestionnaireAnswers },
  ): Promise<QuestionnaireResult>;
  requestApproval(
    details: ApprovalRequestDetails,
    options?: { callId?: string; signal?: AbortSignal },
  ): Promise<ApprovalDecision>;
}

/** A protocol adapter: Claude Code stream-json, Codex app-server or OpenCode serve. */
export interface NativeDriver {
  /** Runs one user message to the end of the native turn. */
  runTurn(
    input: NativeTurnInput,
    sink: NativeTurnSink,
    signal: AbortSignal,
  ): Promise<NativeTurnOutcome>;
  interrupt(): Promise<void>;
  /**
   * Hears when the agent starts a turn by itself, such as when its background
   * work ends; the handler says whether the conversation takes it, and then
   * runs it with `runAgentTurn`.
   */
  onAgentTurn?(handler: (() => boolean) | undefined): void;
  runAgentTurn?(readOnly: boolean, sink: NativeTurnSink, signal: AbortSignal): Promise<NativeTurnOutcome>;
  /** Whether a turn the agent started is still waiting to be run; one a message's turn took over is not. */
  agentTurnPending?(): boolean;
  hasBackgroundWork?(): boolean;
  nativeActivity?(): NativeActivity | undefined;
  answerNativeApproval?(requestId: string, decision: ApprovalDecision): boolean;
  cancelNativeTask?(id: string): Promise<void>;
  /** Starts the agent ahead of its first turn, so that turn begins sooner. */
  warm?(): Promise<void>;
  compact?(
    sink: NativeTurnSink,
    signal: AbortSignal,
    instructions?: string,
  ): Promise<void>;
  dispose(): void | Promise<void>;
}

export interface NativeSessionOptions {
  profileId?: string;
  runtime: AgentRuntimeId;
  /** The model as the conversation names it: the runtime's own model ID. */
  model: string;
  nativeReasoningLevel?: string;
  sessionManager: SessionManager;
  /** Creates the adapter for the native session the branch continues, if any. */
  createDriver(
    resume: string | undefined,
    settings: { model: string; reasoningLevel?: string },
  ): NativeDriver;
  snapshotBeforeMessage?: () => Promise<string>;
  /** Text that the next message must carry, such as a notice that files were restored. */
  turnNotice?: () => Promise<string | undefined>;
  requestUserInput: NativeTurnSink["requestUserInput"];
  requestApproval(
    details: ApprovalRequestDetails,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision>;
  /** OhMyGame tools offered to the agent, by the names Pi gives them. */
  toolNames: readonly string[];
  setActiveTools?(names: readonly string[]): void;
  skills?: () => SkillCatalogItem[];
  /** The project's own Skills in `skills`, which the agent loads itself. */
  projectSkills?: readonly ProjectSkill[];
  /** The account's quota windows, whenever the CLI reports them. */
  onLimits?(limits: AgentUsageLimit[]): void;
  /** The account's quota windows as last reported by any conversation, or a check of the CLI. */
  accountLimits?(): AgentUsageLimit[] | undefined;
  dispose?(): void | Promise<void>;
  /** Time allowed for a native interrupt before its process is stopped. */
  cancellationTimeoutMs?: number;
  /** How long a CLI may sit idle before it is stopped; the next message resumes its native session. */
  idleTimeoutMs?: number;
}

const IDLE_PROCESS_MS = 10 * 60_000;

/**
 * A conversation run by a coding agent CLI. It keeps the conversation in the
 * same Pi session file as OhMyGame's own agent: every user message, answer
 * and tool result is stored as a Pi message, after the checkpoint taken for
 * it, so the conversation list, Undo, message edits and restarts work the
 * same. The CLI keeps its own context; the stored messages are a record and,
 * when the conversation moves to another agent, the source of a summary.
 */
interface NativeRun {
  controller: AbortController;
  done: Promise<void>;
  /** Stopping one run is shared: cancelling a turn calls abort twice at once. */
  stopping?: Promise<void>;
  /** The driver had to be closed because the run did not stop in time. */
  forced?: boolean;
  /** The run began with a turn the agent started by itself. */
  agent?: true;
}

export class NativeCodingSession implements CodingSession {
  readonly runtime: AgentRuntimeId;
  get profileId(): string | undefined { return this.options.profileId; }
  readonly sessionManager: SessionManager;
  readonly emitsInitialUserMessage = true;
  readonly messages: unknown[] = [];
  #driver: NativeDriver;
  #listeners = new Set<(event: CodingSessionEvent) => void>();
  #followUps: Array<{ text: string; images: PromptImage[] }> = [];
  #steering: Array<{ text: string; images: PromptImage[] }> = [];
  #running?: NativeRun;
  #pendingAgentDriver?: NativeDriver;
  #scheduleAgentTurn?: (start: () => boolean) => void;
  #readOnly = false;
  #handoff: boolean;
  #nativeSessionId?: string;
  /** The next message must say the turn before it was stopped. */
  #interrupted: boolean;
  #pendingUserMessageId?: string;
  /** The adapter of a stopped turn was closed because it did not stop in time. */
  #usage?: AgentContextUsage;
  #checkpointFailure?: { cause: unknown };
  #disposed = false;
  #idleTimer?: ReturnType<typeof setTimeout>;
  /** An idle CLI still stopping; the next run waits so two processes never share a native session. */
  #idleStop?: Promise<void>;

  constructor(private readonly options: NativeSessionOptions) {
    this.runtime = options.runtime;
    this.sessionManager = options.sessionManager;
    this.messages.push(
      ...this.sessionManager
        .getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
    );
    const stored = latestNativeSession(
      this.sessionManager.getBranch(),
      options.runtime,
      options.profileId,
    );
    this.#nativeSessionId = stored?.sessionId;
    this.#interrupted = stored?.interrupted === true;
    this.#pendingUserMessageId = stored?.pendingUserMessageId;
    // A branch with messages and no native session of this agent was held by another agent, or by this one before
    // an edit or a restore went back past where its session began.
    this.#handoff = !stored && hasMessages(this.sessionManager.getBranch());
    this.#driver = this.#createDriver(stored?.sessionId);
  }

  #createDriver(resume: string | undefined): NativeDriver {
    const driver = this.options.createDriver(resume, {
      model: this.options.model,
      reasoningLevel: this.options.nativeReasoningLevel,
    });
    driver.onAgentTurn?.(() => {
      if (driver !== this.#driver || this.#disposed || !driver.runAgentTurn) return false;
      this.#pendingAgentDriver = driver;
      this.#offerAgentTurn();
      return true;
    });
    return driver;
  }

  nativeActivity(): NativeActivity | undefined {
    return this.#driver.nativeActivity?.();
  }

  answerNativeApproval(requestId: string, decision: ApprovalDecision): boolean {
    return this.#driver.answerNativeApproval?.(requestId, decision) ?? false;
  }

  cancelNativeTask(id: string): Promise<void> {
    if (!this.#driver.cancelNativeTask) throw new Error("The agent has no native tasks");
    return this.#driver.cancelNativeTask(id);
  }

  subscribe(listener: (event: CodingSessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onAgentTurnReady(schedule: (start: () => boolean) => void): void {
    this.#scheduleAgentTurn = schedule;
  }

  async prompt(
    prompt: string,
    options?: { images?: PromptImage[] },
  ): Promise<void> {
    if (this.#disposed) throw new Error("The agent session was closed");
    const running = this.#running;
    if (running?.agent) {
      // The agent began a turn by itself as this message was on its way: it comes after that turn.
      await running.done;
      return this.prompt(prompt, options);
    }
    if (running) throw new Error("The agent is already running");
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#running = { controller, done };
    this.#checkpointFailure = undefined;
    try {
      const stopping = this.#takeIdleStop();
      if (stopping) await stopping;
      let next: { text: string; images: PromptImage[] } | undefined = {
        text: prompt,
        images: options?.images ?? [],
      };
      while (next && !controller.signal.aborted) {
        const failed = await this.#runMessage(
          next.text,
          next.images,
          controller.signal,
        );
        if (failed) {
          this.#followUps = [];
          this.#steering = [];
          break;
        }
        next = this.#nextMessage();
      }
    } finally {
      this.#running = undefined;
      settle();
      this.#scheduleIdleStop();
      this.#emit({ type: "agent_settled", aborted: controller.signal.aborted });
      this.#offerAgentTurn();
    }
    // A failed snapshot stops the run before the agent sees the message, as it does for Pi.
    const failure = this.#checkpointFailure as { cause: unknown } | undefined;
    if (failure) throw failure.cause;
  }

  /** A separate turn starts once the current run and its checkpoint cleanup are done. */
  #offerAgentTurn(): void {
    const driver = this.#pendingAgentDriver;
    if (!driver || this.#running || this.#disposed) return;
    const start = () => {
      if (this.#pendingAgentDriver !== driver || this.#driver !== driver || this.#running || this.#disposed || !this.#agentTurnWaiting()) return false;
      this.#pendingAgentDriver = undefined;
      this.#startAgentTurn();
      return true;
    };
    if (this.#scheduleAgentTurn) this.#scheduleAgentTurn(start);
    else start();
  }

  /** A turn the agent started waits for the conversation, unless a message's turn already took it over. */
  #agentTurnWaiting(): boolean {
    const driver = this.#pendingAgentDriver;
    if (driver && driver.agentTurnPending?.() === false) this.#pendingAgentDriver = undefined;
    return Boolean(this.#pendingAgentDriver);
  }

  #startAgentTurn(): void {
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#running = { controller, done, agent: true };
    this.#emit({ type: "agent_turn_start", done });
    void this.#runAgentTurn(controller.signal).finally(() => {
      this.#running = undefined;
      settle();
      this.#scheduleIdleStop();
      this.#emit({ type: "agent_settled", aborted: controller.signal.aborted });
      this.#offerAgentTurn();
    });
  }

  async #runAgentTurn(signal: AbortSignal): Promise<void> {
    clearTimeout(this.#idleTimer);
    // Where the turn begins on reload, since no message of the person's begins it.
    this.sessionManager.appendCustomEntry(AGENT_TURN_ENTRY, { version: 1 });
    this.#storeNativeState("active");
    const turn = new TurnRecorder(this, this.options.model);
    let outcome: NativeTurnOutcome;
    try {
      outcome = await this.#driver.runAgentTurn!(this.#readOnly, turn.sink(), signal);
    } catch (cause) {
      outcome = signal.aborted
        ? { status: "aborted" }
        : { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
    }
    if (signal.aborted && outcome.status === "completed") outcome = { status: "aborted", resumable: true };
    turn.finish(outcome);
    this.#interrupted = outcome.status === "aborted";
    if (outcome.status === "completed" || this.#canContinueAfter(outcome)) this.#storeNativeState("ready");
    else await this.#resetContext();
    // Messages sent while it ran waited for it, as they wait for a turn of the person's.
    let next = outcome.status === "completed" ? this.#nextMessage() : undefined;
    if (outcome.status === "failed") {
      this.#followUps = [];
      this.#steering = [];
    }
    while (next && !signal.aborted) {
      if (await this.#runMessage(next.text, next.images, signal)) {
        this.#followUps = [];
        this.#steering = [];
        break;
      }
      next = this.#nextMessage();
    }
  }

  #nextMessage(): { text: string; images: PromptImage[] } | undefined {
    if (this.#agentTurnWaiting()) return undefined;
    return this.#steering.shift() ?? this.#followUps.shift();
  }

  async followUp(prompt: string, images?: PromptImage[]): Promise<void> {
    this.#followUps.push({ text: prompt, images: images ?? [] });
  }

  async steer(prompt: string, images?: PromptImage[]): Promise<void> {
    // A CLI can write independently of the daemon. Delivering steering while it
    // runs cannot provide a stable pre-message snapshot, so admit it next turn.
    this.#steering.push({ text: prompt, images: images ?? [] });
  }

  clearQueue(): { steering: string[]; followUp: string[] } {
    const followUp = this.#followUps.map((item) => item.text);
    this.#followUps = [];
    const steering = this.#steering.map((item) => item.text);
    this.#steering = [];
    return { steering, followUp };
  }

  async abort(): Promise<void> {
    this.#followUps = [];
    this.#steering = [];
    const running = this.#running;
    if (!running) return;
    running.stopping ??= this.#stop(running);
    await running.stopping;
  }

  async #stop(running: NativeRun): Promise<void> {
    running.controller.abort();
    const timeout = this.options.cancellationTimeoutMs ?? 1_500;
    await bounded(
      this.#driver.interrupt().catch(() => {}),
      timeout,
    );
    if (!(await bounded(running.done, timeout))) {
      running.forced = true;
      await this.#driver.dispose();
      await running.done;
    }
  }

  async compact(customInstructions?: string): Promise<void> {
    if (!this.#driver.compact)
      throw new Error("This agent cannot compact its context");
    if (this.#running)
      throw new Error(
        "Wait for the agent to finish before compacting the session",
      );
    // A context that has not received this chat yet (another agent or account
    // held it) would compact to nothing and then be resumed as if it had.
    if (this.#handoff)
      throw new Error(
        "Send a message first so this agent has the conversation, then compact it",
      );
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#running = { controller, done };
    const turn = new TurnRecorder(this, this.options.model);
    this.#storeNativeState("active");
    try {
      const stopping = this.#takeIdleStop();
      if (stopping) await stopping;
      const sink = turn.sink();
      const report = sink.compaction;
      sink.compaction = (phase, result) =>
        report(phase, {
          ...result,
          ...(controller.signal.aborted ? { aborted: true } : {}),
        });
      await this.#driver.compact(sink, controller.signal, customInstructions);
      if (controller.signal.aborted) await this.#resetContext();
      else this.#storeNativeState("ready");
    } catch (cause) {
      await this.#resetContext();
      throw cause;
    } finally {
      this.#running = undefined;
      settle();
      this.#scheduleIdleStop();
      this.#offerAgentTurn();
    }
  }

  abortCompaction(): void {
    void this.abort();
  }

  getContextUsage(): AgentContextUsage | undefined {
    // Quota windows belong to the account, not this conversation.
    const limits = this.options.accountLimits?.();
    if (!limits?.length) return this.#usage;
    return {
      tokens: null,
      contextWindow: 0,
      percent: null,
      ...this.#usage,
      limits,
    };
  }

  async navigateTree(
    targetId: string,
  ): Promise<{ editorText?: string; cancelled: boolean }> {
    if (this.#running)
      throw new Error(
        "Wait for the current response to finish before navigating the session tree.",
      );
    const target = this.sessionManager.getEntry(targetId);
    if (!target) throw new Error(`Entry ${targetId} not found`);
    let editorText: string | undefined;
    if (target.type === "message" && target.message.role === "user") {
      editorText = contentText(target.message.content);
      if (target.parentId === null) this.sessionManager.resetLeaf();
      else this.sessionManager.branch(target.parentId);
    } else {
      this.sessionManager.branch(targetId);
    }
    // Even an unchanged native ID may contain turns removed by this rewind.
    await this.#resetContext();
    this.messages.splice(
      0,
      this.messages.length,
      ...this.sessionManager
        .getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
    );
    return {
      cancelled: false,
      ...(editorText !== undefined ? { editorText } : {}),
    };
  }

  setActiveToolsByName(toolNames: string[]): void {
    this.#readOnly =
      !toolNames.includes("write") &&
      !toolNames.includes("edit") &&
      !toolNames.includes("bash");
    this.options.setActiveTools?.(toolNames);
  }

  getAllTools(): Array<{ name: string }> {
    return [
      ...new Set([
        "read",
        "write",
        "edit",
        "bash",
        "grep",
        "find",
        "ls",
        ...this.options.toolNames,
      ]),
    ].map((name) => ({ name }));
  }

  getSkills(): SkillCatalogItem[] {
    return this.options.skills?.() ?? [];
  }

  dispose(): void | Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    clearTimeout(this.#idleTimer);
    this.#running?.controller.abort();
    this.#listeners.clear();
    // Keep generated config/Skills until the process has actually stopped.
    return Promise.all([this.#idleStop, this.#driver.dispose()])
      .finally(() => this.options.dispose?.())
      .then(() => {}, () => {});
  }

  /** Records the usage the agent reported for its context. */
  reportUsage(
    tokens: number | undefined,
    contextWindow: number | undefined,
  ): void {
    if (!contextWindow) return;
    this.#usage = {
      ...this.#usage,
      tokens: tokens ?? null,
      contextWindow,
      percent:
        tokens === undefined
          ? null
          : Math.min(100, (tokens / contextWindow) * 100),
    };
  }

  reportLimits(limits: AgentUsageLimit[]): void {
    this.options.onLimits?.(limits);
  }

  recordNativeSession(sessionId: string): void {
    if (sessionId === this.#nativeSessionId) return;
    this.#nativeSessionId = sessionId;
    this.sessionManager.appendCustomEntry(NATIVE_SESSION_ENTRY, {
      version: 2,
      runtime: this.runtime,
      state: "active",
      sessionId,
    } satisfies StoredNativeSession);
  }

  askUserInput(input: QuestionnaireInput, options: Parameters<NativeTurnSink["requestUserInput"]>[1]): Promise<QuestionnaireResult> {
    return this.options.requestUserInput(input, options);
  }

  async approve(
    details: ApprovalRequestDetails,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    if (signal?.aborted || this.#disposed) return "deny";
    return this.options.requestApproval(details, toolCallId, signal);
  }

  emit(event: CodingSessionEvent): void {
    this.#emit(event);
  }

  storeMessage(message: Record<string, unknown>): void {
    this.sessionManager.appendMessage(
      message as Parameters<SessionManager["appendMessage"]>[0],
    );
    this.messages.push(message);
  }

  async #runMessage(
    text: string,
    images: PromptImage[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const history = this.sessionManager.getBranch();
    if (!(await this.#storeUserMessage(text, images))) return true;
    const userMessageId = this.sessionManager.getLeafId()!;
    if (signal.aborted) return true;
    const notice = await this.options.turnNotice?.().catch(() => undefined);
    const interrupted = this.#interrupted;
    const pendingUserMessageId = this.#pendingUserMessageId ?? userMessageId;
    let wire = notice
      ? `${text}\n\nWorkspace restore notice (inspect current files before continuing):\n${notice}`
      : text;
    if (this.#interrupted) wire = `${INTERRUPTED_NOTICE}\n\n${wire}`;
    let wireImages = images;
    if (this.#pendingUserMessageId) {
      const start = history.findIndex((entry) => entry.id === this.#pendingUserMessageId);
      const pending = start < 0 ? [] : history.slice(start).flatMap((entry) =>
        entry.type === "message" && entry.message.role === "user" ? [entry.message] : []);
      if (pending.length) {
        wire = `These earlier user requests could not be confirmed as received. Read them as conversation history; the current message takes precedence:\n\n${pending.map((message) => contentText(message.content)).join("\n\n")}\n\nCurrent message:\n${wire}`;
        wireImages = [...pending.flatMap((message) => Array.isArray(message.content)
          ? message.content.filter((part): part is PromptImage => part.type === "image")
          : []), ...images];
      }
    }
    const currentPrompt = wire;
    if (this.#handoff) {
      const summary = handoffSummary(history);
      if (summary) wire = `${summary}\n\n${wire}`;
      this.#handoff = false;
    }
    const project = new Map(this.options.projectSkills?.map((skill) => [skill.name, skill]));
    const named = invokedSkills(this.#pendingUserMessageId ? wire : text, this.getSkills().map((skill) => skill.name));
    const skills = named.filter((name) => !project.has(name));
    const projectSkills = named.flatMap((name) => project.get(name) ?? []);
    const asked = { ...(skills.length ? { skills } : {}), ...(projectSkills.length ? { projectSkills } : {}) };
    // A crash or interrupted write must never leave an earlier ready marker
    // claiming that this native context still matches the branch.
    this.#storeNativeState("active");
    const turn = new TurnRecorder(this, this.options.model);
    let outcome: NativeTurnOutcome;
    try {
      try {
        outcome = await this.#driver.runTurn(
          { text: wire, images: wireImages, readOnly: this.#readOnly, ...asked },
          turn.sink(),
          signal,
        );
      } catch (cause) {
        if (!(cause instanceof NativeSessionExpiredError) || signal.aborted)
          throw cause;
        await this.#resetContext();
        const summary = handoffSummary(history);
        outcome = await this.#driver.runTurn(
          {
            text: summary ? `${summary}\n\n${currentPrompt}` : currentPrompt,
            images: wireImages,
            readOnly: this.#readOnly,
            ...asked,
          },
          turn.sink(),
          signal,
        );
        this.#handoff = false;
      }
    } catch (cause) {
      outcome = signal.aborted
        ? { status: "aborted" }
        : {
            status: "failed",
            error: cause instanceof Error ? cause.message : String(cause),
          };
    }
    if (signal.aborted && outcome.status === "completed")
      outcome = { status: "aborted" };
    turn.finish(outcome);
    const unaccepted = outcome.status === "failed" && outcome.inputAccepted === false;
    this.#pendingUserMessageId = unaccepted ? pendingUserMessageId : undefined;
    this.#interrupted = outcome.status === "aborted" || (unaccepted && interrupted);
    if (outcome.status === "completed") this.#storeNativeState("ready");
    else if (this.#canContinueAfter(outcome)) {
      this.#storeNativeState("ready");
    } else await this.#resetContext();
    return outcome.status !== "completed";
  }

  /**
   * An adapter may retain context after a stop or failure only when it knows
   * the session can take another turn. A forced stop still invalidates it.
   */
  #canContinueAfter(outcome: NativeTurnOutcome): boolean {
    return (
      outcome.status !== "completed" &&
      outcome.resumable === true &&
      !this.#running?.forced &&
      !this.#disposed &&
      !!this.#nativeSessionId
    );
  }

  #scheduleIdleStop(): void {
    clearTimeout(this.#idleTimer);
    if (this.#disposed) return;
    this.#idleTimer = setTimeout(
      () => this.#stopIdleProcess(),
      this.options.idleTimeoutMs ?? IDLE_PROCESS_MS,
    );
    this.#idleTimer.unref?.();
  }

  /**
   * Stops a CLI no message has used for a while. Its replacement starts only
   * with the next message and resumes the same native session, which is
   * valid here: a turn that failed, or that did not report its end when
   * stopped, has already reset the context.
   */
  #stopIdleProcess(): void {
    if (this.#running || this.#disposed) return;
    const idle = this.#driver;
    if (this.#pendingAgentDriver === idle || idle.hasBackgroundWork?.()) {
      this.#scheduleIdleStop();
      return;
    }
    this.#driver = this.#createDriver(this.#nativeSessionId);
    this.#idleStop = Promise.resolve(idle.dispose()).catch(() => {});
  }

  /** Cancels the idle stop and returns a stop still in progress, if any; awaiting nothing keeps the snapshot synchronous. */
  #takeIdleStop(): Promise<void> | undefined {
    clearTimeout(this.#idleTimer);
    const stopping = this.#idleStop;
    this.#idleStop = undefined;
    return stopping;
  }

  #storeNativeState(state: StoredNativeSession["state"]): void {
    this.sessionManager.appendCustomEntry(NATIVE_SESSION_ENTRY, {
      version: 2,
      runtime: this.runtime,
      ...(this.options.profileId ? { profileId: this.options.profileId } : {}),
      state,
      ...(state !== "invalid" && this.#nativeSessionId
        ? { sessionId: this.#nativeSessionId }
        : {}),
      ...(state === "ready" && this.#interrupted
        ? { interrupted: true as const }
        : {}),
      ...(state === "ready" && this.#pendingUserMessageId
        ? { pendingUserMessageId: this.#pendingUserMessageId }
        : {}),
    } satisfies StoredNativeSession);
  }

  async #resetContext(): Promise<void> {
    this.#storeNativeState("invalid");
    this.#nativeSessionId = undefined;
    this.#interrupted = false;
    this.#pendingUserMessageId = undefined;
    this.#driver.onAgentTurn?.(undefined);
    this.#pendingAgentDriver = undefined;
    await this.#driver.dispose();
    this.#driver = this.#createDriver(undefined);
    this.#handoff = hasMessages(this.sessionManager.getBranch());
    this.#usage = undefined;
  }

  /** Stores a user message after the checkpoint taken for it, as Pi does. False when the snapshot failed. */
  async #storeUserMessage(
    text: string,
    images: PromptImage[],
  ): Promise<boolean> {
    const message = {
      role: "user" as const,
      content: images.length
        ? [{ type: "text" as const, text }, ...images]
        : text,
      timestamp: Date.now(),
    };
    this.#emit({ type: "message_start", message } as AgentSessionEvent);
    const snapshot = this.options.snapshotBeforeMessage;
    if (snapshot) {
      try {
        await recordCheckpoint(
          (data) =>
            this.sessionManager.appendCustomEntry(CHECKPOINT_ENTRY, data),
          snapshot,
        );
      } catch (cause) {
        this.#checkpointFailure ??= { cause };
        return false;
      }
    }
    // As in Pi, the message ends before it is stored: OhMyGame finds the message's checkpoint among the entries before it.
    this.#emit({ type: "message_end", message } as AgentSessionEvent);
    this.storeMessage(message);
    return true;
  }

  #emit(event: CodingSessionEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        /* A listener's failure is its own. */
      }
    }
  }
}

interface ToolState {
  name: string;
  args: Record<string, unknown>;
  started: boolean;
  finished: boolean;
}

/**
 * Turns what an adapter reports into Pi's events and messages. An assistant
 * message collects text, reasoning and tool calls until a tool runs or the
 * turn ends; each tool result is its own message, as in a Pi session.
 */
class TurnRecorder {
  #retrying = false;
  #assistant?: { message: AssistantRecord; blocks: Map<string, number> };
  #tools = new Map<string, ToolState>();
  /** Cumulative text survives flushing an assistant before a tool starts. */
  #blockText = new Map<string, string>();
  #usage: NativeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** The turn's measured figures, once the adapter reports them at its end. */
  #turnFigures?: { tokensPerSecond?: number; cacheHitPercent?: number };

  constructor(
    private readonly session: NativeCodingSession,
    private readonly model: string,
  ) {}

  sink(): NativeTurnSink {
    return {
      limits: (limits) => this.session.reportLimits(limits),
      text: (key, delta) => this.#text("text", key, delta),
      textDone: (key, text) => this.#textDone("text", key, text),
      thinking: (key, delta) => this.#text("thinking", key, delta),
      thinkingDone: (key, text) => this.#textDone("thinking", key, text),
      toolCall: (callId, name, args) => this.#toolCall(callId, name, args),
      toolStarted: (callId) => this.#toolStarted(callId),
      toolUpdate: (callId, result) => {
        const tool = this.#tools.get(callId);
        if (!tool || tool.finished) return;
        this.#toolStarted(callId);
        this.session.emit({
          type: "tool_execution_update",
          toolCallId: callId,
          toolName: tool.name,
          args: tool.args,
          partialResult: result,
        } as AgentSessionEvent);
      },
      toolResult: (callId, result, isError) =>
        this.#toolResult(callId, result, isError),
      proposedPlan: (callId, markdown) => {
        this.#toolCall(callId, PROPOSED_PLAN_TOOL, { plan: markdown });
        this.#toolResult(callId, { content: [{ type: "text", text: "The plan is shown to the user." }] }, false);
      },
      spent: (usage, model) => {
        if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite <= 0)
          return;
        this.session.sessionManager.appendCustomEntry(NATIVE_USAGE_ENTRY, {
          version: 1,
          runtime: this.session.runtime,
          model: model || this.model,
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          at: Date.now(),
        } satisfies StoredNativeUsage);
      },
      error: (message) => {
        this.#retrying = false;
        this.session.emit({ type: "native_turn_error", message });
      },
      retryStart: (details) => {
        this.#retrying = true;
        this.session.emit({ type: "native_retry_start", ...details });
      },
      retryRecovered: () => {
        if (!this.#retrying) return;
        this.#retrying = false;
        this.session.emit({ type: "native_retry_recovered" });
      },
      usage: (usage, contextWindow, contextTokens, turnFigures) => {
        this.#usage = usage;
        if (turnFigures !== undefined) this.#turnFigures = turnFigures;
        this.session.reportUsage(
          contextTokens ?? usage.input + usage.cacheRead + usage.cacheWrite,
          contextWindow,
        );
      },
      compaction: (phase, result) => {
        if (phase === "start") {
          this.closeAssistant();
          this.session.emit({
            type: "compaction_start",
            reason: "manual",
          } as AgentSessionEvent);
        } else {
          this.session.sessionManager.appendCustomEntry(
            "ohmygame-native-compaction",
            { version: 1, ...result },
          );
          this.session.emit({
            type: "compaction_end",
            reason: "manual",
            result:
              result?.summary !== undefined ||
              result?.tokensBefore !== undefined
                ? {
                    summary: result.summary ?? "",
                    tokensBefore: result.tokensBefore ?? 0,
                  }
                : undefined,
            aborted: result?.aborted ?? false,
            willRetry: false,
            ...(result?.error ? { errorMessage: result.error } : {}),
          } as AgentSessionEvent);
        }
      },
      nativeSession: (sessionId) => this.session.recordNativeSession(sessionId),
      requestUserInput: (input, options) => this.session.askUserInput(input, options),
      requestApproval: (details, options) =>
        this.session.approve(
          details,
          options?.callId ?? this.#lastToolCallId() ?? randomUUID(),
          options?.signal,
        ),
    };
  }

  /** Ends the assistant message in progress, as before a tool runs or a message is steered in. */
  closeAssistant(
    stopReason: "stop" | "toolUse" | "aborted" | "error" = "toolUse",
    errorMessage?: string,
  ): void {
    const current = this.#assistant;
    if (!current) return;
    this.#assistant = undefined;
    const message = current.message;
    for (const [, index] of current.blocks) {
      const block = message.content[index];
      if (block?.type === "text")
        this.#emitUpdate(
          { type: "text_end", contentIndex: index, content: block.text },
          message,
        );
      else if (block?.type === "thinking")
        this.#emitUpdate(
          {
            type: "thinking_end",
            contentIndex: index,
            content: block.thinking,
          },
          message,
        );
    }
    message.stopReason = stopReason;
    message.usage = usageRecord(this.#usage);
    // The Codex turn's own figures, on the final message the turn leaves;
    // its requests' spans cannot be measured, so the message keeps these
    // instead. Other runtimes never set them.
    if (this.session.runtime === "codex-cli" && this.#turnFigures !== undefined) {
      const figures = this.#turnFigures;
      if (figures.tokensPerSecond !== undefined) message.responseTokensPerSecond = figures.tokensPerSecond;
      if (figures.cacheHitPercent !== undefined) message.cacheHitPercent = figures.cacheHitPercent;
    }
    if (errorMessage) message.errorMessage = errorMessage;
    this.session.storeMessage(message as unknown as Record<string, unknown>);
    this.session.emit({
      type: "message_end",
      message,
    } as unknown as AgentSessionEvent);
  }

  finish(outcome: NativeTurnOutcome): void {
    // Tools the agent never finished cannot be finished now.
    for (const [callId, tool] of this.#tools) {
      if (!tool.finished)
        this.#toolResult(
          callId,
          {
            content: [
              {
                type: "text",
                text:
                  outcome.status === "aborted"
                    ? "Stopped"
                    : "The agent did not finish this tool call",
              },
            ],
          },
          true,
        );
    }
    if (outcome.status === "completed") {
      // A native loop may finish after a denied tool without final text.
      // Persist the terminal stop so reload does not invent an interruption.
      if (!this.#assistant)
        this.#assistant = { message: this.#newMessage(), blocks: new Map() };
      this.closeAssistant("stop");
      return;
    }
    const stopReason = outcome.status === "aborted" ? "aborted" : "error";
    const errorMessage =
      outcome.status === "failed" ? outcome.error : undefined;
    if (!this.#assistant)
      this.#assistant = { message: this.#newMessage(), blocks: new Map() };
    this.closeAssistant(stopReason, errorMessage);
  }

  #ensureAssistant(): {
    message: AssistantRecord;
    blocks: Map<string, number>;
  } {
    if (this.#assistant) return this.#assistant;
    const message = this.#newMessage();
    this.#assistant = { message, blocks: new Map() };
    this.session.emit({
      type: "message_start",
      message,
    } as unknown as AgentSessionEvent);
    return this.#assistant;
  }

  #newMessage(): AssistantRecord {
    return {
      role: "assistant",
      content: [],
      api: NATIVE_API,
      provider: this.session.runtime,
      model: this.model,
      usage: usageRecord(this.#usage),
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  #text(kind: "text" | "thinking", key: string, delta: string): void {
    if (!delta) return;
    const current = this.#ensureAssistant();
    const blockKey = `${kind}:${key}`;
    this.#blockText.set(
      blockKey,
      (this.#blockText.get(blockKey) ?? "") + delta,
    );
    let index = current.blocks.get(blockKey);
    if (index === undefined) {
      index = current.message.content.length;
      current.message.content.push(
        kind === "text"
          ? { type: "text", text: "" }
          : { type: "thinking", thinking: "" },
      );
      current.blocks.set(blockKey, index);
      this.#emitUpdate(
        {
          type: kind === "text" ? "text_start" : "thinking_start",
          contentIndex: index,
        },
        current.message,
      );
    }
    const block = current.message.content[index];
    if (block?.type === "text") block.text += delta;
    else if (block?.type === "thinking") block.thinking += delta;
    this.#emitUpdate(
      {
        type: kind === "text" ? "text_delta" : "thinking_delta",
        contentIndex: index,
        delta,
      },
      current.message,
    );
  }

  #textDone(kind: "text" | "thinking", key: string, text?: string): void {
    const blockKey = `${kind}:${key}`;
    const seen = this.#blockText.get(blockKey) ?? "";
    let index = this.#assistant?.blocks.get(blockKey);
    if (index === undefined) {
      // A final full-text event can arrive after its message was flushed for
      // a tool. Only an unseen suffix belongs in a new assistant segment.
      const unseen = text?.startsWith(seen) ? text.slice(seen.length) : text;
      if (!unseen) return;
      if (text !== undefined && !text.startsWith(seen))
        this.#blockText.delete(blockKey);
      this.#text(kind, key, unseen);
      index = this.#assistant?.blocks.get(blockKey);
      if (index === undefined) return;
    }
    const current = this.#assistant!;
    const block = current.message.content[index];
    if (block?.type === "text" || block?.type === "thinking") {
      const content = block.type === "text" ? block.text : block.thinking;
      // Earlier portions may already be stored in a message before a tool.
      const prefixLength =
        (this.#blockText.get(blockKey)?.length ?? content.length) -
        content.length;
      const final = text !== undefined ? text.slice(prefixLength) : content;
      if (block.type === "text") block.text = final;
      else block.thinking = final;
      this.#emitUpdate(
        {
          type: kind === "text" ? "text_end" : "thinking_end",
          contentIndex: index,
          content: final,
        },
        current.message,
      );
      if (text !== undefined) this.#blockText.set(blockKey, text);
    }
    current.blocks.delete(blockKey);
  }

  #toolCall(callId: string, name: string, args: Record<string, unknown>): void {
    if (this.#tools.has(callId)) return;
    const current = this.#ensureAssistant();
    const index = current.message.content.length;
    const toolCall = {
      type: "toolCall" as const,
      id: callId,
      name,
      arguments: args,
    };
    current.message.content.push(toolCall);
    this.#tools.set(callId, { name, args, started: false, finished: false });
    this.#emitUpdate(
      { type: "toolcall_start", contentIndex: index },
      current.message,
    );
    this.#emitUpdate(
      { type: "toolcall_end", contentIndex: index, toolCall },
      current.message,
    );
  }

  #toolStarted(callId: string): void {
    const tool = this.#tools.get(callId);
    if (!tool || tool.started) return;
    this.closeAssistant("toolUse");
    tool.started = true;
    this.session.emit({
      type: "tool_execution_start",
      toolCallId: callId,
      toolName: tool.name,
      args: tool.args,
    } as AgentSessionEvent);
  }

  #toolResult(
    callId: string,
    result: NativeToolResult,
    isError: boolean,
  ): void {
    const tool = this.#tools.get(callId);
    if (!tool || tool.finished) return;
    this.#toolStarted(callId);
    tool.finished = true;
    this.session.emit({
      type: "tool_execution_end",
      toolCallId: callId,
      toolName: tool.name,
      result,
      isError,
    } as AgentSessionEvent);
    this.session.storeMessage({
      role: "toolResult",
      toolCallId: callId,
      toolName: tool.name,
      content: result.content,
      ...(result.details !== undefined ? { details: result.details } : {}),
      isError,
      timestamp: Date.now(),
    });
  }

  #lastToolCallId(): string | undefined {
    return [...this.#tools].findLast(([, tool]) => !tool.finished)?.[0];
  }

  #emitUpdate(
    assistantMessageEvent: Record<string, unknown>,
    message: AssistantRecord,
  ): void {
    this.session.emit({
      type: "message_update",
      message,
      assistantMessageEvent: { ...assistantMessageEvent, partial: message },
    } as unknown as AgentSessionEvent);
  }
}

type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | {
      type: "toolCall";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };

interface AssistantRecord {
  role: "assistant";
  content: AssistantBlock[];
  api: string;
  provider: string;
  model: string;
  usage: ReturnType<typeof usageRecord>;
  stopReason: string;
  errorMessage?: string;
  timestamp: number;
  /** The turn's measured speed, when its adapter reports one at its end (Codex). */
  responseTokensPerSecond?: number;
  /** The turn's token-weighted cache hit, when its adapter reports one (Codex). */
  cacheHitPercent?: number;
}

function usageRecord(usage: NativeUsage) {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens:
      usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function latestNativeSession(
  entries: readonly SessionEntry[],
  runtime: AgentRuntimeId,
  profileId?: string,
): StoredNativeSession | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    // Only a ready turn anchors resumable context. A later Pi/native
    // message, compaction or model switch means that anchor is stale.
    if (
      entry?.type === "message" ||
      entry?.type === "compaction" ||
      entry?.type === "model_change"
    )
      return undefined;
    if (entry?.type !== "custom" || entry.customType !== NATIVE_SESSION_ENTRY)
      continue;
    const data = entry.data as Partial<StoredNativeSession> | undefined;
    // A later session of another agent means this agent's earlier one has not seen what came since.
    if (
      data?.version !== 2 ||
      data.state !== "ready" ||
      typeof data.sessionId !== "string" ||
      !data.sessionId
    )
      return undefined;
    return data.runtime === runtime && (data.profileId ?? "system") === (profileId ?? "system")
      ? {
          version: 2,
          runtime,
          state: "ready",
          sessionId: data.sessionId,
          ...(data.interrupted === true ? { interrupted: true as const } : {}),
          ...(typeof data.pendingUserMessageId === "string"
            ? { pendingUserMessageId: data.pendingUserMessageId }
            : {}),
        }
      : undefined;
  }
  return undefined;
}

/** Whether `work` settles within `timeout` milliseconds. */
export async function bounded(
  work: Promise<unknown>,
  timeout: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function hasMessages(entries: readonly SessionEntry[]): boolean {
  return entries.some((entry) => entry.type === "message");
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text"
        ? [String((part as { text?: unknown }).text ?? "")]
        : [],
    )
    .join("");
}
