import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  constants,
  createInflate,
  deflate,
  inflate,
  inflateSync,
} from "node:zlib";

/**
 * The objects checkpoints are made of, and how they are stored.
 *
 * Every object has the id git gives it: the SHA-1 of its type, its size and
 * its content. A tree lists the files and folders of one folder, a commit
 * names the tree of the whole workspace, and a blob is the content of one
 * file. Ids never change however an object is stored, so a store can move to
 * another format without anything that names its snapshots, such as a
 * conversation, having to change.
 *
 * `LooseObjects` keeps objects as git keeps loose ones: each deflated in a
 * file named after its id. Checkpoints were kept like this, in a bare git
 * repository for each project, until they moved to `ContentStore`, which
 * keeps trees and commits like this and the content of files as it is.
 *
 * Every file is written under a temporary name and then renamed, so a
 * process that is stopped half way leaves no damaged object. A machine that
 * loses power still can, so objects are checked against their id when read.
 */

export interface TreeEntry {
  /** `40000` for a folder, `100644` or `100755` for a file, `120000` for a symbolic link. */
  mode: string;
  name: string;
  oid: string;
}

/** A file to store could not be read. `code` is the file system's error code. */
export class SourceError extends Error {
  constructor(
    readonly code: string | undefined,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** A file to store did not hold still while it was read. */
export class FileChangedError extends Error {}

/** A stored object is not what its id stands for, or is not there. */
export class DamagedObjectError extends Error {
  constructor(readonly oid: string) {
    super(`Checkpoint object ${oid} is damaged`);
  }
}

export class CheckpointFileTooLargeError extends Error {
  constructor(readonly preview: Buffer = Buffer.alloc(0)) {
    super("Checkpoint file is too large to display");
  }
}

/** What a commit records of a workspace. */
export interface Commit {
  tree: string;
  /** The paths that were there and could not be read, in path order. The tree holds nothing at them or below them. */
  unreadable: string[];
}

export type ObjectType = "blob" | "tree" | "commit";

/** An object as a store holds it on disk. */
export interface StoredObject {
  oid: string;
  /** The bytes its file takes. */
  size: number;
  /** When the object file was written or last changed. */
  changedMs: number;
}

/** Reading objects, from whichever store holds them. */
export interface ObjectReader {
  /** The object's content, checked against its id. Throws `DamagedObjectError` when it is missing or not whole. */
  read(oid: string, type: ObjectType): Promise<Buffer>;
  /** A blob's content, or `CheckpointFileTooLargeError` with its start when it is larger than `limit`. */
  readBlobLimited(oid: string, limit: number): Promise<Buffer>;
  /**
   * Writes a blob's content into a new file at `target`. `check` runs just
   * before the file is made. The caller owns `target` and removes what is
   * left of it after a failure.
   */
  writeBlobTo(
    oid: string,
    target: string,
    mode?: number,
    check?: () => Promise<void>,
  ): Promise<void>;
  /** The type of a stored object, read without reading all of it. */
  type(oid: string): Promise<ObjectType>;
  /** Whether a file stands for this object, whole or not. */
  exists(oid: string): Promise<boolean>;
}

/**
 * Writing the objects of one snapshot. Each object it writes or finds is one
 * the snapshot is going to name, which a collection must not remove while
 * the snapshot is under way: see `ContentStore.collect`. `end` once the
 * commit is recorded, or the snapshot failed.
 */
export interface ObjectWriter {
  /** Whether the store holds this object whole. */
  has(oid: string, type: ObjectType): Promise<boolean>;
  write(type: ObjectType, content: Buffer): Promise<string>;
  /**
   * Stores a workspace file as a blob. `stats` are the file's as the caller
   * found it: `FileChangedError` when what was read is not that file any
   * more. A failure to read the file is a `SourceError`.
   */
  writeFile(file: string, stats: Stats): Promise<string>;
  /** Stores a file that does not hold still, from a copy of it that does. */
  writeFileCopy(file: string): Promise<string>;
  end(): void;
}

export const TREE_MODE = "40000";
const MESSAGE = "checkpoint\n";
const UNREADABLE_LINE = /^checkpoint\n\nunreadable: ([^\n]*)\n$/;
/** Larger files are streamed instead of being held in memory. */
export const BUFFERED_BYTES = 4 * 1024 * 1024;
// Deflate shrinks content about a thousand times at most, so an object this small is safe to inflate in memory.
const BUFFERED_OBJECT_BYTES = 64 * 1024;
// The level git itself uses for loose objects.
const COMPRESSION = { level: 1 };
/** The start of the names of files that are still being written. Ones older than a pass are removed by `listFanout`. */
export const UNFINISHED_PREFIX = "tmp_";

const deflateBuffer = promisify(deflate);
const inflateBuffer = promisify(inflate);

/** Marks a failure as one of reading the files to store, so that it is not taken for a failure of the store. */
export async function fromSource<T>(operation: Promise<T>): Promise<T> {
  return await operation.catch((error: NodeJS.ErrnoException) => {
    throw new SourceError(error.code, error);
  });
}

export function isOid(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

export function blobId(content: Buffer): string {
  return blobHash(content.length).update(content).digest("hex");
}

/** A hash that gives a blob's id once its `size` bytes of content are added. */
export function blobHash(size: number): Hash {
  return createHash("sha1").update(`blob ${size}\0`);
}

/** The id a file's content has as a blob, without storing it. */
export async function fileBlobId(file: string, size: number): Promise<string> {
  if (size <= BUFFERED_BYTES) return blobId(await fromSource(readFile(file)));
  const hash = blobHash(size);
  for await (const chunk of fileChunks(file, size)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Exactly `size` bytes of a file, or `FileChangedError` when it holds fewer:
 * a file that grows meanwhile still gives content that matches its size. A
 * failure to read it is a `SourceError`.
 */
export async function* fileChunks(
  file: string,
  size: number,
): AsyncGenerator<Buffer> {
  let read = 0;
  if (size > 0) {
    const stream = createReadStream(file, { end: size - 1 });
    try {
      const chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      for (
        let next = await fromSource(chunks.next());
        !next.done;
        next = await fromSource(chunks.next())
      ) {
        read += next.value.length;
        yield next.value;
      }
    } finally {
      stream.destroy();
    }
  }
  if (read !== size)
    throw new FileChangedError(`${file} changed while it was read`);
}

/**
 * Runs one write or removal of an object at a time. A write that finds the
 * object already there and a collection that removes it can then never
 * cross: one of them sees what the other did.
 */
const objectLocks = new Map<string, Promise<void>>();

export async function withObjectLock<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = objectLocks.get(key);
  let release!: () => void;
  const finished = new Promise<void>((resolve) => (release = resolve));
  objectLocks.set(key, finished);
  try {
    if (previous) await previous;
    return await operation();
  } finally {
    release();
    if (objectLocks.get(key) === finished) objectLocks.delete(key);
  }
}

/** Remembers which object files were found whole, for as long as they stay as they were then. */
export class VerifiedFiles {
  readonly #verified = new Map<string, Stats>();

  /** Whether the file is whole: `verify` throws `DamagedObjectError` when it is not. */
  async check(file: string, verify: () => Promise<void>): Promise<boolean> {
    const stats = await fileStats(file);
    if (!stats?.isFile()) {
      this.#verified.delete(file);
      return false;
    }
    const cached = this.#verified.get(file);
    if (cached && sameStats(cached, stats)) return true;
    this.#verified.delete(file);
    try {
      await verify();
    } catch (error) {
      if (error instanceof DamagedObjectError) return false;
      throw error;
    }
    const after = await fileStats(file);
    if (!after?.isFile() || !sameStats(stats, after)) return false;
    // Young files can change again within a file system's timestamp resolution.
    if (Math.max(after.mtimeMs, after.ctimeMs) <= Date.now() - 2_000) {
      if (this.#verified.size >= 16_384)
        this.#verified.delete(this.#verified.keys().next().value!);
      this.#verified.set(file, after);
    }
    return true;
  }

  /** Whether the file was found whole and has not changed since. */
  async known(file: string): Promise<boolean> {
    const cached = this.#verified.get(file);
    if (!cached) return false;
    const stats = await fileStats(file);
    return !!stats && sameStats(cached, stats);
  }

  forget(file: string): void {
    this.#verified.delete(file);
  }
}

/**
 * Objects kept as git keeps loose ones, under `<directory>/objects/`. `git`
 * can read them, but nothing here needs it.
 */
export class LooseObjects implements ObjectReader {
  readonly #verified = new VerifiedFiles();

  constructor(readonly directory: string) {}

  file(oid: string): string {
    // Ids come from callers, and they become part of a path.
    if (!isOid(oid)) throw new Error("Not a checkpoint id");
    return path.join(this.directory, "objects", oid.slice(0, 2), oid.slice(2));
  }

  async has(oid: string, type: ObjectType): Promise<boolean> {
    return await this.#verified.check(this.file(oid), async () => {
      if (type === "blob") await this.streamBlob(oid);
      else await this.read(oid, type);
    });
  }

  /**
   * Stores an object unless `has` finds it, by default `this.has`. The file is
   * written under the object's lock, which the caller may already hold.
   */
  async write(
    type: ObjectType,
    content: Buffer,
    has: (oid: string) => Promise<boolean> = (oid) => this.has(oid, type),
  ): Promise<string> {
    const header = Buffer.from(`${type} ${content.length}\0`);
    const oid = createHash("sha1").update(header).update(content).digest("hex");
    if (await has(oid)) return oid;
    const target = this.file(oid);
    const deflated = await deflateBuffer(
      Buffer.concat([header, content]),
      COMPRESSION,
    );
    await mkdir(path.dirname(target), { recursive: true });
    await placeFile(target, (temporary) =>
      writeFile(temporary, deflated, { flag: "wx" }),
    );
    return oid;
  }

  async read(oid: string, type: ObjectType): Promise<Buffer> {
    const stored = await readFile(this.file(oid)).catch(
      (error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT" ? new DamagedObjectError(oid) : error;
      },
    );
    const object = await inflateBuffer(stored).catch(() => {
      throw new DamagedObjectError(oid);
    });
    const end = object.indexOf(0);
    if (createHash("sha1").update(object).digest("hex") !== oid)
      throw new DamagedObjectError(oid);
    if (
      end === -1 ||
      object.toString("latin1", 0, end) !==
        `${type} ${object.length - end - 1}`
    )
      throw new Error(`Checkpoint object ${oid} is not a ${type}`);
    return object.subarray(end + 1);
  }

  async readBlobLimited(oid: string, limit: number): Promise<Buffer> {
    return await readLimited(limit, (destination) =>
      this.streamBlob(oid, destination),
    );
  }

  async writeBlobTo(
    oid: string,
    target: string,
    mode?: number,
    check?: () => Promise<void>,
  ): Promise<void> {
    const size = await lstat(this.file(oid)).then(
      (stats) => stats.size,
      () => 0,
    );
    if (size <= BUFFERED_OBJECT_BYTES) {
      const content = await this.read(oid, "blob");
      await check?.();
      await writeFile(target, content, { flag: "wx", mode });
      return;
    }
    await check?.();
    await this.streamBlob(
      oid,
      createWriteStream(target, { flags: "wx", mode }),
    );
  }

  /**
   * Streams a blob's content, into `destination` when one is given, and
   * checks it against its id. `size` learns the size of the content before
   * the first of it is written.
   */
  async streamBlob(
    oid: string,
    destination?: NodeJS.WritableStream,
    size?: (size: number) => void,
  ): Promise<void> {
    await streamBlob(
      oid,
      [createReadStream(this.file(oid)), createInflate()],
      { headed: true, ...(size ? { size } : {}) },
      destination,
    );
  }

  async type(oid: string): Promise<ObjectType> {
    let start: Buffer;
    const handle = await open(this.file(oid)).catch(
      (error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT" ? new DamagedObjectError(oid) : error;
      },
    );
    try {
      const buffer = Buffer.alloc(256);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      start = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    let header: Buffer;
    try {
      // The start of a deflated object inflates on its own as far as it goes.
      header = inflateSync(start, { finishFlush: constants.Z_SYNC_FLUSH });
    } catch {
      throw new DamagedObjectError(oid);
    }
    const type = header.toString(
      "latin1",
      0,
      Math.max(header.indexOf(0x20), 0),
    );
    if (type === "blob" || type === "tree" || type === "commit") return type;
    throw new DamagedObjectError(oid);
  }

  async exists(oid: string): Promise<boolean> {
    return (await fileStats(this.file(oid))) !== undefined;
  }

  /**
   * Lists the stored objects, and removes what a write that never came to an
   * end left behind before `before`. A file that is not named like an object
   * is left alone.
   */
  async list(before: number): Promise<StoredObject[]> {
    return await listFanout(
      path.join(this.directory, "objects"),
      before,
      (name) => (/^[0-9a-f]{38}$/.test(name) ? name : undefined),
    );
  }

  /** Removes an object, and its folder when that is left empty. */
  async remove(oid: string): Promise<void> {
    const target = this.file(oid);
    this.#verified.forget(target);
    await rm(target, { force: true });
    await rmdir(path.dirname(target)).catch(() => {});
  }
}

/**
 * Lists the objects of a store whose files are in folders named by the first
 * two characters of each id. `idOf` gives the rest of the id from a file's
 * name, or undefined for a file that is no object.
 */
export async function listFanout(
  root: string,
  before: number,
  idOf: (name: string) => string | undefined,
): Promise<StoredObject[]> {
  const objects: StoredObject[] = [];
  for (const folder of await listFolder(root)) {
    if (!/^[0-9a-f]{2}$/.test(folder)) continue;
    for (const name of await listFolder(path.join(root, folder))) {
      const file = path.join(root, folder, name);
      if (name.startsWith(UNFINISHED_PREFIX)) {
        const stats = await fileStats(file);
        if (stats && changedMs(stats) < before) await rm(file, { force: true });
        continue;
      }
      const rest = idOf(name);
      if (!rest) continue;
      const stats = await fileStats(file);
      if (stats?.isFile())
        objects.push({
          oid: folder + rest,
          size: stats.size,
          changedMs: changedMs(stats),
        });
    }
  }
  return objects;
}

/** The names in a folder; none when it is not there, as when a removal just took it away. */
export async function listFolder(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Reads a blob through a chain of streams and checks it against its id. The
 * streams give the content with git's header when `headed`, and the content
 * alone otherwise, which needs its `expected` size. `size` learns the size
 * before the first of the content goes to `destination`. Content that is not
 * whole is a `DamagedObjectError`; a failure to write the content, such as a
 * full disk, is reported as it is.
 */
export async function streamBlob(
  oid: string,
  streams: [NodeJS.ReadableStream, ...NodeJS.ReadWriteStream[]],
  options: {
    headed: boolean;
    expected?: number;
    size?: (size: number) => void;
  },
  destination?: NodeJS.WritableStream,
): Promise<void> {
  const hash = createHash("sha1");
  let header = Buffer.alloc(0);
  let size: number | undefined;
  if (!options.headed) {
    size = options.expected!;
    hash.update(`blob ${size}\0`);
    options.size?.(size);
  }
  let read = 0;
  let damaged: DamagedObjectError | undefined;
  function reject(): never {
    damaged = new DamagedObjectError(oid);
    throw damaged;
  }
  async function* content(
    chunks: AsyncIterable<Buffer>,
  ): AsyncGenerator<Buffer> {
    for await (const chunk of chunks) {
      let bytes = chunk;
      if (size === undefined) {
        hash.update(chunk);
        const end = chunk.indexOf(0);
        header = Buffer.concat([
          header,
          end === -1 ? chunk : chunk.subarray(0, end),
        ]);
        if (header.length > 64) reject();
        if (end === -1) continue;
        const match = /^blob (0|[1-9][0-9]*)$/.exec(header.toString("latin1"));
        if (!match || !Number.isSafeInteger(Number(match[1]))) reject();
        size = Number(match[1]);
        options.size?.(size);
        bytes = chunk.subarray(end + 1);
      } else hash.update(chunk);
      read += bytes.length;
      if (read > size) reject();
      yield bytes;
    }
  }
  for (const stream of streams.slice(1))
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (damagedContent(error)) damaged ??= new DamagedObjectError(oid);
    });
  try {
    await (pipeline as (...stages: unknown[]) => Promise<void>)(
      ...streams,
      content,
      destination ??
        (async (chunks: AsyncIterable<Buffer>) => {
          for await (const _ of chunks) {
            /* Reading it is the check. */
          }
        }),
    );
  } catch (error) {
    // Node may report a downstream AbortError after the check fails; the damage is what is reported.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !damaged)
      throw new DamagedObjectError(oid);
    throw (
      damaged ??
      (damagedContent(error as NodeJS.ErrnoException)
        ? new DamagedObjectError(oid)
        : error)
    );
  }
  if (size === undefined || read !== size || hash.digest("hex") !== oid)
    throw new DamagedObjectError(oid);
}

/** Whether inflating or decompressing failed on content that is not whole. */
function damagedContent(error: NodeJS.ErrnoException): boolean {
  return /^(Z_|ERR_ZSTD|ERR__ZSTD|ZSTD_)/.test(String(error.code));
}

/** Collects what `stream` writes, up to `limit` bytes, or throws `CheckpointFileTooLargeError` with that much. */
export async function readLimited(
  limit: number,
  stream: (destination: NodeJS.WritableStream) => Promise<void>,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  let tooLarge: CheckpointFileTooLargeError | undefined;
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > limit) {
        const remaining = limit - (length - chunk.length);
        if (remaining > 0)
          chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        tooLarge = new CheckpointFileTooLargeError(
          Buffer.concat(chunks, limit),
        );
        done(tooLarge);
      } else {
        chunks.push(Buffer.from(chunk));
        done();
      }
    },
  });
  try {
    await stream(destination);
  } catch (cause) {
    throw tooLarge ?? cause;
  }
  return Buffer.concat(chunks, length);
}

export async function writeTree(
  objects: Pick<ObjectWriter, "write">,
  entries: TreeEntry[],
): Promise<string> {
  // Git orders a tree by name, with a folder compared as if its name ended in a slash.
  const sorted = entries
    .map((entry) => ({
      entry,
      key: Buffer.from(
        entry.mode === TREE_MODE ? `${entry.name}/` : entry.name,
      ),
    }))
    .sort((left, right) => Buffer.compare(left.key, right.key));
  return await objects.write(
    "tree",
    Buffer.concat(
      sorted.flatMap(({ entry }) => [
        Buffer.from(`${entry.mode} ${entry.name}\0`),
        Buffer.from(entry.oid, "hex"),
      ]),
    ),
  );
}

export async function readTree(
  objects: Pick<ObjectReader, "read">,
  oid: string,
): Promise<TreeEntry[]> {
  const content = await objects.read(oid, "tree");
  const entries: TreeEntry[] = [];
  for (let cursor = 0; cursor < content.length;) {
    const space = content.indexOf(0x20, cursor);
    const end = content.indexOf(0, space);
    if (space <= cursor || end <= space + 1 || end + 21 > content.length)
      throw new DamagedObjectError(oid);
    const mode = content.toString("latin1", cursor, space);
    const name = content.toString("utf8", space + 1, end);
    if (
      ![TREE_MODE, "100644", "100755", "120000"].includes(mode) ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      (process.platform === "win32" && /[\\:]/.test(name))
    )
      throw new DamagedObjectError(oid);
    entries.push({
      mode,
      name,
      oid: content.toString("hex", end + 1, end + 21),
    });
    cursor = end + 21;
  }
  return entries;
}

/** Writes a commit. The paths that could not be read go into its message. */
export async function writeCommit(
  objects: Pick<ObjectWriter, "write">,
  tree: string,
  parent: string | undefined,
  unreadable: string[],
): Promise<string> {
  const signature = `OhMyGame <checkpoints@ohmygame.local> ${Math.floor(Date.now() / 1000)} +0000`;
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${signature}\ncommitter ${signature}\n\n${messageFor(unreadable)}`;
  return await objects.write("commit", Buffer.from(text));
}

/** The message of a commit. The paths are in it as JSON, so that a name with a line break stays on one line. */
function messageFor(unreadable: string[]): string {
  return unreadable.length
    ? `${MESSAGE}\nunreadable: ${JSON.stringify(unreadable)}\n`
    : MESSAGE;
}

export async function readCommitTree(
  objects: Pick<ObjectReader, "read">,
  commit: string,
): Promise<string> {
  const match = /^tree ([0-9a-f]{40})\n/.exec(
    (await objects.read(commit, "commit")).toString("latin1"),
  );
  if (!match) throw new DamagedObjectError(commit);
  return match[1]!;
}

/** When a commit was written, in milliseconds since the epoch, or 0 when it does not say. */
export async function readCommitTime(
  objects: Pick<ObjectReader, "read">,
  commit: string,
): Promise<number> {
  const match = /\ncommitter [^\n]* ([0-9]+) [+-][0-9]{4}\n/.exec(
    (await objects.read(commit, "commit")).toString("utf8"),
  );
  return match ? Number(match[1]) * 1000 : 0;
}

/** The commit a commit was written after, or undefined for the first one. */
export async function readCommitParent(
  objects: Pick<ObjectReader, "read">,
  commit: string,
): Promise<string | undefined> {
  const text = (await objects.read(commit, "commit")).toString("latin1");
  const header = text.slice(0, text.indexOf("\n\n"));
  return /^parent ([0-9a-f]{40})$/m.exec(header)?.[1];
}

/** Reads a commit's tree and the paths that could not be read when it was written. */
export async function readCommit(
  objects: Pick<ObjectReader, "read">,
  commit: string,
): Promise<Commit> {
  const text = (await objects.read(commit, "commit")).toString("utf8");
  const message = text.slice(text.indexOf("\n\n") + 2);
  const unreadable =
    message === MESSAGE
      ? []
      : pathList(UNREADABLE_LINE.exec(message)?.[1] ?? "");
  // A message that cannot be made out must not read as one without a list: every path would then count as one that was
  // read. Nor is a list taken that is not written as `writeCommit` writes it, where a path could stand for no file at all.
  if (!unreadable || messageFor(unreadable) !== message)
    throw new Error(`Checkpoint ${commit} does not say what could not be read`);
  return { tree: text.slice(5, 45), unreadable };
}

/** The workspace paths that a text lists as JSON, or undefined when it is anything but such paths in path order. */
function pathList(json: string): string[] | undefined {
  try {
    const paths: unknown = JSON.parse(json);
    const follows = (
      entry: unknown,
      index: number,
      entries: unknown[],
    ): boolean =>
      typeof entry === "string" &&
      (index === 0 || (entries[index - 1] as string) < entry) &&
      entry
        .split("/")
        .every((name) => name !== "" && name !== "." && name !== "..");
    return Array.isArray(paths) && paths.every(follows)
      ? (paths as string[])
      : undefined;
  } catch {
    return undefined;
  }
}

/** Writes a small file, such as a record of a store, so that it is either the old or the new one. */
export async function writeAtomically(
  directory: string,
  target: string,
  content: string,
): Promise<void> {
  const temporary = path.join(directory, `${UNFINISHED_PREFIX}${randomUUID()}`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Writes a file under a temporary name beside `target`, and then renames it into place. */
export async function placeFile(
  target: string,
  write: (temporary: string) => Promise<void>,
): Promise<void> {
  // The name git gives its own unfinished objects, which it knows to ignore.
  const temporary = path.join(
    path.dirname(target),
    `${UNFINISHED_PREFIX}obj_${randomUUID()}`,
  );
  try {
    await write(temporary);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export function changedMs(stats: Stats): number {
  return Math.max(stats.mtimeMs, stats.ctimeMs);
}

export async function fileStats(target: string): Promise<Stats | undefined> {
  return await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
}

function sameStats(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}
