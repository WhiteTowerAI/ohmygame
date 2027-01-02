// Previews: the engine serves a project's folder on localhost (isolated from the engine's 127.0.0.1 session cookie) so a browser,
// `omg play` or a phone (later) can open the game. One server per project. A game a plugin builds for the web
// (project/web.ts) is served from its build, made first when the project changed.
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Type } from "typebox";
import type { PreviewChangedEvent } from "@omg/protocol";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { serveFile } from "../core/files.ts";
import { listenHttp } from "../core/listen.ts";
import { isWithinPath, relativePath, samePath } from "../core/relative.ts";
import { formatHost, type LanAccess } from "../lan/module.ts";
import type { EngineModule } from "../core/module.ts";
import { editedSince } from "../core/watch.ts";
import { BROWSER_HELP, findBrowser } from "./browser.ts";
import { hasSdk, LocalGameService, localGameId, previewManifest } from "./game-service.ts";
import { editorCaches, isPreviewSourceFile } from "../project/contents.ts";
import { DEFAULT_EXAMPLES_URL, exampleCatalog, exampleFolder } from "../project/examples.ts";
import { projectRoot } from "../project/module.ts";
import { chosenPlugin, chosenSkill, configuredDesignPathSync, normalizeProjectRelative, PROJECT_FILE } from "../project/paths.ts";
import { DEFAULT_WATCH_IDLE_MS, type RootWatchHandle, type RootWatchRegistry, sharedWatch } from "../project/watch.ts";
import { activeBuild, clearBuildState, ensurePlayable, isBuildWrite, relativeBuildFolder } from "../project/web.ts";
import { isConsoleError, listPlaytests, MAX_PLAYERS, parseSteps, play, PLAYERS_HELP, type PlayReport, STEP_HELP } from "./play.ts";
import { BRIDGE, BRIDGE_PATH, BRIDGE_TAG } from "./bridge.ts";

/** Resolves the folder served for `preview` and `playtest`: plugin build, else a Skill or Plugin Studio's `sandbox/` when playable, else the project root. */
async function servedFolderOf(root: string, build: { folder: string } | undefined): Promise<string | undefined> {
  if (build) return build.folder;
  if (!(await chosenSkill(root)) && !(await chosenPlugin(root))) return undefined;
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
/** Independent cap on static HTML document preview servers so opening reports never evicts active game previews. */
const MAX_DOCUMENT_PREVIEWS = 8;

const DOCUMENT_BLOCKED_EXTENSIONS = /\.(?:pem|key|p12|pfx|kdbx|netrc)$/i;

/** Whether a lowercased canonical relative path (split into segments) may be served by a static HTML document preview. */
export function isAllowedDocumentAsset(parts: readonly string[], isProjectRoot = false): boolean {
  if (!parts.length) return false;
  for (const segment of parts) {
    if (!segment || segment.startsWith(".") || segment === "node_modules") return false;
  }
  const file = parts[parts.length - 1]!;
  if (isProjectRoot && parts.length === 1 && file === PROJECT_FILE) return false;
  if (DOCUMENT_BLOCKED_EXTENSIONS.test(file)) return false;
  return true;
}

function documentPreviewKey(canonicalRoot: string, relFile: string): string {
  const normalized = process.platform === "win32" ? `${canonicalRoot.toLowerCase()}\0${relFile.toLowerCase()}` : `${canonicalRoot}\0${relFile}`;
  return `doc:${normalized}`;
}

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
  /** Keys served as static read-only previews (example games and HTML documents): no bridge, no SDK manifest, no watcher. */
  readonly #static = new Set<string>();
  /** Keys kept strictly on local loopback (never exposed on LAN, even when LAN pairing toggles). */
  readonly #localOnly = new Set<string>();
  /** Static HTML document preview metadata (`doc:...` keys): owning canonical project root and per-request allow filter. */
  readonly #documents = new Map<string, { ownerRoot: string; allow: (parts: readonly string[]) => boolean }>();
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

  async #ensureServer(key: string, hadServer: boolean): Promise<void> {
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
    try {
      await pending;
    } catch (cause) {
      if (!hadServer && !this.#servers.has(key)) this.#dropMetadata(key);
      throw cause;
    }
  }

  async #evictOverflow(keep: string): Promise<void> {
    // Enforce independent caps for document previews and game/example previews so opening HTML documents can never evict an active game.
    const evictPool = async (keys: string[], limit: number) => {
      if (keys.length <= limit) return;
      const candidates = keys
        .filter((key) => key !== keep && !this.#opening.has(key) && !this.#lanOpening.has(key))
        .sort((a, b) => (this.#used.get(a) ?? 0) - (this.#used.get(b) ?? 0));
      for (const key of candidates.slice(0, keys.length - limit)) await this.close(key);
    };
    const all = [...this.#servers.keys()];
    await evictPool(all.filter((key) => this.#documents.has(key)), MAX_DOCUMENT_PREVIEWS);
    await evictPool(all.filter((key) => !this.#documents.has(key)), MAX_PREVIEWS);
  }

  #dropMetadata(key: string): void {
    this.#used.delete(key);
    this.#served.delete(key);
    this.#buildFolders.delete(key);
    this.#noBridge.delete(key);
    this.#static.delete(key);
    this.#localOnly.delete(key);
    this.#documents.delete(key);
  }

  async open(root: string, folder?: string, options: { bridge?: boolean; buildFolder?: string } = {}): Promise<Preview> {
    const hadServer = this.#servers.has(root);
    this.#touch(root);
    if (folder) this.#served.set(root, await realpath(folder).catch(() => folder));
    else this.#served.delete(root);
    const buildRel = await relativeBuildFolder(root, options.buildFolder);
    if (buildRel) this.#buildFolders.set(root, buildRel);
    else this.#buildFolders.delete(root);
    if (options.bridge === false) this.#noBridge.add(root);
    else this.#noBridge.delete(root);
    await this.#ensureServer(root, hadServer);
    this.#watch(root);
    await this.#openOnLan(root);
    await this.#evictOverflow(root);
    return this.get(root)!;
  }

  /** Serves a read-only static folder (such as an unpacked example game) on its own isolated port. */
  async openStatic(key: string, folder: string): Promise<Preview> {
    const hadServer = this.#servers.has(key);
    this.#touch(key);
    const canonical = await realpath(folder).catch(() => folder);
    this.#static.add(key);
    this.#noBridge.add(key);
    this.#served.set(key, canonical);
    await this.#ensureServer(key, hadServer);
    await this.#openOnLan(key);
    await this.#evictOverflow(key);
    return this.get(key)!;
  }

  /** Serves an individual project HTML document on its own local-only isolated port without bridge injection or builds. */
  async openDocument(root: string, relFile: string, folder: string, isProjectRoot: boolean): Promise<{ url: string; root: string; file: string }> {
    const canonicalRoot = await realpath(root).catch(() => path.resolve(root));
    const key = documentPreviewKey(canonicalRoot, relFile);
    const hadServer = this.#servers.has(key);
    this.#touch(key);
    const canonicalFolder = await realpath(folder).catch(() => folder);
    this.#static.add(key);
    this.#noBridge.add(key);
    this.#localOnly.add(key);
    this.#documents.set(key, {
      ownerRoot: process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot,
      allow: (parts) => isAllowedDocumentAsset(parts, isProjectRoot),
    });
    this.#served.set(key, canonicalFolder);
    await this.#ensureServer(key, hadServer);
    await this.#evictOverflow(key);
    const entryName = relFile.includes("/") ? relFile.slice(relFile.lastIndexOf("/") + 1) : relFile;
    const base = this.get(key)!.url;
    return { url: `${base}${encodeURIComponent(entryName)}`, root, file: relFile };
  }

  async closeDocument(root: string, relFile: string): Promise<boolean> {
    const canonicalRoot = await realpath(root).catch(() => path.resolve(root));
    return this.close(documentPreviewKey(canonicalRoot, relFile));
  }

  async closeProjectDocuments(root: string): Promise<void> {
    const canonicalRoot = await realpath(root).catch(() => path.resolve(root));
    const owner = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    const keys = [...this.#documents.entries()].filter(([, meta]) => meta.ownerRoot === owner).map(([key]) => key);
    await Promise.all(keys.map((key) => this.close(key)));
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
    this.#dropMetadata(root);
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
      const allow = this.#documents.get(root)?.allow;
      void serveFile(servedRoot, request.url ?? "/", response, {
        ...(bridge ? { inject: BRIDGE_TAG } : {}),
        ...(manifest ? { manifest: (text: string) => manifest(root, text) } : {}),
        ...(allow ? { allow } : {}),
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
    if (this.#localOnly.has(root)) return;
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
  return ({ home, catalog, config, activity, lan, publish, check, onRelease, log, plugins }) => {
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
    // A project being renamed: its preview and document previews stop, and start again at the new folder when asked.
    onRelease(async (root) => {
      clearBuildState(root);
      await Promise.all([previews.close(root), previews.closeProjectDocuments(root)]);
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
        summary: "Serve this project's folder or a standalone HTML file and print its address",
        description:
          "Serves the project (the nearest folder with ohmygame.json, or this folder) on this computer, so a browser or `omg play` can open the game; a game a plugin builds (Godot) is built first when it changed, and its build is served. Pass --file <path> to preview an individual project HTML file on its own clean, local-only isolated port without running a build or disturbing the game preview. Running it again gives the same address; files are read fresh on every request. Previews stop with the engine.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          file: Type.Optional(Type.String({ minLength: 1, description: "A project-relative HTML file to preview on its own isolated port" })),
          stop: Type.Optional(Type.Boolean({ description: "Stop this project's preview (or the --file document preview) instead" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.file !== undefined) {
            const rawFile = input.file.trim().replaceAll("\\", "/");
            if (!rawFile || rawFile.includes("\0")) {
              throw new EngineError("invalid_input", `${input.file} isn't a valid project HTML path.`);
            }
            const realRoot = await realpath(root).catch(() => path.resolve(root));
            const normalized = normalizeProjectRelative(rawFile);
            if (!normalized || !/\.html?$/i.test(normalized)) {
              throw new EngineError("invalid_input", `${input.file} must be a project-relative .html or .htm file.`);
            }
            const candidate = path.resolve(realRoot, normalized);
            if (!isWithinPath(realRoot, candidate)) {
              throw new EngineError("invalid_input", `${input.file} isn't inside the project.`);
            }
            if (!isAllowedDocumentAsset(normalized.toLowerCase().split("/"), !normalized.includes("/"))) {
              throw new EngineError("invalid_input", `${normalized} cannot be served as a document preview.`);
            }
            if (input.stop) {
              const realStop = await realpath(candidate).catch(() => undefined);
              const stopRel = realStop && isWithinPath(realRoot, realStop) ? (normalizeProjectRelative(relativePath(realRoot, realStop)) ?? normalized) : normalized;
              const stopped = (await previews.closeDocument(root, stopRel)) || (stopRel !== normalized && (await previews.closeDocument(root, normalized)));
              return { text: stopped ? `Stopped the preview of ${stopRel}.` : `No preview was running for ${stopRel}.`, data: { kind: "document", stopped, root, file: stopRel } };
            }
            const realFile = await realpath(candidate).catch(() => undefined);
            if (!realFile) throw new EngineError("not_found", `There is no ${normalized} in the project.`);
            if (!isWithinPath(realRoot, realFile)) {
              throw new EngineError("invalid_input", `${normalized} leads outside the project.`);
            }
            const info = await stat(realFile).catch(() => undefined);
            if (!info?.isFile()) throw new EngineError("invalid_input", `${normalized} is not a file.`);
            const relFile = normalizeProjectRelative(relativePath(realRoot, realFile));
            if (!relFile || !/\.html?$/i.test(relFile) || !isAllowedDocumentAsset(relFile.toLowerCase().split("/"), !relFile.includes("/"))) {
              throw new EngineError("invalid_input", `${normalized} cannot be served as a document preview.`);
            }
            const serveFolder = path.dirname(realFile);
            const isProjectRoot = samePath(serveFolder, realRoot);
            const doc = await previews.openDocument(root, relFile, serveFolder, isProjectRoot);
            return { text: doc.url, data: { kind: "document", root, file: doc.file, url: doc.url } };
          }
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
          const trimmed = input.path.trim();
          if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
            throw new EngineError("invalid_input", "path must be relative to the project preview, not an external URL.");
          }
          const steps = parseSteps(input.step ?? [], input.players);
          const root = await projectRoot(context.cwd ?? process.cwd());
          const build = await ensurePlayable(home, catalog, root, context, { plugins: plugins.snapshot() });
          const servedFolder = await servedFolderOf(root, build);
          const preview = await previews.open(root, servedFolder, { bridge: !build?.plugin, ...(build ? { buildFolder: build.folder } : {}) });
          const base = new URL(preview.url);
          const target = new URL(trimmed.replace(/^\/*/, ""), base);
          if (target.origin !== base.origin) {
            throw new EngineError("invalid_input", "path must stay on the project preview origin.");
          }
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
    catalog.register(
      defineEntry({
        name: "playtest_list",
        command: ["playtests"],
        summary: "Show this project's recent playtests, newest first",
        description: "The playtests `omg play` kept (the last ten), newest first, each with its screenshots, errors and game state as `omg play` reported them. --recorded keeps only runs with an actual recording.webm (for comparing takes). --limit 1 gives only the latest.",
        risk: "read",
        scope: "project",
        input: Type.Object({
          limit: Type.Integer({ minimum: 1, maximum: 10, default: 10, description: "How many to show" }),
          recorded: Type.Optional(Type.Boolean({ description: "Only runs with a recorded video (recording.webm)" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const playtests = await listPlaytests(root, input.limit, input.recorded);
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
            : input.recorded
              ? "No recorded playtests in the last ten runs. `omg play --record` records one."
              : "No playtests yet. `omg play` runs one.";
          return { text, data: { root, playtests } };
        },
      }),
    );
    return {
      stop: async () => {
        await previews.closeAll();
        await gameService.stop();
      },
    };
  };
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
