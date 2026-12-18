import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CATALOG_FILE, ENDPOINT_FILE, LOCK_FILE, PROTOCOL_VERSION, type Endpoint, type EntryDescriptor, type JobFinishedEvent } from "@omg/protocol";
import { McpClients, mcpClientEntries } from "./mcp/clients.ts";
import { Account, accountEntries } from "./account/module.ts";
import { EntryCatalog } from "./core/catalog.ts";
import { builtInDefaults, Config, configEntries, type ConfigDefaults } from "./core/config.ts";
import { coreEntries, othersRunning } from "./core/status.ts";
import { type CheckSource, doctorBundleRoute, doctorEntry, doctorLogsEntry } from "./core/doctor.ts";
import { testEntries } from "./core/testing.ts";
import { installedVersion, installRoot, isMacApp, updateEntries } from "./update/module.ts";
import { ENGINE_VERSION } from "./core/version.ts";
import type { Entry } from "./core/entry.ts";
import { EventLog } from "./core/events.ts";
import { Jobs } from "./core/jobs.ts";
import { Devices, Lan, lanAddress, lanEntries } from "./lan/module.ts";
import type { Check, EngineModule } from "./core/module.ts";
import { networkEntries, useProxy } from "./core/network.ts";
import { refreshUserPath, stopUserPathProbes } from "./core/process.ts";
import { listenHttp, listenSteadily } from "./core/listen.ts";
import { UiChoices } from "./core/ui.ts";
import { EngineError } from "./core/errors.ts";
import type { AskInChat, PageCalls } from "./core/consent.ts";
import { createEngineServer, type RouteHandler } from "./core/server.ts";
import { archiveCacheDir, clearStaleArchives } from "./project/archive.ts";
import { openBrowser, WebAccess, webDirectory, webEntries } from "./core/web.ts";
import { pluginShotEntry } from "./plugins/shot.ts";
import { Gateway, gatewayEntries } from "./gateway/module.ts";
import { syncOhMyGameMedia } from "./generate/ohmygame.ts";
import { OHMYGAME_PROVIDER } from "./providers/custom.ts";
import { providerKeys } from "./providers/module.ts";
import { replaceWith } from "./core/stored.ts";
import { type EntryTelemetryMeta, entryTelemetryMeta, Telemetry } from "./core/telemetry.ts";

export { ENGINE_VERSION } from "./core/version.ts";

export interface EngineOptions {
  home: string;
  /** 0 (the default) picks a free port; "last" the one it had last time when that's free (see WebAccess), as `omg serve` does. */
  port?: number | "last";
  /** With "last", the port to start on when there is none yet (DEFAULT_PORT in the usual home); any free one when left out. */
  firstPort?: number;
  /** Stop after this long with no requests and no running jobs. */
  idleTimeoutMs?: number;
  /** Register the `test_*` entries. */
  testEntries?: boolean;
  /** More entries. */
  entries?: Entry[];
  /** Parts that add entries and own processes, such as plugins. */
  modules?: EngineModule[];
  /** This computer's address on the local network; by default found from its network interfaces. */
  lanAddress?: () => string | undefined;
  /** For talking to the sign-in service; tests pass a fake. */
  fetch?: typeof fetch;
  /** Settings' defaults; by default what the package was built with. */
  defaults?: ConfigDefaults;
  /** Pre-created config instance (used by `main.ts` so startup telemetry shares it). */
  config?: Config;
  /** Pre-created telemetry instance (used by `main.ts` so fatal handlers share it). */
  telemetry?: Telemetry;
  /** The installed package `omg update` replaces; by default found from where the engine runs. */
  installRoot?: string;
  /** Test hook: skip `codesign --verify` when testing fake non-Mach-O `.app` bundles. */
  verifyCodesign?: boolean;
}

export interface RunningEngine {
  url: string;
  token: string;
  catalog: EntryCatalog;
  /** Resolves once the engine has stopped. */
  closed: Promise<void>;
  close(): Promise<void>;
  /** Set when the engine stopped for an update: the new package's `omg`, which `omg serve` runs to start it again. */
  readonly relaunch: string | undefined;
}

export class EngineRunningError extends Error {}

/** Starts the engine: one per home, announced in `run/endpoint.json`. */
export async function startEngine(options: EngineOptions): Promise<RunningEngine> {
  const { home } = options;
  void refreshUserPath();
  mkdirSync(path.join(home, "run"), { recursive: true, mode: 0o700 });
  const releaseLock = acquireLock(path.join(home, LOCK_FILE));
  // Snapshot any leftover temp archives from a crashed previous run before listening so live exports can never be touched.
  let staleArchives: string[] = [];
  try {
    staleArchives = readdirSync(archiveCacheDir(home));
  } catch {
    // No archive cache directory yet.
  }
  const archiveSweep = staleArchives.length ? clearStaleArchives(home, staleArchives).catch(() => {}) : undefined;
  const token = randomBytes(32).toString("base64url");
  const startedAt = Date.now();
  const events = new EventLog();
  const jobs = new Jobs(events);
  const catalog = new EntryCatalog(ENGINE_VERSION);

  let closing: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const close = () => (closing ??= shutdown());

  let idleTimer: NodeJS.Timeout | undefined;
  let relaunch: string | undefined;
  let url = "";
  let updates: ReturnType<typeof updateEntries> | undefined;
  let server: ReturnType<typeof createEngineServer> | undefined;
  let lan: Lan | undefined;
  let telemetry: Telemetry | undefined;
  const modules: ReturnType<EngineModule>[] = [];
  const log = (message: string) => console.error(`[${new Date().toISOString()}] ${message}`);
  try {
    const config = options.config ?? new Config(home, options.defaults ?? builtInDefaults());
    // The proxy is the process's: requests out and the programs it starts.
    const syncProxy = () => useProxy(config.get("network.proxy").value, config.get("network.bypass").value);
    syncProxy();
    config.onChange((key) => {
      events.publish("config.changed", { key });
      if (key === "network.proxy" || key === "network.bypass") syncProxy();
    });
    const pending = new Set<Promise<unknown>>();
    const loading = (work: Promise<unknown>) => {
      const settledWork = work.catch(() => {}).finally(() => pending.delete(settledWork));
      pending.add(settledWork);
    };
    const settled = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(pending), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
      clearTimeout(timer);
    };
    const root = "installRoot" in options ? options.installRoot : installRoot();
    const version = installedVersion(root);
    const activeTelemetry = options.telemetry ?? new Telemetry({ home, config, version, ...(options.fetch ? { fetch: options.fetch } : {}) });
    telemetry = activeTelemetry;
    const desktopRuntime = isMacApp(root)
      ? (() => {
          try {
            return realpathSync(process.execPath);
          } catch {
            return process.execPath;
          }
        })()
      : undefined;
    updates = updateEntries({
      config,
      root,
      home,
      stop: () => void close(),
      log,
      others: (self) => othersRunning(jobs, self),
      relaunch: (omg) => (relaunch = omg),
      hold: (message) => jobs.refuse(message),
      changed: (event) => void events.publish("update.changed", event),
      ...(options.verifyCodesign === false ? { verifyCodesign: false } : {}),
    });
    const activeProcesses = () => modules.reduce((sum, mod) => sum + (mod.activeProcesses?.() ?? 0), 0);
    const activeChats = () => modules.flatMap((mod) => mod.activeChats?.() ?? []);
    catalog.register(...coreEntries({ version, startedAt, jobs, ...(desktopRuntime ? { desktopRuntime } : {}), stop: () => void close(), update: updates.available, downloaded: updates.downloaded, activeProcesses, activeChats, telemetry: () => activeTelemetry.status() }));
    catalog.register(...updates.entries);
    catalog.register(...configEntries(config));
    catalog.register(...networkEntries());
    if (options.testEntries) catalog.register(...testEntries(events));
    if (options.entries) catalog.register(...options.entries);

    const touch = () => {
      if (!options.idleTimeoutMs) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // A paired phone can't start the engine again, and a managed plugin process expects to stay up until stopped.
        if (jobs.running || activeProcesses() > 0 || (lan?.listening && lan.devices.list().length > 0)) touch();
        else void close();
      }, options.idleTimeoutMs);
      idleTimer.unref();
    };

    const callListeners: ((entry: EntryDescriptor, cwd: string | undefined) => void)[] = [];
    const onCall = (entry: EntryDescriptor, cwd: string | undefined) => {
      for (const listener of callListeners)
        try {
          listener(entry, cwd);
        } catch (cause) {
          log(`call listener failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
    };
    const web = new WebAccess(home);
    const routes = new Map<string, RouteHandler>();
    const localRoutes = new Map<string, RouteHandler>();
    const files = new Map<string, RouteHandler>();
    catalog.register(...webEntries(web, () => url));
    catalog.register(pluginShotEntry(catalog, web, () => url));
    const account = new Account(home, config, options.fetch);
    catalog.register(...accountEntries(account, () => url, openBrowser));
    const mcpClients = new McpClients(home, config);
    catalog.register(...mcpClientEntries(mcpClients, home));
    let asker: AskInChat | undefined;
    // Without a chat module there is no one to ask.
    const askInChat: AskInChat = (request) => (asker ? asker(request) : Promise.resolve(false));
    let chatFilesListener: ((chat: string, cwd: string | undefined, files: string[]) => void) | undefined;
    const onChatFiles = (chat: string, cwd: string | undefined, files: string[]) => chatFilesListener?.(chat, cwd, files);
    let pageRules: PageCalls | undefined;
    const pageCalls: PageCalls = (page, entry, input) => (pageRules ? pageRules(page, entry, input) : Promise.reject(new EngineError("invalid_input", "This engine has no plugin pages")));
    const jobTelemetry = new Map<string, EntryTelemetryMeta>();
    const onJobStarted = (jobId: string, entry: EntryDescriptor, surface: "cli" | "mcp" | "web" | "chat", input: unknown) => {
      if (surface !== "chat") activeTelemetry.recordActive(surface);
      const meta = entryTelemetryMeta(entry.name, input);
      if (meta) {
        if (jobTelemetry.size >= 500) jobTelemetry.clear();
        jobTelemetry.set(jobId, meta);
      }
    };
    const onUnexpectedError = (cause: unknown) => activeTelemetry.captureException(cause, { level: "error", mechanism: "server" });
    events.subscribe((event) => {
      if (event.type !== "job.finished") return;
      const finished = event.data as JobFinishedEvent;
      const meta = jobTelemetry.get(finished.id);
      jobTelemetry.delete(finished.id);
      activeTelemetry.recordEntryFinished(finished.entry, finished.status, meta);
    });
    const shared = { catalog, jobs, events, home, onActivity: touch, settled, onCall, onJobStarted, onUnexpectedError, onMcpClient: (client: string) => mcpClients.called(client), webDirectory: webDirectory(), routes, files, askInChat, onChatFiles, pageCalls };
    const gateway = new Gateway({ home, config, account, token, ...(options.fetch ? { fetch: options.fetch } : {}) });
    // Pi's OhMyGame provider follows the account; its address follows this engine's.
    // Chats with Pi that wait start again with them, and the pages that list models read them again.
    const syncPi = () =>
      gateway
        .syncPi(home, url)
        .then((changed) => {
          if (!changed) return;
          providerKeys(home).changed(OHMYGAME_PROVIDER);
          events.publish("providers.changed", { provider: OHMYGAME_PROVIDER });
        })
        .catch((cause: unknown) => log(`OhMyGame's models for Pi: ${cause instanceof Error ? cause.message : String(cause)}`));
    // `omg gen`'s OhMyGame models follow the account too.
    const syncMedia = () => syncOhMyGameMedia(catalog, gateway).catch((cause: unknown) => log(`OhMyGame's media models: ${cause instanceof Error ? cause.message : String(cause)}`));
    const refreshModels = async () => {
      await Promise.all([syncPi(), syncMedia()]);
    };
    activeTelemetry.setAccount(account.user()?.id ?? null);
    account.onChange.push(({ user, previous, switched }) => {
      activeTelemetry.setAccount(user?.id ?? null);
      events.publish("account.changed", { signedIn: Boolean(user), ...(user ? { user } : {}) });
      if (!switched) return;
      // Signed out or switched away from another account: forget the previous account's relay key and models.
      if (!user || previous) gateway.forget();
      void refreshModels();
    });
    catalog.register(...gatewayEntries(gateway, () => url, { openBrowser, refreshModels }));
    server = createEngineServer({ ...shared, token, web, account, gateway, ui: new UiChoices(home), localRoutes });
    const localLan: Lan = new Lan({
      devices: new Devices(home),
      makeServer: () => createEngineServer({ ...shared, lan: localLan }),
      ...(options.lanAddress ? { address: options.lanAddress } : {}),
    });
    lan = localLan;
    catalog.register(...lanEntries(localLan));
    const checks: CheckSource[] = [
      () => [{ name: "Engine", status: "ok", detail: `${version} on ${process.platform}-${process.arch} (Node ${process.versions.node}); its data is in ${home}`, code: "engine", values: { version, platform: `${process.platform}-${process.arch}`, node: process.versions.node, home } }],
    ];
    let port: number;
    // The port it had before, so a page left open finds it again and keeps its choices (they are kept for its address).
    if (options.port === "last") {
      const steady = await listenSteadily(server, "127.0.0.1", web.port, options.firstPort);
      port = steady.port;
      if (steady.keep) web.listening(port);
    } else port = await listenHttp(server, "127.0.0.1", options.port);
    url = `http://127.0.0.1:${port}`;
    // Track initial model sync in `loading` (bounded so an unreachable cloud never delays `catalog?settle=`).
    loading(Promise.race([refreshModels(), new Promise((resolve) => setTimeout(resolve, 3_000).unref())]));
    if (account.user()) void account.syncProfile().catch(() => {});
    const writeCatalog = () => writePrivate(path.join(home, CATALOG_FILE), JSON.stringify(catalog.document()));
    // Before a project's folder is renamed or the project forgotten: check every blocker first, then let each module let go.
    const holders: {
      release: (root: string, options?: { moving?: boolean }) => Promise<string | undefined> | string | undefined;
      check?: (root: string) => Promise<string | undefined> | string | undefined;
      moved?: (from: string, to: string) => Promise<void> | void;
    }[] = [];
    const releaseProject = async (root: string, releaseOptions?: { moving?: boolean }) => {
      for (const holder of holders) {
        const reason = await holder.check?.(root);
        if (reason) throw new EngineError("conflict", `${path.basename(root)} is in use: ${reason}.`);
      }
      for (const holder of holders) {
        const reason = await holder.release(root, releaseOptions);
        if (reason) throw new EngineError("conflict", `${path.basename(root)} is in use: ${reason}.`);
      }
    };
    const projectMoved = async (from: string, to: string) => {
      for (const holder of holders) await holder.moved?.(from, to);
    };
    for (const module of options.modules ?? []) {
      modules.push(
        module({
          home,
          ...(root ? { release: version } : {}),
          catalog,
          config,
          log,
          loading,
          publish: (type, data) => void events.publish(type, data),
          subscribe: (listener) => void events.subscribe(listener),
          activity: () => touch(),
          job: (entry, about, work) => void jobs.start(entry, (signal) => work(signal), about),
          onCall: (listener) => void callListeners.push(listener),
          route: (name, handler) => void routes.set(name, handler),
          files: (name, handler) => void files.set(name, handler),
          askInChat: (handler) => void (asker = handler),
          chatJob: (chat, id) => jobs.forChat(chat, id),
          onChatFiles: (handler) => void (chatFilesListener = handler),
          pageCalls: (rules) => void (pageRules = rules),
          ask: askInChat,
          lan: localLan,
          account,
          check: (source) => void checks.push(source),
          onRelease: (release, options) => void holders.push({ release, ...(options?.check ? { check: options.check } : {}), ...(options?.moved ? { moved: options.moved } : {}) }),
          releaseProject,
          projectMoved,
        }),
      );
    }
    const activeUpdates = updates;
    checks.push(async () => {
      const address = (options.lanAddress ?? lanAddress)();
      const user = account.user();
      const update = activeUpdates.available();
      const found: Check[] = [
        address
          ? { name: "Local network", status: "ok", detail: `phones on the same network reach this computer at ${address}`, code: "lan.ok", values: { address } }
          : { name: "Local network", status: "warn", detail: "no local network address, so phones can't pair", fix: "Join a Wi-Fi or wired network, then run omg device pair.", code: "lan.none" },
        user
          ? { name: "Account", status: "ok", detail: `signed in${user.name ? ` as ${user.name}` : ""}`, ...(user.name ? { code: "account.named", values: { name: user.name } } : { code: "account.in" }) }
          : { name: "Account", status: "ok", detail: "not signed in; only sharing and publishing need it (omg account login)", code: "account.out" },
        update
          ? { name: "Updates", status: "warn", detail: `omg ${update} is available`, commands: [{ command: "omg update" }], code: "updates.available", values: { version: update } }
          : root
            ? { name: "Updates", status: "ok", detail: "no newer version found (looked for daily)", code: "updates.none" }
            : { name: "Updates", status: "ok", detail: "running from a source checkout; updates are for installed copies", code: "updates.source" },
      ];
      return found;
    });
    const doctor = { checks, config, version, home };
    catalog.register(doctorEntry(doctor), doctorLogsEntry(home));
    localRoutes.set("doctor-bundle", doctorBundleRoute(doctor));
    writeCatalog();
    catalog.onChange = () => {
      writeCatalog();
      events.publish("catalog.changed", { entries: catalog.document().entries.length });
    };
    const endpoint: Endpoint = { protocolVersion: PROTOCOL_VERSION, url, token, pid: process.pid, startedAt: new Date(startedAt).toISOString() };
    writePrivate(path.join(home, ENDPOINT_FILE), JSON.stringify(endpoint));
    events.publish("engine.ready", { url, pid: process.pid });
    activeTelemetry.recordActive("engine");
    // Paired devices find the engine where they left it.
    if (localLan.devices.list().length) await localLan.start().catch((cause: unknown) => log(`local network: ${cause instanceof Error ? cause.message : String(cause)}`));
    touch();
  } catch (cause) {
    await close().catch(() => {});
    throw cause;
  }

  async function shutdown(): Promise<void> {
    clearTimeout(idleTimer);
    jobs.refuse("OhMyGame is stopping.");
    rmSync(path.join(home, ENDPOINT_FILE), { force: true });
    updates?.stop();
    try {
      for (const module of modules) {
        try {
          module.closing?.();
        } catch (cause) {
          log(`module closing failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      for (const job of jobs.list()) {
        if (job.status === "running") {
          try {
            jobs.cancel(job.id, "OhMyGame stopped before this finished. Run it again once OhMyGame is running.");
          } catch (cause) {
            log(`cancelling job ${job.id} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }
      }
      let stopTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(modules.map((module) => module.stop())),
        new Promise<void>((resolve) => {
          stopTimer = setTimeout(() => {
            log("shutdown timed out waiting for modules to stop");
            resolve();
          }, 15_000);
          stopTimer.unref();
        }),
      ]);
      clearTimeout(stopTimer);
      await lan?.stop().catch((cause: unknown) => log(`stopping LAN listener failed: ${cause instanceof Error ? cause.message : String(cause)}`));
      if (!relaunch) await updates?.installOnExit().catch((cause: unknown) => log(`install-on-exit failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    } finally {
      await telemetry?.flush(1_500);
      stopUserPathProbes();
      useProxy(undefined);
      if (server) {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await archiveSweep;
      releaseLock();
      resolveClosed();
    }
  }

  return {
    url,
    token,
    catalog,
    closed,
    close,
    get relaunch() {
      return relaunch;
    },
  };
}

/** Atomic write, readable only by this user. */
function writePrivate(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  replaceWith(temporary, file);
}

function acquireLock(file: string): () => void {
  const claim = `${process.pid}\n`;
  // Write the PID to a temp file and hard-link it into place so a racing process never sees a 0-byte lock.
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const reclaim = `${file}.reclaim`;
  writeFileSync(temporary, claim, { mode: 0o600 });
  const release = () => {
    // Only remove the lock if it is still ours.
    try {
      if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
    } catch {
      // Already gone.
    }
  };
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        linkSync(temporary, file);
        return release;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
        const owner = readLockOwner(file);
        if (owner === "missing") continue;
        if (owner !== undefined && alive(owner)) throw new EngineRunningError(`An engine is already running for this home (pid ${owner}).`);
        // Serialize stale-lock reclamation so two concurrent starters never unlink each other's fresh lock.
        try {
          linkSync(temporary, reclaim);
        } catch (reclaimCause) {
          if ((reclaimCause as NodeJS.ErrnoException).code !== "EEXIST") throw reclaimCause;
          const reclaimer = readLockOwner(reclaim);
          if (reclaimer !== "missing" && (reclaimer === undefined || !alive(reclaimer))) rmSync(reclaim, { force: true });
          else sleepMs(25);
          continue;
        }
        try {
          const current = readLockOwner(file);
          if (current !== "missing") {
            if (current !== undefined && alive(current)) throw new EngineRunningError(`An engine is already running for this home (pid ${current}).`);
            rmSync(file, { force: true });
          }
          try {
            linkSync(temporary, file);
            return release;
          } catch (takeCause) {
            if ((takeCause as NodeJS.ErrnoException).code !== "EEXIST") throw takeCause;
          }
        } finally {
          try {
            if (readFileSync(reclaim, "utf8").trim() === String(process.pid)) rmSync(reclaim, { force: true });
          } catch {
            // Already gone.
          }
        }
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  throw new EngineRunningError("Could not take the engine lock.");
}

function readLockOwner(file: string): number | "missing" | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw cause;
  }
  const owner = Number(text);
  return Number.isInteger(owner) && owner > 0 ? owner : undefined;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}
