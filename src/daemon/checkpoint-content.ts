import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  rmdir,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  constants,
  createZstdCompress,
  createZstdDecompress,
  zstdCompress,
  zstdCompressSync,
  zstdDecompress,
  type ZstdOptions,
} from "node:zlib";
import { applyDelta, DeltaError, DELTA_MAX_BYTES, encodeDeltaInTurns } from "./checkpoint-delta.js";
import { Place, StoreIndex, type ObjectRow } from "./checkpoint-index.js";
import {
  BUFFERED_BYTES,
  DamagedObjectError,
  FileChangedError,
  LooseObjects,
  SourceError,
  TREE_MODE,
  UNFINISHED_PREFIX,
  VerifiedFiles,
  blobHash,
  changedMs,
  fileChunks,
  fileStats,
  fromSource,
  isOid,
  listFolder,
  readLimited,
  readTree,
  streamBlob,
  withObjectLock,
  type ObjectReader,
  type ObjectType,
  type ObjectWriter,
  type StoredObject,
} from "./checkpoint-objects.js";
import { cloneFile, type CloneFile } from "./file-clone.js";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

// Blobs up to this size, and every tree and commit, are kept in the index: a file of their own would take a block of
// the disk, and the file system's bookkeeping, for little content. Larger blobs are files, which can be cloned.
export const INLINE_MAX_BYTES = 64 * 1024;
// Content is compressed only when that saves at least this share of it.
const PACKED_RATIO = 0.9;
// Smaller content is not worth compressing.
const PACKED_MIN_BYTES = 512;
// How much of the content is tried before all of it is compressed.
const PACKED_SAMPLE_BYTES = 64 * 1024;
const PACKED_SUFFIX = ".zst";
const ZSTD_LEVEL = 3;
// An older version is kept as a delta from the newer one only when the delta takes at most this share of what it
// takes now, and only between versions small enough to be read whole.
const DELTA_RATIO = 0.5;
const DELTA_MIN_BYTES = 256;
const DELTA_ENCODING_BUDGET_MS = 500;
/** How many deltas at most lead from a version to one kept whole, which bounds what reading an old one takes. */
export const MAX_DELTA_DEPTH = 50;
// Content read whole recently is kept for reading again, as the versions of a chain of deltas are.
const CACHE_BYTES = 32 * 1024 * 1024;
const CACHE_ITEM_BYTES = 8 * 1024 * 1024;

/**
 * What a collection asks of the store: whether an object was named meanwhile
 * by a snapshot under way, and removing one that was not.
 */
export interface Collection {
  /** Whether a snapshot under way names the object, so that it must stay. */
  named(oid: string): boolean;
  /** Removes an object unless a snapshot named it meanwhile. False when it stays. */
  remove(oid: string): Promise<boolean>;
  /** Net object bytes reclaimed so far, including what had to be materialized. */
  releasedBytes(): number;
  /** Conservative net estimate when the final compression of retained deltas is unknown. */
  estimateBytes(candidates: Iterable<string>): number;
}

/** What a store takes on disk. */
export interface StoreTotals {
  objects: number;
  /** Bytes of its own: what it would free if it were removed. */
  bytes: number;
  /** Bytes its files share with the workspaces they were cloned from, which take no room of their own. */
  shared: number;
}

/**
 * The objects of one checkpoint store, which the projects on one volume
 * share, so that content they have in common is kept once.
 *
 * `index.sqlite` says where each object is, and holds the small ones: every
 * tree and commit, and blobs up to 64 KiB, compressed when that saves room.
 * A larger blob is a file under `files/`, named after its id: a clone of the
 * workspace file it came from where the file system can clone, which takes
 * no room until one of the two changes, or else a copy, compressed when that
 * saves room.
 *
 * When a snapshot replaces a version of a file, the version it replaced
 * becomes a delta from the new one, in the index: the newest version is kept
 * whole, and an older one costs about what changed. A chain of deltas is at
 * most `MAX_DELTA_DEPTH` long; beyond that a version stays whole.
 *
 * An object's content never changes, only where and how it is kept. Every
 * read is checked against the object's id. One that nothing names any more
 * is removed by a collection: see `collect`.
 */
export class ContentStore implements ObjectReader {
  readonly #index: StoreIndex;
  readonly #files: string;
  readonly #temporary: string;
  /**
   * The temporary files this store made, which may still be in use: a clone
   * keeps the times of the file it was made from, so its age says nothing.
   */
  readonly #temporaries = new Set<string>();
  readonly #verified = new VerifiedFiles();
  /** Objects of the index found whole, with what they were kept as then: see `#fingerprint`. */
  readonly #checked = new Map<string, string>();
  readonly #cache = new ContentCache(CACHE_BYTES);
  /** The objects each snapshot under way has written or found. */
  readonly #writers = new Set<Set<string>>();
  /** While a collection runs: every object a snapshot named since it began, or that one under way named before. */
  #named: Set<string> | undefined;
  /** Collections, history registration, and keeping objects as clones, one at a time. */
  #changes: Promise<unknown> = Promise.resolve();
  /** Keeping replaced versions as deltas, one at a time, beside collections. */
  #retiring: Promise<unknown> = Promise.resolve();

  constructor(
    readonly root: string,
    readonly clone: CloneFile = cloneFile,
  ) {
    this.#index = new StoreIndex(root);
    this.#files = path.join(root, "files");
    this.#temporary = path.join(root, "tmp");
  }

  /** Opens the index. Only initialization of a new store may create it. */
  check(create = false): void {
    this.#index.check(create);
  }

  /** Writes the objects of one snapshot. See `ObjectWriter`. */
  writer(): ObjectWriter {
    this.#index.check();
    const named = new Set<string>();
    this.#writers.add(named);
    const name = (oid: string) => {
      named.add(oid);
      this.#named?.add(oid);
    };
    return {
      has: (oid, type) => this.#has(oid, type, name),
      write: (type, content) => this.#write(type, content, name),
      writeFile: (file, stats) => this.#writeFile(file, stats, name),
      writeFileCopy: (file) => this.#writeFileCopy(file, name),
      end: () => {
        this.#writers.delete(named);
      },
    };
  }

  /** Whether the store holds the object whole. */
  has(oid: string, type: ObjectType): Promise<boolean> {
    return this.#has(oid, type, () => {});
  }

  async read(oid: string, type: ObjectType): Promise<Buffer> {
    return await this.#content(oid, type);
  }

  async readBlobLimited(oid: string, limit: number): Promise<Buffer> {
    for (let attempt = 0; ; attempt += 1) {
      const row = this.#row(oid, "blob");
      if (row.place !== Place.File) {
        const content = await this.#content(oid, "blob");
        return await readLimited(limit, (destination) =>
          pipeline(Readable.from([content]), destination),
        );
      }
      try {
        return await readLimited(limit, (destination) => this.#streamFile(row, destination));
      } catch (error) {
        if (attempt >= 2 || !this.#moved(row)) throw error;
      }
    }
  }

  /**
   * Writes a blob into a new file. A file of the store kept as it is is
   * cloned where the file system can, and the result is checked against
   * its id before the caller uses it. The new file is dated now, as a written one
   * would be.
   */
  async writeBlobTo(
    oid: string,
    target: string,
    mode?: number,
    check?: () => Promise<void>,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const row = this.#row(oid, "blob");
      try {
        await this.#writeBlobTo(row, target, mode, check);
        return;
      } catch (error) {
        // An object kept differently meanwhile, as one that became a delta, is written again from where it is now.
        if (attempt >= 2 || !this.#moved(row)) throw error;
        await rm(target, { force: true });
      }
    }
  }

  async type(oid: string): Promise<ObjectType> {
    const row = this.#index.row(checkedId(oid));
    if (!row) throw new DamagedObjectError(oid);
    return row.type;
  }

  async exists(oid: string): Promise<boolean> {
    return this.#index.row(checkedId(oid)) !== undefined;
  }

  /** Lists objects in the index, deltas before their bases. */
  list(): StoredObject[] {
    return this.#index.all().map((row) => ({
      oid: row.oid,
      size: row.shared ? 0 : row.stored,
      changedMs: row.written,
    }));
  }

  /** Removes old temporary files. A published blob can still belong to an index restored from backup. */
  async discardTemporary(before: number): Promise<void> {
    for (const name of await listFolder(this.#temporary)) {
      if (!name.startsWith(UNFINISHED_PREFIX)) continue;
      const file = path.join(this.#temporary, name);
      const stats = await fileStats(file);
      if (this.#temporaries.has(file)) continue;
      if (stats && changedMs(stats) < before) await rm(file, { force: true });
    }
    for (const folder of await listFolder(this.#files)) {
      if (!/^[0-9a-f]{2}$/.test(folder)) continue;
      for (const name of await listFolder(path.join(this.#files, folder))) {
        if (!name.startsWith(UNFINISHED_PREFIX)) continue;
        const file = path.join(this.#files, folder, name);
        const stats = await fileStats(file);
        if (stats && changedMs(stats) < before) await rm(file, { force: true });
      }
    }
  }

  /** What the store takes on disk, its index included. */
  async totals(): Promise<StoreTotals> {
    const totals = this.#index.totals();
    let index = 0;
    for (const suffix of ["", "-wal"])
      index += (await fileStats(this.#index.file + suffix))?.size ?? 0;
    // Objects kept in the index take room as part of its file.
    return { objects: totals.objects, bytes: totals.files + index, shared: totals.shared };
  }

  /** Publishes new owners or snapshot references between collections. */
  registerHistory<T>(run: () => Promise<T>): Promise<T> {
    return this.#serialize(run);
  }

  /**
   * Runs a collection, one at a time, and after the changes to how objects
   * are kept that came before it. While it runs, every object a snapshot
   * under way has named, or names from now on, is one that `collection`
   * says to keep, and `remove` leaves alone: such a snapshot may not have
   * recorded its commit yet, so marking what the recorded commits need does
   * not find it.
   */
  collect<T>(run: (collection: Collection) => Promise<T>): Promise<T> {
    return this.#serialize(async () => {
      const named = new Set<string>();
      for (const writer of this.#writers)
        for (const oid of writer) named.add(oid);
      this.#named = named;
      let removed = false;
      let released = 0;
      try {
        return await run({
          named: (oid) => named.has(oid),
          releasedBytes: () => Math.max(0, released),
          estimateBytes: (candidates) => this.#estimateRemoval(candidates, named),
          remove: async (oid) => {
            const outcome = await this.#remove(oid, named);
            released += outcome.bytes;
            removed ||= outcome.removed;
            return outcome.removed;
          },
        });
      } finally {
        this.#named = undefined;
        if (removed) this.#index.compact();
      }
    });
  }

  /**
   * Keeps what one snapshot replaced of another as deltas from what
   * replaced it: each file and folder of `previous` that `next` holds a
   * different version of at the same path. One at a time, and a version that
   * cannot be made a delta stays as it is.
   */
  retire(previous: string, next: string): Promise<void> {
    const result = this.#retiring.then(async () => {
      const pairs: Array<[string, string]> = [];
      const gone: string[] = [];
      await this.#replaced(previous, next, pairs, gone);
      // What is no longer in the workspace takes room of its own, whatever happens to it below.
      for (const oid of gone) {
        await withObjectLock(this.#lockKey(oid), async () => {
          const row = this.#index.row(oid);
          if (!row) return;
          if (row.shared) this.#index.setShared(oid, false);
          if (row.place === Place.File && !row.packed)
            await this.#packFile({ ...row, shared: false }).catch(() => {});
        });
      }
      for (const [older, newer] of pairs) {
        try {
          await this.#deltify(older, newer);
        } catch {
          // The older version stays as it was, which is always whole.
        }
      }
    });
    this.#retiring = result.catch(() => {});
    return result;
  }

  /**
   * Keeps a large blob as a clone of a workspace file that holds it, which
   * takes no room until one of the two changes. False when the file system
   * cannot clone the file, or it does not hold the blob.
   */
  relink(oid: string, file: string, stats: Stats): Promise<boolean> {
    return this.#serialize(() =>
      withObjectLock(this.#lockKey(oid), async () => {
        const row = this.#index.row(oid);
        if (!row || row.type !== "blob" || row.size !== stats.size || row.size <= INLINE_MAX_BYTES) return false;
        if (row.place === Place.File && row.shared) return true;
        const temporary = await this.#temporaryFile();
        try {
          if (!(await fromSource(this.clone(file, temporary)))) return false;
          const copy = await lstat(temporary);
          if (copy.size !== stats.size || copy.mtimeMs !== stats.mtimeMs) return false;
          if ((await hashFile(temporary, copy.size)) !== oid) return false;
          await this.#placeAsFile(row, temporary, false, true);
          return true;
        } catch (error) {
          // The workspace file could not be read: it stays as it is kept.
          if (error instanceof SourceError) return false;
          throw error;
        } finally {
          await this.#doneWith(temporary);
        }
      }),
    );
  }

  /**
   * Copies an object from a store that keeps every object as git does, as
   * checkpoints were kept before, into this one, and reads it back from here
   * as anything later will read it: once this resolves, the object is in
   * this store whole and on disk, and the copy in `from` can go. Throws
   * `DamagedObjectError` when it is not whole in `from`, and another error
   * when it could not be stored whole here.
   */
  async adopt(oid: string, from: LooseObjects): Promise<ObjectType> {
    const type = await from.type(oid);
    await withObjectLock(this.#lockKey(oid), async () => {
      if (await this.#present(oid, type)) return;
      const row: ObjectRow = {
        oid,
        type,
        size: 0,
        place: Place.Inline,
        packed: false,
        base: null,
        depth: 0,
        shared: false,
        stored: 0,
        written: Date.now(),
      };
      if (type === "blob") {
        const temporary = await this.#temporaryFile();
        try {
          const out = createWriteStream(temporary, { flags: "wx" });
          await from.streamBlob(oid, out, (found) => (row.size = found));
          if (row.size <= INLINE_MAX_BYTES) await this.#keepWhole(row, await readFile(temporary));
          else await this.#placeFile(row, temporary, false);
        } finally {
          await this.#doneWith(temporary);
        }
      } else {
        const content = await from.read(oid, type);
        row.size = content.length;
        await this.#keepWhole(row, content);
      }
      this.#checked.delete(oid);
      this.#cache.delete(oid);
      const stored = this.#index.row(oid);
      try {
        if (!stored) throw new DamagedObjectError(oid);
        if (stored.place === Place.File) {
          this.#verified.forget(this.#fileOf(stored));
          await this.#streamFile(stored);
        } else await this.#content(oid, type);
      } catch (error) {
        if (error instanceof DamagedObjectError)
          throw new Error(`Checkpoint object ${oid} could not be stored whole`);
        throw error;
      }
    });
    return type;
  }

  async #has(
    oid: string,
    type: ObjectType,
    name: (oid: string) => void,
  ): Promise<boolean> {
    return await withObjectLock(this.#lockKey(oid), async () => {
      const found = await this.#present(oid, type);
      if (found) name(oid);
      return found;
    });
  }

  async #present(oid: string, type: ObjectType): Promise<boolean> {
    const row = this.#index.row(checkedId(oid));
    if (!row || row.type !== type) return false;
    if (row.place === Place.File)
      return await this.#verified.check(this.#fileOf(row), () => this.#streamFile(row));
    const found = this.#index.data(oid);
    if (!found) return false;
    const fingerprint = await this.#fingerprint(found.row, found.data);
    if (fingerprint && this.#checked.get(oid) === fingerprint) return true;
    try {
      await this.#content(oid, type);
    } catch (error) {
      if (error instanceof DamagedObjectError) return false;
      throw error;
    }
    if (fingerprint) {
      if (this.#checked.size >= 65_536) this.#checked.delete(this.#checked.keys().next().value!);
      this.#checked.set(oid, fingerprint);
    }
    return true;
  }

  async #write(
    type: ObjectType,
    content: Buffer,
    name: (oid: string) => void,
  ): Promise<string> {
    const oid = objectId(type, content);
    await withObjectLock(this.#lockKey(oid), async () => {
      if (!(await this.#present(oid, type)))
        await this.#keepWhole(
          {
            oid,
            type,
            size: content.length,
            place: Place.Inline,
            packed: false,
            base: null,
            depth: 0,
            shared: false,
            stored: 0,
            written: Date.now(),
          },
          content,
        );
      name(oid);
    });
    return oid;
  }

  /**
   * Stores a workspace file. A small one is read at once. A large one is
   * cloned where the file system can, which takes a copy of it as it is at
   * one moment; otherwise it is copied and its id found in the same pass.
   * Either way it is then found to be the file the caller saw, or
   * `FileChangedError`.
   */
  async #writeFile(
    file: string,
    stats: Stats,
    name: (oid: string) => void,
  ): Promise<string> {
    if (stats.size <= INLINE_MAX_BYTES) {
      const content = await fromSource(readFile(file));
      const after = await fromSource(lstat(file));
      if (content.length !== stats.size || !sameFile(stats, after))
        throw new FileChangedError(`${file} changed while it was read`);
      return await this.#write("blob", content, name);
    }
    const temporary = await this.#temporaryFile();
    try {
      let oid: string;
      const cloned = await fromSource(this.clone(file, temporary));
      if (cloned) {
        const copy = await lstat(temporary);
        // A clone has the times of the file at the moment it was made.
        if (copy.size !== stats.size || copy.mtimeMs !== stats.mtimeMs)
          throw new FileChangedError(`${file} changed while it was read`);
        oid = await hashFile(temporary, copy.size);
      } else {
        const hash = blobHash(stats.size);
        await pipeline(
          fileChunks(file, stats.size),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              hash.update(chunk);
              yield chunk;
            }
          },
          createWriteStream(temporary, { flags: "wx" }),
        );
        if (!sameFile(stats, await fromSource(lstat(file))))
          throw new FileChangedError(`${file} changed while it was read`);
        oid = hash.digest("hex");
      }
      await this.#placeNew(oid, temporary, stats.size, cloned, name);
      return oid;
    } finally {
      await this.#doneWith(temporary);
    }
  }

  async #writeFileCopy(
    file: string,
    name: (oid: string) => void,
  ): Promise<string> {
    const temporary = await this.#temporaryFile();
    try {
      const cloned = await fromSource(this.clone(file, temporary));
      if (!cloned) await fromSource(copyFile(file, temporary));
      const stats = await lstat(temporary);
      if (stats.size <= INLINE_MAX_BYTES)
        return await this.#write("blob", await readFile(temporary), name);
      const oid = await hashFile(temporary, stats.size);
      await this.#placeNew(oid, temporary, stats.size, cloned, name);
      return oid;
    } finally {
      await this.#doneWith(temporary);
    }
  }

  async #placeNew(
    oid: string,
    temporary: string,
    size: number,
    cloned: boolean,
    name: (oid: string) => void,
  ): Promise<void> {
    await withObjectLock(this.#lockKey(oid), async () => {
      if (!(await this.#present(oid, "blob")))
        await this.#placeFile(
          {
            oid,
            type: "blob",
            size,
            place: Place.File,
            packed: false,
            base: null,
            depth: 0,
            shared: false,
            stored: 0,
            written: Date.now(),
          },
          temporary,
          cloned,
        );
      name(oid);
    });
  }

  /**
   * Puts a large blob that a file of the store's holds in place, which the
   * caller holds the lock of: a clone of a workspace file as it is, so that
   * it shares its room with that file; anything else compressed, when that
   * saves enough, or as it is. A large file is compressed as it is read,
   * after its start showed that it compresses.
   */
  async #placeFile(row: ObjectRow, file: string, cloned: boolean): Promise<void> {
    if (cloned || row.size < PACKED_MIN_BYTES) return await this.#placeAsFile(row, file, false, cloned);
    if (row.size <= BUFFERED_BYTES) {
      const packed = await packedContent(await readFile(file));
      if (!packed) return await this.#placeAsFile(row, file, false, false);
      const packedFile = `${file}${PACKED_SUFFIX}`;
      try {
        await writeFile(packedFile, packed, { flag: "wx" });
        return await this.#placeAsFile(row, packedFile, true, false);
      } finally {
        await rm(packedFile, { force: true });
      }
    }
    const handle = await open(file, "r");
    const sample = Buffer.alloc(PACKED_SAMPLE_BYTES);
    try {
      await handle.read(sample, 0, sample.length, 0);
    } finally {
      await handle.close();
    }
    if (!compresses(sample)) return await this.#placeAsFile(row, file, false, false);
    const packedFile = `${file}${PACKED_SUFFIX}`;
    try {
      await pipeline(
        createReadStream(file),
        createZstdCompress(packing(row.size)),
        createWriteStream(packedFile, { flags: "wx" }),
      );
      if ((await lstat(packedFile)).size <= row.size * PACKED_RATIO)
        return await this.#placeAsFile(row, packedFile, true, false);
      await this.#placeAsFile(row, file, false, false);
    } finally {
      await rm(packedFile, { force: true });
    }
  }

  /**
   * Moves a file of the store's in place as the object's file and records
   * it, which the caller holds the lock of. The file is on disk before it is
   * recorded, and dated now, whatever times a clone brought along, so that
   * a collection takes it for the new file it is.
   */
  async #placeAsFile(row: ObjectRow, file: string, packed: boolean, shared: boolean): Promise<void> {
    const target = this.#fileOf({ oid: row.oid, packed });
    await mkdir(path.dirname(target), { recursive: true });
    if (shared) {
      // A clone can inherit a read-only mode. The store owns the temporary
      // file and needs write access to flush it before publishing it.
      const mode = (await lstat(file)).mode & 0o777;
      if (!(mode & 0o200)) await chmod(file, mode | 0o200);
    }
    const now = new Date();
    await utimes(file, now, now);
    await syncFile(file);
    await rename(file, target);
    await syncFolder(path.dirname(target));
    const stored = (await lstat(target)).size;
    this.#verified.forget(target);
    this.#index.put(
      { ...row, place: Place.File, packed, base: null, depth: 0, shared, stored },
      null,
    );
    // Only one of the two forms is ever kept.
    const other = this.#fileOf({ oid: row.oid, packed: !packed });
    this.#verified.forget(other);
    await rm(other, { force: true });
  }

  /**
   * Keeps content whole, which the caller holds the lock of, or a collection
   * runs: in the index when it is a tree, a commit or a small blob, else in
   * a file. Compressed when that saves enough.
   */
  async #keepWhole(row: ObjectRow, content: Buffer): Promise<void> {
    const previous = this.#index.row(row.oid);
    if (row.type !== "blob" || content.length <= INLINE_MAX_BYTES) {
      const packed = content.length >= PACKED_MIN_BYTES ? await packedContent(content) : undefined;
      const data = packed ?? content;
      this.#index.put(
        {
          ...row,
          size: content.length,
          place: Place.Inline,
          packed: !!packed,
          base: null,
          depth: 0,
          shared: false,
          stored: data.length,
        },
        data,
      );
    } else {
      const temporary = await this.#temporaryFile();
      try {
        await writeFile(temporary, content, { flag: "wx" });
        await this.#placeFile({ ...row, size: content.length }, temporary, false);
      } finally {
        await this.#doneWith(temporary);
      }
    }
    // A file it was kept in before goes.
    if (previous?.place === Place.File && this.#index.row(row.oid)?.place !== Place.File)
      await this.#removeFile(previous);
  }

  /** Keeps an object that is a delta whole again, as when its base is to go. */
  async #materialize(oid: string): Promise<number> {
    const row = this.#index.row(oid);
    if (!row || row.place !== Place.Delta) return 0;
    const content = await this.#content(oid, row.type);
    await this.#keepWhole({ ...row }, content);
    return (this.#index.row(oid)?.stored ?? row.stored) - row.stored;
  }

  /**
   * Keeps `older` as a delta from `newer`, when that saves enough. `newer`
   * is kept whole first: it is the version the workspace holds now, and a
   * chain of deltas never leads back to the version it starts from.
   */
  async #deltify(older: string, newer: string): Promise<void> {
    if (older === newer) return;
    // Both stay locked: a collection must not remove `newer` once `older` is a delta from it. Deltas are made one at a
    // time, and a collection takes one lock at a time, so the two locks cannot be taken in opposite orders.
    await withObjectLock(this.#lockKey(older), () => withObjectLock(this.#lockKey(newer), async () => {
      const row = this.#index.row(older);
      const base = this.#index.row(newer);
      if (!row || !base || row.type !== base.type || older === newer) return;
      // What is no longer in the workspace takes room of its own.
      if (row.shared) this.#index.setShared(older, false);
      if (row.place === Place.Delta) return;
      if (await this.#makeDelta(row, base)) return;
      // Kept whole, as every version past the deepest a chain may go is: compressed, now that it shares nothing.
      if (row.place === Place.File && !row.packed) await this.#packFile({ ...row, shared: false });
    }));
  }

  /** Makes `row` a delta from `base`, both locked, and says whether it did. */
  async #makeDelta(row: ObjectRow, base: ObjectRow): Promise<boolean> {
    if (
      row.size < DELTA_MIN_BYTES ||
      row.size > DELTA_MAX_BYTES ||
      base.size > DELTA_MAX_BYTES
    )
      return false;
    // Media files hardly ever share bytes between versions, and their content does not compress: not worth reading.
    if (row.place === Place.File && !row.packed && !(await this.#compressible(row))) return false;
    if (base.place === Place.Delta) await this.#materialize(base.oid);
    if (1 + this.#index.deepestAbove(row.oid) > MAX_DELTA_DEPTH) return false;
    const target = await this.#content(row.oid, row.type);
    const source = await this.#content(base.oid, base.type);
    const delta = await encodeDeltaInTurns(source, target, DELTA_ENCODING_BUDGET_MS);
    if (!delta) return false;
    const packed = delta.length >= PACKED_MIN_BYTES ? await packedContent(delta) : undefined;
    const data = packed ?? delta;
    if (data.length > row.stored * DELTA_RATIO) return false;
    // Checked before it replaces what it stands for.
    if (!applyDelta(source, delta, row.size).equals(target)) return false;
    this.#index.makeDelta(row.oid, base.oid, 1, !!packed, data);
    if (row.place === Place.File) await this.#removeFile(row);
    this.#checked.delete(row.oid);
    return true;
  }

  /**
   * Compresses the file of a blob kept as it is, which the caller holds the
   * lock of, when that saves enough: as a version the workspace no longer
   * holds, it takes room of its own. The compressed file is read back whole
   * before it replaces the other.
   */
  async #packFile(row: ObjectRow): Promise<void> {
    const source = this.#fileOf(row);
    const sample = Buffer.alloc(Math.min(PACKED_SAMPLE_BYTES, row.size));
    const handle = await open(source, "r");
    try {
      await handle.read(sample, 0, sample.length, 0);
    } finally {
      await handle.close();
    }
    if (row.size < PACKED_MIN_BYTES || !compresses(sample)) return;
    const temporary = await this.#temporaryFile();
    try {
      await pipeline(
        createReadStream(source),
        createZstdCompress(packing(row.size)),
        createWriteStream(temporary, { flags: "wx" }),
      );
      if ((await lstat(temporary)).size > row.size * PACKED_RATIO) return;
      const hash = blobHash(row.size);
      let read = 0;
      for await (const chunk of createReadStream(temporary).pipe(createZstdDecompress()) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        read += chunk.length;
      }
      if (read !== row.size || hash.digest("hex") !== row.oid) return;
      await this.#placeAsFile(row, temporary, true, false);
    } finally {
      await this.#doneWith(temporary);
    }
  }

  async #compressible(row: ObjectRow): Promise<boolean> {
    const handle = await open(this.#fileOf(row), "r");
    try {
      const sample = Buffer.alloc(Math.min(PACKED_SAMPLE_BYTES, row.size));
      await handle.read(sample, 0, sample.length, 0);
      return compresses(sample);
    } finally {
      await handle.close();
    }
  }

  /** The changed versions `next` holds of what `previous` held, and the files of `previous` it does not hold. */
  async #replaced(
    previous: string,
    next: string,
    pairs: Array<[string, string]>,
    gone: string[],
  ): Promise<void> {
    if (previous === next) return;
    const after = new Map((await readTree(this, next)).map((entry) => [entry.name, entry]));
    for (const entry of await readTree(this, previous)) {
      const now = after.get(entry.name);
      if (now?.oid === entry.oid) continue;
      if (entry.mode === TREE_MODE) {
        if (now?.mode === TREE_MODE) {
          pairs.push([entry.oid, now.oid]);
          await this.#replaced(entry.oid, now.oid, pairs, gone);
        } else await this.#filesOf(entry.oid, gone);
      } else if (entry.mode !== "120000") {
        if (now && now.mode !== TREE_MODE && now.mode !== "120000") pairs.push([entry.oid, now.oid]);
        else gone.push(entry.oid);
      }
    }
  }

  async #filesOf(tree: string, into: string[]): Promise<void> {
    for (const entry of await readTree(this, tree)) {
      if (entry.mode === TREE_MODE) await this.#filesOf(entry.oid, into);
      else into.push(entry.oid);
    }
  }

  #estimateRemoval(candidates: Iterable<string>, named: Set<string>): number {
    const removing = new Set(Array.from(candidates).filter((oid) => !named.has(oid)));
    let bytes = 0;
    for (const row of this.#index.all()) {
      if (removing.has(row.oid)) bytes += row.shared ? 0 : row.stored;
      else if (row.base && removing.has(row.base)) bytes -= row.size - row.stored;
    }
    return Math.max(0, bytes);
  }

  async #remove(oid: string, named: Set<string>): Promise<{ removed: boolean; bytes: number }> {
    return await withObjectLock(this.#lockKey(oid), async () => {
      if (named.has(oid)) return { removed: false, bytes: 0 };
      const row = this.#index.row(oid);
      if (!row) return { removed: false, bytes: 0 };
      // What is kept as a delta from it is kept whole first, or it would go with it.
      let growth = 0;
      for (const dependent of this.#index.dependents(oid)) growth += await this.#materialize(dependent);
      if (row.place === Place.File) {
        const file = this.#fileOf(row);
        const aside = await this.#temporaryFile();
        try {
          await rename(file, aside);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "";
          // A file another program holds open (on Windows, often a virus scanner) stays for the next collection.
          if (HELD_FILE.has(code)) {
            this.#temporaries.delete(aside);
            return { removed: false, bytes: -growth };
          }
          if (code !== "ENOENT") {
            this.#temporaries.delete(aside);
            throw error;
          }
        }
        try {
          this.#index.remove(oid);
        } catch (error) {
          await rename(aside, file).catch(() => {});
          this.#temporaries.delete(aside);
          throw error;
        }
        this.#verified.forget(file);
        await this.#doneWith(aside).catch(() => {});
        await rmdir(path.dirname(file)).catch(() => {});
      } else this.#index.remove(oid);
      this.#checked.delete(oid);
      this.#cache.delete(oid);
      return { removed: true, bytes: (row.shared ? 0 : row.stored) - growth };
    });
  }

  /** Removes the file an object was kept in, which is kept elsewhere now. */
  async #removeFile(row: Pick<ObjectRow, "oid" | "packed">): Promise<void> {
    const file = this.#fileOf(row);
    this.#verified.forget(file);
    // One another program holds open stays, without a row, for a later collection to remove.
    await rm(file, { force: true }).catch(() => {});
    await rmdir(path.dirname(file)).catch(() => {});
  }

  /** The content of an object, checked against its id. */
  async #content(oid: string, type?: ObjectType): Promise<Buffer> {
    for (let attempt = 0; ; attempt += 1) {
      const found = this.#index.data(checkedId(oid));
      if (!found) throw new DamagedObjectError(oid);
      if (type && found.row.type !== type)
        throw new Error(`Checkpoint object ${oid} is not a ${type}`);
      try {
        // What was read before stands for the object while it is kept as it was then.
        const fingerprint = await this.#fingerprint(found.row, found.data);
        const cached = fingerprint ? this.#cache.get(oid, fingerprint) : undefined;
        if (cached) return cached;
        const content = await this.#decode(found.row, found.data);
        if (objectId(found.row.type, content) !== oid) throw new DamagedObjectError(oid);
        if (fingerprint) this.#cache.set(oid, fingerprint, content);
        return content;
      } catch (error) {
        // An object kept differently meanwhile, as one that became a delta, is read again from where it is now.
        if (attempt < 2 && this.#moved(found.row)) continue;
        throw error;
      }
    }
  }

  /**
   * What an object is kept as, to tell whether it changed since it was read:
   * for one in the index, a digest of what the index holds; for a file, its
   * identity, size and times. Undefined for a file that is not there.
   */
  async #fingerprint(row: ObjectRow, data: Buffer | null): Promise<string | undefined> {
    if (row.place === Place.File) {
      const stats = await fileStats(this.#fileOf(row));
      if (!stats) throw new DamagedObjectError(row.oid);
      return `file:${row.packed}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    }
    if (!data) return undefined;
    return `${row.place}:${row.packed}:${row.base}:${createHash("sha1").update(data).digest("base64")}`;
  }

  async #decode(row: ObjectRow, data: Buffer | null): Promise<Buffer> {
    if (row.place === Place.File) {
      const file = this.#fileOf(row);
      if (!row.packed)
        return await readFile(file).catch((error: NodeJS.ErrnoException) => {
          throw error.code === "ENOENT" ? new DamagedObjectError(row.oid) : error;
        });
      return await this.#unpackFile(row.oid, file);
    }
    if (!data) throw new DamagedObjectError(row.oid);
    const bytes = row.packed ? await unpack(row.oid, data) : data;
    if (row.place === Place.Inline) return bytes;
    if (!row.base) throw new DamagedObjectError(row.oid);
    const base = await this.#content(row.base, row.type).catch((error: unknown) => {
      throw error instanceof DamagedObjectError ? new DamagedObjectError(row.oid) : error;
    });
    try {
      return applyDelta(base, bytes, row.size);
    } catch (error) {
      if (error instanceof DeltaError) throw new DamagedObjectError(row.oid);
      throw error;
    }
  }

  async #writeBlobTo(
    row: ObjectRow,
    target: string,
    mode: number | undefined,
    check: (() => Promise<void>) | undefined,
  ): Promise<void> {
    if (row.place === Place.File && !row.packed) {
      const file = this.#fileOf(row);
      // A file that is gone is found out before anything is made.
      if (!(await fileStats(file))?.isFile()) throw new DamagedObjectError(row.oid);
      await check?.();
      if (await this.clone(file, target)) {
        const now = new Date();
        await utimes(target, now, now);
        if (mode !== undefined) await chmod(target, mode);
        await streamBlob(row.oid, [createReadStream(target)], {
          headed: false,
          expected: row.size,
        });
        return;
      }
      await this.#streamFile(row, createWriteStream(target, { flags: "wx", mode }));
      return;
    }
    if (row.place === Place.File) {
      await check?.();
      await this.#streamFile(row, createWriteStream(target, { flags: "wx", mode }));
      return;
    }
    const content = await this.#content(row.oid, "blob");
    await check?.();
    await writeFile(target, content, { flag: "wx", mode });
  }

  /** Streams the content of an object kept in a file into `destination`, or only checks it, against its id. */
  async #streamFile(row: ObjectRow, destination?: NodeJS.WritableStream): Promise<void> {
    const file = this.#fileOf(row);
    if (row.packed) {
      const size = await packedSize(row.oid, file);
      if (size === undefined) {
        const content = await this.#unpackFile(row.oid, file);
        await streamBlob(
          row.oid,
          [Readable.from([content])],
          { headed: false, expected: content.length },
          destination,
        );
        return;
      }
      await streamBlob(
        row.oid,
        [createReadStream(file), createZstdDecompress()],
        { headed: false, expected: size },
        destination,
      );
      return;
    }
    const stats = await fileStats(file);
    if (!stats) throw new DamagedObjectError(row.oid);
    await streamBlob(
      row.oid,
      [createReadStream(file)],
      { headed: false, expected: stats.size },
      destination,
    );
  }

  async #unpackFile(oid: string, file: string): Promise<Buffer> {
    const stored = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" ? new DamagedObjectError(oid) : error;
    });
    return await unpack(oid, stored);
  }

  #row(oid: string, type: ObjectType): ObjectRow {
    const row = this.#index.row(checkedId(oid));
    if (!row) throw new DamagedObjectError(oid);
    if (row.type !== type) throw new Error(`Checkpoint object ${oid} is not a ${type}`);
    return row;
  }

  /** Whether an object is kept differently from how `row` says. */
  #moved(row: ObjectRow): boolean {
    const now = this.#index.row(row.oid);
    return !!now && (now.place !== row.place || now.packed !== row.packed || now.base !== row.base);
  }

  #fileOf(row: Pick<ObjectRow, "oid" | "packed">): string {
    // Ids come from callers, and they become part of a path.
    if (!isOid(row.oid)) throw new Error("Not a checkpoint id");
    return path.join(
      this.#files,
      row.oid.slice(0, 2),
      row.oid.slice(2) + (row.packed ? PACKED_SUFFIX : ""),
    );
  }

  #lockKey(oid: string): string {
    if (!isOid(oid)) throw new Error("Not a checkpoint id");
    return path.join(this.root, oid);
  }

  #serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#changes.then(run);
    this.#changes = result.catch(() => {});
    return result;
  }

  /** Removes a temporary file of this store's, which a collection may now take as any other. */
  async #doneWith(file: string): Promise<void> {
    try {
      await rm(file, { force: true });
    } finally {
      this.#temporaries.delete(file);
    }
  }

  async #temporaryFile(): Promise<string> {
    await mkdir(this.#temporary, { recursive: true });
    const file = path.join(this.#temporary, `${UNFINISHED_PREFIX}${randomUUID()}`);
    this.#temporaries.add(file);
    return file;
  }
}

/** Content read whole recently, up to a number of bytes, the least recently used going first. */
class ContentCache {
  readonly #items = new Map<string, { fingerprint: string; content: Buffer }>();
  #bytes = 0;

  constructor(readonly limit: number) {}

  /** The content read while the object was kept as `fingerprint` says. */
  get(oid: string, fingerprint: string): Buffer | undefined {
    const item = this.#items.get(oid);
    if (!item) return undefined;
    if (item.fingerprint !== fingerprint) {
      this.delete(oid);
      return undefined;
    }
    this.#items.delete(oid);
    this.#items.set(oid, item);
    return item.content;
  }

  set(oid: string, fingerprint: string, content: Buffer): void {
    if (content.length > CACHE_ITEM_BYTES) return;
    this.delete(oid);
    this.#items.set(oid, { fingerprint, content });
    this.#bytes += content.length;
    for (const [key, value] of this.#items) {
      if (this.#bytes <= this.limit) break;
      this.#items.delete(key);
      this.#bytes -= value.content.length;
    }
  }

  delete(oid: string): void {
    const item = this.#items.get(oid);
    if (!item) return;
    this.#items.delete(oid);
    this.#bytes -= item.content.length;
  }
}

// Errors Windows gives for a file another program has open, such as a virus scanner reading it just then.
const HELD_FILE = new Set(["EBUSY", "EPERM", "EACCES"]);

/** Ids come from callers, and become part of paths and queries: anything else is refused. */
function checkedId(oid: string): string {
  if (!isOid(oid)) throw new Error("Not a checkpoint id");
  return oid;
}

function objectId(type: ObjectType, content: Buffer): string {
  return createHash("sha1")
    .update(`${type} ${content.length}\0`)
    .update(content)
    .digest("hex");
}

/** Makes a file's content durable before it is renamed into place. */
async function syncFile(file: string): Promise<void> {
  const handle = await open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Makes a rename into a folder durable, where the system allows a folder to be synced. */
async function syncFolder(folder: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const handle = await open(folder, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some file systems cannot sync a folder; the rename is then as durable as they make it.
  }
}

/** The content compressed, when that saves enough of it to be worth it. A sample is tried first. */
async function packedContent(content: Buffer): Promise<Buffer | undefined> {
  if (
    content.length > PACKED_SAMPLE_BYTES &&
    !compresses(content.subarray(0, PACKED_SAMPLE_BYTES))
  )
    return undefined;
  const packed = await compress(content, packing(content.length));
  return packed.length <= content.length * PACKED_RATIO ? packed : undefined;
}

/**
 * How content is compressed. The size it is told, which the types leave out,
 * goes into the frame, where a reader finds it before it reads the content:
 * Node leaves it out otherwise, though Bun does not.
 */
function packing(size: number): ZstdOptions {
  return {
    pledgedSrcSize: size,
    params: {
      [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
      [constants.ZSTD_c_contentSizeFlag]: 1,
    },
  } as ZstdOptions;
}

/** Whether a sample of content compresses enough for all of it to be tried. */
function compresses(sample: Buffer): boolean {
  const options = { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } };
  return zstdCompressSync(sample, options).length <= sample.length * PACKED_RATIO;
}

const ZSTD_MAGIC = 0xfd2fb528;

// The largest content read into memory at once; larger content is only ever streamed.
const MAX_BUFFER_BYTES = 512 * 1024 * 1024;

async function unpack(oid: string, stored: Buffer): Promise<Buffer> {
  // A frame that does not say its size holds at most what is compressed in one piece.
  const size = frameContentSize(stored) ?? BUFFERED_BYTES;
  if (size > MAX_BUFFER_BYTES) throw new DamagedObjectError(oid);
  return await decompress(stored, {
    maxOutputLength: Math.max(size, 1),
  }).catch(() => {
    throw new DamagedObjectError(oid);
  });
}

/**
 * The size of the content a zstd frame holds, from its header, as the store
 * always records it there; undefined when it is not recorded.
 */
function frameContentSize(header: Buffer): number | undefined {
  if (header.length < 6 || header.readUInt32LE(0) !== ZSTD_MAGIC)
    return undefined;
  const descriptor = header[4]!;
  const sizeFlag = descriptor >> 6;
  const single = (descriptor >> 5) & 1;
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]!;
  const sizeBytes = [single ? 1 : 0, 2, 4, 8][sizeFlag]!;
  if (!sizeBytes) return undefined;
  const at = 5 + (single ? 0 : 1) + dictionaryBytes;
  if (header.length < at + sizeBytes) return undefined;
  switch (sizeBytes) {
    case 1:
      return header[at];
    case 2:
      return header.readUInt16LE(at) + 256;
    case 4:
      return header.readUInt32LE(at);
    default: {
      const size = header.readBigUInt64LE(at);
      return size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size) : undefined;
    }
  }
}

/** The size of a compressed file's content, from its start, when the frame says it. */
async function packedSize(oid: string, file: string): Promise<number | undefined> {
  const header = Buffer.alloc(18);
  let read = 0;
  try {
    const handle = await open(file, "r");
    try {
      ({ bytesRead: read } = await handle.read(header, 0, header.length, 0));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new DamagedObjectError(oid);
    throw error;
  }
  if (read < 6 || header.readUInt32LE(0) !== ZSTD_MAGIC) throw new DamagedObjectError(oid);
  return frameContentSize(header.subarray(0, read));
}

async function hashFile(file: string, size: number): Promise<string> {
  const hash = blobHash(size);
  let read = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    read += chunk.length;
  }
  if (read !== size) throw new Error(`${file} changed while it was hashed`);
  return hash.digest("hex");
}

function sameFile(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}
