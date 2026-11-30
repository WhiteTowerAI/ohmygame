import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { ObjectType } from "./checkpoint-objects.js";

/** The index of a checkpoint store, beside its files. */
export const INDEX_FILE = "index.sqlite";

// The layout of the index this version writes; a newer one is not touched.
const SCHEMA_VERSION = 1;

/** Where an object's content is. */
export const Place = {
  /** In the index, whole. */
  Inline: 0,
  /** In a file of its own, under `files/`. */
  File: 1,
  /** In the index, as a delta from its base. */
  Delta: 2,
} as const;
export type Place = (typeof Place)[keyof typeof Place];

export interface ObjectRow {
  oid: string;
  type: ObjectType;
  /** The bytes of its content. */
  size: number;
  place: Place;
  /** Whether what is kept, in the index or the file, is compressed with zstd. */
  packed: boolean;
  /** For a delta, the object it is a delta from. */
  base: string | null;
  /** How many deltas lead from it to an object kept whole: 0 for one kept whole. */
  depth: number;
  /**
   * Whether its file is a clone of a workspace file that still holds it,
   * which takes no room of its own until one of them changes.
   */
  shared: boolean;
  /** The bytes it takes in the store. */
  stored: number;
  /** When it was written, in milliseconds since the epoch. */
  written: number;
}

export class IndexVersionError extends Error {}

const TYPES: Record<ObjectType, number> = { blob: 1, tree: 2, commit: 3 };
const TYPE_NAMES: Record<number, ObjectType> = { 1: "blob", 2: "tree", 3: "commit" };

// Open indexes are few, so that tests and many projects do not run out of file handles.
const MAX_OPEN = 8;
const open = new Map<string, { database: DatabaseSync; identity: string }>();
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

// How many operations of a store are under way; see `operating`.
let operations = 0;

/**
 * Keeps the indexes open that `run` comes to use until it is done, and lets
 * go of them then. Windows does not let a file that is open be removed, as a
 * project's folder is when the project is removed once its operations ended,
 * so the operations of a store run inside this. A change asked for outside
 * every operation opens its index and lets go of it again before it returns.
 */
export async function operating<T>(run: () => T | Promise<T>): Promise<T> {
  operations += 1;
  try {
    return await run();
  } finally {
    operations -= 1;
    ended();
  }
}

/** Lets go of every index once no operation is under way. */
function ended(): void {
  if (operations > 0) return;
  for (const file of [...open.keys()]) close(file);
}

/**
 * Collects what was prepared for an index that is about to be closed. Bun,
 * which the tests run on, keeps the file of an index in use on Windows until
 * every statement prepared for it is collected (oven-sh/bun#40001), so they
 * are collected now, while nothing refers to them, rather than when the
 * garbage collector gets to them.
 */
function collect(): void {
  if (process.platform !== "win32" || !("Bun" in globalThis)) return;
  (globalThis as unknown as { Bun: { gc(force: boolean): void } }).Bun.gc(true);
}

/** The index's file was removed, as with the store's folder: it is not made again behind the back of what removed it. */
export class IndexMissingError extends Error {}

function connect(file: string, create: boolean): DatabaseSync {
  const current = identityOf(file);
  const cached = open.get(file);
  if (cached && cached.identity === current) {
    // The most recently used goes last.
    open.delete(file);
    open.set(file, cached);
    return cached.database;
  }
  // A path that was replaced can still have a live connection to its old inode.
  if (cached) close(file);
  if (!current && !create) throw new IndexMissingError(`The checkpoint index ${file} is gone`);
  mkdirSync(path.dirname(file), { recursive: true });
  // In a function of its own, so that once it has thrown nothing refers to the connection it could not open.
  const database = opened(file, current);
  open.set(file, database);
  while (open.size > MAX_OPEN) close(open.keys().next().value!);
  return database.database;
}

function opened(
  file: string,
  current: string | undefined,
): { database: DatabaseSync; identity: string } {
  const database = new DatabaseSync(file);
  try {
    prepare(database, !current);
    const identity = identityOf(file);
    if (!identity || (current && identity !== current))
      throw new IndexMissingError(`The checkpoint index ${file} changed while it was opened`);
    return { database, identity };
  } catch (error) {
    discard(database);
    throw error;
  }
}

function identityOf(file: string): string | undefined {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size === 0n}`;
}

function close(file: string): void {
  const cached = open.get(file);
  open.delete(file);
  if (cached) discard(cached.database);
}

/** Closes an index; the next use opens it again. */
function discard(database: DatabaseSync): void {
  statements.delete(database);
  collect();
  try {
    database.close();
  } catch {
    // Closed already.
  }
}

function prepare(database: DatabaseSync, initialize: boolean): void {
  database.exec("PRAGMA busy_timeout = 10000");
  const version = Number(
    (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
  );
  if (version > SCHEMA_VERSION)
    throw new IndexVersionError(
      `The checkpoint index was written by a newer version of OhMyGame (layout ${version})`,
    );
  if (version === 0) {
    if (!initialize) throw new Error("The checkpoint index has no schema");
    // Set before any table exists, so that removing objects gives their room back to the disk.
    database.exec("PRAGMA auto_vacuum = INCREMENTAL");
    database.exec("PRAGMA journal_mode = WAL");
    database.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS objects (
        oid TEXT NOT NULL PRIMARY KEY,
        type INTEGER NOT NULL,
        size INTEGER NOT NULL,
        place INTEGER NOT NULL,
        packed INTEGER NOT NULL,
        base TEXT,
        depth INTEGER NOT NULL,
        shared INTEGER NOT NULL,
        stored INTEGER NOT NULL,
        written INTEGER NOT NULL,
        data BLOB
      );
      CREATE INDEX IF NOT EXISTS objects_by_base ON objects(base) WHERE base IS NOT NULL;
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;
    `);
  } else database.exec("PRAGMA journal_mode = WAL");
  // A committed change survives a crash of the app or of the computer.
  database.exec("PRAGMA synchronous = FULL");
  // The log of changes not yet in the file stays small: it is room the store takes too.
  database.exec("PRAGMA wal_autocheckpoint = 256");
  database.exec("PRAGMA journal_size_limit = 1048576");
}

function statement(database: DatabaseSync, sql: string): StatementSync {
  let cache = statements.get(database);
  if (!cache) statements.set(database, (cache = new Map()));
  let prepared = cache.get(sql);
  if (!prepared) cache.set(sql, (prepared = database.prepare(sql)));
  return prepared;
}

const COLUMNS = "oid, type, size, place, packed, base, depth, shared, stored, written";

function toRow(record: Record<string, unknown>): ObjectRow {
  return {
    oid: record.oid as string,
    type: TYPE_NAMES[Number(record.type)]!,
    size: Number(record.size),
    place: Number(record.place) as Place,
    packed: Number(record.packed) === 1,
    base: (record.base as string | null) ?? null,
    depth: Number(record.depth),
    shared: Number(record.shared) === 1,
    stored: Number(record.stored),
    written: Number(record.written),
  };
}

/**
 * The index of one checkpoint store: what each object is, where its content
 * is, and the content itself when it is small or a delta. Every change is
 * one transaction, made durable before it returns.
 */
export class StoreIndex {
  readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, INDEX_FILE);
  }

  /**
   * Opens the index now, to find out whether it can be used. With `create`,
   * one is made when there is none. Without it, as for every other use, an
   * index that is gone is `IndexMissingError`.
   */
  check(create = false): void {
    operations += 1;
    try {
      this.#asked(() => undefined, create);
    } finally {
      operations -= 1;
      ended();
    }
  }

  row(oid: string): ObjectRow | undefined {
    return this.#use((database) => {
      const record = statement(database, `SELECT ${COLUMNS} FROM objects WHERE oid = ?`).get(oid);
      return record ? toRow(record) : undefined;
    });
  }

  /** The row and what the index keeps of the content, for an object kept there. */
  data(oid: string): { row: ObjectRow; data: Buffer | null } | undefined {
    return this.#use((database) => {
      const record = statement(database, `SELECT ${COLUMNS}, data FROM objects WHERE oid = ?`).get(oid);
      if (!record) return undefined;
      const data = record.data as Uint8Array | null;
      return { row: toRow(record), data: data ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null };
    });
  }

  /** Adds an object, or replaces one with the same id, which holds the same content. */
  put(row: ObjectRow, data: Buffer | null): void {
    this.#use((database) =>
      statement(
        database,
        `INSERT INTO objects (${COLUMNS}, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(oid) DO UPDATE SET type = excluded.type, size = excluded.size, place = excluded.place,
           packed = excluded.packed, base = excluded.base, depth = excluded.depth, shared = excluded.shared,
           stored = excluded.stored, data = excluded.data`,
      ).run(
        row.oid,
        TYPES[row.type],
        row.size,
        row.place,
        row.packed ? 1 : 0,
        row.base,
        row.depth,
        row.shared ? 1 : 0,
        row.stored,
        row.written,
        data,
      ),
    );
  }

  /**
   * Makes an object a delta from `base`. Every object that leads to it now
   * leads through `base` as well, so their depths grow by its new depth.
   */
  makeDelta(oid: string, base: string, depth: number, packed: boolean, data: Buffer): void {
    this.transaction((database) => {
      statement(
        database,
        `UPDATE objects SET place = ${Place.Delta}, packed = ?, base = ?, depth = ?, shared = 0, stored = ?, data = ?
         WHERE oid = ?`,
      ).run(packed ? 1 : 0, base, depth, data.length, data, oid);
      statement(
        database,
        `WITH RECURSIVE below(oid) AS (
           SELECT oid FROM objects WHERE base = ?
           UNION SELECT objects.oid FROM objects JOIN below ON objects.base = below.oid)
         UPDATE objects SET depth = depth + ? WHERE oid IN (SELECT oid FROM below)`,
      ).run(oid, depth);
    });
  }

  /** The greatest depth of the objects that lead to this one, or its own depth when none does. */
  deepestAbove(oid: string): number {
    return this.#use((database) => {
      const record = statement(
        database,
        `WITH RECURSIVE below(oid, depth) AS (
           SELECT oid, depth FROM objects WHERE oid = ?
           UNION SELECT objects.oid, objects.depth FROM objects JOIN below ON objects.base = below.oid)
         SELECT max(depth) AS deepest FROM below`,
      ).get(oid) as { deepest: number | null } | undefined;
      return Number(record?.deepest ?? 0);
    });
  }

  /** The objects kept as deltas from this one. */
  dependents(oid: string): string[] {
    return this.#use((database) =>
      statement(database, "SELECT oid FROM objects WHERE base = ?")
        .all(oid)
        .map((record) => record.oid as string),
    );
  }

  setShared(oid: string, shared: boolean, stored?: number, packed?: boolean): void {
    this.#use((database) =>
      statement(
        database,
        "UPDATE objects SET shared = ?, stored = coalesce(?, stored), packed = coalesce(?, packed) WHERE oid = ?",
      ).run(shared ? 1 : 0, stored ?? null, packed === undefined ? null : packed ? 1 : 0, oid),
    );
  }

  remove(oid: string): void {
    this.#use((database) => statement(database, "DELETE FROM objects WHERE oid = ?").run(oid));
  }

  /** Every object, the deepest first, so that removing in this order removes a delta before its base. */
  all(): ObjectRow[] {
    return this.#use((database) =>
      statement(database, `SELECT ${COLUMNS} FROM objects ORDER BY depth DESC, oid`)
        .all()
        .map(toRow),
    );
  }

  /**
   * What the store's files take: `files` of their own, and `shared` with
   * workspaces. What the index keeps is in its own file, so not counted here.
   */
  totals(): { objects: number; files: number; shared: number } {
    return this.#use((database) => {
      const record = statement(
        database,
        `SELECT count(*) AS objects,
           coalesce(sum(CASE WHEN place = ${Place.File} AND shared = 0 THEN stored ELSE 0 END), 0) AS files,
           coalesce(sum(CASE WHEN place = ${Place.File} AND shared = 1 THEN stored ELSE 0 END), 0) AS shared
         FROM objects`,
      ).get() as { objects: number; files: number; shared: number };
      return { objects: Number(record.objects), files: Number(record.files), shared: Number(record.shared) };
    });
  }

  /** Gives the room of removed objects back to the disk. */
  compact(): void {
    this.#use((database) => {
      database.exec("PRAGMA incremental_vacuum");
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    });
  }

  transaction<T>(run: (database: DatabaseSync) => T): T {
    return this.#use((database) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = run(database);
        database.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          database.exec("ROLLBACK");
        } catch {
          // Rolled back already.
        }
        throw error;
      }
    });
  }

  /** Closes the index; the next use opens it again. */
  close(): void {
    close(this.file);
  }

  /** Reads or changes the index; outside every operation it is let go of again before this returns. */
  #use<T>(change: (database: DatabaseSync) => T): T {
    operations += 1;
    try {
      return this.#asked(change);
    } finally {
      operations -= 1;
      ended();
    }
  }

  // In a frame of its own: once it has returned, nothing on the stack refers to the index, so that what was let
  // go of can be collected.
  #asked<T>(change: (database: DatabaseSync) => T, create = false): T {
    return change(connect(this.file, create));
  }
}
