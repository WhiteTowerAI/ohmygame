import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { CATALOG_FILE, ENDPOINT_FILE, LOCK_FILE, PROTOCOL_VERSION, type Endpoint } from "@omg/protocol";
import { EntryCatalog } from "./catalog.ts";
import { coreEntries } from "./entries/core.ts";
import { testEntries } from "./entries/testing.ts";
import type { Entry } from "./entry.ts";
import { EventLog } from "./events.ts";
import { Jobs } from "./jobs.ts";
import { createEngineServer } from "./server.ts";

export const ENGINE_VERSION = "0.1.0-next";

export interface EngineOptions {
  home: string;
  /** 0 picks a free port. */
  port?: number;
  /** Stop after this long with no requests and no running jobs. */
  idleTimeoutMs?: number;
  /** Register the `test_*` entries. */
  testEntries?: boolean;
  /** More entries, e.g. from the legacy bridge. */
  entries?: Entry[];
}

export interface RunningEngine {
  url: string;
  token: string;
  catalog: EntryCatalog;
  /** Resolves once the engine has stopped. */
  closed: Promise<void>;
  close(): Promise<void>;
}

export class EngineRunningError extends Error {}

/** Starts the engine: one per home, announced in `run/endpoint.json`. */
export async function startEngine(options: EngineOptions): Promise<RunningEngine> {
  const { home } = options;
  mkdirSync(path.join(home, "run"), { recursive: true, mode: 0o700 });
  const releaseLock = acquireLock(path.join(home, LOCK_FILE));
  const token = randomBytes(32).toString("base64url");
  const startedAt = Date.now();
  const events = new EventLog();
  const jobs = new Jobs(events);
  const catalog = new EntryCatalog(ENGINE_VERSION);

  let closing: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const close = () => (closing ??= shutdown());

  catalog.register(...coreEntries({ version: ENGINE_VERSION, startedAt, jobs, stop: () => void close() }));
  if (options.testEntries) catalog.register(...testEntries());
  if (options.entries) catalog.register(...options.entries);

  let idleTimer: NodeJS.Timeout | undefined;
  const touch = () => {
    if (!options.idleTimeoutMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (jobs.running) touch();
      else void close();
    }, options.idleTimeoutMs);
    idleTimer.unref();
  };

  const server = createEngineServer({ catalog, jobs, events, token, home, onActivity: touch });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
    });
  } catch (cause) {
    releaseLock();
    throw cause;
  }
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  writePrivate(path.join(home, CATALOG_FILE), JSON.stringify(catalog.document()));
  const endpoint: Endpoint = { protocolVersion: PROTOCOL_VERSION, url, token, pid: process.pid, startedAt: new Date(startedAt).toISOString() };
  writePrivate(path.join(home, ENDPOINT_FILE), JSON.stringify(endpoint));
  events.publish("engine.ready", { url, pid: process.pid });
  touch();

  async function shutdown(): Promise<void> {
    clearTimeout(idleTimer);
    for (const job of jobs.list()) if (job.status === "running") jobs.cancel(job.id);
    rmSync(path.join(home, ENDPOINT_FILE), { force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    releaseLock();
    resolveClosed();
  }

  return { url, token, catalog, closed, close };
}

/** Atomic write, readable only by this user. */
function writePrivate(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
}

function acquireLock(file: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        // Only remove the lock if it is still ours.
        try {
          if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
        } catch {
          // Already gone.
        }
      };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      const owner = Number(readFileSync(file, "utf8").trim());
      if (owner && alive(owner)) throw new EngineRunningError(`An engine is already running for this home (pid ${owner}).`);
      rmSync(file, { force: true });
    }
  }
  throw new EngineRunningError("Could not take the engine lock.");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}
