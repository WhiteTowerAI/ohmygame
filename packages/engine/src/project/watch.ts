// Watches active project folders for game files, `.ohmygame/media/`, and asset metadata changes so frontends
// refresh Assets and Files live without tying them to game preview reloads.
import { watch, type FSWatcher } from "node:fs";
import type { ProjectChangedEvent } from "@omg/protocol";
import { editedSince } from "../core/watch.ts";
import { editorCaches, SKIP } from "./contents.ts";
import { PROJECT_FILE } from "./paths.ts";

const SETTLE_MS = 250;
const MAX_WATCHED = 20;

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
  if (caches.has(top) || parts.some((part) => SKIP.has(part))) return undefined;
  return relative;
}

/** Watches projects' files and `.ohmygame/media/` and emits `project.changed` once rapid writes settle. */
export class ProjectWatch {
  readonly #watchers = new Map<string, { watcher: FSWatcher; caches: Set<string>; used: number }>();
  readonly #pending = new Map<string, { timer: NodeJS.Timeout; files: Set<string> }>();
  readonly #publish: (data: ProjectChangedEvent) => void;
  readonly #log: (message: string) => void;

  constructor(publish: (data: ProjectChangedEvent) => void, log: (message: string) => void) {
    this.#publish = publish;
    this.#log = log;
  }

  /** Starts watching `root` if not already watched; evicts the least recently used project beyond MAX_WATCHED. */
  watch(root: string): void {
    const known = this.#watchers.get(root);
    if (known) {
      known.used = Date.now();
      return;
    }
    const caches = new Set<string>();
    let watcher: FSWatcher;
    try {
      const edited = editedSince(root);
      watcher = watch(root, { recursive: true }, (event, name) => {
        if (!name) return;
        const relative = normalizeWatchedPath(name, caches);
        if (!relative || !edited(event, name)) return;
        this.#changed(root, relative);
      });
    } catch (cause) {
      this.#log(`project: can't watch ${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    const entry = { watcher, caches, used: Date.now() };
    watcher.on("error", () => this.forget(root));
    this.#watchers.set(root, entry);
    void editorCaches(root)
      .then((found) => {
        if (this.#watchers.get(root) !== entry) return;
        for (const folder of found) caches.add(folder);
      })
      .catch(() => {});
    if (this.#watchers.size > MAX_WATCHED) {
      const oldest = [...this.#watchers.entries()].sort((a, b) => a[1].used - b[1].used)[0]![0];
      this.forget(oldest);
    }
  }

  #changed(root: string, file: string): void {
    const pending = this.#pending.get(root);
    const files = pending?.files ?? new Set<string>();
    files.add(file);
    clearTimeout(pending?.timer);
    const timer = setTimeout(() => {
      this.#pending.delete(root);
      const batch = [...files].sort().slice(0, 20);
      if (files.has(PROJECT_FILE) && !batch.includes(PROJECT_FILE)) batch[batch.length - 1] = PROJECT_FILE;
      this.#publish({ project: root, files: batch, ...(files.size > 20 ? { truncated: true as const } : {}) });
    }, SETTLE_MS);
    this.#pending.set(root, { timer, files });
  }

  forget(root: string): void {
    const known = this.#watchers.get(root);
    if (!known) return;
    this.#watchers.delete(root);
    known.watcher.close();
    const pending = this.#pending.get(root);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(root);
    }
  }

  close(): void {
    for (const root of this.#watchers.keys()) this.forget(root);
  }
}
