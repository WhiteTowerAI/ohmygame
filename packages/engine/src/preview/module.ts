// Previews: the engine serves a project's folder on localhost (isolated from the engine's 127.0.0.1 session cookie) so a browser,
// `omg play` or a phone (later) can open the game. One server per project. A game a plugin builds for the web
// (project/web.ts) is served from its build, made first when the project changed.
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Type } from "typebox";
import type { ChatStatusEvent, PreviewChangedEvent } from "@omg/protocol";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { serveFile } from "../core/files.ts";
import { listenHttp } from "../core/listen.ts";
import { relativePath } from "../core/relative.ts";
import { formatHost, type LanAccess } from "../lan/module.ts";
import type { EngineModule } from "../core/module.ts";
import { editedSince } from "../core/watch.ts";
import { BROWSER_HELP, findBrowser } from "./browser.ts";
import { hasSdk, LocalGameService, localGameId, previewManifest } from "./game-service.ts";
import { editorCaches, isPreviewSourceFile } from "../project/contents.ts";
import { DEFAULT_EXAMPLES_URL, exampleCatalog, exampleFolder } from "../project/examples.ts";
import { projectRoot } from "../project/module.ts";
import { chosenSkill, configuredDesignPathSync, normalizeProjectRelative, PROJECT_FILE } from "../project/paths.ts";
import { DEFAULT_WATCH_IDLE_MS, type RootWatchHandle, type RootWatchRegistry, sharedWatch } from "../project/watch.ts";
import { activeBuild, clearBuildState, ensurePlayable, isBuildWrite, relativeBuildFolder } from "../project/web.ts";
import { isConsoleError, listPlaytests, MAX_PLAYERS, parseSteps, play, PLAYERS_HELP, type PlayReport, STEP_HELP } from "./play.ts";
import { PlaytestAppConsentStore } from "./consent.ts";
import { NativeWindowDriver, NativeWindowSession } from "./native-surface.ts";
import { INTERACTIVE_STEP_HELP, parseInteractiveSteps, PlaySessionManager, type PlaySessionObservation } from "./session.ts";
import { BRIDGE, BRIDGE_PATH, BRIDGE_TAG } from "./bridge.ts";

/** Resolves the folder served for `preview` and `playtest`: plugin build, else a Skill Studio's `sandbox/` when playable, else the project root. */
async function servedFolderOf(root: string, build: { folder: string } | undefined): Promise<string | undefined> {
  if (build) return build.folder;
  if (!(await chosenSkill(root))) return undefined;
  const sandbox = path.join(root, "sandbox");
  return existsSync(path.join(sandbox, "index.html")) ? sandbox : undefined;
}

export interface Preview {
  url: string;
  root: string;
  /** For paired devices, while the engine is on the local network. */
  lanUrl?: string;
  /** Served from a plugin's build (Godot), which the page showing it can't pick in or record. */
  built?: true;
}

interface Listening {
  servers: Server[];
  url: string;
}

interface PreviewWatchState {
  handle: RootWatchHandle;
  timer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  files: Set<string>;
  awaitingBuild?: Promise<void>;
  caches: Set<string>;
  design?: string;
  used: number;
}

const SETTLE_MS = 400;
/** Cap on open preview HTTP servers / recursive watchers across long uptimes; oldest unused previews close first. */
const MAX_PREVIEWS = 16;

export class Previews {
  readonly #servers = new Map<string, Listening>();
  readonly #opening = new Map<string, Promise<Listening>>();
  readonly #lanServers = new Map<string, Listening>();
  readonly #lanOpening = new Map<string, Promise<void>>();
  readonly #used = new Map<string, number>();
  /** What each project's preview serves, when not the project's folder. */
  readonly #served = new Map<string, string>();
  /** Relative build output folder inside each project (only for built web outputs, never Skill Studio `sandbox/`). */
  readonly #buildFolders = new Map<string, string>();
  /** Keys served without the preview bridge (static examples and plugin web builds such as Godot). */
  readonly #noBridge = new Set<string>();
  /** Keys served as static read-only previews (example games): no bridge, no SDK manifest, no watcher. */
  readonly #static = new Set<string>();
  readonly #onRequest: () => void;
  readonly #lan: LanAccess | undefined;
  readonly #registry: RootWatchRegistry;
  readonly #watchIdleMs: number;
  /** Each previewed project's folder, sharing a recursive OS watcher via `RootWatchRegistry` so a page showing the game can reload it. */
  readonly #watchers = new Map<string, PreviewWatchState>();
  readonly #onChange: (root: string, files: string[]) => void;
  /** A game's manifest.json as its preview serves it (game-service.ts), or undefined for as it is. */
  readonly #manifest: ((root: string, text: string) => Promise<string | undefined>) | undefined;

  constructor(
    onRequest: () => void = () => {},
    lan?: LanAccess,
    onChange: (root: string, files: string[]) => void = () => {},
    manifest?: (root: string, text: string) => Promise<string | undefined>,
    options: { registry?: RootWatchRegistry; watchIdleMs?: number } = {},
  ) {
    this.#onRequest = onRequest;
    this.#lan = lan;
    this.#onChange = onChange;
    this.#manifest = manifest;
    this.#registry = options.registry ?? sharedWatch;
    this.#watchIdleMs = options.watchIdleMs ?? DEFAULT_WATCH_IDLE_MS;
    // Previews follow the engine onto the network and off it.
    lan?.onChange(() => void this.#followLan());
  }

  #touch(key: string): void {
    this.#used.set(key, Date.now());
  }

  async #ensureServer(key: string): Promise<void> {
    if (this.#servers.has(key)) return;
    let pending = this.#opening.get(key);
    if (!pending) {
      // Serve previews on `localhost` rather than `127.0.0.1` so untrusted game pages never share the engine's
      // `omg_session` cookie domain or site (RFC 6265 cookies are host-scoped, not port-scoped).
      pending = this.#listen(key, "localhost")
        .then((listening) => {
          this.#servers.set(key, listening);
          return listening;
        })
        .finally(() => this.#opening.delete(key));
      this.#opening.set(key, pending);
    }
    await pending;
  }

  async #evictOverflow(keep: string): Promise<void> {
    if (this.#servers.size <= MAX_PREVIEWS) return;
    const candidates = [...this.#servers.keys()]
      .filter((key) => key !== keep && !this.#opening.has(key) && !this.#lanOpening.has(key))
      .sort((a, b) => (this.#used.get(a) ?? 0) - (this.#used.get(b) ?? 0));
    const excess = this.#servers.size - MAX_PREVIEWS;
    for (const key of candidates.slice(0, excess)) await this.close(key);
  }

  async open(root: string, folder?: string, options: { bridge?: boolean; buildFolder?: string } = {}): Promise<Preview> {
    this.#touch(root);
    if (folder) this.#served.set(root, await realpath(folder).catch(() => folder));
    else this.#served.delete(root);
    const buildRel = await relativeBuildFolder(root, options.buildFolder);
    if (buildRel) this.#buildFolders.set(root, buildRel);
    else this.#buildFolders.delete(root);
    if (options.bridge === false) this.#noBridge.add(root);
    else this.#noBridge.delete(root);
    await this.#ensureServer(root);
    this.#watch(root);
    await this.#openOnLan(root);
    await this.#evictOverflow(root);
    return this.get(root)!;
  }

  /** Serves a read-only static folder (such as an unpacked example game) on its own isolated port. */
  async openStatic(key: string, folder: string): Promise<Preview> {
    this.#touch(key);
    const canonical = await realpath(folder).catch(() => folder);
    this.#static.add(key);
    this.#noBridge.add(key);
    this.#served.set(key, canonical);
    await this.#ensureServer(key);
    await this.#openOnLan(key);
    await this.#evictOverflow(key);
    return this.get(key)!;
  }

  get(root: string): Preview | undefined {
    const known = this.#servers.get(root);
    const lan = this.#lanServers.get(root);
    return known && { url: known.url, root, ...(lan ? { lanUrl: lan.url } : {}), ...(this.#noBridge.has(root) ? { built: true as const } : {}) };
  }

  list(): Preview[] {
    return [...this.#servers.keys()].map((root) => this.get(root)!);
  }

  async close(root: string): Promise<boolean> {
    const opening = this.#opening.get(root);
    if (opening) await opening.catch(() => {});
    const lanOpening = this.#lanOpening.get(root);
    if (lanOpening) await lanOpening.catch(() => {});
    const known = this.#servers.get(root);
    if (!known) return false;
    this.#servers.delete(root);
    this.#used.delete(root);
    this.#served.delete(root);
    this.#buildFolders.delete(root);
    this.#noBridge.delete(root);
    this.#static.delete(root);
    this.#unwatch(root);
    await Promise.all([stop(known), this.#closeOnLan(root)]);
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#servers.keys(), ...this.#opening.keys()].map((root) => this.close(root)));
  }

  #unwatch(root: string): void {
    const watching = this.#watchers.get(root);
    if (!watching) return;
    this.#watchers.delete(root);
    clearTimeout(watching.timer);
    clearTimeout(watching.idleTimer);
    watching.handle.release();
  }

  #armWatchIdle(root: string, state: PreviewWatchState): void {
    if (this.#watchIdleMs <= 0) return;
    const remaining = this.#watchIdleMs - (Date.now() - state.used);
    if (remaining <= 0) {
      this.#unwatch(root);
      return;
    }
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (this.#watchers.get(root) !== state) return;
      state.idleTimer = undefined;
      this.#armWatchIdle(root, state);
    }, remaining);
    state.idleTimer.unref();
  }

  /** Reports the game's files changing, a moment after the last change (an agent writes several at once). */
  #watch(root: string): void {
    const existing = this.#watchers.get(root);
    if (existing) {
      existing.used = Date.now();
      return;
    }
    try {
      const edited = editedSince(root, { filesOnly: true });
      const state: PreviewWatchState = {
        handle: { release: () => {} },
        files: new Set(),
        caches: new Set(),
        design: configuredDesignPathSync(root),
        used: Date.now(),
      };
      const scheduleEmit = () => {
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          state.timer = undefined;
          if (this.#watchers.get(root) !== state) return;
          const inFlight = activeBuild(root);
          if (inFlight) {
            waitForBuild(inFlight);
            return;
          }
          const files = [...state.files].filter((file) => !isBuildWrite(root, file)).sort().slice(0, 20);
          state.files.clear();
          if (files.length) this.#onChange(root, files);
        }, SETTLE_MS);
      };
      const waitForBuild = (inFlight: Promise<void>) => {
        if (state.awaitingBuild === inFlight) return;
        state.awaitingBuild = inFlight;
        void inFlight.then(() => {
          if (this.#watchers.get(root) !== state || state.awaitingBuild !== inFlight) return;
          state.awaitingBuild = undefined;
          const nextBuild = activeBuild(root);
          if (nextBuild) {
            waitForBuild(nextBuild);
            return;
          }
          for (const file of state.files) {
            if (isBuildWrite(root, file)) state.files.delete(file);
          }
          if (state.files.size) scheduleEmit();
        });
      };
      state.handle = this.#registry.acquire(root, {
        onEvent: (event, name) => {
          if (!name) return;
          const normalized = normalizeProjectRelative(name);
          if (!normalized) return;
          if (normalized.toLowerCase() === PROJECT_FILE) {
            state.design = configuredDesignPathSync(root);
            return;
          }
          const buildFolder = this.#buildFolders.get(root);
          if (!isPreviewSourceFile(normalized, { caches: state.caches, design: state.design, buildFolder }) || !edited(event, name)) return;
          const inFlight = activeBuild(root);
          if (inFlight) {
            clearTimeout(state.timer);
            state.timer = undefined;
            state.files.add(normalized);
            waitForBuild(inFlight);
            return;
          }
          if (isBuildWrite(root, normalized)) return;
          state.used = Date.now();
          state.files.add(normalized);
          scheduleEmit();
        },
        onError: () => {
          if (this.#watchers.get(root) === state) this.#unwatch(root);
        },
      });
      this.#watchers.set(root, state);
      this.#armWatchIdle(root, state);
      void editorCaches(root)
        .then((found) => {
          if (this.#watchers.get(root) !== state) return;
          for (const folder of found) state.caches.add(folder);
        })
        .catch(() => {});
    } catch {
      // Not watchable (a network drive): the page's reload button still works.
    }
  }

  async #listen(root: string, address: string, allows?: (request: IncomingMessage) => boolean): Promise<Listening> {
    const handle = (request: IncomingMessage, response: ServerResponse) => {
      if (allows && !allows(request)) {
        response.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
        response.end("This device isn't paired. Run `omg device pair` on the computer.");
        return;
      }
      this.#touch(root);
      this.#onRequest();
      // Web games (static or built via package.json) talk to the page showing them (bridge.ts); plugin builds and examples don't.
      const isStatic = this.#static.has(root);
      if (!isStatic && this.#servers.has(root)) this.#watch(root);
      const bridge = !this.#noBridge.has(root);
      const pathname = (request.url ?? "/").split("?")[0];
      if (bridge && pathname === BRIDGE_PATH) {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        response.end(BRIDGE);
        return;
      }
      const servedRoot = this.#served.get(root) ?? root;
      const manifest = isStatic ? undefined : this.#manifest;
      void serveFile(servedRoot, request.url ?? "/", response, {
        ...(bridge ? { inject: BRIDGE_TAG } : {}),
        ...(manifest ? { manifest: (text: string) => manifest(root, text) } : {}),
        request,
      }).catch(() => response.destroy());
    };
    if (address === "localhost") {
      // `localhost` resolves to both 127.0.0.1 and ::1 on dual-stack hosts, while Node binds only one family.
      // Bind the sibling loopback address on the same port so IPv4- and IPv6-only clients (such as `curl` in Linux
      // containers) both reach `http://localhost:<port>/`. Retry with a fresh port on EADDRINUSE so a busy sibling
      // address never silently routes one family to a different local service.
      let lastCollision: unknown;
      for (let attempt = 0; attempt < MAX_LOCALHOST_BIND_ATTEMPTS; attempt++) {
        const primary = createServer(handle);
        let port: number;
        try {
          port = await listenHttp(primary, "localhost");
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code;
          if (!code || !UNSUPPORTED_FAMILY_CODES.has(code)) throw cause;
          const fallback = createServer(handle);
          port = await listenHttp(fallback, "127.0.0.1");
          return { servers: [fallback], url: `http://${formatHost("127.0.0.1", port)}/` };
        }
        const bound = (primary.address() as AddressInfo | null)?.address;
        const sibling = bound === "127.0.0.1" ? "::1" : bound === "::1" ? "127.0.0.1" : undefined;
        if (!sibling) return { servers: [primary], url: `http://${formatHost("localhost", port)}/` };
        const companion = createServer(handle);
        try {
          await listenHttp(companion, sibling, port);
          return { servers: [primary, companion], url: `http://${formatHost("localhost", port)}/` };
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code;
          if (code && UNSUPPORTED_FAMILY_CODES.has(code)) {
            return { servers: [primary], url: `http://${formatHost("localhost", port)}/` };
          }
          await stop({ servers: [primary], url: "" });
          if (code === "EADDRINUSE" || code === "EACCES") {
            lastCollision = cause;
            continue;
          }
          throw cause;
        }
      }
      throw lastCollision;
    }
    const server = createServer(handle);
    const port = await listenHttp(server, address);
    return { servers: [server], url: `http://${formatHost(address, port)}/` };
  }

  /** On the network, only paired devices, and only at this address (not another name resolving here). */
  async #openOnLan(root: string): Promise<void> {
    const lan = this.#lan;
    const address = lan?.address();
    if (!lan || !address || this.#lanServers.has(root)) return;
    let pending = this.#lanOpening.get(root);
    if (!pending) {
      pending = (async () => {
        let host = "";
        const listening = await this.#listen(root, address, (request) => request.headers.host === host && lan.allows(request));
        host = new URL(listening.url).host;
        if (!this.#servers.has(root) || this.#lan?.address() !== address) {
          await stop(listening);
          return;
        }
        this.#lanServers.set(root, listening);
      })().finally(() => this.#lanOpening.delete(root));
      this.#lanOpening.set(root, pending);
    }
    await pending;
  }

  async #closeOnLan(root: string): Promise<void> {
    const listening = this.#lanServers.get(root);
    this.#lanServers.delete(root);
    if (listening) await stop(listening);
  }

  async #followLan(): Promise<void> {
    await Promise.all([...this.#lanServers.keys()].map((root) => this.#closeOnLan(root)));
    if (this.#lan?.address()) await Promise.all([...this.#servers.keys()].map((root) => this.#openOnLan(root).catch(() => {})));
  }
}

const MAX_LOCALHOST_BIND_ATTEMPTS = 8;
const UNSUPPORTED_FAMILY_CODES = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "ENOTFOUND"]);

function stop({ servers }: Listening): Promise<void> {
  return Promise.all(
    servers.map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  ).then(() => {});
}

export function previewModule(): EngineModule {
  return ({ home, catalog, config, activity, lan, publish, subscribe, route, check, onRelease, log, plugins, ask }) => {
    // omg doctor: headless playtests need a Chromium; the desktop shell and web UI still work without one.
    check(() => {
      const found = findBrowser();
      if (!found) return [{ name: "Playtests", status: "warn", detail: "no Chromium-based browser, so omg play can't run", fix: BROWSER_HELP, code: "playtests.none" }];
      if (!existsSync(found.path)) return [{ name: "Playtests", status: "warn", detail: `OMG_BROWSER is ${found.path}, which isn't there`, fix: "Point OMG_BROWSER at a Chrome or Chromium, or unset it.", code: "playtests.missing", values: { path: found.path } }];
      return [{ name: "Playtests", status: "ok", detail: `the browser at ${found.path}`, code: "playtests.ok", values: { path: found.path } }];
    });
    const gameService = new LocalGameService();
    // A game with the SDK saves, signs in and ranks on this computer's game service before it is shared.
    const manifest = async (root: string, text: string) => {
      if (!(await hasSdk(root))) return undefined;
      try {
        return await previewManifest(text, await gameService.url(), localGameId(root), (config) => gameService.register(config));
      } catch (cause) {
        // The game gets its manifest as it is; init() then says what's missing.
        log(`The game service couldn't serve ${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
        throw cause;
      }
    };
    const previews = new Previews(
      activity,
      lan,
      (project, files) => publish("preview.changed", { project, files } satisfies PreviewChangedEvent),
      manifest,
    );
    const sessions = new PlaySessionManager({
      publishSession: (event) => publish("playtest.session", event),
      publishOp: (event) => publish("playtest.op", event),
      publishThought: (event) => publish("playtest.thought", event),
      activity,
    });
    const appConsent = new PlaytestAppConsentStore(home);
    const nativeDriver = new NativeWindowDriver();
    subscribe((event) => {
      if (event.type !== "chat.status") return;
      const status = event.data as ChatStatusEvent;
      if (status.status === "waiting" && status.project) {
        void sessions.pauseProject(status.project, "Paused while waiting for confirmation in chat.");
      }
    });
    route("play-stream", async (url, response) => {
      const id = url.searchParams.get("session")?.trim();
      const session = id ? sessions.getById(id) : undefined;
      if (!session || session.stopped) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("No active playtest session");
        return;
      }
      session.attachStream(response);
    });
    // A project being renamed: its preview and any live playtest stop, and start again at the new folder when asked.
    onRelease(async (root) => {
      clearBuildState(root);
      await sessions.stopProject(root, "Project folder changed.");
      await previews.close(root);
      return undefined;
    });
    catalog.register(
      defineEntry({
        name: "example_play",
        command: ["example", "play"],
        summary: "Serve a finished example game to try before starting a project from it",
        description: "Downloads the example's playable files the first time (verified by SHA-256) and serves them on a local address so you can play it without creating a project. `omg examples` lists the available ids.",
        risk: "read",
        scope: "global",
        positional: ["id"],
        input: Type.Object({
          id: Type.String({ minLength: 1, description: "An example id from `omg examples`" }),
        }),
        async run(input, context) {
          const source = config.get("examples.url").value ?? DEFAULT_EXAMPLES_URL;
          const catalogExamples = exampleCatalog(source).examples;
          const example = catalogExamples.find((candidate) => candidate.id === input.id);
          if (!example) throw new EngineError("not_found", `There is no example ${input.id}; there are ${catalogExamples.map((candidate) => candidate.id).join(", ")}.`, { next: "omg examples" });
          const folder = await exampleFolder(home, source, example.id, example.build ? "play" : "files", (message) => context.progress(message));
          const preview = await previews.openStatic(`example:${example.id}`, folder);
          return {
            text: preview.url,
            data: { id: example.id, name: example.name, description: example.description, url: preview.url, ...(preview.lanUrl ? { lanUrl: preview.lanUrl } : {}) },
          };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "preview",
        command: ["preview"],
        summary: "Serve this project's folder and print its address",
        description:
          "Serves the project (the nearest folder with ohmygame.json, or this folder) on this computer, so a browser or `omg play` can open the game; a game a plugin builds (Godot) is built first when it changed, and its build is served. Running it again gives the same address; files are read fresh on every request. Previews stop with the engine.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          stop: Type.Optional(Type.Boolean({ description: "Stop this project's preview instead" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.stop) {
            const stopped = await previews.close(root);
            return { text: stopped ? `Stopped the preview of ${root}.` : "No preview was running for this project.", data: { stopped, root } };
          }
          const build = await ensurePlayable(home, catalog, root, context, { plugins: plugins.snapshot() });
          const servedFolder = await servedFolderOf(root, build);
          const preview = await previews.open(root, servedFolder, { bridge: !build?.plugin, ...(build ? { buildFolder: build.folder } : {}) });
          const servedRelative = servedFolder ? relativePath(root, servedFolder) : "";
          const served = servedRelative && servedRelative !== "." && !servedRelative.startsWith("..") ? servedRelative : undefined;
          // No page to open yet (an assets project, a game not made yet): a page says so instead of showing Not found.
          const page = existsSync(path.join(servedFolder ?? root, "index.html"));
          if (page) return { text: preview.url, data: { ...preview, ...(served ? { served } : {}), page } };
          // A TapTap Maker project (UrhoX and Lua) never gets one: it runs in Maker Runtime's window, from its plugin.
          if (existsSync(path.join(root, ".maker-mcp", "config.json")))
            return {
              text: `${preview.url} (a TapTap Maker game, which runs in Maker Runtime's window: ${catalog.get("taptap_maker_preview") ? "omg taptap-maker preview start" : "add the TapTap Maker plugin (omg plugin add taptap-maker) to run it"})`,
              data: { ...preview, ...(served ? { served } : {}), page, kind: "taptap-maker" },
            };
          return { text: `${preview.url} (there is no index.html yet)`, data: { ...preview, ...(served ? { served } : {}), page } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "play",
        command: ["play"],
        summary: "Playtest the game in a headless browser: act like a player, get screenshots and errors",
        description: `Opens the project's preview in headless Chromium (or WebKit with --engine webkit to check Safari/iOS/macOS desktop issues), runs the steps in order, and reports screenshots (the last one is taken at the end), page errors, console errors and warnings, failed loads, and what the game exposes as window.__OHMYGAME_PLAYTEST__ (a function, or an object with snapshot()). Look at the screenshots. ${STEP_HELP} ${PLAYERS_HELP} The SDK's room client then reports each page's room, and the report says whether they agree.`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          step: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 100, description: 'One step, e.g. "press Enter" or "hold Space+ArrowLeft 1500"; repeat in order' })),
          path: Type.String({ default: "/", description: "The page to open, relative to the project" }),
          width: Type.Integer({ minimum: 150, maximum: 3840, default: 960, description: "Viewport width in pixels" }),
          height: Type.Integer({ minimum: 150, maximum: 3840, default: 640, description: "Viewport height in pixels" }),
          settle: Type.Integer({ minimum: 0, maximum: 30_000, default: 1000, description: "Milliseconds to let the game start before the first step" }),
          engine: Type.Union([Type.Literal("chromium"), Type.Literal("webkit")], { default: "chromium", description: "Browser engine: chromium (default) or webkit (for Safari/iOS/macOS desktop checks)" }),
          record: Type.Boolean({ default: false, description: "Also record the playtest as a WebM video (with game audio by default; the first minute)" }),
          audio: Type.Boolean({ default: true, description: "Capture game audio with --record (use --no-audio for silent video)" }),
          players: Type.Integer({ minimum: 1, maximum: MAX_PLAYERS, default: 1, description: "Players, each in a browser of their own, for multiplayer games" }),
        }),
        async run(input, context) {
          if (input.width * input.height > 3840 * 2160) {
            throw new EngineError("invalid_input", `Viewport ${input.width}×${input.height} exceeds the 4K pixel budget (3840×2160).`);
          }
          const steps = parseSteps(input.step ?? [], input.players);
          const root = await projectRoot(context.cwd ?? process.cwd());
          const target = await resolvePreviewTarget(root, input.path, context);
          const report = await play({
            url: target.href,
            root,
            steps,
            width: input.width,
            height: input.height,
            settleMs: input.settle,
            engine: input.engine,
            record: input.record,
            audio: input.audio,
            players: input.players,
            signal: context.signal,
            progress: (message) => context.progress(message),
          });
          const text = [
            // The first line says whether it got through, and with page errors: a chat shows it as the step's result.
            `Played ${report.title ? `"${report.title}"` : target.href}${report.engine === "webkit" ? " in WebKit" : ""}${input.players > 1 ? ` as ${input.players} players` : ""} ${report.stoppedAt ? `but stopped at ${/^step \d+ of \d+/.exec(report.stoppedAt)?.[0]}` : `with ${steps.length} step${steps.length === 1 ? "" : "s"}`}; ${report.screenshots.length} screenshot${report.screenshots.length === 1 ? "" : "s"}${report.errors.length ? `, ${report.errors.length} page error${report.errors.length === 1 ? "" : "s"}` : ""}.`,
            ...describeReport(report),
          ].join("\n");
          return { text, data: { url: target.href, ...report }, files: [...report.screenshots, ...(report.video ? [report.video] : [])] };
        },
      }),
    );
    const resolvePreviewTarget = async (root: string, rawPath: string, context: Parameters<Parameters<typeof defineEntry>[0]["run"]>[1]) => {
      const trimmed = rawPath.trim();
      if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
        throw new EngineError("invalid_input", "path must be relative to the project preview, not an external URL.");
      }
      const build = await ensurePlayable(home, catalog, root, context, { plugins: plugins.snapshot() });
      const servedFolder = await servedFolderOf(root, build);
      const preview = await previews.open(root, servedFolder, { bridge: !build?.plugin, ...(build ? { buildFolder: build.folder } : {}) });
      const base = new URL(preview.url);
      const target = new URL(trimmed.replace(/^\/*/, ""), base);
      if (target.origin !== base.origin) {
        throw new EngineError("invalid_input", "path must stay on the project preview origin.");
      }
      return target;
    };
    catalog.register(
      defineEntry({
        name: "playtest_windows",
        command: ["playtest", "windows"],
        summary: "List native OS game windows available for live playtesting and check OS permissions",
        description:
          "Lists visible native desktop windows (Godot, Unity, TapTap Maker, standalone executables) together with their stable app identity (Bundle ID / executable path), current per-app consent status, and OS Screen Recording / Accessibility permissions.",
        risk: "read",
        scope: "project",
        localOnly: true,
        input: Type.Object({}),
        async run(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const [permissions, rawWindows] = await Promise.all([nativeDriver.permissions(), nativeDriver.listWindows().catch(() => [])]);
          const windows = rawWindows.map((win) => ({ ...win, consent: appConsent.check(win.appId, root) }));
          const lines = [
            `Native window playtest (${permissions.platform}): ${permissions.available ? `screenRecording=${permissions.screenRecording ? "ok" : "missing"}, accessibility=${permissions.accessibility ? "ok" : "missing"}` : `unavailable (${permissions.detail ?? "no helper"})`}`,
            ...(windows.length
              ? windows.map(
                  (w) => `  ${w.windowId}  [${w.consent}]  ${w.appName} — "${w.title}" (${Math.round(w.bounds.width)}×${Math.round(w.bounds.height)}, ${w.appId})`,
                )
              : ["  No eligible native game windows found."]),
          ];
          return { text: lines.join("\n"), data: { permissions, windows } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_consent",
        command: ["playtest", "consent"],
        summary: "List, allow, deny, or revoke per-app native window playtest permissions",
        description:
          "Manages per-app native window control permissions bound to stable OS identity (Bundle ID on macOS, executable path on Windows/Linux). Revoking or denying an app immediately stops any active playtest session bound to it and releases all held keys.",
        risk: "write",
        scope: "project",
        localOnly: true,
        agents: false,
        input: Type.Object({
          action: Type.Union([Type.Literal("list"), Type.Literal("allow"), Type.Literal("deny"), Type.Literal("revoke")], {
            default: "list",
            description: "What to do with app consent rules",
          }),
          appId: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "Stable app id (e.g. bundle:org.godotengine.godot or exe:...)" })),
          appName: Type.Optional(Type.String({ maxLength: 160, description: "Human-readable app name" })),
          scope: Type.Optional(
            Type.Union([Type.Literal("session"), Type.Literal("project"), Type.Literal("always")], {
              default: "project",
              description: "How long the decision applies",
            }),
          ),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.action === "list") {
            const rules = appConsent.list(root);
            const text = rules.length
              ? rules.map((r) => `${r.decision.toUpperCase()}  ${r.appName} (${r.appId})  [${r.scope}]`).join("\n")
              : "No native window app consent rules yet.";
            return { text, data: { rules } };
          }
          const appId = input.appId?.trim();
          if (!appId) throw new EngineError("invalid_input", `action=${input.action} requires appId.`);
          const scope = input.scope ?? "project";
          if (input.action === "revoke") {
            const removed = appConsent.revoke(appId, scope === "project" ? root : undefined);
            const stopped = await sessions.revokeApp(appId, scope === "project" ? root : undefined);
            return {
              text: `Revoked native playtest access for ${appId}${stopped ? ` and stopped ${stopped} active session${stopped === 1 ? "" : "s"}` : ""}.`,
              data: { appId, removed, stopped, rules: appConsent.list(root) },
            };
          }
          const entry = appConsent.set({
            appId,
            appName: input.appName?.trim() || appId,
            decision: input.action,
            scope,
            ...(scope !== "always" ? { project: root } : {}),
          });
          const stopped = input.action === "deny" ? await sessions.revokeApp(appId, scope === "project" ? root : undefined) : 0;
          return {
            text: `${input.action === "allow" ? "Allowed" : "Denied"} native playtest access for ${entry.appName} (${entry.appId}, scope: ${entry.scope})${stopped ? ` and stopped ${stopped} active session${stopped === 1 ? "" : "s"}` : ""}.`,
            data: { rule: entry, stopped, rules: appConsent.list(root) },
          };
        },
      }),
    );
    const playtestStartEntry = defineEntry({
      name: "playtest_start",
      command: ["playtest", "start"],
      summary: "Start a live watchable playtest session on the web preview or a native OS game window",
      description: `Opens the project's web game in a persistent Chromium session — or attaches to a native OS game window via \`--window <windowId>\` (from \`omg playtest windows\`) — streamed live to the Playtest panel with virtual cursor glide, key HUD, live thought narration, and player takeover/nudge controls. Loop \`omg playtest act\` with a short \`thought\` and 1-5 actions per turn, then call \`omg playtest stop\` to save the final report. Use \`--think-pause\` only when an action game needs the clock frozen while you think (off by default).`,
      risk: "write",
      scope: "project",
      input: Type.Object({
        goal: Type.Optional(Type.String({ maxLength: 300, description: "Short description of what you plan to test or explore" })),
        path: Type.String({ default: "/", description: "The page to open, relative to the project (web mode)" }),
        window: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Native OS windowId from `omg playtest windows` (native window mode)" })),
        waitForApp: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 80,
            description: "Pre-arm off-screen staging and attach immediately when a native game app matching this name spawns (e.g. `UrhoX`, `Godot`)",
          }),
        ),
        consent: Type.Optional(
          Type.Union([Type.Literal("session"), Type.Literal("project"), Type.Literal("always")], {
            description: "Grant per-app consent for `--window` when invoked directly by the user (ignored inside chat, which always asks the user via a confirmation card)",
          }),
        ),
        width: Type.Integer({ minimum: 150, maximum: 1920, default: 960, description: "Viewport width in pixels (web mode)" }),
        height: Type.Integer({ minimum: 150, maximum: 1200, default: 640, description: "Viewport height in pixels (web mode)" }),
        settle: Type.Integer({ minimum: 0, maximum: 30_000, default: 800, description: "Milliseconds to let the game boot before the initial observation" }),
        record: Type.Boolean({ default: false, description: "Also record the live playtest as a WebM video (up to 60 seconds, web mode)" }),
        audio: Type.Boolean({ default: true, description: "Capture game audio with --record" }),
        thinkPause: Type.Boolean({ default: false, description: "Pause the game's animation loop while you think between acts (off by default, web mode)" }),
      }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        if (input.window || input.waitForApp) {
          if (context.lan) throw new EngineError("invalid_input", "Native window playtesting is only available on this computer.");
          const transport = nativeDriver.requireTransport();
          let win;
          let alreadyStaged = false;
          if (input.window) {
            win = await nativeDriver.getWindow(input.window);
            if (!win) {
              throw new EngineError("not_found", `Native window "${input.window}" was not found. Run \`omg playtest windows\` to list open windows.`);
            }
          } else {
            const watched = await nativeDriver.watchAndStage(input.waitForApp!, 15_000);
            win = watched.window;
            alreadyStaged = watched.staged;
            if (!win) {
              throw new EngineError("not_found", `Timed out waiting for native app "${input.waitForApp}" to open.`);
            }
          }
          const releaseIfStaged = async () => {
            if (alreadyStaged && win) {
              await transport.request({ cmd: "unstage_offscreen", windowId: win.windowId }, 3_000).catch(() => {});
            }
          };
          const decision = appConsent.check(win.appId, root);
          if (decision === "deny") {
            await releaseIfStaged();
            throw new EngineError("failed", `Native playtest access to "${win.appName}" (${win.appId}) is denied. Update it via \`omg playtest consent\`.`);
          }
          if (decision === "ask") {
            if (context.chat) {
              context.progress(`Waiting for permission to control "${win.appName}" in chat`);
              const approved = await ask({
                chat: context.chat,
                cwd: context.cwd,
                entry: playtestStartEntry.descriptor,
                title: `Allow AI to control "${win.appName}" (${win.title})`,
                detail: `App ID: ${win.appId}\nWindow: ${Math.round(win.bounds.width)}×${Math.round(win.bounds.height)}\nYou can pause, take over, or revoke access at any time.`,
                signal: context.signal,
              });
              if (!approved) {
                await releaseIfStaged();
                throw new EngineError("failed", `The person declined native playtest access to "${win.appName}". Don't retry unless they ask.`);
              }
              appConsent.set({ appId: win.appId, appName: win.appName, decision: "allow", scope: "session", project: root });
            } else if (input.consent) {
              appConsent.set({
                appId: win.appId,
                appName: win.appName,
                decision: "allow",
                scope: input.consent,
                ...(input.consent !== "always" ? { project: root } : {}),
              });
            } else {
              await releaseIfStaged();
              throw new EngineError(
                "failed",
                `Native playtest access to "${win.appName}" (${win.appId}) has not been granted yet. Run \`omg playtest consent --action allow --app-id ${win.appId}\` or pass \`--consent session\`.`,
              );
            }
          }
          const session = await sessions.startWith(root, (hooks, onStopped) =>
            NativeWindowSession.create({ root, window: win, goal: input.goal, alreadyStaged }, transport, hooks, onStopped),
          );
          let observation: PlaySessionObservation;
          try {
            observation = await session.observe({ shot: true });
          } catch (cause) {
            await session.stop().catch(() => {});
            throw cause;
          }
          return {
            text: [
              `Started live native window playtest ${session.id} on "${win.appName}" — ${win.title} (${Math.round(win.bounds.width)}×${Math.round(win.bounds.height)}).`,
              ...describeObservation(observation),
            ].join("\n"),
            data: { ...observation, session: session.summary() },
            ...(observation.screenshot ? { files: [observation.screenshot] } : {}),
          };
        }
        const target = await resolvePreviewTarget(root, input.path, context);
        const session = await sessions.start({
          root,
          url: target.href,
          width: input.width,
          height: input.height,
          settleMs: input.settle,
          goal: input.goal,
          record: input.record,
          audio: input.audio,
          thinkPause: input.thinkPause,
        });
        let observation: PlaySessionObservation;
        try {
          observation = await session.observe({ shot: true });
        } catch (cause) {
          await session.stop().catch(() => {});
          throw cause;
        }
        return {
          text: [`Started live playtest ${session.id} on ${target.href} (${input.width}×${input.height}).`, ...describeObservation(observation)].join("\n"),
          data: { ...observation, session: session.summary() },
          ...(observation.screenshot ? { files: [observation.screenshot] } : {}),
        };
      },
    });
    catalog.register(playtestStartEntry);
    catalog.register(
      defineEntry({
        name: "playtest_act",
        command: ["playtest", "act"],
        summary: "Narrate a short thought and perform the next batch of live playtest actions, returning the new frame",
        description: `Sends a short batch of player actions to the active live playtest session and returns the updated screenshot, delta errors/console logs, game state, and any live nudges from the watching player. Pass \`thought\` with a brief natural-language note of what you see and intend to try next so the player can follow your reasoning live. ${INTERACTIVE_STEP_HELP}`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          step: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 30, description: 'Ordered actions to perform in this burst, e.g. "click @1", "click 480 320", "move_rel 120 0", or "hold right 600"' }),
          thought: Type.Optional(Type.String({ maxLength: 400, description: "Brief live narration of what you see and why you are taking this action" })),
          until: Type.Optional(
            Type.Object(
              {
                maxMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 10_000, description: "Maximum milliseconds to repeat steps (default 3000)" })),
                intervalMs: Type.Optional(Type.Integer({ minimum: 20, maximum: 1_000, description: "Delay between repeated bursts (default 80)" })),
                selectorVisible: Type.Optional(Type.String({ minLength: 1, description: "Stop as soon as this selector becomes visible" })),
                selectorHidden: Type.Optional(Type.String({ minLength: 1, description: "Stop as soon as this selector hides or disappears" })),
                stateChanged: Type.Optional(Type.Boolean({ description: "Stop as soon as window.__OHMYGAME_PLAYTEST__ changes" })),
                textContains: Type.Optional(Type.Object({ selector: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) })),
              },
              { description: "Optional conditional micro-loop: repeat `step` at full speed until a condition matches or maxMs elapses" },
            ),
          ),
          fullElements: Type.Optional(Type.Boolean({ default: false, description: "Return the full numbered element list instead of an incremental diff" })),
          session: Type.Optional(Type.String({ minLength: 1, description: "Session id (defaults to this project's active session)" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const steps = parseInteractiveSteps(input.step);
          const session = sessions.resolve(root, input.session);
          const observation = await session.act({ thought: input.thought, steps, until: input.until, fullElements: input.fullElements });
          return {
            text: describeObservation(observation).join("\n"),
            data: observation,
            ...(observation.screenshot ? { files: [observation.screenshot] } : {}),
          };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_observe",
        command: ["playtest", "observe"],
        summary: "Inspect the current frame, errors, game state, and player nudges of the active live playtest",
        description: "Captures a fresh screenshot and reads new errors, game state, and player nudges without sending any input to the game.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          fullElements: Type.Optional(Type.Boolean({ default: false, description: "Return the full numbered element list instead of an incremental diff" })),
          session: Type.Optional(Type.String({ minLength: 1, description: "Session id (defaults to this project's active session)" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const session = sessions.resolve(root, input.session);
          const observation = await session.observe({ shot: true, fullElements: input.fullElements });
          return {
            text: describeObservation(observation).join("\n"),
            data: observation,
            ...(observation.screenshot ? { files: [observation.screenshot] } : {}),
          };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_control",
        command: ["playtest", "control"],
        summary: "Pause, resume, take over, hand back, nudge, mark a bug, or send human input in a live playtest",
        description: "Controls an active live playtest session: pause/resume AI actions, take over manual keyboard/mouse control, hand control back to the AI, send a live nudge instruction, mark a bug screenshot, or toggle think-pause.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          action: Type.Union([
            Type.Literal("pause"),
            Type.Literal("resume"),
            Type.Literal("takeover"),
            Type.Literal("handback"),
            Type.Literal("nudge"),
            Type.Literal("mark"),
            Type.Literal("think_pause"),
            Type.Literal("input"),
          ]),
          session: Type.Optional(Type.String({ minLength: 1, description: "Session id (defaults to this project's active session)" })),
          text: Type.Optional(Type.String({ maxLength: 500, description: "Message for nudge, mark, pause, or handback" })),
          enabled: Type.Optional(Type.Boolean({ description: "Boolean flag for think_pause" })),
          event: Type.Optional(
            Type.Object({
              kind: Type.Union([
                Type.Literal("click"),
                Type.Literal("drag"),
                Type.Literal("mousedown"),
                Type.Literal("mouseup"),
                Type.Literal("mousemove"),
                Type.Literal("wheel"),
                Type.Literal("keydown"),
                Type.Literal("keyup"),
              ]),
              x: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              y: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              toX: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              toY: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("middle"), Type.Literal("right")])),
              key: Type.Optional(Type.String({ maxLength: 64 })),
              deltaY: Type.Optional(Type.Number()),
              dragging: Type.Optional(Type.Boolean()),
            }),
          ),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const session = sessions.resolve(root, input.session);
          switch (input.action) {
            case "pause": {
              const summary = await session.pause(input.text);
              return { text: `Paused live playtest ${session.id}.`, data: { session: summary } };
            }
            case "resume": {
              const summary = await session.resume();
              return { text: `Resumed live playtest ${session.id}.`, data: { session: summary } };
            }
            case "takeover": {
              const summary = await session.takeover();
              return { text: `Player took control of live playtest ${session.id}.`, data: { session: summary } };
            }
            case "handback": {
              const summary = await session.handback(input.text);
              return { text: `Handed live playtest ${session.id} back to AI.`, data: { session: summary } };
            }
            case "nudge": {
              const summary = session.nudge(input.text ?? "");
              return { text: `Sent nudge to live playtest ${session.id}.`, data: { session: summary } };
            }
            case "mark": {
              const marked = await session.mark(input.text);
              return {
                text: `Marked live playtest ${session.id}: ${input.text?.trim() || "saved screenshot"}.`,
                data: { session: marked.summary, screenshot: marked.screenshot },
                files: [marked.screenshot],
              };
            }
            case "think_pause": {
              const summary = await session.setThinkPause(Boolean(input.enabled));
              return { text: `Think-pause ${summary.thinkPause ? "enabled" : "disabled"} on ${session.id}.`, data: { session: summary } };
            }
            case "input": {
              if (!input.event) throw new EngineError("invalid_input", "action=input requires an event payload.");
              await session.humanInput(input.event);
              return { text: "ok", data: { ok: true } };
            }
          }
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_stop",
        command: ["playtest", "stop"],
        summary: "Stop the active live playtest session and save its full report, screenshots, and timeline",
        description: "Releases all held keys, finishes any recording, saves the playtest report under `.ohmygame/playtest/`, and closes the browser.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          session: Type.Optional(Type.String({ minLength: 1, description: "Session id (defaults to this project's active session)" })),
          note: Type.Optional(Type.String({ maxLength: 400, description: "Optional closing summary note" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const session = sessions.resolve(root, input.session);
          const report = await session.stop(input.note);
          const text = [
            `Finished live playtest ${session.id} (${report.screenshots.length} screenshot${report.screenshots.length === 1 ? "" : "s"}${report.errors.length ? `, ${report.errors.length} page error${report.errors.length === 1 ? "" : "s"}` : ""}).`,
            ...describeReport(report),
          ].join("\n");
          return { text, data: { url: session.url, ...report }, files: [...report.screenshots, ...(report.video ? [report.video] : [])] };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "playtest_list",
        command: ["playtests"],
        summary: "Show this project's recent playtests, newest first",
        description: "The playtests `omg play` kept (the last ten), newest first, each with its screenshots, errors and game state as `omg play` reported them. --limit 1 gives only the latest.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          limit: Type.Integer({ minimum: 1, maximum: 10, default: 10, description: "How many to show" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const playtests = await listPlaytests(root, input.limit);
          const active = sessions.getForProject(root);
          const activeSummary = active && !active.stopped ? active.summary() : undefined;
          const text = playtests.length
            ? playtests
                .map((playtest) =>
                  [
                    `${playtest.at}${playtest.title ? `  "${playtest.title}"` : ""}  ${playtest.screenshots.length} screenshot${playtest.screenshots.length === 1 ? "" : "s"}`,
                    ...(playtest.incomplete ? ["Did not finish."] : describeReport(playtest as PlayReport)),
                    ...(playtest.screenshots.length ? [`Last screenshot: ${playtest.screenshots.at(-1)}`] : []),
                  ].join("\n"),
                )
                .join("\n\n")
            : "No playtests yet. `omg play` runs one.";
          return { text, data: { root, playtests, ...(activeSummary ? { active: activeSummary } : {}) } };
        },
      }),
    );
    return {
      stop: async () => {
        await sessions.stopAll();
        nativeDriver.close();
        await previews.closeAll();
        await gameService.stop();
      },
    };
  };
}

/** Concise text summary of one interactive playtest observation for agents. */
function describeObservation(obs: PlaySessionObservation): string[] {
  const lines = [
    `Status: ${obs.status} · frame: ${obs.width}×${obs.height} · steps: ${obs.stepsExecuted} · errors: ${obs.totalErrors}${obs.thinkPause ? " · think-pause on" : ""}`,
  ];
  if (obs.stoppedAt) lines.push(`Stopped at ${obs.stoppedAt}.`);
  if (obs.nudges.length) {
    lines.push("Player nudges (follow these next):");
    for (const nudge of obs.nudges) lines.push(`  - ${nudge}`);
  }
  if (obs.newErrors.length) {
    lines.push(`New page errors (${obs.newErrors.length}):`);
    for (const err of obs.newErrors) lines.push(`  ${err}`);
  }
  if (obs.newFailedRequests.length) {
    lines.push(`New failed loads (${obs.newFailedRequests.length}):`);
    for (const req of obs.newFailedRequests) lines.push(`  ${req}`);
  }
  if (obs.newConsole.length) {
    lines.push(`New console (${obs.newConsole.length}):`);
    for (const msg of obs.newConsole) lines.push(`  ${msg}`);
  }
  if (obs.untilMatched !== undefined) {
    lines.push(`Micro-loop: ${obs.untilMatched ? "matched condition" : "reached maxMs"} after ${obs.iterations ?? 1} iteration${obs.iterations === 1 ? "" : "s"}.`);
  }
  if (obs.elementsIsDiff) {
    if (obs.elementsDiff.length) {
      lines.push("Element changes (+added, ~changed, -removed; click with `click @id`):");
      for (const line of obs.elementsDiff.slice(0, 14)) lines.push(`  ${line}`);
    } else {
      lines.push("Elements: unchanged.");
    }
  } else if (obs.elementsDiff.length) {
    lines.push("Interactive elements (click with `click @id` or coordinates):");
    for (const line of obs.elementsDiff.slice(0, 14)) lines.push(`  ${line}`);
  }
  if (obs.state !== undefined) lines.push(`Game state: ${clip(JSON.stringify(obs.state) ?? "none")}`);
  if (obs.screenshot) lines.push(`Frame: ${obs.screenshot}`);
  return lines;
}

/** A room's state can be long (a whole board); --json has all of it. */
const clip = (text: string) => (text.length > 1000 ? `${text.slice(0, 1000)}… (--json has all of it)` : text);

/** Errors, where it stopped and the game's state, as lines. */
function describeReport(report: PlayReport): string[] {
  const section = (title: string, lines: string[]) => (lines.length ? [`${title} (${lines.length}):`, ...lines.map((line) => `  ${line}`)] : []);
  const clean = !report.stoppedAt && !report.errors.length && !report.failedRequests.length && !report.console.some(isConsoleError);
  return [
    ...(clean ? ["No errors."] : []),
    ...(report.stoppedAt ? [`Stopped at ${report.stoppedAt}. The last screenshot shows where.`] : []),
    ...section("Page errors", report.errors),
    ...section("Failed loads", report.failedRequests),
    ...section("Console", report.console),
    ...(report.rooms ? [`Rooms: ${report.rooms}`] : []),
    ...(report.state === undefined
      ? []
      : report.players && Array.isArray(report.state)
        ? (report.state as unknown[]).map((state, at) => `Player ${at + 1}'s state: ${clip(JSON.stringify(state) ?? "none")}`)
        : [`Game state: ${clip(JSON.stringify(report.state) ?? "none")}`]),
    ...describeDiagnostics(report),
    ...(report.video ? [describeRecording(report)] : report.noVideo ? [`No recording: ${report.noVideo}.`] : []),
  ];
}

function describeRecording(report: PlayReport): string {
  const base = `Recording: ${report.video}`;
  const audio = report.audio;
  if (!audio) return base;
  if (!audio.captured) return `${base} (no audible audio captured)`;
  const seconds = (audio.activeMs / 1000).toFixed(1);
  return `${base} (audio: ${seconds}s active${audio.peakDb !== undefined ? `, peak ${audio.peakDb} dB` : ""})`;
}

function describeDiagnostics(report: PlayReport): string[] {
  const diagnostics = report.diagnostics;
  if (!diagnostics) return [];
  const lines = [`WebKit: ~${diagnostics.fps} fps${diagnostics.maxStallMs >= 150 ? `, max stall ${diagnostics.maxStallMs} ms` : ""}`];
  if (diagnostics.contextLost) lines.push(`WebGL context lost: ${diagnostics.contextLost}`);
  if (diagnostics.missingExtensions?.length) lines.push(`Missing WebGL extensions: ${diagnostics.missingExtensions.join(", ")}`);
  if (diagnostics.unsupportedMedia?.length) lines.push(`Unsupported media types: ${diagnostics.unsupportedMedia.join(", ")}`);
  const c2d = diagnostics.canvas2d;
  if (c2d) {
    const notes: string[] = [];
    if (c2d.filter) notes.push("ctx.filter used (ignored in WebKit)");
    if ((c2d.radial ?? 0) >= 50) notes.push(`${c2d.radial} radial gradients`);
    if ((c2d.shadow ?? 0) >= 50) notes.push(`${c2d.shadow} shadowBlur calls`);
    if (notes.length) lines.push(`Canvas 2D hotspots: ${notes.join(", ")}`);
  }
  return lines;
}
