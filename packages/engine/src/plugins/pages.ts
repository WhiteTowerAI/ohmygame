// What plugin pages get besides calling entries (docs/plugins.zh-CN.md, 页面):
// - their own files: GET /plugin-files/<secret>/<plugin>/<path> serves the plugin's folder, so a page's scripts,
//   styles, pictures and wasm load by relative address. Its frame is sandboxed with no origin, so it can't send the
//   session's cookie: the secret, new each time the engine starts, is what only OhMyGame's pages are told. Files whose
//   path has a part starting with "." are never served.
// - a store: a few values kept for the plugin (`plugin_store`), in store.json in its own folder (`host.data`), which
//   its entries read too.
// - what they show: a page says what it shows now (`panel_state`), and `panels` lists that for agents, so "the frame I
//   picked in the Pixel FX panel" means something to them without a screenshot. Kept while the engine runs.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { serveFile } from "../core/files.ts";
import type { ModuleContext } from "../core/module.ts";
import { findProject } from "../project/paths.ts";
import { type Manifest, wordsIn } from "./manifest.ts";

export const FILES_ROUTE = "plugin-files";
const STORE_FILE = "store.json";
const STORE_BYTES = 1024 * 1024;
const STATE_BYTES = 64 * 1024;
const SUMMARY_LENGTH = 500;
/** What `panels` shows of each state; the data has all of it. */
const STATE_SHOWN = 2000;

interface PanelState {
  plugin: string;
  page: string;
  /** Which frame: the same page open in two windows says what each shows. */
  instance: string;
  project?: string;
  summary?: string;
  state?: unknown;
  at: string;
}

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null));

export function pluginPages(options: {
  home: string;
  /** The loaded plugin's manifest and folder, or undefined. */
  plugin(name: string): { manifest: Manifest; folder: string } | undefined;
  dataOf(name: string): string;
  files: ModuleContext["files"];
}): { base(plugin: string, file: string): string; entries: Entry[] } {
  const secret = randomBytes(16).toString("hex");
  options.files(FILES_ROUTE, async (url, response) => {
    const [, , given, plugin, ...rest] = url.pathname.split("/");
    const found = given === secret && plugin ? options.plugin(decodeURIComponent(plugin)) : undefined;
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
    await serveFile(root, `/${rest.join("/")}`, response, { headers: { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" } });
  });

  const installed = (name: string) => {
    const found = options.plugin(name);
    if (!found) throw new EngineError("not_found", `No plugin ${name}`, { next: "omg plugin list" });
    return found;
  };

  const storeFile = (plugin: string) => path.join(options.dataOf(plugin), STORE_FILE);
  const readStore = async (plugin: string): Promise<Record<string, unknown>> => {
    const file = storeFile(plugin);
    if (!existsSync(file)) return {};
    try {
      const value = JSON.parse(await readFile(file, "utf8")) as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    } catch {
      throw new EngineError("failed", `${plugin}'s store (${file}) isn't JSON any more; delete it to start again.`);
    }
  };
  // One write at a time for each plugin, so two pages saving at once both land.
  const turns = new Map<string, Promise<unknown>>();
  const inTurn = <T>(plugin: string, work: () => Promise<T>): Promise<T> => {
    const turn = (turns.get(plugin) ?? Promise.resolve()).then(work);
    turns.set(plugin, turn.catch(() => {}));
    return turn;
  };

  const states = new Map<string, PanelState>();
  // The last thing each page said: one still finding its project when the page closes doesn't bring it back.
  const said = new Map<string, number>();
  let saying = 0;
  const keyOf = (state: Pick<PanelState, "plugin" | "page" | "instance">) => `${state.plugin}\0${state.page}\0${state.instance}`;

  return {
    base: (plugin, file) => {
      const folder = path.posix.dirname(path.posix.normalize(file.split(path.sep).join("/")));
      return `/${FILES_ROUTE}/${secret}/${encodeURIComponent(plugin)}/${folder === "." ? "" : `${folder.split("/").map(encodeURIComponent).join("/")}/`}`;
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
        run: async (input) => {
          installed(input.plugin);
          if (input.key === undefined) {
            const values = await readStore(input.plugin);
            return { text: Object.keys(values).length ? Object.keys(values).join("\n") : `${input.plugin} keeps nothing yet.`, data: { values } };
          }
          const key = input.key;
          if (input.value === undefined && !input.remove) {
            const values = await readStore(input.plugin);
            return { text: key in values ? JSON.stringify(values[key]) : `${input.plugin} keeps nothing under ${key}.`, data: { value: values[key] ?? null } };
          }
          return inTurn(input.plugin, async () => {
            const values = await readStore(input.plugin);
            if (input.remove) delete values[key];
            else values[key] = input.value;
            const text = JSON.stringify(values);
            if (Buffer.byteLength(text) > STORE_BYTES) throw new EngineError("invalid_input", `${input.plugin}'s store would be larger than ${STORE_BYTES / 1024 / 1024} MB; keep files with host.save instead.`);
            const file = storeFile(input.plugin);
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(`${file}.tmp`, text);
            await rename(`${file}.tmp`, file);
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
          closed: Type.Optional(Type.Boolean()),
        }),
        run: async (input, context) => {
          const found = installed(input.plugin);
          if (!found.manifest.pages?.some((page) => page.id === input.page)) throw new EngineError("not_found", `${input.plugin} has no page ${input.page}`);
          const key = keyOf(input);
          const turn = ++saying;
          said.set(key, turn);
          if (input.closed) {
            states.delete(key);
            said.delete(key);
            return { text: `${input.plugin}'s ${input.page} page is closed.` };
          }
          if (byteLength(input.state) > STATE_BYTES) throw new EngineError("invalid_input", `The state is larger than ${STATE_BYTES / 1024} KB of JSON: say less, or say where it is (a file in the project).`);
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          if (said.get(key) !== turn) return { text: `${input.plugin}'s ${input.page} page said something newer.` };
          states.set(key, { plugin: input.plugin, page: input.page, instance: input.instance, ...(project ? { project } : {}), ...(input.summary ? { summary: input.summary } : {}), ...(input.state === undefined ? {} : { state: input.state }), at: new Date().toISOString() });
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
          const open = [...states.values()].filter((state) => options.plugin(state.plugin) && (!state.project || state.project === project));
          const titleOf = (state: Pick<PanelState, "plugin" | "page">) => {
            const manifest = options.plugin(state.plugin)!.manifest;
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
          return { text: lines.length ? lines.join("\n") : "No plugin page is open here, or none says what it shows.", data: { panels: open.map(({ at: _at, ...state }) => ({ ...state, title: titleOf(state) })) } };
        },
      }),
    ],
  };
}
