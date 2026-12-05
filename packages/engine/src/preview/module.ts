// Previews: the engine serves a project's folder on 127.0.0.1 so a browser,
// `omg play` or a phone (later) can open the game. One server per project. A game a plugin builds for the web
// (project/web.ts) is served from its build, made first when the project changed.
import { existsSync, type FSWatcher, watch } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Type } from "typebox";
import type { PreviewChangedEvent, PreviewTuningEvent, TuningScalar } from "@omg/protocol";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import { serveFile } from "../files.ts";
import type { LanAccess } from "../lan.ts";
import type { EngineModule } from "../module.ts";
import { BROWSER_HELP, findBrowser } from "./browser.ts";
import { hasSdk, LocalGameService, localGameId, previewManifest } from "./game-service.ts";
import { projectRoot } from "../project/module.ts";
import { ensurePlayable } from "../project/web.ts";
import { listPlaytests, MAX_PLAYERS, parseSteps, play, PLAYERS_HELP, type PlayReport, STEP_HELP } from "./play.ts";
import { BRIDGE, BRIDGE_PATH, BRIDGE_TAG, describeTuning, parseChange, STREAM_PATH, Tuning, TUNING_CONTRACT, TUNING_FILES } from "./tuning.ts";

export interface Preview {
  url: string;
  root: string;
  /** For paired devices, while the engine is on the local network. */
  lanUrl?: string;
  /** Served from a plugin's build (Godot), which can't be tuned while it runs. */
  built?: true;
}

interface Listening {
  server: Server;
  url: string;
}

/** Not the game: the engine's and tools' own folders. A plugin's build lands in .ohmygame, so it can't loop. */
const NOT_THE_GAME = /^(?:\.ohmygame|\.git|\.godot|\.vite|node_modules|dist)(?:[\\/]|$)/;
const SETTLE_MS = 400;

export class Previews {
  readonly #servers = new Map<string, Listening>();
  readonly #lanServers = new Map<string, Listening>();
  /** What each project's preview serves, when not the project's folder. */
  readonly #served = new Map<string, string>();
  readonly #onRequest: () => void;
  readonly #lan: LanAccess | undefined;
  /** Each previewed project's folder, watched so a page showing the game can reload it. */
  readonly #watchers = new Map<string, { watcher: FSWatcher; timer?: NodeJS.Timeout; files: Set<string> }>();
  readonly #onChange: (root: string, files: string[]) => void;
  readonly #tuning: Tuning | undefined;
  /** A game's manifest.json as its preview serves it (game-service.ts), or undefined for as it is. */
  readonly #manifest: ((root: string, text: string) => Promise<string | undefined>) | undefined;

  constructor(
    onRequest: () => void = () => {},
    lan?: LanAccess,
    onChange: (root: string, files: string[]) => void = () => {},
    tuning?: Tuning,
    manifest?: (root: string, text: string) => Promise<string | undefined>,
  ) {
    this.#onRequest = onRequest;
    this.#lan = lan;
    this.#onChange = onChange;
    this.#tuning = tuning;
    this.#manifest = manifest;
    // Previews follow the engine onto the network and off it.
    lan?.onChange(() => void this.#followLan());
  }

  async open(root: string, folder?: string): Promise<Preview> {
    if (folder) this.#served.set(root, folder);
    else this.#served.delete(root);
    if (!this.#servers.has(root)) this.#servers.set(root, await this.#listen(root, "127.0.0.1"));
    this.#watch(root);
    await this.#openOnLan(root);
    return this.get(root)!;
  }

  get(root: string): Preview | undefined {
    const known = this.#servers.get(root);
    const lan = this.#lanServers.get(root);
    return known && { url: known.url, root, ...(lan ? { lanUrl: lan.url } : {}), ...(this.#served.has(root) ? { built: true as const } : {}) };
  }

  list(): Preview[] {
    return [...this.#servers.keys()].map((root) => this.get(root)!);
  }

  async close(root: string): Promise<boolean> {
    const known = this.#servers.get(root);
    if (!known) return false;
    this.#servers.delete(root);
    this.#served.delete(root);
    const watching = this.#watchers.get(root);
    clearTimeout(watching?.timer);
    watching?.watcher.close();
    this.#watchers.delete(root);
    await Promise.all([stop(known), this.#closeOnLan(root)]);
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#servers.keys()].map((root) => this.close(root)));
  }

  /** Reports the game's files changing, a moment after the last change (an agent writes several at once). */
  #watch(root: string): void {
    if (this.#watchers.has(root)) return;
    try {
      const state: { watcher: FSWatcher; timer?: NodeJS.Timeout; files: Set<string> } = { watcher: undefined as unknown as FSWatcher, files: new Set() };
      state.watcher = watch(root, { recursive: true }, (_event, name) => {
        if (!name || NOT_THE_GAME.test(name)) return;
        state.files.add(name.split("\\").join("/"));
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          const files = [...state.files].sort().slice(0, 20);
          state.files.clear();
          this.#onChange(root, files);
        }, SETTLE_MS);
      });
      state.watcher.on("error", () => this.#watchers.delete(root));
      this.#watchers.set(root, state);
    } catch {
      // Not watchable (a network drive): the page's reload button still works.
    }
  }

  async #listen(root: string, address: string, allows?: (request: IncomingMessage) => boolean): Promise<Listening> {
    const server = createServer((request, response) => {
      if (allows && !allows(request)) {
        response.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
        response.end("This device isn't paired. Run `omg pair` on the computer.");
        return;
      }
      this.#onRequest();
      // The game as the project has it can be tuned while it runs (tuning.ts); a plugin's build can't.
      const tuning = this.#served.has(root) ? undefined : this.#tuning;
      const pathname = (request.url ?? "/").split("?")[0];
      if (tuning && pathname === BRIDGE_PATH) {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        response.end(BRIDGE);
        return;
      }
      if (tuning && pathname === STREAM_PATH) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const stop = tuning.listen(root, (values: Record<string, TuningScalar>) => response.write(`data: ${JSON.stringify(values)}\n\n`));
        request.once("close", stop);
        return;
      }
      const manifest = this.#manifest;
      void serveFile(this.#served.get(root) ?? root, request.url ?? "/", response, {
        ...(tuning ? { inject: BRIDGE_TAG } : {}),
        ...(manifest ? { manifest: (text: string) => manifest(root, text) } : {}),
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, address, () => resolve());
    });
    return { server, url: `http://${address}:${(server.address() as AddressInfo).port}/` };
  }

  /** On the network, only paired devices, and only at this address (not another name resolving here). */
  async #openOnLan(root: string): Promise<void> {
    const lan = this.#lan;
    const address = lan?.address();
    if (!lan || !address || this.#lanServers.has(root)) return;
    let host = "";
    const listening = await this.#listen(root, address, (request) => request.headers.host === host && lan.allows(request));
    host = new URL(listening.url).host;
    this.#lanServers.set(root, listening);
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

function stop({ server }: Listening): Promise<void> {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

export function previewModule(): EngineModule {
  return ({ home, catalog, activity, lan, publish, check, onRelease, log }) => {
    // omg doctor: playtests need a Chromium.
    check(() => {
      const found = findBrowser();
      if (!found) return [{ name: "Playtests", status: "fail", detail: "no Chromium-based browser, so omg play can't run", commands: [{ command: BROWSER_HELP }], code: "playtests.none" }];
      if (!existsSync(found.path)) return [{ name: "Playtests", status: "fail", detail: `OMG_BROWSER is ${found.path}, which isn't there`, fix: "Point OMG_BROWSER at a Chrome or Chromium, or unset it.", code: "playtests.missing", values: { path: found.path } }];
      return [{ name: "Playtests", status: "ok", detail: `the browser at ${found.path}`, code: "playtests.ok", values: { path: found.path } }];
    });
    const tuning = new Tuning((project, state) => publish("preview.tuning", { project, state } satisfies PreviewTuningEvent));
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
      (project, files) => {
        if (files.some((file) => TUNING_FILES.includes(file))) tuning.refresh(project);
        publish("preview.changed", { project, files } satisfies PreviewChangedEvent);
      },
      tuning,
      manifest,
    );
    // A project being renamed: its preview stops, and starts again at the new folder when asked.
    onRelease(async (root) => {
      await previews.close(root);
      return undefined;
    });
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
          const build = await ensurePlayable(home, catalog, root, context);
          const preview = await previews.open(root, build?.folder);
          // No page to open yet (an assets project, a game not made yet): a page says so instead of showing Not found.
          const page = existsSync(path.join(build?.folder ?? root, "index.html"));
          if (page) return { text: preview.url, data: { ...preview, page } };
          // A TapTap Maker project (UrhoX and Lua) never gets one: it runs in Maker Runtime's window, from its plugin.
          if (existsSync(path.join(root, ".maker-mcp", "config.json")))
            return {
              text: `${preview.url} (a TapTap Maker game, which runs in Maker Runtime's window: ${catalog.get("taptap_maker_preview") ? "omg taptap-maker preview start" : "add the TapTap Maker plugin (omg plugin add taptap-maker) to run it"})`,
              data: { ...preview, page, kind: "taptap-maker" },
            };
          return { text: `${preview.url} (there is no index.html yet)`, data: { ...preview, page } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "play",
        command: ["play"],
        summary: "Playtest the game in a headless browser: act like a player, get screenshots and errors",
        description: `Opens the project's preview in headless Chromium, runs the steps in order, and reports screenshots (the last one is taken at the end), page errors, console errors and warnings, failed loads, and what the game exposes as window.__OHMYGAME_PLAYTEST__ (a function, or an object with snapshot()). Look at the screenshots. ${STEP_HELP} ${PLAYERS_HELP} The SDK's room client then reports each page's room, and the report says whether they agree.`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          step: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 100, description: 'One step, e.g. "press Enter" or "hold Space+ArrowLeft 1500"; repeat in order' })),
          path: Type.String({ default: "/", description: "The page to open, relative to the project" }),
          width: Type.Integer({ minimum: 200, maximum: 3840, default: 960, description: "Viewport width in pixels" }),
          height: Type.Integer({ minimum: 200, maximum: 2160, default: 640, description: "Viewport height in pixels" }),
          settle: Type.Integer({ minimum: 0, maximum: 30_000, default: 1000, description: "Milliseconds to let the game start before the first step" }),
          record: Type.Boolean({ default: false, description: "Also record the playtest as a WebM video (no sound; the first minute)" }),
          players: Type.Integer({ minimum: 1, maximum: MAX_PLAYERS, default: 1, description: "Players, each in a browser of their own, for multiplayer games" }),
        }),
        async run(input, context) {
          const steps = parseSteps(input.step ?? [], input.players);
          const root = await projectRoot(context.cwd ?? process.cwd());
          const build = await ensurePlayable(home, catalog, root, context);
          const preview = await previews.open(root, build?.folder);
          const report = await play({
            url: new URL(input.path.replace(/^\/*/, ""), preview.url).href,
            root,
            steps,
            width: input.width,
            height: input.height,
            settleMs: input.settle,
            record: input.record,
            players: input.players,
            signal: context.signal,
            progress: (message) => context.progress(message),
          });
          const text = [
            `Played ${report.title ? `"${report.title}"` : preview.url}${input.players > 1 ? ` as ${input.players} players` : ""} with ${steps.length} step${steps.length === 1 ? "" : "s"}; ${report.screenshots.length} screenshot${report.screenshots.length === 1 ? "" : "s"}.`,
            ...describeReport(report),
          ].join("\n");
          return { text, data: { url: preview.url, ...report }, files: [...report.screenshots, ...(report.video ? [report.video] : [])] };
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
          return { text, data: { root, playtests } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "tune",
        command: ["tune"],
        summary: "Show or change the values the running game is tuned with (tuning.json)",
        description: `Lists the game's tuning values (saved, and moved but not saved) and whether the running game listens. \`omg tune player.speed=300 debug=on\` moves values in the running game at once (the preview's pages, not playtests) without saving; \`id=saved\` puts one back; --save writes the moved values to the file, --undo puts the file back as it was before the last save, --revert drops what isn't saved. ${TUNING_CONTRACT}`,
        risk: "write",
        scope: "project",
        positional: ["set"],
        input: Type.Object({
          set: Type.Optional(Type.Array(Type.String({ minLength: 3 }), { maxItems: 100, description: "id=value: a number, on or off, or saved" })),
          save: Type.Boolean({ default: false, description: "Write the moved values to the tuning file" }),
          undo: Type.Boolean({ default: false, description: "Put the tuning file back as it was before the last save" }),
          revert: Type.Boolean({ default: false, description: "Drop the moved values that aren't saved" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if ([input.save, input.undo, input.revert].filter(Boolean).length > 1) throw new EngineError("invalid_input", "Give one of --save, --undo and --revert");
          let state = await tuning.state(root);
          if (input.revert && Object.keys(state.draft).length) state = await tuning.set(root, Object.fromEntries(Object.keys(state.draft).map((id) => [id, null])));
          if (input.set?.length) state = await tuning.set(root, Object.fromEntries(input.set.map(parseChange)));
          let saved: number | undefined;
          if (input.save) ({ state, saved } = await tuning.save(root));
          if (input.undo) state = await tuning.undo(root);
          const done = saved !== undefined ? `Saved ${saved} value${saved === 1 ? "" : "s"} to ${state.file}.\n` : input.undo ? `Put ${state.file} back as it was before the last save.\n` : "";
          return { text: done + describeTuning(state), data: { root, ...(saved !== undefined ? { saved } : {}), ...state } };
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
  const clean = !report.stoppedAt && !report.errors.length && !report.failedRequests.length && !report.console.some((line) => line.startsWith("error"));
  return [
    ...(clean ? ["No errors."] : []),
    ...(report.stoppedAt ? [`Stopped at ${report.stoppedAt}. The last screenshot shows where.`] : []),
    ...section("Page errors", report.errors),
    ...section("Failed loads", report.failedRequests),
    ...section("Console", report.console),
    ...(report.rooms ? [`Rooms: ${report.rooms}`] : []),
    ...(report.state === undefined ? [] : report.players ? (report.state as unknown[]).map((state, at) => `Player ${at + 1}'s state: ${clip(JSON.stringify(state) ?? "none")}`) : [`Game state: ${JSON.stringify(report.state)}`]),
    ...(report.video ? [`Recording: ${report.video}`] : []),
  ];
}
