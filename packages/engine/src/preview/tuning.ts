// Tuning a running game, as OhMyGame does (game-tuning.ts, game-tuning-panel.tsx). The game keeps the values that
// shape how it plays in tuning.json (public/tuning.json when it has a public folder):
//   { "schemaVersion": 1, "values": [{ "id": "player.jumpHeight", "label": "Jump height", "value": 420, "min": 100, "max": 800, "step": 10 }] }
// (a value of true or false is a switch and has no range). It reads the file with fetch and defines
// window.__OHMYGAME_TUNING__ = { set(id, value) {…} } so a value takes effect while it runs. The preview puts BRIDGE
// in the game's pages: once the game defines that, it hears the values here and sets them. Moved values are a draft
// the engine keeps, so every page of the game and every frontend sees the same, until it is saved to the file; the
// last save can be undone. Playtests keep what is saved.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TuningItem, TuningScalar, TuningState } from "@omg/protocol";
import { EngineError } from "../errors.ts";

export const TUNING_FILES = ["public/tuning.json", "tuning.json"];
const MAX_FILE_BYTES = 256 * 1024;
const MAX_VALUES = 100;
const MAX_LABEL = 80;
const ID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;

/** For agents: where the file goes, what it holds and how the game listens. */
export const TUNING_CONTRACT = `The file is public/tuning.json when the project has a public folder, otherwise tuning.json. Its format is { "schemaVersion": 1, "values": [{ "id": "player.jumpHeight", "label": "<short name in the language this person uses>", "value": 420, "min": 100, "max": 800, "step": 10 }] }; a value of true or false makes a switch and needs no range. The game reads it with fetch, not import, and defines window.__OHMYGAME_TUNING__ = { set(id, value) { ... } } so a new value takes effect at once, without restarting.`;

/**
 * In each page of the game: sets the values the engine sends, once (and whenever) the game takes them. In a page the
 * web UI shows, it also picks an element for the chat when asked, as OhMyGame's preview bridge (preview-proxy.ts):
 * the next click names an element instead of reaching the game, and goes to the page that asked by postMessage. And
 * it records the game while the person plays, when asked (docs/research/gaps.zh-CN.md §1): the largest canvas and the
 * game's Web Audio, a piece each second to the page, which saves them.
 */
export const BRIDGE = `(() => {
  if (window.__omgTuningBridge || window.__omgPlaytest) return;
  window.__omgTuningBridge = true;
  let wanted = {};
  let applied = new Map();
  let game, setter, source;
  const apply = () => {
    const hook = window.__OHMYGAME_TUNING__;
    if (!hook || typeof hook.set !== "function") return;
    if (hook !== game || hook.set !== setter) { game = hook; setter = hook.set; applied = new Map(); }
    if (!source) {
      source = new EventSource("/__ohmygame/tuning");
      source.onmessage = (event) => { try { wanted = JSON.parse(event.data); } catch { wanted = {}; } apply(); };
    }
    for (const [id, value] of Object.entries(wanted)) {
      if (applied.get(id) === value) continue;
      applied.set(id, value);
      try { hook.set(id, value); } catch (error) { console.error(error); }
    }
  };
  apply();
  setInterval(apply, 500);
  if (window.parent === window) return;
  const tell = (message) => window.parent.postMessage({ ohmygame: message.type, ...message }, "*");
  // Recording what the person plays, when the page asks: the largest canvas, and the sound the game sends to a Web
  // Audio destination, which a tap beside each destination hears (set up before the game's own scripts run).
  const taps = new Map();
  if (window.AudioNode && AudioNode.prototype.connect) {
    const connect = AudioNode.prototype.connect;
    const disconnect = AudioNode.prototype.disconnect;
    const tapOf = (context) => {
      if (!taps.has(context)) {
        try { taps.set(context, context.createMediaStreamDestination()); } catch { return undefined; }
      }
      return taps.get(context);
    };
    AudioNode.prototype.connect = function (target, ...rest) {
      const result = connect.call(this, target, ...rest);
      try {
        const tap = target && target === this.context.destination ? tapOf(this.context) : undefined;
        if (tap) connect.call(this, tap, rest[0] || 0);
      } catch {}
      return result;
    };
    AudioNode.prototype.disconnect = function (...rest) {
      const result = disconnect.apply(this, rest);
      try {
        if (rest[0] && rest[0] === this.context.destination && taps.has(this.context)) disconnect.call(this, taps.get(this.context));
      } catch {}
      return result;
    };
  }
  const RECORD_TYPES = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  let recorder;
  const largestCanvas = () => {
    let best, most = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      const box = canvas.getBoundingClientRect();
      if (box.width * box.height > most) { most = box.width * box.height; best = canvas; }
    }
    return best;
  };
  const startRecording = () => {
    if (recorder) return;
    const canvas = largestCanvas();
    if (!canvas) return tell({ type: "record-failed", reason: "no-canvas" });
    if (!canvas.captureStream || !window.MediaRecorder) return tell({ type: "record-failed", reason: "unsupported" });
    let own;
    const stream = canvas.captureStream(30);
    try {
      for (const tap of taps.values()) for (const track of tap.stream.getAudioTracks()) stream.addTrack(track);
      const mimeType = RECORD_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      own = recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 4000000 });
    } catch (error) {
      for (const track of stream.getVideoTracks()) track.stop();
      return tell({ type: "record-failed", reason: String((error && error.message) || error) });
    }
    own.ondataavailable = (event) => { if (event.data && event.data.size) tell({ type: "record-data", data: event.data }); };
    own.onstop = () => {
      if (recorder === own) recorder = undefined;
      for (const track of stream.getVideoTracks()) track.stop();
      tell({ type: "record-stopped", mimeType: own.mimeType });
    };
    own.start(1000);
    tell({ type: "record-started", mimeType: own.mimeType });
  };
  let picking = false;
  let outline;
  const targetOf = (event) => {
    const target = event.composedPath ? event.composedPath()[0] : event.target;
    return target instanceof Element && target !== document.documentElement && target !== document.body ? target : undefined;
  };
  const selectorOf = (element) => {
    const parts = [];
    for (let node = element; node && node !== document.documentElement && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
      let part = node.tagName.toLowerCase();
      const classes = [...node.classList].slice(0, 2);
      if (classes.length) part += classes.map((name) => "." + CSS.escape(name)).join("");
      const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [];
      if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      parts.unshift(part);
    }
    return parts.join(" > ");
  };
  const describe = (element) => {
    const bounds = element.getBoundingClientRect();
    const label = element.getAttribute("aria-label") || element.getAttribute("alt") || element.getAttribute("title") || element.textContent || "";
    return { tag: element.tagName.toLowerCase(), text: label.replace(/\\s+/g, " ").trim().slice(0, 120), selector: selectorOf(element).slice(0, 500), box: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, page: location.pathname + location.search };
  };
  const showOutline = (element) => {
    if (!outline) {
      outline = document.createElement("div");
      outline.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #7c8cff;border-radius:3px;background:rgba(124,140,255,.12)";
    }
    if (!element) return outline.remove();
    const bounds = element.getBoundingClientRect();
    Object.assign(outline.style, { left: bounds.x - 2 + "px", top: bounds.y - 2 + "px", width: bounds.width + 4 + "px", height: bounds.height + 4 + "px" });
    if (!outline.isConnected) document.documentElement.append(outline);
  };
  const swallow = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const onOver = (event) => showOutline(targetOf(event));
  const onClick = (event) => {
    swallow(event);
    const target = targetOf(event);
    setPicking(false);
    tell({ type: "picked", pick: target ? describe(target) : null });
  };
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    swallow(event);
    setPicking(false);
    tell({ type: "picked", pick: null });
  };
  const blocked = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "contextmenu"];
  const setPicking = (active) => {
    if (active === picking) return;
    picking = active;
    const method = active ? "addEventListener" : "removeEventListener";
    window[method]("pointermove", onOver, true);
    window[method]("click", onClick, true);
    window[method]("keydown", onKey, true);
    for (const type of blocked) window[method](type, swallow, true);
    document.documentElement.style.cursor = active ? "crosshair" : "";
    if (!active) showOutline(undefined);
  };
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !event.data) return;
    if (event.data.ohmygame === "pick") setPicking(event.data.active === true);
    if (event.data.ohmygame === "record") {
      if (event.data.action === "start") startRecording();
      else if (recorder && recorder.state !== "inactive") recorder.stop();
    }
  });
  tell({ type: "bridge" });
})();
`;
export const BRIDGE_PATH = "/__ohmygame/tuning.js";
export const STREAM_PATH = "/__ohmygame/tuning";
export const BRIDGE_TAG = `<script src="${BRIDGE_PATH}"></script>`;

type TuningDocument = { values: Record<string, unknown>[] } & Record<string, unknown>;
const fail = (message: string) => new EngineError("conflict", message);

/** The values in a tuning file, or what is wrong with it. */
export function parseTuning(text: string): { document: TuningDocument; values: TuningItem[] } {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (cause) {
    throw new Error(`It isn't valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("It must be a JSON object.");
  const { schemaVersion, values } = document as Record<string, unknown>;
  if (schemaVersion !== 1) throw new Error('"schemaVersion" must be 1.');
  if (!Array.isArray(values)) throw new Error('"values" must be a list.');
  if (values.length > MAX_VALUES) throw new Error(`"values" can hold at most ${MAX_VALUES} entries.`);
  const seen = new Set<string>();
  const items = values.map((raw: unknown, index): TuningItem => {
    const at = `values[${index}]`;
    if (!raw || typeof raw !== "object") throw new Error(`${at} must be an object.`);
    const { id, label, value, min, max, step } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !ID.test(id)) throw new Error(`${at}.id must start with a letter and use only letters, digits, ".", "_" and "-".`);
    if (seen.has(id)) throw new Error(`The id "${id}" is used twice.`);
    seen.add(id);
    if (typeof label !== "string" || !label.trim() || label.length > MAX_LABEL) throw new Error(`"${id}" needs a label of at most ${MAX_LABEL} characters.`);
    if (typeof value === "boolean") return { id, label, value };
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`"${id}" needs a value that is a number or true or false.`);
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min >= max) throw new Error(`"${id}" needs a "min" below its "max".`);
    if (value < min || value > max) throw new Error(`"${id}" has the value ${value}, outside ${min} to ${max}.`);
    if (step !== undefined && (typeof step !== "number" || !Number.isFinite(step) || step <= 0)) throw new Error(`"${id}" needs a "step" above 0.`);
    return { id, label, value, min, max, ...(step === undefined ? {} : { step }) };
  });
  return { document: document as TuningDocument, values: items };
}

interface Read {
  file?: string;
  text?: string;
  document?: TuningDocument;
  values: TuningItem[];
  error?: string;
}

async function readTuning(root: string): Promise<Read> {
  for (const file of TUNING_FILES) {
    const absolute = path.join(root, file);
    try {
      // The project's own file only: a link could read or overwrite anything.
      const stats = await lstat(absolute);
      if (!stats.isFile()) return { file, values: [], error: "It must be a regular file, not a link or a folder." };
      if (stats.size > MAX_FILE_BYTES) return { file, values: [], error: `It is larger than ${MAX_FILE_BYTES / 1024} KiB.` };
      const [real, inside] = await Promise.all([realpath(absolute), realpath(root)]);
      if (!real.startsWith(inside + path.sep)) return { file, values: [], error: "It must be inside the project." };
      const text = await readFile(absolute, "utf8");
      try {
        return { file, text, ...parseTuning(text) };
      } catch (cause) {
        return { file, text, values: [], error: (cause as Error).message };
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { file, values: [], error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
  return { values: [] };
}

/** `value` as `item` takes it, inside its range; undefined when it is the wrong kind. */
function clamped(item: TuningItem, value: TuningScalar): TuningScalar | undefined {
  if (typeof item.value !== typeof value) return undefined;
  return "min" in item ? Math.min(item.max, Math.max(item.min, value as number)) : value;
}

interface Entry {
  file?: string;
  values: TuningItem[];
  draft: Map<string, TuningScalar>;
  error?: string;
  /** The pages of the game listening, each given every value it should use. */
  pages: Set<(values: Record<string, TuningScalar>) => void>;
  queue: Promise<unknown>;
  sequence: number;
  published?: string;
  pushed?: string;
  /** The last save, to undo while the file is still what it wrote. */
  saved?: { file: string; before: string; after: string };
}

export class Tuning {
  readonly #entries = new Map<string, Entry>();
  // From the clock, so it keeps rising when the engine starts again.
  #sequence = Date.now();
  readonly #announce: (root: string, state: TuningState) => void;

  constructor(announce: (root: string, state: TuningState) => void = () => {}) {
    this.#announce = announce;
  }

  /** The file as it is now, with the draft. */
  state(root: string): Promise<TuningState> {
    return this.#queued(root, async (entry) => this.#apply(root, entry, await readTuning(root)));
  }

  /** Moves values without saving them; null goes back to what is saved. */
  set(root: string, changes: Record<string, TuningScalar | null>): Promise<TuningState> {
    return this.#queued(root, async (entry) => {
      const read = await readTuning(root);
      if (read.error) throw fail(`${read.file} can't be used: ${read.error}`);
      if (!read.file) throw fail(`This game has no tuning file. ${TUNING_CONTRACT}`);
      for (const [id, change] of Object.entries(changes)) {
        const item = read.values.find((each) => each.id === id);
        if (!item) throw new EngineError("not_found", `${read.file} has no value "${id}". It has: ${read.values.map((each) => each.id).join(", ")}`);
        const value = change === null ? undefined : clamped(item, change);
        if (change !== null && value === undefined) throw new EngineError("invalid_input", `"${id}" is ${typeof item.value === "boolean" ? "on or off" : "a number"}`);
        if (value === undefined || value === item.value) entry.draft.delete(id);
        else entry.draft.set(id, value);
      }
      return this.#apply(root, entry, read);
    });
  }

  /** Writes the draft to the file. */
  save(root: string): Promise<{ state: TuningState; saved: number }> {
    return this.#queued(root, async (entry) => {
      const read = await readTuning(root);
      if (read.error) throw fail(`${read.file} can't be used: ${read.error}`);
      if (!read.file || !read.document || read.text === undefined) throw fail(`This game has no tuning file. ${TUNING_CONTRACT}`);
      let saved = 0;
      read.values = read.values.map((item, index) => {
        const draft = entry.draft.get(item.id);
        const value = draft === undefined ? undefined : clamped(item, draft);
        if (value === undefined || value === item.value) return item;
        read.document!.values[index]!.value = value;
        saved++;
        return { ...item, value } as TuningItem;
      });
      if (saved) {
        const content = `${JSON.stringify(read.document, null, 2)}\n`;
        if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw fail(`Saved, it would be larger than ${MAX_FILE_BYTES / 1024} KiB.`);
        await writeBeside(root, read.file, content);
        entry.saved = { file: read.file, before: read.text, after: content };
        read.text = content;
      }
      entry.draft.clear();
      return { state: this.#apply(root, entry, read), saved };
    });
  }

  /** Puts the file back as it was before the last save. */
  undo(root: string): Promise<TuningState> {
    return this.#queued(root, async (entry) => {
      const saved = entry.saved;
      if (!saved) throw fail("There is no save to undo.");
      const now = await readFile(path.join(root, saved.file), "utf8").catch(() => undefined);
      if (now !== saved.after) {
        entry.saved = undefined;
        throw fail(`${saved.file} changed since it was saved, so the save can't be undone.`);
      }
      await writeBeside(root, saved.file, saved.before);
      entry.saved = undefined;
      return this.#apply(root, entry, await readTuning(root));
    });
  }

  /** Reads the file again, after it changed, and passes on what that changes. */
  refresh(root: string): void {
    if (this.#entries.has(root)) void this.state(root).catch(() => {});
  }

  /** A page of the game listening: `send` hears every value it should use, now and whenever they change. */
  listen(root: string, send: (values: Record<string, TuningScalar>) => void): () => void {
    const entry = this.#entry(root);
    entry.pages.add(send);
    send(this.#values(entry));
    if (entry.pages.size === 1) void this.state(root).catch(() => {});
    return () => {
      entry.pages.delete(send);
      if (!entry.pages.size) this.#publish(root, entry);
    };
  }

  #entry(root: string): Entry {
    let entry = this.#entries.get(root);
    if (!entry) {
      entry = { values: [], draft: new Map(), pages: new Set(), queue: Promise.resolve(), sequence: 0 };
      this.#entries.set(root, entry);
    }
    return entry;
  }

  /** One read or write at a time, so an older read never undoes a newer one. */
  #queued<R>(root: string, work: (entry: Entry) => Promise<R>): Promise<R> {
    const entry = this.#entry(root);
    const run = entry.queue.then(() => work(entry));
    entry.queue = run.catch(() => undefined);
    return run;
  }

  #apply(root: string, entry: Entry, read: Read): TuningState {
    entry.file = read.file;
    entry.error = read.error;
    // A file caught half written or broken keeps the values and draft it had.
    if (!read.error) {
      entry.values = read.values;
      for (const [id, value] of entry.draft) {
        const item = read.values.find((each) => each.id === id);
        const kept = item && clamped(item, value);
        if (kept === undefined || kept === item?.value) entry.draft.delete(id);
        else entry.draft.set(id, kept);
      }
    }
    if (entry.saved && entry.saved.file !== read.file) entry.saved = undefined;
    const values = this.#values(entry);
    const pushed = JSON.stringify(values);
    if (pushed !== entry.pushed) {
      entry.pushed = pushed;
      for (const send of entry.pages) send(values);
    }
    return this.#publish(root, entry);
  }

  #values(entry: Entry): Record<string, TuningScalar> {
    return Object.fromEntries(entry.values.map((item) => [item.id, entry.draft.get(item.id) ?? item.value]));
  }

  #snapshot(entry: Entry): Omit<TuningState, "sequence"> {
    return {
      ...(entry.file ? { file: entry.file } : {}),
      values: entry.values,
      draft: Object.fromEntries(entry.draft),
      ...(entry.error ? { error: entry.error } : {}),
      connected: entry.pages.size > 0,
      canUndo: !!entry.saved,
    };
  }

  /** The state, announced when it differs from the last one announced. */
  #publish(root: string, entry: Entry): TuningState {
    const snapshot = this.#snapshot(entry);
    const published = JSON.stringify(snapshot);
    if (published !== entry.published) {
      entry.published = published;
      entry.sequence = ++this.#sequence;
      this.#announce(root, { sequence: entry.sequence, ...snapshot });
    }
    return { sequence: entry.sequence, ...snapshot };
  }
}

/** Replaces the file whole, from a temporary file in the engine's folder, which the preview doesn't watch. */
async function writeBeside(root: string, file: string, content: string): Promise<void> {
  const folder = path.join(root, ".ohmygame");
  await mkdir(folder, { recursive: true });
  const temporary = path.join(folder, `tuning-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, path.join(root, file));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** `id=value` as a change: a number, true/false (on/off, yes/no), or `saved` to go back to what is saved. */
export function parseChange(text: string): [string, TuningScalar | null] {
  const at = text.indexOf("=");
  if (at < 1) throw new EngineError("invalid_input", `"${text}" isn't id=value, e.g. player.speed=300 or debug=on`);
  const id = text.slice(0, at).trim();
  const raw = text.slice(at + 1).trim().toLowerCase();
  if (raw === "saved") return [id, null];
  if (["true", "on", "yes"].includes(raw)) return [id, true];
  if (["false", "off", "no"].includes(raw)) return [id, false];
  const number = Number(raw);
  if (!raw || !Number.isFinite(number)) throw new EngineError("invalid_input", `"${text}": give a number, on or off, or saved`);
  return [id, number];
}

/** The state as lines for an agent or a terminal. */
export function describeTuning(state: TuningState): string {
  if (state.error) return `${state.file} can't be used as the tuning file: ${state.error}\nFix it. ${TUNING_CONTRACT}`;
  if (!state.file) return `This game has no tuning file yet. ${TUNING_CONTRACT}`;
  if (!state.values.length) return `${state.file} has no values yet.`;
  const show = (value: TuningScalar) => (typeof value === "boolean" ? (value ? "on" : "off") : String(value));
  const lines = state.values.map((item) => {
    const draft = state.draft[item.id];
    const value = draft === undefined ? show(item.value) : `${show(draft)} (saved ${show(item.value)})`;
    const range = "min" in item ? `  ${item.min} to ${item.max}${item.step ? `, step ${item.step}` : ""}` : "";
    return `${item.id}  ${item.label}  ${value}${range}`;
  });
  const changed = Object.keys(state.draft).length;
  return [
    `${state.file}: ${state.connected ? "the running game is listening" : "no running game is listening (open its preview; the game must define window.__OHMYGAME_TUNING__)"}.`,
    ...lines,
    ...(changed ? [`${changed} changed, not saved: \`omg tune --save\` writes them to ${state.file}, \`omg tune --revert\` drops them.`] : []),
  ].join("\n");
}
