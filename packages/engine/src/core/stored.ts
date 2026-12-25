// Files and keychain entries the engine keeps. One rule for all of them (docs/compatibility.md): what this
// version can't read (from another version, or damaged) is read as empty and never written over.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EngineError } from "./errors.ts";

export interface Stored<T> {
  value: T;
  /** Set when there was something this version can't read. */
  unreadable?: true;
}

/**
 * Reads a store's text: `undefined` (nothing kept yet) is `empty`. `check` takes the parsed JSON and returns the
 * value, or `undefined` when it isn't a shape this version reads; then, as when it isn't JSON, the value is `empty`
 * and the store is unreadable.
 */
/** JSON text as people's editors save it: Windows PowerShell 5.1 and Notepad may begin UTF-8 with a byte-order mark. */
export const parseJson = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ""));

export function parseStored<T>(text: string | undefined, empty: T, check: (value: Record<string, unknown>) => T | undefined): Stored<T> {
  if (text === undefined) return { value: empty };
  try {
    const parsed = parseJson(text);
    const value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? check(parsed as Record<string, unknown>) : undefined;
    return value === undefined ? { value: empty, unreadable: true } : { value };
  } catch {
    return { value: empty, unreadable: true };
  }
}

/** A file's text, or `undefined` when there is no file. Retries briefly on transient Windows locks. */
export function readText(file: string): string | undefined {
  for (let tries = 0; ; tries++) {
    try {
      return readFileSync(file, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (tries >= 10 || !heldOpen(cause)) throw cause;
      sleepSync(20);
    }
  }
}

/** Non-blocking `readText`: waits up to three seconds while Windows holds the file without blocking the event loop. */
export async function readTextAsync(file: string, signal?: AbortSignal): Promise<string | undefined> {
  for (let tries = 0; ; tries++) {
    signal?.throwIfAborted();
    try {
      return await readFile(file, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (tries >= 60 || !heldOpen(cause)) throw cause;
      await delay(50, undefined, { signal });
    }
  }
}

/** `parseStored` on a file. */
export const readStored = <T>(file: string, empty: T, check: (value: Record<string, unknown>) => T | undefined): Stored<T> => parseStored(readText(file), empty, check);

/** Non-blocking `readStored`. */
export const readStoredAsync = async <T>(file: string, empty: T, check: (value: Record<string, unknown>) => T | undefined, signal?: AbortSignal): Promise<Stored<T>> =>
  parseStored(await readTextAsync(file, signal), empty, check);

/** A JSON object of string values, as keys are kept: `{ [name]: value }`. */
export const stringsOf = (value: Record<string, unknown>): Record<string, string> | undefined =>
  Object.values(value).every((each) => typeof each === "string") ? (value as Record<string, string>) : undefined;

/** A JSON object of such objects, as each plugin's keys are kept: `{ [plugin]: { [name]: value } }`. */
export const stringMapsOf = (value: Record<string, unknown>): Record<string, Record<string, string>> | undefined =>
  Object.values(value).every((each) => each && typeof each === "object" && !Array.isArray(each) && stringsOf(each as Record<string, unknown>))
    ? (value as Record<string, Record<string, string>>)
    : undefined;

/** What a change to an unreadable store throws. */
export function unreadableError(what: string): EngineError {
  return new EngineError("conflict", `${what} is from another version of OhMyGame or damaged, so it was left as it is.`, { next: `Move ${what} away to start again, or use the version that wrote it.` });
}

/** Throws when `stored` couldn't be read: a change would write over it. */
export function refuseUnreadable(stored: Stored<unknown>, what: string): void {
  if (stored.unreadable) throw unreadableError(what);
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Sleeps synchronously for `ms` milliseconds without busy-looping (used for brief Windows lock retries). */
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/** Whether `cause` is a transient filesystem lock error code (`EPERM`, `EACCES`, or `EBUSY`). */
export const isTransientFsCode = (cause: unknown): boolean =>
  ["EPERM", "EACCES", "EBUSY"].includes((cause as NodeJS.ErrnoException | undefined)?.code ?? "");

/**
 * Whether Windows refused a file operation only for now: another program (an antivirus scan, the search indexer,
 * an editor reading it) has it open without letting it be replaced or read.
 */
export const heldOpen = (cause: unknown): boolean => process.platform === "win32" && isTransientFsCode(cause);

const tempName = (file: string) => `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

/** Writes text whole or not at all: a unique temporary file, then a rename. */
export function writeAtomicSync(file: string, text: string, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  let temporary = tempName(file);
  for (let tries = 0; ; tries++) {
    try {
      writeFileSync(temporary, text, mode === undefined ? undefined : { mode });
      break;
    } catch (cause) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Best-effort cleanup of a partial temp file before trying a fresh name.
      }
      if (tries >= 20 || !heldOpen(cause)) throw cause;
      temporary = tempName(file);
      sleepSync(25);
    }
  }
  try {
    replaceWith(temporary, file);
  } catch (cause) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup so a locked temp file never masks the rename error.
    }
    throw cause;
  }
}

/** Writes `text` to a unique temporary file beside `file`, creating parent folders and retrying briefly on Windows locks. */
export async function writeTempFile(file: string, text: string, mode?: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  await mkdir(path.dirname(file), { recursive: true });
  let temporary = tempName(file);
  for (let tries = 0; ; tries++) {
    signal?.throwIfAborted();
    try {
      await writeFile(temporary, text, mode === undefined ? undefined : { mode });
      return temporary;
    } catch (cause) {
      await rm(temporary, { force: true }).catch(() => {});
      if (tries >= 20 || !heldOpen(cause)) throw cause;
      temporary = tempName(file);
      await delay(25, undefined, { signal });
    }
  }
}

/** Writes JSON whole or not at all: a temporary file, then a rename. */
export function writeStored(file: string, value: unknown, mode?: number): void {
  writeAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/** `writeStored` for a caller that can wait: the engine goes on while Windows holds the file. */
export async function writeStoredAsync(file: string, value: unknown, signal?: AbortSignal): Promise<void> {
  const temporary = await writeTempFile(file, `${JSON.stringify(value, null, 2)}\n`, undefined, signal);
  try {
    await replaceFile(temporary, file, signal);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** Renames `temporary` over `file`, trying again for up to half a second while Windows holds `file`. It blocks. */
export function replaceWith(temporary: string, file: string): void {
  for (let tries = 0; ; tries++) {
    try {
      return renameSync(temporary, file);
    } catch (cause) {
      if (tries >= 20 || !heldOpen(cause)) throw cause;
      sleepSync(25);
    }
  }
}

/** `replaceWith` without blocking, so it can wait longer: up to three seconds. */
export async function replaceFile(temporary: string, file: string, signal?: AbortSignal): Promise<void> {
  for (let tries = 0; ; tries++) {
    signal?.throwIfAborted();
    try {
      return await rename(temporary, file);
    } catch (cause) {
      if (tries >= 60 || !heldOpen(cause)) throw cause;
      await delay(50, undefined, { signal });
    }
  }
}

/**
 * Caches a parsed file value by `(mtimeNs, ctimeNs, size, ino)` so repeated reads skip disk I/O and `JSON.parse`
 * while atomic writes and in-place edits invalidate immediately. Missing files are not cached.
 */
export function cachedFile<T>(parse: (file: string) => T, maxEntries = 64): (file: string) => T {
  const cache = new Map<string, { sig: string; value: T }>();
  return (file) => {
    let sig: string;
    try {
      const info = statSync(file, { bigint: true });
      sig = `${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.ino}`;
    } catch {
      cache.delete(file);
      return parse(file);
    }
    const hit = cache.get(file);
    if (hit && hit.sig === sig) return hit.value;
    const value = parse(file);
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(file, { sig, value });
    return value;
  };
}

/** A lock per key (a project's folder, say): each `work` starts once the earlier ones with its key are done. */
export function keyedLock(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<unknown>>();
  return (key, work) => {
    const before = locks.get(key) ?? Promise.resolve();
    const run = before.then(work, work);
    const settled = run.catch(() => {});
    locks.set(key, settled);
    void settled.then(() => locks.get(key) === settled && locks.delete(key));
    return run;
  };
}
