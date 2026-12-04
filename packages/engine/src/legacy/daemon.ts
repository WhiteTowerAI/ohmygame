// Runs the old OhMyGame daemon as a child of the engine, with its own data
// folder, port and token, so Next can use its capabilities until each is rebuilt.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, openSync, closeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EngineError } from "../errors.ts";

/** What the old daemon publishes for outside agents once its MCP server is on. */
export interface LegacyMcpEndpoint {
  url: string;
  token: string;
}

export interface LegacyRunning {
  /** The daemon's own HTTP API, for the few routes MCP lacks. */
  url: string;
  appToken: string;
  mcp: LegacyMcpEndpoint;
}

export interface LegacyDaemonOptions {
  /** The daemon's data folder; never the OhMyGame app's own. */
  dataDirectory: string;
  /** The command that starts it, and where. */
  command: string[];
  cwd: string;
  logFile: string;
  startTimeoutMs?: number;
}

/** The command for an OhMyGame source checkout. */
export function sourceCommand(root: string, node = process.execPath): { command: string[]; cwd: string } {
  return { command: [node, "--conditions=ohmygame-source", "--import", "tsx", path.join(root, "src/daemon/server.ts")], cwd: root };
}

export class LegacyDaemon {
  readonly #options: LegacyDaemonOptions;
  #child: ChildProcess | undefined;
  #starting: Promise<LegacyRunning> | undefined;

  constructor(options: LegacyDaemonOptions) {
    this.#options = options;
  }

  get running(): boolean {
    return !!this.#child && this.#child.exitCode === null;
  }

  /** Starts the daemon once; later calls share the same start. */
  start(): Promise<LegacyRunning> {
    this.#starting ??= this.#start().catch((cause: unknown) => {
      this.#starting = undefined;
      this.#kill();
      throw cause;
    });
    return this.#starting;
  }

  async #start(): Promise<LegacyRunning> {
    const { dataDirectory, command, cwd, logFile } = this.#options;
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    const port = await freePort();
    const appToken = randomBytes(32).toString("base64url");
    const log = openSync(logFile, "a", 0o600);
    const [program, ...args] = command;
    const child = spawn(program!, args, {
      cwd,
      env: {
        ...process.env,
        DAEMON_HOST: "127.0.0.1",
        DAEMON_PORT: String(port),
        OHMYGAME_DAEMON_TOKEN: appToken,
        OHMYGAME_DATA_DIR: dataDirectory,
        // Its text-model settings too, never the app's.
        PI_CODING_AGENT_DIR: path.join(dataDirectory, "pi-agent"),
        // With an IPC channel the daemon stops when the engine goes away.
        OHMYGAME_PROJECT_PROCESS_IPC: "1",
      },
      stdio: ["ignore", log, log, "ipc"],
    });
    closeSync(log);
    this.#child = child;
    const forget = () => {
      if (this.#child === child) {
        this.#child = undefined;
        this.#starting = undefined;
      }
    };
    child.once("exit", forget);
    // A missing program or folder: without a listener this would bring the engine down.
    child.once("error", forget);
    const exited = new Promise<never>((_, reject) => {
      child.once("exit", (code, signal) =>
        reject(new EngineError("unavailable", `The OhMyGame daemon exited while starting (${signal ?? `code ${code}`}). See ${logFile}.`, { retryable: true })),
      );
      child.once("error", (cause) => reject(new EngineError("unavailable", `Could not start the OhMyGame daemon in ${cwd}: ${cause.message}`, { next: "omg config set legacy.root <OhMyGame checkout>" })));
    });
    exited.catch(() => {});
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + (this.#options.startTimeoutMs ?? 90_000);
    const ready = (async () => {
      while (!(await answers(`${url}/health`, appToken))) {
        if (Date.now() > deadline) throw new EngineError("unavailable", `The OhMyGame daemon did not start in time. See ${logFile}.`, { retryable: true });
        await delay(150);
      }
      const response = await fetch(`${url}/settings/external-agents`, {
        method: "PUT",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      if (!response.ok) throw new EngineError("unavailable", `The OhMyGame daemon refused to open its MCP server (HTTP ${response.status}).`);
      const mcp = await this.#endpoint(deadline);
      return { url, appToken, mcp };
    })();
    return Promise.race([ready, exited]);
  }

  async #endpoint(deadline: number): Promise<LegacyMcpEndpoint> {
    const file = path.join(this.#options.dataDirectory, "external-mcp", "endpoint.json");
    for (;;) {
      try {
        const endpoint = JSON.parse(await readFile(file, "utf8")) as Partial<LegacyMcpEndpoint> & { pid?: number };
        if (endpoint.url && endpoint.token && endpoint.pid === this.#child?.pid) return { url: endpoint.url, token: endpoint.token };
      } catch {
        // Not written yet.
      }
      if (Date.now() > deadline) throw new EngineError("unavailable", "The OhMyGame daemon did not publish its MCP endpoint.");
      await delay(100);
    }
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#starting = undefined;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    await exited;
    clearTimeout(timer);
  }

  #kill(): void {
    if (this.#child && this.#child.exitCode === null) this.#child.kill("SIGKILL");
    this.#child = undefined;
  }
}

async function answers(url: string, token: string): Promise<boolean> {
  try {
    return (await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1_000) })).ok;
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
