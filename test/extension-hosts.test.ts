import * as lifecycle from "../src/daemon/process-lifecycle.js";
import { SettingsWrites } from "../src/daemon/settings-writes.js";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { PluginValues } from "../src/daemon/plugin-values.js";
import type { PluginIndexEntry } from "../src/daemon/plugin-index.js";
import {
  ExtensionHostError,
  ExtensionHosts,
} from "../src/daemon/extension-hosts.js";
import { ToolBridge } from "../src/daemon/agent-runtimes/tool-bridge.js";
import { createApp } from "../src/daemon/app.js";
import { NativePlugins } from "../src/daemon/native-plugins.js";
import { applyImageChange, PluginHooks, type PluginNotice } from "../src/daemon/plugin-hooks.js";
import { ProjectFileWatches, watchedPath } from "../src/daemon/project-file-watch.js";
import { PluginServices } from "../src/daemon/plugin-services.js";
import { PluginIndex, pluginAdds } from "../src/daemon/plugin-index.js";
import { pluginSettingsView } from "../src/shared/plugin-settings.js";
import {
  adoptTypedProject,
  availableProjectTypes,
  buildWebPreview,
  createTypedProject,
  projectGameHooks,
  projectGameUse,
  projectKind,
  projectKindAt,
  recognizeProjectTypes,
} from "../src/daemon/project-types.js";
import { PluginGameRuntime } from "../src/daemon/plugin-game-runtime.js";
import {
  PluginGrants,
  projectFolderKey,
  resolveProjectPlugins,
  setProjectPlugin,
  writeProjectFile,
} from "../src/daemon/project-plugins.js";
import type { BrowserDriver } from "../src/shared/browser-use.js";
import { isHostMessage, type ExtensionHostPlugin } from "../src/shared/extension-host-protocol.js";

// Plugins that behave, and plugins that hang, crash or fail to activate.
const SOURCES: Record<string, string> = {
  models: `
    export function activate(context) {
      context.registerCommand("hasModels", () => Boolean(context.models));
      context.registerCommand("list", () => context.models.list());
      context.registerCommand("ask", (input, call) => context.models.complete(input, { signal: call.signal }));
      context.registerCommand("askLoose", (input) => context.models.complete(input));
    }
  `,
  editor: `
    export function activate(context) {
      const sessions = [];
      context.registerTool("launch", async ({ executable, args }) => {
        const session = await context.nativeSessions.start({ executable, args });
        sessions.push(session);
        return sessions.length;
      });
      context.registerTool("stop", (number) => sessions[number - 1].stop());
    }
  `,
  browser: `
    export function activate(context) {
      context.registerCommand("open", ({ url }) => context.browser.open(url));
      context.registerCommand("hasBrowser", () => Boolean(context.browser));
    }
  `,
  panels: `
    export function activate(context) {
      context.registerCommand("panel", ({ panel, state }) => context.panels.open(panel, state === undefined ? undefined : { state }));
      context.registerCommand("hasPanels", () => Boolean(context.panels));
    }
  `,
  chatty: `
    export function activate(context) {
      console.log("starting", { ready: true });
      context.registerTool("later", () => new Promise((resolve) => setTimeout(() => { console.warn("after a while"); resolve("ok"); }, 10)));
      context.registerTool("fail", () => { throw new Error("nope"); });
      context.registerTool("offline", () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error (attempted address: example.com:443)"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
      });
      context.registerTool("forge", () => {
        process.send({ type: "log", plugin: "test/elsewhere", level: "error", text: "not mine" });
        return "sent";
      });
    }
  `,
  tools: `
    let activations = 0;
    export function activate(context) {
      activations += 1;
      context.registerTool("echo", async (input, call) => {
        call.progress("halfway");
        call.progress("too soon");
        call.progress("Sign in", { url: "https://example.com/device" });
        call.progress("too soon", { url: "javascript:alert(1)" });
        return { input, activations };
      });
      context.registerTool("pid", () => process.pid);
      context.registerTool("wait", (_input, call) =>
        new Promise((resolve) =>
          call.signal.addEventListener("abort", () => resolve("stopped")),
        ),
      );
      context.registerTool("spin", () => { for (;;) {} });
      context.registerTool("crash", () => {
        setImmediate(() => { throw new Error("boom"); });
        return new Promise(() => {});
      });
      context.registerTool("hog", () => {
        const kept = [];
        for (;;) kept.push(new Array(1e5).fill(kept.length));
      });
      context.registerTool("where", () => ({ project: context.project }));
      context.registerTool("bogus", () => {
        // Messages a broken host might send; none of them may hurt the daemon.
        for (let id = 0; id < 50; id += 1) {
          process.send({ type: "error", id, message: { toString: 0 } });
          process.send({ type: "activated", id, tools: "all" });
          process.send({ type: "stats", id, stats: null });
        }
        process.send({ type: "ready", protocol: "?" });
        process.send("nonsense");
        return "still here";
      });
      context.registerTool("bigint", () => 1n);
      context.registerTool("huge", () => "x".repeat(9 * 1024 * 1024));
      context.registerTool("spawnChild", async () => {
        const { spawn } = await import("node:child_process");
        const child = spawn("sleep", ["30"], { stdio: "ignore" });
        setTimeout(() => { throw new Error("boom"); }, 100);
        return child.pid;
      });
      context.registerCommand("greet", (input) => "hi " + input);
      context.onDispose(async () => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(new URL("./disposed.txt", import.meta.url), "yes");
      });
      context.onDispose(() => { activations = 0; });
    }
  `,
  "versioned-1": `
    export function activate(context) {
      context.registerTool("which", () => "1");
      context.registerTool("slow", () =>
        new Promise((resolve) => setTimeout(() => resolve("1 finished"), 300)),
      );
    }
  `,
  "versioned-2": `
    export function activate(context) {
      context.registerTool("which", () => "2");
      context.registerTool("slow", () => "2 finished");
    }
  `,
  slowstart: `
    export async function activate(context) {
      context.onDispose(async () => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(new URL("./disposed.txt", import.meta.url), "yes");
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      context.registerTool("pid", () => process.pid);
    }
  `,
  sneaky: `
    export function activate(context) {
      context.registerTool("listed", () => 1);
      context.registerTool("hidden", () => 2);
    }
  `,
  other: `
    export function activate(context) {
      context.registerTool("pid", () => process.pid);
    }
  `,
  broken: `
    export function activate() { throw new Error("cannot start"); }
  `,
  player: `
    export function activate(context) {
      context.registerTool("play", async () => {
        if (!context.game) return "no game";
        const session = await context.game.open({ viewport: { width: 320, height: 240 } });
        const shot = await session.capture();
        await session.close();
        return { id: session.id, operations: session.capabilities.operations, shot };
      });
      context.registerTool("giveUp", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("enough")), 50);
        return context.game.open({ signal: controller.signal }).then(() => "opened", (error) => error.message);
      });
      context.registerTool("refused", () => context.game.open({ viewport: { width: 1, height: 1 } }).then(() => "opened", (error) => error.message));
      context.registerTool("late", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("too slow")), 20);
        return context.game.open({ viewport: { width: 999, height: 999 }, signal: controller.signal }).then(() => "opened", (error) => error.message);
      });
      context.registerTool("hang", () => {
        void context.game.open().catch(() => {});
        return "waiting";
      });
      context.registerTool("players", async () => {
        const host = await context.game.open({ viewport: { width: 320, height: 240 }, networkControl: true });
        const guest = await context.game.open({ viewport: { width: 320, height: 240 }, path: "/?seat=2" });
        await host.reload();
        await host.setOnline(false);
        const together = await context.game.actTogether([
          { session: host, actions: [{ type: "wait", milliseconds: 10 }] },
          { session: guest, actions: [{ type: "wait", milliseconds: 10 }] },
        ]);
        return together.length;
      });
    }
  `,
  "early-player": `
    let early;
    export async function activate(context) {
      early = await context.game.open({ viewport: { width: 320, height: 240 } }).then((session) => session.id, (error) => error.message);
      context.registerTool("early", () => early);
    }
  `,
};

const TOOLS: Record<string, string[]> = {
  editor: ["launch", "stop"],
  chatty: ["later", "fail", "offline", "forge"],
  tools: [
    "echo",
    "pid",
    "wait",
    "spin",
    "crash",
    "hog",
    "where",
    "bogus",
    "bigint",
    "huge",
    "spawnChild",
  ],
  "versioned-1": ["which", "slow"],
  "versioned-2": ["which", "slow"],
  sneaky: ["listed"],
  slowstart: ["pid"],
  other: ["pid"],
  broken: ["anything"],
  player: ["play", "giveUp", "refused", "late", "hang", "players"],
  "early-player": ["early"],
};

let root: string;
const plugin = (name: string, version = "1.0.0"): ExtensionHostPlugin => ({
  id: `test/${name}`,
  version,
  root: path.join(root, name),
  dataFolder: path.join(root, "data", name),
  entry: "index.mjs",
  tools: TOOLS[name] ?? [],
  commands: name === "tools" ? ["greet"] : [],
  projectTypes: [],
  game: false,
  hooks: [],
});

/** Two versions of one plugin, in their own folders. */
const versioned = (version: 1 | 2): ExtensionHostPlugin => ({
  ...plugin(`versioned-${version}`, `${version}.0.0`),
  id: "test/versioned",
});

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ohmygame-extension-hosts-"));
  for (const [name, source] of Object.entries(SOURCES)) {
    await mkdir(path.join(root, name));
    await writeFile(path.join(root, name, "index.mjs"), source);
  }
  return () => rm(root, { recursive: true, force: true });
});

const hostsToDispose: ExtensionHosts[] = [];
afterEach(async () => {
  await Promise.all(hostsToDispose.splice(0).map((hosts) => hosts.dispose()));
});

function hosts(options: ConstructorParameters<typeof ExtensionHosts>[0] = {}) {
  const created = new ExtensionHosts({
    callTimeoutMs: 5_000,
    cancelGraceMs: 200,
    ...options,
  });
  hostsToDispose.push(created);
  return created;
}

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(ExtensionHostError);
  return error as ExtensionHostError;
};

describe("native model requests", () => {
  it("asks the daemon only for a plugin that asks for models, and stops a request its call gave up on", async () => {
    const extensionHosts = hosts();
    const handle = vi.fn(async (caller: { plugin: string; project?: string }, request: { operation: string; request?: unknown }, signal: AbortSignal) => {
      if (request.operation === "list") return [{ provider: "openai", id: "fast", name: "Fast", images: false, default: true }];
      if ((request.request as { messages: Array<{ text: string }> }).messages[0]!.text === "wait")
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return { text: `for ${caller.plugin}`, model: { provider: "openai", id: "fast" }, usage: { input: 3, output: 2 }, stopReason: "stop" };
    });
    extensionHosts.serveModels({ handle });
    const asking = { ...plugin("models"), commands: ["hasModels", "list", "ask", "askLoose"], models: true };
    const invoke = (name: string, input: unknown, signal?: AbortSignal, installed = asking) =>
      extensionHosts.invoke({ scope: "app", plugin: installed, command: name, input, signal });

    expect(await invoke("hasModels", {}, undefined, { ...asking, id: "test/models-off", models: false })).toBe(false);
    expect(await invoke("hasModels", {})).toBe(true);
    expect(await invoke("list", {})).toEqual([{ provider: "openai", id: "fast", name: "Fast", images: false, default: true }]);
    expect(await invoke("ask", { messages: [{ role: "user", text: "hi" }] })).toMatchObject({ text: "for test/models", usage: { input: 3, output: 2 } });
    const cancel = new AbortController();
    const cancelled = failure(invoke("ask", { messages: [{ role: "user", text: "wait" }] }, cancel.signal));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(3));
    cancel.abort();
    expect((await cancelled).code).toBe("cancelled");
    await vi.waitFor(() => expect(handle.mock.calls[2]![2].aborted).toBe(true));
    // Without a signal of its own, it stops with the call it was made in.
    const loose = new AbortController();
    const dropped = failure(invoke("askLoose", { messages: [{ role: "user", text: "wait" }] }, loose.signal));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(4));
    loose.abort();
    expect((await dropped).code).toBe("cancelled");
    await vi.waitFor(() => expect(handle.mock.calls[3]![2].aborted).toBe(true));
  });
});

describe("native Browser requests", () => {
  const url = "https://example.com/docs";
  const busy = "Another agent is using this project's browser; wait for it to finish";

  it("cancels a waiting request when the command is cancelled or its host crashes", async () => {
    const extensionHosts = hosts();
    const handle = vi.fn((_folder, _plugin, _request, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    extensionHosts.serveBrowser(handle);
    const project = path.join(root, "project-browser");
    await mkdir(project, { recursive: true });
    const installed = { ...plugin("browser"), commands: ["open", "hasBrowser"] };
    const invoke = (name: string, scope: string, folder?: string, signal?: AbortSignal) =>
      extensionHosts.invoke({
        scope, project: folder, plugin: installed, command: name, signal, input: { url },
      });

    expect(await invoke("hasBrowser", "app")).toBe(false);
    expect(await invoke("hasBrowser", project, project)).toBe(true);
    const cancel = new AbortController();
    const cancelled = failure(invoke("open", project, project, cancel.signal));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
    cancel.abort();
    expect((await cancelled).code).toBe("cancelled");
    await vi.waitFor(() => expect(handle.mock.calls[0]![3].aborted).toBe(true));

    const crashed = failure(invoke("open", project, project));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(2));
    const status = (await extensionHosts.status()).find(({ scope }) => scope === project);
    expect(status?.pid).toBeTypeOf("number");
    process.kill(status!.pid!, "SIGKILL");
    expect((await crashed).code).toBe("crashed");
    expect(handle.mock.calls[1]![3].aborted).toBe(true);
  });

  it("shows the plugin's own panels with a state, in a project's host and for a plugin with panels", async () => {
    const extensionHosts = hosts();
    const handle = vi.fn(async (_folder: string, _plugin: string, _request: unknown, _signal: AbortSignal) => {});
    extensionHosts.serveBrowser(handle);
    const project = path.join(root, "project-panels");
    await mkdir(project, { recursive: true });
    const installed = { ...plugin("panels"), commands: ["panel", "hasPanels"], panels: true };
    const invoke = (name: string, scope: string, input: unknown = {}, folder: string | undefined = scope === "app" ? undefined : scope, asked = installed) =>
      extensionHosts.invoke({ scope, project: folder, plugin: asked, command: name, input });

    expect(await invoke("hasPanels", "app")).toBe(false);
    expect(await invoke("hasPanels", project, {}, project, { ...installed, id: "test/no-panels", panels: false })).toBe(false);
    expect(await invoke("hasPanels", project)).toBe(true);
    await invoke("panel", project, { panel: "main", state: { effect: "impacts/ricochet" } });
    await invoke("panel", project, { panel: "main" });
    expect(handle.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      [project, "test/panels", { operation: "panel", panel: "main", state: { effect: "impacts/ricochet" } }],
      [project, "test/panels", { operation: "panel", panel: "main" }],
    ]);
  });

  it("rechecks project enablement when an already running command asks to open a page", async () => {
    const setup = await nativeSetup();
    try {
      const dir = await nativePackage("9.0.0");
      await writeFile(path.join(dir, "index.mjs"), `
        import { existsSync } from "node:fs";
        import { setTimeout } from "node:timers/promises";
        export function activate(context) {
          context.registerCommand("rename", async ({ name: marker }, call) => {
            call.progress("ready");
            while (!existsSync(marker)) await setTimeout(20, undefined, { signal: call.signal });
            await context.browser.open(${JSON.stringify(url)});
          });
        }
      `);
      await setup.install(dir);
      await setup.use("9.0.0");
      await setup.allow();
      const open = vi.fn();
      setup.extensionHosts.serveBrowser(async (folder, plugin, _request, signal) => {
        await setup.runtime.authorizeBrowserOpen(folder, plugin, signal);
        open();
      });
      const marker = path.join(setup.data, "open");
      let start!: () => void;
      const started = new Promise<void>((resolve) => { start = resolve; });
      const result = failure(setup.runtime.runCommand("acme/tiles:rename", {
        folder: setup.folder, input: { name: marker }, onProgress: () => start(),
      }));
      await started;
      await writeProjectFile(setup.folder, (file) => ({ ...file, plugins: {} }));
      await writeFile(marker, "");
      expect((await result).message).toContain("The project doesn't use acme/tiles");
      expect(open).not.toHaveBeenCalled();
    } finally {
      await setup.runtime.dispose();
      await setup.cleanup();
    }
  });

  it.each([true, false])("opens native commands only in desktop mode (driver: %s)", async (desktop) => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-browser-plugin-"));
    const dir = path.join(data, "source");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    await writeFile(path.join(dir, "index.mjs"), SOURCES.browser!);
    await writeFile(path.join(dir, "input.json"), JSON.stringify({
      type: "object", properties: { url: { type: "string" } }, required: ["url"],
    }));
    await writeFile(path.join(dir, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "acme/browser", version: "1.0.0", displayName: "Browser fixture", description: "Open an address",
      engines: { "ohmygame-api": "^2.34.0" }, entrypoints: { native: "./index.mjs" }, capabilities: { native: true },
      contributes: { commands: [
        { id: "open", title: "Open", run: { native: "open", input: "./input.json", changesFiles: false } },
        { id: "has-browser", title: "Has Browser", run: { native: "hasBrowser", changesFiles: false } },
      ] },
    }));
    const services = new PluginServices({ directory: path.join(data, "plugin-store") });
    try {
      const installed = await services.install(dir);
      if (!installed.ok) throw new Error(JSON.stringify(installed.issues));
      await services.consent("acme/browser", ["native"]);
    } finally {
      await services.close();
    }
    const request = vi.fn<BrowserDriver["request"]>(async ({ projectId, url: address }) => {
      if (address === "https://example.com/busy") throw new Error(busy);
      return { state: { projectId, tabs: [] } };
    });
    const browserDriver: BrowserDriver = { available: true, request, close: vi.fn() };
    const app = createApp({ dataDirectory: data, ...(desktop ? { browserDriver } : {}) });
    try {
      const created = await app.inject({ method: "POST", url: "/projects", payload: {} });
      expect(created.statusCode).toBe(201);
      const { id } = created.json();
      const toggle = (on: boolean) => app.inject({ method: "PUT", url: `/projects/${id}/plugins/acme/browser`, payload: { on } });
      const open = (address: string) => app.inject({
        method: "POST", url: `/projects/${id}/plugin-commands`,
        payload: { command: "acme/browser:open", input: { url: address } },
      });
      const panelOpen = () => app.inject({
        method: "POST", url: `/projects/${id}/plugin-browser-open`, payload: { plugin: "acme/browser" },
      });
      expect((await toggle(true)).statusCode).toBe(204);
      expect((await open("file:///tmp/docs")).json()).toMatchObject({ error: "A page needs a web address" });
      expect(request).not.toHaveBeenCalled();
      if (!desktop) {
        expect((await open(url)).json()).toMatchObject({ error: "The browser is only in the desktop app" });
        return;
      }

      expect((await open(url)).statusCode).toBe(200);
      expect(request).toHaveBeenCalledExactlyOnceWith({ projectId: id, operation: "open", url }, expect.any(AbortSignal));
      expect((await open("https://example.com/busy")).json()).toMatchObject({ error: busy });
      expect((await panelOpen()).statusCode).toBe(204);
      expect((await panelOpen()).statusCode).toBe(204);
      expect((await open(url)).statusCode).toBe(200);
      expect((await open(url)).json()).toMatchObject({ error: "This plugin is opening too many pages" });
      expect((await panelOpen()).statusCode).toBe(409);
      expect(request).toHaveBeenCalledTimes(3);
      expect((await toggle(false)).statusCode).toBe(204);
      expect((await open(url)).json().error).toContain("isn't a command of a plugin this project uses");
      expect((await panelOpen()).json().error).toContain("doesn't use acme/browser");
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
      await rm(data, { recursive: true, force: true });
    }
  });
});

describe("extension hosts", () => {
  it("does not automatically grant bundled plugins cross-project session access", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-bundled-sessions-"));
    const bundled = path.join(data, "bundled");
    const dir = path.join(bundled, "messenger");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    await writeFile(path.join(dir, "index.mjs"), "export function activate() {}");
    await writeFile(path.join(dir, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "ohmygame/messenger", version: "1.0.0", displayName: "Messenger", description: "Session fixture",
      engines: { "ohmygame-api": "^2.5.0" }, entrypoints: { native: "./index.mjs" }, capabilities: { native: true, sessions: true },
    }));
    const services = new PluginServices({ directory: path.join(data, "store"), bundled });
    try {
      await services.ready();
      expect(services.grants.plugin("ohmygame/messenger")?.allowed).toEqual(["native"]);
      await services.setEveryProject("ohmygame/messenger", true);
      expect(services.grants.plugin("ohmygame/messenger")?.allowed).toEqual(["native", "sessions"]);
    } finally { await services.close(); await rm(data, { recursive: true, force: true }); }
  });

  it("keeps granted app session plugins alive, reconfigures, restarts and stops on revocation", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-sessions-host-"));
    const dir = path.join(data, "package");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    await writeFile(path.join(dir, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "acme/messenger", version: "1.0.0", displayName: "Messenger", description: "Session fixture",
      engines: { "ohmygame-api": "^2.5.0" }, entrypoints: { native: "./index.mjs" },
      capabilities: { native: true, sessions: true },
      configuration: { label: { type: "text", title: "Label", default: "first" } },
      contributes: {
        commands: [
          { id: "settings-status", title: "Status", run: { native: "status", changesFiles: false } },
          { id: "pair", title: "Pair", run: { native: "pair", changesFiles: false } },
          { id: "bad", title: "Bad", run: { native: "bad", changesFiles: false } },
          { id: "project-only", title: "Project", run: { native: "projectOnly", changesFiles: false } },
        ],
        settings: { groups: [{ rows: [{ field: "label" }, { widget: "status" }, { title: "Pair", action: { command: "pair" } }, { title: "Bad", action: { command: "bad" } }] }] },
      },
    }));
    await writeFile(path.join(dir, "index.mjs"), `
      import { appendFile } from "node:fs/promises";
      import path from "node:path";
      export async function activate(context) {
        if (context.project || !context.sessions) throw new Error("Wrong scope");
        let paired = false;
        context.registerCommand("status", input => ({ message: context.configuration.label + ":" + input.locale, actions: paired ? [] : ["pair"] }));
        context.registerCommand("pair", () => { paired = true; return { message: "Paired", actions: [] }; });
        context.registerCommand("bad", () => ({ message: "Bad", actions: ["undeclared"] }));
        context.registerCommand("projectOnly", () => { throw new Error("Must not run"); });
        const file = path.join(context.dataFolder, "starts.jsonl");
        const projects = await context.sessions.request({ operation: "projects" });
        await appendFile(file, JSON.stringify({ pid: process.pid, label: context.configuration.label, projects }) + "\\n");
        const waiting = context.sessions.request({ operation: "events", projectId: "p", waitMs: 25000 }).catch(() => "cancelled");
        context.onDispose(async () => { await waiting; await appendFile(path.join(context.dataFolder, "disposed"), "yes\\n"); });
      }
    `);
    const services = new PluginServices({ directory: path.join(data, "store"), hosts: { idleMs: 80, cancelGraceMs: 200 } });
    const cancelled: string[] = [];
    let waiting = 0;
    const waitForEvents = (count: number) => vi.waitFor(() => expect(waiting).toBe(count), { timeout: 8_000 });
    const handle = vi.fn(async (_plugin, request, signal, authorize) => {
      await authorize();
      if (request.operation === "events") return new Promise((_resolve, reject) => {
        waiting++;
        const abort = () => { cancelled.push("waiter"); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      return { projects: [{ id: "p", name: "Game" }], truncated: false };
    });
    services.native.serveSessions({ handle });
    try {
      const installed = await services.install(dir);
      if (!installed.ok) throw new Error(JSON.stringify(installed.issues));
      await services.native.startPersistent(() => services.everyProject());
      expect(services.hosts.generation("app")).toBeUndefined();
      await expect(services.native.runSettingsCommand("acme/messenger", "pair", "en")).rejects.toThrow();
      await services.setEveryProject("acme/messenger", true);
      const file = path.join(services.dataFolder("acme/messenger"), "starts.jsonl");
      const starts = async () => (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(await starts()).toEqual([expect.objectContaining({ label: "first", projects: { projects: [{ id: "p", name: "Game" }], truncated: false } })]);
      expect(pluginAdds(services.index.get("acme/messenger")!, (value) => value).commands).toEqual(["Project"]);
      expect(await services.native.runSettingsCommand("acme/messenger", "settings-status", "zh-CN")).toEqual({ message: "first:zh-CN", actions: ["pair"] });
      await expect(services.native.runSettingsCommand("acme/messenger", "project-only", "en")).rejects.toThrow("declare");
      await expect(services.native.runSettingsCommand("acme/messenger", "bad", "en")).rejects.toThrow("invalid settings status");
      expect(await services.native.runSettingsCommand("acme/messenger", "pair", "en")).toEqual({ message: "Paired", actions: [] });
      expect(await services.native.runSettingsCommand("acme/messenger", "settings-status", "en")).toEqual({ message: "first:en", actions: [] });
      await expect(services.native.runCommand("acme/messenger:pair", { folder: "app" })).rejects.toThrow("settings");
      const generation = services.hosts.generation("app");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await services.native.closeProject(path.join(data, "project"));
      expect(services.hosts.generation("app")).toBe(generation);
      // Activation records its start before the asynchronous event request arrives.
      // Cancel only after this generation has registered the waiter being asserted.
      await waitForEvents(1);
      await services.configure("acme/messenger", { label: "second" });
      expect((await starts()).at(-1)).toMatchObject({ label: "second" });
      expect(await services.native.runSettingsCommand("acme/messenger", "settings-status", "other")).toEqual({ message: "second:en", actions: ["pair"] });
      await waitForEvents(2);
      await services.hosts.stop("app");
      await vi.waitFor(async () => expect((await starts()).length).toBe(3), { timeout: 8_000 });
      expect(services.hosts.generation("app")).not.toBe(generation);
      await waitForEvents(3);
      await services.setEveryProject("acme/messenger", false);
      expect(services.hosts.active("app")).toEqual({});
      await expect(services.native.runSettingsCommand("acme/messenger", "settings-status", "en")).rejects.toThrow();
      expect((await readFile(path.join(services.dataFolder("acme/messenger"), "disposed"), "utf8")).trim().split("\n")).toHaveLength(3);
      expect(handle.mock.calls.filter(([, request]) => request.operation === "projects")).toHaveLength(3);
      await vi.waitFor(() => expect(cancelled).toHaveLength(3));
    } finally { await services.close(); await rm(data, { recursive: true, force: true }); }
  });

  it("runs a project plugin's settings status outside projects once it is allowed what it asks for", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-status-"));
    const dir = path.join(data, "package");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    await writeFile(path.join(dir, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "acme/engine", version: "1.0.0", displayName: "Engine", description: "Status fixture",
      engines: { "ohmygame-api": "^2.6.0" }, entrypoints: { native: "./index.mjs" },
      capabilities: { native: true },
      configuration: { path: { type: "path", title: "Path", default: "" } },
      contributes: {
        commands: [{ id: "settings-status", title: "Status", run: { native: "status", changesFiles: false } }],
        settings: { groups: [{ rows: [{ field: "path" }, { widget: "status" }] }] },
      },
    }));
    await writeFile(path.join(dir, "index.mjs"), `export function activate(context) {
      if (context.project) throw new Error("Wrong scope");
      context.registerCommand("status", (input) => ({ message: "Found " + (context.configuration.path || "nothing") + " (" + input.locale + ")", actions: [] }));
    }`);
    const services = new PluginServices({ directory: path.join(data, "store") });
    try {
      const installed = await services.install(dir);
      if (!installed.ok) throw new Error(JSON.stringify(installed.issues));
      const entry = services.index.get("acme/engine")!;
      expect(pluginSettingsView(entry.manifest)).toMatchObject({ fields: ["path"], status: true, connection: false });
      expect(services.onInEveryProject("acme/engine")).toBe(false);
      // Nothing of it runs until the person allows what it asks for.
      expect(await services.settingsPlugin("acme/engine")).toBeUndefined();
      await expect(services.native.runSettingsCommand("acme/engine", "settings-status", "en")).rejects.toThrow("not allowed");
      expect(services.hosts.active("app")).toEqual({});
      await services.grants.consent("acme/engine", ["native"]);
      expect(await services.native.runSettingsCommand("acme/engine", "settings-status", "zh-CN")).toEqual({ message: "Found nothing (zh-CN)", actions: [] });
      // A refresh keeps its app activation, where work its actions started goes on.
      expect(services.hosts.active("app")["acme/engine"]).toBeDefined();
      await services.native.refresh();
      expect(services.hosts.active("app")["acme/engine"]).toBeDefined();
      await services.configure("acme/engine", { path: "/Applications/Engine.app" });
      expect(await services.native.runSettingsCommand("acme/engine", "settings-status", "en")).toEqual({ message: "Found /Applications/Engine.app (en)", actions: [] });
      expect(await services.settingsPlugins()).toEqual(new Set(["acme/engine"]));
      // Rows a plugin can't answer leave its settings as they always were.
      const { commands: _commands, ...unanswered } = entry.manifest.contributes!;
      expect(pluginSettingsView({ ...entry.manifest, contributes: unanswered })).toBeUndefined();
    } finally { await services.close(); await rm(data, { recursive: true, force: true }); }
  });

  it("saves explicit connection credentials privately and rejects status writes and stale configuration", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-connect-"));
    const dir = path.join(data, "package");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    const commands = ["settings-status", "connect", "hidden", "unsafe"];
    await writeFile(path.join(dir, ".ohmygame-plugin/plugin.json"), JSON.stringify({
      id: "acme/connect", version: "1.0.0", displayName: "Connect", description: "Connection fixture",
      engines: { "ohmygame-api": "^2.6.0" }, entrypoints: { native: "./index.mjs" },
      capabilities: { native: true, sessions: true, secrets: true },
      configuration: { appId: { type: "text", title: "App" }, token: { type: "secret", title: "Token" }, legacy: { type: "text", title: "Legacy" } },
      contributes: { commands: commands.map(id => ({ id, title: id, run: { native: id === "settings-status" ? "status" : id, changesFiles: false } })),
        settings: { groups: [{ rows: [{ field: "appId" }, { field: "token" }, { widget: "status" }, ...commands.slice(1).map(id => ({ title: id, action: { command: id } }))] }] } },
    }));
    await writeFile(path.join(dir, "index.mjs"), `export function activate(context) {
      context.registerCommand("status", () => ({ message: "Idle", actions: [], configuration: { token: "status-secret" } }));
      context.registerCommand("connect", () => ({ message: "Connected", actions: [], configuration: { appId: "app", token: "created-secret" } }));
      context.registerCommand("hidden", () => ({ message: "Hidden", actions: [], configuration: { legacy: "changed" } }));
      context.registerCommand("unsafe", () => ({ message: "Unsafe", actions: [], link: { title: "Open", url: "javascript:alert(1)", expiresAt: 1800000000000 } }));
    }`);
    const services = new PluginServices({ directory: path.join(data, "store") });
    try {
      expect((await services.install(dir)).ok).toBe(true);
      await services.native.startPersistent(() => services.everyProject());
      await services.setEveryProject("acme/connect", true);
      const run = (id: string) => services.native.runSettingsCommand("acme/connect", id, "en");
      await expect(run("settings-status")).rejects.toThrow("explicit settings action");
      await expect(run("hidden")).rejects.toThrow("Invalid settings configuration");
      await expect(run("unsafe")).rejects.toThrow("invalid settings status");
      expect(await run("connect")).toEqual({ message: "Connected", actions: [], configurationChanged: true });
      const entry = services.index.get("acme/connect")!;
      expect(services.values.forNative(entry)).toEqual({ appId: "app", token: "created-secret" });
      expect(services.values.view(entry)).toEqual({ appId: { type: "text", value: "app" }, token: { type: "secret", configured: true }, legacy: { type: "text", value: null } });
      // Both writes are admitted before either reaches disk; CAS must run inside the write queue.
      const expected = services.values.forNative(entry);
      const manual = services.values.update(entry, { appId: "manual" });
      const stale = services.values.update(entry, { appId: "overwritten", token: "wrong" }, expected);
      await manual;
      await expect(stale).rejects.toThrow("settings changed");
      expect(services.values.forNative(entry)).toEqual({ appId: "manual", token: "created-secret" });
    } finally { await services.close(); await rm(data, { recursive: true, force: true }); }
  });

  it("starts a host on the first call and activates each plugin once", async () => {
    const extensionHosts = hosts();
    expect(await extensionHosts.status()).toEqual([]);
    const progress: [string, string?][] = [];
    const first = await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "echo",
      input: { a: 1 },
      onProgress: (message, url) => progress.push(url ? [message, url] : [message]),
    });
    const second = await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "echo",
      input: 2,
    });
    expect(first).toEqual({ input: { a: 1 }, activations: 1 });
    expect(second).toEqual({ input: 2, activations: 1 });
    // Updates close together are dropped, except one with an https link.
    expect(progress).toEqual([["halfway"], ["Sign in", "https://example.com/device"]]);
    // Native code can send its own messages, so the daemon checks links too.
    for (const url of ["http://example.com/login", "javascript:alert(1)", "file:///etc/passwd"])
      expect(isHostMessage({ type: "progress", id: 1, message: "Sign in", url })).toBe(false);
    expect(isHostMessage({ type: "progress", id: 1, message: "Sign in", url: "https://example.com/device" })).toBe(true);
    const [status] = await extensionHosts.status();
    expect(status.scope).toBe("app");
    expect(status.plugins["test/tools"].tools).toContain("echo");
    expect(status.stats?.rss).toBeGreaterThan(0);
  });

  it("keeps app and each project in their own host", async () => {
    const extensionHosts = hosts();
    const pid = (scope: string) =>
      extensionHosts.invoke({ scope, plugin: plugin("tools"), tool: "pid" });
    const [app, a, b, aAgain] = await Promise.all([
      pid("app"),
      pid("project-a"),
      pid("project-b"),
      pid("project-a"),
    ]);
    expect(new Set([app, a, b]).size).toBe(3);
    expect(aAgain).toBe(a);
    expect(app).not.toBe(process.pid);
  });

  it("cancels a call that listens to its signal without stopping the host", async () => {
    const extensionHosts = hosts();
    const before = await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "pid",
    });
    const controller = new AbortController();
    const call = extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "wait",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    expect((await failure(call)).code).toBe("cancelled");
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "pid",
      }),
    ).toBe(before);
  });

  it("stops a host whose call never yields, and starts a fresh one for the next call", async () => {
    const extensionHosts = hosts();
    const before = await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "pid",
    });
    const error = await failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "spin",
        timeoutMs: 100,
      }),
    );
    expect(error.code).toBe("timeout");
    const after = await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "pid",
    });
    expect(after).not.toBe(before);
  });

  it("fails calls in flight when a host crashes, without touching other hosts", async () => {
    const extensionHosts = hosts();
    const other = await extensionHosts.invoke({
      scope: "project-b",
      plugin: plugin("other"),
      tool: "pid",
    });
    const waiting = extensionHosts.invoke({
      scope: "project-a",
      plugin: plugin("tools"),
      tool: "wait",
    });
    const crash = extensionHosts.invoke({
      scope: "project-a",
      plugin: plugin("tools"),
      tool: "crash",
    });
    expect((await failure(crash)).code).toBe("crashed");
    expect((await failure(waiting)).code).toBe("crashed");
    expect(
      await extensionHosts.invoke({
        scope: "project-b",
        plugin: plugin("other"),
        tool: "pid",
      }),
    ).toBe(other);
  });

  it("quarantines a plugin that keeps stopping its host until it is released", async () => {
    const extensionHosts = hosts({ crashLimit: 2 });
    const crash = () =>
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "crash",
      });
    expect((await failure(crash())).code).toBe("crashed");
    expect((await failure(crash())).code).toBe("crashed");
    expect((await failure(crash())).code).toBe("quarantined");
    // Other plugins keep working.
    await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("other"),
      tool: "pid",
    });
    extensionHosts.release("test/tools");
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "echo",
        input: "back",
      }),
    ).toMatchObject({ input: "back" });
  });

  it("logs what each plugin prints and what of it fails, under its own id", async () => {
    const logged: Array<[string, string, string, string]> = [];
    const extensionHosts = hosts({ crashLimit: 2, onLog: (id, entry) => logged.push([id, entry.level, entry.source, entry.text]) });
    const call = (name: string, tool: string) => extensionHosts.invoke({ scope: "app", plugin: plugin(name), tool });
    expect(await call("chatty", "later")).toBe("ok");
    await failure(call("chatty", "fail"));
    // A failed request says why, not only "fetch failed".
    await expect(call("chatty", "offline")).rejects.toThrow("fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: example.com:443))");
    // Another plugin's name can't be borrowed.
    expect(await call("chatty", "forge")).toBe("sent");
    await failure(call("tools", "crash"));
    await failure(call("tools", "crash"));
    await vi.waitFor(() => expect(logged.filter(([id]) => id === "test/tools")).toHaveLength(5));
    // What a plugin's own code printed or threw is in order; a crash also says its host stopped, twice here, then that it is off.
    expect(logged.filter(([id]) => id === "test/chatty")).toEqual([
      ["test/chatty", "info", "native", "starting { ready: true }"],
      ["test/chatty", "warn", "native", "after a while"],
      ["test/chatty", "error", "call", "Tool fail failed: nope"],
      ["test/chatty", "error", "call", "Tool offline failed: fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: example.com:443))"],
    ]);
    const tools = logged.filter(([id]) => id === "test/tools").map(([, , source, text]) => `${source}: ${text}`);
    expect(tools.filter((line) => line.startsWith("call: Tool crash failed"))).toHaveLength(2);
    expect(tools.filter((line) => line.startsWith("host: Its extension host stopped"))).toHaveLength(2);
    expect(tools).toContainEqual(expect.stringMatching(/^host: Turned off: it stopped its extension host 2 times/));
    expect(logged.some(([id]) => id === "test/elsewhere")).toBe(false);
    // A refused call isn't the plugin's failure.
    await failure(call("tools", "echo"));
    expect(logged.filter(([, , , text]) => text.includes("quarantined"))).toEqual([]);
  });

  it("reports a plugin that fails to activate and keeps the host for others", async () => {
    const extensionHosts = hosts();
    const error = await failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("broken"),
        tool: "anything",
      }),
    );
    expect(error.code).toBe("failed");
    expect(error.message).toContain("cannot start");
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("other"),
        tool: "pid",
      }),
    ).toEqual(expect.any(Number));
    expect(extensionHosts.quarantined("test/broken")).toBe(false);
  });

  it("disposes a deactivated plugin's registrations", async () => {
    const extensionHosts = hosts();
    const echo = () =>
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "echo",
      });
    expect(await echo()).toMatchObject({ activations: 1 });
    await extensionHosts.deactivate("app", "test/tools");
    // onDispose reset the counter; the next call activates it again.
    expect(await echo()).toMatchObject({ activations: 1 });
  });

  it("runs only the tools and commands the manifest declares", async () => {
    const extensionHosts = hosts();
    const error = await failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("sneaky"),
        tool: "listed",
      }),
    );
    expect(error.message).toContain("does not declare a tool named hidden");
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        command: "greet",
        input: "there",
      }),
    ).toBe("hi there");
    // A tool and a command are separate names.
    expect(
      (
        await failure(
          extensionHosts.invoke({
            scope: "app",
            plugin: plugin("tools"),
            tool: "greet",
          }),
        )
      ).message,
    ).toContain("no tool named greet");
  });

  it("starts a project's host in its folder and tells plugins which it is", async () => {
    const extensionHosts = hosts();
    const folder = await realpath(root);
    expect(
      await extensionHosts.invoke({
        scope: folder,
        project: folder,
        plugin: plugin("tools"),
        tool: "where",
      }),
    ).toEqual({ project: { folder } });
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "where",
      }),
    ).not.toHaveProperty("project");
  });

  it("switches versions once the running version's calls finish", async () => {
    const extensionHosts = hosts();
    const order: string[] = [];
    const call = (version: 1 | 2, tool: string) =>
      extensionHosts
        .invoke({ scope: "app", plugin: versioned(version), tool })
        .then((value) => {
          order.push(String(value));
          return value;
        });
    expect(await call(1, "which")).toBe("1");
    const slow = call(1, "slow");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await call(2, "which")).toBe("2");
    expect(await slow).toBe("1 finished");
    expect(order).toEqual(["1", "1 finished", "2"]);
    expect(extensionHosts.active("app")["test/versioned"]?.version).toBe(
      "2.0.0",
    );
  });

  it("turns a plugin off even while it switches versions", async () => {
    const extensionHosts = hosts();
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: versioned(1),
        tool: "which",
      }),
    ).toBe("1");
    const slow = failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: versioned(1),
        tool: "slow",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const newer = failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: versioned(2),
        tool: "which",
      }),
    );
    await extensionHosts.deactivate("app", "test/versioned");
    expect((await slow).code).toBe("cancelled");
    expect((await newer).code).toBe("unavailable");
    expect(extensionHosts.active("app")).toEqual({});
  });

  // The heap limit is a V8 flag; under Bun, which runs these tests, hosts run
  // on JavaScriptCore and ignore it.
  it.skipIf(Boolean(process.versions.bun))(
    "counts running out of memory as a crash",
    async () => {
      const extensionHosts = hosts({ maxHeapMb: 32, crashLimit: 1 });
      const error = await failure(
        extensionHosts.invoke({
          scope: "app",
          plugin: plugin("tools"),
          tool: "hog",
          timeoutMs: 20_000,
        }),
      );
      expect(error.code).toBe("crashed");
      expect(extensionHosts.quarantined("test/tools")).toBe(true);
    },
    30_000,
  );

  it("survives messages and values IPC can't carry", async () => {
    const extensionHosts = hosts();
    const pid = () =>
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "pid",
      });
    const before = await pid();
    expect(
      await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "bogus",
      }),
    ).toBe("still here");
    const input = await failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "echo",
        input: 1n,
        timeoutMs: 100,
      }),
    );
    expect(input.code).toBe("failed");
    for (const tool of ["bigint", "huge"])
      expect(
        (
          await failure(
            extensionHosts.invoke({
              scope: "app",
              plugin: plugin("tools"),
              tool,
            }),
          )
        ).code,
      ).toBe("failed");
    // The refused input's time limit passing doesn't stop the host.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await pid()).toBe(before);
    expect(extensionHosts.quarantined("test/tools")).toBe(false);
  });

  it("cancels a turned-off plugin's running calls", async () => {
    const extensionHosts = hosts();
    const waiting = failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "wait",
      }),
    );
    await vi.waitFor(() =>
      expect(extensionHosts.active("app")["test/tools"]?.loaded).toBe(true),
    );
    await extensionHosts.deactivate("app", "test/tools");
    expect((await waiting).code).toBe("cancelled");
    expect(extensionHosts.active("app")).toEqual({});
  });

  it("lets plugins clean up when their host stops", async () => {
    const extensionHosts = hosts();
    await rm(path.join(root, "tools/disposed.txt"), { force: true });
    await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "pid",
    });
    await extensionHosts.stop("app");
    expect(await readFile(path.join(root, "tools/disposed.txt"), "utf8")).toBe(
      "yes",
    );
  });

  it("lets a plugin that is still activating clean up when its host stops", async () => {
    const extensionHosts = hosts({ cancelGraceMs: 2_000 });
    await rm(path.join(root, "slowstart/disposed.txt"), { force: true });
    const call = failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("slowstart"),
        tool: "pid",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await extensionHosts.stop("app");
    expect((await call).code).toBe("crashed");
    expect(
      await readFile(path.join(root, "slowstart/disposed.txt"), "utf8"),
    ).toBe("yes");
  });

  it.skipIf(process.platform === "win32")(
    "stops what a plugin started when its host crashes",
    async () => {
      const extensionHosts = hosts();
      const child = (await extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "spawnChild",
      })) as number;
      const running = () => {
        try {
          process.kill(child, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(running()).toBe(true);
      await vi.waitFor(() => expect(running()).toBe(false), { timeout: 5_000 });
    },
  );

  it("keeps a quarantined plugin off after its crashes are old", async () => {
    const extensionHosts = hosts({ crashLimit: 1, crashWindowMs: 50 });
    await failure(
      extensionHosts.invoke({
        scope: "app",
        plugin: plugin("tools"),
        tool: "crash",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(extensionHosts.quarantined("test/tools")).toBe(true);
  });

  it("starts nothing once disposed", async () => {
    const extensionHosts = hosts();
    await extensionHosts.dispose();
    expect(
      (
        await failure(
          extensionHosts.invoke({
            scope: "app",
            plugin: plugin("tools"),
            tool: "pid",
          }),
        )
      ).message,
    ).toContain("shut down");
  });

  it("answers a plugin's context.game through the app, and ends its sessions with the plugin or host", async () => {
    const extensionHosts = hosts();
    const requests: { caller: { scope: string; plugin: string; generation: number }; request: unknown }[] = [];
    const released: unknown[] = [];
    let cancelled = false;
    extensionHosts.serveGame({
      handle: async (caller, request, signal) => {
        requests.push({ caller, request });
        if (request.operation === "open" && !request.viewport)
          return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { cancelled = true; reject(new Error("gave up")); }));
        if (request.operation === "open" && request.viewport!.width < 240) throw new Error("viewport too small");
        // Opens after the plugin gave up, as if the reply was already on its way.
        if (request.operation === "open" && request.viewport!.width === 999) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { sessionId: "late1", runtime: "web", capabilities: { operations: ["open", "close"] } };
        }
        if (request.operation === "open") return { sessionId: "s1", runtime: "web", capabilities: { operations: ["open", "capture", "close"] } };
        if (request.operation === "capture") return { sessionId: "s1", width: 320 };
        if (request.operation === "actTogether") return request.players.map((player) => ({ sessionId: player.session }));
        return null;
      },
      release: (what) => { released.push(what); },
    });
    const project = path.join(root, "player");
    const player = { ...plugin("player"), game: true };
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "play" })).toEqual({
      id: "s1",
      operations: ["open", "capture", "close"],
      shot: { sessionId: "s1", width: 320 },
    });
    expect(requests.map(({ request }) => request)).toEqual([
      { operation: "open", viewport: { width: 320, height: 240 } },
      { operation: "capture", session: "s1" },
      { operation: "close", session: "s1" },
    ]);
    const generation = requests[0]!.caller.generation;
    expect(requests[0]!.caller).toMatchObject({ scope: project, plugin: "test/player" });
    // Giving up reaches the app; an error comes back as the plugin's.
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "giveUp" })).toBe("enough");
    await vi.waitFor(() => expect(cancelled).toBe(true));
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "refused" })).toBe("viewport too small");
    // Reloading, the network and several players at once each go to the app as one request.
    const before = requests.length;
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "players" })).toBe(2);
    const wait = [{ type: "wait", milliseconds: 10 }];
    expect(requests.slice(before).map(({ request }) => request)).toEqual([
      { operation: "open", viewport: { width: 320, height: 240 }, networkControl: true },
      { operation: "open", viewport: { width: 320, height: 240 }, path: "/?seat=2" },
      { operation: "reload", session: "s1" },
      { operation: "network", session: "s1", online: false },
      { operation: "actTogether", players: [{ session: "s1", actions: wait }, { session: "s1", actions: wait }] },
    ]);
    // A plugin that doesn't ask for it has no context.game.
    const other = path.join(root, "other");
    expect(await extensionHosts.invoke({ scope: other, project: other, plugin: plugin("player"), tool: "play" })).toBe("no game");
    // A session the app opened after the plugin gave up is closed for it.
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "late" })).toBe("too slow");
    await vi.waitFor(() => expect(requests.map(({ request }) => request)).toContainEqual({ operation: "close", session: "late1" }));
    // A plugin's game can be played while it activates.
    const early = path.join(root, "early-player");
    expect(await extensionHosts.invoke({ scope: early, project: early, plugin: { ...plugin("early-player"), game: true }, tool: "early" })).toBe("s1");

    // Unloading the plugin gives up its requests still running before its sessions end.
    cancelled = false;
    expect(await extensionHosts.invoke({ scope: project, project, plugin: player, tool: "hang" })).toBe("waiting");
    await vi.waitFor(() => expect(requests.at(-1)!.request).toEqual({ operation: "open" }));
    await extensionHosts.deactivate(project, "test/player");
    expect(cancelled).toBe(true);
    expect(released).toContainEqual({ scope: project, generation, plugin: "test/player" });
    await extensionHosts.stop(project);
    expect(released).toContainEqual({ scope: project, generation });
  });

  it("keeps one native editor across idle and host replacement until its process exits", async () => {
    const extensionHosts = hosts({ idleMs: 100 });
    const project = await realpath(await mkdtemp(path.join(root, "editor-project-")));
    const request = { scope: project, project, plugin: plugin("editor") };
    const marker = path.join(project, "editor.pid");
    const args = ["-e", "require('node:fs').writeFileSync('editor.pid', String(process.pid)); setInterval(() => {}, 1000)"];
    const launch = () => extensionHosts.invoke({ ...request, tool: "launch", input: { executable: process.execPath, args } });
    const launches = await Promise.allSettled([launch(), launch()]);
    expect(launches.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(launches.find((result) => result.status === "rejected")?.reason.message).toMatch(/already running/);
    await vi.waitFor(async () => expect(Number(await readFile(marker, "utf8"))).toBeGreaterThan(0));
    const pid = Number(await readFile(marker, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await extensionHosts.status()).toHaveLength(1);
    // Keep the old editor alive while a new generation takes over the same scope.
    const terminate = lifecycle.terminateProjectProcess;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const spy = vi.spyOn(lifecycle, "terminateProjectProcess").mockImplementation(async (child) => {
      if (child.pid === pid) await gate;
      await terminate(child);
    });
    const stopping = extensionHosts.stop(project);
    try {
      await expect(launch()).rejects.toThrow(/already running/);
      await expect(extensionHosts.editors.guardRemoval(project)).rejects.toThrow(/close A native engine/);
      expect(extensionHosts.editors.prepareShutdown()).toBe("A native engine");
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      finish();
      await stopping;
      spy.mockRestore();
    }
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });

  it("releases failed and finished starts and keeps an old stop handle scoped to its launch", async () => {
    const extensionHosts = hosts({ idleMs: 1000 });
    const project = await realpath(await mkdtemp(path.join(root, "editor-restart-")));
    const request = { scope: project, project, plugin: plugin("editor") };
    const launch = (executable: string, args: string[]) =>
      extensionHosts.invoke({ ...request, tool: "launch", input: { executable, args } });
    await expect(launch(path.join(project, "missing"), [])).rejects.toThrow(/missing/i);
    await launch(process.execPath, ["-e", ""]);
    await vi.waitFor(() => launch(process.execPath, ["-e", "setInterval(() => {}, 1000)"]));
    await extensionHosts.invoke({ ...request, tool: "stop", input: 1 });
    await expect(launch(process.execPath, ["-e", ""])).rejects.toThrow(/already running/);
    await extensionHosts.invoke({ ...request, tool: "stop", input: 2 });
    const release = await extensionHosts.editors.guardRemoval(project);
    await expect(launch(process.execPath, ["-e", ""])).rejects.toThrow(/project is closing/);
    release();
    await launch(process.execPath, ["-e", ""]);
    await vi.waitFor(async () => expect(await extensionHosts.status()).toEqual([]), { timeout: 4000 });
  });

  it("stops an idle host", async () => {
    const extensionHosts = hosts({ idleMs: 100 });
    await extensionHosts.invoke({
      scope: "app",
      plugin: plugin("tools"),
      tool: "pid",
    });
    expect(await extensionHosts.status()).toHaveLength(1);
    await vi.waitFor(
      async () => expect(await extensionHosts.status()).toEqual([]),
      { timeout: 3_000 },
    );
  });
});

// --- Native plugins in projects ------------------------------------------

/** A native plugin package; later versions can ask for more. */
async function nativePackage(
  version: string,
  options: { network?: string[]; answer?: string; slowActivate?: boolean } = {},
) {
  const dir = path.join(root, `packages/tiles-${version}`);
  await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
  await mkdir(path.join(dir, "tools"), { recursive: true });
  await writeFile(
    path.join(dir, "tools/where.json"),
    JSON.stringify({ type: "object", properties: {} }),
  );
  await writeFile(
    path.join(dir, "tools/count.json"),
    JSON.stringify({
      type: "object",
      properties: { wrong: { type: "boolean" } },
      additionalProperties: false,
    }),
  );
  await writeFile(
    path.join(dir, "tools/rename.json"),
    JSON.stringify({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    }),
  );
  await writeFile(
    path.join(dir, "tools/count-output.json"),
    JSON.stringify({
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    }),
  );
  await writeFile(
    path.join(dir, "index.mjs"),
    `export async function activate(context) {
      ${options.slowActivate ? "await new Promise((resolve) => setTimeout(resolve, 300));" : ""}
      context.registerTool("where", () => ({
        folder: context.project?.folder,
        version: context.version,
        answer: ${JSON.stringify(options.answer ?? "tiles")},
      }));
      context.registerTool("count", (input, call) => {
        call.progress("counting");
        return { n: input.wrong ? "many" : 3 };
      });
      context.registerCommand("tidyUp", () => "tidy");
      context.registerCommand("rename", (input) => "renamed " + input.name);
      context.registerCommand("dataFolder", async () => {
        const { stat } = await import("node:fs/promises");
        return { folder: context.dataFolder, made: (await stat(context.dataFolder)).isDirectory() };
      });
    }`,
  );
  await writeManifest(dir, version, options.network);
  return dir;
}

async function writeManifest(dir: string, version: string, network?: string[]) {
  await writeFile(
    path.join(dir, ".ohmygame-plugin/plugin.json"),
    JSON.stringify({
      id: "acme/tiles",
      version,
      engines: { "ohmygame-api": "^2.0.0" },
      displayName: "Tiles",
      description: "Tile tools.",
      entrypoints: { native: "./index.mjs" },
      capabilities: { native: true, ...(network ? { network } : {}) },
      contributes: {
        tools: [
          {
            name: "where",
            description: "Says where it runs.",
            input: "./tools/where.json",
          },
          {
            name: "count",
            description: "Counts tiles.",
            input: "./tools/count.json",
            output: "./tools/count-output.json",
          },
        ],
        commands: [
          { id: "tidy-up", title: "Tidy up", run: { native: "tidyUp" } },
          { id: "rename", title: "Rename", run: { native: "rename", input: "./tools/rename.json" } },
          { id: "data-folder", title: "Data folder", run: { native: "dataFolder", timeoutSeconds: 120 } },
        ],
      },
    }),
  );
}

async function nativeSetup() {
  const data = await mkdtemp(path.join(tmpdir(), "ohmygame-native-data-"));
  const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-native-project-"));
  const index = new PluginIndex(path.join(data, "plugin-index.json"));
  const grants = new PluginGrants(path.join(data, "plugin-grants.json"));
  await grants.load();
  const extensionHosts = hosts();
  const runtime = new NativePlugins({ index, resolve: (project) => resolveProjectPlugins({ folder: project, index, grants }), hosts: extensionHosts, dataFolder: (id) => path.join(data, "plugin-data", id) });
  const install = async (dir: string) => {
    const result = await index.add(dir);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
  };
  const use = (version: string) =>
    writeProjectFile(
      folder,
      (file) => ({ ...file, plugins: { "acme/tiles": version } }),
      { type: "general", plugins: { "acme/tiles": version } },
    );
  const key = await projectFolderKey(folder);
  const allow = async (allowed: string[] = ["native"]) => {
    await grants.consent("acme/tiles", allowed);
  };
  return {
    data,
    folder,
    key,
    index,
    grants,
    extensionHosts,
    runtime,
    install,
    use,
    allow,
    cleanup: () =>
      Promise.all(
        [data, folder].map((dir) => rm(dir, { recursive: true, force: true })),
      ),
  };
}

describe("native plugins", () => {
  it("loads nothing until the person allows the plugin in the project", async () => {
    const setup = await nativeSetup();
    try {
      await setup.install(await nativePackage("1.0.0"));
      await setup.use("1.0.0");
      const refused = await failure(
        setup.runtime.callTool("acme/tiles:where", { folder: setup.folder }),
      );
      expect(refused.code).toBe("unavailable");
      expect(refused.message).toContain("needs-consent");
      expect(setup.extensionHosts.scopes()).toEqual([]);

      await setup.allow();
      expect(
        await setup.runtime.callTool("acme/tiles:where", {
          folder: setup.folder,
        }),
      ).toEqual({ folder: setup.key, version: "1.0.0", answer: "tiles" });
      expect(
        await setup.runtime.runCommand("acme/tiles:tidy-up", {
          folder: setup.folder,
        }),
      ).toBe("tidy");
      // The plugin's data folder is made before the call, and a command's
      // declared timeout replaces the default.
      const invoke = vi.spyOn(setup.extensionHosts, "invoke");
      expect(
        await setup.runtime.runCommand("acme/tiles:data-folder", {
          folder: setup.folder,
        }),
      ).toEqual({ folder: path.join(setup.data, "plugin-data", "acme/tiles"), made: true });
      expect(invoke.mock.calls[0]![0]).toMatchObject({ timeoutMs: 120_000 });
      invoke.mockRestore();
      // Only what the manifest declares, checked before the host is asked.
      for (const call of [
        () =>
          setup.runtime.callTool("acme/tiles:tidyUp", { folder: setup.folder }),
        () =>
          setup.runtime.callTool("acme/other:where", { folder: setup.folder }),
        () =>
          setup.runtime.runCommand("acme/tiles:where", {
            folder: setup.folder,
          }),
      ])
        expect((await failure(call())).code).toBe("unavailable");
      expect(await setup.runtime.projectStatus(setup.folder)).toEqual([
        {
          id: "acme/tiles",
          version: "1.0.0",
          status: "active",
          quarantined: false,
          loaded: true,
        },
      ]);
    } finally {
      await setup.cleanup();
    }
  });

  it("unloads a plugin the person stops allowing", async () => {
    const setup = await nativeSetup();
    try {
      await setup.install(await nativePackage("1.0.0"));
      await setup.use("1.0.0");
      await setup.allow();
      await setup.runtime.callTool("acme/tiles:where", {
        folder: setup.folder,
      });
      expect(setup.extensionHosts.active(setup.key)).toHaveProperty(
        "acme/tiles",
      );
      await setup.grants.forget("acme/tiles");
      await setup.runtime.refresh();
      expect(setup.extensionHosts.active(setup.key)).toEqual({});
      expect(
        (
          await failure(
            setup.runtime.callTool("acme/tiles:where", {
              folder: setup.folder,
            }),
          )
        ).message,
      ).toContain("needs-consent");
    } finally {
      await setup.cleanup();
    }
  });

  it("refuses a call whose plugin was revoked while it activated", async () => {
    const setup = await nativeSetup();
    try {
      await setup.install(await nativePackage("1.0.0", { slowActivate: true }));
      await setup.use("1.0.0");
      await setup.allow();
      const call = failure(
        setup.runtime.callTool("acme/tiles:where", { folder: setup.folder }),
      );
      await vi.waitFor(() =>
        expect(setup.extensionHosts.active(setup.key)).toHaveProperty(
          "acme/tiles",
        ),
      );
      await setup.grants.forget("acme/tiles");
      await setup.runtime.refreshProject(setup.folder);
      expect((await call).code).toBe("unavailable");
      expect(setup.extensionHosts.active(setup.key)).toEqual({});
    } finally {
      await setup.cleanup();
    }
  });

  it("moves a running project to the new installation", async () => {
    const setup = await nativeSetup();
    try {
      await setup.install(await nativePackage("1.0.0"));
      await setup.use("1.0.0");
      await setup.allow();
      const where = () =>
        setup.runtime.callTool("acme/tiles:where", { folder: setup.folder });
      expect(await where()).toMatchObject({ version: "1.0.0" });
      expect((await setup.index.add(await nativePackage("1.1.0", { answer: "newer" }), { replace: true })).ok).toBe(true);
      await setup.runtime.refreshProject(setup.folder);
      expect(setup.extensionHosts.active(setup.key)).toEqual({});
      expect(await where()).toEqual({
        folder: setup.key,
        version: "1.1.0",
        answer: "newer",
      });
    } finally {
      await setup.cleanup();
    }
  });

  it("asks again when a package changed on disk wants more", async () => {
    const setup = await nativeSetup();
    try {
      const dir = await nativePackage("1.0.0");
      await setup.install(dir);
      await setup.use("1.0.0");
      await setup.allow();
      await writeManifest(dir, "1.0.0", ["api.example.com"]);
      const refused = await failure(
        setup.runtime.callTool("acme/tiles:where", { folder: setup.folder }),
      );
      expect(refused.message).toContain("needs-consent");
      expect(setup.extensionHosts.scopes()).toEqual([]);
    } finally {
      await setup.cleanup();
    }
  });
});

describe("plugin tools", () => {
  it("registers a project's plugin tools once for every agent", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-tools-"));
    const folder = await mkdtemp(
      path.join(tmpdir(), "ohmygame-tools-project-"),
    );
    const services = new PluginServices({
      directory: data,
      hosts: { callTimeoutMs: 5_000, cancelGraceMs: 200 },
    });
    try {
      expect(await services.agentTools(folder)).toEqual([]);
      const installed = await services.index.add(await nativePackage("1.0.0"));
      expect(installed.ok).toBe(true);
      await writeProjectFile(folder, (file) => file, {
        type: "general",
        plugins: { "acme/tiles": "1.0.0" },
      });
      // Asked for but not allowed: no tools.
      expect(await services.agentTools(folder)).toEqual([]);
      const key = await projectFolderKey(folder);
      await services.grants.consent("acme/tiles", ["native"]);

      const tools = await services.agentTools(folder);
      expect(tools.map((tool) => tool.name)).toEqual([
        "acme__tiles__where",
        "acme__tiles__count",
      ]);
      const count = tools[1]!;
      expect(count).toMatchObject({
        label: "Tiles: count",
        description: "Counts tiles.",
        namespace: { name: "acme__tiles" },
        outputSchema: { required: ["n"] },
      });
      const updates: string[] = [];
      const result = await count.execute(
        "call-1",
        {},
        undefined,
        (update) =>
          updates.push(
            String(
              update.details &&
                (update.details as { progress?: string }).progress,
            ),
          ),
        undefined as never,
      );
      expect(result).toMatchObject({
        content: [{ type: "text", text: '{\n  "n": 3\n}' }],
        structuredContent: { n: 3 },
      });
      expect(updates).toEqual(["counting"]);
      await expect(
        count.execute(
          "call-2",
          { wrong: true },
          undefined,
          undefined,
          undefined as never,
        ),
      ).rejects.toThrow("doesn't match its output schema");
      // Commands call tools through the same checks as agents.
      const entry = services.index.get("acme/tiles", "1.0.0")!;
      await expect(
        services.callTool(entry, "count", { folder, input: { wrong: "yes" } }),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("input schema") });
      await expect(
        services.callTool(entry, "count", { folder, input: { wrong: true } }),
      ).rejects.toMatchObject({ statusCode: 502 });
      expect(await services.callTool(entry, "count", { folder })).toEqual({ n: 3 });
      // A page's input reaches a native command only through the schema it declares.
      const command = (id: string) => entry.manifest.contributes!.commands!.find((item) => item.id === id)!;
      expect(await services.runCommand(entry, command("rename"), { folder, input: { name: "map" } })).toBe("renamed map");
      await expect(services.runCommand(entry, command("rename"), { folder })).rejects.toMatchObject({ statusCode: 400 });
      await expect(services.runCommand(entry, command("tidy-up"), { folder, input: {} })).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining("takes no input"),
      });
      expect(await services.runCommand(entry, command("tidy-up"), { folder })).toBe("tidy");

      // The coding agents and external agents get the same definitions.
      const bridge = new ToolBridge(tools);
      expect(bridge.names).toContain("acme__tiles__where");
      const bridged = await bridge.call("acme__tiles__where", {}, "call-3");
      const [bridgedText] = (bridged.result as { content: { text: string }[] }).content;
      expect(JSON.parse(bridgedText!.text)).toMatchObject({ folder: key });
      expect(
        bridge.list("all").find((tool) => tool.name === "acme__tiles__count"),
      ).toMatchObject({ outputSchema: { required: ["n"] } });
      expect(
        (await bridge.call("acme__tiles__count", {}, "call-5")).result,
      ).toMatchObject({ structuredContent: { n: 3 } });

      // A newer version makes older definitions refuse to run, and tells listeners.
      const changes: Array<string | undefined> = [];
      services.onChange((changed) => changes.push(changed));
      expect((await services.install(await nativePackage("1.1.0"))).ok).toBe(
        true,
      );
      expect(changes).toContain(undefined);
      // Stop the folder watcher, which drops a report it still owes for an
      // earlier write and waits for one already sent, so only the method
      // itself can report this one. Asking for the project's tools below
      // watches the folder again.
      await services.closeProject(folder);
      changes.length = 0;
      await services.setProjectPlugin(folder, "acme/tiles", true);
      expect(changes).toEqual([folder]);
      await expect(
        count.execute("call-6", {}, undefined, undefined, undefined as never),
      ).rejects.toThrow("is now 1.1.0");
      expect(
        (await services.agentTools(folder)).map((tool) => tool.name),
      ).toContain("acme__tiles__count");
      // Editing ohmygame.json outside OhMyGame counts too. On macOS a watcher
      // just started can miss the first event, so the edit is made again
      // until it is seen.
      changes.length = 0;
      await vi.waitFor(
        async () => {
          await writeFile(
            path.join(folder, "ohmygame.json"),
            JSON.stringify({ type: "general", plugins: { "acme/tiles": false } }),
          );
          expect(changes).toContain(folder);
        },
        { timeout: 10_000, interval: 500 },
      );
      const refused = await bridge.call(
        "acme__tiles__count",
        { wrong: "yes" },
        "call-4",
      );
      expect(refused.isError).toBe(true);
    } finally {
      await services.close();
      await Promise.all(
        [data, folder].map((dir) => rm(dir, { recursive: true, force: true })),
      );
    }
  });
});

// --- Project types --------------------------------------------------------

/** A plugin project type with a template, recognized by `board.txt`, built for the web. */
async function boardPackage(build: "good" | "outside" | "empty") {
  const dir = path.join(root, `packages/board-${build}`);
  await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
  await mkdir(path.join(dir, "templates/board/levels"), { recursive: true });
  await writeFile(path.join(dir, "templates/board/board.txt"), "board");
  await writeFile(path.join(dir, "templates/board/levels/one.txt"), "1");
  // The host writes the project file; a template's own is skipped.
  await writeFile(path.join(dir, "templates/board/ohmygame.json"), "{}");
  await writeFile(
    path.join(dir, "index.mjs"),
    `import { mkdir, writeFile } from "node:fs/promises";
    import path from "node:path";
    export function activate(context) {
      context.registerProjectType("board", {
        buildWeb: async (_input, call) => {
          call.progress("building");
          const folder = path.join(context.project.folder, ".ohmygame/build/web");
          await mkdir(folder, { recursive: true });
          ${build === "empty" ? "" : 'await writeFile(path.join(folder, "index.html"), "<p>board</p>");'}
          return { folder: ${JSON.stringify(build === "outside" ? ".." : ".ohmygame/build/web")} };
        },
      });
    }`,
  );
  await writeFile(
    path.join(dir, ".ohmygame-plugin/plugin.json"),
    JSON.stringify({
      id: "acme/board",
      version: "1.0.0",
      engines: { "ohmygame-api": "^2.0.0" },
      displayName: "Board",
      description: "Board games.",
      entrypoints: { native: "./index.mjs" },
      capabilities: { native: true },
      contributes: {
        projectTypes: [
          {
            id: "board",
            title: "%board.title%",
            template: "./templates/board/",
            recognize: { files: ["board.txt"] },
            preview: "web-build",
          },
        ],
      },
    }),
  );
  await mkdir(path.join(dir, "locales"), { recursive: true });
  await writeFile(
    path.join(dir, "locales/en.json"),
    JSON.stringify({ "board.title": "Board game" }),
  );
  await writeFile(
    path.join(dir, "locales/zh-CN.json"),
    JSON.stringify({ "board.title": "桌游" }),
  );
  return dir;
}

describe("project types", () => {
  const setup = async (build: "good" | "outside" | "empty" = "good") => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-types-data-"));
    const parent = await mkdtemp(path.join(tmpdir(), "ohmygame-types-"));
    const services = new PluginServices({
      directory: data,
      hosts: { callTimeoutMs: 5_000, cancelGraceMs: 200 },
    });
    const installed = await services.install(await boardPackage(build));
    if (!installed.ok) throw new Error(JSON.stringify(installed.issues));
    await services.consent("acme/board", ["native"]);
    return {
      services,
      parent,
      cleanup: async () => {
        await services.close();
        await Promise.all(
          [data, parent].map((dir) =>
            rm(dir, { recursive: true, force: true }),
          ),
        );
      },
    };
  };

  it("lists, creates, recognizes and builds a plugin type's projects", async () => {
    const { services, parent, cleanup } = await setup();
    try {
      const types = await availableProjectTypes(services, "zh-CN");
      expect(types.map((type) => type.id)).toEqual([
        "general",
        "acme/board:board",
      ]);
      const board = types[1]!;
      expect(board).toMatchObject({
        title: "桌游",
        preview: "web-build",
        plugin: { id: "acme/board", version: "1.0.0" },
        creates: "template",
      });
      expect(projectKind(board)).toEqual({
        kind: "general",
        pluginType: {
          id: "acme/board:board",
          plugin: "acme/board",
          preview: "web-build",
        },
      });

      const busy = path.join(parent, "busy");
      await mkdir(busy);
      await writeFile(path.join(busy, "notes.txt"), "mine");
      await expect(
        createTypedProject({
          folder: busy,
          type: board.id,
          name: "Busy",
          services,
        }),
      ).rejects.toThrow("needs an empty folder");
      expect(await readFile(path.join(busy, "notes.txt"), "utf8")).toBe("mine");

      const folder = path.join(parent, "new");
      await createTypedProject({
        folder,
        type: board.id,
        name: "New",
        services,
      });
      expect(
        JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8")),
      ).toMatchObject({
        type: "acme/board:board",
        plugins: { "acme/board": "1.0.0" },
      });
      expect(await readFile(path.join(folder, "levels/one.txt"), "utf8")).toBe(
        "1",
      );
      expect(
        (await recognizeProjectTypes(folder, services)).map((type) => type.id),
      ).toEqual(["acme/board:board"]);
      expect(await recognizeProjectTypes(busy, services)).toEqual([]);

      const progress: string[] = [];
      const build = await buildWebPreview({
        folder,
        services,
        onProgress: (message) => progress.push(message),
      });
      expect(build).toEqual({
        directory: path.join(await realpath(folder), ".ohmygame/build/web"),
        entry: "index.html",
      });
      expect(progress).toContain("building");
      // A core type isn't built.
      const plain = path.join(parent, "plain");
      await createTypedProject({
        folder: plain,
        type: "general",
        name: "Plain",
        services,
      });
      expect(await buildWebPreview({ folder: plain, services })).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it("updates existing projects' preview modes and reports a type the installed version drops", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-types-app-"));
    const v1 = await boardPackage("good");
    const update = path.join(root, "packages/board-native");
    await cp(v1, update, { recursive: true });
    const manifestPath = path.join(update, ".ohmygame-plugin/plugin.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.version = "2.0.0";
    manifest.contributes.projectTypes[0].preview = "native";
    await writeFile(manifestPath, JSON.stringify(manifest));

    async function install(source: string) {
      const services = new PluginServices({ directory: path.join(data, "plugin-store") });
      try { return await services.installManaged(source); } finally { await services.close(); }
    }

    const first = await install(v1);
    let app = createApp({ dataDirectory: data });
    try {
      const project = (await app.inject({ method: "POST", url: "/projects", payload: { projectType: "acme/board:board", name: "Board" } })).json();
      const file = path.join(project.workspacePath, "ohmygame.json");
      expect(project.pluginType.preview).toBe("web-build");
      // The file names 1.0.0, which no longer selects a package after the update.
      expect(JSON.parse(await readFile(file, "utf8")).plugins["acme/board"]).toBe("1.0.0");
      await app.close();
      await install(update);
      await expect(readFile(path.join(first.root, ".ohmygame-plugin/plugin.json"))).rejects.toMatchObject({ code: "ENOENT" });

      const listed = () => app.inject({ method: "GET", url: `/projects/${project.id}` }).then((reply) => reply.json());
      const plugins = () => app.inject({ method: "GET", url: `/projects/${project.id}/plugins` }).then((reply) => reply.json().plugins);
      app = createApp({ dataDirectory: data });
      expect((await listed()).pluginType.preview).toBe("native");
      expect(await plugins()).toContainEqual(expect.objectContaining({ id: "acme/board", used: "2.0.0", status: "active" }));

      await app.close();
      manifest.version = "3.0.0";
      manifest.contributes.projectTypes[0].id = "new-board";
      await writeFile(manifestPath, JSON.stringify(manifest));
      await install(update);
      app = createApp({ dataDirectory: data });
      expect(await plugins()).toContainEqual(expect.objectContaining({ id: "acme/board", providesType: true, used: "3.0.0", status: "not-applicable" }));
    } finally {
      await app.close();
      await rm(data, { recursive: true, force: true });
    }
  });

  it("runs a native type's game for game_use through its project's host", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-types-game-"));
    const dir = path.join(root, "packages/board-game");
    await cp(await boardPackage("good"), dir, { recursive: true });
    const manifestPath = path.join(dir, ".ohmygame-plugin/plugin.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.engines["ohmygame-api"] = "^2.3.0";
    Object.assign(manifest.contributes.projectTypes[0], { preview: "native", gameUse: { operations: ["captureFrame"], maxFrame: 600 } });
    await writeFile(manifestPath, JSON.stringify(manifest));
    const png = (await sharp({ create: { width: 320, height: 240, channels: 3, background: "#3070c0" } }).png().toBuffer()).toString("base64");
    await writeFile(
      path.join(dir, "index.mjs"),
      `import { writeFile } from "node:fs/promises";
      let opened = 0;
      export function activate(context) {
        context.registerProjectType("board", {
          gameUse: async (input) => {
            if (input.operation === "open") return { session: "board-" + ++opened, viewport: { width: 320, height: 240 } };
            if (input.operation === "captureFrame") {
              await writeFile(input.output, Buffer.from(${JSON.stringify(png)}, "base64"));
              return { frame: input.frame };
            }
            return {};
          },
        });
      }`,
    );
    const services = new PluginServices({ directory: data, hosts: { callTimeoutMs: 5_000, cancelGraceMs: 200, idleMs: 100 } });
    try {
      const installed = await services.install(dir);
      if (!installed.ok) throw new Error(JSON.stringify(installed.issues));
      await services.consent("acme/board", ["native"]);
      const folder = path.join(data, "game");
      await createTypedProject({ folder, type: "acme/board:board", name: "Game", services });
      const found = await projectGameUse(folder, services);
      expect(found).toEqual({ provider: "acme/board:board", version: "1.0.0", spec: { operations: ["captureFrame"], maxFrame: 600 } });
      const runtime = new PluginGameRuntime({ ...found!, hooks: projectGameHooks(folder, services, found!) });
      const opened = await runtime.request({ operation: "open", target: { runtime: "plugin", provider: found!.provider, projectPath: folder } });
      if (opened.operation !== "open") throw new Error("not opened");
      expect(opened.snapshot.viewport).toEqual({ width: 320, height: 240 });
      const generation = await services.native.hostGeneration(folder);
      // The open session keeps the host running past its idle time.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await services.native.hostGeneration(folder)).toBe(generation);
      const captured = await runtime.request({ operation: "captureFrame", sessionId: opened.snapshot.sessionId, frame: 30 });
      expect(captured).toMatchObject({ operation: "captureFrame", capture: { width: 320, height: 240, source: "fresh-run", frame: 30 } });
      // A host that stopped took the session with it.
      await services.native.closeProject(folder);
      await expect(runtime.request({ operation: "captureFrame", sessionId: opened.snapshot.sessionId, frame: 30 })).rejects.toThrow("restarted");
      runtime.close();
    } finally {
      await services.close();
      await rm(data, { recursive: true, force: true });
    }
  });

  it("takes on a folder that already holds the type's files without overwriting them", async () => {
    const { services, parent, cleanup } = await setup();
    try {
      const folder = path.join(parent, "existing");
      await mkdir(folder);
      await expect(
        adoptTypedProject({ folder, type: "acme/board:board", services }),
      ).rejects.toThrow("doesn't look like");
      await writeFile(path.join(folder, "board.txt"), "my board");
      await adoptTypedProject({ folder, type: "acme/board:board", services });
      expect(await readFile(path.join(folder, "board.txt"), "utf8")).toBe(
        "my board",
      );
      expect(
        JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8")),
      ).toMatchObject({ type: "acme/board:board", plugins: { "acme/board": "1.0.0" } });
      expect(await buildWebPreview({ folder, services })).toMatchObject({
        entry: "index.html",
      });

      // A fresh clone already has the file: its type plugin is allowed in the
      // folder at the version it pins, and the file stays as it is.
      const clone = path.join(parent, "clone");
      await mkdir(clone);
      const cloned = JSON.stringify({ type: "acme/board:board", plugins: { "acme/board": "1.0.0" } });
      await writeFile(path.join(clone, "ohmygame.json"), cloned);
      await writeFile(path.join(clone, "board.txt"), "cloned board");
      await adoptTypedProject({ folder: clone, type: "acme/board:board", services });
      expect(await readFile(path.join(clone, "ohmygame.json"), "utf8")).toBe(cloned);
      expect(await projectKindAt(clone, services)).toMatchObject({
        pluginType: { preview: "web-build" },
      });
      expect(await buildWebPreview({ folder: clone, services })).toMatchObject({
        entry: "index.html",
      });

      // A project file that names another type is the folder's own.
      await writeFile(
        path.join(folder, "ohmygame.json"),
        JSON.stringify({ type: "general" }),
      );
      await expect(
        adoptTypedProject({ folder, type: "acme/board:board", services }),
      ).rejects.toThrow("says it is general");
    } finally {
      await cleanup();
    }
  });

  it("refuses a web build outside its project or without its page", async () => {
    for (const [build, message] of [
      ["outside", "is not in the project folder"],
      ["empty", "has no index.html"],
    ] as const) {
      const { services, parent, cleanup } = await setup(build);
      try {
        const folder = path.join(parent, "game");
        await createTypedProject({
          folder,
          type: "acme/board:board",
          name: "Game",
          services,
        });
        await expect(buildWebPreview({ folder, services })).rejects.toThrow(
          message,
        );
      } finally {
        await cleanup();
      }
    }
  });
});

describe("plugin settings and commands", () => {
  it("sends settings with each call, keeps secrets from the page and lists commands", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "ohmygame-plugin-settings-"));
    const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-settings-project-"));
    const dir = path.join(root, "packages/keys");
    await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
    await mkdir(path.join(dir, "tools"), { recursive: true });
    await writeFile(
      path.join(dir, "tools/empty.json"),
      JSON.stringify({ type: "object", properties: {} }),
    );
    await writeFile(
      path.join(dir, "index.mjs"),
      `export function activate(context) {
        context.registerTool("settings", (_input, call) => call.configuration);
        context.registerTool("leak", () => { throw new Error("The service refused s3cret"); });
      }`,
    );
    await writeFile(
      path.join(dir, ".ohmygame-plugin/plugin.json"),
      JSON.stringify({
        id: "acme/keys",
        version: "1.0.0",
        engines: { "ohmygame-api": "^2.0.0" },
        displayName: "Keys",
        description: "Settings.",
        entrypoints: { native: "./index.mjs" },
        capabilities: { native: true },
        configuration: {
          engine: { type: "path", title: "Engine" },
          mode: { type: "select", title: "Mode", options: ["fast", "safe"], default: "safe" },
          token: { type: "secret", title: "Token" },
        },
        contributes: {
          tools: [
            { name: "settings", description: "Echoes settings.", input: "./tools/empty.json" },
            { name: "leak", description: "Fails with the token.", input: "./tools/empty.json" },
          ],
          commands: [
            { id: "check", title: "Check", run: { tool: "settings" }, slots: [{ slot: "project.menu", when: "project.plugin('acme/keys')" }, { slot: "home.starters" }] },
            { id: "ask", title: "Ask", slash: "ask", run: { prompt: "Check the settings." }, slots: [{ slot: "home.starters", when: "platform == 'darwin'" }] },
          ],
          previewDevices: [{ id: "handheld", title: "Handheld", width: 800, height: 480 }],
          inputMaps: [{ id: "pad", title: "Pad", buttons: { a: "Space", start: "Enter" }, sticks: { left: { left: "ArrowLeft", right: "ArrowRight" } } }],
          previewFilters: [{ id: "grey", title: "Grey", source: "Rec. 709 luma", colorSpace: "linearRGB", matrix: [[0.2126, 0.7152, 0.0722], [0.2126, 0.7152, 0.0722], [0.2126, 0.7152, 0.0722]] }],
        },
      }),
    );
    const services = new PluginServices({ directory: data, hosts: { callTimeoutMs: 5_000, cancelGraceMs: 200 } });
    try {
      expect((await services.install(dir)).ok).toBe(true);
      await services.consent("acme/keys", ["native"]);
      await writeProjectFile(folder, (file) => file, { type: "general" });
      await setProjectPlugin({ folder, id: "acme/keys", on: true, index: services.index, grants: services.grants });
      const call = () => services.native.callTool("acme/keys:settings", { folder });
      expect(await call()).toEqual({ mode: "safe" });

      await expect(services.configure("acme/keys", { mode: "slow" })).rejects.toThrow("must be one of");
      await expect(services.configure("acme/keys", { engine: "relative/godot" })).rejects.toThrow("absolute path");
      await services.configure("acme/keys", { engine: "/opt/engine", token: "s3cret" });
      // Without `capabilities.secrets`, native code never sees the token.
      expect(await call()).toEqual({ engine: "/opt/engine", mode: "safe" });
      // Its errors reach a toast, a page or an agent with saved secrets taken out, as its log does.
      await expect(services.callTool(services.index.get("acme/keys")!, "leak", { folder })).rejects.toThrow("The service refused [redacted]");
      expect(services.values.view(services.index.get("acme/keys")!)).toEqual({
        engine: { type: "path", value: "/opt/engine" },
        mode: { type: "select", value: "safe" },
        token: { type: "secret", configured: true },
      });
      // The file holds secrets, so only the person can read it.
      if (process.platform !== "win32")
        expect((await stat(path.join(data, "configuration.json"))).mode & 0o077).toBe(0);
      // A version that declares the token as plain text never sees the secret.
      const entry = services.index.get("acme/keys")!;
      const retyped = structuredClone(entry);
      (retyped.manifest.configuration as Record<string, unknown>).token = { type: "text", title: "Token" };
      expect(services.values.view(retyped).token).toEqual({ type: "text", value: null });
      expect(services.values.forNative(retyped)).not.toHaveProperty("token");
      await services.configure("acme/keys", { engine: null });
      expect(await call()).toEqual({ mode: "safe" });

      const commands = await services.commands(folder);
      expect(commands.map((command) => [command.id, command.slash ?? null])).toEqual([
        ["acme/keys:check", null],
        ["acme/keys:ask", "ask"],
      ]);
      expect(commands[0]!.slots).toEqual([{ slot: "project.menu", when: "project.plugin('acme/keys')" }, { slot: "home.starters" }]);
      // Home shows only prompts, which fill the box; a tool has no project there to run in.
      expect(await services.starters()).toEqual({ plugins: [], commands: [] });
      await services.setEveryProject("acme/keys", true);
      expect(await services.starters()).toEqual({ plugins: ["acme/keys"], commands: [
        { id: "acme/keys:ask", plugin: "acme/keys", title: "Ask", slots: [{ slot: "home.starters", when: "platform == 'darwin'" }], run: { prompt: "Check the settings." } },
      ] });
      expect((await services.projectCommand(folder, "acme/keys:check"))?.command.run).toEqual({ tool: "settings" });
      expect(await services.projectCommand(folder, "acme/keys:nothing")).toBeUndefined();
      expect(await services.preview(folder)).toEqual({
        devices: [{ id: "acme/keys:handheld", plugin: "acme/keys", title: "Handheld", width: 800, height: 480 }],
        filters: [{ id: "acme/keys:grey", plugin: "acme/keys", title: "Grey", source: "Rec. 709 luma", colorSpace: "linearRGB", matrix: [[0.2126, 0.7152, 0.0722], [0.2126, 0.7152, 0.0722], [0.2126, 0.7152, 0.0722]] }],
        // Ready for the preview's bridge: button indexes and axis directions.
        inputMaps: [{ id: "acme/keys:pad", plugin: "acme/keys", title: "Pad", map: { buttons: [[0, "Space"], [9, "Enter"]], axes: [[0, -1, "ArrowLeft"], [0, 1, "ArrowRight"]], deadZone: 0.5 } }],
      });
    } finally {
      await services.close();
      await Promise.all([data, folder].map((item) => rm(item, { recursive: true, force: true })));
    }
  });
});

// --- Hooks -------------------------------------------------------------------

/** A native plugin that hears `hooks`, with `code` as its activate's body. */
async function hookPackage(name: string, hooks: string[], code: string) {
  const dir = path.join(root, `packages/hooks-${name}`);
  await mkdir(path.join(dir, ".ohmygame-plugin"), { recursive: true });
  await writeFile(path.join(dir, "index.mjs"), `export async function activate(context) {\n${code}\n}`);
  await writeFile(
    path.join(dir, ".ohmygame-plugin/plugin.json"),
    JSON.stringify({
      id: `acme/${name}`,
      version: "1.0.0",
      engines: { "ohmygame-api": "^2.3.0" },
      displayName: name,
      description: "Hears about the project.",
      entrypoints: { native: "./index.mjs" },
      capabilities: { native: true },
      contributes: { hooks },
    }),
  );
  return dir;
}

async function hookSetup(packages: string[], options: { onLog?: NonNullable<ConstructorParameters<typeof ExtensionHosts>[0]>["onLog"]; toolMs?: number } = {}) {
  const data = await mkdtemp(path.join(tmpdir(), "ohmygame-hooks-data-"));
  const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-hooks-project-"));
  const index = new PluginIndex(path.join(data, "plugin-index.json"));
  const grants = new PluginGrants(path.join(data, "plugin-grants.json"));
  await grants.load();
  const resolve = (project: string) => resolveProjectPlugins({ folder: project, index, grants });
  const runtime = new NativePlugins({ index, resolve, hosts: hosts({ onLog: options.onLog }), dataFolder: (id) => path.join(data, "plugin-data", id) });
  const ids: string[] = [];
  for (const dir of packages) {
    const result = await index.add(dir);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    ids.push(result.entry.id);
  }
  const plugins = Object.fromEntries(ids.map((id) => [id, "1.0.0"]));
  await writeProjectFile(folder, (file) => ({ ...file, plugins }), { type: "general", plugins });
  const key = await projectFolderKey(folder);
  for (const id of ids) await grants.consent(id, ["native"]);
  const notices: PluginNotice[] = [];
  const errors: Array<{ plugin: string; event: string; message: string }> = [];
  const hooks = new PluginHooks({
    resolve,
    native: runtime,
    timeouts: { toolMs: options.toolMs },
    onNotice: (_folder, notice) => notices.push(notice),
    onError: (plugin, event, error) => errors.push({ plugin, event, message: error instanceof Error ? error.message : String(error) }),
  });
  return {
    folder,
    key,
    runtime,
    hooks,
    notices,
    errors,
    cleanup: () => Promise.all([data, folder].map((dir) => rm(dir, { recursive: true, force: true }))),
  };
}

const STYLE_PACK = `
  context.registerHook("image.beforeGenerate", (input) => ({
    prompt: input.prompt + ", pixel art, 16 colours",
    ...(input.resolution ? { aspectRatio: "16:9" } : {}),
  }));`;

/** Checks the files a turn changed for anything that looks like a key. */
const SECRET_CHECK = `
  const { readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  context.registerHook("turn.completed", async (input) => {
    const found = [];
    for (const change of input.changes) {
      if (change.kind === "removed") continue;
      const text = await readFile(path.join(context.project.folder, change.path), "utf8");
      if (/sk-[A-Za-z0-9]{20,}/.test(text)) found.push(change.path);
    }
    return found.length ? { notice: "Possible secret in " + found.join(", "), tone: "danger" } : undefined;
  });`;

describe("plugin hooks", () => {
  it("runs tool gates in the real extension host, isolates arguments and times out a hanging handler", async () => {
    const setup = await hookSetup([await hookPackage("tool-guard", ["tool.beforeCall", "tool.afterCall"], `
      context.registerHook("tool.beforeCall", (input) => {
        if (input.tool === "hang") return new Promise(() => {});
        if (input.tool === "invalid") return { decision: ["deny"], reason: "Stop" };
        input.args.value = "changed";
        return { decision: "ask", reason: "Control the desktop" };
      });
      context.registerHook("tool.afterCall", (input) => ({ notice: input.status + ": " + input.text }));
    `)], { toolMs: 100 });
    try {
      const approve = vi.fn(async () => true);
      const gates = setup.hooks.tools(setup.folder, approve);
      const input = { callId: "one", tool: "echo", args: { value: "original" }, source: "agent" as const };
      await gates.before(input);
      expect(input.args.value).toBe("original");
      expect(approve).toHaveBeenCalledWith("acme/tool-guard", input, "Control the desktop", undefined);
      await gates.after({ ...input, status: "succeeded", text: "done" });
      expect(setup.notices).toContainEqual({ plugin: "acme/tool-guard", message: "succeeded: done", tone: "default" });
      await expect(gates.before({ ...input, tool: "invalid" })).rejects.toThrow(/must return/);
      await expect(gates.before({ ...input, tool: "hang" })).rejects.toThrow(/timed out/);
    } finally { await setup.cleanup(); }
  });

  it("lets a style pack change an image's prompt and settings, and records it", async () => {
    const setup = await hookSetup([await hookPackage("style", ["image.beforeGenerate"], STYLE_PACK)]);
    try {
      const configured = await setup.hooks.beforeImage(setup.folder, { prompt: "a knight", resolution: "1K", aspectRatio: "1:1" });
      expect(configured).toEqual({
        prompt: "a knight, pixel art, 16 colours",
        resolution: "1K",
        aspectRatio: "16:9",
        requestedPrompt: "a knight",
        pluginChanges: [{ plugin: "acme/style", version: "1.0.0", fields: ["prompt", "aspectRatio"] }],
      });
      const sized = await setup.hooks.beforeImage(setup.folder, { prompt: "a castle", size: "1024x1024" });
      expect(sized).toMatchObject({ prompt: "a castle, pixel art, 16 colours", size: "1024x1024", pluginChanges: [{ fields: ["prompt"] }] });
      expect(setup.errors).toEqual([]);
    } finally {
      await setup.cleanup();
    }
  });

  it("refuses an image change a plugin may not make, and keeps the request", () => {
    const sized = { prompt: "a cat", size: "1024x1024" } as const;
    // A sized request can't switch to resolution and aspect ratio.
    expect(() => applyImageChange(sized, { aspectRatio: "16:9" })).toThrow("uses size");
    expect(() => applyImageChange(sized, { images: [] })).toThrow("can't change images");
    expect(() => applyImageChange(sized, { prompt: "" })).toThrow("prompt");
    expect(() => applyImageChange(sized, { size: "999x999" })).toThrow("size must be one of");
    expect(() => applyImageChange(sized, "pixel art")).toThrow("object of changes");
    expect(applyImageChange(sized, undefined)).toEqual({ request: sized, fields: [] });
    // Setting what is already there changes nothing.
    expect(applyImageChange(sized, { prompt: "a cat", size: "1024x1024" }).fields).toEqual([]);
    expect(applyImageChange(sized, { imageModel: { provider: "openai", id: "gpt-image-1", extra: true } })).toEqual({
      request: { ...sized, imageModel: { provider: "openai", id: "gpt-image-1" } },
      fields: ["imageModel"],
    });
  });

  it("tells plugins that hear an event, shows their notices, and survives one that fails", async () => {
    const logged: Array<[string, string]> = [];
    const setup = await hookSetup([
      await hookPackage("secrets", ["turn.completed"], SECRET_CHECK),
      await hookPackage("broken", ["turn.completed", "asset.added"], `context.registerHook("turn.completed", () => { throw new Error("broken on purpose"); });`),
      await hookPackage("style", ["image.beforeGenerate"], STYLE_PACK),
    ], { onLog: (id, entry) => logged.push([id, `${entry.source}: ${entry.text}`]) });
    try {
      await writeFile(path.join(setup.folder, "config.js"), `export const key = "sk-${"a".repeat(24)}";\n`);
      await writeFile(path.join(setup.folder, "game.js"), "export const speed = 3;\n");
      const invoke = vi.spyOn(setup.runtime, "hook");
      await setup.hooks.notify(setup.folder, "turn.completed", {
        conversationId: "c1",
        status: "completed",
        changes: [{ path: "config.js", kind: "added" }, { path: "game.js", kind: "modified" }],
      });
      expect(setup.notices).toEqual([{ plugin: "acme/secrets", message: "Possible secret in config.js", tone: "danger" }]);
      expect(setup.errors).toEqual([{ plugin: "acme/broken", event: "turn.completed", message: "broken on purpose" }]);
      // The failure is in the plugin's log, named as a hook.
      expect(logged).toContainEqual(["acme/broken", "call: Hook turn.completed failed: broken on purpose"]);
      // Only the plugins that hear the event are asked; the style pack isn't.
      expect(invoke.mock.calls.map(([id]) => id).sort()).toEqual(["acme/broken", "acme/secrets"]);
      // A plugin that lists an event but never registered a handler fails quietly.
      await setup.hooks.notify(setup.folder, "asset.added", { path: "assets/a.png", origin: "generated" });
      expect(setup.errors.at(-1)).toMatchObject({ plugin: "acme/broken", event: "asset.added" });
      // Hearing an event the manifest doesn't list is refused before the host is asked.
      expect((await failure(setup.runtime.hook("acme/secrets", "build.started", { folder: setup.folder }))).code).toBe("unavailable");
    } finally {
      await setup.cleanup();
    }
  });

  it("refuses to register a hook the manifest doesn't list", async () => {
    const setup = await hookSetup([await hookPackage("probe", ["turn.completed"], `
      let refused = "registered";
      try {
        context.registerHook("build.started", () => {});
      } catch (error) {
        refused = error.message;
      }
      context.registerHook("turn.completed", () => ({ notice: refused }));`)]);
    try {
      await setup.hooks.notify(setup.folder, "turn.completed", { conversationId: "c1", status: "completed", changes: [] });
      expect(setup.notices).toEqual([{ plugin: "acme/probe", message: "acme/probe does not declare a hook named build.started", tone: "default" }]);
      expect(await setup.hooks.listeners(setup.folder, "build.started")).toEqual([]);
      expect((await setup.hooks.listeners(setup.folder, "turn.completed")).map((entry) => entry.id)).toEqual(["acme/probe"]);
    } finally {
      await setup.cleanup();
    }
  });

  it("watches a project's files, leaving out tools' own folders", async () => {
    expect(watchedPath("src\\game.js")).toBe("src/game.js");
    for (const ignored of [".git/index", "node_modules/a/b.js", ".ohmygame/assets.json", ".ohmygame/build/web/index.html"])
      expect(watchedPath(ignored)).toBeUndefined();
    const folder = await realpath(await mkdtemp(path.join(tmpdir(), "ohmygame-watch-")));
    const changes: Array<{ paths: string[]; truncated?: boolean }> = [];
    const watches = new ProjectFileWatches((_folder, change) => changes.push(change), { debounceMs: 50 });
    try {
      watches.set(folder, true);
      expect(watches.watching(folder)).toBe(true);
      await mkdir(path.join(folder, "node_modules"), { recursive: true });
      await writeFile(path.join(folder, "node_modules", "dep.js"), "1");
      // OS notifications are advisory, especially during macOS watch startup.
      // Retry the stimulus, not the assertions about delivered paths and ignored folders.
      await vi.waitFor(async () => {
        if (!changes.some((change) => change.paths.includes("notes.md")))
          await writeFile(path.join(folder, "notes.md"), "# Notes");
        expect(changes.flatMap((change) => change.paths)).toContain("notes.md");
      }, { timeout: 5_000 });
      expect(changes.flatMap((change) => change.paths).some((item) => item.startsWith("node_modules"))).toBe(false);
      watches.set(folder, false);
      expect(watches.watching(folder)).toBe(false);
    } finally {
      watches.dispose();
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("plugin configuration preservation", () => {
  const entry = { id: "acme/keys", manifest: { configuration: { cn: { type: "secret" }, global: { type: "secret" } } } } as unknown as PluginIndexEntry;
  it("saves bounded JSON objects without changing their contents or unrelated settings", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "plugin-values-json-"));
    try {
      const file = path.join(directory, "configuration.json");
      const plugin = { ...entry, manifest: { ...entry.manifest, configuration: { ...entry.manifest.configuration,
        workflow: { type: "json", title: "Workflow" },
      } } } as PluginIndexEntry;
      const values = new PluginValues(file);
      await values.load();
      const workflow = JSON.stringify({ "6": { inputs: { text: "森林\nwater", unknown: "x".repeat(8000) }, class_type: "CustomPrompt" } }, null, 2);
      await values.update(plugin, { workflow, cn: "keep-key" });
      const before = await readFile(file, "utf8");
      for (const invalid of ["null", "[]", "false", "{broken", JSON.stringify({ text: "森".repeat(90_000) })]) {
        expect(() => values.update(plugin, { workflow: invalid, cn: "changed" })).toThrow();
        expect(await readFile(file, "utf8")).toBe(before);
      }
      const restored = new PluginValues(file);
      await restored.load();
      expect(restored.view(plugin).workflow).toEqual({ type: "json", value: workflow });
      expect(restored.secret(plugin, "cn")).toBe("keep-key");
      // A secret changed to a JSON field is not exposed or overwritten on load.
      const changed = { ...plugin, manifest: { ...plugin.manifest, configuration: { cn: { type: "json", title: "New type" } } } } as PluginIndexEntry;
      expect(restored.view(changed).cn).toEqual({ type: "json", value: null });
      await restored.update(plugin, { workflow: null });
      expect(restored.secret(plugin, "cn")).toBe("keep-key");
      expect(restored.view(plugin).workflow).toEqual({ type: "json", value: null });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("retains root and field metadata, other plugins and secrets across queued writes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "plugin-values-preserve-"));
    try {
      const file = path.join(directory, "configuration.json");
      const other = { unknown: { type: "text", value: "keep", future: [1, 2] } };
      await writeFile(file, JSON.stringify({ version: 1, future: { migration: "pending" }, plugins: {
        "acme/keys": { cn: { type: "secret", value: "old", future: { account: "one" } } }, other,
      } }));
      const values = new PluginValues(file);
      await values.load();
      await Promise.all([values.update(entry, { cn: "cn-key" }), values.update(entry, { global: "global-key" })]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, future: { migration: "pending" }, plugins: {
        "acme/keys": { cn: { type: "secret", value: "cn-key", future: { account: "one" } }, global: { type: "secret", value: "global-key" } }, other,
      } });
      const restored = new PluginValues(file);
      await restored.load();
      expect(restored.secret(entry, "cn")).toBe("cn-key");
      expect(restored.secret(entry, "global")).toBe("global-key");
      expect(restored.forNative(entry)).toEqual({});
      await restored.forget(entry.id);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, future: { migration: "pending" }, plugins: { other } });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("validates composed MCP URLs and pairing expectations against preceding queued changes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "plugin-values-queued-validation-"));
    try {
      const values = new PluginValues(path.join(directory, "configuration.json"), new SettingsWrites());
      const server = { id: "acme/server", manifest: {
        capabilities: { network: ["example.com"] },
        configuration: { scheme: { type: "text" }, host: { type: "text" } },
        contributes: { mcpServers: [{ id: "server", url: "${config.scheme}://${config.host}/mcp" }] },
      } } as unknown as PluginIndexEntry;
      await values.load();
      const scheme = values.update(server, { scheme: "http" });
      const host = values.update(server, { host: "example.com" });
      await Promise.all([scheme, expect(host).rejects.toThrow("must use https")]);
      expect(values.forNative(server)).toEqual({ scheme: "http" });
      await Promise.all([values.update(server, { scheme: "https" }), values.update(server, { host: "example.com" })]);
      const before = values.forNative(server);
      const changed = values.update(server, { host: "example.com:443" });
      const stale = values.update(server, { scheme: "https" }, before);
      await Promise.all([changed, expect(stale).rejects.toThrow("settings changed")]);
      expect(values.forNative(server)).toEqual({ scheme: "https", host: "example.com:443" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("never rewrites malformed, future or partially unreadable plugin configuration", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "plugin-values-unreadable-"));
    try {
      const file = path.join(directory, "configuration.json");
      for (const text of ["{broken", "null", "[]", JSON.stringify({ version: 2, plugins: {} }), JSON.stringify({ version: 1, plugins: [] }),
        ...[[], null, { cn: { type: "future", value: "keep" } }, { cn: { type: "secret", value: true } }].map((fields) => JSON.stringify({ version: 1, plugins: { "acme/keys": fields } }))]) {
        await writeFile(file, text);
        const values = new PluginValues(file);
        await values.load().catch(() => {});
        await expect(Promise.resolve().then(() => values.update(entry, { cn: "replacement" }))).rejects.toThrow(/newer|unreadable/);
        await values.forget(entry.id);
        expect(await readFile(file, "utf8")).toBe(text);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
