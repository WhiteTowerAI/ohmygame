// What plugin pages get besides calling entries (docs/plugins.md, Pages):
// - their own files: GET /plugin-files/<secret>/<plugin>/<path> serves the plugin's folder, so a page's scripts,
//   styles, pictures and wasm load by relative address. Its frame is sandboxed with no origin, so it can't send the
//   session's cookie: the secret, new each time the engine starts, is what only OhMyGame's pages are told. Files whose
//   path has a part starting with "." are never served.
// - a store: a few values kept for the plugin (`plugin_store`), in store.json in its own folder (`host.data`), which
//   its entries read too.
// - what they show: a page says what it shows now (`panel_state`), and `panels` lists that for agents, so "the frame I
//   picked in the Pixel FX panel" means something to them without a screenshot. Kept while the engine runs.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { serveFile } from "../core/files.ts";
import type { ModuleContext } from "../core/module.ts";
import { keyedLock, readStoredAsync, refuseUnreadable, writeStoredAsync } from "../core/stored.ts";
import { findProject, projectPlugins } from "../project/paths.ts";
import { type Manifest, wordsIn } from "./manifest.ts";

const FILES_ROUTE = "plugin-files";
const STORE_FILE = "store.json";
const STORE_BYTES = 1024 * 1024;
const STATE_BYTES = 64 * 1024;
const SUMMARY_LENGTH = 500;
/** What `panels` shows of each state; the data has all of it. */
const STATE_SHOWN = 2000;
/** Cap on tracked panel states so crashed/unclosed tabs can't grow memory forever. */
const MAX_PANEL_STATES = 200;

interface PanelState {
  plugin: string;
  page: string;
  /** Which frame: the same page open in two windows says what each shows. */
  instance: string;
  project?: string;
  /** True when owned by a Studio-only dev plugin (kept out of global `openProjectPlugins` and external `panels`). */
  studioOnly?: true;
  summary?: string;
  state?: unknown;
}

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null));

/** Live panel states per engine home, so parallel test engines stay isolated while Skills and chats can inspect open project panels. */
const statesByHome = new Map<string, Map<string, PanelState>>();

/** Unique plugin names that currently have at least one open global panel in `project` under `home`. */
export function openProjectPlugins(home: string, project: string): string[] {
  const states = statesByHome.get(path.resolve(home));
  if (!states) return [];
  const names = new Set<string>();
  for (const state of states.values()) if (!state.studioOnly && state.project === project) names.add(state.plugin);
  return [...names].sort();
}

export function pluginPages(options: {
  home: string;
  /** The loaded plugin's manifest and folder, or undefined. */
  plugin(name: string): { manifest: Manifest; folder: string; studioOnly?: boolean } | undefined;
  /** Resolves & enforces ownership (and lazily wakes Studio-only plugins) for caller-scoped entry calls (`plugin_store`, `panel_state`, `panels`). */
  resolvePlugin?(name: string, cwd: string | undefined): Promise<{ manifest: Manifest; folder: string; studioOnly?: boolean } | undefined>;
  dataOf(name: string): string;
  files: ModuleContext["files"];
  publish: ModuleContext["publish"];
}): { base(plugin: string, file: string): string; rotateToken(plugin: string): void; clearPlugin(plugin: string): void; clearProject(project: string): void; stop(): void; entries: Entry[] } {
  /** Per-plugin random capability tokens, revoked immediately when a plugin unloads or reloads. */
  const tokens = new Map<string, string>();
  const tokenOf = (plugin: string): string => {
    let token = tokens.get(plugin);
    if (!token) {
      token = randomBytes(16).toString("hex");
      tokens.set(plugin, token);
    }
    return token;
  };
  const validToken = (plugin: string, given: string | undefined): boolean => {
    const expected = tokens.get(plugin);
    if (!expected || !given || expected.length !== given.length) return false;
    return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(given, "utf8"));
  };
  options.files(FILES_ROUTE, async (url, response, request) => {
    const [, , given, plugin, ...rest] = url.pathname.split("/");
    let pluginName: string | undefined;
    if (plugin) {
      try {
        pluginName = decodeURIComponent(plugin);
      } catch {
        pluginName = undefined;
      }
    }
    const found = pluginName && validToken(pluginName, given) ? options.plugin(pluginName) : undefined;
    // Each name in the path, an encoded slash or backslash taken as one too.
    const parts = rest.flatMap((part) => {
      try {
        return decodeURIComponent(part).split(/[\\/]/);
      } catch {
        return ["."];
      }
    });
    if (!found || !parts.length || parts.some((part) => !part || part.startsWith("."))) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
      response.end("Not found");
      return;
    }
    const root = await realpath(found.folder).catch(() => found.folder);
    // Any page may load them (its frame has no origin): module scripts and fetch need it said.
    // Sandboxed CSP prevents direct navigation to a plugin HTML/SVG from running script on the engine's origin.
    await serveFile(root, `/${rest.join("/")}`, response, {
      headers: {
        "access-control-allow-origin": "*",
        "cross-origin-resource-policy": "cross-origin",
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
      },
      request,
    });
  });

  const installed = async (name: string, cwd?: string) => {
    const found = options.resolvePlugin ? await options.resolvePlugin(name, cwd) : options.plugin(name);
    if (!found) throw new EngineError("not_found", `No plugin ${name}`, { next: "omg plugin list" });
    return found;
  };

  const storeFile = (plugin: string) => path.join(options.dataOf(plugin), STORE_FILE);
  const readStore = (plugin: string) => readStoredAsync<Record<string, unknown>>(storeFile(plugin), {}, (value) => value);
  // One write at a time for each plugin, so two pages saving at once both land.
  const inTurn = keyedLock();

  const homeKey = path.resolve(options.home);
  const states = new Map<string, PanelState>();
  statesByHome.set(homeKey, states);
  // The last thing each page said: one still finding its project when the page closes doesn't bring it back.
  const said = new Map<string, number>();
  let saying = 0;
  const keyOf = (state: Pick<PanelState, "plugin" | "page" | "instance">) => `${state.plugin}\0${state.page}\0${state.instance}`;

  const notifyIfChanged = (project: string | undefined, before: string[]) => {
    if (!project) return;
    const after = openProjectPlugins(options.home, project);
    if (before.length !== after.length || before.some((name, index) => name !== after[index])) {
      options.publish("project.plugins", { project, plugins: projectPlugins(project) });
    }
  };

  const clearWhere = (match: (state: PanelState) => boolean) => {
    const touched = new Map<string, string[]>();
    for (const [key, state] of states) {
      if (!match(state)) continue;
      if (state.project && !touched.has(state.project)) touched.set(state.project, openProjectPlugins(options.home, state.project));
      states.delete(key);
      said.delete(key);
    }
    for (const [project, before] of touched) notifyIfChanged(project, before);
  };

  return {
    base: (plugin, file) => {
      const folder = path.posix.dirname(path.posix.normalize(file.split(path.sep).join("/")));
      return `/${FILES_ROUTE}/${tokenOf(plugin)}/${encodeURIComponent(plugin)}/${folder === "." ? "" : `${folder.split("/").map(encodeURIComponent).join("/")}/`}`;
    },
    rotateToken: (plugin) => {
      tokens.delete(plugin);
    },
    clearPlugin: (plugin) => {
      tokens.delete(plugin);
      clearWhere((state) => state.plugin === plugin);
    },
    clearProject: (project) => clearWhere((state) => state.project === project),
    stop: () => {
      tokens.clear();
      if (statesByHome.get(homeKey) === states) statesByHome.delete(homeKey);
      states.clear();
      said.clear();
    },
    entries: [
      defineEntry({
        name: "plugin_store",
        command: ["plugin", "store"],
        agents: false,
        summary: "Read or keep a value in a plugin's store, which its pages keep their settings and drafts in",
        description: `Without a key, lists them all. Kept in ${STORE_FILE} in the plugin's own folder (host.data), which its entries read too; up to ${STORE_BYTES / 1024 / 1024} MB.`,
        risk: "write",
        scope: "global",
        positional: ["plugin", "key"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1 }),
          key: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          value: Type.Optional(Type.Unknown({ description: "Keep this (any JSON) under the key" })),
          remove: Type.Optional(Type.Boolean({ description: "Take the key out" })),
        }),
        run: async (input, context) => {
          await installed(input.plugin, context.cwd);
          if (input.key === undefined) {
            const values = (await readStore(input.plugin)).value;
            return { text: Object.keys(values).length ? Object.keys(values).join("\n") : `${input.plugin} keeps nothing yet.`, data: { values } };
          }
          const key = input.key;
          if (input.value === undefined && !input.remove) {
            const values = (await readStore(input.plugin)).value;
            return { text: key in values ? JSON.stringify(values[key]) : `${input.plugin} keeps nothing under ${key}.`, data: { value: values[key] ?? null } };
          }
          return inTurn(input.plugin, async () => {
            const stored = await readStore(input.plugin);
            refuseUnreadable(stored, storeFile(input.plugin));
            const values = stored.value;
            if (input.remove) delete values[key];
            else values[key] = input.value;
            if (byteLength(values) > STORE_BYTES) throw new EngineError("invalid_input", `${input.plugin}'s store would be larger than ${STORE_BYTES / 1024 / 1024} MB; keep files with host.save instead.`);
            await writeStoredAsync(storeFile(input.plugin), values);
            return { text: input.remove ? `Took ${key} out of ${input.plugin}'s store.` : `Kept ${key} for ${input.plugin}.`, data: { value: input.remove ? null : input.value } };
          });
        },
      }),
      defineEntry({
        name: "panel_state",
        command: ["panel", "state"],
        agents: false,
        summary: "What a plugin's page shows now, as it says, for `panels`",
        description: `The web UI calls it for a page that says what it shows (postMessage { omg: "state" }), and with closed when the page goes. Kept while the engine runs; the state up to ${STATE_BYTES / 1024} KB of JSON.`,
        risk: "read",
        scope: "global",
        input: Type.Object({
          plugin: Type.String({ minLength: 1 }),
          page: Type.String({ minLength: 1 }),
          instance: Type.String({ minLength: 1, maxLength: 100 }),
          summary: Type.Optional(Type.String({ maxLength: SUMMARY_LENGTH })),
          state: Type.Optional(Type.Unknown()),
          opened: Type.Optional(Type.Boolean()),
          closed: Type.Optional(Type.Boolean()),
        }),
        run: async (input, context) => {
          const found = await installed(input.plugin, context.cwd);
          if (!found.manifest.pages?.some((page) => page.id === input.page)) throw new EngineError("not_found", `${input.plugin} has no page ${input.page}`);
          const key = keyOf(input);
          if (input.closed) {
            const turn = ++saying;
            said.set(key, turn);
            const previous = states.get(key)?.project;
            const before = previous ? openProjectPlugins(options.home, previous) : [];
            states.delete(key);
            said.delete(key);
            notifyIfChanged(previous, before);
            return { text: `${input.plugin}'s ${input.page} page is closed.` };
          }
          if (input.opened && states.has(key)) return { text: `${input.plugin}'s ${input.page} page is already open.` };
          const turn = ++saying;
          said.set(key, turn);
          if (byteLength(input.state) > STATE_BYTES) throw new EngineError("invalid_input", `The state is larger than ${STATE_BYTES / 1024} KB of JSON: say less, or say where it is (a file in the project).`);
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          if (said.get(key) !== turn) return { text: `${input.plugin}'s ${input.page} page said something newer.` };
          if (input.opened && states.has(key)) return { text: `${input.plugin}'s ${input.page} page is already open.` };
          const previousProject = states.get(key)?.project;
          const beforePrev = previousProject && previousProject !== project ? openProjectPlugins(options.home, previousProject) : undefined;
          const before = project ? openProjectPlugins(options.home, project) : [];
          // Refresh insertion order so LRU eviction drops the stalest abandoned tab first.
          states.delete(key);
          states.set(key, {
            plugin: input.plugin,
            page: input.page,
            instance: input.instance,
            ...(project ? { project } : {}),
            ...(found.studioOnly ? { studioOnly: true as const } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.state === undefined ? {} : { state: input.state }),
          });
          const evictedProjects = new Map<string, string[]>();
          while (states.size > MAX_PANEL_STATES) {
            const oldest = states.keys().next().value;
            if (!oldest) break;
            const evicted = states.get(oldest);
            if (evicted?.project && !evictedProjects.has(evicted.project)) evictedProjects.set(evicted.project, openProjectPlugins(options.home, evicted.project));
            states.delete(oldest);
            said.delete(oldest);
          }
          if (beforePrev) notifyIfChanged(previousProject, beforePrev);
          notifyIfChanged(project, before);
          for (const [evictedProject, prevOpen] of evictedProjects) notifyIfChanged(evictedProject, prevOpen);
          return { text: `Noted what ${input.plugin}'s ${input.page} page shows.` };
        },
      }),
      defineEntry({
        name: "panels",
        command: ["panels"],
        summary: "What the plugin pages open now show, as each says: what is picked, what is on it",
        description:
          "Read it before acting on something a person points at in a plugin's panel (\"the frame I picked\", \"this layer\"). Lists the pages open in this project and those open outside any project, each with its plugin's words for what it shows and its state as JSON. A page that says nothing is listed without them.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        run: async (_input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const open: PanelState[] = [];
          const resolved = new Map<string, { manifest: Manifest; folder: string; studioOnly?: boolean }>();
          for (const state of states.values()) {
            const info = resolved.get(state.plugin) ?? (options.resolvePlugin ? await options.resolvePlugin(state.plugin, context.cwd) : options.plugin(state.plugin));
            if (!info) continue;
            resolved.set(state.plugin, info);
            // Studio-only panels are visible inside their owning Studio (including its sandbox); regular panels follow project scope.
            if (state.studioOnly || !state.project || state.project === project) open.push(state);
          }
          const titleOf = (state: Pick<PanelState, "plugin" | "page">) => {
            const manifest = resolved.get(state.plugin)!.manifest;
            const page = manifest.pages?.find((each) => each.id === state.page);
            const plugin = manifest.displayName ? wordsIn(manifest.displayName) : state.plugin;
            const title = page?.title ? wordsIn(page.title) : undefined;
            return !title || title.toLowerCase() === plugin.toLowerCase() ? (title ?? plugin) : `${plugin}: ${title}`;
          };
          const lines = open.map((state) => {
            const shown = state.state === undefined ? "" : JSON.stringify(state.state);
            return [
              `${titleOf(state)} (${state.plugin}/${state.page}${state.project ? "" : ", outside projects"})${state.summary ? `: ${state.summary}` : ""}`,
              ...(shown ? [`  state: ${shown.length > STATE_SHOWN ? `${shown.slice(0, STATE_SHOWN)}… (--json has all of it)` : shown}`] : []),
            ].join("\n");
          });
          return { text: lines.length ? lines.join("\n") : "No plugin page is open here, or none says what it shows.", data: { panels: open.map((state) => ({ ...state, title: titleOf(state) })) } };
        },
      }),
    ],
  };
}
