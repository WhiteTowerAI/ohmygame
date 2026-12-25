// What a chat turn changed in the project, so it can be taken back (`omg chat undo`) and put again (`omg chat redo`).
// Before each turn the engine notes every project file's content (as `omg project files` lists them: not .git,
// node_modules, dist, .vite or .ohmygame), the canvas's (.ohmygame/canvas), the media it shows (.ohmygame/media),
// their record (.ohmygame/assets.json) and the pictures sent in chats (.ohmygame/chats/<id>/files), and again after it; contents are kept once each, by their SHA-256, in
// .ohmygame/checkpoints/objects/ (large ones as clones, where the disk can make them), and a turn's two lists in
// .ohmygame/checkpoints/<id>.json. Undoing puts back what the turn changed, but only files still as the turn left
// them: one edited since is a conflict, and the person chooses to keep it or overwrite it. OhMyGame keeps a git-like
// store of about 4,000 lines for this; this is the part people use.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { hashFile, mapConcurrent } from "../core/files.ts";
import { countDiffLines, countLines, type DiffHunk, lineDiff } from "../core/line-diff.ts";
import { keyedLock, parseStored, replaceFile } from "../core/stored.ts";
import { filesUnder, MEDIA_FOLDER, type ProjectFile, projectFiles } from "../project/contents.ts";
import { gitIgnored } from "../project/git.ts";
import { ASSETS_FILE, CANVAS_FOLDER } from "../canvas/store.ts";
import { CHATS_FOLDER } from "./store.ts";

export const CHECKPOINTS_FOLDER = path.join(".ohmygame", "checkpoints");
/** Larger files aren't kept, so a turn's change to one can't be undone. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const VERSION = 1;
const HASH_INDEX_FILE = "hash-index.json";
/** Files modified within this window are always re-hashed to avoid same-tick same-size edit races. */
const UNSETTLED_MS = 2_000;
const UNSETTLED_NS = BigInt(UNSETTLED_MS) * 1_000_000n;
/** Files hashed/checked concurrently during `snapshot`. */
const SCANNING_AT_ONCE = 16;
const SHA256 = /^[0-9a-f]{64}$/;
const INT_STR = /^-?(?:0|[1-9][0-9]*)$/;
const UINT_STR = /^(?:0|[1-9][0-9]*)$/;

/** Project path → SHA-256 of its content. */
export type Snapshot = Record<string, string>;
/** Result of `snapshot`: the project's file hashes and how many objects were newly written to the store. */
export interface SnapshotResult {
  files: Snapshot;
  created: number;
}
export type ChangeKind = "added" | "modified" | "removed" | "renamed";
export interface FileChange {
  path: string;
  change: ChangeKind;
  /** Previous path when `change === "renamed"`. */
  from?: string;
}

interface Stored {
  version: number;
  createdAt: string;
  before: Snapshot;
  after: Snapshot;
}

interface HashEntry {
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  sha: string;
}

interface SerializedHashEntry {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  ino: string;
  sha: string;
}

interface StoredHashIndex {
  version: number;
  files: Record<string, SerializedHashEntry>;
}

interface PersistedIndex {
  entries: Map<string, HashEntry>;
  revision: number;
  /** Set when `hash-index.json` on disk was written by a newer version (`version > VERSION`): never overwrite or delete it. */
  unreadable?: true;
}

/** Hashes already worked out, by file: a settled file whose stat signature hasn't changed isn't read again. */
const known = new Map<string, HashEntry>();
const MAX_KNOWN_HASHES = 20_000;
/** Persisted hash index already loaded into memory, by resolved project root. */
const persistedIndexes = new Map<string, PersistedIndex>();
/** In-flight hash-index loads by resolved project root, so concurrent snapshots share one read. */
const indexLoads = new Map<string, Promise<void>>();
/** SHAs already confirmed present in `.ohmygame/checkpoints/objects/`, keyed by resolved project root and `objects/` dir inode. */
const knownObjects = new Map<string, { dirIno: bigint; shas: Set<string> }>();
/** Per-object-path lock serializing concurrent object writes across snapshots. */
const withObjectWrite = keyedLock();
/** Per-project lock serializing hash-index persistence and cleanup. */
const withIndexWrite = keyedLock();

const projectKey = (root: string) => path.resolve(root);
const folder = (root: string) => path.join(root, CHECKPOINTS_FOLDER);
const hashIndexFile = (root: string) => path.join(folder(root), HASH_INDEX_FILE);
const objectFile = (root: string, sha: string) => path.join(folder(root), "objects", sha.slice(0, 2), sha.slice(2));

type StatSig = { size: number | bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint };

function sameStat(entry: StatSig, info: StatSig): boolean {
  return BigInt(entry.size) === BigInt(info.size) && entry.mtimeNs === info.mtimeNs && entry.ctimeNs === info.ctimeNs && entry.ino === info.ino;
}

function isSettled(info: { mtimeNs: bigint; ctimeNs: bigint }, nowMs = Date.now()): boolean {
  const latest = info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs;
  return BigInt(nowMs) * 1_000_000n - latest >= UNSETTLED_NS;
}

function isNewerEntry(candidate: { mtimeNs: bigint; ctimeNs: bigint }, existing: { mtimeNs: bigint; ctimeNs: bigint }): boolean {
  const candMax = candidate.mtimeNs > candidate.ctimeNs ? candidate.mtimeNs : candidate.ctimeNs;
  const existMax = existing.mtimeNs > existing.ctimeNs ? existing.mtimeNs : existing.ctimeNs;
  if (candMax !== existMax) return candMax > existMax;
  if (candidate.ctimeNs !== existing.ctimeNs) return candidate.ctimeNs > existing.ctimeNs;
  return candidate.mtimeNs > existing.mtimeNs;
}

function parseBigIntString(value: unknown, unsigned: boolean): bigint | undefined {
  if (typeof value !== "string" || !(unsigned ? UINT_STR : INT_STR).test(value)) return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function parseHashEntry(value: unknown): HashEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) return undefined;
  const mtimeNs = parseBigIntString(entry.mtimeNs, false);
  const ctimeNs = parseBigIntString(entry.ctimeNs, false);
  const ino = parseBigIntString(entry.ino, true);
  if (mtimeNs === undefined || ctimeNs === undefined || ino === undefined) return undefined;
  if (typeof entry.sha !== "string" || !SHA256.test(entry.sha)) return undefined;
  return { size: entry.size, mtimeNs, ctimeNs, ino, sha: entry.sha };
}

function serializeHashEntry(entry: HashEntry): SerializedHashEntry {
  return {
    size: entry.size,
    mtimeNs: entry.mtimeNs.toString(),
    ctimeNs: entry.ctimeNs.toString(),
    ino: entry.ino.toString(),
    sha: entry.sha,
  };
}

function rememberHash(file: string, entry: HashEntry): void {
  known.delete(file);
  known.set(file, entry);
  while (known.size > MAX_KNOWN_HASHES) {
    const oldest = known.keys().next().value;
    if (!oldest) break;
    known.delete(oldest);
  }
}

function sameHashIndex(left: Map<string, HashEntry>, right: Map<string, HashEntry>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, entry] of left) {
    const other = right.get(key);
    if (!other || other.sha !== entry.sha || !sameStat(entry, other)) return false;
  }
  return true;
}

/** Drops cached file hashes and loaded hash-index state for `root` (called when a project is released or its file history is cleared). */
export function forgetProjectHashes(root: string): void {
  const resolved = projectKey(root);
  const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
  for (const file of known.keys()) {
    if (file === resolved || file.startsWith(prefix)) known.delete(file);
  }
  for (const key of persistedIndexes.keys()) {
    if (key === resolved || key.startsWith(prefix)) persistedIndexes.delete(key);
  }
  for (const key of indexLoads.keys()) {
    if (key === resolved || key.startsWith(prefix)) indexLoads.delete(key);
  }
  for (const key of knownObjects.keys()) {
    if (key === resolved || key.startsWith(prefix)) knownObjects.delete(key);
  }
}

async function ensureHashIndexLoaded(root: string): Promise<void> {
  const key = projectKey(root);
  if (persistedIndexes.has(key)) return;
  let loading = indexLoads.get(key);
  if (!loading) {
    loading = (async () => {
      const rawText = await readFile(hashIndexFile(key), "utf8").catch(() => undefined);
      if (indexLoads.get(key) !== loading) return;
      const stored = parseStored<{ entries: Map<string, HashEntry>; futureVersion?: true }>(
        rawText,
        { entries: new Map() },
        (parsed) => {
          if (typeof parsed.version === "number" && parsed.version > VERSION) {
            return { entries: new Map(), futureVersion: true };
          }
          if (parsed.version !== VERSION || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
            return undefined;
          }
          const entries = new Map<string, HashEntry>();
          for (const [relative, entry] of Object.entries(parsed.files as Record<string, unknown>)) {
            if (entries.size >= MAX_KNOWN_HASHES) break;
            if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) continue;
            const clean = parseHashEntry(entry);
            if (clean) entries.set(relative, clean);
          }
          return { entries };
        },
      );
      if (indexLoads.get(key) !== loading) return;
      for (const [relative, clean] of stored.value.entries) {
        const file = path.join(key, relative);
        if (!known.has(file)) rememberHash(file, clean);
      }
      persistedIndexes.set(key, {
        entries: stored.value.entries,
        revision: 0,
        ...(stored.value.futureVersion ? { unreadable: true as const } : {}),
      });
    })().finally(() => {
      if (indexLoads.get(key) === loading) indexLoads.delete(key);
    });
    indexLoads.set(key, loading);
  }
  await loading;
}

async function saveHashIndex(
  root: string,
  settled: Map<string, HashEntry>,
  unsettled: ReadonlyMap<string, { mtimeNs: bigint; ctimeNs: bigint }>,
  baseRevision: number,
  ignore?: ReadonlySet<string>,
): Promise<void> {
  const key = projectKey(root);
  await withIndexWrite(key, async () => {
    const baseline = persistedIndexes.get(key);
    if (!baseline || baseline.unreadable) return;
    const overlapped = baseline.revision !== baseRevision;
    const next = new Map<string, HashEntry>();
    if (overlapped) {
      // Concurrent snapshots overlapped: merge against baseline keeping the newer mtimeNs/ctimeNs per path.
      for (const [relative, entry] of baseline.entries) {
        if (next.size >= MAX_KNOWN_HASHES) break;
        const observedUnsettled = unsettled.get(relative);
        if (observedUnsettled && !isNewerEntry(entry, observedUnsettled)) continue;
        next.set(relative, entry);
      }
      for (const [relative, entry] of settled) {
        const existing = next.get(relative);
        if (existing) {
          if (isNewerEntry(entry, existing)) next.set(relative, entry);
        } else if (next.size < MAX_KNOWN_HASHES) {
          next.set(relative, entry);
        }
      }
    } else {
      for (const [relative, entry] of settled) {
        if (next.size >= MAX_KNOWN_HASHES) break;
        next.set(relative, entry);
      }
      if (ignore?.size) {
        for (const relative of ignore) {
          if (next.size >= MAX_KNOWN_HASHES) break;
          const kept = baseline.entries.get(relative);
          if (kept && !next.has(relative)) next.set(relative, kept);
        }
      }
    }
    if (sameHashIndex(baseline.entries, next)) return;
    if (next.size === 0) {
      await rm(hashIndexFile(key), { force: true });
    } else {
      const files: Record<string, SerializedHashEntry> = {};
      for (const [relative, entry] of next) files[relative] = serializeHashEntry(entry);
      const payload: StoredHashIndex = { version: VERSION, files };
      await writeAtomic(hashIndexFile(key), Buffer.from(`${JSON.stringify(payload)}\n`));
    }
    if (persistedIndexes.get(key) === baseline) {
      persistedIndexes.set(key, { entries: next, revision: baseline.revision + 1 });
    }
  });
}

async function hashWithStat(
  root: string,
  relative: string,
  maxBytes?: number,
  preStat?: BigIntStats,
): Promise<{ sha: string; size: number; settled?: HashEntry; unsettled?: { mtimeNs: bigint; ctimeNs: bigint } } | undefined> {
  const file = path.join(projectKey(root), relative);
  const info = preStat ?? (await lstat(file, { bigint: true }).catch(() => undefined));
  if (!info?.isFile() || (maxBytes !== undefined && info.size > BigInt(maxBytes))) {
    known.delete(file);
    return undefined;
  }
  if (isSettled(info)) {
    const cached = known.get(file);
    if (cached && sameStat(cached, info)) {
      rememberHash(file, cached);
      return { sha: cached.sha, size: Number(info.size), settled: cached };
    }
  } else {
    // Unsettled files may be rewritten within the same timestamp tick with identical byte length: never trust or keep cached hashes for them.
    known.delete(file);
  }
  const sha = await hashFile(file);
  const after = await lstat(file, { bigint: true }).catch(() => undefined);
  if (after?.isFile() && sameStat(info, after) && isSettled(after)) {
    const entry: HashEntry = { size: Number(after.size), mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs, ino: after.ino, sha };
    rememberHash(file, entry);
    return { sha, size: entry.size, settled: entry };
  }
  known.delete(file);
  const latest = after?.isFile() ? after : info;
  return { sha, size: Number(latest.size), unsettled: { mtimeNs: latest.mtimeNs, ctimeNs: latest.ctimeNs } };
}

/** The file's hash, or undefined when it isn't a file (gone, a folder, a link). */
async function currentHash(root: string, relative: string): Promise<string | undefined> {
  return (await hashWithStat(root, relative))?.sha;
}

async function writeAtomic(file: string, body: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, body);
    await replaceFile(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** From this size a file's content is kept as a clone where the disk can make one (APFS, Btrfs, XFS), which takes no
 * room until either copy changes: a project's pictures and sounds aren't kept twice. Node's copyFile can't clone on
 * macOS, so `cp` does it, one process a file (a few at once), which is why small files are plainly copied. */
const CLONE_FROM_BYTES = 256 * 1024;
/** Contents kept at once. */
const KEEPING_AT_ONCE = 8;
const CLONE_ARGS: Partial<Record<NodeJS.Platform, string[]>> = { darwin: ["-c"], linux: ["--reflink=auto"] };

function clone(source: string, target: string): Promise<boolean> {
  const args = CLONE_ARGS[process.platform];
  if (!args) return Promise.resolve(false);
  return new Promise((resolve) => execFile("cp", [...args, source, target], (error) => resolve(!error)));
}

async function keep(file: string, source: string, size: number): Promise<boolean> {
  return withObjectWrite(file, async () => {
    // Another concurrent snapshot may have written this exact SHA while we waited for the lock.
    if ((await lstat(file).catch(() => undefined))?.isFile()) return false;
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      if (!(size >= CLONE_FROM_BYTES && (await clone(source, temporary)))) await copyFile(source, temporary);
      await replaceFile(temporary, file);
      return true;
    } catch (cause) {
      // Another process may have stored the same content while this one wrote.
      if ((await lstat(file).catch(() => undefined))?.isFile()) return false;
      throw cause;
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

/** The pictures and files sent with chats' messages (`.ohmygame/chats/<id>/files/`), not the chats' records. */
async function chatFiles(root: string, stats?: Map<string, BigIntStats>): Promise<ProjectFile[]> {
  const chats = await readdir(path.join(root, CHATS_FOLDER), { withFileTypes: true }).catch(() => []);
  const lists = await Promise.all(chats.filter((entry) => entry.isDirectory()).map((entry) => filesUnder(root, [...CHATS_FOLDER.split(path.sep), entry.name, "files"].join("/"), stats)));
  return lists.flat();
}

/** The asset registry, when the project has one. */
async function assetsRecord(root: string, stats?: Map<string, BigIntStats>): Promise<ProjectFile[]> {
  const info = await lstat(path.join(root, ASSETS_FILE), { bigint: true }).catch(() => undefined);
  if (!info?.isFile()) return [];
  const relative = ASSETS_FILE.split(path.sep).join("/");
  stats?.set(relative, info);
  return [{ path: relative, size: Number(info.size), modifiedAt: new Date(Number(info.mtimeMs)).toISOString() }];
}

/**
 * Notes the project's files, the canvas's, its media and their record, and the files sent in chats, and keeps any
 * content not kept yet: undoing a turn undoes its canvas edits too, and puts back a picture it deleted, with the record
 * the canvas shows it by, or one the person sent.
 */
export async function snapshot(root: string, ignore?: ReadonlySet<string>): Promise<SnapshotResult> {
  const resolved = projectKey(root);
  const skipped = await gitIgnored(resolved);
  const stats = new Map<string, BigIntStats>();
  const objectsDir = path.join(folder(resolved), "objects");
  // Every file, not the first MAX_FILES a list shows: a change past them would have no undo.
  const [, objectsInfo, project, canvas, media, assets, chats] = await Promise.all([
    ensureHashIndexLoaded(resolved),
    lstat(objectsDir, { bigint: true }).catch(() => undefined),
    projectFiles(resolved, Infinity, { ...(skipped ? { skipPaths: skipped } : {}), stats }),
    filesUnder(resolved, CANVAS_FOLDER.split(path.sep).join("/"), stats),
    filesUnder(resolved, MEDIA_FOLDER, stats),
    assetsRecord(resolved, stats),
    chatFiles(resolved, stats),
  ]);
  let projectObjects: Set<string> | undefined;
  if (objectsInfo?.isDirectory()) {
    const cached = knownObjects.get(resolved);
    if (cached && cached.dirIno === objectsInfo.ino) {
      projectObjects = cached.shas;
    } else {
      projectObjects = new Set();
      knownObjects.set(resolved, { dirIno: objectsInfo.ino, shas: projectObjects });
    }
  } else {
    knownObjects.delete(resolved);
  }
  const recordObject = (sha: string) => {
    if (!projectObjects || projectObjects.size >= MAX_KNOWN_HASHES) return;
    projectObjects.add(sha);
  };
  const baseRevision = persistedIndexes.get(resolved)?.revision ?? 0;
  const files = [...project.files, ...canvas, ...media, ...assets, ...chats];
  const eligible = files.filter((file) => !ignore?.has(file.path) && file.size <= MAX_FILE_BYTES);
  const result: Snapshot = {};
  const settled = new Map<string, HashEntry>();
  const unsettled = new Map<string, { mtimeNs: bigint; ctimeNs: bigint }>();
  const missing = new Map<string, { source: string; size: number }>();
  const objectChecks = new Map<string, Promise<boolean>>();
  const hasObject = (sha: string): Promise<boolean> => {
    if (projectObjects?.has(sha)) return Promise.resolve(true);
    let check = objectChecks.get(sha);
    if (!check) {
      check = lstat(objectFile(resolved, sha)).then(
        (info) => {
          if (info.isFile()) {
            recordObject(sha);
            return true;
          }
          return false;
        },
        () => false,
      );
      objectChecks.set(sha, check);
    }
    return check;
  };
  await mapConcurrent(eligible, SCANNING_AT_ONCE, async (file) => {
    const hashed = await hashWithStat(resolved, file.path, MAX_FILE_BYTES, stats.get(file.path)).catch(() => undefined);
    if (!hashed) return;
    result[file.path] = hashed.sha;
    if (hashed.settled) settled.set(file.path, hashed.settled);
    else if (hashed.unsettled) unsettled.set(file.path, hashed.unsettled);
    if (!missing.has(hashed.sha) && !(await hasObject(hashed.sha)) && !missing.has(hashed.sha)) {
      missing.set(hashed.sha, { source: path.join(resolved, file.path), size: hashed.size });
    }
  });
  let created = 0;
  await mapConcurrent([...missing], KEEPING_AT_ONCE, async ([sha, item]) => {
    if (await keep(objectFile(resolved, sha), item.source, item.size)) created++;
    recordObject(sha);
  });
  if (!projectObjects && missing.size > 0) {
    const createdDir = await lstat(objectsDir, { bigint: true }).catch(() => undefined);
    if (createdDir?.isDirectory()) {
      const shas = new Set<string>();
      for (const sha of missing.keys()) {
        if (shas.size >= MAX_KNOWN_HASHES) break;
        shas.add(sha);
      }
      knownObjects.set(resolved, { dirIno: createdDir.ino, shas });
    }
  }
  await saveHashIndex(resolved, settled, unsettled, baseRevision, ignore).catch(() => {});
  return { files: result, created };
}

/** Every path whose hash differs between `before` and `after`, sorted: what undo and redo actually write or remove. */
function rawChangedPaths(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]).sort();
}

/** Shared leading folder segments between two project-relative paths, for pairing same-hash renames. */
function sharedPrefix(left: string, right: string): number {
  const a = left.split("/");
  const b = right.split("/");
  let same = 0;
  while (same < a.length - 1 && same < b.length - 1 && a[same] === b[same]) same++;
  return same;
}

/** SHA-256 of an empty file; never paired as a rename so deleting one empty file and creating another stay distinct. */
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * What changed between two snapshots. Pairs removed and added files that share the exact same non-empty SHA-256 into a
 * `renamed` entry (same basename first, then closest folder) so pure moves don't show up as delete + add or inflate
 * line counts.
 */
export function diff(before: Snapshot, after: Snapshot): FileChange[] {
  const modified: FileChange[] = [];
  const added: string[] = [];
  const removedBySha = new Map<string, string[]>();
  const removedEmpty: string[] = [];
  for (const file of rawChangedPaths(before, after)) {
    if (!before[file]) added.push(file);
    else if (!after[file]) {
      const sha = before[file]!;
      if (sha === EMPTY_SHA) removedEmpty.push(file);
      else {
        const list = removedBySha.get(sha) ?? [];
        list.push(file);
        removedBySha.set(sha, list);
      }
    } else modified.push({ path: file, change: "modified" });
  }
  const result: FileChange[] = [...modified];
  for (const file of added) {
    const sha = after[file]!;
    const candidates = sha === EMPTY_SHA ? undefined : removedBySha.get(sha);
    if (candidates?.length) {
      const base = path.posix.basename(file);
      let best = 0;
      for (let i = 1; i < candidates.length; i++) {
        const current = candidates[i]!;
        const prev = candidates[best]!;
        const sameBase = Number(path.posix.basename(current) === base) - Number(path.posix.basename(prev) === base);
        if (sameBase > 0 || (sameBase === 0 && sharedPrefix(current, file) > sharedPrefix(prev, file))) best = i;
      }
      const [from] = candidates.splice(best, 1);
      result.push({ path: file, from: from!, change: "renamed" });
    } else result.push({ path: file, change: "added" });
  }
  for (const file of removedEmpty) result.push({ path: file, change: "removed" });
  for (const remaining of removedBySha.values()) for (const file of remaining) result.push({ path: file, change: "removed" });
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

/** Keeps a turn's before and after and returns its id. Kept until the person clears that time's history. */
export async function saveCheckpoint(root: string, before: Snapshot, after: Snapshot): Promise<string> {
  const id = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const stored: Stored = { version: VERSION, createdAt: new Date().toISOString(), before, after };
  await writeAtomic(path.join(folder(root), `${id}.json`), Buffer.from(`${JSON.stringify(stored)}\n`));
  return id;
}

async function readCheckpoint(root: string, id: string): Promise<Stored> {
  if (!/^[a-z0-9]+$/.test(id)) throw new EngineError("invalid_input", `${id} isn't a checkpoint`);
  let stored: Stored;
  try {
    stored = JSON.parse(await readFile(path.join(folder(root), `${id}.json`), "utf8")) as Stored;
  } catch {
    throw new EngineError("not_found", "This turn's files are no longer kept, so it can't be undone or redone.");
  }
  if (stored.version !== VERSION) throw new EngineError("conflict", "This turn's files were kept by another version and are left as they are.");
  return stored;
}

/** The kept object file and byte size for one side of a checkpointed file, or undefined when absent/cleared. */
export async function checkpointObject(root: string, id: string, file: string, side: "before" | "after"): Promise<{ file: string; size: number } | undefined> {
  if (!/^[a-z0-9]+$/.test(id) || (side !== "before" && side !== "after")) return undefined;
  const stored = await readCheckpoint(root, id).catch(() => undefined);
  const sha = stored?.[side]?.[file];
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return undefined;
  const target = objectFile(root, sha);
  const info = await lstat(target).catch(() => undefined);
  return info?.isFile() ? { file: target, size: info.size } : undefined;
}

/** The project's file history: how many turns, how much disk, from when; and what clearing before `before` takes. */
export interface History {
  turns: number;
  bytes: number;
  oldest?: string;
  /** Turns from before `before`, and the bytes clearing them frees: contents no later turn keeps. */
  clearable?: { turns: number; bytes: number };
}

interface Kept {
  id: string;
  createdAt: number;
  bytes: number;
  /** False for checkpoints kept by another format version, which are never cleared. */
  current: boolean;
}

async function sizeOf(file: string): Promise<number> {
  return (await lstat(file).catch(() => undefined))?.size ?? 0;
}

/** Every content kept, with its size (or `0` when `includeSizes` is false). */
async function keptObjects(root: string, includeSizes = true): Promise<Map<string, number>> {
  const objects = path.join(folder(root), "objects");
  const sizes = new Map<string, number>();
  const prefixes = await readdir(objects).catch(() => [] as string[]);
  const listed = await mapConcurrent(prefixes, SCANNING_AT_ONCE, async (prefix) => {
    const names = await readdir(path.join(objects, prefix)).catch(() => [] as string[]);
    return names.map((rest) => ({ sha: prefix + rest, file: path.join(objects, prefix, rest) }));
  });
  const entries = listed.flat();
  if (!includeSizes) {
    for (const entry of entries) sizes.set(entry.sha, 0);
    return sizes;
  }
  await mapConcurrent(entries, SCANNING_AT_ONCE, async ({ sha, file }) => {
    sizes.set(sha, await sizeOf(file));
  });
  return sizes;
}

/** What clearing the turns from before `before` would take: those turns, and the contents only they refer to. */
async function plan(root: string, before: number, includeSizes = true) {
  const names = (await readdir(folder(root)).catch(() => [] as string[])).filter((name) => /^[a-z0-9]+\.json$/.test(name)).sort();
  // Stream through manifests with bounded concurrency and aggregate reachable object hashes directly into one Set,
  // avoiding loading every manifest and per-turn hash Set into memory simultaneously.
  let unreadable = false;
  const used = new Set<string>();
  const turns = await mapConcurrent(names, KEEPING_AT_ONCE, async (name): Promise<Kept> => {
    const id = name.slice(0, -5);
    const file = path.join(folder(root), name);
    const [stored, bytes] = await Promise.all([
      readFile(file, "utf8").then((text) => JSON.parse(text) as Stored, () => undefined),
      includeSizes ? sizeOf(file) : Promise.resolve(0),
    ]);
    const made = Date.parse(stored?.createdAt ?? "") || parseInt(id.slice(0, -6), 36);
    const current = stored?.version === VERSION;
    if (!current) {
      unreadable = true;
    } else if (made >= before) {
      for (const sha of Object.values(stored.before)) used.add(sha);
      for (const sha of Object.values(stored.after)) used.add(sha);
    }
    return { id, createdAt: made, bytes, current };
  });
  const objects = await keptObjects(root, includeSizes);
  // A turn kept by another version, whose contents can't be told, keeps them all: nothing it may need goes.
  const going = turns.filter((turn) => turn.current && turn.createdAt < before);
  const freed = unreadable ? [] : [...objects.keys()].filter((sha) => !used.has(sha));
  return { turns, objects, going, freed };
}

export async function history(root: string, before?: number): Promise<History> {
  const { turns, objects, going, freed } = await plan(root, before ?? 0);
  const bytes = turns.reduce((sum, turn) => sum + turn.bytes, 0) + [...objects.values()].reduce((sum, size) => sum + size, 0);
  const oldest = turns[0] ? new Date(turns[0].createdAt).toISOString() : undefined;
  const clearable = before === undefined ? undefined : { turns: going.length, bytes: going.reduce((sum, turn) => sum + turn.bytes, 0) + freed.reduce((sum, sha) => sum + (objects.get(sha) ?? 0), 0) };
  return { turns: turns.length, bytes, ...(oldest ? { oldest } : {}), ...(clearable ? { clearable } : {}) };
}

/** Deletes object files for `shas` and removes any two-hex prefix buckets left empty. */
async function removeObjects(root: string, shas: Iterable<string>): Promise<void> {
  const resolved = projectKey(root);
  const list = [...shas];
  const cached = knownObjects.get(resolved)?.shas;
  const prefixes = new Set<string>();
  await mapConcurrent(list, KEEPING_AT_ONCE, async (sha) => {
    await rm(objectFile(resolved, sha), { force: true });
    cached?.delete(sha);
    prefixes.add(sha.slice(0, 2));
  });
  const objects = path.join(folder(resolved), "objects");
  await mapConcurrent([...prefixes], KEEPING_AT_ONCE, async (prefix) => {
    await rmdir(path.join(objects, prefix)).catch(() => {});
  });
}

/**
 * Removes objects in `.ohmygame/checkpoints/objects/` that no saved checkpoint (or active turn snapshot in
 * `keepShas`) references. Honors unreadable checkpoints from other versions through `plan(root, 0, false)`.
 */
export async function pruneUnreferencedObjects(root: string, keepShas?: ReadonlySet<string>): Promise<{ removed: number; keptInFlight: number }> {
  const { freed } = await plan(root, 0, false);
  const removable: string[] = [];
  let keptInFlight = 0;
  for (const sha of freed) {
    if (keepShas?.has(sha)) keptInFlight++;
    else removable.push(sha);
  }
  if (removable.length) await removeObjects(root, removable);
  return { removed: removable.length, keptInFlight };
}

/**
 * Clears the turns from before `before`: they can't be undone or redone after. Contents no turn left refers to go
 * too, so this runs only while nothing in the project is taking a snapshot (no agent working there).
 */
export async function clearHistory(root: string, before: number): Promise<{ turns: number; bytes: number }> {
  const resolved = projectKey(root);
  const { objects, going, freed } = await plan(resolved, before);
  let bytes = 0;
  for (const turn of going) {
    await rm(path.join(folder(resolved), `${turn.id}.json`), { force: true });
    bytes += turn.bytes;
  }
  for (const sha of freed) bytes += objects.get(sha) ?? 0;
  if (freed.length) await removeObjects(resolved, freed);
  await withIndexWrite(resolved, async () => {
    await ensureHashIndexLoaded(resolved);
    if (!persistedIndexes.get(resolved)?.unreadable) {
      await rm(hashIndexFile(resolved), { force: true });
    }
    forgetProjectHashes(resolved);
  });
  return { turns: going.length, bytes };
}

export interface ApplyResult {
  /** Files written or removed. */
  changed: string[];
  /** Files edited since, or in the canvas's old folder after it moved: left as they are. */
  kept: string[];
}

/**
 * Undo puts the turn's files back as they were before it; redo puts them as the turn left them. A file that is
 * neither as expected nor already there is a conflict: without `conflicts`, nothing is changed and the error
 * lists them; "keep" leaves them, "overwrite" replaces them.
 */
export async function applyCheckpoint(root: string, id: string, direction: "undo" | "redo", conflicts?: "keep" | "overwrite"): Promise<ApplyResult> {
  const stored = await readCheckpoint(root, id);
  const [from, to] = direction === "undo" ? [stored.after, stored.before] : [stored.before, stored.after];
  const plan: { path: string; target?: string; conflict: boolean }[] = [];
  const kept: string[] = [];
  for (const file of rawChangedPaths(stored.before, stored.after)) {
    const now = await currentHash(root, file);
    if (now === to[file]) continue;
    const info = await lstat(path.join(root, file)).catch(() => undefined);
    plan.push({ path: file, target: to[file], conflict: now !== from[file] || Boolean(info && !info.isFile()) });
  }
  const conflicting = plan.filter((step) => step.conflict).map((step) => step.path);
  if (conflicting.length && !conflicts)
    throw new EngineError("conflict", `${conflicting.length === 1 ? "This file was" : "These files were"} changed after the turn: ${conflicting.join(", ")}. Keep ${conflicting.length === 1 ? "it" : "them"} (--conflicts keep) or overwrite (--conflicts overwrite).`);
  const changed: string[] = [];
  for (const step of plan) {
    const file = path.join(root, step.path);
    if (step.conflict && conflicts === "keep") {
      kept.push(step.path);
      continue;
    }
    // A folder in the file's place is never removed.
    if ((await lstat(file).catch(() => undefined))?.isDirectory()) {
      kept.push(step.path);
      continue;
    }
    if (step.target === undefined) await rm(file, { force: true });
    else await writeAtomic(file, await readFile(objectFile(root, step.target)));
    known.delete(path.join(projectKey(root), step.path));
    changed.push(step.path);
  }
  return { changed, kept };
}

/** Larger than this on either side, a file's change is told in bytes only. */
const MAX_DIFF_BYTES = 1024 * 1024;
/** Lines of a file's comparison given at most; the counts are of all of them. */
const MAX_DIFF_LINES = 2_000;

export interface FileDiff extends FileChange {
  added: number;
  removed: number;
  /** Absent for a binary or large file. */
  hunks?: DiffHunk[];
  /** Not text: only the sizes are given. */
  binary?: true;
  /** Over 1 MB on a side: only the sizes are given. */
  large?: true;
  /** More lines changed than are given. */
  clipped?: true;
  /** Sizes in bytes; a side the file wasn't on has none. */
  bytes: { before?: number; after?: number };
}

const decoder = new TextDecoder("utf-8", { fatal: true });
function asText(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Line count of valid UTF-8 text bytes (matching `splitLines().length` without splitting or diffing), or undefined for binary/non-UTF-8 bytes. */
export function countTextLines(bytes: Buffer): number | undefined {
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  try {
    decoder.decode(bytes);
  } catch {
    return undefined;
  }
  if (bytes.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) newlines++;
  }
  return bytes[bytes.length - 1] === 0x0a ? newlines : newlines + 1;
}

/** A file's change line by line, from its bytes before and after (none on a side it wasn't on): sizes only when large or not text. */
export function compareBytes(change: FileChange, before: Buffer | undefined, after: Buffer | undefined, options?: { countsOnly?: boolean }): FileDiff {
  const bytes = { ...(before ? { before: before.length } : {}), ...(after ? { after: after.length } : {}) };
  if ((before?.length ?? 0) > MAX_DIFF_BYTES || (after?.length ?? 0) > MAX_DIFF_BYTES) return { ...change, added: 0, removed: 0, large: true, bytes };
  if (options?.countsOnly) {
    if (!before || !after) {
      const single = after ?? before;
      const lines = single ? countTextLines(single) : 0;
      if (lines === undefined) return { ...change, added: 0, removed: 0, binary: true, bytes };
      return { ...change, added: after ? lines : 0, removed: before ? lines : 0, bytes };
    }
    const [beforeText, afterText] = [asText(before), asText(after)];
    if (beforeText === undefined || afterText === undefined) return { ...change, added: 0, removed: 0, binary: true, bytes };
    return { ...change, ...countDiffLines(beforeText, afterText), bytes };
  }
  const [beforeText, afterText] = [before ? asText(before) : "", after ? asText(after) : ""];
  if (beforeText === undefined || afterText === undefined) return { ...change, added: 0, removed: 0, binary: true, bytes };
  const all = lineDiff(beforeText, afterText);
  let given = 0;
  const hunks = all
    .map((hunk) => {
      const shown = hunk.slice(0, Math.max(0, MAX_DIFF_LINES - given));
      given += hunk.length;
      return shown;
    })
    .filter((hunk) => hunk.length);
  return { ...change, ...countLines(all), hunks, ...(given > MAX_DIFF_LINES ? { clipped: true as const } : {}), bytes };
}

/** What a turn did to each file it changed (or to `only`), line by line for text, from the contents kept for it. */
export async function checkpointDiff(
  root: string,
  id: string,
  only?: { path: string; recordedChange?: ChangeKind },
  options?: { countsOnly?: boolean },
): Promise<FileDiff[]> {
  const stored = await readCheckpoint(root, id);
  let changes: FileChange[];
  // compat: since 0.0.0-beta.6, remove from 0.0.0-beta.8 and 2027-01-10. Older chat rows show each side of a rename separately.
  if (only?.recordedChange === "added" || only?.recordedChange === "removed") {
    const before = stored.before[only.path];
    const after = stored.after[only.path];
    changes = before === after ? [] : [{ path: only.path, change: !before ? "added" : !after ? "removed" : "modified" }];
  } else {
    changes = diff(stored.before, stored.after).filter((change) => !only || change.path === only.path);
  }
  if (only && !changes.length) throw new EngineError("not_found", `This turn didn't change ${only.path}.`);
  const statSize = async (sha: string | undefined) => (sha ? (await lstat(objectFile(root, sha)).catch(() => undefined))?.size : undefined);
  const read = async (sha: string | undefined) => (sha ? await readFile(objectFile(root, sha)) : undefined);
  return mapConcurrent(changes, SCANNING_AT_ONCE, async (change): Promise<FileDiff> => {
    if (change.change === "renamed") {
      const size = await statSize(stored.after[change.path]);
      return { ...change, added: 0, removed: 0, bytes: size !== undefined ? { before: size, after: size } : {} };
    }
    const beforeSha = stored.before[change.path];
    const afterSha = stored.after[change.path];
    // Stat before reading so large media/binary artifacts (>1 MB) never load into RAM just to return `{ large: true }`.
    const [beforeSize, afterSize] = await Promise.all([statSize(beforeSha), statSize(afterSha)]);
    if ((beforeSize ?? 0) > MAX_DIFF_BYTES || (afterSize ?? 0) > MAX_DIFF_BYTES) {
      const bytes = { ...(beforeSize !== undefined ? { before: beforeSize } : {}), ...(afterSize !== undefined ? { after: afterSize } : {}) };
      return { ...change, added: 0, removed: 0, large: true, bytes };
    }
    const [before, after] = await Promise.all([read(beforeSha), read(afterSha)]);
    return compareBytes(change, before, after, options);
  });
}
