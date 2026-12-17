// Files and keychain entries the engine keeps. One rule for all of them (docs/compatibility.md): what this
// version can't read (from another version, or damaged) is read as empty and never written over.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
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

/** A file's text, or `undefined` when there is no file. */
export function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

/** `parseStored` on a file. */
export const readStored = <T>(file: string, empty: T, check: (value: Record<string, unknown>) => T | undefined): Stored<T> => parseStored(readText(file), empty, check);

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

/** Writes text whole or not at all: a temporary file, then a rename. */
export function writeAtomicSync(file: string, text: string, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, mode === undefined ? undefined : { mode });
  try {
    replaceWith(temporary, file);
  } catch (cause) {
    rmSync(temporary, { force: true });
    throw cause;
  }
}

/** Writes JSON whole or not at all: a temporary file, then a rename. */
export function writeStored(file: string, value: unknown, mode?: number): void {
  writeAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/** `writeStored` for a caller that can wait: the engine goes on while Windows holds the file. */
export async function writeStoredAsync(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  // A name of its own: another write of the same file may be under way.
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await replaceFile(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Whether Windows refused to replace a file only for now: another program (an antivirus scan, the search indexer,
 * an editor reading it) has it open without letting it be deleted.
 */
const heldOpen = (cause: unknown): boolean => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((cause as NodeJS.ErrnoException).code ?? "");

/** Renames `temporary` over `file`, trying again for up to half a second while Windows holds `file`. It blocks. */
export function replaceWith(temporary: string, file: string): void {
  for (let tries = 0; ; tries++) {
    try {
      return renameSync(temporary, file);
    } catch (cause) {
      if (tries >= 20 || !heldOpen(cause)) throw cause;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** `replaceWith` without blocking, so it can wait longer: up to three seconds. */
export async function replaceFile(temporary: string, file: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await rename(temporary, file);
    } catch (cause) {
      if (tries >= 60 || !heldOpen(cause)) throw cause;
      await delay(50);
    }
  }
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
