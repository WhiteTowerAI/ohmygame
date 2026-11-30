// The bridge a plugin page uses to talk to OhMyGame. The app serves this file
// next to every plugin page at /_ohmygame/plugin-ui.js:
//
//   <link rel="stylesheet" href="/_ohmygame/plugin-ui.css">
//   <script type="module" src="./main.js"></script>
//
// with the page's script in its own file, since the page's policy allows no
// inline scripts:
//
//   import { connect } from "/_ohmygame/plugin-ui.js";
//   const host = await connect();
//   const project = await host.request("project.info");
//
// The page runs in a sandboxed frame with an opaque origin. The app sends it
// one end of a MessageChannel once it loads; everything goes through it.

const HANDSHAKE = "ohmygame-plugin-ui";
// How long a call to one of the page's tools waits for the page to handle it.
const TOOL_HANDLER_WAIT_MS = 10_000;
// What lets the page import its project's modules, as the app put it in the
// page's address; read as this file loads, before the page can change it.
const modulesToken = /^[A-Za-z0-9_-]{16,64}$/.exec(new URL(location.href).searchParams.get("modules") ?? "")?.[0];

let connecting;

/** Waits for the app's port; resolves once, however often it is called. */
export function connect() {
  connecting ??= new Promise((resolve) => {
    const onMessage = (event) => {
      if (event.source !== window.parent || event.data?.type !== HANDSHAKE || !event.ports?.[0]) return;
      window.removeEventListener("message", onMessage);
      resolve(bridge(event.ports[0], event.data));
    };
    window.addEventListener("message", onMessage);
  });
  return connecting;
}

function bridge(port, hello) {
  let next = 0;
  const pending = new Map();
  // A page's own part of its project modules' addresses: new for each load, and after each change of files.
  const sessionRevision = Date.now().toString(36);
  let moduleRevision = 0;
  const listeners = new Map();
  const emit = (name, value) => listeners.get(name)?.forEach((listener) => listener(value));
  // Tools the page answers for its panel, as the manifest's `tools[].panel` names them.
  const handlers = new Map();
  const handlerWaits = new Map();
  const toolCalls = new Map();
  const answerTool = (toolCall, message) => {
    try {
      port.postMessage({ toolCall, ...message });
    } catch (error) {
      // A result that can't be copied, such as one holding a function or an
      // element, is the tool's error; a closed port has nowhere to send either.
      try {
        port.postMessage({ toolCall, error: `The tool's answer can't be sent: ${String(error?.message ?? error).slice(0, 500)}. Return JSON.` });
      } catch {
        // Closed.
      }
    }
  };
  const handlerFor = (name) => {
    const handler = handlers.get(name);
    if (handler) return Promise.resolve(handler);
    // A page may start handling its tools only once it has loaded what they need.
    return new Promise((resolve) => {
      const waiting = { resolve, timer: setTimeout(() => {
        handlerWaits.get(name)?.delete(waiting);
        resolve(undefined);
      }, TOOL_HANDLER_WAIT_MS) };
      if (!handlerWaits.has(name)) handlerWaits.set(name, new Set());
      handlerWaits.get(name).add(waiting);
    });
  };
  const runTool = async (toolCall, name, input) => {
    const controller = new AbortController();
    toolCalls.set(toolCall, controller);
    try {
      const handler = await handlerFor(name);
      if (controller.signal.aborted) return;
      if (!handler) {
        answerTool(toolCall, { error: `This page doesn't handle the tool ${name}. Call host.tools.handle("${name}", …) when it loads.` });
        return;
      }
      answerTool(toolCall, { accepted: true });
      const progress = (message) => {
        if (!controller.signal.aborted) answerTool(toolCall, { progress: String(message).slice(0, 2000) });
      };
      const result = await handler(input, { signal: controller.signal, progress });
      if (!controller.signal.aborted) answerTool(toolCall, { result: result === undefined ? null : result });
    } catch (error) {
      if (!controller.signal.aborted) answerTool(toolCall, { error: String(error?.message ?? error).slice(0, 4000) || "The tool failed" });
    } finally {
      toolCalls.delete(toolCall);
    }
  };
  port.onmessage = ({ data }) => {
    if (data && Number.isSafeInteger(data.toolCall)) {
      if (data.cancel === true) toolCalls.get(data.toolCall)?.abort();
      else if (typeof data.name === "string") void runTool(data.toolCall, data.name, data.input);
      return;
    }
    if (data && typeof data.event === "string") {
      // The app checks the page still answers; a page stuck in a loop can't, so it is offered a reload.
      if (data.event === "ping") {
        port.postMessage({ event: "pong" });
        return;
      }
      if (data.event === "theme") applyTheme(data);
      // When a module may have changed, the project's modules are imported again from here on;
      // only then, as each import of a new address keeps another copy of them in the page.
      if (data.event === "files" && (!Array.isArray(data.paths) || data.truncated || data.paths.some((path) => /\.m?js$/i.test(path))))
        moduleRevision += 1;
      emit(data.event, data);
      return;
    }
    const call = pending.get(data?.id);
    if (!call) return;
    pending.delete(data.id);
    if ("error" in data) call.reject(new Error(data.error));
    else call.resolve(data.result);
  };
  port.start();
  // Errors the page doesn't catch go to its plugin's log in the app.
  const report = (error) => {
    try {
      port.postMessage({ event: "error", message: String(error?.stack ?? error?.message ?? error).slice(0, 4000) });
    } catch {
      // A closed port has nowhere to send it.
    }
  };
  window.addEventListener("error", (event) => report(event.error ?? event.message));
  window.addEventListener("unhandledrejection", (event) => report(event.reason));
  if (hello.theme) applyTheme(hello.theme);
  // The app keeps the frame hidden until the page has its theme.
  port.postMessage({ event: "ready" });
  const api = {
    /** Which plugin and project the page is for. */
    plugin: hello.plugin,
    locale: hello.locale,
    /** The state the panel was opened with before the page loaded; later ones come as the `open` event. */
    opened: hello.opened ? hello.opened.state : undefined,
    /** Shows one of the plugin's own panels; its page hears `state`. */
    panels: {
      open(panel, options = {}) {
        return api.request("panel.open", { panel, ...(options.state !== undefined ? { state: options.state } : {}) });
      },
    },
    /** The project's assets, with the `library` capability. */
    assets: {
      /** Adds a file the page made, named with its type (`ricochet.png`); a File keeps its own name unless given one. */
      add(file, options = {}) {
        const name = options.name ?? file?.name;
        return api.request("assets.add", { data: file, name, ...(options.prompt ? { prompt: options.prompt } : {}) });
      },
    },
    /** @deprecated Since API 2.38.0: use `assets`. Removed in API 3.0.0. */
    library: {
      add(file, options = {}) {
        const name = options.name ?? file?.name;
        return api.request("library.add", { data: file, name, ...(options.prompt ? { prompt: options.prompt } : {}) });
      },
    },
    /** Calls the app; rejects with the app's reason when it refuses. */
    request(method, params) {
      const id = next++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        port.postMessage(params === undefined ? { id, method } : { id, method, params });
      });
    },
    /**
     * Answers the tools the manifest says this panel answers
     * (`contributes.tools[].panel`), which the agent and commands call. The
     * handler gets the input the tool's schema checked, and `{ signal,
     * progress }`; what it returns, as JSON, is the tool's result. Returns a
     * function that stops handling it.
     */
    tools: {
      handle(name, handler) {
        if (typeof handler !== "function") throw new TypeError("A tool's handler is a function");
        handlers.set(name, handler);
        for (const waiting of handlerWaits.get(name) ?? []) {
          clearTimeout(waiting.timer);
          waiting.resolve(handler);
        }
        handlerWaits.delete(name);
        return () => {
          if (handlers.get(name) === handler) handlers.delete(name);
        };
      },
    },
    /**
     * What the person is looking at in this panel, for a plugin with the
     * `composer` capability. The app shows it in the composer and the next
     * message carries it, while the panel shows; `clear` takes it back.
     */
    context: {
      set(value) {
        return api.request("context.set", { label: value?.label, text: value?.text });
      },
      clear() {
        return api.request("context.set", {});
      },
    },
    /**
     * The language models the person set up, for a plugin with the `models`
     * capability. Each request runs on their providers and counts toward
     * their usage, so ask only for what the person asked for, while the panel
     * shows.
     */
    models: {
      list() {
        return api.request("models.list");
      },
      async complete(request, { signal } = {}) {
        signal?.throwIfAborted();
        const call = `call-${next}-${Math.random().toString(36).slice(2, 10)}`;
        const stop = () => void api.request("models.cancel", { call }).catch(() => {});
        signal?.addEventListener("abort", stop, { once: true });
        try {
          return await api.request("models.complete", { ...request, call });
        } catch (error) {
          // Stopped by the page, it fails as an abort does, not with the app's message.
          if (signal?.aborted) throw signal.reason;
          throw error;
        } finally {
          signal?.removeEventListener("abort", stop);
        }
      },
    },
    /**
     * The panel's assistant, with the `models` capability: the person's
     * model, run by the app with the plugin's own tools, its conversation
     * kept for this panel in this project. The page draws it.
     */
    assistant: {
      async run(request, { signal, onEvent } = {}) {
        signal?.throwIfAborted();
        const call = `assistant-${next}-${Math.random().toString(36).slice(2, 10)}`;
        const stop = () => void api.request("models.cancel", { call }).catch(() => {});
        const heard = (data) => {
          if (data.call !== call || !onEvent) return;
          const { event: _event, call: _call, ...event } = data;
          onEvent(event);
        };
        if (!listeners.has("assistant")) listeners.set("assistant", new Set());
        listeners.get("assistant").add(heard);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          return await api.request("assistant.run", { ...request, call });
        } catch (error) {
          // Stopped by the page, it fails as an abort does, not with the app's message.
          if (signal?.aborted) throw signal.reason;
          throw error;
        } finally {
          signal?.removeEventListener("abort", stop);
          listeners.get("assistant")?.delete(heard);
        }
      },
      history() {
        return api.request("assistant.history");
      },
      clear() {
        return api.request("assistant.clear");
      },
      /**
       * The conversation as a page draws it: its turns, the run going on,
       * the models to choose from and the one chosen, kept in the page's
       * storage as `assistant.model`. The page draws it on each change.
       */
      session(options) {
        return assistantSession(api, options);
      },
    },
    /**
     * The image and audio models the person set up, for a plugin with the
     * `media` capability. Each request may cost them, and what it makes
     * goes in their Library too, so make only what the person asked for,
     * while the panel shows.
     */
    media: {
      models(media, { kind } = {}) {
        return api.request("media.models", { media, ...(kind ? { kind } : {}) });
      },
      async generate(request, { signal } = {}) {
        signal?.throwIfAborted();
        const call = `media-${next}-${Math.random().toString(36).slice(2, 10)}`;
        const stop = () => void api.request("media.cancel", { call }).catch(() => {});
        signal?.addEventListener("abort", stop, { once: true });
        try {
          return await api.request("media.generate", { ...request, call });
        } catch (error) {
          // Stopped by the page, it fails as an abort does, not with the app's message.
          if (signal?.aborted) throw signal.reason;
          throw error;
        } finally {
          signal?.removeEventListener("abort", stop);
        }
      },
    },
    /**
     * Imports a module of the project from a folder the manifest's
     * `ui.projectModules` names, such as `pixelfx/effects/ricochet.js`.
     * After a module of the project changes, the next import loads it, and
     * what it imports, as they are now.
     */
    modules: {
      import(path) {
        if (!modulesToken) return Promise.reject(new Error("This page imports no project modules; list their folders in ui.projectModules"));
        if (typeof path !== "string" || !/^[^/\\.][^\\]*\.m?js$/i.test(path) || path.split("/").some((part) => !part || part.startsWith(".")))
          return Promise.reject(new TypeError("A module is a .js or .mjs path in the project, such as fx/burst.js"));
        const base = `/_modules/${modulesToken}/${sessionRevision}-${moduleRevision}/`;
        return import(new URL(base + path.split("/").map(encodeURIComponent).join("/"), location.href).href);
      },
    },
    /** `theme`, `visibility`, `progress`, `command` and `files` events; returns a function that stops listening. */
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
      return () => listeners.get(name)?.delete(listener);
    },
    /** The project's files, for a plugin with the `project.files` capability. */
    files: {
      list(path, options = {}) {
        return api.request("files.list", { ...(path ? { path } : {}), ...options });
      },
      /** A file's contents as a Blob. */
      read(path) {
        return api.request("files.read", { path });
      },
      async text(path) {
        return (await api.request("files.read", { path })).text();
      },
      /** An address for `<img>`, `<audio>` or `<video>`; give it to `URL.revokeObjectURL` when done. */
      async url(path) {
        return URL.createObjectURL(await api.request("files.read", { path }));
      },
      write(path, contents) {
        return api.request("files.write", { path, data: contents instanceof Blob ? contents : new Blob([contents]) });
      },
      createFolder(path) {
        return api.request("files.createFolder", { path });
      },
      move(from, to) {
        return api.request("files.move", { from, to });
      },
      delete(path) {
        return api.request("files.delete", { path });
      },
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// The assistant's conversation, kept as turns for a page to draw.

const MODEL_KEY = "assistant.model";
const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.id === b.id;
const reason = (error) => (error instanceof Error ? error.message : String(error));

/** The turns of `history()`: each of the person's messages, and the assistant's steps after it as one turn. */
function turnsOf(entries) {
  const turns = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.role === "user") turns.push({ role: "user", text: String(entry.text ?? ""), ...(entry.images ? { images: entry.images } : {}) });
    else if (entry?.role === "assistant") {
      let turn = turns.at(-1);
      if (turn?.role !== "assistant") turns.push((turn = { role: "assistant", items: [] }));
      if (entry.text) turn.items.push({ kind: "text", text: String(entry.text) });
      for (const tool of entry.tools ?? [])
        turn.items.push({ kind: "tool", id: tool.id, name: tool.name, input: tool.input, result: tool.result, ...(tool.error ? { error: true } : {}), done: true });
    }
  }
  return turns;
}

/** The assistant's turn after one event of a run. */
function withEvent(turn, event) {
  const items = [...turn.items];
  if (event?.type === "text" && event.text) items.push({ kind: "text", text: String(event.text) });
  else if (event?.type === "tool") items.push({ kind: "tool", id: event.id, name: event.name, input: event.input, done: false });
  else if (event?.type === "tool.result") {
    const index = items.findIndex((item) => item.kind === "tool" && item.id === event.id);
    const step = { kind: "tool", id: event.id, name: event.name, input: index >= 0 ? items[index].input : undefined, result: event.result, ...(event.error ? { error: true } : {}), done: true };
    if (index >= 0) items[index] = step;
    else items.push(step);
  }
  return { ...turn, items };
}

/** The turn once its run ends: its reply if no step said it, and tool steps left waiting marked stopped. */
function ended(turn, { text, stopped, error }) {
  const items = turn.items.map((item) => (item.kind === "tool" && !item.done ? { ...item, done: true, error: true, stopped: true } : item));
  if (text && !items.some((item) => item.kind === "text" && item.text === text)) items.push({ kind: "text", text });
  return { ...turn, items, ...(stopped ? { stopped } : {}), ...(error ? { error } : {}) };
}

function assistantSession(api, { system, maxTokens } = {}) {
  const listeners = new Set();
  let controller;
  // Each load or clear takes the next number; a load whose number is no longer the latest drops what it read.
  let epoch = 0;
  let loading;
  // The model the person chose here, which wins over what storage said when a load started.
  let picked;
  // Whether what's kept can't be read, so clearing it is the way on.
  let unreadable = false;
  let state = { status: "loading", turns: [], live: undefined, models: [], model: undefined, using: undefined, error: "", canClear: false };
  const update = (patch) => {
    const next = { ...state, ...patch };
    // The model a run uses: the one chosen while it's still set up, else the default.
    const chosen = next.models.find((model) => sameModel(model, next.model));
    next.using = chosen ?? next.models.find((model) => model.default) ?? next.models[0];
    next.canClear = next.status !== "running" && next.status !== "loading" && (unreadable || next.turns.length > 0);
    state = next;
    // A page's listener that throws mustn't leave the session half changed; its error still reaches the plugin's log.
    for (const listener of listeners)
      try {
        listener(state);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
  };

  function load() {
    if (state.status === "running") return loading ?? Promise.resolve();
    if (state.status === "loading" && loading) return loading;
    const mine = ++epoch;
    loading = (async () => {
      update({ status: "loading", error: "" });
      let models;
      let saved;
      try {
        [models, saved] = await Promise.all([api.models.list(), api.request("storage.get", { key: MODEL_KEY }).catch(() => undefined)]);
      } catch (error) {
        if (mine === epoch) update({ status: "error", error: reason(error) });
        return;
      }
      let turns;
      let failure;
      // The conversation is read even with no model, so it still shows and can be cleared.
      try {
        turns = turnsOf(await api.assistant.history());
      } catch (error) {
        failure = error;
      }
      if (mine !== epoch) return;
      const wanted = picked !== undefined ? picked.model : saved;
      const model = models.some((item) => sameModel(item, wanted)) ? { provider: wanted.provider, id: wanted.id } : undefined;
      unreadable = !!failure;
      if (failure) update({ status: "error", error: reason(failure), turns: [], models, model });
      else update({ status: models.length ? "ready" : "no-model", turns, models, model });
    })();
    return loading;
  }

  async function send(text, { images } = {}) {
    if (state.status !== "ready") return undefined;
    const said = String(text ?? "").trim();
    // The model this message goes to, named in the request, so the images checked against it are the ones it gets.
    const model = state.using;
    const sent = model?.images && images?.length ? images : undefined;
    if (!said && !sent) return undefined;
    const prompt = typeof system === "function" ? system() : system;
    const run = (controller = new AbortController());
    let live = { role: "assistant", items: [] };
    update({ status: "running", error: "", turns: [...state.turns, { role: "user", text: said, ...(sent ? { images: sent.length } : {}) }], live });
    try {
      const result = await api.assistant.run(
        {
          text: said,
          ...(sent ? { images: sent } : {}),
          ...(prompt ? { system: String(prompt) } : {}),
          ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
          ...(maxTokens ? { maxTokens } : {}),
        },
        {
          signal: run.signal,
          onEvent: (event) => {
            live = withEvent(live, event);
            update({ live });
          },
        },
      );
      live = ended(live, { text: result.text, stopped: result.stopped });
      return result;
    } catch (error) {
      live = ended(live, run.signal.aborted ? { stopped: "user" } : { error: reason(error) });
      return undefined;
    } finally {
      controller = undefined;
      update({ status: "ready", live: undefined, turns: [...state.turns, live] });
    }
  }

  return {
    get state() {
      return state;
    },
    /** Calls `listener(state)` on each change; returns a function that stops it. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load,
    send,
    stop() {
      controller?.abort();
    },
    async clear() {
      if (state.status === "running" || state.status === "loading") return;
      const before = state.status;
      // Nothing is sent while it clears, and a load still reading drops what it read.
      const mine = ++epoch;
      update({ status: "loading" });
      try {
        await api.assistant.clear();
      } catch (error) {
        // The conversation is still there, so the page can go on or clear again.
        if (mine === epoch) update({ status: before, error: reason(error) });
        return;
      }
      if (mine !== epoch) return;
      if (unreadable || before === "error") {
        unreadable = false;
        update({ status: before, turns: [] });
        return load();
      }
      update({ status: before, turns: [], error: "" });
    },
    async setModel(model) {
      const chosen = model ? state.models.find((item) => sameModel(item, model)) : undefined;
      if (model && !chosen) throw new Error(`${model.provider}/${model.id} isn't one of the models set up`);
      picked = { model: chosen ? { provider: chosen.provider, id: chosen.id } : undefined };
      update({ model: picked.model });
      await api.request("storage.set", { key: MODEL_KEY, value: chosen ? { provider: chosen.provider, id: chosen.id } : null });
    },
  };
}

/** The app's colour tokens, so `plugin-ui.css` and the page match the app. */
function applyTheme({ tokens, appearance }) {
  const root = document.documentElement;
  for (const [name, value] of Object.entries(tokens ?? {}))
    if (/^--[a-z0-9-]{1,40}$/.test(name)) root.style.setProperty(name, value);
  if (appearance === "dark" || appearance === "light") root.dataset.appearance = appearance;
}
