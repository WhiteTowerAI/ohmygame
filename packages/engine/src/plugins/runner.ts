// Runs one plugin's code in its own Node process. Node's permission model lets it read only its own folder and, in a
// project, read and write that project's folder: no other files, no child processes. Permissions are fixed when a
// process starts, so a plugin has one process outside projects and one for each project it runs in. It can't be kept off the network, so the guarantee is about keys: the plugin
// never holds one. `host.fetch` goes through the engine, which puts `{{secret:name}}` in only for that key's hosts.
// `host.run` too: the engine starts the programs the manifest lists (Godot, say), in the project's folder. And
// `host.call`: the engine runs the entries the manifest's "uses" lists, under the rules in plugins/host.ts.
import { type ChildProcess, spawn } from "node:child_process";
import os from "node:os";
import type { CallResult } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { clampProgressMessage, type ProgressDetail } from "../core/jobs.ts";
import type { EntrySpec } from "./manifest.ts";
import { McpServers, type McpRequest } from "./mcp.ts";
import type { ManagedProcessInfo, ProcessStartRequest } from "./processes.ts";

const IDLE_MS = 60_000;
const START_MS = 15_000;
/** Grace period after `cancel` before an unresponsive plugin run is force-settled (exceeds the 10 s detached cleanup fetch cap). */
const CANCEL_GRACE_MS = 12_000;
const ENDED_RUN_ERROR = "This plugin run has already ended; do not reuse a host object across runs.";

export interface PluginProcessOptions {
  /** Override post-abort grace window before force-settling an unresponsive run (for tests). */
  cancelGraceMs?: number;
  /** Called once when an unresponsive cancelled run taints this worker so callers can route new work to a fresh process. */
  onTainted?: () => void;
  /** Called when the child process stops or exits so draining registries can drop it. */
  onStopped?: () => void;
}

/**
 * The child's side, as text so it ships inside the engine's bundle. No backticks or `${` in here.
 * argv[1] is the entries module. Messages use Node's "advanced" serialization, so bytes pass as they are.
 */
const CHILD = String.raw`
import { pathToFileURL } from "node:url";
const runs = new Map();
const waiting = new Map();
let asked = 0;
const ask = (message) => {
  if (!runs.has(message.run)) return Promise.reject(new Error("This plugin run has already ended; do not reuse a host object across runs."));
  return new Promise((resolve, reject) => {
    const id = ++asked;
    waiting.set(id, { resolve, reject });
    process.send({ ...message, id });
  });
};
const bytes = (body) => {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error("host.fetch takes text, bytes or FormData as the body");
};
// FormData is encoded here, as fetch would, so its content type (with the boundary) goes along.
const encode = async (init) => {
  if (!(init.body instanceof FormData)) return { headers: Object.fromEntries(new Headers(init.headers ?? {})), body: bytes(init.body) };
  const request = new Request("http://form.invalid", { method: "POST", body: init.body });
  const headers = Object.fromEntries(new Headers(init.headers ?? {}));
  headers["content-type"] = request.headers.get("content-type");
  return { headers, body: new Uint8Array(await request.arrayBuffer()) };
};
const describeError = (cause, phase) => {
  const base = cause instanceof Error ? cause.message : String(cause);
  if (cause && typeof cause === "object" && cause.code === "ERR_ACCESS_DENIED") {
    const target = typeof cause.resource === "string" && cause.resource ? " (" + cause.resource + ")" : "";
    const perm = typeof cause.permission === "string" && cause.permission ? cause.permission : "fs";
    const detail = phase === "load"
      ? "only files inside the plugin folder are readable; runtime imports must not rely on unbundled node_modules"
      : perm + " is limited to the plugin folder, host.data, and host.project; use host.read/host.list for project files and bundle runtime dependencies";
    return base + target + " [plugin sandbox " + phase + ": " + detail + "]";
  }
  return base;
};
let byName = new Map();
process.on("message", async (message) => {
  if (message.type === "answer") {
    const waiter = waiting.get(message.id);
    if (!waiter) return;
    waiting.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error));
    else waiter.resolve(message.value);
    return;
  }
  if (message.type === "cancel") return void runs.get(message.run)?.abort();
  if (message.type !== "run") return;
  const run = message.run;
  const controller = new AbortController();
  runs.set(run, controller);
  const configuredSecrets = new Set(Array.isArray(message.configuredSecrets) ? message.configuredSecrets : []);
  const endpoints = Object.freeze((Array.isArray(message.endpoints) ? message.endpoints : []).map((ep) => Object.freeze({ ...ep })));
  const host = {
    signal: controller.signal,
    project: message.project,
    data: process.argv[2],
    hasSecret: (name) => configuredSecrets.has(String(name)),
    endpoints,
    progress: (text, detail) => {
      const fraction = typeof detail === "number" ? detail : detail && typeof detail === "object" ? detail.fraction : undefined;
      const prompt = Boolean(detail && typeof detail === "object" && detail.prompt === true);
      process.send({
        type: "progress",
        run,
        message: String(text),
        ...(typeof fraction === "number" && Number.isFinite(fraction) ? { fraction } : {}),
        ...(prompt ? { prompt: true } : {}),
      });
    },
    fetch: async (url, init = {}) => {
      const timeoutMs = typeof init.timeoutMs === "number" && Number.isFinite(init.timeoutMs) ? init.timeoutMs : undefined;
      const retries = typeof init.retries === "number" && Number.isFinite(init.retries) ? init.retries : undefined;
      const detachSignal = init.signal === null;
      const answer = await ask({
        type: "fetch",
        run,
        url: String(url),
        method: init.method ?? "GET",
        ...(await encode(init)),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(retries !== undefined ? { retries } : {}),
        ...(detachSignal ? { detachSignal: true } : {}),
      });
      const empty = [101, 204, 205, 304].includes(answer.status);
      const response = new Response(empty ? null : answer.body, { status: answer.status, headers: answer.headers });
      Object.defineProperty(response, "url", { value: answer.url });
      return response;
    },
    save: (file, body, options) => ask({ type: "save", run, file: String(file), body: bytes(body), ...(options?.credit ? { credit: options.credit } : {}) }),
    read: (file) => ask({ type: "read", run, file: String(file) }),
    list: (folder = ".") => ask({ type: "list", run, folder: String(folder) }),
    write: (file, body, options) => ask({ type: "write", run, file: String(file), body: bytes(body), ...(options?.credit ? { credit: options.credit } : {}) }),
    run: (program, args = [], options = {}) => ask({ type: "exec", run, program: String(program), args: args.map(String), options }),
    which: (program, options = {}) => ask({ type: "which", run, program: String(program), all: options.all === true }),
    mcp: (server, method, params = {}) => ask({ type: "mcp", run, program: String(server?.program), args: (server?.args ?? []).map(String), ...(server?.env ? { env: server.env } : {}), ...(server?.timeoutMs ? { timeoutMs: Number(server.timeoutMs) } : {}), method: String(method), params }),
    process: {
      start: (processId, program, args = [], options = {}) => ask({ type: "process_start", run, processId: String(processId), program: String(program), args: args.map(String), options }),
      stop: (processId) => ask({ type: "process_stop", run, processId: String(processId) }),
      get: (processId) => ask({ type: "process_get", run, processId: String(processId) }),
      list: () => ask({ type: "process_list", run }),
    },
    call: (entry, input = {}) => ask({ type: "call", run, entry: String(entry), input }),
  };
  try {
    const entry = byName.get(message.entry);
    if (!entry) throw new Error("No entry " + message.entry);
    const value = await entry.run(message.input, host);
    process.send({ type: "result", run, result: typeof value === "string" ? { text: value } : value });
  } catch (cause) {
    process.send({ type: "failed", run, message: describeError(cause, "run") });
  } finally {
    runs.delete(run);
  }
});
try {
  const loaded = (await import(pathToFileURL(process.argv[1]).href)).default;
  if (!Array.isArray(loaded)) throw new Error("The entries module must export an array of entries as its default");
  byName = new Map(loaded.map((entry) => [entry?.name, entry]));
  process.send({ type: "entries", entries: loaded.map((entry) => {
    const { run, ...rest } = entry ?? {};
    return typeof run === "function" ? rest : { ...rest, run: "missing" };
  }) });
} catch (cause) {
  process.send({ type: "broken", message: describeError(cause, "load") }, () => process.exit(1));
}
`;

export interface FetchRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  /** Per-attempt timeout in ms (clamped to 1_000..600_000). */
  timeoutMs?: number;
  /** Opt-in retry count for transient failures on idempotent requests (default 0, capped at 5). */
  retries?: number;
  /** Set when the plugin passes `signal: null` for post-abort cleanup requests (bounded timeout, no retries). */
  detachSignal?: boolean;
}

export interface FetchAnswer {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface ExecRequest {
  program: string;
  args: string[];
  /**
   * `progress: false` keeps its output from showing as the run's progress (a program that prints tokens); `cwd` is a
   * folder in the project to run in (a tool that works on the folder it's started in), else the project's own.
   */
  options: { timeoutMs?: number; background?: boolean; env?: Record<string, string>; at?: string; progress?: boolean; cwd?: string };
}

/**
 * A program's run: its exit code and the end of what it printed (`output`, both streams as they came; `stdout` and
 * `stderr` each on their own); or, started in the background, its pid.
 */
export type ExecAnswer = { exitCode: number | null; output: string; stdout: string; stderr: string } | { started: true; pid: number };

/** Credit recorded in .ohmygame/assets.json and (when the license asks for it) CREDITS.md. */
export interface SaveCredit {
  source?: string;
  author?: string;
  license?: string;
  url?: string;
}

export interface RuntimeEndpoint {
  readonly id: string;
  readonly label?: string;
  readonly url: string;
  readonly hasSecret: boolean;
}

/** What a run may ask the engine for. */
export interface RunHooks {
  signal: AbortSignal;
  project?: string;
  /** Secret names declared in `manifest.secrets` that currently have a configured value (booleans only, never raw values). */
  configuredSecrets?: string[];
  /** Read-only snapshot of user-configured endpoints for this plugin (never contains raw endpoint secrets). */
  endpoints?: RuntimeEndpoint[];
  progress(message: string, detail?: ProgressDetail): void;
  fetch(request: FetchRequest, signal: AbortSignal): Promise<FetchAnswer>;
  save(file: string, body: Uint8Array, credit?: SaveCredit): Promise<string>;
  read(file: string): Promise<Uint8Array>;
  /** The names in a project folder, folders ending with "/". */
  list(folder: string): Promise<string[]>;
  write(file: string, body: Uint8Array, credit?: SaveCredit): Promise<string>;
  exec(request: ExecRequest, signal: AbortSignal): Promise<ExecAnswer>;
  which(program: string, all: boolean): Promise<string | string[] | null>;
  /** Asks one of its programs that is an MCP server (plugins/mcp.ts). */
  mcp(request: McpRequest, signal: AbortSignal): Promise<unknown>;
  /** Manages engine-owned background processes declared in `programs` (plugins/processes.ts). */
  processStart(request: ProcessStartRequest, signal: AbortSignal): Promise<Omit<ManagedProcessInfo, "plugin">>;
  processStop(id: string): Promise<{ id: string; stopped: boolean }>;
  processGet(id: string): Promise<Omit<ManagedProcessInfo, "plugin"> | null>;
  processList(): Promise<Omit<ManagedProcessInfo, "plugin">[]>;
  /** Runs another entry (one the manifest's "uses" lists, or the plugin's own) and answers its result. */
  call(entry: string, input: unknown): Promise<CallResult>;
}

type Message =
  | { type: "entries"; entries: unknown[] }
  | { type: "broken"; message: string }
  | { type: "result"; run: number; result: unknown }
  | { type: "failed"; run: number; message: string }
  | { type: "progress"; run: number; message: string; fraction?: number; prompt?: boolean }
  | ({ type: "fetch"; run: number; id: number } & FetchRequest)
  | { type: "save"; run: number; id: number; file: string; body?: Uint8Array; credit?: SaveCredit }
  | { type: "read"; run: number; id: number; file: string }
  | { type: "list"; run: number; id: number; folder: string }
  | { type: "write"; run: number; id: number; file: string; body?: Uint8Array; credit?: SaveCredit }
  | ({ type: "exec"; run: number; id: number } & ExecRequest)
  | { type: "which"; run: number; id: number; program: string; all?: boolean }
  | ({ type: "mcp"; run: number; id: number } & McpRequest)
  | { type: "process_start"; run: number; id: number; processId: string; program: string; args: string[]; options?: Omit<ProcessStartRequest, "id" | "program" | "args"> }
  | { type: "process_stop"; run: number; id: number; processId: string }
  | { type: "process_get"; run: number; id: number; processId: string }
  | { type: "process_list"; run: number; id: number }
  | { type: "call"; run: number; id: number; entry: string; input?: unknown };

interface Running {
  hooks: RunHooks;
  /** The engine's own error from a fetch or save, which the plugin sees as text: the run fails with it. */
  cause?: EngineError;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/** The process of one installed plugin: started for a run (or to list its entries), stopped when idle. */
export class PluginProcess {
  readonly #folder: string;
  readonly #entriesFile: string;
  readonly #name: string;
  #child: ChildProcess | undefined;
  #ready: Promise<unknown[]> | undefined;
  #runs = new Map<number, Running>();
  #admitting = 0;
  #retired = false;
  #drainOnIdle = false;
  #drainTimer: NodeJS.Timeout | undefined;
  #tainted = false;
  #nextRun = 0;
  #idle: NodeJS.Timeout | undefined;
  #stderr = "";

  readonly #data: string;
  readonly #project: string | undefined;
  readonly #onLog: ((level: "info" | "error", text: string) => void) | undefined;
  readonly #cancelGraceMs: number;
  readonly #onTainted: (() => void) | undefined;
  readonly #onStopped: (() => void) | undefined;

  /** `data` is the plugin's own folder for downloads and caches; `project`, a real path, the project it may also read and write. */
  constructor(
    name: string,
    folder: string,
    entriesFile: string,
    data: string,
    project?: string,
    onLog?: (level: "info" | "error", text: string) => void,
    options?: PluginProcessOptions,
  ) {
    this.#name = name;
    this.#data = data;
    this.#folder = folder;
    this.#entriesFile = entriesFile;
    this.#project = project;
    this.#onLog = onLog;
    this.#cancelGraceMs =
      typeof options?.cancelGraceMs === "number" && Number.isFinite(options.cancelGraceMs) && options.cancelGraceMs >= 0
        ? options.cancelGraceMs
        : CANCEL_GRACE_MS;
    this.#onTainted = options?.onTainted;
    this.#onStopped = options?.onStopped;
  }

  /** Number of currently executing or starting entry calls in this process. */
  activeRuns(): number {
    return this.#runs.size + this.#admitting;
  }

  /** Marks this process retired so late invocations are rejected instead of entering a torn-down runtime. */
  retire(): void {
    this.#retired = true;
  }

  /** Retires this process, stopping it right away if idle or as soon as in-flight runs finish (up to `graceMs`). */
  retireAndDrain(graceMs = 5_000): void {
    this.#retired = true;
    this.#drainOnIdle = true;
    if (!this.activeRuns()) {
      this.stop();
      return;
    }
    if (!this.#drainTimer) {
      this.#drainTimer = setTimeout(() => {
        this.#drainTimer = undefined;
        this.stop();
      }, graceMs);
      this.#drainTimer.unref();
    }
  }

  /** What the module exports, unchecked. Starts the process if it isn't running. When `oneShot` is true, stops immediately after reading entries. */
  async entries(options?: { oneShot?: boolean }): Promise<unknown[]> {
    const list = await this.#loadEntries();
    if (options?.oneShot && !this.#runs.size && !this.#admitting) this.stop();
    return list;
  }

  #loadEntries(): Promise<unknown[]> {
    if (this.#ready) return this.#ready;
    this.#stderr = "";
    this.#tainted = false;
    const project = this.#project ? [`--allow-fs-read=${this.#project}`, `--allow-fs-write=${this.#project}`] : [];
    const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${this.#folder}`, `--allow-fs-read=${this.#data}`, `--allow-fs-write=${this.#data}`, ...project, "--input-type=module", "-e", CHILD, this.#entriesFile, this.#data], {
      // Not its own folder or its data: Windows won't replace or remove a folder a running program works in.
      cwd: os.tmpdir(),
      // Nothing of the engine's environment: no tokens, no keys. Windows' own folder, which Node needs there.
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "advanced",
      windowsHide: true,
    });
    this.#child = child;
    const capture = (stream: NodeJS.ReadableStream, level: "info" | "error", onChunk?: (chunk: string) => void) => {
      let pending = "";
      const flush = () => {
        const line = pending.trim();
        pending = "";
        if (line) this.#onLog?.(level, line);
      };
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        onChunk?.(chunk);
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) this.#onLog?.(level, line.trim());
        if (pending.length > 8192) flush();
      });
      stream.on("end", flush);
    };
    capture(child.stdout!, "info");
    capture(child.stderr!, "error", (chunk) => {
      this.#stderr = (this.#stderr + chunk).slice(-2000);
    });
    const ready = new Promise<unknown[]>((resolve, reject) => {
      const failStartup = (message: string) => {
        clearTimeout(timer);
        const error = this.#failure(message);
        if (this.#child === child) this.stop();
        reject(error);
      };
      const timer = setTimeout(() => failStartup("didn't load within 15 s"), START_MS);
      child.on("message", (message: Message) => {
        if (message.type === "entries") {
          clearTimeout(timer);
          resolve(message.entries);
        } else if (message.type === "broken") {
          clearTimeout(timer);
          if (this.#child === child) this.stop();
          reject(this.#failure(`couldn't load: ${message.message}`));
        } else this.#handle(child, message);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        const error = this.#failure(`stopped (${signal ?? `exit ${code}`})`);
        reject(error);
        if (this.#child === child) {
          this.#child = undefined;
          this.#ready = undefined;
          this.#tainted = false;
          for (const running of this.#runs.values()) running.reject(error);
          this.#runs.clear();
          this.#onStopped?.();
        }
      });
      child.on("error", (cause) => failStartup(cause.message));
    });
    this.#ready = ready;
    ready.catch(() => {});
    this.#touch();
    return ready;
  }

  async run(entry: string, input: unknown, hooks: RunHooks): Promise<unknown> {
    if (this.#retired) throw new EngineError("conflict", `Plugin ${this.#name} is being updated or unloaded; try again.`);
    if (hooks.signal.aborted) throw new EngineError("cancelled", "Cancelled");
    this.#admitting++;
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new EngineError("cancelled", "Cancelled"));
        hooks.signal.addEventListener("abort", onAbort, { once: true });
        this.#loadEntries().then(
          () => {
            hooks.signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (cause) => {
            hooks.signal.removeEventListener("abort", onAbort);
            reject(cause);
          },
        );
      });
    } finally {
      this.#admitting--;
      if ((this.#tainted || this.#drainOnIdle) && !this.activeRuns() && this.#child) this.stop();
    }
    if (this.#retired) throw new EngineError("conflict", `Plugin ${this.#name} is being updated or unloaded; try again.`);
    if (hooks.signal.aborted) throw new EngineError("cancelled", "Cancelled");
    const child = this.#child;
    if (!child || !child.connected) throw this.#failure("stopped");
    const run = ++this.#nextRun;
    clearTimeout(this.#idle);
    let cancelTimer: NodeJS.Timeout | undefined;
    const result = new Promise<unknown>((resolve, reject) => this.#runs.set(run, { hooks, resolve, reject }));
    const cancel = () => {
      this.#send(child, { type: "cancel", run });
      if (cancelTimer || !this.#runs.has(run)) return;
      cancelTimer = setTimeout(() => {
        cancelTimer = undefined;
        const pending = this.#runs.get(run);
        if (!pending) return;
        this.#runs.delete(run);
        // The child ignored or deadlocked on cancel; retire it so new runs spawn a clean worker and recycle once siblings finish.
        const firstTaint = !this.#tainted;
        this.#tainted = true;
        this.#retired = true;
        if (firstTaint) this.#onTainted?.();
        const reason = hooks.signal.reason instanceof EngineError ? hooks.signal.reason : new EngineError("cancelled", "Cancelled");
        pending.reject(reason);
      }, this.#cancelGraceMs);
      cancelTimer.unref();
    };
    hooks.signal.addEventListener("abort", cancel, { once: true });
    try {
      const sent = this.#send(
        child,
        {
          type: "run",
          run,
          entry,
          input,
          ...(hooks.project ? { project: hooks.project } : {}),
          ...(hooks.configuredSecrets?.length ? { configuredSecrets: hooks.configuredSecrets } : {}),
          ...(hooks.endpoints?.length ? { endpoints: hooks.endpoints } : {}),
        },
        () => {
          const pending = this.#runs.get(run);
          if (pending) pending.reject(this.#failure("stopped"));
        },
      );
      if (!sent) throw this.#failure("stopped");
      return await result;
    } finally {
      clearTimeout(cancelTimer);
      hooks.signal.removeEventListener("abort", cancel);
      this.#runs.delete(run);
      if ((this.#tainted || this.#drainOnIdle) && !this.activeRuns() && this.#child === child) this.stop();
      else this.#touch();
    }
  }

  stop(): void {
    clearTimeout(this.#idle);
    clearTimeout(this.#drainTimer);
    this.#drainTimer = undefined;
    this.#drainOnIdle = false;
    const child = this.#child;
    this.#child = undefined;
    this.#ready = undefined;
    this.#tainted = false;
    if (this.#runs.size) {
      const error = this.#failure("stopped");
      for (const running of this.#runs.values()) running.reject(error);
      this.#runs.clear();
    }
    this.#onStopped?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      if (process.platform !== "win32") {
        const force = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }
        }, 1_000);
        force.unref();
        child.once("exit", () => clearTimeout(force));
      }
    }
  }

  #touch(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      if (!this.activeRuns()) this.stop();
    }, IDLE_MS);
    this.#idle.unref();
  }

  #failure(what: string): EngineError {
    const said = this.#stderr.trim().split("\n").slice(-5).join("\n");
    return new EngineError("failed", `Plugin ${this.#name} ${what}${said ? `\n${said}` : ""}`);
  }

  #send(child: ChildProcess, message: Parameters<ChildProcess["send"]>[0], onError?: (error: Error) => void): boolean {
    if (!child.connected) return false;
    try {
      // Node's `child.send` returns `false` on IPC backpressure even when queued cleanly; only disconnected/throwing sends fail.
      child.send(message, (error) => {
        if (error) onError?.(error);
      });
      return true;
    } catch {
      return false;
    }
  }

  #handle(child: ChildProcess, message: Message): void {
    if (!("run" in message)) return;
    const running = this.#runs.get(message.run);
    if (!running) {
      if ("id" in message && typeof message.id === "number") {
        this.#send(child, { type: "answer", id: message.id, error: ENDED_RUN_ERROR });
      }
      return;
    }
    if (message.type === "result") return running.resolve(message.result);
    if (message.type === "failed") {
      this.#onLog?.("error", message.message);
      const cause =
        running.cause &&
        (running.cause.code === "auth_required" || (running.cause.message.length > 0 && message.message.includes(running.cause.message)))
          ? running.cause
          : undefined;
      return running.reject(cause ?? new EngineError("failed", message.message));
    }
    if (message.type === "progress") {
      const fraction = typeof message.fraction === "number" && Number.isFinite(message.fraction) ? message.fraction : undefined;
      const detail: ProgressDetail | undefined = message.prompt === true ? { ...(fraction !== undefined ? { fraction } : {}), prompt: true } : fraction;
      return running.hooks.progress(clampProgressMessage(String(message.message)), detail);
    }
    const answer = (work: Promise<unknown>, keepCause = true) =>
      work.then(
        (value) => {
          if (keepCause) running.cause = undefined;
          return this.#send(child, { type: "answer", id: message.id, value });
        },
        (cause: unknown) => {
          if (keepCause && cause instanceof EngineError) running.cause = cause;
          return this.#send(child, { type: "answer", id: message.id, error: cause instanceof Error ? cause.message : String(cause) });
        },
      );
    if (message.type === "fetch") {
      const detached = message.detachSignal === true && running.hooks.signal.aborted;
      const detachedTimeoutMs =
        typeof message.timeoutMs === "number" && Number.isFinite(message.timeoutMs) && message.timeoutMs > 0
          ? Math.min(message.timeoutMs, 10_000)
          : 10_000;
      void answer(
        running.hooks.fetch(
          {
            url: message.url,
            method: message.method,
            headers: message.headers ?? {},
            ...(message.body ? { body: message.body } : {}),
            ...(detached
              ? { timeoutMs: detachedTimeoutMs, retries: 0 }
              : {
                  ...(typeof message.timeoutMs === "number" ? { timeoutMs: message.timeoutMs } : {}),
                  ...(typeof message.retries === "number" ? { retries: message.retries } : {}),
                }),
          },
          detached ? AbortSignal.timeout(detachedTimeoutMs) : running.hooks.signal,
        ),
        !detached,
      );
    }
    else if (message.type === "save") void answer(running.hooks.save(message.file, message.body ?? new Uint8Array(), message.credit));
    else if (message.type === "read") void answer(running.hooks.read(message.file));
    else if (message.type === "list") void answer(running.hooks.list(message.folder));
    else if (message.type === "write") void answer(running.hooks.write(message.file, message.body ?? new Uint8Array(), message.credit));
    else if (message.type === "exec") void answer(running.hooks.exec({ program: message.program, args: Array.isArray(message.args) ? message.args.map(String) : [], options: message.options ?? {} }, running.hooks.signal));
    else if (message.type === "which") void answer(running.hooks.which(message.program, message.all === true));
    else if (message.type === "mcp") {
      const { program, args, env, timeoutMs, method, params } = message;
      void answer(running.hooks.mcp({ program, args: Array.isArray(args) ? args.map(String) : [], ...(env ? { env } : {}), ...(timeoutMs ? { timeoutMs } : {}), method, ...(params ? { params } : {}) }, running.hooks.signal));
    }
    else if (message.type === "process_start") {
      const options = message.options ?? {};
      void answer(running.hooks.processStart({ id: String(message.processId), program: String(message.program), args: Array.isArray(message.args) ? message.args.map(String) : [], ...(options.env ? { env: options.env } : {}), ...(options.cwd !== undefined ? { cwd: String(options.cwd) } : {}), ...(options.at !== undefined ? { at: String(options.at) } : {}), ...(options.replace ? { replace: true } : {}), ...(options.ready ? { ready: options.ready } : {}) }, running.hooks.signal));
    }
    else if (message.type === "process_stop") void answer(running.hooks.processStop(String(message.processId)));
    else if (message.type === "process_get") void answer(running.hooks.processGet(String(message.processId)));
    else if (message.type === "process_list") void answer(running.hooks.processList());
    else if (message.type === "call") void answer(running.hooks.call(String(message.entry), message.input ?? {}));
    else {
      const unknown = message as { type?: unknown; id?: unknown };
      if (typeof unknown.id === "number") {
        this.#send(child, { type: "answer", id: unknown.id, error: `Unknown host request ${String(unknown.type)}` });
      }
    }
  }
}

/** A plugin's processes: one outside any project, one for each project it runs in, each stopping when idle. */
export class PluginProcesses {
  readonly #all = new Map<string, PluginProcess>();
  /** Tainted workers draining their remaining healthy sibling runs before being recycled. */
  readonly #draining = new Map<PluginProcess, string>();
  /** The MCP servers its code talks to (`host.mcp`), which go when it does. */
  readonly servers = new McpServers();
  readonly #make: (project: string | undefined, key: string) => PluginProcess;

  constructor(
    name: string,
    folder: string,
    entriesFile: string,
    data: string,
    onLog?: (level: "info" | "error", text: string) => void,
    options?: PluginProcessOptions,
  ) {
    this.#make = (project, key) => {
      const proc = new PluginProcess(name, folder, entriesFile, data, project, onLog, {
        ...options,
        onTainted: () => {
          if (this.#all.get(key) === proc) {
            this.#all.delete(key);
            this.#draining.set(proc, key);
          }
          options?.onTainted?.();
        },
        onStopped: () => {
          this.#draining.delete(proc);
          if (this.#all.get(key) === proc) this.#all.delete(key);
          options?.onStopped?.();
          this.#checkDrained();
        },
      });
      return proc;
    };
  }

  #retired = false;
  #drainTimer: NodeJS.Timeout | undefined;
  #onDrained: (() => void) | undefined;

  #checkDrained(): void {
    if (!this.#onDrained || this.activeRuns() > 0) return;
    const cb = this.#onDrained;
    this.#onDrained = undefined;
    if (this.#drainTimer) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = undefined;
    }
    this.stop();
    cb();
  }

  /** The process for runs in `project` (a real path), or outside any. */
  for(project?: string): PluginProcess {
    if (this.#retired) throw new EngineError("conflict", "Plugin is being updated or unloaded; try again.");
    const key = project ?? "";
    let found = this.#all.get(key);
    if (!found) this.#all.set(key, (found = this.#make(project, key)));
    return found;
  }

  /** Total in-flight entry calls across all processes of this plugin (including draining tainted workers). */
  activeRuns(): number {
    let total = 0;
    for (const proc of this.#all.values()) total += proc.activeRuns();
    for (const proc of this.#draining.keys()) total += proc.activeRuns();
    return total;
  }

  /** What the module exports, from the process outside projects. */
  entries(options?: { oneShot?: boolean }): Promise<unknown[]> {
    return this.for().entries(options);
  }

  /** Marks this runtime retired so no new calls can start while it is replaced or unloaded. */
  retire(): void {
    this.#retired = true;
    for (const each of this.#all.values()) each.retire();
    for (const each of this.#draining.keys()) each.retire();
  }

  /**
   * Retires this runtime without aborting in-flight runs: idle workers stop immediately, busy workers stop as soon as
   * their current calls complete (or after `graceMs`), and `onDrained` fires once all workers have exited.
   */
  retireAndDrain(graceMs = 5_000, onDrained?: () => void): void {
    this.#retired = true;
    const workers = [...this.#all.values(), ...this.#draining.keys()];
    if (!workers.length || this.activeRuns() === 0) {
      this.stop();
      onDrained?.();
      return;
    }
    this.#onDrained = onDrained ?? (() => {});
    if (this.#drainTimer) clearTimeout(this.#drainTimer);
    this.#drainTimer = setTimeout(() => {
      const cb = this.#onDrained;
      this.#onDrained = undefined;
      this.#drainTimer = undefined;
      this.stop();
      cb?.();
    }, graceMs);
    this.#drainTimer.unref();
    for (const proc of workers) proc.retireAndDrain(graceMs);
    this.#checkDrained();
  }

  /** Stops and forgets any plugin process and MCP server bound to `project`. */
  release(project: string): void {
    const held = this.#all.get(project);
    if (held) {
      held.stop();
      this.#all.delete(project);
    }
    for (const [proc, key] of this.#draining) {
      if (key === project) proc.stop();
    }
    this.servers.stopFor(project);
  }

  stop(): void {
    this.#onDrained = undefined;
    if (this.#drainTimer) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = undefined;
    }
    this.retire();
    for (const each of this.#all.values()) each.stop();
    this.#all.clear();
    for (const each of this.#draining.keys()) each.stop();
    this.#draining.clear();
    this.servers.stop();
  }
}

/** What a plugin's run returned, as a call result; text alone is fine. */
export function toResult(value: unknown, saved: string[]): CallResult {
  const result = (value ?? {}) as Partial<CallResult>;
  if (typeof result.text !== "string") throw new EngineError("failed", "The plugin's entry returned no text. It must return a string or { text, data?, files? }.");
  const files = [...new Set([...(Array.isArray(result.files) ? result.files.filter((file): file is string => typeof file === "string") : []), ...saved])];
  return {
    text: result.text,
    ...(result.data !== undefined ? { data: result.data } : {}),
    ...(files.length ? { files } : {}),
    ...(Array.isArray(result.links) ? { links: result.links.filter((link): link is string => typeof link === "string") } : {}),
  };
}

export type { EntrySpec };
