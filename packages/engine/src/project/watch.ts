// Watches active project folders for game files, `.ohmygame/media/`, and asset metadata changes so frontends
// refresh Assets and Files live without tying them to game preview reloads.
// Shares one recursive `fs.watch` handle per canonical project root across `ProjectWatch` and `Previews`,
// releasing the OS watcher once all subscribers release or go idle.
import { watch, type FSWatcher, type WatchEventType } from "node:fs";
import path from "node:path";
import type { ProjectChangedEvent } from "@omg/protocol";
import { editedSince } from "../core/watch.ts";
import { editorCaches, SKIP, SKIP_AT_ROOT } from "./contents.ts";
import { PROJECT_FILE } from "./paths.ts";

const SETTLE_MS = 250;
const MAX_WATCHED = 20;
/** Release an untouched project watcher after 10 minutes of no reads or filesystem edits. */
export const DEFAULT_WATCH_IDLE_MS = 10 * 60_000;

export interface RootWatchSubscriber {
  onEvent(event: WatchEventType, name: string): void;
  onError?: () => void;
}

export interface RootWatchHandle {
  release(): void;
}

type WatchOpener = (root: string, listener: (event: WatchEventType, filename: string | null) => void) => FSWatcher;

const defaultWatchOpener: WatchOpener = (root, listener) => watch(root, { recursive: true }, listener);

export function watchKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Refcounted recursive `fs.watch` registry keyed by canonical project root so `ProjectWatch` and `Previews`
 * share a single OS watcher handle per project folder and close it immediately when the last subscriber releases.
 */
export class RootWatchRegistry {
  readonly #entries = new Map<string, { watcher: FSWatcher; subscribers: Set<RootWatchSubscriber> }>();
  readonly #open: WatchOpener;

  constructor(open: WatchOpener = defaultWatchOpener) {
    this.#open = open;
  }

  /** Number of currently open recursive OS watchers. */
  get size(): number {
    return this.#entries.size;
  }

  /** Number of active subscribers sharing the watcher for `root`. */
  subscribers(root: string): number {
    return this.#entries.get(watchKey(root))?.subscribers.size ?? 0;
  }

  /** Acquires a shared recursive watch on `root`; opens at most one `FSWatcher` per canonical root. */
  acquire(root: string, subscriber: RootWatchSubscriber): RootWatchHandle {
    const key = watchKey(root);
    let entry = this.#entries.get(key);
    if (!entry) {
      const subscribers = new Set<RootWatchSubscriber>();
      const watcher = this.#open(root, (event, rawName) => {
        if (!rawName) return;
        const name = String(rawName);
        for (const sub of Array.from(subscribers)) {
          try {
            sub.onEvent(event, name);
          } catch {
            // One subscriber's failure never starves sibling subscribers.
          }
        }
      });
      entry = { watcher, subscribers };
      const active = entry;
      watcher.on("error", () => {
        if (this.#entries.get(key) !== active) return;
        this.#entries.delete(key);
        const affected = [...active.subscribers];
        active.subscribers.clear();
        watcher.close();
        for (const sub of affected) {
          try {
            sub.onError?.();
          } catch {
            // Ignore subscriber cleanup errors.
          }
        }
      });
      this.#entries.set(key, entry);
    }
    entry.subscribers.add(subscriber);
    const active = entry;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        active.subscribers.delete(subscriber);
        if (active.subscribers.size === 0 && this.#entries.get(key) === active) {
          this.#entries.delete(key);
          active.watcher.close();
        }
      },
    };
  }
}

/** Shared process-wide watcher registry used by `ProjectWatch` and `Previews`. */
export const sharedWatch = new RootWatchRegistry();

/** Normalizes a watcher path to forward slashes and checks whether it belongs to project files or project assets. */
function normalizeWatchedPath(name: string, caches: ReadonlySet<string>): string | undefined {
  const relative = name.split("\\").join("/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!relative || relative.endsWith(".tmp")) return undefined;
  const parts = relative.split("/");
  if (parts.some((part) => part === ".DS_Store")) return undefined;
  const [top = "", second, third] = parts;
  if (top === ".ohmygame") {
    if (relative === ".ohmygame/assets.json") return relative;
    if (second === "media" && parts.length > 2) return relative;
    if (second === "jobs" && parts.length === 3 && third?.endsWith(".json")) return relative;
    return undefined;
  }
  if (caches.has(top) || SKIP_AT_ROOT.has(top) || parts.some((part) => SKIP.has(part))) return undefined;
  return relative;
}

interface WatchedProject {
  root: string;
  handle: RootWatchHandle;
  caches: Set<string>;
  used: number;
  idleTimer?: NodeJS.Timeout;
}

export interface ProjectWatchOptions {
  registry?: RootWatchRegistry;
  idleMs?: number;
}

/** Watches projects' files and `.ohmygame/media/` and emits `project.changed` once rapid writes settle. */
export class ProjectWatch {
  readonly #watchers = new Map<string, WatchedProject>();
  readonly #pending = new Map<string, { timer: NodeJS.Timeout; files: Set<string> }>();
  readonly #publish: (data: ProjectChangedEvent) => void;
  readonly #log: (message: string) => void;
  readonly #registry: RootWatchRegistry;
  readonly #idleMs: number;

  constructor(publish: (data: ProjectChangedEvent) => void, log: (message: string) => void, options: ProjectWatchOptions = {}) {
    this.#publish = publish;
    this.#log = log;
    this.#registry = options.registry ?? sharedWatch;
    this.#idleMs = options.idleMs ?? DEFAULT_WATCH_IDLE_MS;
  }

  /** Starts watching `root` if not already watched; evicts the least recently used project beyond MAX_WATCHED. */
  watch(root: string): void {
    const key = watchKey(root);
    const known = this.#watchers.get(key);
    if (known) {
      known.used = Date.now();
      return;
    }
    const caches = new Set<string>();
    const edited = editedSince(root);
    let handle: RootWatchHandle;
    try {
      handle = this.#registry.acquire(root, {
        onEvent: (event, name) => {
          const relative = normalizeWatchedPath(name, caches);
          if (!relative || !edited(event, name)) return;
          this.#changed(key, root, relative);
        },
        onError: () => this.forget(root),
      });
    } catch (cause) {
      this.#log(`project: can't watch ${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    const entry: WatchedProject = { root, handle, caches, used: Date.now() };
    this.#watchers.set(key, entry);
    this.#armIdle(key, entry);
    void editorCaches(root)
      .then((found) => {
        if (this.#watchers.get(key) !== entry) return;
        for (const folder of found) caches.add(folder);
      })
      .catch(() => {});
    if (this.#watchers.size > MAX_WATCHED) {
      const oldest = [...this.#watchers.values()].sort((a, b) => a.used - b.used)[0]!;
      this.forget(oldest.root);
    }
  }

  #armIdle(key: string, entry: WatchedProject): void {
    if (this.#idleMs <= 0) return;
    const remaining = this.#idleMs - (Date.now() - entry.used);
    if (remaining <= 0) {
      this.forget(entry.root);
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.#watchers.get(key) !== entry) return;
      entry.idleTimer = undefined;
      this.#armIdle(key, entry);
    }, remaining);
    entry.idleTimer.unref();
  }

  #changed(key: string, root: string, file: string): void {
    const known = this.#watchers.get(key);
    if (known) known.used = Date.now();
    const pending = this.#pending.get(key);
    const files = pending?.files ?? new Set<string>();
    files.add(file);
    clearTimeout(pending?.timer);
    const timer = setTimeout(() => {
      this.#pending.delete(key);
      const batch = [...files].sort().slice(0, 20);
      if (files.has(PROJECT_FILE) && !batch.includes(PROJECT_FILE)) batch[batch.length - 1] = PROJECT_FILE;
      this.#publish({ project: root, files: batch, ...(files.size > 20 ? { truncated: true as const } : {}) });
    }, SETTLE_MS);
    this.#pending.set(key, { timer, files });
  }

  forget(root: string): void {
    const key = watchKey(root);
    const known = this.#watchers.get(key);
    if (!known) return;
    this.#watchers.delete(key);
    clearTimeout(known.idleTimer);
    known.handle.release();
    const pending = this.#pending.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(key);
    }
  }

  close(): void {
    for (const entry of this.#watchers.values()) this.forget(entry.root);
  }
}
