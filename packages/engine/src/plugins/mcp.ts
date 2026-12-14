// MCP servers a plugin's code talks to (`host.mcp`): a program from its manifest's "programs" that speaks MCP over
// stdio, as TapTap Maker's CLI does. The engine starts it in the project's folder, keeps it while it is used (a
// server's tools may hold state, and starting one can take seconds), and stops it when idle, when the plugin goes
// and when the engine stops. Only tools are passed through: `tools/list` and `tools/call`. What the server prints
// on stderr never leaves the engine: servers print tokens there.
import { killProcessTree, type Message, readRecords, recordLine, spawnProgram } from "../core/process.ts";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EngineError } from "../core/errors.ts";

const PROTOCOL = "2025-06-18";
const IDLE_MS = 10 * 60_000;
const START_MS = 60_000;
const DEFAULT_CALL_MS = 10 * 60_000;
const MAX_CALL_MS = 60 * 60_000;
export const MCP_METHODS = ["tools/list", "tools/call"] as const;

export interface McpRequest {
  /** One of the plugin's "programs". */
  program: string;
  args: string[];
  env?: Record<string, string>;
  /** How long one call may take: up to an hour, ten minutes when not given. */
  timeoutMs?: number;
  method: (typeof MCP_METHODS)[number];
  params?: Record<string, unknown>;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** One running server: initialized once, then asked one request after another (or several at once). */
class McpConnection {
  readonly #child: ChildProcess;
  readonly #detached = process.platform !== "win32";
  readonly #waiting = new Map<number, Waiting>();
  readonly #root: string;
  #next = 0;
  #gone: EngineError | undefined;
  readonly ready: Promise<unknown>;
  onExit: () => void = () => {};

  constructor(name: string, executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.#root = cwd;
    this.#child = spawnProgram(executable, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: this.#detached });
    const stopped = () => this.#end(new EngineError("failed", `${name}'s MCP server stopped.`));
    this.#child.once("error", (cause) => this.#end(new EngineError("failed", `${name}'s MCP server didn't start: ${cause.message}`)));
    this.#child.once("exit", stopped);
    this.#child.once("close", stopped);
    this.#child.stdin!.on("error", () => {});
    readRecords(this.#child.stdout!, (record) => this.#handle(record));
    this.ready = (async () => {
      const timer = AbortSignal.timeout(START_MS);
      await this.request("initialize", { protocolVersion: PROTOCOL, capabilities: { roots: {} }, clientInfo: { name: "ohmygame", version: "1" } }, timer);
      this.#send({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    this.ready.catch(() => this.close());
  }

  request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (this.#gone) return Promise.reject(this.#gone);
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      return Promise.reject(new EngineError("failed", "The MCP server stopped."));
    }
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const stop = () => {
        this.#waiting.delete(id);
        this.#send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        reject(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" ? new EngineError("failed", `The MCP server didn't answer ${method} in time.`) : new EngineError("cancelled", "Cancelled."));
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      this.#waiting.set(id, {
        resolve: (value) => {
          signal.removeEventListener("abort", stop);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", stop);
          reject(error);
        },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  get alive(): boolean {
    return !this.#gone;
  }

  close(): void {
    this.#end(new EngineError("failed", "The MCP server stopped."));
    this.#child.stdin?.destroy();
    this.#child.stdout?.destroy();
    void killProcessTree(this.#child, { detached: this.#detached, graceMs: 1_500 }).catch(() => {});
  }

  #send(message: unknown): void {
    if (this.#child.stdin?.writable) this.#child.stdin.write(recordLine(message));
  }

  #handle(message: Message): void {
    // The server asks too: the folder it works in (roots), and whether we are there (ping).
    if (message.method && message.id !== undefined) {
      if (message.method === "roots/list") this.#send({ jsonrpc: "2.0", id: message.id, result: { roots: [{ uri: pathToFileURL(this.#root).href, name: "project" }] } });
      else if (message.method === "ping") this.#send({ jsonrpc: "2.0", id: message.id, result: {} });
      else this.#send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `${message.method} isn't supported` } });
      return;
    }
    if (typeof message.id !== "number") return;
    const waiter = this.#waiting.get(message.id);
    if (!waiter) return;
    this.#waiting.delete(message.id);
    if (message.error) waiter.reject(new EngineError("failed", String(message.error.message ?? "The MCP server refused.")));
    else waiter.resolve(message.result);
  }

  #end(cause: EngineError): void {
    if (this.#gone) return;
    this.#gone = cause;
    for (const waiter of this.#waiting.values()) waiter.reject(cause);
    this.#waiting.clear();
    this.onExit();
  }
}

/** A plugin's MCP servers, one for each project and command line. */
export class McpServers {
  readonly #all = new Map<string, { cwd: string; connection: McpConnection; idle?: NodeJS.Timeout; busy: number }>();

  /** Asks the server `executable args` (started in `cwd` when it isn't running) for `method`. */
  async ask(name: string, executable: string, request: McpRequest, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<unknown> {
    if (!MCP_METHODS.includes(request.method)) throw new EngineError("invalid_input", `host.mcp: ${request.method} isn't one of ${MCP_METHODS.join(", ")}`);
    const key = JSON.stringify([cwd, executable, request.args, request.env ?? {}]);
    let held = this.#all.get(key);
    if (!held?.connection.alive) {
      const connection = new McpConnection(name, executable, request.args, cwd, env);
      held = { cwd, connection, busy: 0 };
      const mine = held;
      connection.onExit = () => {
        clearTimeout(mine.idle);
        if (this.#all.get(key) === mine) this.#all.delete(key);
      };
      this.#all.set(key, held);
    }
    clearTimeout(held.idle);
    held.busy++;
    try {
      if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new EngineError("cancelled", "Cancelled."));
        signal.addEventListener("abort", onAbort, { once: true });
        held.connection.ready.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (cause) => {
            signal.removeEventListener("abort", onAbort);
            reject(cause);
          },
        );
      });
      const limit = Math.min(Math.max(Number(request.timeoutMs) || DEFAULT_CALL_MS, 1000), MAX_CALL_MS);
      return await held.connection.request(request.method, request.params ?? {}, AbortSignal.any([signal, AbortSignal.timeout(limit)]));
    } finally {
      held.busy--;
      if (!held.busy && held.connection.alive) {
        const idle = held;
        idle.idle = setTimeout(() => idle.connection.close(), IDLE_MS);
        idle.idle.unref();
      }
    }
  }

  /** Stops any MCP server whose working directory is `cwd` (or inside it). */
  stopFor(cwd: string): void {
    const prefix = `${cwd}${path.sep}`;
    for (const [key, held] of this.#all) {
      if (held.cwd !== cwd && !held.cwd.startsWith(prefix)) continue;
      clearTimeout(held.idle);
      held.connection.close();
      this.#all.delete(key);
    }
  }

  stop(): void {
    for (const held of this.#all.values()) {
      clearTimeout(held.idle);
      held.connection.close();
    }
    this.#all.clear();
  }
}
