import { nativeQuestions } from "./user-input.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_PERMISSION_MODES,
  FULL_ACCESS_PERMISSION_MODES,
  isAgentPermissionMode,
  type ApprovalDecision,
  type ApprovalRequestDetails,
} from "../../shared/agent-runtimes.js";
import type { AgentUsageLimit } from "../../shared/contracts.js";
import type {
  NativeDriver,
  NativeTurnInput,
  NativeTurnOutcome,
  NativeTurnSink,
} from "./native-session.js";
import { AgentProcess, processFailure } from "./process.js";
import { BRIDGE_SERVER_NAME } from "./tool-bridge.js";
import { GENERATION_TOOL_NAMES } from "../agent-tools.js";
import { EXTERNAL_MCP_SERVER_NAME } from "../../shared/external-mcp.js";
import {
  BridgeResults,
  number,
  piToolCall,
  PLANNING_DENIAL,
  record,
  textResult,
  type DriverContext,
} from "./driver-context.js";
import { skillInstruction, stageSkills, stagedSkillsRoot } from "./skills.js";
import { skillMentionRanges } from "../../shared/skill-mentions.js";
import { NativeSessionExpiredError } from "./native-session.js";
import { canonicalPath, inside } from "./paths.js";
import { cliProbeError, runtimeStartupError } from "./compatibility.js";

const CONTROL_TIMEOUT_MS = 30_000;
// The plugin each session's Skills reach Claude Code in.
const SESSION_PLUGIN = "ohmygame";

/**
 * Claude Code can launch subagents and shells in the background, and
 * schedule prompts, that report after its turn has ended. A turn here ends
 * with Claude's result, so later reports would have no turn to land in:
 * keep that work in the foreground.
 */
const FOREGROUND_ONLY = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
};

interface PendingTurn {
  sink: NativeTurnSink;
  resolve: (outcome: NativeTurnOutcome) => void;
  signal: AbortSignal;
  blocks: Map<string, "text" | "thinking">;
  streamed: Set<string>;
  /** Tool calls Claude Code is about to run; one may begin before its call is reported. */
  started: Set<string>;
  readOnly: boolean;
  /** The latest model request's usage, which is what the context holds; the result's usage adds up every request. */
  requestUsage?: Record<string, unknown>;
}

/**
 * Claude Code over its stream-json protocol, with one long-lived process per
 * session. Messages go in on stdin, which stays open for later turns. OhMyGame's tools are an
 * in-process MCP server answered over the same pipe, and permission requests
 * come back on it too: no port, no token, no file in the workspace. Claude
 * Code's own permission rules decide what it asks; OhMyGame shows the
 * question and returns the person's answer.
 */
export class ClaudeCodeDriver implements NativeDriver {
  #inputRequests = new Map<string, AbortController>();
  #process?: AgentProcess;
  #starting?: Promise<AgentProcess>;
  #turn?: PendingTurn;
  #sessionId?: string;
  /** Whether the running process was asked to continue an existing session rather than start one. */
  #resuming = false;
  #limits: AgentUsageLimit[] = [];
  /** The Skills staged in the session's plugin, which Claude Code names `ohmygame:<name>`. */
  #stagedSkills = new Set<string>();
  #permissionMode?: ClaudePermissionMode;
  #controls = new Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (cause: Error) => void;
    }
  >();
  #results = new BridgeResults();
  #messageId?: string;
  #compacting?: { tokensBefore?: number };
  #disposed = false;

  constructor(private readonly context: DriverContext) {
    this.#sessionId = context.resume;
  }

  async runTurn(
    input: NativeTurnInput,
    sink: NativeTurnSink,
    signal: AbortSignal,
  ): Promise<NativeTurnOutcome> {
    if (signal.aborted) return { status: "aborted" };
    let child: AgentProcess;
    try {
      child = await this.#start(input.readOnly);
    } catch (cause) {
      if (signal.aborted) return { status: "aborted" };
      if (
        this.#resuming &&
        /no (?:conversation|session) found|session (?:id )?.*(?:not found|does not exist)/i.test(
          String(cause),
        )
      )
        throw new NativeSessionExpiredError(String(cause));
      throw runtimeStartupError(cause);
    }
    if (signal.aborted) return { status: "aborted" };
    await this.#setPermissionMode(this.#mode(input.readOnly));
    if (signal.aborted) return { status: "aborted" };
    const outcome = await new Promise<NativeTurnOutcome>((resolve) => {
      this.#turn = {
        sink,
        resolve,
        signal,
        blocks: new Map(),
        streamed: new Set(),
        started: new Set(),
        readOnly: input.readOnly,
      };
      try {
        child.write(userMessage(input, this.#stagedSkills));
      } catch (cause) {
        this.#turn = undefined;
        resolve({
          status: "failed",
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    });
    if (
      outcome.status === "failed" &&
      this.#resuming &&
      /no (?:conversation|session) found|session (?:id )?.*(?:not found|does not exist)/i.test(
        outcome.error,
      )
    )
      throw new NativeSessionExpiredError(outcome.error);
    return outcome;
  }

  async warm(): Promise<void> {
    await this.#start(false);
  }

  async interrupt(): Promise<void> {
    if (!this.#process?.running || !this.#turn) return;
    await this.#control({ subtype: "interrupt" }).catch(() => {});
  }

  async compact(
    sink: NativeTurnSink,
    signal: AbortSignal,
    instructions?: string,
  ): Promise<void> {
    sink.compaction("start");
    const compacting: { tokensBefore?: number } = {};
    this.#compacting = compacting;
    let outcome: NativeTurnOutcome = { status: "aborted" };
    try {
      outcome = await this.runTurn(
        {
          text: `/compact${instructions ? ` ${instructions}` : ""}`,
          images: [],
          readOnly: false,
        },
        sink,
        signal,
      );
    } finally {
      this.#compacting = undefined;
      sink.compaction(
        "end",
        outcome.status === "failed"
          ? { error: outcome.error }
          : compacting.tokensBefore !== undefined
            ? { tokensBefore: compacting.tokensBefore }
            : {},
      );
    }
    if (outcome.status === "failed") throw new Error(outcome.error);
  }

  async dispose(): Promise<void> {
    this.#cancelInputs();
    this.#disposed = true;
    for (const control of this.#controls.values())
      control.reject(new Error("The agent session was closed"));
    this.#controls.clear();
    const child = this.#process;
    await child?.stop();
    this.#process = undefined;
  }

  async #start(readOnly: boolean): Promise<AgentProcess> {
    if (this.#process?.running) return this.#process;
    return (this.#starting ??= (async () => {
      try {
        const args = await this.#arguments(readOnly);
        if (this.#disposed) throw new Error("The agent session was closed");
        const child = new AgentProcess({
          binaryPath: this.context.binaryPath,
          args,
          cwd: this.context.workspacePath,
          env: { ...this.context.env, ...FOREGROUND_ONLY },
          processDirectory: this.context.processDirectory,
          onLine: (line) => this.#receive(line),
          onExit: (code, signal, stderr) =>
            this.#exited(child, code, signal, stderr),
        });
        this.#process = child;
        this.#permissionMode = this.#mode(readOnly);
        await this.#control({
          subtype: "initialize",
          sdkMcpServers: [BRIDGE_SERVER_NAME],
          hooks: { PreToolUse: [{ hookCallbackIds: [PRE_TOOL_HOOK] }] },
        });
        if (this.#disposed) throw new Error("The agent session was closed");
        return child;
      } finally {
        this.#starting = undefined;
      }
    })());
  }

  async #arguments(readOnly: boolean): Promise<string[]> {
    const { context } = this;
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--permission-mode",
      this.#mode(readOnly),
      "--mcp-config",
      JSON.stringify({
        mcpServers: {
          [BRIDGE_SERVER_NAME]: { type: "sdk", name: BRIDGE_SERVER_NAME },
        },
      }),
      "--model",
      context.model,
      ...(context.sealed
        ? [
            // Only the bridge's tools: none of Claude Code's own, and none of
            // the person's MCP servers, settings, hooks, memory or commands.
            "--system-prompt",
            context.instructions,
            "--tools",
            "",
            "--strict-mcp-config",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            ...(context.sealed.ephemeral ? ["--no-session-persistence"] : []),
          ]
        : ["--append-system-prompt", context.instructions]),
    ];
    if (context.reasoningLevel) args.push("--effort", context.reasoningLevel);
    // Headless Claude Code leaves fast mode off unless a client opts in.
    if (context.fastMode) args.push("--settings", JSON.stringify({ fastMode: true }));
    // Planning leaves bypassPermissions for plan mode, and Claude Code
    // returns to it afterwards only when the session may use it.
    if (this.#mode(false) === "bypassPermissions")
      args.push("--allow-dangerously-skip-permissions");
    // Avoid recursively reconnecting to OhMyGame through the person's own MCP config.
    args.push("--disallowedTools", `mcp__${EXTERNAL_MCP_SERVER_NAME}`);
    if (!context.sealed && context.skillDirectories.length) {
      // Skills reach Claude Code as a plugin of this session's own.
      const skills = stagedSkillsRoot(
        "claude-code-cli",
        context.privateDirectory,
      );
      const plugin = path.dirname(skills);
      await mkdir(path.join(plugin, ".claude-plugin"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        JSON.stringify({
          name: SESSION_PLUGIN,
          version: "1.0.0",
          description: "OhMyGame Skills for this project",
        }),
      );
      // Its folder is a working directory too, so reading a Skill's files is not
      // a request to reach outside the project.
      this.#stagedSkills = new Set(await stageSkills(context.skillDirectories, skills));
      if (this.#stagedSkills.size)
        args.push("--plugin-dir", plugin, "--add-dir", plugin);
    }
    this.#resuming = Boolean(this.#sessionId);
    if (this.#sessionId) args.push("--resume", this.#sessionId);
    else {
      this.#sessionId = randomUUID();
      args.push("--session-id", this.#sessionId);
    }
    return args;
  }

  /**
   * Work runs in the Claude Code mode the person chose, planning in Claude
   * Code's own plan mode. There Claude writes its plan file and proposes the
   * plan with ExitPlanMode, which the conversation shows; the hook still
   * refuses edits to the project, and whatever Claude Code would ask about is
   * refused without asking.
   */
  #mode(readOnly: boolean): ClaudePermissionMode {
    // A sealed turn has only OhMyGame's tools, which need no permission.
    if (this.context.sealed) return "default";
    if (readOnly) return "plan";
    const chosen = this.context.permissionMode;
    return isAgentPermissionMode("claude-code-cli", chosen)
      ? (chosen as ClaudePermissionMode)
      : FULL_ACCESS_PERMISSION_MODES["claude-code-cli"];
  }

  async #setPermissionMode(mode: ClaudePermissionMode): Promise<void> {
    if (this.#permissionMode === mode) return;
    try {
      await this.#control({ subtype: "set_permission_mode", mode });
    } catch (cause) {
      // Auto mode depends on the model. Without it Claude Code stays in
      // default mode and asks, as it does when it starts in auto mode.
      if (mode !== "auto" || !/auto mode unavailable/i.test(String(cause)))
        throw cause;
      mode = "default";
    }
    this.#permissionMode = mode;
  }

  #control(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.#process;
    if (!child?.running)
      return Promise.reject(new Error("Claude Code is not running"));
    const id = `ohmygame-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#controls.delete(id);
        reject(
          new Error(`Claude Code did not answer ${String(request.subtype)}`),
        );
      }, CONTROL_TIMEOUT_MS);
      this.#controls.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (cause) => {
          clearTimeout(timer);
          reject(cause);
        },
      });
      child.write({ type: "control_request", request_id: id, request });
    });
  }

  #receive(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const turn = this.#turn;
    switch (message.type) {
      case "control_response": {
        const response = record(message.response);
        const pending = this.#controls.get(String(response?.request_id));
        if (!pending) return;
        this.#controls.delete(String(response?.request_id));
        if (response?.subtype === "error")
          pending.reject(
            new Error(
              String(response.error ?? "Claude Code refused the request"),
            ),
          );
        else pending.resolve(record(response?.response) ?? {});
        return;
      }
      case "control_cancel_request":
        this.#inputRequests.get(String(message.request_id))?.abort();
        return;
      case "control_request":
        void this.#answerControl(
          String(message.request_id),
          record(message.request) ?? {},
        );
        return;
      case "system": {
        if (typeof message.session_id === "string" && message.session_id) {
          this.#sessionId = message.session_id;
          turn?.sink.nativeSession(message.session_id);
        }
        if (message.subtype === "compact_boundary" && turn) {
          const metadata = record(message.compact_metadata);
          const tokensBefore =
            typeof metadata?.pre_tokens === "number"
              ? metadata.pre_tokens
              : undefined;
          // A compaction that was asked for is reported once it is over; one Claude Code started itself, here.
          if (this.#compacting) this.#compacting.tokensBefore = tokensBefore;
          else {
            turn.sink.compaction("start");
            turn.sink.compaction(
              "end",
              tokensBefore !== undefined ? { tokensBefore } : {},
            );
          }
        }
        if (message.subtype === "api_retry" && turn) {
          turn.sink.retryStart?.({
            attempt: number(message.attempt) || undefined,
            maxAttempts: number(message.max_retries) || undefined,
            delayMs: number(message.retry_delay_ms),
            errorMessage: typeof message.error === "string" ? message.error : "Claude Code API request failed",
          });
        }
        return;
      }
      case "stream_event":
        if (turn && message.parent_tool_use_id == null) {
          const event = record(message.event) ?? {};
          if (event.type === "message_start") turn.sink.retryRecovered?.();
          this.#streamEvent(turn, event);
        }
        return;
      case "assistant":
        if (turn && message.parent_tool_use_id == null) {
          if (!message.error && !message.aborted) turn.sink.retryRecovered?.();
          this.#assistant(turn, record(message.message) ?? {});
        }
        return;
      case "user":
        if (turn && message.parent_tool_use_id == null)
          this.#toolResults(turn, record(message.message) ?? {});
        return;
      case "result":
        this.#result(message);
        return;
      case "rate_limit_event": {
        // An event may carry one window; the others keep their last value.
        const reported = claudeLimits(record(message.rate_limit_info));
        if (!reported.length) return;
        const ids = new Set(reported.map((limit) => limit.id));
        this.#limits = [
          ...this.#limits.filter((limit) => !ids.has(limit.id)),
          ...reported,
        ].sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0));
        turn?.sink.limits?.(this.#limits);
        return;
      }
      default:
        return;
    }
  }

  #streamEvent(turn: PendingTurn, event: Record<string, unknown>): void {
    const messageId = this.#messageId ?? "message";
    if (event.type === "message_start") {
      this.#messageId = String(record(event.message)?.id ?? randomUUID());
      return;
    }
    const index = typeof event.index === "number" ? event.index : -1;
    const key = `${messageId}:${index}`;
    if (event.type === "content_block_start") {
      const block = record(event.content_block);
      if (block?.type === "text" || block?.type === "thinking")
        turn.blocks.set(key, block.type);
    } else if (event.type === "content_block_delta") {
      const delta = record(event.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        turn.streamed.add(key);
        turn.sink.text(key, delta.text);
      } else if (
        delta?.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        turn.streamed.add(key);
        turn.sink.thinking(key, delta.thinking);
      }
    } else if (event.type === "content_block_stop") {
      const kind = turn.blocks.get(key);
      if (kind === "text") turn.sink.textDone(key);
      else if (kind === "thinking") turn.sink.thinkingDone(key);
      turn.blocks.delete(key);
    }
  }

  #assistant(turn: PendingTurn, message: Record<string, unknown>): void {
    const id = String(message.id ?? this.#messageId ?? randomUUID());
    turn.requestUsage = record(message.usage) ?? turn.requestUsage;
    const content = Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>)
      : [];
    content.forEach((block, index) => {
      const key = `${id}:${index}`;
      // Text that streamed in is already there; text that did not is added whole.
      if (
        block.type === "text" &&
        typeof block.text === "string" &&
        !turn.streamed.has(key)
      )
        turn.sink.textDone(key, block.text);
      else if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        !turn.streamed.has(key)
      )
        turn.sink.thinkingDone(key, block.thinking);
      else if (block.type === "tool_use" && typeof block.id === "string" && block.name === "ExitPlanMode") {
        // The plan Claude proposes in plan mode, shown as the turn's plan.
        const plan = record(block.input)?.plan;
        if (typeof plan === "string" && plan.trim()) turn.sink.proposedPlan(block.id, plan);
      } else if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        !HIDDEN_TOOLS.has(String(block.name))
      ) {
        const call = claudeToolCall(
          String(block.name ?? "tool"),
          record(block.input) ?? {},
        );
        turn.sink.toolCall(block.id, call.name, call.args);
        if (turn.started.has(block.id)) turn.sink.toolStarted(block.id);
      }
    });
  }

  #toolResults(turn: PendingTurn, message: Record<string, unknown>): void {
    const content = Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>)
      : [];
    for (const block of content) {
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string")
        continue;
      const bridged = this.#results.take(block.tool_use_id);
      if (bridged)
        turn.sink.toolResult(
          block.tool_use_id,
          bridged.result,
          bridged.isError,
        );
      else
        turn.sink.toolResult(
          block.tool_use_id,
          textResult(block.content),
          block.is_error === true,
        );
    }
  }

  #cancelInputs(): void {
    for (const controller of this.#inputRequests.values()) controller.abort();
    this.#inputRequests.clear();
  }

  #result(message: Record<string, unknown>): void {
    const turn = this.#turn;
    if (!turn) return;
    this.#cancelInputs();
    this.#turn = undefined;
    const usage = turn.requestUsage ?? record(message.usage);
    if (usage) {
      const models = record(message.modelUsage);
      const contextWindow = models
        ? Object.values(models)
            .map((value) => record(value)?.contextWindow)
            .find((value): value is number => typeof value === "number")
        : undefined;
      const lastInput =
        number(usage.input_tokens) +
        number(usage.cache_read_input_tokens) +
        number(usage.cache_creation_input_tokens);
      turn.sink.usage(
        {
          input: number(usage.input_tokens),
          output: number(usage.output_tokens),
          cacheRead: number(usage.cache_read_input_tokens),
          cacheWrite: number(usage.cache_creation_input_tokens),
        },
        contextWindow,
        lastInput || undefined,
      );
    }
    // The result's usage adds up this turn's requests; its modelUsage, by
    // contrast, keeps counting from when the process started.
    const spent = record(message.usage);
    if (spent) {
      const models = Object.keys(record(message.modelUsage) ?? {});
      turn.sink.spent(
        {
          input: number(spent.input_tokens),
          output: number(spent.output_tokens),
          cacheRead: number(spent.cache_read_input_tokens),
          cacheWrite: number(spent.cache_creation_input_tokens),
        },
        models.length === 1 ? models[0] : undefined,
      );
    }
    if (turn.signal.aborted) {
      // Claude Code reported the stopped turn's end, so nothing of it is still
      // running. A failure that raced the stop, such as a spent quota, still
      // resets the context as it would have without the stop.
      turn.resolve({ status: "aborted", resumable: endedByStop(message) });
      return;
    }
    if (
      message.is_error === true ||
      (typeof message.subtype === "string" && message.subtype !== "success")
    ) {
      const text =
        typeof message.result === "string" && message.result
          ? message.result
          : Array.isArray(message.errors)
            ? message.errors.join("\n")
            : `Claude Code ended the turn: ${String(message.subtype)}`;
      turn.resolve({ status: "failed", error: text });
      return;
    }
    turn.resolve({ status: "completed" });
  }

  async #answerControl(
    requestId: string,
    request: Record<string, unknown>,
  ): Promise<void> {
    const child = this.#process;
    let response: Record<string, unknown>;
    try {
      response = await this.#control_response(request, requestId);
    } catch (cause) {
      if (this.#process === child)
        child?.answer({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: requestId,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        });
      return;
    }
    if (this.#process === child)
      child?.answer({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      });
  }

  async #control_response(
    request: Record<string, unknown>,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    if (request.subtype === "hook_callback") {
      if (request.callback_id !== PRE_TOOL_HOOK)
        throw new Error("Unknown hook callback");
      const input = record(request.input) ?? {};
      const turn = this.#turn;
      const tool = String(input.tool_name ?? "");
      const callId =
        typeof request.tool_use_id === "string"
          ? request.tool_use_id
          : undefined;
      const refusal =
        !turn || turn.signal.aborted
          ? "No turn is running"
          : this.context.sealed && !tool.startsWith(`mcp__${BRIDGE_SERVER_NAME}__`)
            ? SEALED_DENIAL
            : refusedTool(tool, record(input.tool_input), turn.readOnly, this.context.workspacePath);
      if (refusal)
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: refusal,
          },
        };
      if (turn && callId) this.#started(turn, callId);
      if (tool === "AskUserQuestion") return {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "The user must answer this question." },
      };
      // No decision: Claude Code's own permission rules apply.
      return {};
    }
    if (request.subtype === "mcp_message") {
      const turn = this.#turn;
      if (!turn || turn.signal.aborted) throw new Error("No turn is running");
      const answer = await this.context.bridge.handle(
        request.message,
        (call, outcome) => this.#results.record(call.callId, outcome),
        turn.signal,
      );
      return {
        mcp_response: mayRunTogether(answer) ?? { jsonrpc: "2.0", result: {}, id: 0 },
      };
    }
    if (request.subtype === "can_use_tool") {
      const input = record(request.input) ?? {};
      const turn = this.#turn;
      if (!turn || turn.signal.aborted)
        return { behavior: "deny", message: "No turn is running" };
      const mcp = record(request.mcp_server);
      // OhMyGame's own tools need no permission; the daemon runs them.
      if (mcp?.name === BRIDGE_SERVER_NAME)
        return { behavior: "allow", updatedInput: input };
      if (this.context.sealed) return { behavior: "deny", message: SEALED_DENIAL };
      const toolName = String(request.tool_name ?? "tool");
      const refusal = refusedTool(toolName, input, turn.readOnly, this.context.workspacePath);
      if (refusal) return { behavior: "deny", message: refusal };
      if (toolName === "AskUserQuestion") {
        const questions = nativeQuestions(input.questions, "claude");
        const controller = new AbortController();
        this.#inputRequests.set(requestId, controller);
        try {
          const result = await turn.sink.requestUserInput(questions, {
            callId: `claude:${requestId}`, signal: AbortSignal.any([turn.signal, controller.signal]), allowAutomatic: true,
          });
          if (result.cancelled || controller.signal.aborted || turn.signal.aborted || this.#turn !== turn)
            return { behavior: "deny", message: "The user skipped these questions or the request ended. No answer or permission was given." };
          return { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(result.answers.map((answer) => [
            questions.questions.find((question) => question.id === answer.questionId)!.prompt, answer.values ?? answer.value,
          ])) } };
        } finally {
          if (this.#inputRequests.get(requestId) === controller) this.#inputRequests.delete(requestId);
        }
      }
      // Planning never stops to ask: what Claude Code would ask about is not reading.
      if (turn.readOnly) return { behavior: "deny", message: PLANNING_DENIAL };
      const toolId =
        typeof request.tool_use_id === "string"
          ? request.tool_use_id
          : undefined;
      const suggestions = Array.isArray(request.permission_suggestions)
        ? request.permission_suggestions.filter(
            (value): value is Record<string, unknown> => !!record(value),
          )
        : [];
      const decision = await turn.sink.requestApproval(
        claudeApproval(
          toolName,
          input,
          request,
          suggestions,
          this.context.workspacePath,
        ),
        { ...(toolId ? { callId: toolId } : {}), signal: turn.signal },
      );
      return claudeAnswer(decision, input, suggestions);
    }
    // Nothing else is asked of a host here; an empty success keeps the CLI going.
    return {};
  }

  /**
   * Claude Code reports a tool call and then its result, with nothing when the
   * tool begins. It runs a tool as soon as OhMyGame allows it, so that is when
   * the call is shown as running: a long command or build is visible, and can
   * be stopped, while it runs.
   */
  #started(turn: PendingTurn, callId: string): void {
    turn.started.add(callId);
    turn.sink.toolStarted(callId);
  }

  #exited(
    child: AgentProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ): void {
    if (this.#process === child) {
      this.#cancelInputs();
      this.#process = undefined;
    }
    for (const control of this.#controls.values())
      control.reject(
        cliProbeError(
          "Claude Code",
          processFailure("Claude Code", code, signal, stderr),
        ),
      );
    this.#controls.clear();
    const turn = this.#turn;
    this.#turn = undefined;
    if (!turn) return;
    turn.resolve(
      turn.signal.aborted || this.#disposed
        ? { status: "aborted" }
        : {
            status: "failed",
            error: processFailure("Claude Code", code, signal, stderr),
          },
    );
  }
}

/** Claude Code's own bookkeeping, such as loading the schemas of deferred tools, which is not work to show. */
const HIDDEN_TOOLS = new Set(["ToolSearch"]);

const PRE_TOOL_HOOK = "ohmygame-pre-tool";
/** What a sealed turn answers a tool of Claude Code's own, should one still be offered. */
const SEALED_DENIAL = "Only the tools OhMyGame provides are available here.";

/** A mode the person may choose, or plan mode, which planning turns use. */
type ClaudePermissionMode =
  | (typeof AGENT_PERMISSION_MODES)["claude-code-cli"][number]
  | "plan";

/**
 * Marks the generation tools in a tool listing as ones Claude Code may run at
 * once. It runs an MCP tool beside others only when the tool says it is
 * read-only, and otherwise one at a time: eight sounds wait behind three
 * animations that take minutes each. These tools are not read-only; the hint
 * is the only switch there is. Claude Code's plan mode then lets them
 * through too, but a planning turn's bridge refuses them itself.
 */
function mayRunTogether(
  answer: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const tools = record(answer?.result)?.tools;
  if (!answer || !Array.isArray(tools)) return answer;
  return {
    ...answer,
    result: {
      ...record(answer.result),
      tools: tools.map((tool: { name?: unknown }) =>
        typeof tool.name === "string" && GENERATION_TOOL_NAMES.has(tool.name)
          ? { ...tool, annotations: { readOnlyHint: true } }
          : tool,
      ),
    },
  };
}

/** Claude Code's file-changing tools, which a planning turn refuses in the project whatever the person's rules allow. */
const CLAUDE_CHANGE_TOOLS = new Set([
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
]);

/** Whether a stopped turn's result is the stop itself, or a clean finish that raced it. */
function endedByStop(result: Record<string, unknown>): boolean {
  return (
    (typeof result.terminal_reason === "string" &&
      result.terminal_reason.startsWith("aborted")) ||
    (result.subtype === "success" && result.is_error !== true)
  );
}

/**
 * Why OhMyGame refuses a tool before Claude Code's permission rules decide, if
 * it does. ExitPlanMode would switch Claude Code to working; the conversation
 * has already shown its plan, and the person carries it out in a later turn.
 * Planning may write Claude's own plan file, never the project.
 */
function refusedTool(tool: string, input: Record<string, unknown> | undefined, readOnly: boolean, workspace: string): string | undefined {
  if (tool === "ExitPlanMode")
    return "The user can see your proposed plan. Stop here and wait for their feedback or implementation request in a later turn.";
  if (!readOnly || !CLAUDE_CHANGE_TOOLS.has(tool)) return undefined;
  const target = input?.file_path ?? input?.notebook_path;
  return typeof target !== "string" || inside(canonicalPath(path.resolve(workspace, target)), canonicalPath(workspace)) ? PLANNING_DENIAL : undefined;
}

/**
 * A staged Skill is asked for by its name in the session's plugin, any other
 * Skill by its own name. Claude Code starts a project Skill itself, as the
 * person would type it, only from a `/name` that opens the message's last
 * block, and only one; so the last one named goes there with the text after
 * it, and any other is asked for by its file, which works for one only the
 * person may start too.
 */
function userMessage(input: NativeTurnInput, staged: ReadonlySet<string>): Record<string, unknown> {
  const skills = (input.skills ?? []).map((name) => staged.has(name) ? `${SESSION_PLUGIN}:${name}` : name);
  const project = input.projectSkills ?? [];
  const command = skillMentionRanges(input.text, project.map((skill) => skill.name)).at(-1);
  const files = project.filter((skill) => skill.name !== command?.name).map((skill) => skill.file);
  const asked = [
    ...(skills.length ? [skillInstruction(skills)] : []),
    ...(files.length ? [`Read and follow these Skill files: ${files.join(", ")}.`] : []),
  ].join("\n");
  const text = command ? input.text.slice(0, command.start).trimEnd() : input.text;
  const leading = asked && text ? `${asked}\n\n${text}` : asked || text;
  // A mention may end at punctuation, but the native command needs a space before its arguments.
  const args = command ? input.text.slice(command.end).replace(/^[.,!?;:)\]}]+/, "").trim() : "";
  return {
    type: "user",
    message: {
      role: "user",
      content: [
        ...(leading || !command ? [{ type: "text", text: leading }] : []),
        ...input.images.map((image) => ({
          type: "image",
          source: {
            type: "base64",
            media_type: image.mimeType,
            data: image.data,
          },
        })),
        ...(command ? [{ type: "text", text: `/${command.name}${args ? ` ${args}` : ""}` }] : []),
      ],
    },
    parent_tool_use_id: null,
    session_id: "",
  };
}

/** OhMyGame's tools by their own names; Claude Code's file and shell tools by Pi's. */
export function claudeToolCall(
  name: string,
  input: Record<string, unknown>,
): { name: string; args: Record<string, unknown> } {
  const prefix = `mcp__${BRIDGE_SERVER_NAME}__`;
  if (name.startsWith(prefix))
    return { name: name.slice(prefix.length), args: input };
  return piToolCall(name, input);
}

function claudeApproval(
  tool: string,
  input: Record<string, unknown>,
  request: Record<string, unknown>,
  suggestions: Record<string, unknown>[],
  workspace?: string,
): ApprovalRequestDetails {
  const file =
    typeof input.file_path === "string"
      ? input.file_path
      : typeof input.notebook_path === "string"
        ? input.notebook_path
        : typeof request.blocked_path === "string"
          ? request.blocked_path
          : typeof input.path === "string"
            ? input.path
            : ["Glob", "Grep", "LS"].includes(tool)
              ? workspace
              : undefined;
  const command = typeof input.command === "string" ? input.command : undefined;
  const kind =
    command !== undefined
      ? "command"
      : file
        ? "file"
        : tool.startsWith("mcp__")
          ? "tool"
          : "other";
  const always = claudeAlways(suggestions);
  return {
    kind,
    tool,
    ...(typeof request.title === "string"
      ? { title: request.title }
      : typeof request.display_name === "string"
        ? { title: request.display_name }
        : {}),
    ...(command !== undefined ? { command } : {}),
    ...(file ? { path: file } : {}),
    ...(typeof request.decision_reason === "string"
      ? { reason: stripAnsi(request.decision_reason) }
      : {}),
    ...(always && request.suppress_always_allow_rule !== true
      ? { always }
      : {}),
  };
}

/**
 * What Claude Code suggests in place of asking again: rules such as
 * `Bash(npm run build:*)` and folders it may work in. They last for its
 * session, or are saved in its settings when any suggestion says so.
 */
export function claudeAlways(
  suggestions: Record<string, unknown>[],
): ApprovalRequestDetails["always"] {
  const rules: string[] = [];
  let saved = false;
  for (const suggestion of suggestions) {
    if (suggestion.type === "addRules" && suggestion.behavior === "allow") {
      for (const rule of Array.isArray(suggestion.rules)
        ? suggestion.rules
        : []) {
        const value = record(rule);
        if (typeof value?.toolName !== "string") continue;
        rules.push(
          typeof value.ruleContent === "string" && value.ruleContent
            ? `${value.toolName}(${value.ruleContent})`
            : value.toolName,
        );
      }
    } else if (suggestion.type === "addDirectories") {
      for (const directory of Array.isArray(suggestion.directories)
        ? suggestion.directories
        : [])
        if (typeof directory === "string") rules.push(directory);
    } else if (
      suggestion.type === "setMode" &&
      typeof suggestion.mode === "string"
    ) {
      rules.push(suggestion.mode);
    } else continue;
    if (suggestion.destination !== "session") saved = true;
  }
  return rules.length
    ? { scope: saved ? "saved" : "session", rules }
    : undefined;
}

/** The person's answer as Claude Code's permission result; always allowing applies its own suggestions. */
export function claudeAnswer(
  decision: ApprovalDecision,
  input: Record<string, unknown>,
  suggestions: Record<string, unknown>[],
): Record<string, unknown> {
  if (decision === "deny")
    return {
      behavior: "deny",
      message: "The person denied this request.",
      decisionClassification: "user_reject",
    };
  return decision === "allow-always" && suggestions.length
    ? {
        behavior: "allow",
        updatedInput: input,
        updatedPermissions: suggestions,
        decisionClassification: "user_permanent",
      }
    : {
        behavior: "allow",
        updatedInput: input,
        decisionClassification: "user_temporary",
      };
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

const CLAUDE_WINDOWS: Record<string, number> = {
  five_hour: 300,
  seven_day: 7 * 24 * 60,
};

/**
 * Claude Code's subscription windows from a `rate_limit_event`: every window
 * it tracks when it reports them, otherwise the one currently limiting.
 * Utilization is a fraction of the window, and may pass 1.
 */
export function claudeLimits(
  info: Record<string, unknown> | undefined,
): AgentUsageLimit[] {
  const limit = (
    name: string,
    utilization: unknown,
    resetsAt: unknown,
  ): AgentUsageLimit[] =>
    typeof utilization === "number" && CLAUDE_WINDOWS[name]
      ? [
          {
            id: `claude/${name}`,
            usedPercent: Math.max(0, Math.min(100, utilization * 100)),
            windowMinutes: CLAUDE_WINDOWS[name],
            ...(typeof resetsAt === "number" ? { resetsAt } : {}),
          },
        ]
      : [];
  const windows = record(info?.unifiedWindows);
  const tracked = Object.keys(CLAUDE_WINDOWS).flatMap((name) => {
    const window = record(windows?.[name]);
    return limit(name, window?.utilization, window?.resetsAt);
  });
  return tracked.length
    ? tracked
    : limit(String(info?.rateLimitType), info?.utilization, info?.resetsAt);
}
