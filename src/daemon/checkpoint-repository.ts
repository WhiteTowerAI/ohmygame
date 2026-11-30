import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { ProjectState } from "../shared/contracts.js";
import { ContentStore } from "./checkpoint-content.js";
import { IndexVersionError } from "./checkpoint-index.js";
import {
  DamagedObjectError,
  LooseObjects,
  fileStats,
  isOid,
  listFolder,
  readCommitTime,
  writeAtomically,
  type ObjectReader,
  type ObjectType,
  type ObjectWriter,
} from "./checkpoint-objects.js";
import { cloneFile, type CloneFile } from "./file-clone.js";

/**
 * Where the checkpoints of each project are kept.
 *
 * Projects keep their checkpoints in a `ContentStore` on the volume their
 * workspace is on, so that files can be cloned between the two, which takes
 * neither time nor room, and so that the history of a project on another
 * disk does not fill the one the app keeps its data on. One store serves all
 * the projects on its volume, and keeps what they have in common once:
 *
 * - In the app's data, `<data>/checkpoint-store/`, unless what follows applies.
 * - On another volume that can clone files, as a clone made there shows:
 *   `<volume>/.ohmygame-checkpoints/<installation>/`, one for each
 *   installation of the app whose projects are there. A volume that cannot
 *   clone, or whose root cannot be written, uses the store in the app's data:
 *   there the history gains nothing from being beside the workspace.
 *
 * The history is never kept inside the workspace, which is copied, shared
 * and put under version control as the user sees fit.
 *
 * A store keeps the history of each project in `histories/<id>/`: its newest
 * snapshot, the commits it wrote, and the records of its operations. The
 * project's own folder in the app's data says which store and history are
 * its own, in `checkpoint-store.json`.
 */

const DESCRIPTOR_FILE = "checkpoint-store.json";
const STORE_FILE = "store.json";
const DATA_STORE = "checkpoint-store";
const VOLUME_STORE = ".ohmygame-checkpoints";
const BESIDE_STORE = "checkpoint-store";
const HISTORIES = "histories";
const STORE_VERSION = 2;

// compat: since beta.5.12, remove from beta.7 and 2027-01-15. Checkpoints were kept in a bare git repository in each
// project's folder, which `CheckpointStore.migrate` moves into the project's store.
const LEGACY_DIRECTORY = "checkpoints";
const LEGACY_HEAD = path.join("refs", "heads", "checkpoints");
const LEGACY_RECORDS = {
  statCache: "ohmygame-stat-cache.json",
  unfinished: "ohmygame-unfinished.json",
  pruned: "ohmygame-pruned.json",
  cleared: "ohmygame-cleared.json",
};

/** The files a history keeps beside the objects of its store. */
export const HISTORY_FILES = {
  /** The newest snapshot. */
  head: "head",
  /** Every commit the history wrote that it still keeps, one id a line. */
  commits: "commits",
  statCache: "stat-cache.json",
  unfinished: "unfinished.json",
  pruned: "pruned.json",
  cleared: "cleared.json",
  /** The project folder the history belongs to: see `CheckpointRepositories.open`. */
  owner: "owner.json",
  /** Present while the history's checkpoints are still being moved from the project's git repository. */
  migrating: "migrating.json",
  /** Objects of that repository that were damaged, kept aside as they were. */
  quarantine: "quarantine",
  /** What moving the history from that repository did: see `CheckpointStore.migrate`. */
  migrated: "migrated.json",
} as const;

/** How a project's descriptor names its store. */
type Placement =
  | { kind: "data" }
  | { kind: "volume"; root: string }
  | { kind: "beside" };

interface Descriptor {
  version: 2;
  store: Placement;
  history: string;
}

export type CheckpointProject = Pick<ProjectState, "workspacePath" | "storagePath">;

/** A project's history and the store it is in. */
export interface History {
  id: string;
  /** The folder of the history's records. */
  directory: string;
  store: ContentStore;
  /** Reads objects; while the history is migrating, also from the git repository they are being moved out of. */
  objects: ObjectReader;
  /** The git repository the history's checkpoints are being moved out of, while they are. */
  legacy?: LooseObjects;
  /** Writes the objects of one snapshot. */
  writer(): ObjectWriter;
}

/** The checkpoint store a project's descriptor names cannot be read, or is from a newer version. */
export class CheckpointStoreError extends Error {}

/** There is no store where one was expected, as when its folder was removed. */
class MissingStoreError extends CheckpointStoreError {}

/** The folder a store would be made in is not there, as on a disk that is not attached. */
class UnavailableStoreError extends CheckpointStoreError {}

/**
 * Finds and makes the history of each project. Without a data directory,
 * as in tests, each project gets a store of its own beside its workspace.
 */
export class CheckpointRepositories {
  readonly #stores = new Map<string, Promise<ContentStore>>();
  readonly #histories = new Map<string, Promise<History | undefined>>();
  /** What each project's descriptor looked like when its history was opened. */
  readonly #descriptors = new Map<string, string>();
  #installation: Promise<string> | undefined;

  constructor(
    readonly options: {
      dataDirectory?: string;
      clone?: CloneFile;
      /** The root of the volume a workspace is on, or undefined when it is the app's data's; for tests. */
      volume?: (workspace: string, data: string) => Promise<string | undefined>;
    } = {},
  ) {}

  /**
   * The project's history, or undefined when it has none yet and `create`
   * is false. A project whose checkpoints are still in its git repository
   * starts to move them: its records move at once, and its objects are read
   * from there until `CheckpointStore.migrate` has moved them as well.
   */
  async open(
    project: CheckpointProject,
    create: boolean,
  ): Promise<History | undefined> {
    const key = storageOf(project);
    for (let cached = this.#histories.get(key); cached; cached = this.#histories.get(key)) {
      const opened = await cached.then(
        (history) => ({ history }),
        () => undefined,
      );
      // A project folder that was removed meanwhile, or whose descriptor or repository changed, is looked at again.
      const same = this.#descriptors.get(key) === (await this.#signature(key));
      const usable =
        same &&
        opened?.history &&
        (await fileStats(opened.history.directory)) &&
        (await fileStats(path.join(opened.history.store.root, STORE_FILE)));
      // Another caller may already be reopening this project after the same change.
      if (this.#histories.get(key) !== cached) continue;
      if (usable && opened?.history) {
        checkStore(opened.history.store);
        return opened.history;
      }
      if (same && opened && !opened.history && !create) return undefined;
      break;
    }
    const opening = this.#open(project, create).then(async (history) => {
      this.#descriptors.set(key, await this.#signature(key));
      return history;
    });
    this.#histories.set(key, opening);
    try {
      return await opening;
    } catch (error) {
      if (this.#histories.get(key) === opening) this.#histories.delete(key);
      throw error;
    }
  }

  /** Forgets what is known of the project, as when its folder is gone. */
  forget(project: CheckpointProject): void {
    this.#histories.delete(storageOf(project));
    this.#descriptors.delete(storageOf(project));
  }

  /** The histories of a store, with what each of them keeps. */
  async histories(store: ContentStore): Promise<StoredHistory[]> {
    const root = path.join(store.root, HISTORIES);
    const found: StoredHistory[] = [];
    for (const id of await listFolder(root)) {
      if (!HISTORY_ID.test(id)) continue;
      const directory = path.join(root, id);
      const owner = await readJson<{ storage?: unknown }>(
        path.join(directory, HISTORY_FILES.owner),
      );
      found.push({
        id,
        directory,
        owner: typeof owner?.storage === "string" ? owner.storage : undefined,
        migrating: !!(await fileStats(path.join(directory, HISTORY_FILES.migrating))),
        commits: await readCommits(directory),
        head: await readHead(directory),
        unfinished: await readUnfinishedCommit(directory),
        changedMs: (await fileStats(directory))?.mtimeMs ?? 0,
      });
    }
    return found;
  }

  /** Whether the project a history was made for is gone, so that its history can go too. */
  async orphaned(history: StoredHistory): Promise<boolean> {
    // A history is made a moment before the descriptor that names it.
    if (!history.owner || Date.now() - history.changedMs < ORPHAN_GRACE_MS) return false;
    const descriptor = await readDescriptor(
      path.join(history.owner, DESCRIPTOR_FILE),
    ).catch(() => "unreadable" as const);
    if (descriptor === "unreadable") return false;
    if (descriptor?.history === history.id) return false;
    return !(await this.namedElsewhere(history, history.owner));
  }

  /** Whether a project descriptor can still name this history under another folder. */
  async namedElsewhere(history: Pick<History, "id" | "directory">, owner: string): Promise<boolean> {
    const projects = path.dirname(owner);
    const entries = await readdir(projects, { withFileTypes: true }).catch(() => undefined);
    // The projects directory might be on an unavailable disk.
    if (!entries) return true;
    const root = path.dirname(path.dirname(history.directory));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const storage = path.join(projects, entry.name);
      if (samePath(storage, owner)) continue;
      const candidate = await readDescriptor(path.join(storage, DESCRIPTOR_FILE))
        .catch(() => "unreadable" as const);
      if (candidate === "unreadable") return true;
      if (candidate?.history === history.id && samePath(this.#root(candidate.store, storage), root))
        return true;
    }
    return false;
  }

  /** What tells whether a project's descriptor or git repository changed since its history was opened. */
  async #signature(storage: string): Promise<string> {
    return `${await signature(path.join(storage, DESCRIPTOR_FILE))}|${await signature(
      path.join(storage, LEGACY_DIRECTORY, "HEAD"),
    )}`;
  }

  async #open(
    project: CheckpointProject,
    create: boolean,
  ): Promise<History | undefined> {
    const storage = storageOf(project);
    const descriptorFile = path.join(storage, DESCRIPTOR_FILE);
    const legacyDirectory = path.join(storage, LEGACY_DIRECTORY);
    const descriptor = await readDescriptor(descriptorFile);
    const legacy = (await fileStats(path.join(legacyDirectory, "HEAD")))
      ? new LooseObjects(legacyDirectory)
      : undefined;
    if (legacy) await requireLooseRepository(legacy);
    if (!descriptor && !legacy && !create) return undefined;
    // The folder of a project that is being removed is not made again.
    if (!(await fileStats(storage))?.isDirectory()) {
      if (!create) return undefined;
      throw Object.assign(new Error(`The project's folder is gone: ${storage}`), {
        code: "ENOENT",
      });
    }
    if (descriptor) {
      const current = descriptor;
      const root = this.#root(current.store, storage);
      const found = await this.#store(root, create || !!legacy).catch(async (error: unknown) => {
        // The folder of the volume's stores was removed while the volume is attached, which the workspace on it
        // shows: it is made again, as it was the first time. A volume that is not attached is left alone.
        if (
          error instanceof UnavailableStoreError &&
          current.store.kind === "volume" &&
          (await fileStats(project.workspacePath))
        ) {
          await this.#volumeFolder(path.dirname(path.dirname(root)));
          return await this.#store(root, true);
        }
        throw error;
      }).catch((error: unknown) => {
        // A store that was removed holds nothing to read; a snapshot makes it again.
        if (!create && !legacy && error instanceof MissingStoreError) return undefined;
        throw error;
      });
      if (!found) return undefined;
      return await found.registerHistory(async () => {
        const original = path.join(found.root, HISTORIES, current.history);
        if (!create && !legacy && !(await fileStats(original))) return undefined;
        await mkdir(original, { recursive: true });
        const claimed = await this.#claim(current, found, storage, descriptorFile);
        const own = path.join(found.root, HISTORIES, claimed.history);
        const mark = path.join(own, HISTORY_FILES.migrating);
        // An older version can start a repository after a downgrade. Move those snapshots in too.
        if (legacy && !(await fileStats(mark))) await this.#beginMigration(own, found, legacy);
        const migrating = (await fileStats(mark)) ? new LooseObjects(legacyDirectory) : undefined;
        return history(claimed.history, own, found, migrating);
      });
    }
    const placement = await this.#place(project);
    const store = await this.#store(this.#root(placement, storage), true);
    const id = randomUUID();
    const directory = path.join(store.root, HISTORIES, id);
    const created: Descriptor = { version: STORE_VERSION, store: placement, history: id };
    const register = async () => {
      await mkdir(directory, { recursive: true });
      await writeJson(directory, HISTORY_FILES.owner, { version: 1, storage });
      if (legacy) await this.#beginMigration(directory, store, legacy);
      // The descriptor makes the history the project's: until it is written, nothing names it.
      await writeJson(storage, DESCRIPTOR_FILE, created);
    };
    if (legacy) await store.registerHistory(register);
    else await register();
    return history(id, directory, store, legacy);
  }

  /**
   * Makes sure the history is the project's own. A history names the project
   * folder it belongs to. When another folder, whose descriptor names the
   * same history, still says so, this folder is a copy of it, made outside
   * the app, and gets a history of its own that starts as a copy of the
   * other's: two projects must not take turns at one newest snapshot. When
   * the other folder is gone, this one was moved, and takes the history over.
   */
  async #claim(
    descriptor: Descriptor,
    store: ContentStore,
    storage: string,
    descriptorFile: string,
  ): Promise<Descriptor> {
    const directory = path.join(store.root, HISTORIES, descriptor.history);
    const owner = await readJson<{ storage?: unknown }>(
      path.join(directory, HISTORY_FILES.owner),
    );
    const claimed = typeof owner?.storage === "string" ? owner.storage : undefined;
    if (claimed && !samePath(claimed, storage)) {
      const other = await readDescriptor(path.join(claimed, DESCRIPTOR_FILE)).catch(
        () => undefined,
      );
      if (other?.history === descriptor.history) {
        const id = randomUUID();
        const copy = path.join(store.root, HISTORIES, id);
        await mkdir(copy, { recursive: true });
        for (const name of [
          HISTORY_FILES.head,
          HISTORY_FILES.commits,
          HISTORY_FILES.statCache,
          HISTORY_FILES.cleared,
          HISTORY_FILES.pruned,
        ])
          await copyFile(path.join(directory, name), path.join(copy, name)).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            },
          );
        await writeJson(copy, HISTORY_FILES.owner, { version: 1, storage });
        const forked: Descriptor = { ...descriptor, history: id };
        await writeJson(storage, path.basename(descriptorFile), forked);
        return forked;
      }
    }
    if (!claimed || !samePath(claimed, storage))
      await writeJson(directory, HISTORY_FILES.owner, { version: 1, storage });
    return descriptor;
  }

  /**
   * Moves the records of a project's git repository into its history, and
   * marks the history as migrating. Objects are read from the repository
   * until they are moved. When the history has records of its own, as after
   * a downgrade and an upgrade, the newer snapshot of the two stays newest,
   * with the records that go with it.
   */
  async #beginMigration(
    directory: string,
    store: ContentStore,
    legacy: LooseObjects,
  ): Promise<void> {
    const from = (name: string) => path.join(legacy.directory, name);
    const legacyHead = await readFile(from(LEGACY_HEAD), "utf8").then(
      (text) => text.trim(),
      () => undefined,
    );
    const head = await readHead(directory);
    const time = async (objects: ObjectReader, commit: string | undefined) =>
      commit && isOid(commit)
        ? await readCommitTime(objects, commit).catch(() => 0)
        : -1;
    const legacyNewer =
      !head || (await time(legacy, legacyHead)) > (await time(store, head));
    if (legacyNewer) {
      if (legacyHead && isOid(legacyHead)) await writeHead(directory, legacyHead);
      for (const [name, target] of [
        [LEGACY_RECORDS.statCache, HISTORY_FILES.statCache],
        [LEGACY_RECORDS.unfinished, HISTORY_FILES.unfinished],
      ] as const) {
        const content = await readFile(from(name), "utf8").catch(() => undefined);
        if (content !== undefined)
          await writeAtomically(directory, path.join(directory, target), content);
      }
    }
    if (!(await fileStats(path.join(directory, HISTORY_FILES.pruned)))) {
      const pruned = await readFile(from(LEGACY_RECORDS.pruned), "utf8").catch(
        () => undefined,
      );
      if (pruned !== undefined)
        await writeAtomically(
          directory,
          path.join(directory, HISTORY_FILES.pruned),
          pruned,
        );
    }
    await this.#importClearRecord(directory, from(LEGACY_RECORDS.cleared));
    if (legacyHead && isOid(legacyHead)) await appendCommit(directory, legacyHead);
    await writeJson(directory, HISTORY_FILES.migrating, {
      version: 1,
      from: legacy.directory,
      started: Date.now(),
    });
  }

  /** Imports a legacy cutoff while keeping records this version cannot interpret intact. */
  async #importClearRecord(directory: string, source: string): Promise<void> {
    const content = await readFile(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (content === undefined) return;
    const destination = path.join(directory, HISTORY_FILES.cleared);
    if (!(await fileStats(destination))) {
      await writeAtomically(directory, destination, content);
      return;
    }
    let cutoff: number | undefined;
    try {
      cutoff = clearTime(JSON.parse(content.toString("utf8")));
    } catch {
      // The old app could still make snapshots with a damaged cutoff.
    }
    const header = await readClearHeader(directory).catch(() => null);
    if (cutoff !== undefined && header !== null) {
      const current = await readClearCutoff(directory);
      await writeCommits(directory, await readCommits(directory), Math.max(cutoff, current ?? cutoff));
      return;
    }
    const quarantine = path.join(directory, HISTORY_FILES.quarantine);
    await mkdir(quarantine, { recursive: true });
    const digest = createHash("sha256").update(content).digest("hex");
    await writeAtomically(quarantine, path.join(quarantine, `legacy-clear-${digest}.json`), content);
  }

  /** Where a new history goes: see the description of this module. */
  async #place(project: CheckpointProject): Promise<Placement> {
    const data = this.options.dataDirectory;
    // Only a project kept among the app's projects is known to have the app's data two folders up.
    if (!data || !samePath(path.dirname(path.dirname(storageOf(project))), data))
      return { kind: "beside" };
    // A workspace that cannot be looked at now, as on a disk that is not attached, keeps its history in the app's data.
    const volume = await realpath(project.workspacePath)
      .then((workspace) => (this.options.volume ?? otherVolume)(workspace, data))
      .catch(() => undefined);
    if (!volume) return { kind: "data" };
    // Asked each time a history is made, which is once for each project: the volume may be writable now, or its
    // folder may have been removed.
    try {
      const root = await this.#volumeStore(volume);
      if (!root) return { kind: "data" };
      await this.#store(root, true);
      return { kind: "volume", root };
    } catch {
      return { kind: "data" };
    }
  }

  /** The store of this installation on a volume, or undefined when its files cannot be cloned there. */
  async #volumeStore(volume: string): Promise<string | undefined> {
    const folder = path.join(volume, VOLUME_STORE);
    const made = await this.#volumeFolder(volume);
    // A clone made there tells, whatever the volume is: a file system, a network share or a disk image.
    const probe = path.join(folder, `.clone-probe-${randomUUID()}`);
    let cloned = false;
    try {
      // Use a whole cluster on both supported ReFS cluster sizes.
      await writeFile(probe, Buffer.alloc(64 * 1024, 1), { flag: "wx" });
      cloned = await (this.options.clone ?? cloneFile)(probe, `${probe}-clone`).catch(() => false);
    } finally {
      await rm(probe, { force: true });
      await rm(`${probe}-clone`, { force: true });
    }
    if (!cloned) {
      // Only a folder this made, and that nothing else was put in meanwhile, is taken away again.
      if (made) await rmdir(folder).catch(() => {});
      return undefined;
    }
    return path.join(folder, await this.#installationId());
  }

  /** Makes the folder of a volume's stores, hidden on Windows, and says whether this made it. */
  async #volumeFolder(volume: string): Promise<boolean> {
    const folder = path.join(volume, VOLUME_STORE);
    const made = await mkdir(folder).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        return false;
      },
    );
    if (process.platform === "win32") await hide(folder);
    return made;
  }

  #root(placement: Placement, storage: string): string {
    switch (placement.kind) {
      case "data":
        // A project's folder is `<data>/projects/<id>`, so the store goes wherever the app's data goes.
        return path.join(path.dirname(path.dirname(storage)), DATA_STORE);
      case "volume":
        return placement.root;
      case "beside":
        return path.join(storage, BESIDE_STORE);
    }
  }

  /** The store at `root`, made when `create` says so and its folder's parent is there. */
  async #store(root: string, create: boolean): Promise<ContentStore> {
    const recordFile = path.join(root, STORE_FILE);
    for (let cached = this.#stores.get(root); cached; cached = this.#stores.get(root)) {
      const store = await cached;
      const record = await fileStats(recordFile);
      if (this.#stores.get(root) !== cached) continue;
      if (record) {
        checkStore(store);
        return store;
      }
      // Reopen to restore the metadata only when the remaining store can be read.
      this.#stores.delete(root);
    }
    const opening = (async () => {
      const record = await readJson<{ version?: unknown } | null>(recordFile).catch(() => {
        throw new CheckpointStoreError(`The checkpoint store at ${root} cannot be read`);
      });
      if (record !== undefined && record?.version !== STORE_VERSION)
        throw new CheckpointStoreError(typeof record?.version === "number" && record.version > STORE_VERSION
          ? `The checkpoint store at ${root} is from a newer version of OhMyGame`
          : `The checkpoint store at ${root} cannot be read`);
      const store = new ContentStore(root, this.options.clone);
      if (record === undefined) {
        if (!create) throw new MissingStoreError(`There is no checkpoint store at ${root}`);
        // A store is never made on a disk that is not attached: only its own folder is made, and only once.
        if (!(await fileStats(path.dirname(root)))?.isDirectory())
          throw new UnavailableStoreError(`The checkpoint store at ${root} is not available`);
        // If any store files remain, require a usable index before restoring the metadata.
        checkStore(store, (await listFolder(root)).length === 0);
        // The store in the app's data names the installation, which names its stores on other volumes.
        const data =
          !!this.options.dataDirectory &&
          samePath(root, path.join(this.options.dataDirectory, DATA_STORE));
        await writeJson(root, STORE_FILE, {
          version: STORE_VERSION,
          ...(data ? { installation: randomUUID() } : {}),
          created: new Date().toISOString(),
        });
      } else checkStore(store);
      return store;
    })();
    this.#stores.set(root, opening);
    opening.catch(() => {
      if (this.#stores.get(root) === opening) this.#stores.delete(root);
    });
    return await opening;
  }

  /** This installation's id, kept with the store in the app's data, which names its stores on other volumes. */
  #installationId(): Promise<string> {
    this.#installation ??= (async () => {
      const root = path.join(this.options.dataDirectory!, DATA_STORE);
      await this.#store(root, true);
      const record = await readJson<{ installation?: unknown }>(path.join(root, STORE_FILE));
      if (typeof record?.installation !== "string" || !HISTORY_ID.test(record.installation))
        throw new CheckpointStoreError("The checkpoint store in the app's data names no installation");
      return record.installation;
    })();
    this.#installation.catch(() => (this.#installation = undefined));
    return this.#installation;
  }
}

function checkStore(store: ContentStore, create = false): void {
  try {
    store.check(create);
  } catch (error) {
    throw new CheckpointStoreError(
      error instanceof IndexVersionError
        ? `The checkpoint store at ${store.root} is from a newer version of OhMyGame`
        : `The checkpoint store at ${store.root} cannot be read`,
      { cause: error },
    );
  }
}

/** A history as a collection finds it in its store. */
export interface StoredHistory {
  id: string;
  directory: string;
  owner?: string;
  migrating: boolean;
  commits: string[];
  head?: string;
  unfinished?: string;
  changedMs: number;
}

const HISTORY_ID = /^[0-9a-f-]{36}$/;

/** What tells a file apart from the same file changed or replaced, or "" when it is not there. */
async function signature(file: string): Promise<string> {
  const stats = await fileStats(file);
  return stats ? `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : "";
}
const ORPHAN_GRACE_MS = 60 * 60 * 1000;

function history(
  id: string,
  directory: string,
  store: ContentStore,
  legacy: LooseObjects | undefined,
): History {
  if (!legacy)
    return { id, directory, store, objects: store, writer: () => store.writer() };
  return {
    id,
    directory,
    store,
    legacy,
    objects: new ForwardingObjects(store, legacy),
    writer: () => {
      const writer = store.writer();
      // What the repository still holds need not be written again: the migration moves it.
      return {
        ...writer,
        has: async (oid, type) =>
          (await writer.has(oid, type)) || (await legacy.has(oid, type)),
      };
    },
  };
}

/**
 * Reads objects from a store while they are being moved into it from the
 * repository they were in. Each object is moved by copying it into the store
 * and only then removing it from the repository, so one that is in neither
 * place on the second look was moved meanwhile, and is in the store.
 */
class ForwardingObjects implements ObjectReader {
  constructor(
    readonly next: ContentStore,
    readonly previous: LooseObjects,
  ) {}

  read(oid: string, type: ObjectType): Promise<Buffer> {
    return this.#either(oid, (objects) => objects.read(oid, type));
  }

  readBlobLimited(oid: string, limit: number): Promise<Buffer> {
    return this.#either(oid, (objects) => objects.readBlobLimited(oid, limit));
  }

  writeBlobTo(
    oid: string,
    target: string,
    mode?: number,
    check?: () => Promise<void>,
  ): Promise<void> {
    return this.#either(oid, async (objects, again) => {
      if (again) await rm(target, { force: true });
      await objects.writeBlobTo(oid, target, mode, check);
    });
  }

  type(oid: string): Promise<ObjectType> {
    return this.#either(oid, (objects) => objects.type(oid));
  }

  async exists(oid: string): Promise<boolean> {
    return (await this.next.exists(oid)) || (await this.previous.exists(oid));
  }

  async #either<T>(
    oid: string,
    operation: (objects: ObjectReader, again: boolean) => Promise<T>,
  ): Promise<T> {
    if (await this.next.exists(oid)) return await operation(this.next, false);
    try {
      return await operation(this.previous, false);
    } catch (error) {
      if (
        error instanceof DamagedObjectError &&
        !(await this.previous.exists(oid)) &&
        (await this.next.exists(oid))
      )
        return await operation(this.next, true);
      throw error;
    }
  }
}

export function storageOf(project: CheckpointProject): string {
  return project.storagePath ?? path.dirname(project.workspacePath);
}

/** The git repository a project kept its checkpoints in before. */
export function legacyDirectory(project: CheckpointProject): string {
  return path.join(storageOf(project), LEGACY_DIRECTORY);
}

async function requireLooseRepository(legacy: LooseObjects): Promise<void> {
  const packs = await listFolder(path.join(legacy.directory, "objects", "pack"));
  if (packs.some((name) => name.endsWith(".pack")))
    throw new CheckpointStoreError("The old checkpoint repository contains packed Git objects and could not be migrated");
}

/** Finishes a migration whose objects have all moved: see `CheckpointStore.migrate`. */
export async function finishMigration(
  history: History,
  repositories: CheckpointRepositories,
  project: CheckpointProject,
): Promise<void> {
  const legacy = history.legacy!;
  await requireLooseRepository(legacy);
  // Without its branch the repository is no store any more, so that a removal cut off below is not taken for one.
  await rm(path.join(legacy.directory, "HEAD"), { force: true });
  await rm(path.join(history.directory, HISTORY_FILES.migrating), { force: true });
  repositories.forget(project);
  await removeFolder(legacy.directory).catch(() => {});
}

async function readDescriptor(file: string): Promise<Descriptor | undefined> {
  let record: unknown;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CheckpointStoreError(`${file} cannot be read`);
  }
  const { version, store, history } = (record ?? {}) as Record<string, unknown>;
  if (typeof version === "number" && version > STORE_VERSION)
    throw new CheckpointStoreError(`${file} is from a newer version of OhMyGame`);
  const placement = store as Placement | undefined;
  const valid =
    version === STORE_VERSION &&
    typeof history === "string" &&
    HISTORY_ID.test(history) &&
    !!placement &&
    (placement.kind === "data" ||
      placement.kind === "beside" ||
      (placement.kind === "volume" &&
        typeof placement.root === "string" &&
        path.isAbsolute(placement.root)));
  if (!valid) throw new CheckpointStoreError(`${file} cannot be read`);
  return record as Descriptor;
}

/** The root of the volume the workspace is on, or undefined when it is the volume of the app's data. */
async function otherVolume(workspace: string, data: string): Promise<string | undefined> {
  const [own, other] = await Promise.all([stat(workspace), stat(data)]);
  return own.dev === other.dev ? undefined : await volumeRoot(workspace, own.dev);
}

/** The mount point of the volume a path is on: the highest folder above it on the same device. */
async function volumeRoot(target: string, device: number): Promise<string> {
  let current = target;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    const stats = await stat(parent).catch(() => undefined);
    if (!stats || stats.dev !== device) return current;
    current = parent;
  }
}

/** Hides a folder from Explorer, as a name with a leading dot hides it elsewhere. */
async function hide(folder: string): Promise<void> {
  await new Promise<void>((resolve) => {
    execFile("attrib", ["+h", folder], { windowsHide: true }, () => resolve());
  });
}

export async function readHead(directory: string): Promise<string | undefined> {
  const oid = await readFile(path.join(directory, HISTORY_FILES.head), "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );
  return oid && isOid(oid) ? oid : undefined;
}

export async function writeHead(directory: string, commit: string): Promise<void> {
  await writeAtomically(directory, path.join(directory, HISTORY_FILES.head), `${commit}\n`);
}

/** The commits a history keeps. A line cut off by a crash is not one of them. */
export async function readCommits(directory: string): Promise<string[]> {
  const text = await readFile(path.join(directory, HISTORY_FILES.commits), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  return [...new Set(text.split("\n").filter(isOid))];
}

export async function appendCommit(directory: string, commit: string): Promise<void> {
  await appendFile(path.join(directory, HISTORY_FILES.commits), `${commit}\n`);
}

const CLEAR_HEADER = "cleared ";

export async function writeCommits(
  directory: string,
  commits: Iterable<string>,
  clearedBefore: number | undefined,
): Promise<void> {
  const header = clearedBefore === undefined
    ? ""
    : `${CLEAR_HEADER}${JSON.stringify({ version: 1, before: clearedBefore })}\n`;
  await writeAtomically(
    directory,
    path.join(directory, HISTORY_FILES.commits),
    header + [...commits].map((commit) => `${commit}\n`).join(""),
  );
}

/** Reads the cutoff without loading the entire commit list. */
export async function readClearCutoff(directory: string, strict = false): Promise<number | undefined> {
  const invalid = (error: unknown): undefined => {
    if (strict) throw new Error("The checkpoint clear record is invalid or unsupported", { cause: error });
    return undefined;
  };
  const [current, legacy] = await Promise.all([
    readClearHeader(directory).catch(invalid),
    // Legacy Git migration and older stores can hold the cutoff in its own record.
    readJson<unknown>(path.join(directory, HISTORY_FILES.cleared))
      .then((record) => record === undefined ? undefined : clearTime(record))
      .catch(invalid),
  ]);
  return current === undefined ? legacy : legacy === undefined ? current : Math.max(current, legacy);
}

async function readClearHeader(directory: string): Promise<number | undefined> {
  const file = await open(path.join(directory, HISTORY_FILES.commits), "r").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!file) return undefined;
  try {
    const prefix = Buffer.alloc(256);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const text = prefix.toString("utf8", 0, bytesRead);
    if (!text.startsWith(CLEAR_HEADER)) return undefined;
    const end = text.indexOf("\n");
    if (end < 0) throw new Error("Incomplete checkpoint clear header");
    return clearTime(JSON.parse(text.slice(CLEAR_HEADER.length, end)));
  } finally {
    await file.close();
  }
}

function clearTime(record: unknown): number {
  const { version, before } = (record ?? {}) as { version?: unknown; before?: unknown };
  if (version !== 1 || typeof before !== "number" || !Number.isFinite(before))
    throw new Error("Unsupported checkpoint clear record");
  return before;
}

async function readUnfinishedCommit(directory: string): Promise<string | undefined> {
  const record = await readJson<{ previous?: unknown }>(
    path.join(directory, HISTORY_FILES.unfinished),
  ).catch(() => undefined);
  return typeof record?.previous === "string" && isOid(record.previous)
    ? record.previous
    : undefined;
}

/** A JSON file, or undefined when it is not there. Throws when it cannot be read. */
async function readJson<T>(file: string): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text) as T;
}

async function writeJson(directory: string, name: string, value: unknown): Promise<void> {
  await writeAtomically(directory, path.join(directory, name), `${JSON.stringify(value)}\n`);
}

export function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" || process.platform === "darwin"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/** Removes a folder, trying again for a moment while another program, such as a virus scanner, holds a file in it. */
export async function removeFolder(folder: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(String(code)))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}
