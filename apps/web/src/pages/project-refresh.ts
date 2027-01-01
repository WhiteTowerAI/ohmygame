// Pure refresh scheduling and event-filtering primitives shared across project workspace panels so agent edits
// update live data without destructive preview reloads or unrelated refetches.
import type { ProjectChangedEvent } from "@omg/protocol";

/** Media extensions recognized by `project_assets` (`packages/engine/src/project/contents.ts`). */
export const ASSET_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "mp4",
  "webm",
  "mov",
  "glb",
  "gltf",
  "fbx",
  "obj",
]);

export function isSupportedAsset(name: string): boolean {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf(".");
  return dot > 0 && ASSET_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function hasExtension(filePath: string): boolean {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1;
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export interface ProjectChangeScope {
  files: boolean;
  assets: boolean;
  git: boolean;
}

/**
 * Classifies a `project.changed` event into which workspace datasets may have changed.
 * Truncated or empty batches conservatively refresh everything so no change is ever dropped.
 */
export function classifyProjectChange(changed: Pick<ProjectChangedEvent, "files" | "truncated">): ProjectChangeScope {
  const files = changed.files ?? [];
  if (changed.truncated || !files.length) return { files: true, assets: true, git: true };
  let touchedProjectFile = false;
  let touchedAsset = false;
  for (const file of files) {
    if (file.startsWith(".ohmygame/")) {
      // `ProjectWatch` already restricts `.ohmygame/` events to media, assets.json, and jobs metadata.
      touchedAsset = true;
      continue;
    }
    touchedProjectFile = true;
    // Media files or extensionless paths (e.g. renamed/deleted folders that may contain media) refresh Assets.
    if (isSupportedAsset(file) || !hasExtension(file)) touchedAsset = true;
  }
  return { files: touchedProjectFile, assets: touchedAsset, git: touchedProjectFile };
}

export interface FileChangeBatch {
  /** True for manual refreshes, resyncs, or truncated watcher batches. */
  truncated?: boolean;
  files?: readonly string[];
}

/** Whether `target` itself or any ancestor directory is contained in `prefixes`. */
export function hasPathPrefix(target: string, prefixes: ReadonlySet<string>): boolean {
  if (!prefixes.size) return false;
  if (prefixes.has(target)) return true;
  let slash = target.indexOf("/");
  while (slash !== -1) {
    if (prefixes.has(target.slice(0, slash))) return true;
    slash = target.indexOf("/", slash + 1);
  }
  return false;
}

export interface SelectedPathReconcile {
  /** `target` is absent from `files` and not under any known `hidden` entry (e.g. a newly created `dist/` folder). */
  needsRootRefresh: boolean;
  /** First already-loaded lazy hidden ancestor missing the next path segment toward `target`. */
  staleDir?: string;
}

/**
 * Determines whether opening `target` directly requires refreshing the root file/hidden scan or reloading a stale
 * already-expanded lazy hidden folder (since `ProjectWatch` intentionally ignores `dist`, `.git`, `node_modules`, etc.).
 */
export function reconcileSelectedPath(
  target: string,
  knownFiles: ReadonlySet<string>,
  hiddenSet: ReadonlySet<string>,
  loadedDirs: ReadonlyMap<string, { files: readonly { path: string }[]; folders: readonly string[] }>,
): SelectedPathReconcile {
  if (knownFiles.has(target)) return { needsRootRefresh: false };
  if (!hasPathPrefix(target, hiddenSet)) return { needsRootRefresh: true };
  const parts = target.split("/");
  if (parts.length <= 1) return { needsRootRefresh: false };
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = parts.slice(0, i + 1).join("/");
    if (!hasPathPrefix(dir, hiddenSet)) continue;
    const loaded = loadedDirs.get(dir);
    if (!loaded) return { needsRootRefresh: false };
    const nextPath = parts.slice(0, i + 2).join("/");
    const expectFolder = i < parts.length - 2;
    const found = expectFolder ? loaded.folders.includes(nextPath) : loaded.files.some((item) => item.path === nextPath);
    if (!found) return { needsRootRefresh: false, staleDir: dir };
  }
  return { needsRootRefresh: false };
}

/** Expanded lazy directories in CodePanel that overlap with a file change batch. */
export function affectedLazyDirs(
  open: ReadonlySet<string>,
  lazyFolders: ReadonlySet<string>,
  changed: FileChangeBatch,
): string[] {
  const expanded = [...open].filter((dir) => lazyFolders.has(dir));
  if (!expanded.length) return [];
  if (changed.truncated || !changed.files?.length) return expanded;
  return expanded.filter((dir) => changed.files!.some((file) => pathsOverlap(dir, file)));
}

/** Whether a file change batch can affect the currently viewed GitDiff target `filePath`. */
export function fileChangeTouchesPath(
  changed: FileChangeBatch,
  filePath: string | undefined,
): boolean {
  if (!filePath) return false;
  if (changed.truncated || !changed.files?.length) return true;
  return changed.files.some((file) => pathsOverlap(file, filePath));
}

/** Whether a `project.changed` event can affect Skill Studio metadata (skills, sandbox, or ohmygame.json). */
export function shouldReloadSkillStudio(
  changed: Pick<ProjectChangedEvent, "files" | "truncated">,
  studioRelative: string | undefined,
): boolean {
  const files = changed.files ?? [];
  if (changed.truncated || !files.length || !studioRelative || studioRelative === ".") return true;
  return files.some(
    (file) =>
      file === "ohmygame.json" ||
      pathsOverlap(file, studioRelative) ||
      pathsOverlap(file, "sandbox"),
  );
}

/** Whether a `project.changed` event can affect the currently displayed Skill document (`SKILL.md` or `README*.md`). */
export function shouldReloadSkillContent(
  changed: Pick<ProjectChangedEvent, "files" | "truncated">,
  skillFilePath: string | undefined,
): boolean {
  if (!skillFilePath) return false;
  const files = changed.files ?? [];
  if (changed.truncated || !files.length) return true;
  return files.some((file) => pathsOverlap(file, skillFilePath));
}

/** Whether a `project.changed` event can affect Plugin Studio metadata (`ohmygame.json`, `<relative>/omg-plugin.json`, or `sandbox/`). */
export function shouldReloadPluginStudio(
  changed: Pick<ProjectChangedEvent, "files" | "truncated">,
  pluginRelative: string | undefined,
): boolean {
  const files = changed.files ?? [];
  if (changed.truncated || !files.length || !pluginRelative) return true;
  const manifestPath = pluginRelative === "." ? "omg-plugin.json" : `${pluginRelative.replace(/\/+$/, "")}/omg-plugin.json`;
  return files.some((file) => file === "ohmygame.json" || pathsOverlap(file, manifestPath) || pathsOverlap(file, "sandbox"));
}

/** Whether a `plugin.changed` event is relevant to the current Plugin Studio project. */
export function shouldReloadPluginBuilder(
  event: { name?: string; startup?: boolean; installed?: boolean },
  currentName: string | undefined,
  lastKnownName: string | undefined,
  hasProblemOrMissing: boolean,
): boolean {
  if (event.startup) return false;
  if (!event.name || hasProblemOrMissing || event.installed) return true;
  return event.name === currentName || (lastKnownName !== undefined && event.name === lastKnownName);
}

export interface DeferredReloader {
  /** Records that the underlying preview/page files changed. */
  notify(): void;
  /** Updates whether automatic reloads are currently blocked (e.g. active agent turn, hydrating, or recording). */
  setBlocked(blocked: boolean): void;
  /** Clears any pending deferred reload after an explicit/manual reload already ran. */
  markReloaded(): void;
  /** Cancels timers and ignores further notifications. */
  dispose(): void;
}

/**
 * Gates destructive reloads (iframe / native WebView remounts) while blocked and coalesces into a single reload once
 * unblocked. Uses a brief trailing settle window (`settleMs`) after unblocking so a late filesystem-watcher event
 * arriving just after a turn ends merges into one reload instead of reloading twice.
 */
export function createDeferredReloader({
  blocked: initialBlocked,
  settleMs,
  onReload,
}: {
  blocked: boolean;
  settleMs: number;
  onReload: () => void;
}): DeferredReloader {
  let blocked = initialBlocked;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const fire = () => {
    clearTimer();
    pending = false;
    onReload();
  };

  return {
    notify() {
      if (disposed) return;
      if (blocked) {
        pending = true;
        clearTimer();
        return;
      }
      // If unblocking just armed a settle timer for pending changes, this live watcher event already waited its own
      // settle period — coalesce both into one immediate reload.
      fire();
    },
    setBlocked(next: boolean) {
      if (disposed || next === blocked) return;
      blocked = next;
      if (blocked) {
        // Keep `pending` if a follow-up turn starts before the post-turn settle timer fires.
        clearTimer();
        return;
      }
      if (!pending) return;
      if (settleMs <= 0) {
        fire();
        return;
      }
      clearTimer();
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed || blocked || !pending) return;
        fire();
      }, settleMs);
    },
    markReloaded() {
      clearTimer();
      pending = false;
    },
    dispose() {
      disposed = true;
      clearTimer();
      pending = false;
    },
  };
}

export interface CoalescedLoader {
  /** Starts `run` if idle, or marks a single trailing run if already in flight. */
  trigger(): Promise<void>;
  /** Stops any queued trailing run (e.g. on unmount or project switch). */
  dispose(): void;
}

/**
 * Coalesces bursts of identical async refreshes so at most one request is in flight at a time, followed by at most
 * one trailing refresh if new invalidations arrived while it ran. Passes `active()` so callers skip state writes
 * after `dispose()`.
 */
export function createCoalescedLoader(run: (active: () => boolean) => Promise<unknown>): CoalescedLoader {
  const state: { inFlight?: Promise<void>; pending: boolean; disposed: boolean } = {
    pending: false,
    disposed: false,
  };
  const active = () => !state.disposed;

  const start = (): Promise<void> => {
    state.inFlight = (async () => {
      try {
        while (!state.disposed) {
          state.pending = false;
          await run(active);
          if (!state.pending || state.disposed) break;
        }
      } finally {
        state.inFlight = undefined;
      }
    })();
    return state.inFlight;
  };

  return {
    trigger() {
      if (state.disposed) return Promise.resolve();
      if (state.inFlight) {
        state.pending = true;
        return state.inFlight;
      }
      return start();
    },
    dispose() {
      state.disposed = true;
      state.pending = false;
    },
  };
}

export type SkillStudioLifecycle =
  | { kind: "draft"; totalCount: number }
  | { kind: "partial"; linkedCount: number; totalCount: number }
  | { kind: "disabled"; totalCount: number }
  | { kind: "partial-disabled"; disabledCount: number; totalCount: number }
  | { kind: "mixed"; totalCount: number }
  | { kind: "on-demand"; totalCount: number }
  | { kind: "always"; totalCount: number };

/** Classifies a Skill Studio's global link and activation state for Skills › Mine. */
export function classifySkillStudioLifecycle(
  totalCount: number,
  linked: readonly { scope: string; off?: string; mode?: "always" | "on-demand" }[],
): SkillStudioLifecycle {
  if (!linked.length) return { kind: "draft", totalCount };
  if (totalCount > 1 && linked.length < totalCount) return { kind: "partial", linkedCount: linked.length, totalCount };
  const disabledCount = linked.filter((skill) => skill.scope === "global" && skill.off === "disabled").length;
  if (disabledCount === linked.length) return { kind: "disabled", totalCount };
  if (disabledCount > 0) return { kind: "partial-disabled", disabledCount, totalCount };
  const modes = new Set(linked.map((skill) => (skill.mode === "on-demand" ? "on-demand" : "always")));
  if (modes.size > 1) return { kind: "mixed", totalCount };
  return { kind: modes.has("on-demand") ? "on-demand" : "always", totalCount };
}

export type PluginStudioLifecycle = "global" | "disabled" | "studio" | "unlinked";

/** Classifies a Plugin Studio's authoritative link and enabled state for Plugins › Mine. */
export function classifyPluginStudioLifecycle(
  linked: { disabled?: boolean } | undefined,
  info: { linkScope?: "global" | "studio" | "none"; disabled?: boolean } | undefined,
): PluginStudioLifecycle {
  if (linked) return linked.disabled ? "disabled" : "global";
  if (info?.linkScope === "global") return info.disabled ? "disabled" : "global";
  if (info?.linkScope === "studio") return "studio";
  if (info?.linkScope === "none") return "unlinked";
  return "studio";
}
