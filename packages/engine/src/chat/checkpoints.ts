// What a chat turn changed in the project, so it can be taken back (`omg chat undo`) and put again (`omg chat redo`).
// Before each turn the engine notes every project file's content (as `omg project files` lists them: not .git,
// node_modules, dist, .vite or .ohmygame), the canvas's (.ohmygame/canvas), the media it shows (.ohmygame/media),
// their record (.ohmygame/assets.json) and the pictures sent in chats (.ohmygame/chats/<id>/files), and again after it; contents are kept once each, by their SHA-256, in
// .ohmygame/checkpoints/objects/ (large ones as clones, where the disk can make them), and a turn's two lists in
// .ohmygame/checkpoints/<id>.json. Undoing puts back what the turn changed, but only files still as the turn left
// them: one edited since is a conflict, and the person chooses to keep it or overwrite it. OhMyGame keeps a git-like
// store of about 4,000 lines for this; this is the part people use.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { countLines, type DiffHunk, lineDiff } from "../core/line-diff.ts";
import { replaceFile } from "../core/stored.ts";
import { filesUnder, MEDIA_FOLDER, type ProjectFile, projectFiles } from "../project/contents.ts";
import { gitIgnored } from "../project/git.ts";
import { ASSETS_FILE, CANVAS_FOLDER } from "../canvas/store.ts";
import { CHATS_FOLDER } from "./store.ts";

export const CHECKPOINTS_FOLDER = path.join(".ohmygame", "checkpoints");
/** Larger files aren't kept, so a turn's change to one can't be undone. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const VERSION = 1;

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

/** Hashes already worked out, by file: a file whose size and time haven't changed isn't read again. */
const known = new Map<string, { size: number; mtimeMs: number; sha: string }>();
const MAX_KNOWN_HASHES = 20_000;

/** Drops cached file hashes for `root` (called when a project is released or its file history is cleared). */
export function forgetProjectHashes(root: string): void {
  const prefix = `${root}${path.sep}`;
  for (const file of known.keys()) {
    if (file === root || file.startsWith(prefix)) known.delete(file);
  }
}

const folder = (root: string) => path.join(root, CHECKPOINTS_FOLDER);
const objectFile = (root: string, sha: string) => path.join(folder(root), "objects", sha.slice(0, 2), sha.slice(2));

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

/** The file's hash, or undefined when it isn't a file (gone, a folder, a link). */
async function currentHash(root: string, relative: string): Promise<string | undefined> {
  const file = path.join(root, relative);
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile()) {
    known.delete(file);
    return undefined;
  }
  const cached = known.get(file);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    known.delete(file);
    known.set(file, cached);
    return cached.sha;
  }
  const sha = await hashFile(file);
  known.delete(file);
  known.set(file, { size: info.size, mtimeMs: info.mtimeMs, sha });
  while (known.size > MAX_KNOWN_HASHES) {
    const oldest = known.keys().next().value;
    if (!oldest) break;
    known.delete(oldest);
  }
  return sha;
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

async function keep(file: string, source: string, size: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    if (!(size >= CLONE_FROM_BYTES && (await clone(source, temporary)))) await copyFile(source, temporary);
    await replaceFile(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** The pictures and files sent with chats' messages (`.ohmygame/chats/<id>/files/`), not the chats' records. */
async function chatFiles(root: string): Promise<ProjectFile[]> {
  const chats = await readdir(path.join(root, CHATS_FOLDER), { withFileTypes: true }).catch(() => []);
  const lists = await Promise.all(chats.filter((entry) => entry.isDirectory()).map((entry) => filesUnder(root, [...CHATS_FOLDER.split(path.sep), entry.name, "files"].join("/"))));
  return lists.flat();
}

/** The asset registry, when the project has one. */
async function assetsRecord(root: string): Promise<ProjectFile[]> {
  const info = await lstat(path.join(root, ASSETS_FILE)).catch(() => undefined);
  return info?.isFile() ? [{ path: ASSETS_FILE.split(path.sep).join("/"), size: info.size, modifiedAt: info.mtime.toISOString() }] : [];
}

/**
 * Notes the project's files, the canvas's, its media and their record, and the files sent in chats, and keeps any
 * content not kept yet: undoing a turn undoes its canvas edits too, and puts back a picture it deleted, with the record
 * the canvas shows it by, or one the person sent.
 */
export async function snapshot(root: string, ignore?: ReadonlySet<string>): Promise<SnapshotResult> {
  const skipped = await gitIgnored(root);
  // Every file, not the first MAX_FILES a list shows: a change past them would have no undo.
  const files = [...(await projectFiles(root, Infinity, skipped ? { skipPaths: skipped } : undefined)).files, ...(await filesUnder(root, CANVAS_FOLDER.split(path.sep).join("/"))), ...(await filesUnder(root, MEDIA_FOLDER)), ...(await assetsRecord(root)), ...(await chatFiles(root))];
  const result: Snapshot = {};
  const missing = new Map<string, { source: string; size: number }>();
  for (const file of files) {
    if (ignore?.has(file.path) || file.size > MAX_FILE_BYTES) continue;
    const sha = await currentHash(root, file.path).catch(() => undefined);
    if (!sha) continue;
    if (!missing.has(sha) && !(await lstat(objectFile(root, sha)).catch(() => undefined))) missing.set(sha, { source: path.join(root, file.path), size: file.size });
    result[file.path] = sha;
  }
  const queue = [...missing];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await keep(objectFile(root, next[0]), next[1].source, next[1].size);
  };
  await Promise.all(Array.from({ length: KEEPING_AT_ONCE }, worker));
  return { files: result, created: missing.size };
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
  /** Contents it refers to; undefined for one another version kept, which is never cleared. */
  objects?: Set<string>;
}

async function sizeOf(file: string): Promise<number> {
  return (await lstat(file).catch(() => undefined))?.size ?? 0;
}

/** The turns kept, oldest first, with the time each was made (from its id when its file can't be read). */
async function keptTurns(root: string): Promise<Kept[]> {
  const names = (await readdir(folder(root)).catch(() => [] as string[])).filter((name) => /^[a-z0-9]+\.json$/.test(name)).sort();
  return Promise.all(
    names.map(async (name): Promise<Kept> => {
      const id = name.slice(0, -5);
      const file = path.join(folder(root), name);
      const stored = await readFile(file, "utf8").then((text) => JSON.parse(text) as Stored, () => undefined);
      const made = Date.parse(stored?.createdAt ?? "") || parseInt(id.slice(0, -6), 36);
      const current = stored?.version === VERSION;
      return { id, createdAt: made, bytes: await sizeOf(file), ...(current ? { objects: new Set([...Object.values(stored.before), ...Object.values(stored.after)]) } : {}) };
    }),
  );
}

/** Every content kept, with its size. */
async function keptObjects(root: string): Promise<Map<string, number>> {
  const objects = path.join(folder(root), "objects");
  const sizes = new Map<string, number>();
  for (const prefix of await readdir(objects).catch(() => [] as string[]))
    for (const rest of await readdir(path.join(objects, prefix)).catch(() => [] as string[])) sizes.set(prefix + rest, await sizeOf(path.join(objects, prefix, rest)));
  return sizes;
}

/** What clearing the turns from before `before` would take: those turns, and the contents only they refer to. */
async function plan(root: string, before: number) {
  const turns = await keptTurns(root);
  const objects = await keptObjects(root);
  // A turn kept by another version, whose contents can't be told, keeps them all: nothing it may need goes.
  const unreadable = turns.some((turn) => !turn.objects);
  const going = turns.filter((turn) => turn.objects && turn.createdAt < before);
  const used = new Set(turns.filter((turn) => !going.includes(turn)).flatMap((turn) => [...(turn.objects ?? [])]));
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
  const prefixes = new Set<string>();
  for (const sha of shas) {
    await rm(objectFile(root, sha), { force: true });
    prefixes.add(sha.slice(0, 2));
  }
  const objects = path.join(folder(root), "objects");
  for (const prefix of prefixes) await rmdir(path.join(objects, prefix)).catch(() => {});
}

/**
 * Removes objects in `.ohmygame/checkpoints/objects/` that no saved checkpoint (or active turn snapshot in
 * `keepShas`) references. Honors unreadable checkpoints from other versions through `plan(root, 0)`.
 */
export async function pruneUnreferencedObjects(root: string, keepShas?: ReadonlySet<string>): Promise<{ removed: number; keptInFlight: number }> {
  const { freed } = await plan(root, 0);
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
  const { objects, going, freed } = await plan(root, before);
  let bytes = 0;
  for (const turn of going) {
    await rm(path.join(folder(root), `${turn.id}.json`), { force: true });
    bytes += turn.bytes;
  }
  for (const sha of freed) bytes += objects.get(sha) ?? 0;
  if (freed.length) await removeObjects(root, freed);
  forgetProjectHashes(root);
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

/** A file's change line by line, from its bytes before and after (none on a side it wasn't on): sizes only when large or not text. */
export function compareBytes(change: FileChange, before: Buffer | undefined, after: Buffer | undefined): FileDiff {
  const bytes = { ...(before ? { before: before.length } : {}), ...(after ? { after: after.length } : {}) };
  if ((before?.length ?? 0) > MAX_DIFF_BYTES || (after?.length ?? 0) > MAX_DIFF_BYTES) return { ...change, added: 0, removed: 0, large: true, bytes };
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
export async function checkpointDiff(root: string, id: string, only?: { path: string; recordedChange?: ChangeKind }): Promise<FileDiff[]> {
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
  const read = async (sha: string | undefined) => (sha ? await readFile(objectFile(root, sha)) : undefined);
  const result: FileDiff[] = [];
  for (const change of changes) {
    if (change.change === "renamed") {
      const sha = stored.after[change.path];
      const size = sha ? (await lstat(objectFile(root, sha)).catch(() => undefined))?.size : undefined;
      result.push({ ...change, added: 0, removed: 0, bytes: size !== undefined ? { before: size, after: size } : {} });
      continue;
    }
    const [before, after] = await Promise.all([read(stored.before[change.path]), read(stored.after[change.path])]);
    result.push(compareBytes(change, before, after));
  }
  return result;
}
