// Engine-managed background processes started by plugins (`host.process`). Each process spawns a binary declared in
// `omg-plugin.json`'s `programs`, runs in its own process group on POSIX (or hidden with tree kill on Windows) so
// stopping it never leaves orphaned children or GPU workers, keeps a redacted tail of stdout/stderr, and ends when its
// project closes, the plugin disables/uninstalls, its program declaration changes, or the engine stops.
import type { ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { killProcessTree, Lines, spawnProgram } from "../core/process.ts";
import { keyedLock } from "../core/stored.ts";

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_RUNNING_PER_PLUGIN = 4;
const MAX_EXITED_PER_PLUGIN = 16;
const MAX_LOG_LINES = 200;
const MAX_LOG_BYTES = 40_000;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const MAX_READY_TIMEOUT_MS = 300_000;
const STOP_WAIT_MS = 2_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface ProcessReady {
  /** Wait until a stdout/stderr line contains this text. */
  pattern?: string;
  /** Wait until 127.0.0.1:<port> or [::1]:<port> accepts TCP connections. */
  port?: number;
  /** Wait until this loopback http:// URL responds with status < 500. */
  url?: string;
  /** Maximum milliseconds to wait for readiness (default 30s, max 5m). */
  timeoutMs?: number;
}

export interface ProcessStartRequest {
  id: string;
  program: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  at?: string;
  replace?: boolean;
  ready?: ProcessReady;
}

export interface ManagedProcessInfo {
  plugin: string;
  id: string;
  program: string;
  status: "running" | "exited";
  pid?: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  /** True when stopped intentionally via `host.process.stop`, `omg plugin process stop`, or lifecycle cleanup. */
  stopped?: boolean;
  project?: string;
  logs: string[];
}

export interface ProcessChangedPayload {
  plugin: string;
  id: string;
  program: string;
  status: "running" | "exited";
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
  stopped?: boolean;
  project?: string;
}

interface ProcessRecord {
  key: string;
  plugin: string;
  id: string;
  program: string;
  project?: string;
  child: ChildProcess;
  detached: boolean;
  status: "running" | "exited";
  pid?: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  stopped?: boolean;
  logs: string[];
  logBytes: number;
  lineListeners: Set<(line: string) => void>;
  exitPromise: Promise<void>;
  stopPromise?: Promise<void>;
  forceExit: () => void;
}

function keyOf(plugin: string, project: string | undefined, id: string): string {
  return `${plugin}\0${project ?? ""}\0${id}`;
}

function validateId(id: string): string {
  const clean = String(id ?? "").trim();
  if (!ID_PATTERN.test(clean)) throw new EngineError("invalid_input", `host.process: id "${id}" must be lowercase letters, digits, or "-" (1-64 characters).`);
  return clean;
}

function validateReady(ready: ProcessReady | undefined): ProcessReady | undefined {
  if (!ready) return undefined;
  const modes = [ready.pattern !== undefined, ready.port !== undefined, ready.url !== undefined].filter(Boolean).length;
  if (modes > 1) throw new EngineError("invalid_input", "host.process: ready accepts at most one of pattern, port, or url.");
  if (ready.pattern !== undefined && (typeof ready.pattern !== "string" || !ready.pattern.length))
    throw new EngineError("invalid_input", "host.process: ready.pattern must be a non-empty string.");
  if (ready.port !== undefined && (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535))
    throw new EngineError("invalid_input", "host.process: ready.port must be an integer between 1 and 65535.");
  if (ready.url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(ready.url);
    } catch {
      throw new EngineError("invalid_input", `host.process: ready.url "${ready.url}" is not a valid URL.`);
    }
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password)
      throw new EngineError("invalid_input", `host.process: ready.url must be a loopback http:// URL (${parsed.origin}).`);
  }
  return ready;
}

function probeHost(host: string, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    let settled = false;
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(ok);
    };
    const onAbort = () => done(false);
    signal.addEventListener("abort", onAbort, { once: true });
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

async function probePort(port: number, signal: AbortSignal): Promise<boolean> {
  if (await probeHost("127.0.0.1", port, signal)) return true;
  if (signal.aborted) return false;
  return probeHost("::1", port, signal);
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Manages long-lived background child processes owned by plugins. */
export class ManagedProcesses {
  readonly #records = new Map<string, ProcessRecord>();
  readonly #lock = keyedLock();
  readonly #inFlight = new Set<Promise<unknown>>();
  readonly #redact: (text: string) => string;
  readonly #onLog?: (plugin: string, level: "info" | "error", text: string) => void;
  readonly #onChange?: (event: ProcessChangedPayload) => void;
  #closing = false;

  constructor(options: {
    redact: (text: string) => string;
    onLog?: (plugin: string, level: "info" | "error", text: string) => void;
    onChange?: (event: ProcessChangedPayload) => void;
  }) {
    this.#redact = options.redact;
    this.#onLog = options.onLog;
    this.#onChange = options.onChange;
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#inFlight.add(promise);
    const cleanup = () => this.#inFlight.delete(promise);
    promise.then(cleanup, cleanup);
    return promise;
  }

  #serialized<T>(plugin: string, fn: () => Promise<T>): Promise<T> {
    return this.#track(this.#lock(plugin, fn));
  }

  /** Number of currently running managed processes (across all plugins, or for one plugin). */
  runningCount(plugin?: string): number {
    let count = 0;
    for (const record of this.#records.values()) {
      if (record.status === "running" && (!plugin || record.plugin === plugin)) count++;
    }
    return count;
  }

  /** Starts a managed background process, optionally waiting for readiness and replacing an existing same-id process. */
  async start(
    plugin: string,
    project: string | undefined,
    executable: string,
    request: ProcessStartRequest,
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ): Promise<ManagedProcessInfo> {
    if (this.#closing) throw new EngineError("cancelled", "Engine is stopping.");
    signal.throwIfAborted();
    const id = validateId(request.id);
    const ready = validateReady(request.ready);
    const key = keyOf(plugin, project, id);

    // Serialize spawn/replace per plugin so concurrent starts never overwrite `#records`,
    // bypass `MAX_RUNNING_PER_PLUGIN`, or leak detached children; release before `#waitReady`.
    const record = await this.#serialized(plugin, async () => {
      if (this.#closing) throw new EngineError("cancelled", "Engine is stopping.");
      signal.throwIfAborted();
      const existing = this.#records.get(key);
      if (existing?.status === "running") {
        if (!request.replace) {
          throw new EngineError("conflict", `Process "${id}" is already running (pid ${existing.pid}); stop it first or pass replace: true.`);
        }
        await this.#stopRecord(existing);
      }
      if (this.#closing) throw new EngineError("cancelled", "Engine is stopping.");
      signal.throwIfAborted();
      if (this.runningCount(plugin) >= MAX_RUNNING_PER_PLUGIN) {
        throw new EngineError("invalid_input", `Plugin ${plugin} already has ${MAX_RUNNING_PER_PLUGIN} running background processes; stop one before starting another.`);
      }

      const detached = process.platform !== "win32";
      const child = spawnProgram(executable, request.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached,
      });
      const startedAt = new Date().toISOString();
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      let announced = false;
      const emitExited = () => {
        const why = record.stopped ? "stopped" : record.signal ? `signal ${record.signal}` : `exit ${record.exitCode ?? 0}`;
        this.#onLog?.(plugin, !record.stopped && record.exitCode && record.exitCode !== 0 ? "error" : "info", `Process "${id}" exited (${why}).`);
        this.#emit(record);
      };
      const markExited = (code: number | null, sig: NodeJS.Signals | null) => {
        if (record.status === "exited") return;
        record.status = "exited";
        record.exitedAt = new Date().toISOString();
        record.exitCode = code;
        record.signal = sig;
        record.lineListeners.clear();
        this.#trimExited(plugin);
        resolveExit();
        if (announced) emitExited();
      };
      const record: ProcessRecord = {
        key,
        plugin,
        id,
        program: request.program,
        ...(project ? { project } : {}),
        child,
        detached,
        status: "running",
        startedAt,
        logs: [],
        logBytes: 0,
        lineListeners: new Set(),
        exitPromise,
        forceExit: () => markExited(child.exitCode, child.signalCode),
      };

      const appendLine = (stream: "stdout" | "stderr", raw: string) => {
        const clean = this.#redact(raw);
        if (!clean) return;
        record.logs.push(clean);
        record.logBytes += clean.length;
        while (record.logs.length > MAX_LOG_LINES || record.logBytes > MAX_LOG_BYTES) {
          const dropped = record.logs.shift();
          if (dropped) record.logBytes -= dropped.length;
        }
        if (stream === "stderr") this.#onLog?.(plugin, "error", `[${id}] ${clean}`);
        for (const listener of record.lineListeners) listener(clean);
      };

      const attach = (stream: NodeJS.ReadableStream | null, kind: "stdout" | "stderr") => {
        if (!stream) return;
        const lines = new Lines((line) => appendLine(kind, line));
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => lines.push(chunk));
        stream.on("end", () => lines.end());
      };
      attach(child.stdout, "stdout");
      attach(child.stderr, "stderr");

      const spawnOutcome = new Promise<void>((resolve, reject) => {
        child.once("spawn", () => {
          record.pid = child.pid;
          resolve();
        });
        child.once("error", (cause) => {
          reject(new EngineError("failed", `Couldn't start ${path.basename(executable)}: ${cause.message}`));
        });
      });

      // Wait for `close` (after stdout/stderr drain) so early-exit errors never miss the last stderr lines.
      child.once("close", (code, sig) => markExited(code, sig));

      try {
        await spawnOutcome;
      } catch (cause) {
        resolveExit();
        throw cause;
      }

      this.#records.set(key, record);
      if (record.status === "exited") this.#trimExited(plugin);

      if (this.#closing || signal.aborted) {
        await this.#stopRecord(record);
        if (this.#closing) {
          if (this.#records.get(key) === record) this.#records.delete(key);
          throw new EngineError("cancelled", "Engine is stopping.");
        }
        signal.throwIfAborted();
      }

      announced = true;
      this.#onLog?.(plugin, "info", `Process "${id}" started (${request.program}, pid ${record.pid}).`);
      this.#emit({ ...record, status: "running" });
      if (record.status === "exited") emitExited();
      return record;
    });

    if (ready && (ready.pattern !== undefined || ready.port !== undefined || ready.url !== undefined)) {
      await this.#waitReady(record, ready, signal);
    }

    if (this.#closing || signal.aborted) {
      await this.#stopRecord(record);
      if (this.#closing) throw new EngineError("cancelled", "Engine is stopping.");
      signal.throwIfAborted();
    }

    return this.#snapshot(record);
  }

  /** Stops one process by plugin, scope (`project` or undefined for global), and `id`. */
  async stop(plugin: string, project: string | undefined, id: string): Promise<{ id: string; stopped: boolean }> {
    const clean = validateId(id);
    return this.#serialized(plugin, async () => {
      const record = this.#records.get(keyOf(plugin, project, clean));
      if (!record || record.status !== "running") return { id: clean, stopped: false };
      await this.#stopRecord(record);
      return { id: clean, stopped: true };
    });
  }

  /** Stops a process for CLI/UI callers where `project` or `global` may be omitted when unambiguous. */
  async stopById(plugin: string, id: string, options: { project?: string; global?: boolean } = {}): Promise<{ id: string; stopped: boolean; project?: string }> {
    const clean = validateId(id);
    if (options.global) {
      return this.stop(plugin, undefined, clean);
    }
    if (options.project !== undefined) {
      const result = await this.stop(plugin, options.project || undefined, clean);
      return { ...result, ...(options.project ? { project: options.project } : {}) };
    }
    return this.#serialized(plugin, async () => {
      const matches = [...this.#records.values()].filter((each) => each.plugin === plugin && each.id === clean && each.status === "running");
      if (!matches.length) return { id: clean, stopped: false };
      if (matches.length > 1) {
        const places = matches.map((each) => each.project ?? "global").join(", ");
        const hint = matches.some((each) => !each.project) ? "pass --project or --global to pick one" : "pass --project to pick one";
        throw new EngineError("invalid_input", `${plugin} has multiple running "${clean}" processes (${places}); ${hint}.`);
      }
      const target = matches[0]!;
      await this.#stopRecord(target);
      return { id: clean, stopped: true, ...(target.project ? { project: target.project } : {}) };
    });
  }

  /** Gets one process in `(plugin, project)` scope. */
  get(plugin: string, project: string | undefined, id: string): ManagedProcessInfo | null {
    const clean = validateId(id);
    const record = this.#records.get(keyOf(plugin, project, clean));
    return record ? this.#snapshot(record) : null;
  }

  /** Lists processes for a plugin in one scope (`project` or global). */
  listScoped(plugin: string, project: string | undefined): ManagedProcessInfo[] {
    const out: ManagedProcessInfo[] = [];
    for (const record of this.#records.values()) {
      if (record.plugin === plugin && record.project === project) out.push(this.#snapshot(record));
    }
    return out.sort(compareRecords);
  }

  /** Lists all managed processes (optionally filtered to one plugin), running first. */
  listAll(plugin?: string): ManagedProcessInfo[] {
    const out: ManagedProcessInfo[] = [];
    for (const record of this.#records.values()) {
      if (!plugin || record.plugin === plugin) out.push(this.#snapshot(record));
    }
    return out.sort(compareRecords);
  }

  /** Stops all running processes bound to `project` (or a folder inside it), including any still spawning. */
  async stopFor(project: string): Promise<void> {
    const prefix = `${project}${path.sep}`;
    const stopMatching = async () => {
      const targets: ProcessRecord[] = [];
      for (const record of this.#records.values()) {
        if (!record.project) continue;
        if (record.project !== project && !record.project.startsWith(prefix)) continue;
        if (record.status === "running") targets.push(record);
      }
      if (targets.length) await Promise.all(targets.map((record) => this.#stopRecord(record)));
    };
    const pending = [...this.#inFlight];
    await this.#track(
      (async () => {
        await stopMatching();
        if (pending.length) {
          await Promise.allSettled(pending);
          await stopMatching();
        }
      })(),
    );
  }

  /** Stops and forgets all managed processes belonging to `plugin` (on disable, remove, or unload). */
  async stopPlugin(plugin: string): Promise<void> {
    await this.#serialized(plugin, async () => {
      const targets: ProcessRecord[] = [];
      for (const [key, record] of this.#records) {
        if (record.plugin !== plugin) continue;
        if (record.status === "running") targets.push(record);
        else this.#records.delete(key);
      }
      await Promise.all(targets.map((record) => this.#stopRecord(record)));
      for (const [key, record] of this.#records) {
        if (record.plugin === plugin) this.#records.delete(key);
      }
    });
  }

  /** Stops running processes for `plugin` whose declared `program` was removed or changed on dev reload. */
  async stopPrograms(plugin: string, changedPrograms: ReadonlySet<string>): Promise<void> {
    if (!changedPrograms.size) return;
    await this.#serialized(plugin, async () => {
      const targets: ProcessRecord[] = [];
      for (const record of this.#records.values()) {
        if (record.plugin === plugin && record.status === "running" && changedPrograms.has(record.program)) targets.push(record);
      }
      await Promise.all(targets.map((record) => this.#stopRecord(record)));
    });
  }

  /** Stops every running managed process across all plugins (on engine shutdown). */
  async stopAll(): Promise<void> {
    this.#closing = true;
    while (this.#inFlight.size) {
      await Promise.allSettled(this.#inFlight);
    }
    const targets = [...this.#records.values()].filter((record) => record.status === "running");
    if (targets.length) await Promise.all(targets.map((record) => this.#stopRecord(record)));
    this.#records.clear();
  }

  async #stopRecord(record: ProcessRecord): Promise<void> {
    if (record.status !== "running") return;
    if (record.stopPromise) return record.stopPromise;
    record.stopped = true;
    record.stopPromise = (async () => {
      await killProcessTree(record.child, { detached: record.detached });
      // Destroy stdio streams so an inherited pipe held by a detached grandchild never deadlocks `close`.
      record.child.stdout?.destroy();
      record.child.stderr?.destroy();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        record.exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STOP_WAIT_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
      record.forceExit();
    })();
    return record.stopPromise;
  }

  async #waitReady(record: ProcessRecord, ready: ProcessReady, callerSignal: AbortSignal): Promise<void> {
    const timeoutMs = Math.min(Math.max(Number(ready.timeoutMs) || DEFAULT_READY_TIMEOUT_MS, 1_000), MAX_READY_TIMEOUT_MS);
    const probeController = new AbortController();
    const tail = () => record.logs.slice(-10).join("\n");
    let settled = false;

    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => probeController.abort(new DOMException("Cancelled", "AbortError"));
    callerSignal.addEventListener("abort", onAbort, { once: true });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        probeController.abort(new DOMException("Timed out", "TimeoutError"));
        reject(new EngineError("failed", `Process "${record.id}" was not ready within ${Math.round(timeoutMs / 1000)} s.${tail() ? `\n${tail()}` : ""}`));
      }, timeoutMs);
      timer.unref();
    });

    let onCancel: (() => void) | undefined;
    const cancelPromise = new Promise<never>((_, reject) => {
      if (callerSignal.aborted) return reject(new EngineError("cancelled", "Cancelled."));
      onCancel = () => {
        if (!settled) reject(new EngineError("cancelled", "Cancelled."));
      };
      callerSignal.addEventListener("abort", onCancel, { once: true });
    });

    const earlyExit = new Promise<never>((_, reject) => {
      void record.exitPromise.then(() => {
        if (settled) return;
        probeController.abort();
        const why = record.signal ? `signal ${record.signal}` : `exit ${record.exitCode ?? 0}`;
        reject(new EngineError("failed", `Process "${record.id}" exited before ready (${why}).${tail() ? `\n${tail()}` : ""}`));
      });
    });

    const probe = async (): Promise<void> => {
      if (ready.pattern !== undefined) {
        const needle = ready.pattern;
        if (record.logs.some((line) => line.includes(needle))) return;
        await new Promise<void>((resolve) => {
          const check = (line: string) => {
            if (!line.includes(needle)) return;
            record.lineListeners.delete(check);
            probeController.signal.removeEventListener("abort", stop);
            resolve();
          };
          const stop = () => {
            record.lineListeners.delete(check);
          };
          record.lineListeners.add(check);
          probeController.signal.addEventListener("abort", stop, { once: true });
        });
        return;
      }
      if (ready.port !== undefined) {
        while (!probeController.signal.aborted && record.status === "running") {
          if (await probePort(ready.port, probeController.signal)) return;
          await waitMs(150, probeController.signal);
        }
        return new Promise<void>(() => {});
      }
      if (ready.url !== undefined) {
        while (!probeController.signal.aborted && record.status === "running") {
          try {
            const response = await netFetch(ready.url, { method: "GET", redirect: "manual", signal: AbortSignal.any([probeController.signal, AbortSignal.timeout(2_000)]) });
            await response.body?.cancel().catch(() => {});
            if (response.status < 500) return;
          } catch {
            // Keep polling until ready, exited, cancelled, or timed out.
          }
          await waitMs(250, probeController.signal);
        }
        return new Promise<void>(() => {});
      }
    };

    try {
      await Promise.race([probe(), earlyExit, timeoutPromise, cancelPromise]);
      settled = true;
    } catch (cause) {
      settled = true;
      if (record.status === "running") await this.#stopRecord(record);
      throw cause;
    } finally {
      settled = true;
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onAbort);
      if (onCancel) callerSignal.removeEventListener("abort", onCancel);
      probeController.abort();
    }
  }

  #trimExited(plugin: string): void {
    const exited = [...this.#records.values()]
      .filter((record) => record.plugin === plugin && record.status === "exited")
      .sort((a, b) => (a.exitedAt ?? "").localeCompare(b.exitedAt ?? ""));
    while (exited.length > MAX_EXITED_PER_PLUGIN) {
      const oldest = exited.shift();
      if (oldest) this.#records.delete(oldest.key);
    }
  }

  #emit(record: ProcessRecord): void {
    this.#onChange?.({
      plugin: record.plugin,
      id: record.id,
      program: record.program,
      status: record.status,
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      ...(record.status === "exited" ? { exitCode: record.exitCode ?? null, signal: record.signal ?? null, ...(record.stopped ? { stopped: true } : {}) } : {}),
      ...(record.project ? { project: record.project } : {}),
    });
  }

  #snapshot(record: ProcessRecord): ManagedProcessInfo {
    return {
      plugin: record.plugin,
      id: record.id,
      program: record.program,
      status: record.status,
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      startedAt: record.startedAt,
      ...(record.exitedAt ? { exitedAt: record.exitedAt } : {}),
      ...(record.status === "exited" ? { exitCode: record.exitCode ?? null, signal: record.signal ?? null, ...(record.stopped ? { stopped: true } : {}) } : {}),
      ...(record.project ? { project: record.project } : {}),
      logs: record.logs.map((line) => this.#redact(line)),
    };
  }
}

function compareRecords(a: ManagedProcessInfo, b: ManagedProcessInfo): number {
  if (a.status !== b.status) return a.status === "running" ? -1 : 1;
  return b.startedAt.localeCompare(a.startedAt);
}
