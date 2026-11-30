import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import type { TurnChanges } from "../shared/contracts.js";
import { countLineChanges } from "../shared/line-diff.js";
import { PROJECT_BUILD_DIRECTORY, PROJECT_DATA_DIRECTORY, PROJECT_IDENTITY_FILES, PROJECT_LOCAL_DIRECTORY } from "../shared/project-layout.js";
import { changeText, MAX_CHANGE_BYTES } from "./file-line-changes.js";
import { INLINE_MAX_BYTES, type Collection, type ContentStore } from "./checkpoint-content.js";
import { operating } from "./checkpoint-index.js";
import {
  FileChangedError,
  CheckpointFileTooLargeError,
  DamagedObjectError,
  SourceError,
  TREE_MODE,
  blobId,
  fileBlobId,
  fromSource,
  isOid,
  placeFile,
  readCommit,
  readCommitParent,
  readCommitTime,
  readCommitTree,
  readTree,
  writeAtomically,
  writeCommit,
  writeTree,
  type Commit,
  type ObjectReader,
  type ObjectType,
  type ObjectWriter,
  type StoredObject,
  type TreeEntry,
} from "./checkpoint-objects.js";
import {
  CheckpointRepositories,
  CheckpointStoreError,
  HISTORY_FILES,
  appendCommit,
  finishMigration,
  readClearCutoff,
  readCommits,
  readHead,
  removeFolder,
  storageOf,
  writeCommits,
  writeHead,
  type CheckpointProject,
  type History,
} from "./checkpoint-repository.js";
import type { CloneFile } from "./file-clone.js";
import { fileStats, listFolder } from "./checkpoint-objects.js";

export type { CheckpointProject } from "./checkpoint-repository.js";

export interface CheckpointChange {
  /** Workspace path with forward slashes. */
  path: string;
  kind: "added" | "modified" | "removed";
}

export interface CheckpointRestoreResult {
  /** The workspace as it was just before, so `restore` can take the change back. */
  previous: string;
  /** Workspace paths that were written or removed, in path order. */
  changed: string[];
}

export interface CheckpointUndoResult extends CheckpointRestoreResult {
  /**
   * Paths that could not simply be put back, in path order. See `CheckpointStore.undo`. With `"keep"` they were left
   * as they are, and with a list of paths to overwrite they were overwritten.
   */
  conflicts: string[];
}

export interface CheckpointPruneResult {
  /** How many stored objects were removed, and how many bytes they took on disk. */
  removed: number;
  bytes: number;
}

/** What a store holds, and what clearing the history before a time would remove of it. */
export interface CheckpointUsage extends CheckpointPruneResult {
  /** The bytes on disk of everything the store holds. */
  held: number;
}

/** Two snapshots that enclose the changes to undo, such as one Agent turn. */
export interface CheckpointRange {
  before: string;
  after: string;
}

export interface CheckpointUndoOptions {
  /** Restore only these undone paths to their actual pre-undo snapshots. */
  reapply?: Record<string, string>;
  /**
   * What to do with conflicts: leave those paths as they are, or overwrite the ones that are listed. A file that
   * became a conflict after the list was made is not in it, and so refuses the undo. A path that is in the list is
   * overwritten as it is when the undo runs, also when it was saved again meanwhile: `previous` holds it. Without
   * this an undo with conflicts is refused.
   */
  conflicts?: "keep" | { overwrite: readonly string[] };
}

/**
 * A restore or an undo was refused because of these paths. The workspace was not touched. `blocked` are the ones
 * among them that cannot be put back whatever the caller chooses.
 */
export class CheckpointConflictError extends Error {
  constructor(
    readonly conflicts: string[],
    readonly blocked: string[],
  ) {
    super(
      `These files cannot be put back without losing later changes: ${conflicts.join(", ")}`,
    );
  }
}

/**
 * Something else changed this file while a restore or an undo was under way.
 * The file was left as it is, what had already been changed was taken back,
 * and the operation can be tried again.
 */
export class CheckpointChangedError extends Error {
  constructor(readonly path: string) {
    super(
      `The workspace changed while a checkpoint was being put back: ${path}`,
    );
  }
}

/**
 * A restore or an undo failed part way and could not take back all it had changed. `previous` holds the workspace as
 * it was before, or as it was before an earlier restore or undo that never came to an end. `found` holds the
 * workspace as this operation found it. The two differ only after such an earlier one, and what was done to the
 * workspace since then is in `found` alone.
 */
export class CheckpointIncompleteError extends Error {
  constructor(
    readonly previous: string,
    readonly found: string,
    cause: unknown,
  ) {
    super("The workspace is partly changed", { cause });
  }
}

interface FileEntry {
  oid: string;
  mode: string;
}

interface Change {
  path: string;
  /** The file on the side the diff starts from; absent when there is none. */
  from?: FileEntry;
  /** The file on the side the diff leads to; absent when there is none. */
  to?: FileEntry;
}

/** What tells that a file on disk is still the one that was read or written. */
interface FileSignature {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}

/**
 * A file as an operation read or wrote it. One that was changed a moment
 * before can change again without its size or times showing it, so such a
 * file is known again by its content.
 */
interface RecordedFile extends FileSignature {
  unsettled: boolean;
}

type Signatures = Map<string, RecordedFile>;
type StatCache = Map<string, FileSignature & FileEntry>;

interface Snapshot extends Commit {
  commit: string;
  history: History;
  /** Every file the snapshot holds, as the walk saw it. */
  seen: Signatures;
  paths: WorkspacePaths;
  /** The `.gitignore` rules of each folder the walk went into. */
  rules: Map<string, GitignoreRules>;
}

interface Walk {
  history: History;
  workspace: string;
  started: number;
  cached: StatCache;
  settled: StatCache;
  seen: Signatures;
  paths: WorkspacePaths;
  objects: ObjectWriter;
  unreadable: string[];
  rules: Map<string, GitignoreRules>;
}

interface Comparison {
  changes: Change[];
  omitted: Change[];
}

/** The changes an operation has made so far, and what each file it wrote looked like afterwards. */
interface Progress {
  made: Change[];
  written: Signatures;
}

const STAT_CACHE_FILE = HISTORY_FILES.statCache;
const UNFINISHED_FILE = HISTORY_FILES.unfinished;
const PRUNED_FILE = HISTORY_FILES.pruned;
// A snapshot can be taken some time before the entry that names it is written: the snapshot that closes a turn is
// recorded when the whole run is over. What was written this recently is kept, with everything it needs.
const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;
const FILE_CONCURRENCY = 16;
// Folders of an earlier version's repository moved at a time: see `CheckpointStore.migrate`.
const MIGRATION_WORKERS = 4;
const READ_ATTEMPTS = 3;
// A file changed this recently can change again without its size or times showing it: file systems keep times
// no finer than a few milliseconds on Linux and two seconds on FAT. The next snapshot reads it again instead of
// trusting the cache.
const UNSETTLED_MS = 2_000;
// Dependencies and version control are left out wherever they are. Build output and OhMyGame's files for this
// computer are left out at the workspace root only: a game may keep its own `levels/build/`. The rest of
// `.ohmygame/` is kept, unlike in the file tree and in published archives, because asset metadata must go back
// together with the assets it describes. The project's cover and logo stay as they are when a turn is undone.
// Generation history and Godot's generated cache are not project creative state.
const EXCLUDED_ANYWHERE = new Set(["node_modules", ".git"]);
const EXCLUDED_AT_ROOT = new Set([
  "dist",
  "build",
  "out",
  ".godot",
  PROJECT_LOCAL_DIRECTORY,
  PROJECT_BUILD_DIRECTORY,
  ...PROJECT_IDENTITY_FILES,
  ".ohmygame-install-pending",
  // compat: since beta.5.5, remove from beta.7 and 2026-12-06. Projects kept agent attachments in `.data/`, and Node
  // thumbnails and story runtime updates straight in `.ohmygame/`.
  ".data/agent-attachments",
  ".ohmygame/thumbnails",
  ".ohmygame/story-runtime",
  "canvas/jobs.json",
]);
// What a project's `.gitignore` files ignore is left out as well, wherever they are, except the files OhMyGame keeps
// for the project at the workspace root, which must go back together with the assets they describe, and the
// `.gitignore` files themselves, which say what each snapshot left out.
const GITIGNORE = ".gitignore";
// compat: since beta.5.5, remove `.data` from beta.7 and 2026-12-06. Projects kept their asset records there.
const KEPT_DESPITE_GITIGNORE = [PROJECT_DATA_DIRECTORY, ".data", "canvas"];
const MAX_GITIGNORE_BYTES = 1024 * 1024;
const CASE_INSENSITIVE =
  process.platform === "darwin" || process.platform === "win32";
const TEMPORARY_PREFIX = ".ohmygame-checkpoint-";
const TEMPORARY_SUFFIX = ".tmp";
// A file that is gone by the time it is read is left out of a snapshot: the folder it was listed in changed meanwhile.
const GONE = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
// A file or folder that is there and may not be read, or that another program holds open on Windows, is left out as
// well, and the snapshot names it: otherwise the path would look later like one that was not there.
const UNREADABLE = new Set(["EACCES", "EPERM", "EBUSY"]);

function excluded(relativePath: string): boolean {
  if (EXCLUDED_AT_ROOT.has(relativePath)) return true;
  const name = path.posix.basename(relativePath);
  // Many file systems ignore case, and there `.Git` is the same folder as `.git`.
  return temporary(name) || EXCLUDED_ANYWHERE.has(name.toLowerCase());
}

/** Whether a name is one this store gives the files it writes before it renames them into place. */
function temporary(name: string): boolean {
  return name.startsWith(TEMPORARY_PREFIX) && name.endsWith(TEMPORARY_SUFFIX);
}

/**
 * The `.gitignore` rules that apply in one folder of a workspace, from the
 * root down. As in git, the deepest file that says anything about a path
 * decides, and nothing below an ignored folder is looked at.
 */
class GitignoreRules {
  static readonly none = new GitignoreRules([]);

  private constructor(
    readonly levels: ReadonlyArray<{ base: string; rules: Ignore }>,
  ) {}

  /** The rules of a folder at `base` whose `.gitignore` holds `rules`. */
  within(base: string, rules: Ignore | undefined): GitignoreRules {
    return rules ? new GitignoreRules([...this.levels, { base, rules }]) : this;
  }

  ignores(relativePath: string, folder: boolean): boolean {
    if (
      path.posix.basename(relativePath) === GITIGNORE ||
      KEPT_DESPITE_GITIGNORE.some(
        (kept) => relativePath === kept || relativePath.startsWith(`${kept}/`),
      )
    )
      return false;
    for (let index = this.levels.length - 1; index >= 0; index -= 1) {
      const { base, rules } = this.levels[index]!;
      const local = base ? relativePath.slice(base.length + 1) : relativePath;
      let result: { ignored: boolean; unignored: boolean };
      try {
        result = rules.test(folder ? `${local}/` : local);
      } catch {
        // A name the matcher does not take is recorded, which never loses anything.
        return false;
      }
      if (result.ignored) return true;
      if (result.unignored) return false;
    }
    return false;
  }
}

/**
 * Whether snapshots record a path of a workspace, so that Undo can bring back
 * a change to it: it isn't excluded and no `.gitignore` on the way ignores it.
 * `folder` says whether the path is a folder. The rules read are kept, so ask
 * one of these about many paths of the same workspace at a time.
 */
export function checkpointCoverage(
  workspacePath: string,
): (relativePath: string, folder: boolean) => Promise<boolean> {
  const cache = new Map<string, Promise<GitignoreRules>>();
  const rulesIn = (folder: string): Promise<GitignoreRules> => {
    let rules = cache.get(folder);
    if (!rules) {
      rules = (async () => {
        const inherited = folder
          ? await rulesIn(path.posix.dirname(folder) === "." ? "" : path.posix.dirname(folder))
          : GitignoreRules.none;
        const file = path.join(workspacePath, ...folder.split("/").filter(Boolean), GITIGNORE);
        // As in a snapshot, a linked ignore file holds no rules.
        if (!(await lstat(file).catch(() => undefined))?.isFile()) return inherited;
        const content = await readFile(file).catch(() => undefined);
        return content ? inherited.within(folder, gitignoreRules(content)) : inherited;
      })();
      cache.set(folder, rules);
    }
    return rules;
  };
  return async (relativePath, folder) => {
    const parts = relativePath.split("/");
    for (let index = 1; index <= parts.length; index += 1) {
      const prefix = parts.slice(0, index).join("/");
      if (excluded(prefix)) return false;
      // Nothing below an ignored folder is looked at.
      const rules = await rulesIn(parts.slice(0, index - 1).join("/"));
      if (rules.ignores(prefix, index < parts.length || folder)) return false;
    }
    return true;
  };
}

/** The rules a `.gitignore` holds. Undefined for one that is too large or that the matcher cannot take: it ignores nothing. */
function gitignoreRules(content: Buffer): Ignore | undefined {
  if (content.length > MAX_GITIGNORE_BYTES) return undefined;
  try {
    // Git compares names without case where the file system does by default.
    return ignore({ ignorecase: CASE_INSENSITIVE }).add(
      content.toString("utf8"),
    );
  } catch {
    // Rules the matcher cannot take ignore nothing, wherever they are read.
    return undefined;
  }
}

/** Where a project's checkpoints are kept. */
export interface CheckpointLocation {
  /** The folder of the store, which the projects on the same volume share. */
  store: string;
  /** The folder of the project's own records in it. */
  history: string;
  /** Whether its checkpoints are still being moved there from where earlier versions kept them. */
  migrating: boolean;
}

export interface CheckpointStoreOptions {
  /**
   * The app's data folder, where projects on its volume keep their
   * checkpoints and which names this installation's stores elsewhere.
   * Without it each project keeps a store of its own beside its workspace.
   */
  dataDirectory?: string;
  /** How files are cloned; for tests. */
  clone?: CloneFile;
  /** The root of the volume a workspace is on, or undefined when it is the app's data's; for tests. */
  volume?: (workspace: string, data: string) => Promise<string | undefined>;
}

/**
 * Snapshots of a project's workspace, so the changes between two snapshots
 * can be shown and undone. The store never uses the workspace's own `.git`,
 * but leaves out what its `.gitignore` files ignore. Excluded paths are never
 * recorded and never touched. Neither is a path that a `.gitignore` of one of
 * the snapshots an operation looks at ignores, nor a path that could not be
 * read when one of them was taken: each snapshot names those paths.
 *
 * Snapshots are git commits and trees, kept with the content of files in a
 * store that the projects on the same volume share: see
 * `CheckpointRepositories` and `ContentStore`.
 *
 * A restore or an undo replaces or removes a file only when a snapshot holds
 * it exactly as it is on disk, so what it overwrites can be had back. The
 * daemon must use one store: operations on a project run one at a time per
 * store.
 */
export class CheckpointStore {
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #limit = limiter(FILE_CONCURRENCY);
  readonly #gitignores = new Map<string, Ignore | undefined>();
  readonly #repositories: CheckpointRepositories;
  /** One pass per project: a prune, a clear, or finding what a clear would remove. */
  readonly #prunes = new Map<
    string,
    {
      issued: Set<string>;
      result: Promise<CheckpointUsage | undefined>;
      /** Whether this pass is a prune, which a prune due at the same time can join. */
      prune: boolean;
    }
  >();
  /** The migrations under way or waiting, by project folder. */
  readonly #migrations = new Map<string, Promise<boolean>>();
  /** Project folders whose migration stops at the next object, as they are being removed. */
  readonly #stopping = new Set<string>();
  /** Whether the app is closing: migrations stop at the next object, and none starts. */
  #closing = false;
  /** Work that goes on after what asked for it returned, such as collecting after a project was removed. */
  readonly #background = new Set<Promise<unknown>>();

  constructor(options: CheckpointStoreOptions = {}) {
    this.#repositories = new CheckpointRepositories(options);
  }

  /** Records the workspace as it is now and returns the commit that holds it. */
  snapshot(project: CheckpointProject): Promise<string> {
    return this.#serialize(
      project,
      async () => (await this.#snapshot(project)).commit,
    );
  }

  /**
   * Resolves when no snapshot, restore or undo of the project is under way or
   * waiting in this store. A caller that is about to remove the project waits
   * for it, because an operation that is still running writes to the store.
   * From then on until the folder is gone it must ask for no further one: an
   * operation that starts while the folder is being removed writes into it.
   */
  async settled(project: CheckpointProject): Promise<void> {
    const key = storageOf(project);
    // An operation that is asked for while this waits is waited for as well.
    for (
      let queued = this.#queues.get(key);
      queued;
      queued = this.#queues.get(key)
    )
      await queued;
  }

  /** Resolves when no snapshot, restore, undo, migration or collection of any project is under way or waiting. */
  async idle(): Promise<void> {
    for (
      let pending = this.#pending();
      pending.length;
      pending = this.#pending()
    )
      await Promise.allSettled(pending);
  }

  /**
   * Before the app closes: stops migrations at the next object, as what is
   * left of one is moved the next time, and resolves when nothing is under
   * way any more.
   */
  async close(): Promise<void> {
    this.#closing = true;
    await this.idle();
  }

  #pending(): Promise<unknown>[] {
    return [
      ...this.#queues.values(),
      ...this.#migrations.values(),
      ...this.#background,
    ];
  }

  /** Whether the migration of the project in `key` is to stop. */
  #stops(key: string): boolean {
    return this.#closing || this.#stopping.has(key);
  }

  /** Where the project's checkpoints are kept, or undefined when it has none yet. */
  async location(
    project: CheckpointProject,
  ): Promise<CheckpointLocation | undefined> {
    const history = await this.#history(project);
    return (
      history && {
        store: history.store.root,
        history: history.directory,
        migrating: !!history.legacy,
      }
    );
  }

  /**
   * Removes the project's checkpoints along with the project: `remove`
   * removes its folder, and the history goes after it. What only the
   * history needed is removed from the store a moment later.
   */
  async removing<T>(
    project: CheckpointProject,
    remove: () => Promise<T>,
  ): Promise<T> {
    const key = storageOf(project);
    // A migration moves objects into the store until it stops, which it does at the next one.
    this.#stopping.add(key);
    try {
      await this.#migrations.get(key)?.catch(() => {});
      await this.settled(project);
      const history = await this.#history(project).catch(() => undefined);
      const result = await remove();
      this.#repositories.forget(project);
      if (history) {
        await history.store.registerHistory(async () => {
          if (!(await this.#repositories.namedElsewhere(history, key)))
            await removeFolder(history.directory).catch(() => {});
        });
        const collecting = this.#collect(history.store).catch(() => {});
        this.#background.add(collecting);
        void collecting.finally(() => this.#background.delete(collecting));
      }
      return result;
    } finally {
      this.#stopping.delete(key);
    }
  }

  /** Lists the files that differ between two snapshots, in path order. A path that either of them could not read is not listed. */
  async diff(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<CheckpointChange[]> {
    return operating(() => this.#differences(project, from, to));
  }

  async #differences(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<CheckpointChange[]> {
    const objects = await this.#objects(project);
    const { changes } = await this.#compare(
      objects,
      await readCommit(objects, from),
      await readCommit(objects, to),
    );
    return changes
      .map((change): CheckpointChange => ({
        path: change.path,
        kind: !change.from ? "added" : !change.to ? "removed" : "modified",
      }))
      .sort((left, right) => compare(left.path, right.path));
  }

  /** Whether `to` couldn't read a path `from` could, so comparing them can't say whether it changed. */
  async lostSight(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<boolean> {
    return operating(() => this.#unseen(project, from, to));
  }

  async #unseen(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<boolean> {
    const objects = await this.#objects(project);
    const [before, after] = await Promise.all([
      readCommit(objects, from),
      readCommit(objects, to),
    ]);
    return after.unreadable.some((file) => !before.unreadable.includes(file));
  }

  /** Immutable, bounded text statistics for the end-of-turn summary. */
  async summarize(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<TurnChanges> {
    return operating(() => this.#statistics(project, from, to));
  }

  async #statistics(
    project: CheckpointProject,
    from: string,
    to: string,
  ): Promise<TurnChanges> {
    const items = [];
    const text = async (commit: string, filePath: string) => {
      try {
        return changeText(
          await this.read(project, commit, filePath, MAX_CHANGE_BYTES),
        );
      } catch (cause) {
        if (cause instanceof CheckpointFileTooLargeError) return undefined;
        throw cause;
      }
    };
    for (const change of await this.diff(project, from, to)) {
      const before =
        change.kind === "added" ? "" : await text(from, change.path);
      const after =
        change.kind === "removed" ? "" : await text(to, change.path);
      items.push({
        ...change,
        ...(before !== undefined && after !== undefined
          ? { lines: countLineChanges(before, after) }
          : {}),
      });
    }
    return { files: items.length, items };
  }

  /**
   * Reads a file as a snapshot holds it, or the target of a symbolic link.
   * Undefined when the snapshot has no file there. The whole file is held in
   * memory, so this is for files a diff view would show.
   */
  async read(
    project: CheckpointProject,
    commit: string,
    filePath: string,
    maxBytes?: number,
  ): Promise<Uint8Array | undefined> {
    return operating(() => this.#content(project, commit, filePath, maxBytes));
  }

  async #content(
    project: CheckpointProject,
    commit: string,
    filePath: string,
    maxBytes?: number,
  ): Promise<Uint8Array | undefined> {
    const objects = await this.#objects(project);
    let tree = await readCommitTree(objects, commit);
    const names = filePath.split("/");
    for (const [index, name] of names.entries()) {
      const entry = (await this.#entries(objects, tree)).get(name);
      if (index === names.length - 1)
        return entry && entry.mode !== TREE_MODE
          ? maxBytes === undefined
            ? await objects.read(entry.oid, "blob")
            : await objects.readBlobLimited(entry.oid, maxBytes)
          : undefined;
      if (entry?.mode !== TREE_MODE) return undefined;
      tree = entry.oid;
    }
    return undefined;
  }

  /**
   * The snapshot from before a restore or an undo that never came to an end,
   * for example because the app quit, and so may have left the workspace
   * partly changed. Restoring it puts the workspace back as it was. Undefined
   * when the last restore or undo ran to its end.
   * An unreadable or malformed record is an error, not an absent recovery.
   */
  async unfinished(project: CheckpointProject): Promise<string | undefined> {
    const history = await this.#history(project);
    return history && (await this.#unfinished(history));
  }

  async #unfinished(history: History): Promise<string | undefined> {
    let text: string;
    try {
      text = await readFile(
        path.join(history.directory, UNFINISHED_FILE),
        "utf8",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
    const { previous } = JSON.parse(text) as { previous?: unknown };
    if (typeof previous !== "string" || !isOid(previous))
      throw new Error("Invalid checkpoint recovery record");
    await readCommit(history.objects, previous);
    return previous;
  }

  /**
   * Removes the snapshots that nothing names any more, with the files that
   * only they held. `referenced` lists the snapshots that something outside
   * the store still names, such as the entries on every branch of every
   * conversation.
   *
   * Kept besides are the newest snapshot, the one an unfinished restore goes
   * back to, every snapshot this store hands out while the prune runs, and
   * everything written in the last day, with all they need. A snapshot is not
   * kept for being the parent of another: every snapshot is, so a walk along
   * parents stops where one was removed. A snapshot or folder that is named
   * and cannot be read stops the prune before anything is removed, because
   * what it needs is not known. One that is not there at all needs nothing.
   * What another project of the same store needs stays as well.
   *
   * What the named snapshots need is worked out beside other operations.
   * Object enumeration, final reachability checks and removal wait for them.
   * `proceed` is asked once it is their turn, and the prune is left for later
   * when it says no, for example while the project is being removed or changed.
   * It is left for later as well while checkpoints of the store are still
   * being moved from where earlier versions kept them.
   *
   * With `before`, the prune also clears the history from before that time,
   * as `clear` does, for the user's choice to clear it automatically:
   * `referenced` then names only what is kept by that time.
   *
   * Concurrent requests share the running prune. Undefined when the last
   * prune was less than `interval` ago.
   */
  prune(
    project: CheckpointProject,
    referenced: () => Promise<Iterable<string>>,
    options: {
      interval?: number;
      proceed?: () => boolean;
      before?: number;
    } = {},
  ): Promise<CheckpointPruneResult | undefined> {
    return withoutHeld(
      this.#sweep(project, referenced, options, true, options.before, true),
    );
  }

  /**
   * Removes, at the user's request, the history from before `before`, a time
   * in milliseconds since the epoch: everything that `referenced` does not
   * need goes, however a conversation names it. `referenced` lists the
   * snapshots to keep whole, which the caller chooses by that time. The turns
   * that began before it cannot be undone afterwards. What else is kept is as
   * `prune` keeps it, and the newest snapshot stays whatever its time.
   *
   * `proceed` and the shared running pass are as in `prune`, except that this
   * waits for a pass under way instead of joining it: it removes what that
   * one leaves.
   */
  clear(
    project: CheckpointProject,
    referenced: () => Promise<Iterable<string>>,
    options: { before: number; proceed?: () => boolean },
  ): Promise<CheckpointPruneResult | undefined> {
    return withoutHeld(
      this.#sweep(project, referenced, options, true, options.before, false),
    );
  }

  /**
   * What the project's history holds on disk: everything its snapshots need,
   * also what it shares with other projects. With `referenced`, also what
   * `clear` would remove: all that those snapshots, and other projects, do
   * not need. Nothing is removed, and no store is made.
   */
  async usage(
    project: CheckpointProject,
    referenced?: () => Promise<Iterable<string>>,
  ): Promise<CheckpointUsage> {
    if (referenced) {
      const usage = await this.#sweep(project, referenced, {}, false, undefined, false);
      if (usage) return usage;
    }
    // What a clear would remove is not known while another history of the store is migrating: see `#collect`.
    const history = await this.#history(project);
    if (!history || !(await readHead(history.directory)))
      return { removed: 0, bytes: 0, held: 0 };
    // The size alone does not wait for snapshots being taken, nor they for it.
    const held = await operating(() => this.#held(history));
    return { removed: 0, bytes: 0, held };
  }

  async #sweep(
    project: CheckpointProject,
    referenced: (() => Promise<Iterable<string>>) | undefined,
    options: {
      interval?: number;
      proceed?: () => boolean;
    },
    remove: boolean,
    cleared: number | undefined,
    prune: boolean,
  ): Promise<CheckpointUsage | undefined> {
    const key = storageOf(project);
    // Only a prune comes at most once in an interval, and joins a prune under way. Anything else comes after the pass
    // under way, and so does a prune that also clears, which removes more than one that does not.
    const running = this.#prunes.get(key);
    if (prune && cleared === undefined && running?.prune) return running.result;
    for (
      let pending = running;
      pending;
      pending = this.#prunes.get(key)
    )
      await pending.result.catch(() => {});
    // A snapshot handed out from now on may be named before the removal although nothing named it before.
    const issued = new Set<string>();
    const run = async (): Promise<CheckpointUsage | undefined> => {
      const history = await this.#history(project);
      // A project without checkpoints does not get a store from this.
      if (!history || !(await readHead(history.directory)))
        return { removed: 0, bytes: 0, held: 0 };
      // Nothing is removed while objects are still on their way into the store: see `migrate`.
      if (history.legacy)
        return remove
          ? undefined
          : { removed: 0, bytes: 0, held: await this.#held(history) };
      if (
        prune &&
        !(await due(history.directory, Date.now(), options.interval ?? 0))
      )
        return undefined;
      const kept = new Set<string>();
      if (referenced)
        for (const root of await referenced()) {
          if (!isOid(root)) continue;
          await this.#keep(history.objects, root, kept);
        }
      return this.#serialize(project, async () => {
        const started = Date.now();
        if (
          options.proceed?.() === false ||
          !(await readHead(history.directory)) ||
          (prune && !(await due(history.directory, started, options.interval ?? 0)))
        )
          return undefined;
        const recent = started - PRUNE_GRACE_MS;
        const objects = history.store.list();
        const young = new Set(
          objects
            .filter((object) => object.changedMs >= recent)
            .map((object) => object.oid),
        );
        const commits = await readCommits(history.directory);
        const roots = [
          ...issued,
          (await readHead(history.directory)) ?? "",
          (await this.#unfinished(history)) ?? "",
          ...commits.filter((commit) => young.has(commit)),
        ];
        for (const root of roots)
          if (isOid(root)) await this.#keep(history.objects, root, kept);
        // Everything the history's own snapshots need, which is what it holds.
        const own = new Set(kept);
        for (const commit of commits) await this.#keep(history.objects, commit, own);
        const result = await this.#collect(history.store, {
          history,
          kept,
          own,
          objects,
          recent,
          beforeRemoval: remove
            ? async () => {
                if (options.proceed?.() === false) return false;
                const known = await readClearCutoff(history.directory, true);
                // Publish the cutoff with the revised commit list before any objects can disappear.
                await writeCommits(
                  history.directory,
                  commits.filter((commit) => kept.has(commit)),
                  cleared === undefined ? known : Math.max(cleared, known ?? 0),
                );
                return true;
              }
            : undefined,
        });
        if (remove && result)
          await writeAtomically(
            history.directory,
            path.join(history.directory, PRUNED_FILE),
            JSON.stringify({ at: started }),
          );
        return result;
      });
    };
    const result = run().finally(() => this.#prunes.delete(key));
    this.#prunes.set(key, { issued, result, prune });
    return result;
  }

  /**
   * Removes from a store what none of its histories needs, nor a snapshot
   * under way, and nothing written in the last day. A history whose project
   * is gone goes first. With `focus`, from one history's prune: `kept` is
   * what that history keeps, and the result counts what it held and what of
   * that could go. Undefined when the store's checkpoints are still being
   * moved into it, which leaves everything for later.
   */
  #collect(
    store: ContentStore,
    focus?: {
      history: History;
      kept: Set<string>;
      own: Set<string>;
      objects: StoredObject[];
      recent: number;
      beforeRemoval?: () => Promise<boolean>;
    },
  ): Promise<CheckpointUsage | undefined> {
    return operating(() => this.#collecting(store, focus));
  }

  async #collecting(
    store: ContentStore,
    focus?: {
      history: History;
      kept: Set<string>;
      own: Set<string>;
      objects: StoredObject[];
      recent: number;
      beforeRemoval?: () => Promise<boolean>;
    },
  ): Promise<CheckpointUsage | undefined> {
    return await store.collect(async (collection: Collection) => {
      const recent = focus?.recent ?? Date.now() - PRUNE_GRACE_MS;
      const objects = focus?.objects ?? store.list();
      const remove = !focus || !!focus.beforeRemoval;
      const needed = new Set(focus?.kept);
      for (const other of await this.#repositories.histories(store)) {
        const focused = other.id === focus?.history.id;
        if (!focused && (await this.#repositories.orphaned(other))) {
          const gone = !remove || (await removeFolder(other.directory).then(() => true, () => false));
          if (gone) continue;
        }
        if (other.migrating) return undefined;
        if (focused) continue;
        for (const root of [
          ...other.commits,
          other.head ?? "",
          other.unfinished ?? "",
        ])
          if (isOid(root)) await this.#keep(store, root, needed);
      }
      if (remove) await store.discardTemporary(recent);
      if (focus?.beforeRemoval && !(await focus.beforeRemoval())) return undefined;
      const result: CheckpointUsage = { removed: 0, bytes: 0, held: 0 };
      const candidates: string[] = [];
      for (const object of objects) {
        const own = focus?.own.has(object.oid) ?? false;
        if (own) result.held += object.size;
        if (
          needed.has(object.oid) ||
          object.changedMs >= recent ||
          collection.named(object.oid)
        )
          continue;
        if (remove) {
          if (await collection.remove(object.oid)) result.removed += 1;
        } else candidates.push(object.oid);
      }
      if (!remove) result.removed = candidates.length;
      result.bytes = remove ? collection.releasedBytes() : collection.estimateBytes(candidates);
      return result;
    });
  }

  /** The bytes on disk of everything the history's snapshots need. */
  async #held(history: History): Promise<number> {
    const own = new Set<string>();
    const roots = [
      ...(await readCommits(history.directory)),
      (await readHead(history.directory)) ?? "",
    ];
    for (const root of roots)
      if (isOid(root)) await this.#keep(history.objects, root, own);
    let held = 0;
    for (const object of history.store.list())
      if (own.has(object.oid)) held += object.size;
    if (history.legacy)
      for (const object of await history.legacy.list(0)) held += object.size;
    return held;
  }

  /**
   * The time before which the user had the history cleared, in milliseconds
   * since the epoch, or undefined. A turn that began before it names snapshots
   * that are gone, so the conversation shows it without Undo.
   */
  async cleared(project: CheckpointProject): Promise<number | undefined> {
    // As a record that cannot be read, a store that cannot be read says nothing was cleared.
    const history = await this.#history(project).catch((error: unknown) => {
      if (error instanceof CheckpointStoreError) return undefined;
      throw error;
    });
    return history && (await readClearCutoff(history.directory));
  }

  /** Whether the store still holds a snapshot. */
  held(project: CheckpointProject, commit: string): Promise<boolean> {
    return operating(async () => {
      const history = await this.#history(project);
      return !!history && (await history.objects.exists(commit));
    });
  }

  /**
   * Moves the project's checkpoints from the git repository in its folder,
   * where earlier versions kept them, into its store, and resolves to
   * whether that is done. It goes on beside other operations: an object is
   * copied into the store, checked there, and only then removed from the
   * repository, and reading looks in the store first and in the repository
   * after it, so every object is always in one of the two places.
   *
   * The 256 folders of the repository are taken a few at a time by workers
   * that each move what one holds, so the repository itself is the record of
   * what is left to move. An object that is damaged there is kept aside in
   * the history's `quarantine` folder. When nothing is left, the move is
   * finished while no other operation on the project runs. One that cannot
   * be finished now, such as because another program holds a file of the
   * repository, is tried again the next time.
   */
  migrate(project: CheckpointProject): Promise<boolean> {
    const key = storageOf(project);
    let running = this.#migrations.get(key);
    if (!running) {
      if (this.#stops(key)) return Promise.resolve(false);
      running = operating(async () => {
        const stop = () => this.#stops(key);
        const history = await this.#repositories.open(project, false);
        if (!history) return true;
        if (!history.legacy) {
          await this.#optimize(project, history, stop);
          return true;
        }
        const tally = { moved: 0, quarantined: 0 };
        await this.#transfer(history, tally, stop);
        if (stop()) return false;
        const finished = await this.#serialize(project, async () => {
          if ((await this.#transfer(history, tally, stop)) > 0 || stop()) return false;
          // The record comes before the repository goes, so that what was moved stays known.
          await writeAtomically(
            history.directory,
            path.join(history.directory, HISTORY_FILES.migrated),
            JSON.stringify({ version: 1, at: Date.now(), ...tally, optimized: false }),
          );
          await finishMigration(history, this.#repositories, project);
          return true;
        });
        if (finished) {
          const moved = await this.#repositories.open(project, false);
          if (moved && !moved.legacy) await this.#optimize(project, moved, stop);
        }
        return finished;
      }).finally(() => {
        this.#migrations.delete(key);
      });
      this.#migrations.set(key, running);
    }
    return running;
  }

  /**
   * After checkpoints moved from where earlier versions kept them, which kept
   * every version whole: makes older versions deltas from newer ones, in the
   * order the snapshots were taken, and keeps the newest version of each
   * large file as a clone of the workspace file that holds it. Once, and in
   * the background: what it does not get to stays as it is, whole. One that
   * `stop` ends is begun again the next time.
   */
  async #optimize(
    project: CheckpointProject,
    history: History,
    stop: () => boolean,
  ): Promise<void> {
    const record = path.join(history.directory, HISTORY_FILES.migrated);
    let state: Record<string, unknown>;
    try {
      state = JSON.parse(await readFile(record, "utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    if (state.version !== 1 || state.optimized !== false) return;
    // Snapshots of the same second are put in order by the newest one's line of parents.
    const head = await readHead(history.directory);
    const line = new Map<string, number>();
    for (let commit = head, steps = 0; commit && !line.has(commit); steps += 1) {
      line.set(commit, steps);
      commit = await readCommitParent(history.objects, commit).catch(() => undefined);
    }
    const snapshots: Array<{ time: number; tree: string; age: number }> = [];
    for (const commit of await readCommits(history.directory)) {
      try {
        snapshots.push({
          time: await readCommitTime(history.objects, commit),
          tree: (await readCommit(history.objects, commit)).tree,
          age: line.get(commit) ?? -1,
        });
      } catch {
        // A commit that cannot be read is left as it is.
      }
    }
    snapshots.sort((left, right) => left.time - right.time || right.age - left.age);
    for (let index = 1; index < snapshots.length; index += 1) {
      if (stop()) return;
      await history.store
        .retire(snapshots[index - 1]!.tree, snapshots[index]!.tree)
        .catch(() => {});
    }
    const tree = head && (await readCommit(history.objects, head).catch(() => undefined))?.tree;
    if (tree) await this.#relink(history, project.workspacePath, tree, "", stop).catch(() => {});
    if (stop()) return;
    await writeAtomically(
      history.directory,
      record,
      JSON.stringify({ ...state, optimized: true }),
    );
  }

  /** Keeps each large file of a tree that the workspace still holds as a clone of it. */
  async #relink(
    history: History,
    workspace: string,
    tree: string,
    prefix: string,
    stop: () => boolean,
  ): Promise<void> {
    for (const entry of await readTree(history.objects, tree)) {
      if (stop()) return;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.mode === TREE_MODE) {
        await this.#relink(history, workspace, entry.oid, relative, stop);
        continue;
      }
      if (entry.mode === "120000") continue;
      const file = path.join(workspace, ...relative.split("/"));
      const stats = await fileStats(file).catch(() => undefined);
      if (!stats?.isFile() || stats.size <= INLINE_MAX_BYTES) continue;
      await history.store.relink(entry.oid, file, stats);
    }
  }

  /** Moves what the repository still holds into the store, until `stop` says so, and returns how many objects stay there. */
  async #transfer(
    history: History,
    tally: { moved: number; quarantined: number },
    stop: () => boolean,
  ): Promise<number> {
    const legacy = history.legacy!;
    const root = path.join(legacy.directory, "objects");
    const folders = (await listFolder(root)).filter((name) =>
      /^[0-9a-f]{2}$/.test(name),
    );
    let next = folders.length;
    let left = 0;
    const worker = async () => {
      for (let index = --next; index >= 0; index = --next) {
        const folder = folders[index]!;
        for (const name of await listFolder(path.join(root, folder))) {
          if (!/^[0-9a-f]{38}$/.test(name)) continue;
          if (stop()) {
            left += 1;
            continue;
          }
          const oid = folder + name;
          // The object is whole in the store, and on disk, before it goes from the repository: see `adopt`.
          try {
            const type = await history.store.adopt(oid, legacy);
            if (type === "commit") await appendCommit(history.directory, oid);
            tally.moved += 1;
          } catch (error) {
            if (!(error instanceof DamagedObjectError)) throw error;
            // What cannot be read is kept as it was, out of the way.
            const quarantine = path.join(history.directory, HISTORY_FILES.quarantine);
            await mkdir(quarantine, { recursive: true });
            const source = legacy.file(oid);
            const target = path.join(quarantine, oid);
            try {
              await rename(source, target);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
              // Publish the complete copy before removing the original below.
              await placeFile(target, (temporary) => copyFile(source, temporary));
            }
            tally.quarantined += 1;
          }
          try {
            await legacy.remove(oid);
          } catch {
            left += 1;
          }
        }
      }
    };
    await all(Array.from({ length: MIGRATION_WORKERS }, worker));
    return left;
  }

  /** Adds an object to `kept` with everything it needs. Reading goes on beside other reads, a few at a time. */
  async #keep(
    objects: ObjectReader,
    oid: string,
    kept: Set<string>,
  ): Promise<void> {
    if (kept.has(oid)) return;
    kept.add(oid);
    let type: ObjectType;
    try {
      type = await this.#limit(() => objects.type(oid));
    } catch (error) {
      // An object that is not there at all needs nothing. One that is there and cannot be read stops the prune.
      if (error instanceof DamagedObjectError && !(await objects.exists(oid)))
        return;
      throw error;
    }
    if (type === "commit")
      await this.#keep(
        objects,
        (await this.#limit(() => readCommit(objects, oid))).tree,
        kept,
      );
    if (type !== "tree") return;
    const entries = await this.#limit(() => readTree(objects, oid));
    await all(
      entries.map(async (entry) => {
        if (entry.mode === TREE_MODE) await this.#keep(objects, entry.oid, kept);
        else kept.add(entry.oid);
      }),
    );
  }

  /**
   * Puts the whole workspace back to a snapshot. Only files that differ are
   * written or removed. It is refused, with nothing touched, when a file
   * cannot come back because something that is not part of checkpoints, such
   * as a folder of excluded files, is in its place, or because its place cannot be read now.
   * An unfinished operation must be restored to its recorded recovery checkpoint first.
   */
  restore(
    project: CheckpointProject,
    commit: string,
    complete?: (previous: string) => Promise<void>,
  ): Promise<CheckpointRestoreResult> {
    return this.#serialize(project, async () => {
      const recovering = await this.unfinished(project);
      if (recovering && commit !== recovering)
        throw new CheckpointIncompleteError(
          recovering,
          (await this.#snapshot(project)).commit,
          new Error("Recover the unfinished checkpoint operation first"),
        );
      const target = await readCommit(await this.#objects(project), commit);
      const current = await this.#snapshot(project);
      const objects = current.history.objects;
      const { changes, omitted } = await this.#compare(objects, current, target);
      // A file of the target that is left out, though the target could read its place, is one whose place cannot be read now.
      const missed = unread([target]);
      const unreadable = paths(
        omitted.filter((change) => change.to && !within(change.path, missed)),
      );
      const blocked = [
        ...unreadable,
        ...(await this.#blocked(project, current, changes, [target])),
      ].sort(compare);
      if (blocked.length) throw new CheckpointConflictError(blocked, blocked);
      await this.#apply(project, current, changes, true, complete);
      return { previous: current.commit, changed: paths(changes) };
    });
  }

  /**
   * Takes back the changes between two snapshots and leaves everything else
   * as it is now. A file that is already back as it was is left alone.
   *
   * A file is a conflict when it was changed again afterwards, or when it
   * cannot come back because something that appeared afterwards is in its
   * place. What is in its place is then a conflict as well, under its own
   * path. With conflicts the undo is refused, with nothing touched, unless
   * the caller says to keep those paths as they are or lists every one of
   * them as a path to overwrite. Files that are not part of checkpoints are
   * never removed, so a file they block is refused even then, and so is a
   * file of the range that cannot be read now.
   *
   * A path that one of the two snapshots could not read is not part of the
   * changes between them: what was changed there or below is not taken back,
   * and a file that was moved away from there counts as one that was added.
   */
  undo(
    project: CheckpointProject,
    range: CheckpointRange,
    options: CheckpointUndoOptions = {},
  ): Promise<CheckpointUndoResult> {
    return this.#serialize(project, async () => {
      const unfinished = await this.unfinished(project);
      if (unfinished)
        throw new CheckpointIncompleteError(
          unfinished,
          (await this.#snapshot(project)).commit,
          new Error("Recover the unfinished checkpoint operation first"),
        );
      const objects = await this.#objects(project);
      const [before, after] = await Promise.all([
        readCommit(objects, range.before),
        readCommit(objects, range.after),
      ]);
      // The option can come from code without types, and nothing but a list of paths gives leave to overwrite.
      const overwrite =
        options.conflicts &&
        typeof options.conflicts === "object" &&
        Array.isArray(options.conflicts.overwrite)
          ? new Set<string>(options.conflicts.overwrite)
          : undefined;
      const current = await this.#snapshot(project);
      const groups = new Map<string, Set<string>>();
      for (const [file, commit] of Object.entries(options.reapply ?? {})) {
        const scope = groups.get(commit) ?? new Set<string>();
        scope.add(file);
        groups.set(commit, scope);
      }
      const targets = await Promise.all(
        [...groups].map(async ([commit, scope]) => ({
          snapshot: await readCommit(objects, commit),
          scope,
        })),
      );
      const protectedCommits = [
        before,
        after,
        ...targets.map((target) => target.snapshot),
      ];
      const plan = async (overwrite: boolean) => {
        const plans = options.reapply
          ? await Promise.all(
              targets.map(({ snapshot, scope }) =>
                this.#undoing(
                  objects,
                  snapshot,
                  before,
                  current,
                  overwrite,
                  scope,
                ),
              ),
            )
          : [await this.#undoing(objects, before, after, current, overwrite)];
        return {
          changes: [
            ...new Map(
              plans
                .flatMap((plan) => plan.changes)
                .map((change) => [change.path, change]),
            ).values(),
          ],
          changedAgain: [
            ...new Set(plans.flatMap((plan) => plan.changedAgain)),
          ],
          unreadable: [...new Set(plans.flatMap((plan) => plan.unreadable))],
        };
      };
      const { changes, changedAgain, unreadable } = await plan(
        overwrite !== undefined,
      );
      const blocked = [
        ...unreadable,
        ...(await this.#blocked(project, current, changes, protectedCommits)),
      ].sort(compare);
      const conflicts = [...new Set([...changedAgain, ...blocked])].sort(
        compare,
      );
      // Overwriting loses the later state of every conflict, so the caller must have named each of them.
      const refused = overwrite
        ? blocked.length > 0 || conflicts.some((file) => !overwrite.has(file))
        : conflicts.length > 0 && options.conflicts !== "keep";
      if (refused && !overwrite) {
        // What no choice can put back shows only when the conflicts are overwritten: while they are kept, more is in the way.
        const overwriting = await plan(true);
        throw new CheckpointConflictError(
          conflicts,
          [
            ...unreadable,
            ...(await this.#blocked(
              project,
              current,
              overwriting.changes,
              protectedCommits,
            )),
          ].sort(compare),
        );
      }
      if (refused) throw new CheckpointConflictError(conflicts, blocked);
      const applied = changes.filter(
        (change) => !blocked.includes(change.path),
      );
      await this.#apply(project, current, applied, false);
      return { previous: current.commit, changed: paths(applied), conflicts };
    });
  }

  /**
   * Works out from the snapshots alone what an undo changes, which paths were
   * changed again after the range, and which files of the range cannot be
   * read now.
   */
  async #undoing(
    objects: ObjectReader,
    before: Commit,
    after: Commit,
    current: Snapshot,
    overwrite: boolean,
    scope?: Set<string>,
  ): Promise<{
    changes: Change[];
    changedAgain: string[];
    unreadable: string[];
  }> {
    // What happened since the range is told from all three snapshots, so that nothing one of them could not read is written or removed.
    const [{ changes: ranged }, { changes: since }, { changes: back }] =
      await Promise.all([
        this.#compare(objects, before, after),
        this.#compare(objects, after, current, [before]),
        this.#compare(objects, current, before, [after]),
      ]);
    const inRange = new Set(
      paths(ranged).filter((file) => !scope || scope.has(file)),
    );
    const edited = new Set(paths(since));
    // What it takes to bring the files of the range back; files that are already back are not in it.
    const wanted = back.filter((change) => inRange.has(change.path));

    // A file cannot be written while another file is where one of its folders must be, or below where it must be.
    const present = new Map(
      back
        .filter((change) => change.from)
        .map((change) => [change.path, change]),
    );
    const below = new Map<string, Change[]>();
    for (const change of present.values()) {
      for (const folder of parents(change.path)) {
        const files = below.get(folder);
        if (files) files.push(change);
        else below.set(folder, [change]);
      }
    }
    const obstacles = (change: Change): Change[] =>
      change.to
        ? [
            ...parents(change.path).flatMap(
              (folder) => present.get(folder) ?? [],
            ),
            ...(below.get(change.path) ?? []),
          ]
        : [];

    // An obstacle that the range itself left there goes away with the undo; one that appeared or changed later stays.
    const later = (change: Change): string[] =>
      paths(obstacles(change)).filter((obstacle) => edited.has(obstacle));
    // Such a later file is named under its own path as well: overwriting removes it.
    const changedAgain = [
      ...new Set(
        wanted.flatMap((change) =>
          edited.has(change.path) || later(change).length
            ? [change.path, ...later(change)]
            : [],
        ),
      ),
    ];
    const changes = new Map(
      wanted
        .filter((change) => overwrite || !changedAgain.includes(change.path))
        .map((change) => [change.path, change]),
    );
    // Overwriting a conflict also clears what is in the way of the file that comes back.
    for (const change of [...changes.values()]) {
      for (const obstacle of obstacles(change))
        changes.set(obstacle.path, obstacle);
    }
    const now = unread([current]);
    return {
      changes: [...changes.values()],
      changedAgain,
      // A file of the range that the workspace's `.gitignore` ignores by now is not touched either, and is named.
      unreadable: [...inRange].filter(
        (file) => within(file, now) || ignoredNow(current, file),
      ),
    };
  }

  /**
   * Looks at the workspace before anything in it is changed. Throws when a
   * file to replace or remove is no longer what the snapshot holds. Returns
   * the files that cannot be created because something these changes do not
   * remove is in their place: a file whose name differs only in case on a
   * file system that ignores case, a folder with files that are excluded or
   * that a snapshot could not read, or a place that may not be looked at.
   * `also` are the snapshots the changes were told from beside this one.
   */
  async #blocked(
    project: CheckpointProject,
    current: Snapshot,
    changes: Change[],
    also: Commit[],
  ): Promise<string[]> {
    const workspace = project.workspacePath;
    const unreadable = unread([current, ...also]);
    const removing = new Set<string>();
    await all(
      changes.map(
        async (change) =>
          change.from &&
          (await this.#limit(async () => {
            const stats = await this.#recorded(
              project,
              current.seen,
              change,
              current.paths,
            );
            if (!change.to) removing.add(identity(stats));
          })),
      ),
    );

    const places = new Map<string, Promise<"free" | "folder" | "taken">>();
    const place = (relative: string): Promise<"free" | "folder" | "taken"> => {
      let found = places.get(relative);
      if (!found) {
        found = this.#limit(async () => {
          await current.paths.check(relative);
          const stats = await lstat(path.join(workspace, relative)).catch(
            (error: NodeJS.ErrnoException) => error.code ?? "",
          );
          if (typeof stats === "string")
            return UNREADABLE.has(stats) ? "taken" : "free";
          if (stats.isDirectory()) return "folder";
          return removing.has(identity(stats)) ? "free" : "taken";
        });
        places.set(relative, found);
      }
      return found;
    };
    const blocked: string[] = [];
    await all(
      changes.map(async (change) => {
        if (change.from || !change.to) return;
        for (const folder of parents(change.path)) {
          const found = await place(folder);
          if (found === "taken") blocked.push(change.path);
          if (found !== "folder") return;
        }
        const found = await place(change.path);
        if (
          found === "taken" ||
          (found === "folder" &&
            !(await current.paths.holdsOnly(
              change.path,
              removing,
              unreadable,
              current.rules,
            )))
        )
          blocked.push(change.path);
      }),
    );
    return blocked.sort(compare);
  }

  /** Returns the stats of a file that is to be replaced or removed, and throws when it is not the file that was recorded. */
  async #recorded(
    project: CheckpointProject,
    recorded: Signatures,
    change: Change,
    paths: WorkspacePaths,
  ): Promise<Stats> {
    await paths.check(change.path);
    const file = path.join(project.workspacePath, change.path);
    const stats = await present(file);
    const signature = recorded.get(change.path);
    if (
      !stats ||
      !signature ||
      stats.isDirectory() ||
      !sameFile(signature, stats)
    )
      throw new CheckpointChangedError(change.path);
    if (signature.unsettled) {
      const oid = await (
        stats.isSymbolicLink()
          ? readlink(file, { encoding: "buffer" }).then(blobId)
          : fileBlobId(file, stats.size)
      ).catch(() => undefined);
      if (oid !== change.from!.oid)
        throw new CheckpointChangedError(change.path);
    }
    await paths.check(change.path);
    return stats;
  }

  /**
   * Makes the changes. When that fails part way, the ones already made are
   * taken back. `whole` says that the workspace is a snapshot again once the
   * changes are made, as after a restore.
   */
  async #apply(
    project: CheckpointProject,
    current: Snapshot,
    changes: Change[],
    whole: boolean,
    complete?: (previous: string) => Promise<void>,
  ): Promise<void> {
    const { history } = current;
    const unfinished = path.join(history.directory, UNFINISHED_FILE);
    if (changes.length === 0 && !complete)
      return whole ? await rm(unfinished, { force: true }) : undefined;
    // A note that is there already names the last state that was whole, which the workspace as this operation found
    // it is not. So that note stays as it is, and only a restore that runs to its end removes it.
    const earlier = await this.#unfinished(history);
    const previous = earlier ?? current.commit;
    // Says, until the end is reached, where to go back to if this process does not get there.
    if (!earlier)
      await writeAtomically(
        history.directory,
        unfinished,
        JSON.stringify({ previous }),
      );
    const progress: Progress = { made: [], written: new Map() };
    try {
      await this.#make(
        project,
        history,
        changes,
        current.seen,
        progress,
        false,
        current.paths,
      );
      // Keep the recovery checkpoint until the associated conversation rewind
      // has been persisted too. Its failure rolls files back in this operation.
      await complete?.(current.commit);
    } catch (cause) {
      // The content to return to is already in the store, so this needs no room for a new snapshot.
      const inverse = progress.made.map((change): Change => ({
        path: change.path,
        ...(change.to ? { from: change.to } : {}),
        ...(change.from ? { to: change.from } : {}),
      }));
      await this.#make(
        project,
        history,
        inverse,
        progress.written,
        { made: [], written: new Map() },
        true,
        current.paths,
      ).catch(() => {
        throw new CheckpointIncompleteError(previous, current.commit, cause);
      });
      if (earlier)
        throw new CheckpointIncompleteError(previous, current.commit, cause);
      await rm(unfinished, { force: true });
      throw cause;
    }
    if (whole || !earlier)
      await rm(unfinished, { force: true }).catch((cause) => {
        throw new CheckpointIncompleteError(previous, current.commit, cause);
      });
  }

  /**
   * Writes and removes workspace files as the changes say and notes each one
   * it makes. A file is replaced or removed only while it is still what
   * `recorded` says. Taking changes back goes on after a failure, to put
   * back as much as can be.
   */
  async #make(
    project: CheckpointProject,
    history: History,
    changes: Change[],
    recorded: Signatures,
    progress: Progress,
    goOn: boolean,
    paths: WorkspacePaths,
  ): Promise<void> {
    const workspace = project.workspacePath;
    const failures: unknown[] = [];
    // Removals go first so a file can take the place of a folder and the other way round.
    for (const change of changes) {
      if (change.to || (failures.length && !goOn)) continue;
      try {
        await this.#recorded(project, recorded, change, paths);
        await rm(path.join(workspace, change.path), { force: true });
        progress.made.push(change);
        await paths.removeEmptyParents(change.path);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length && !goOn) throw failures[0];
    // Nothing is still writing when the changes made are taken back: `all` waits for every write.
    await all(
      changes.map(
        async (change) =>
          change.to &&
          (await this.#limit(async () => {
            await this.#place(
              project,
              history,
              change,
              recorded,
              progress,
              paths,
            );
          })),
      ),
    ).catch((error: unknown) => {
      failures.push(error);
    });
    if (failures.length) throw failures[0];
  }

  /**
   * Puts one file in place and records the mutation. The content
   * goes to a temporary file beside it first, so a failure never leaves half
   * a file.
   */
  async #place(
    project: CheckpointProject,
    history: History,
    change: Change,
    recorded: Signatures,
    progress: Progress,
    paths: WorkspacePaths,
  ): Promise<void> {
    const entry = change.to!;
    const file = path.join(project.workspacePath, change.path);
    const replaced = change.from
      ? await this.#recorded(project, recorded, change, paths)
      : undefined;
    await paths.prepare(change.path);
    // The temporary name does not build on the file's own name, which may already be as long as a name can be.
    const beside = path.join(
      path.dirname(file),
      `${TEMPORARY_PREFIX}${randomUUID()}${TEMPORARY_SUFFIX}`,
    );
    try {
      if (entry.mode === "120000") {
        const target = await history.objects.read(entry.oid, "blob");
        await paths.check(change.path);
        await symlink(target, beside);
      } else {
        // A file has the permissions of the one it replaces from the start; only whether it can be executed comes from the snapshot.
        const kept = replaced?.isFile() ? replaced.mode & 0o777 : undefined;
        await history.objects.writeBlobTo(entry.oid, beside, kept, () =>
          paths.check(change.path),
        );
        await paths.check(change.path);
        const mode = kept ?? (await lstat(beside)).mode & 0o777;
        await paths.check(change.path);
        await chmod(
          beside,
          entry.mode === "100755"
            ? mode | ((mode & 0o444) >> 2)
            : mode & ~0o111,
        );
      }
      // Writing the content took time, so the place is looked at once more just before it is taken.
      if (change.from) await this.#recorded(project, recorded, change, paths);
      else {
        const existing = await present(file);
        if (existing?.isDirectory()) await paths.removeEmptyTree(change.path);
        else if (existing) throw new CheckpointChangedError(change.path);
      }
      await paths.check(change.path);
      await rename(beside, file);
      // Register the mutation before any fallible bookkeeping. Without a
      // written signature rollback refuses this file and retains recovery.
      progress.made.push(change);
      await paths.check(change.path);
      progress.written.set(change.path, {
        ...signatureOf(await lstat(file)),
        unsettled: true,
      });
    } catch (error) {
      await (async () => {
        await paths.check(change.path);
        await rm(beside, { force: true });
        await paths.removeEmptyParents(change.path);
      })().catch(() => {});
      throw error;
    }
  }

  #issue(project: CheckpointProject, commit: string): void {
    this.#prunes.get(storageOf(project))?.issued.add(commit);
  }

  async #snapshot(project: CheckpointProject): Promise<Snapshot> {
    // A project that is being removed has no workspace any more, and must not get the folder of its store back.
    // Listing the workspace shows that it is there and that it is a folder.
    await fromSource(readdir(project.workspacePath));
    const history = (await this.#history(project, true))!;
    const { directory } = history;
    const paths = await WorkspacePaths.open(project.workspacePath);
    const objects = history.writer();
    try {
      const walk: Walk = {
        history,
        workspace: project.workspacePath,
        started: Date.now(),
        cached: await readStatCache(directory),
        settled: new Map(),
        seen: new Map(),
        paths,
        objects,
        unreadable: [],
        rules: new Map(),
      };
      const tree =
        (await this.#writeDirectory(walk, "", GitignoreRules.none)) ??
        (await writeTree(objects, []));
      // The cache is only there for speed, so a failure to write it is not a failure of the snapshot.
      await writeAtomically(
        directory,
        path.join(directory, STAT_CACHE_FILE),
        JSON.stringify(Object.fromEntries(walk.settled)),
      ).catch(() => {});
      const unreadable = walk.unreadable.sort(compare);
      const head = await readHead(directory);
      const recorded = head
        ? await readCommit(history.objects, head).catch(() => undefined)
        : undefined;
      if (
        head &&
        recorded?.tree === tree &&
        recorded.unreadable.join("\0") === unreadable.join("\0")
      ) {
        this.#issue(project, head);
        return {
          commit: head,
          history,
          tree,
          unreadable,
          seen: walk.seen,
          paths,
          rules: walk.rules,
        };
      }
      const commit = await writeCommit(
        objects,
        tree,
        recorded ? head : undefined,
        unreadable,
      );
      // The commit is the history's before it is its newest: a collection keeps what the history's commits need.
      await appendCommit(directory, commit);
      await writeHead(directory, commit);
      this.#issue(project, commit);
      // What this snapshot replaced is kept from now on as what changed: about what changed takes, and never fails it.
      if (recorded && !history.legacy)
        await history.store.retire(recorded.tree, tree).catch(() => {});
      return {
        commit,
        history,
        tree,
        unreadable,
        seen: walk.seen,
        paths,
        rules: walk.rules,
      };
    } finally {
      objects.end();
    }
  }

  /**
   * Writes one folder as a tree and returns its id, or undefined when nothing
   * in it is kept. An entry that may not be read is noted, a folder once and
   * under its own path, and left out. So is what a `.gitignore` ignores.
   */
  async #writeDirectory(
    walk: Walk,
    relative: string,
    inherited: GitignoreRules,
  ): Promise<string | undefined> {
    await walk.paths.directory(relative);
    const names = await this.#limit(() =>
      fromSource(readdir(path.join(walk.workspace, relative))),
    );
    // Record the ignore file first, then use those exact bytes as the rules.
    // Reading it separately could skip files under rules the snapshot never held.
    const own = names.includes(GITIGNORE)
      ? await this.#writeEntry(walk, relative, GITIGNORE, inherited)
      : undefined;
    const rules =
      own && own.mode !== TREE_MODE && own.mode !== "120000"
        ? inherited.within(
            relative,
            await this.#gitignore(walk.history.objects, own.oid),
          )
        : inherited;
    walk.rules.set(relative, rules);
    const entries = (
      await all(
        names.map(async (name) =>
          name === GITIGNORE
            ? own
            : this.#writeEntry(walk, relative, name, rules),
        ),
      )
    ).filter((entry) => entry !== undefined);
    await walk.paths.directory(relative);
    return entries.length
      ? await this.#limit(() => writeTree(walk.objects, entries))
      : undefined;
  }

  /** Records one directory entry, including the ignore file used by its siblings. */
  async #writeEntry(
    walk: Walk,
    relative: string,
    name: string,
    rules: GitignoreRules,
  ): Promise<TreeEntry | undefined> {
    const entryPath = relative ? `${relative}/${name}` : name;
    if (excluded(entryPath)) {
      // What a restore that was cut off left behind. No restore is under way now: operations run one at a time.
      if (temporary(name)) {
        await walk.paths.check(entryPath);
        await rm(path.join(walk.workspace, entryPath), { force: true }).catch(
          () => {},
        );
      }
      return undefined;
    }
    try {
      const file = await this.#limit(async () => {
        await walk.paths.check(entryPath);
        const stats = await fromSource(
          lstat(path.join(walk.workspace, entryPath)),
        );
        if (rules.ignores(entryPath, stats.isDirectory())) return undefined;
        if (stats.isDirectory()) {
          walk.paths.record(entryPath, stats);
          return "folder" as const;
        }
        return stats.isFile() || stats.isSymbolicLink()
          ? await this.#writeFile(walk, entryPath, stats)
          : undefined;
      });
      if (file !== "folder") return file && { ...file, name };
      const oid = await this.#writeDirectory(walk, entryPath, rules);
      return oid ? { mode: TREE_MODE, name, oid } : undefined;
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      // Build tools and external editors can remove or replace a listed file before it is read.
      if (GONE.has(error.code ?? "")) return undefined;
      if (!UNREADABLE.has(error.code ?? "")) throw error;
      walk.unreadable.push(entryPath);
      return undefined;
    }
  }

  /** Stores one file or symbolic link and returns its tree entry. A file that changes while it is read is read again. */
  async #writeFile(
    walk: Walk,
    entryPath: string,
    first: Stats,
  ): Promise<FileEntry> {
    const absolute = path.join(walk.workspace, entryPath);
    for (let stats = first, attempt = 1; ; attempt += 1) {
      const mode = stats.isSymbolicLink()
        ? "120000"
        : stats.mode & 0o111
          ? "100755"
          : "100644";
      const cached = walk.cached.get(entryPath);
      let oid =
        cached && cached.mode === mode && sameFile(cached, stats)
          ? cached.oid
          : undefined;
      if (oid && !(await walk.objects.has(oid, "blob"))) oid = undefined;
      if (!oid) {
        try {
          if (stats.isSymbolicLink()) {
            oid = await walk.objects.write(
              "blob",
              await fromSource(readlink(absolute, { encoding: "buffer" })),
            );
            if (!sameFile(stats, await fromSource(lstat(absolute))))
              throw new FileChangedError(`${absolute} changed while it was read`);
          } else oid = await walk.objects.writeFile(absolute, stats);
        } catch (error) {
          if (!(error instanceof FileChangedError)) throw error;
          // After the last attempt a file that does not hold still is recorded from a copy of it.
          if (attempt === READ_ATTEMPTS && !stats.isSymbolicLink())
            oid = await walk.objects.writeFileCopy(absolute);
          else if (attempt < READ_ATTEMPTS) {
            stats = await fromSource(lstat(absolute));
            continue;
          }
        }
      }
      await walk.paths.check(entryPath);
      const signature = signatureOf(stats);
      const unsettled =
        Math.max(stats.mtimeMs, stats.ctimeMs) > walk.started - UNSETTLED_MS;
      walk.seen.set(entryPath, { ...signature, unsettled });
      if (!unsettled)
        walk.settled.set(entryPath, { ...signature, mode, oid: oid! });
      return { mode, oid: oid! };
    }
  }

  /**
   * Compares two snapshots. Every comparison goes through here, because this
   * is where the paths a snapshot could not read are left out: such a path,
   * and everything below it, is not part of a comparison that looks at that
   * snapshot. The snapshot does not tell what was there, so the path must not
   * show as added or removed, and must be neither written nor removed. That
   * holds for the path in whichever spelling: see `folded`. `also` are
   * further snapshots the caller looks at together with these two. A path
   * that the `.gitignore` files of any of them ignore is left out entirely.
   */
  async #compare(
    objects: ObjectReader,
    from: Commit,
    to: Commit,
    also: Commit[] = [],
  ): Promise<Comparison> {
    const snapshots = [from, to, ...also];
    const unreadable = unread(snapshots);
    const comparison: Comparison = { changes: [], omitted: [] };
    for (const change of await this.#diff(
      objects,
      snapshots.map((snapshot) => snapshot.tree),
      snapshots.map(() => GitignoreRules.none),
    ))
      (within(change.path, unreadable)
        ? comparison.omitted
        : comparison.changes
      ).push(change);
    return comparison;
  }

  /**
   * Collects the files that differ between the first two trees, for
   * `#compare` alone. Subtrees with the same id are skipped whole. The other
   * trees are only read for their `.gitignore` files: each snapshot holds the
   * ones that applied when it was taken, so a turn that changes a
   * `.gitignore` neither shows nor takes back the files that only one side
   * ignores.
   */
  async #diff(
    objects: ObjectReader,
    trees: Array<string | undefined>,
    inherited: GitignoreRules[],
    prefix = "",
    changes: Change[] = [],
  ): Promise<Change[]> {
    const [from, to] = trees;
    if (from === to) return changes;
    const entries = await Promise.all(
      trees.map((tree) => this.#entries(objects, tree)),
    );
    const rules = await Promise.all(
      entries.map(async (found, index) => {
        const file = found.get(GITIGNORE);
        return file && file.mode !== TREE_MODE && file.mode !== "120000"
          ? inherited[index]!.within(
              prefix,
              await this.#gitignore(objects, file.oid),
            )
          : inherited[index]!;
      }),
    );
    const [before, after] = entries as [
      Map<string, TreeEntry>,
      Map<string, TreeEntry>,
    ];
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      const left = before.get(name);
      const right = after.get(name);
      const entryPath = prefix ? `${prefix}/${name}` : name;
      // Old checkpoints may contain paths that are now excluded.
      if (excluded(entryPath)) continue;
      if (left?.oid === right?.oid && left?.mode === right?.mode) continue;
      // Each snapshot's rules are asked about the path as what it is there; one that does not hold it asks for both.
      const kinds = [left, right].flatMap((entry) =>
        entry ? [entry.mode === TREE_MODE] : [],
      );
      if (
        rules.some((own, index) => {
          const entry = entries[index]!.get(name);
          return (entry ? [entry.mode === TREE_MODE] : kinds).some((folder) =>
            own.ignores(entryPath, folder),
          );
        })
      )
        continue;
      const leftTree = left?.mode === TREE_MODE ? left.oid : undefined;
      const rightTree = right?.mode === TREE_MODE ? right.oid : undefined;
      if (leftTree || rightTree)
        await this.#diff(
          objects,
          [
            leftTree,
            rightTree,
            ...entries.slice(2).map((found) => {
              const entry = found.get(name);
              return entry?.mode === TREE_MODE ? entry.oid : undefined;
            }),
          ],
          rules,
          entryPath,
          changes,
        );
      const leftFile =
        left && !leftTree ? { oid: left.oid, mode: left.mode } : undefined;
      const rightFile =
        right && !rightTree ? { oid: right.oid, mode: right.mode } : undefined;
      if (leftFile || rightFile)
        changes.push({
          path: entryPath,
          ...(leftFile ? { from: leftFile } : {}),
          ...(rightFile ? { to: rightFile } : {}),
        });
    }
    return changes;
  }

  /** The rules of a stored `.gitignore`. They are kept by content, which is the same in every store. */
  async #gitignore(
    objects: ObjectReader,
    oid: string,
  ): Promise<Ignore | undefined> {
    if (!this.#gitignores.has(oid)) {
      let rules: Ignore | undefined;
      try {
        rules = gitignoreRules(
          await objects.readBlobLimited(oid, MAX_GITIGNORE_BYTES),
        );
      } catch (cause) {
        if (!(cause instanceof CheckpointFileTooLargeError)) throw cause;
      }
      if (this.#gitignores.size >= 1_024)
        this.#gitignores.delete(this.#gitignores.keys().next().value!);
      this.#gitignores.set(oid, rules);
    }
    return this.#gitignores.get(oid);
  }

  async #entries(
    objects: ObjectReader,
    tree: string | undefined,
  ): Promise<Map<string, TreeEntry>> {
    if (!tree) return new Map();
    return new Map(
      (await readTree(objects, tree)).map((entry) => [entry.name, entry]),
    );
  }

  /**
   * The project's history, made when `create` says so. One whose checkpoints
   * are still where an earlier version kept them starts to move them.
   */
  async #history(
    project: CheckpointProject,
    create = false,
  ): Promise<History | undefined> {
    const history = await this.#repositories.open(project, create);
    if (
      history?.legacy &&
      !this.#migrations.has(storageOf(project)) &&
      !this.#stops(storageOf(project))
    )
      void this.migrate(project).catch(() => {});
    return history;
  }

  /** What reads the project's objects; one without a history holds none. */
  async #objects(project: CheckpointProject): Promise<ObjectReader> {
    return (await this.#history(project))?.objects ?? NO_OBJECTS;
  }

  /** Snapshots and changes of one project run one at a time: two conversations may work in it at once. */
  #serialize<T>(
    project: CheckpointProject,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = storageOf(project);
    const run = () => operating(operation);
    const result = (this.#queues.get(key) ?? Promise.resolve()).then(
      run,
      run,
    );
    const settled = result.catch(() => {});
    this.#queues.set(key, settled);
    void settled.then(() => {
      if (this.#queues.get(key) === settled) this.#queues.delete(key);
    });
    return result;
  }
}

/**
 * Whether the workspace's `.gitignore` files ignored a path when the snapshot
 * was taken, as a file or below an ignored folder. A path below a folder that
 * was not there is not ignored.
 */
function ignoredNow(snapshot: Snapshot, filePath: string): boolean {
  const names = filePath.split("/");
  for (let index = 0; index < names.length; index += 1) {
    const rules = snapshot.rules.get(names.slice(0, index).join("/"));
    if (!rules) return false;
    if (
      rules.ignores(
        names.slice(0, index + 1).join("/"),
        index < names.length - 1,
      )
    )
      return true;
  }
  return false;
}

/** The objects of a project that has no history yet: there are none. */
const NO_OBJECTS: ObjectReader = {
  read: async (oid) => {
    throw new DamagedObjectError(oid);
  },
  readBlobLimited: async (oid) => {
    throw new DamagedObjectError(oid);
  },
  writeBlobTo: async (oid) => {
    throw new DamagedObjectError(oid);
  },
  type: async (oid) => {
    throw new DamagedObjectError(oid);
  },
  exists: async () => false,
};

/** Waits for every operation, also after one failed, so that nothing is still running when the failure is reported. */
async function all<T>(operations: Array<Promise<T>>): Promise<T[]> {
  const settled = await Promise.allSettled(operations);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function paths(changes: Change[]): string[] {
  return changes.map((change) => change.path).sort(compare);
}

/** The folders a path is in, from the top down. */
function parents(filePath: string): string[] {
  const names = filePath.split("/");
  return names.slice(1).map((_, index) => names.slice(0, index + 1).join("/"));
}

/**
 * One spelling for all the names that a file system may take for the same name: many ignore case, and some how an
 * accented letter is put together. Where a file system tells such names apart, this only leaves more alone.
 */
function folded(filePath: string): string {
  return filePath.normalize("NFC").toLowerCase();
}

/** The paths that these snapshots could not read, spelled as `within` looks for them. */
function unread(snapshots: Commit[]): Set<string> {
  return new Set(
    snapshots.flatMap((snapshot) => snapshot.unreadable.map(folded)),
  );
}

/** Whether a path is one of these places or is below one of them, in whichever spelling. */
function within(filePath: string, places: ReadonlySet<string>): boolean {
  const spelled = folded(filePath);
  return (
    places.has(spelled) || parents(spelled).some((folder) => places.has(folder))
  );
}

function signatureOf(stats: Stats): FileSignature {
  return {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    ino: stats.ino,
    dev: stats.dev,
  };
}

/** A different file or mount invalidates the cache even when size and coarse timestamps match. */
function sameFile(recorded: FileSignature, stats: FileSignature): boolean {
  return (
    recorded.dev === stats.dev &&
    recorded.ino === stats.ino &&
    recorded.size === stats.size &&
    recorded.mtimeMs === stats.mtimeMs &&
    recorded.ctimeMs === stats.ctimeMs
  );
}

function identity(stats: { dev: number; ino: number }): string {
  return `${stats.dev}:${stats.ino}`;
}

/** Checks directory ancestry as well as leaves; a moved directory can keep every leaf's identity. */
class WorkspacePaths {
  readonly #directories = new Map<string, string>();
  readonly #creating = new Map<string, Promise<void>>();

  private constructor(
    readonly workspace: string,
    readonly resolved: string,
  ) {}

  static async open(workspace: string): Promise<WorkspacePaths> {
    const paths = new WorkspacePaths(workspace, await realpath(workspace));
    paths.record("", await lstat(workspace));
    await paths.check("");
    return paths;
  }

  record(relative: string, stats: Stats): void {
    if (!stats.isDirectory()) throw new CheckpointChangedError(relative || ".");
    const recorded = this.#directories.get(relative);
    if (recorded && recorded !== identity(stats))
      throw new CheckpointChangedError(relative || ".");
    this.#directories.set(relative, identity(stats));
  }

  /** Verifies every existing parent, including the root and its resolved location. */
  async check(file: string): Promise<void> {
    const resolved = await realpath(this.workspace).catch(() => undefined);
    if (resolved !== this.resolved)
      throw new CheckpointChangedError(file || ".");
    for (const relative of ["", ...parents(file)])
      await this.#known(relative, file);
  }

  async directory(relative: string): Promise<void> {
    await this.check(relative);
    if (relative) await this.#known(relative, relative);
  }

  async #known(relative: string, file: string): Promise<void> {
    const stats = await present(path.join(this.workspace, relative));
    if (
      !stats?.isDirectory() ||
      (this.#directories.get(relative) ??
        [...this.#directories].find(
          ([name]) => folded(name) === folded(relative),
        )?.[1]) !== identity(stats)
    )
      throw new CheckpointChangedError(file || ".");
  }

  /** Creates parents one at a time, sharing each creation between parallel file writes. */
  async prepare(file: string): Promise<void> {
    await this.check("");
    for (const relative of parents(file)) {
      if (this.#directories.has(relative)) {
        await this.directory(relative);
        continue;
      }
      let creating = this.#creating.get(relative);
      if (!creating) {
        creating = this.#create(relative);
        this.#creating.set(relative, creating);
      }
      try {
        await creating;
      } finally {
        if (this.#creating.get(relative) === creating)
          this.#creating.delete(relative);
      }
    }
    await this.check(file);
  }

  async #create(relative: string): Promise<void> {
    await this.check(relative);
    const target = path.join(this.workspace, relative);
    if (await present(target)) throw new CheckpointChangedError(relative);
    await mkdir(target);
    this.record(relative, await lstat(target));
    await this.directory(relative);
  }

  async holdsOnly(
    relative: string,
    removing: ReadonlySet<string>,
    unreadable: ReadonlySet<string>,
    rules: ReadonlyMap<string, GitignoreRules>,
  ): Promise<boolean> {
    await this.directory(relative);
    // A folder the snapshot did not go into was left out as a whole.
    const here = rules.get(relative);
    for (const entry of await readdir(path.join(this.workspace, relative), {
      withFileTypes: true,
    })) {
      const entryPath = `${relative}/${entry.name}`;
      // An excluded or ignored file is never removed, even when it is a hard link to an included one.
      if (
        excluded(entryPath) ||
        within(entryPath, unreadable) ||
        !here ||
        here.ignores(entryPath, entry.isDirectory())
      )
        return false;
      if (entry.isDirectory()) {
        if (!(await this.holdsOnly(entryPath, removing, unreadable, rules)))
          return false;
      } else {
        await this.check(entryPath);
        if (
          !removing.has(
            identity(await lstat(path.join(this.workspace, entryPath))),
          )
        )
          return false;
      }
    }
    return true;
  }

  /** Removes only verified empty directories, never traversing a replacement symlink. */
  async removeEmptyTree(relative: string): Promise<void> {
    await this.directory(relative);
    for (const entry of await readdir(path.join(this.workspace, relative), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory())
        await this.removeEmptyTree(`${relative}/${entry.name}`);
    }
    await this.directory(relative);
    await rmdir(path.join(this.workspace, relative));
    this.#directories.delete(relative);
  }

  async removeEmptyParents(file: string): Promise<void> {
    for (const relative of parents(file).reverse()) {
      if (!this.#directories.has(relative)) return;
      await this.directory(relative);
      try {
        await rmdir(path.join(this.workspace, relative));
        this.#directories.delete(relative);
      } catch (error) {
        if (
          ["ENOTEMPTY", "EEXIST", "EACCES", "EPERM"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return;
        throw error;
      }
    }
  }
}

async function present(target: string): Promise<Stats | undefined> {
  return await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
}

/** What a prune or clear removed, without the size of the whole store that the pass also found. */
async function withoutHeld(
  sweep: Promise<CheckpointUsage | undefined>,
): Promise<CheckpointPruneResult | undefined> {
  const result = await sweep;
  return result && { removed: result.removed, bytes: result.bytes };
}

/** Whether the store was last pruned at least `interval` ago, or at a time that is not known or still to come. */
async function due(
  directory: string,
  now: number,
  interval: number,
): Promise<boolean> {
  let at: unknown;
  try {
    ({ at } = JSON.parse(
      await readFile(path.join(directory, PRUNED_FILE), "utf8"),
    ) as { at?: unknown });
  } catch {
    return true;
  }
  return (
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    at > now ||
    now - at >= interval
  );
}

async function readStatCache(directory: string): Promise<StatCache> {
  try {
    const entries = Object.entries(
      JSON.parse(
        await readFile(path.join(directory, STAT_CACHE_FILE), "utf8"),
      ) as Record<string, FileSignature & FileEntry>,
    );
    return new Map(
      entries.filter(
        ([, entry]) =>
          entry &&
          typeof entry === "object" &&
          [
            entry.size,
            entry.mtimeMs,
            entry.ctimeMs,
            entry.ino,
            entry.dev,
          ].every(Number.isFinite) &&
          Number.isSafeInteger(entry.size) &&
          entry.size >= 0 &&
          ["100644", "100755", "120000"].includes(entry.mode) &&
          typeof entry.oid === "string" &&
          /^[0-9a-f]{40}$/.test(entry.oid),
      ),
    );
  } catch {
    // Without the cache every file is read again, which is only slower.
    return new Map();
  }
}

/** Runs at most `limit` operations at a time, however deeply the calls that start them are nested. */
function limiter(
  limit: number,
): <T>(operation: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (operation) => {
    // A finished operation hands its place straight to the next one waiting.
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await operation();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
