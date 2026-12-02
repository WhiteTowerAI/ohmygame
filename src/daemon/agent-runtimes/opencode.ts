import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ApprovalDecision,
  ApprovalRequestDetails,
} from "../../shared/agent-runtimes.js";
import type {
  NativeDriver,
  NativeToolResult,
  NativeTurnInput,
  NativeTurnOutcome,
  NativeTurnSink,
} from "./native-session.js";
import { AgentProcess, processFailure } from "./process.js";
import { BRIDGE_SERVER_NAME, ToolBridge } from "./tool-bridge.js";
import {
  number,
  piToolCall,
  PLANNING_DENIAL,
  record,
  textResult,
  type DriverContext,
} from "./driver-context.js";
import { skillInstruction, stageSkills, stagedSkillsRoot } from "./skills.js";
import { canonicalPath } from "./paths.js";
import { bounded, NativeSessionExpiredError } from "./native-session.js";
import {
  AgentRuntimeCompatibilityError,
  cliProbeError,
  runtimeStartupError,
  checkRuntimeVersionRequirement,
} from "./compatibility.js";

const START_TIMEOUT_MS = 30_000;
/** How long OpenCode may take to register every provider's models after it listens. */
const CATALOG_SETTLE_TIMEOUT_MS = 5_000;
/** How often to re-read the catalog while it loads. */
const CATALOG_POLL_INTERVAL_MS = 250;
/** OpenCode lists models before it lists their providers, so never trust an early read. */
const CATALOG_MIN_WAIT_MS = 1_500;
/** Reads that must agree after the minimum wait before the catalog is trusted. */
const CATALOG_STABLE_READS = 3;
/** The "allow" mode: a session rule after OpenCode's own that allows everything. */
const ALLOW_ALL = { action: "*", resource: "*", effect: "allow" };
const SESSION_PREFIX = "opencode-v2:";
/** The agent a sealed turn runs as: the bridge's tools and nothing of OpenCode's own. */
const SEALED_AGENT = "ohmygame-sealed";
/**
 * OpenCode's own tools and permissions, which a sealed agent denies by name:
 * OpenCode 2.1 drops every MCP tool, OhMyGame's too, once a rule denies "*".
 * Tools a later version adds that ask permission are still refused.
 */
const OPENCODE_OWN_TOOLS = [
  "shell", "bash", "read", "write", "edit", "multiedit", "patch", "apply_patch",
  "glob", "grep", "list", "lsp", "codesearch", "webfetch", "websearch", "task",
  "subagent", "todowrite", "todoread", "skill", "question", "context", "init",
  "models", "review", "batch", "session_move", "session_rename",
  "worktree_create", "worktree_list", "worktree_remove", "list_mcp_resources",
  "read_mcp_resource", "plan_enter", "plan_exit", "external_directory",
  "doom_loop",
];
const PERMISSION_DENIAL =
  "The person denied this request. Do not retry it through another tool or command. Explain the denial and continue only with permitted work.";

interface OpenCodeServer {
  process: AgentProcess;
  url: string;
  auth: string;
  events: AbortController;
}

interface OpenCodeTurn {
  sink: NativeTurnSink;
  signal: AbortSignal;
  resolve: (outcome: NativeTurnOutcome) => void;
  /** Parts already reported, by part id. */
  parts: Map<
    string,
    { length: number; done: boolean }
  >;
  tools: Set<string>;
  error?: string;
  manualCompaction?: boolean;
  readOnly?: boolean;
}

/**
 * OpenCode through `opencode serve`, one server per conversation on a
 * loopback port with a password of its own. Messages go to the session's
 * prompt endpoint, everything that happens comes back on its event stream,
 * and permission requests are answered on the server. OpenCode's own
 * permission rules decide what it asks; OhMyGame shows the question and
 * returns the person's answer. OhMyGame's tools are
 * a remote MCP server on the daemon whose token only works while a turn of
 * this conversation runs.
 */
export class OpenCodeDriver implements NativeDriver {
  /** Probe the same server used by real turns, without a session or inference. */
  static async discover(
    context: Pick<
      DriverContext,
      "binaryPath" | "env" | "privateDirectory"
    >,
  ): Promise<unknown> {
    const driver = new OpenCodeDriver({
      ...context,
      workspacePath: context.privateDirectory,
      permissionMode: "default",
      bridge: new ToolBridge([]),
      instructions: "",
      model: "",
      skillDirectories: [],
    });
    try {
      await driver.#start();
      return await driver.#modelCatalog();
    } catch (cause) {
      if (cause instanceof AgentRuntimeCompatibilityError) throw cause;
      throw cliProbeError(
        "OpenCode",
        cause instanceof Error ? cause.message : String(cause),
      );
    } finally {
      await driver.dispose();
    }
  }

  #disposed = false;
  /** The session this driver made, the only one an ephemeral turn deletes. */
  #created?: string;
  #server?: OpenCodeServer;
  #launching?: AgentProcess;
  #starting?: Promise<OpenCodeServer>;
  #sessionId?: string;
  /** The session rules last applied, so a turn changes them only when its mode differs. */
  #sessionRules?: string;
  // compat: since beta.4.14, remove from beta.6 and 2026-11-25. OpenCode v1 sessions.
  #legacyResume = false;
  #turn?: OpenCodeTurn;
  #bridge?: { url: string; token: string; revoke: () => void };
  #toolInputs = new Map<
    string,
    { name: string; input: Record<string, unknown> }
  >();
  /** What bridged OhMyGame tools returned, by tool and arguments: OpenCode's record of the call has only MCP's text. */
  #bridged = new Map<
    string,
    Array<{ result: NativeToolResult; isError: boolean }>
  >();

  constructor(private readonly context: DriverContext) {
    this.#legacyResume = Boolean(
      context.resume && !context.resume.startsWith(SESSION_PREFIX),
    );
    this.#sessionId = context.resume?.startsWith(SESSION_PREFIX)
      ? context.resume.slice(SESSION_PREFIX.length)
      : undefined;
  }

  async runTurn(
    input: NativeTurnInput,
    sink: NativeTurnSink,
    signal: AbortSignal,
  ): Promise<NativeTurnOutcome> {
    if (signal.aborted) return { status: "aborted" };
    let sessionId: string;
    try {
      await this.#start();
      if (signal.aborted) return { status: "aborted" };
      sessionId = await this.#session(sink);
      if (signal.aborted) return { status: "aborted" };
    } catch (cause) {
      if (signal.aborted) return { status: "aborted" };
      if (cause instanceof NativeSessionExpiredError) throw cause;
      return {
        status: "failed",
        error: runtimeStartupError(cause).message,
      };
    }
    this.#toolInputs.clear();
    return new Promise<NativeTurnOutcome>((resolve) => {
      const turn: OpenCodeTurn = {
        sink,
        signal,
        resolve,
        parts: new Map(),
        tools: new Set(),
        readOnly: input.readOnly,
      };
      this.#turn = turn;
      this.#connectBridge(turn)
        .then(() => this.#prompt(sessionId, input, signal))
        .catch((cause) => {
          if (this.#turn !== turn) return;
          this.#turn = undefined;
          this.#bridge?.revoke();
          resolve(
            signal.aborted
              ? { status: "aborted" }
              : {
                  status: "failed",
                  error: cause instanceof Error ? cause.message : String(cause),
                },
          );
        });
    });
  }

  async warm(): Promise<void> {
    await this.#start();
  }

  async interrupt(): Promise<void> {
    if (!this.#sessionId || !this.#server) return;
    await this.#api("POST", `/session/${this.#sessionId}/interrupt`).catch(
      () => {},
    );
  }

  async compact(sink: NativeTurnSink, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await this.#start();
    if (signal.aborted) return;
    const sessionId = await this.#session(sink);
    if (signal.aborted) return;
    sink.compaction("start");
    const outcome = await new Promise<NativeTurnOutcome>((resolve) => {
      const turn: OpenCodeTurn = {
        sink,
        signal,
        resolve,
        parts: new Map(),
        tools: new Set(),
        manualCompaction: true,
      };
      this.#turn = turn;
      this.#api("POST", `/session/${sessionId}/compact`, {}).catch((cause) => {
        if (this.#turn !== turn) return;
        this.#turn = undefined;
        resolve({
          status: "failed",
          error: cause instanceof Error ? cause.message : String(cause),
        });
      });
    });
    sink.compaction(
      "end",
      outcome.status === "failed" ? { error: outcome.error } : {},
    );
    if (outcome.status === "failed") throw new Error(outcome.error);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const turn = this.#turn;
    this.#turn = undefined;
    this.#bridge?.revoke();
    this.#bridge = undefined;
    // An ephemeral turn leaves no session of its own in OpenCode's history.
    if (this.context.sealed?.ephemeral && this.#created && this.#server)
      await bounded(this.#api("DELETE", `/session/${this.#created}`).catch(() => {}), 2_000);
    this.#server?.events.abort();
    await (this.#server?.process ?? this.#launching)?.stop();
    turn?.resolve({ status: "aborted" });
    this.#server = undefined;
  }

  /** Whether a turn of this conversation is running, which is when its tool token works. */
  get active(): boolean {
    return Boolean(this.#turn);
  }

  async #prompt(
    sessionId: string,
    input: NativeTurnInput,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await this.#applySessionRules(sessionId, input.readOnly);
    signal.throwIfAborted();
    const [providerID, id] = splitModel(this.context.model);
    await this.#api("POST", `/session/${sessionId}/model`, {
      model: {
        providerID,
        id,
        ...(this.context.reasoningLevel
          ? { variant: this.context.reasoningLevel }
          : {}),
      },
    });
    signal.throwIfAborted();
    await this.#api("POST", `/session/${sessionId}/agent`, {
      agent: this.context.sealed ? SEALED_AGENT : input.readOnly ? "plan" : "build",
    });
    signal.throwIfAborted();
    // OpenCode loads Skills, the project's own too, with its own tool, so named ones are asked for in words.
    const skills = [...input.skills ?? [], ...(input.projectSkills ?? []).map((skill) => skill.name)];
    await this.#api("POST", `/session/${sessionId}/prompt`, {
      text: skills.length ? `${skillInstruction(skills)}\n\n${input.text}` : input.text,
      files: input.images.map((image, index) => ({
        name: `image-${index + 1}`,
        uri: `data:${image.mimeType};base64,${image.data}`,
      })),
    });
  }

  async #session(sink: NativeTurnSink): Promise<string> {
    if (this.#legacyResume)
      throw new NativeSessionExpiredError(
        "OpenCode v1 context must be rebuilt for v2",
      );
    if (this.#sessionId) {
      try {
        await this.#api("GET", `/session/${this.#sessionId}`);
      } catch (cause) {
        if (cause instanceof OpenCodeHttpError && cause.status === 404)
          throw new NativeSessionExpiredError(cause.message);
        throw cause;
      }
    } else {
      const created = record(
        await this.#api("POST", "/session", {
          title: "OhMyGame",
          location: { directory: this.context.workspacePath },
        }),
      );
      if (typeof created?.id !== "string")
        throw new Error("OpenCode did not start a session");
      this.#sessionId = created.id;
      this.#created = created.id;
    }
    const info = record(await this.#api("GET", `/session/${this.#sessionId}`));
    const directory = record(info?.location)?.directory;
    if (
      typeof directory !== "string" ||
      canonicalPath(directory) !== canonicalPath(this.context.workspacePath)
    )
      throw new NativeSessionExpiredError(
        "OpenCode session no longer belongs to this workspace",
      );
    sink.nativeSession(SESSION_PREFIX + this.#sessionId);
    return this.#sessionId;
  }

  /**
   * OpenCode's rules for its agents stay as the person configured them. The
   * session adds that this session's staged Skills are readable, and with
   * full access, outside planning, that everything is allowed. Sessions made
   * before carry OhMyGame's former ask-everything rule, which this replaces.
   * A sealed session denies the tools of the person's other MCP servers.
   */
  async #applySessionRules(sessionId: string, readOnly: boolean): Promise<void> {
    const skills = stagedSkillsRoot("opencode-cli", this.context.privateDirectory);
    const rules = this.context.sealed ? await this.#otherServerRules() : [
      { action: "external_directory", resource: skills, effect: "allow" },
      {
        action: "external_directory",
        resource: `${skills}/*`,
        effect: "allow",
      },
      ...(this.context.permissionMode === "allow" && !readOnly
        ? [ALLOW_ALL]
        : []),
    ];
    const key = JSON.stringify(rules);
    if (this.#sessionRules === key) return;
    await this.#api("PATCH", `/session/${sessionId}`, { permissions: rules });
    this.#sessionRules = key;
  }

  /** Rules denying every MCP server's tools but OhMyGame's. */
  async #otherServerRules(): Promise<Array<Record<string, string>>> {
    const servers = await this.#api("GET", "/mcp");
    const names = new Set<string>();
    for (const entry of Array.isArray(servers) ? servers : []) {
      const name = record(entry)?.name;
      if (typeof name !== "string" || name === BRIDGE_SERVER_NAME) continue;
      names.add(name);
      names.add(name.replace(/[^A-Za-z0-9_-]/g, "_"));
    }
    return [...names].map((name) => ({ action: `${name}_*`, resource: "*", effect: "deny" }));
  }

  async #start(): Promise<OpenCodeServer> {
    if (this.#disposed) throw new Error("The agent session was closed");
    if (this.#server?.process.running) return this.#server;
    return (this.#starting ??= (async () => {
      try {
        const password = randomBytes(24).toString("base64url");
        const env = {
          ...this.context.env,
          ...(await this.#environment()),
          OPENCODE_SERVER_PASSWORD: password,
        };
        if (this.#disposed) throw new Error("The agent session was closed");
        let listening: (url: string) => void = () => {};
        const url = new Promise<string>((resolve) => {
          listening = resolve;
        });
        const child = new AgentProcess({
          binaryPath: this.context.binaryPath,
          args: ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
          cwd: this.context.workspacePath,
          env,
          processDirectory: this.context.processDirectory,
          onLine: (line) => {
            try {
              const info = JSON.parse(line) as { url?: unknown };
              if (
                typeof info.url === "string" &&
                /^http:\/\/127\.0\.0\.1:\d+$/.test(info.url)
              )
                listening(info.url);
            } catch {
              /* Logs are not server announcements. */
            }
          },
          onExit: (code, signal, stderr) =>
            this.#exited(
              child,
              processFailure("OpenCode", code, signal, stderr),
            ),
        });
        this.#launching = child;
        let startTimer: ReturnType<typeof setTimeout> | undefined;
        const address = await Promise.race([
          url,
          child.exited().then(() => undefined),
          new Promise<undefined>(
            (resolve) =>
              (startTimer = setTimeout(
                () => resolve(undefined),
                START_TIMEOUT_MS,
              )),
          ),
        ]);
        clearTimeout(startTimer);
        if (!address) {
          await child.stop();
          throw new Error(
            processFailure(
              "OpenCode",
              child.child.exitCode,
              child.child.signalCode,
              child.stderr || "did not start its server",
            ),
          );
        }
        if (this.#disposed) {
          await child.stop();
          throw new Error("The agent session was closed");
        }
        const events = new AbortController();
        const server = {
          process: child,
          url: address,
          auth: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          events,
        };
        this.#server = server;
        let connected!: () => void;
        let failed!: (cause: unknown) => void;
        const ready = new Promise<void>((resolve, reject) => {
          connected = resolve;
          failed = reject;
        });
        const connectTimer = setTimeout(
          () =>
            events.abort(new Error("OpenCode event stream did not connect")),
          START_TIMEOUT_MS,
        );
        void this.#listen(server, connected, failed);
        try {
          await ready;
        } finally {
          clearTimeout(connectTimer);
        }
        if (this.#disposed) throw new Error("The agent session was closed");
        const info = record(await this.#api("GET", "/info", undefined, false));
        checkRuntimeVersionRequirement(
          "opencode-cli",
          typeof info?.version === "string" ? info.version : undefined,
        );
        const location = record(await this.#api("GET", "/location"));
        if (
          typeof location?.directory !== "string" ||
          !path.isAbsolute(location.directory) ||
          typeof record(location.project)?.id !== "string"
        )
          throw new AgentRuntimeCompatibilityError(
            "OpenCode did not report its location and project identity.",
            "location.directory / project.id",
          );
        // V2 can return the built-in catalog before configuration transforms finish.
        // Do not send a prompt until the build and plan agents are there.
        const deadline = Date.now() + 5_000;
        for (;;) {
          const agents = await this.#api("GET", "/agent");
          if (
            Array.isArray(agents) &&
            [...(this.context.sealed ? [SEALED_AGENT] : []), "build", "plan"].every((id) =>
              agents.some((a) => record(a)?.id === id),
            )
          )
            break;
          if (Date.now() >= deadline)
            throw new AgentRuntimeCompatibilityError(
              "OpenCode did not list its build and plan agents. Check its configuration and plugins, then check again.",
              "build/plan agents",
            );
          await delay(50, undefined, { signal: events.signal });
        }
        return server;
      } catch (cause) {
        const server = this.#server;
        this.#server = undefined;
        server?.events.abort();
        await (server?.process ?? this.#launching)?.stop();
        throw cause;
      } finally {
        this.#launching = undefined;
        this.#starting = undefined;
      }
    })());
  }

  /**
   * OpenCode v2 starts answering /model before every provider is registered: a
   * first read can list a subscription provider's models under `opencode`, or
   * leave them out, and only later reports them under `opencode-go`. Read the
   * provider list and catalog until they agree and stop changing, so a probe
   * never caches a partial list and hides models the person has access to.
   */
  async #modelCatalog(): Promise<unknown> {
    const deadline = Date.now() + CATALOG_SETTLE_TIMEOUT_MS;
    const trustedAt = Date.now() + CATALOG_MIN_WAIT_MS;
    let previous: string | undefined;
    let stable = 0;
    let latest: unknown;
    for (;;) {
      const [providers, models] = await Promise.all([
        // A server without a usable /provider list settles on stability alone.
        this.#api("GET", "/provider").catch(() => undefined),
        this.#api("GET", "/model"),
      ]);
      latest = models;
      const signature = catalogSignature(providers, models);
      if (signature === undefined || signature !== previous) stable = 0;
      else if (Date.now() >= trustedAt && ++stable >= CATALOG_STABLE_READS)
        return latest;
      previous = signature;
      if (Date.now() >= deadline) return latest;
      await delay(CATALOG_POLL_INTERVAL_MS);
    }
  }

  /** V2 uses the person's CLI configuration, with app instructions and staged Skills added. */
  async #environment(): Promise<Record<string, string>> {
    const { context } = this;
    if (context.sealed)
      // An agent of OhMyGame's own, with only the bridge's tools and no
      // permission to ask for, reading no Claude Code or project files.
      // The person's global AGENTS.md and plugins still load.
      return {
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          share: "disabled",
          snapshots: false,
          agent: {
            [SEALED_AGENT]: {
              mode: "primary",
              prompt: context.instructions,
              permission: Object.fromEntries(
                OPENCODE_OWN_TOOLS.map((tool) => [tool, "deny"]),
              ),
            },
          },
        }),
      };
    const skills = stagedSkillsRoot("opencode-cli", context.privateDirectory);
    const staged = context.skillDirectories.length
      ? await stageSkills(context.skillDirectories, skills)
      : [];
    const instructions = path.join(context.privateDirectory, "instructions.md");
    await writeFile(instructions, context.instructions, { mode: 0o600 });
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        share: "disabled",
        snapshots: false,
        instructions: [instructions],
        ...(staged.length ? { skills: [skills] } : {}),
      }),
    };
  }

  async #api(
    method: string,
    route: string,
    body?: unknown,
    location = true,
    query: Record<string, string> = {},
  ): Promise<unknown> {
    const server = this.#server;
    if (!server) throw new Error("OpenCode is not running");
    const url = new URL(`/api${route}`, server.url);
    if (location)
      url.searchParams.set("location[directory]", this.context.workspacePath);
    for (const [key, value] of Object.entries(query))
      url.searchParams.set(key, value);
    const response = await fetch(url, {
      method,
      headers: {
        authorization: server.auth,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([
        AbortSignal.timeout(30_000),
        server.events.signal,
      ]),
    });
    const text = await response.text();
    if (!response.ok)
      throw new OpenCodeHttpError(
        response.status,
        `OpenCode refused ${route}: ${text.slice(0, 500) || response.status}`,
      );
    if (!text) return undefined;
    const value: unknown = JSON.parse(text);
    const envelope = record(value);
    return envelope && Object.hasOwn(envelope, "data") ? envelope.data : value;
  }

  async #connectBridge(turn: OpenCodeTurn): Promise<void> {
    this.#bridge?.revoke();
    this.#bridged.clear();
    if (!this.context.httpBridge) return;
    turn.signal.throwIfAborted();
    const bridge = await this.context.httpBridge({
      signal: turn.signal,
      active: () => this.#turn === turn && !turn.signal.aborted,
      observe: (call, outcome) => {
        if (this.#turn !== turn || turn.signal.aborted) return;
        const key = bridgedKey(call.name, call.args);
        this.#bridged.set(key, [...(this.#bridged.get(key) ?? []), outcome]);
      },
    });
    this.#bridge = bridge;
    try {
      await this.#api("PUT", `/experimental/mcp/${BRIDGE_SERVER_NAME}`, {
        config: {
          type: "remote",
          url: bridge.url,
          disabled: false,
          oauth: false,
          codemode: false,
          headers: { Authorization: `Bearer ${bridge.token}` },
        },
      });
      // Registration starts an asynchronous connection in v2. Wait for its
      // catalog before the first prompt, or the model can miss all app tools.
      turn.signal.throwIfAborted();
      await this.#api(
        "POST",
        `/experimental/mcp/${BRIDGE_SERVER_NAME}/connect`,
      );
      const servers = await this.#api("GET", "/mcp");
      if (
        !Array.isArray(servers) ||
        !servers.some(
          (entry) =>
            record(entry)?.name === BRIDGE_SERVER_NAME &&
            record(record(entry)?.status)?.status === "connected",
        )
      )
        throw new Error("OpenCode could not connect OhMyGame's tool bridge");
      turn.signal.throwIfAborted();
    } catch (cause) {
      bridge.revoke();
      throw cause;
    }
  }

  async #listen(
    server: OpenCodeServer,
    connected: () => void,
    failed: (cause: unknown) => void,
  ): Promise<void> {
    try {
      const response = await fetch(`${server.url}/api/event`, {
        headers: {
          authorization: server.auth,
        },
        signal: server.events.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(`OpenCode event stream failed (${response.status})`);
      connected();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = chunk
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          try {
            this.#event(
              JSON.parse(data) as {
                type?: string;
                data?: Record<string, unknown>;
              },
            );
          } catch {
            /* An event that cannot be read is skipped. */
          }
        }
      }
      if (!server.events.signal.aborted)
        throw new Error("OpenCode event stream disconnected");
    } catch (cause) {
      failed(cause);
      if (!server.events.signal.aborted) {
        const turn = this.#turn;
        this.#turn = undefined;
        await server.process.stop();
        turn?.resolve({
          status: "failed",
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
  }

  #event(event: { type?: string; data?: Record<string, unknown> }): void {
    const turn = this.#turn;
    const data = event.data ?? {};
    if (event.type === "permission.asked") {
      if (turn) void this.#permission(turn, data);
      else void this.#reply(data, "reject");
      return;
    }
    if (!turn || data.sessionID !== this.#sessionId) return;
    const sink = turn.sink;
    const type = event.type ?? "";
    if (/^session\.(text|reasoning)\.(started|delta|ended)$/.test(type)) {
      const kind = type.includes(".reasoning.") ? "reasoning" : "text";
      const id = `${String(data.assistantMessageID)}:${kind}:${String(data.ordinal)}`;
      let part = turn.parts.get(id);
      if (!part) {
        part = { length: 0, done: false };
        turn.parts.set(id, part);
      }
      if (part.done) return;
      const text = typeof data.text === "string" ? data.text : undefined;
      const delta =
        type.endsWith(".delta") && typeof data.delta === "string"
          ? data.delta
          : (text?.slice(part.length) ?? "");
      if (delta) {
        sink.retryRecovered?.();
        part.length += delta.length;
        if (kind === "text") sink.text(id, delta);
        else sink.thinking(id, delta);
      }
      if (type.endsWith(".ended")) {
        part.done = true;
        if (kind === "text") sink.textDone(id, text);
        else sink.thinkingDone(id, text);
      }
      return;
    }
    switch (type) {
      case "session.tool.input.started":
        this.#toolInputs.set(String(data.id), {
          name: String(data.name),
          input: {},
        });
        return;
      case "session.tool.called": {
        const id = String(data.id);
        const tool = this.#toolInputs.get(id);
        if (!tool || turn.tools.has(id)) return;
        sink.retryRecovered?.();
        tool.input = record(data.input) ?? {};
        turn.tools.add(id);
        const call = openCodeToolCall(tool.name, tool.input);
        sink.toolCall(id, call.name, call.args);
        sink.toolStarted(id);
        return;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = String(data.id);
        const tool = this.#toolInputs.get(id);
        if (!tool || !turn.tools.has(id)) return;
        const bridged = tool.name.startsWith(`${BRIDGE_SERVER_NAME}_`)
          ? this.#takeBridged(
              tool.name.slice(BRIDGE_SERVER_NAME.length + 1),
              tool.input,
            )
          : undefined;
        sink.toolResult(
          id,
          bridged?.result ??
            textResult(
              type.endsWith(".failed")
                ? openCodeError(data.error)
                : data.content,
            ),
          bridged?.isError ?? type.endsWith(".failed"),
        );
        this.#toolInputs.delete(id);
        return;
      }
      case "session.step.ended":
      case "session.step.failed": {
        if (type === "session.step.ended") sink.retryRecovered?.();
        const tokens = record(data.tokens);
        if (tokens) {
          const cache = record(tokens.cache);
          // Each step is one request and reports only its own tokens.
          // Reasoning is reported apart from output but is output spent.
          sink.spent({
            input: number(tokens.input),
            output: number(tokens.output) + number(tokens.reasoning),
            cacheRead: number(cache?.read),
            cacheWrite: number(cache?.write),
          });
          sink.usage(
            {
              input: number(tokens.input),
              output: number(tokens.output),
              cacheRead: number(cache?.read),
              cacheWrite: number(cache?.write),
            },
            this.context.contextWindow,
            number(tokens.input) + number(cache?.read) + number(cache?.write) ||
              undefined,
          );
        }
        return;
      }
      case "session.compaction.started":
        if (!turn.manualCompaction) sink.compaction("start");
        return;
      case "session.compaction.ended":
        if (!turn.manualCompaction) sink.compaction("end", {});
        return;
      case "session.compaction.failed":
        turn.error = openCodeError(data.error);
        if (!turn.manualCompaction)
          sink.compaction("end", { error: turn.error });
        return;
      case "session.execution.failed":
        turn.error = openCodeError(data.error);
        break;
      case "session.execution.interrupted":
      case "session.execution.succeeded":
        break;
      case "session.retry.scheduled":
        sink.retryStart?.({
          attempt: number(data.attempt) || undefined,
          delayMs: Math.max(0, number(data.at) - Date.now()),
          errorMessage: openCodeError(data.error),
        });
        return;
      default:
        return;
    }
    this.#turn = undefined;
    this.#toolInputs.clear();
    this.#bridge?.revoke();
    if (turn.signal.aborted || type === "session.execution.interrupted")
      turn.resolve({ status: "aborted" });
    else if (turn.error) turn.resolve({ status: "failed", error: turn.error });
    else turn.resolve({ status: "completed" });
  }

  async #reply(
    request: Record<string, unknown>,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    if (typeof request.sessionID !== "string" || typeof request.id !== "string")
      return;
    await this.#api(
      "POST",
      `/session/${encodeURIComponent(request.sessionID)}/permission/${encodeURIComponent(request.id)}/reply`,
      {
        decision,
        ...(message ? { message } : {}),
      },
    ).catch(() => {});
  }

  #takeBridged(
    name: string,
    args: unknown,
  ): { result: NativeToolResult; isError: boolean } | undefined {
    const key = bridgedKey(name, args);
    const queue = this.#bridged.get(key);
    const outcome = queue?.shift();
    if (queue && !queue.length) this.#bridged.delete(key);
    return outcome;
  }

  async #permission(
    turn: OpenCodeTurn,
    request: Record<string, unknown>,
  ): Promise<void> {
    if (
      this.context.sealed ||
      typeof request.sessionID !== "string" ||
      !(await this.#belongsToSession(request.sessionID)) ||
      turn.signal.aborted ||
      this.#turn !== turn
    ) {
      await this.#reply(request, "reject");
      return;
    }
    const permission = String(request.action ?? "");
    const patterns = Array.isArray(request.resources)
      ? request.resources.map(String)
      : [];
    const metadata = record(request.metadata) ?? {};
    const saved = Array.isArray(request.save) ? request.save.map(String) : [];
    // V2 file resources are relative to the session location, even inside a Git worktree.
    // Search patterns are not file paths.
    const filePermission = [
      "external_directory",
      "edit",
      "read",
      "list",
    ].includes(permission);
    const resolvePattern = (value: string) =>
      path.resolve(this.context.workspacePath, value);
    const command =
      typeof metadata.command === "string"
        ? metadata.command
        : permission === "shell"
          ? patterns.join(" ")
          : undefined;
    const file =
      typeof metadata.filepath === "string"
        ? metadata.filepath
        : typeof metadata.filePath === "string"
          ? metadata.filePath
          : ["glob", "grep"].includes(permission)
            ? typeof metadata.path === "string"
              ? path.resolve(this.context.workspacePath, metadata.path)
              : this.context.workspacePath
            : filePermission && patterns[0]
              ? resolvePattern(patterns[0])
              : undefined;
    const details: ApprovalRequestDetails = {
      kind: command !== undefined ? "command" : file ? "file" : "other",
      tool: permission || "tool",
      ...(command !== undefined ? { command } : {}),
      ...(file ? { path: file } : {}),
      ...(!file && command === undefined && patterns.length
        ? { reason: `Native ${permission} request: ${patterns.join(", ")}` }
        : {}),
      ...(filePermission && patterns.length > 1
        ? {
            paths: patterns.map((value) => ({
              path: resolvePattern(value),
              access:
                permission === "edit" ? ("write" as const) : ("read" as const),
            })),
          }
        : {}),
      // OpenCode's "always" saves these patterns, so they are not asked about again.
      ...(saved.length ? { always: { scope: "saved", rules: saved } } : {}),
    };
    const callId =
      typeof record(request.source)?.id === "string"
        ? String(record(request.source)!.id)
        : undefined;
    let decision: ApprovalDecision;
    // A rejection with feedback lets OpenCode adjust and continue; a bare one stops its loop.
    let feedback: string | undefined;
    try {
      // OhMyGame's own tools need no permission; the daemon runs them.
      if (
        this.context.bridge
          .list()
          .some((tool) => `${BRIDGE_SERVER_NAME}_${tool.name}` === permission)
      )
        decision = "allow";
      else if (turn.readOnly) {
        // Planning never stops to ask: what OpenCode would ask about is not reading.
        decision = "deny";
        feedback = PLANNING_DENIAL;
      } else
        decision = await turn.sink.requestApproval(details, {
          ...(callId ? { callId } : {}),
          signal: turn.signal,
        });
    } catch {
      decision = "deny";
    }
    if (turn.signal.aborted || this.#turn !== turn) {
      decision = "deny";
      feedback = undefined;
    }
    await this.#reply(
      request,
      decision === "deny"
        ? "reject"
        : decision === "allow-always" && details.always
          ? "always"
          : "once",
      decision === "deny" && !turn.signal.aborted && this.#turn === turn
        ? (feedback ?? PERMISSION_DENIAL)
        : undefined,
    );
  }

  async #belongsToSession(id: string): Promise<boolean> {
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth++) {
      if (id === this.#sessionId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const info = record(
        await this.#api("GET", `/session/${encodeURIComponent(id)}`).catch(
          () => undefined,
        ),
      );
      const directory = record(info?.location)?.directory;
      if (
        typeof directory !== "string" ||
        canonicalPath(directory) !== canonicalPath(this.context.workspacePath)
      )
        return false;
      if (typeof info?.parentID !== "string") return false;
      id = info.parentID;
    }
    return false;
  }

  #exited(child: AgentProcess, failure: string): void {
    if (this.#server?.process !== child) return;
    this.#server.events.abort();
    this.#server = undefined;
    this.#bridge?.revoke();
    const turn = this.#turn;
    this.#turn = undefined;
    turn?.resolve(
      turn.signal.aborted
        ? { status: "aborted" }
        : { status: "failed", error: failure },
    );
  }
}

class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The provider and model ids a catalog read reported, or undefined while they disagree. */
function catalogSignature(
  providers: unknown,
  models: unknown,
): string | undefined {
  const modelProviders = new Set<string>();
  const modelIds: string[] = [];
  for (const value of Array.isArray(models) ? models : []) {
    const model = record(value);
    const providerID = model?.providerID;
    const id = model?.id;
    if (typeof providerID !== "string") continue;
    modelProviders.add(providerID);
    if (typeof id === "string") modelIds.push(`${providerID}/${id}`);
  }
  if (modelIds.length === 0) return undefined;
  // `/provider` is the server's authoritative list. A model from a provider
  // that is not listed yet is from an earlier, merged catalog snapshot. A reply
  // that is not a list says nothing about providers, so settle without it.
  if (Array.isArray(providers)) {
    const known = new Set(
      providers.flatMap((value) => {
        const provider = record(value);
        return typeof provider?.id === "string" ? [provider.id] : [];
      }),
    );
    if (![...modelProviders].every((id) => known.has(id))) return undefined;
  }
  return JSON.stringify([[...modelProviders].sort(), modelIds.sort()]);
}

/** OpenCode names models `provider/model`; the provider comes first, the rest is the model. */
export function splitModel(model: string): [string, string] {
  const index = model.indexOf("/");
  return index < 0
    ? ["opencode", model]
    : [model.slice(0, index), model.slice(index + 1)];
}

/** OhMyGame's tools by their own names; OpenCode's file and shell tools by Pi's. */
export function openCodeToolCall(
  name: string,
  input: Record<string, unknown>,
): { name: string; args: Record<string, unknown> } {
  const prefix = `${BRIDGE_SERVER_NAME}_`;
  if (name.startsWith(prefix))
    return { name: name.slice(prefix.length), args: input };
  return piToolCall(name, input);
}

function bridgedKey(name: string, args: unknown): string {
  return `${name}\n${stableJson(args ?? {})}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}

function openCodeError(value: unknown): string {
  const error = record(value);
  return typeof error?.message === "string"
    ? error.message
    : typeof record(error?.data)?.message === "string"
      ? String(record(error?.data)!.message)
      : typeof value === "string"
        ? value
        : "OpenCode reported an error";
}
