// Writing the canvas's files in .ohmygame/canvas: index.json, boards/<id>.json, and tables/<id>.json;
// the asset registry .ohmygame/assets.json and a record per generation in .ohmygame/jobs/.
// Each file is written beside and renamed into place; one change at a time per project, in this engine.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { mapConcurrent } from "../core/files.ts";
import { isProcessAlive } from "../core/process.ts";
import { keyedLock, writeStoredAsync } from "../core/stored.ts";
import type { CanvasTable, ChatErrorDiagnostics, JobState } from "@omg/protocol";
import { assetKind } from "../project/contents.ts";
import { defaults, mergePatch, nextPlace, sourceIds, type Board, type Json } from "./edit.ts";
import { isTable } from "./table.ts";

const ID = /^[a-zA-Z0-9_-]{1,120}$/;

export interface CanvasIndex {
  version: 1;
  boards: { id: string; name: string }[];
  tables?: { id: string; title: string }[];
  [key: string]: unknown;
}

export interface Asset {
  name: string;
  /** Project-relative, with `/`. */
  path: string;
  prompt?: string;
  origin?: "generated" | "uploaded" | "workspace" | "builtin" | "unknown";
  [key: string]: unknown;
}

/** Read-only lookup of an engine job's live status (`undefined` when unknown or pruned). */
export type JobStatusLookup = (id: string) => JobState["status"] | undefined;

/** Context used to reconcile orphaned `"running"` / `"queued"` canvas job files against live engine state. */
export interface JobReconcileContext {
  home?: string;
  jobStatus?: JobStatusLookup;
}

/** Whether a persisted canvas job status represents an in-flight generation. */
export const isActiveJobStatus = (status: unknown): boolean => status === "running" || status === "queued";

/** Deterministic opaque tag identifying an engine home without leaking filesystem paths into project files. */
export function engineHomeTag(home: string): string {
  let canonical = path.resolve(home);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Home folder may not exist yet in unit tests.
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

/** A generation as the app records it: what the canvas shows as running, failed or a node's versions. */
export interface JobRecord {
  id: string;
  /** The engine job id (`CallContext.jobId`) so frontends can cancel a running generation. */
  jobId?: string;
  /** PID of the engine process that started this run, used to detect orphaned records after crashes or restarts. */
  pid?: number;
  /** Opaque hash of the owning engine home, distinguishing same-home restarts from live sibling homes even on PID reuse. */
  engine?: string;
  toolId: string;
  createdAt: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  title: string;
  context: { boardId: string; nodeId: string; projectId?: string };
  model?: { provider: string; id: string };
  upstream?: Record<string, string>;
  run?: { files: { assetId: string; path: string }[] };
  error?: string;
  errorCode?: string;
  errorMeta?: ChatErrorDiagnostics["meta"];
  by?: "agent";
}

/** Runs `work` once the project's earlier canvas changes are done. */
export const withCanvasLock = keyedLock();

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new EngineError("conflict", `${file} can't be read (${cause instanceof SyntaxError ? "not valid JSON" : (cause as Error).message}); fix or remove it first.`);
  }
}

/** Writes beside and renames into place; refuses to write through a link. */
async function writeJson(file: string, value: unknown): Promise<void> {
  if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) throw new EngineError("conflict", `${file} is a link; the canvas doesn't write through links.`);
  await writeStoredAsync(file, value);
}

/** Where a project's canvas is: OhMyGame's, beside its other files in .ohmygame, apart from the game's. */
export const CANVAS_FOLDER = path.join(".ohmygame", "canvas");

const indexFile = (root: string) => path.join(root, CANVAS_FOLDER, "index.json");
const boardFile = (root: string, id: string) => path.join(root, CANVAS_FOLDER, "boards", `${id}.json`);
/** The asset registry: the project's media the canvas knows, by id. */
export const ASSETS_FILE = path.join(".ohmygame", "assets.json");
const assetsFile = (root: string) => path.join(root, ASSETS_FILE);
const jobsFolder = (root: string) => path.join(path.resolve(root), ".ohmygame", "jobs");

export async function readIndex(root: string): Promise<CanvasIndex | undefined> {
  const value = (await readJson(indexFile(root))) as CanvasIndex | undefined;
  if (value === undefined) return undefined;
  if (value.version !== 1 || !Array.isArray(value.boards)) throw new EngineError("conflict", ".ohmygame/canvas/index.json isn't a canvas index this version knows.");
  return value;
}

/** Creates `.ohmygame/canvas` with a single empty board named `boardName` when no index exists yet. */
async function createInitialIndex(root: string, boardName = "Untitled"): Promise<{ board: string; index: CanvasIndex }> {
  if (await lstat(path.join(root, CANVAS_FOLDER)).catch(() => undefined))
    throw new EngineError("conflict", "The canvas folder has no index.json. Restore it before changing the canvas.");
  const id = randomUUID();
  await writeJson(boardFile(root, id), emptyBoard(id));
  const index: CanvasIndex = { version: 1, boards: [{ id, name: boardName }] };
  await writeJson(indexFile(root), index);
  return { board: id, index };
}

/** The canvas's index, making the canvas with one empty board when there is none. */
export async function ensureIndex(root: string): Promise<CanvasIndex> {
  return (await readIndex(root)) ?? (await createInitialIndex(root)).index;
}

const emptyBoard = (id: string): Board => ({ id, version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] });

/** The most boards a canvas holds, as OhMyGame's. */
export const MAX_BOARDS = 100;

export type BoardChange = { add: string } | { board: string; rename: string } | { board: string; move: "up" | "down" } | { board: string; remove: true };

/**
 * Adds, renames, moves or removes a board as OhMyGame's app does: an empty name is "Untitled", there are at most
 * MAX_BOARDS and always one, and a removed board's documents, tables and files stay. Call inside the canvas lock.
 * On a project with no canvas yet, `add` creates that single named board (not an extra "Untitled" board), while
 * rename/move/remove fail with `not_found` without creating an empty canvas.
 * Returns the board changed (or added) and the index after.
 */
export async function changeBoards(root: string, change: BoardChange): Promise<{ board: string; index: CanvasIndex }> {
  const name = (value: string) => value.trim() || "Untitled";
  const index = await readIndex(root);
  if ("add" in change) {
    if (!index) return createInitialIndex(root, name(change.add));
    if (index.boards.length >= MAX_BOARDS) throw new EngineError("invalid_input", `The canvas holds up to ${MAX_BOARDS} boards.`);
    const id = randomUUID();
    await writeJson(boardFile(root, id), emptyBoard(id));
    index.boards.push({ id, name: name(change.add) });
    await writeJson(indexFile(root), index);
    return { board: id, index };
  }
  if (!index) throw new EngineError("not_found", "This project has no canvas yet.", { next: "omg canvas edit" });
  const id = chooseBoard(index, change.board);
  const position = index.boards.findIndex((board) => board.id === id);
  if ("rename" in change) index.boards[position]!.name = name(change.rename);
  else if ("move" in change) {
    const target = Math.max(0, Math.min(index.boards.length - 1, position + (change.move === "up" ? -1 : 1)));
    [index.boards[position], index.boards[target]] = [index.boards[target]!, index.boards[position]!];
  } else {
    if (index.boards.length === 1) throw new EngineError("invalid_input", "The canvas keeps at least one board.");
    index.boards.splice(position, 1);
  }
  await writeJson(indexFile(root), index);
  if ("remove" in change) {
    await rm(boardFile(root, id), { force: true });
  }
  return { board: id, index };
}

/** The board `id`, or the first; the error names the boards there are. */
export function chooseBoard(index: CanvasIndex, id?: string): string {
  const chosen = id ?? index.boards[0]?.id;
  if (!chosen || !index.boards.some((board) => board.id === chosen)) throw new EngineError("not_found", `The canvas has no board ${id}; its boards: ${index.boards.map((board) => board.id).join(", ") || "none"}.`, { next: "omg canvas read" });
  return chosen;
}

export async function readBoard(root: string, id: string): Promise<Board> {
  if (!ID.test(id)) throw new EngineError("invalid_input", `Board id ${id} isn't a file name`);
  const value = (await readJson(boardFile(root, id))) as Board | undefined;
  if (value === undefined) return { id, version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] };
  if (typeof value !== "object" || !Array.isArray(value.nodes)) throw new EngineError("conflict", `.ohmygame/canvas/boards/${id}.json isn't a board.`);
  if (value.version !== 2) throw new EngineError("conflict", `.ohmygame/canvas/boards/${id}.json is from another version of OhMyGame, so it was left as it is.`);
  return { ...value, edges: Array.isArray(value.edges) ? value.edges : [] };
}

export const writeBoard = (root: string, id: string, board: Board) => writeJson(boardFile(root, id), { ...board, id });

/** Puts `entries`' titles in the index list `tables`: replacing a listed one's, adding the rest. */
function withTableTitles(index: CanvasIndex, entries: { id: string; title?: string }[]): CanvasIndex {
  const titled = entries.filter((entry) => entry.title !== undefined);
  if (!titled.length) return index;
  const listed = (index.tables ?? []).map((entry) => ({ ...entry }));
  for (const { id, title } of titled) {
    const found = listed.find((entry) => entry.id === id);
    if (found) found.title = title!;
    else listed.push({ id, title: title! });
  }
  return { ...index, tables: listed };
}

/** Writes tables' files and records their titles in the index. */
export async function writeTables(root: string, index: CanvasIndex, tables: CanvasTable[] = []): Promise<void> {
  for (const table of tables) await writeJson(tableFile(root, table.id), table);
  const next = withTableTitles(index, tables);
  if (next !== index) await writeJson(indexFile(root), next);
}

/** Restores `.ohmygame/canvas/index.json` (used for best-effort rollback when a multi-file edit write fails). */
export const writeIndex = (root: string, index: CanvasIndex) => writeJson(indexFile(root), index);

/** Writes `.ohmygame/assets.json` whole (used for staged atomic asset commits and rollback). */
export const writeAssets = (root: string, assets: Record<string, Asset>) => writeJson(assetsFile(root), { version: 2, assets });

/** Removes a table file (used for best-effort rollback when a multi-file edit write fails). */
export const removeTableFile = (root: string, id: string) => rm(tableFile(root, id), { force: true });

const tableFile = (root: string, id: string) => path.join(root, CANVAS_FOLDER, "tables", `${id}.json`);

/** The table `id`, undefined when there's no file; a file that isn't a table is an error that names it. */
export async function readTable(root: string, id: string): Promise<CanvasTable | undefined> {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return undefined;
  const value = await readJson(tableFile(root, id));
  if (value === undefined) return undefined;
  if (!isTable(value) || value.id !== id) throw new EngineError("conflict", `.ohmygame/canvas/tables/${id}.json isn't a table this version knows.`);
  return value;
}

export async function readAssets(root: string): Promise<Record<string, Asset>> {
  const value = (await readJson(assetsFile(root))) as { version?: number; assets?: Record<string, Asset> } | undefined;
  if (value === undefined) return {};
  if (value.version === 2 && typeof value.assets === "object" && value.assets) return value.assets;
  throw new EngineError("conflict", ".ohmygame/assets.json is from another version of OhMyGame or damaged, so it was left as it is.");
}

function upsertAsset(assets: Record<string, Asset>, asset: Asset): string {
  const known = Object.entries(assets).find(([, recorded]) => recorded.path === asset.path);
  const id = known?.[0] ?? randomUUID();
  if (known) {
    const origin = known[1].origin && known[1].origin !== "unknown" && asset.origin === "workspace" ? known[1].origin : (asset.origin ?? known[1].origin);
    assets[id] = { ...known[1], ...asset, name: known[1].name, ...(origin ? { origin } : {}) };
  } else {
    assets[id] = { ...asset, name: [...asset.name].slice(0, 200).join("") };
  }
  return id;
}

/** Records multiple project files (project-relative) in a single `.ohmygame/assets.json` read/write and returns their ids in order. */
export async function registerAssets(root: string, items: readonly Asset[]): Promise<string[]> {
  if (!items.length) return [];
  const assets = await readAssets(root);
  const ids = items.map((asset) => upsertAsset(assets, asset));
  await writeJson(assetsFile(root), { version: 2, assets });
  return ids;
}

/** Records a project file (project-relative) and returns its id; a file already recorded keeps its id, name, and non-generic provenance. */
export async function registerAsset(root: string, asset: Asset): Promise<string> {
  return (await registerAssets(root, [asset]))[0]!;
}

/** Records of `from` (a file, or a folder and what's in it; project-relative) follow it to `to`, so the canvas still finds them. Returns true when any asset record or board node changed. */
export async function moveAssets(root: string, from: string, to: string): Promise<boolean> {
  return withCanvasLock(root, async () => {
    let changed = false;
    // A record this version can't read is left as it is.
    const assets = await readAssets(root).catch(() => undefined);
    if (assets) {
      let moved = false;
      for (const asset of Object.values(assets)) {
        if (asset.path !== from && !asset.path.startsWith(`${from}/`)) continue;
        asset.path = to + asset.path.slice(from.length);
        moved = true;
      }
      if (moved) {
        await writeJson(assetsFile(root), { version: 2, assets });
        changed = true;
      }
    }
    // Document and file nodes pointing to the moved path (or inside a moved folder) follow it across boards.
    const index = await readIndex(root).catch(() => undefined);
    if (!index) return changed;
    const boards = await mapConcurrent(index.boards, IO_CONCURRENCY, async (entry) => ({
      id: entry.id,
      board: await readBoard(root, entry.id).catch(() => undefined),
    }));
    for (const { id, board } of boards) {
      if (!board) continue;
      let boardMoved = false;
      for (const node of board.nodes) {
        if (node.type !== "document" && node.type !== "file") continue;
        const current = typeof node.data?.path === "string" ? node.data.path : undefined;
        if (!current || (current !== from && !current.startsWith(`${from}/`))) continue;
        node.data = { ...node.data, path: to + current.slice(from.length) };
        if (node.type === "document" && current === from && node.title !== undefined) delete node.title;
        boardMoved = true;
      }
      if (boardMoved) {
        await writeBoard(root, id, board);
        changed = true;
      }
    }
    return changed;
  });
}

/** Bound concurrent filesystem probes/reads on large canvas boards without hitting OS descriptor limits. */
export const IO_CONCURRENCY = 16;

const MAX_CACHED_JOBS = 2_000;

interface CachedJob {
  folder: string;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  value: Record<string, unknown>;
}

/** Bounded LRU cache for parsed `.ohmygame/jobs/*.json` files keyed by path and file metadata. */
const jobCache = new Map<string, CachedJob>();
const folderJobFiles = new Map<string, Set<string>>();

function evictJobCacheEntry(file: string): void {
  const existing = jobCache.get(file);
  if (!existing) return;
  jobCache.delete(file);
  const group = folderJobFiles.get(existing.folder);
  if (group) {
    group.delete(file);
    if (!group.size) folderJobFiles.delete(existing.folder);
  }
}

function storeJobCacheEntry(file: string, entry: CachedJob): void {
  if (jobCache.has(file)) evictJobCacheEntry(file);
  jobCache.set(file, entry);
  let group = folderJobFiles.get(entry.folder);
  if (!group) {
    group = new Set();
    folderJobFiles.set(entry.folder, group);
  }
  group.add(file);
  while (jobCache.size > MAX_CACHED_JOBS) {
    const oldest = jobCache.keys().next().value;
    if (oldest === undefined) break;
    evictJobCacheEntry(oldest);
  }
}

/** Drops cached `.ohmygame/jobs/*.json` records for `root` (e.g. when a project is renamed or released). */
export function clearJobCache(root: string): void {
  const folder = jobsFolder(root);
  const group = folderJobFiles.get(folder);
  if (!group) return;
  for (const file of group) evictJobCacheEntry(file);
}

/** Canvas job record IDs currently executing between `startRun` and `finishRun` in this process. */
const activeCanvasRuns = new Set<string>();
const INTERRUPTED_ERROR = "Generation was interrupted before it finished.";
/** Upper bound before a foreign-home PID-bearing running record is treated as PID-reused orphan (12 hours). */
const FOREIGN_PID_MAX_AGE_MS = 12 * 60 * 60_000;

/** Validates that a raw parsed `.ohmygame/jobs/*.json` object matches this version's record shape before rewriting it. */
function isKnownJobRecord(record: Record<string, unknown>): boolean {
  if (record.version !== undefined && record.version !== 1) return false;
  if (typeof record.id !== "string" || !record.id) return false;
  if (typeof record.createdAt !== "string" || !record.createdAt) return false;
  const ctx = record.context;
  if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) return false;
  const { boardId, nodeId } = ctx as Record<string, unknown>;
  return typeof boardId === "string" && boardId.length > 0 && typeof nodeId === "string" && nodeId.length > 0;
}

/**
 * Determines whether a persisted `"running"` / `"queued"` job record is orphaned and what terminal status it should
 * transition to. Returns `undefined` when the run is genuinely active (or owned by another live engine process).
 */
function staleJobOutcome(
  record: Record<string, unknown>,
  ctx?: JobReconcileContext,
): { status: "cancelled" | "failed"; error: string } | undefined {
  if (!isActiveJobStatus(record.status)) return undefined;
  const id = typeof record.id === "string" ? record.id : undefined;
  if (id && activeCanvasRuns.has(id)) return undefined;
  const jobId = typeof record.jobId === "string" && record.jobId ? record.jobId : undefined;
  const liveStatus = jobId ? ctx?.jobStatus?.(jobId) : undefined;
  if (liveStatus === "running") return undefined;
  if (liveStatus === "cancelled") return { status: "cancelled", error: "Cancelled" };
  if (liveStatus === "failed" || liveStatus === "succeeded") return { status: "failed", error: INTERRUPTED_ERROR };
  const ourTag = ctx?.home ? engineHomeTag(ctx.home) : undefined;
  const recordTag = typeof record.engine === "string" && record.engine ? record.engine : undefined;
  // Same engine home: `engine.lock` allows at most one engine per home, so any unowned record is orphaned even on PID reuse.
  if (recordTag && ourTag && recordTag === ourTag) return { status: "failed", error: INTERRUPTED_ERROR };
  const pid = typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : undefined;
  if (pid !== undefined) {
    if (pid === process.pid || !isProcessAlive(pid)) return { status: "failed", error: INTERRUPTED_ERROR };
    const createdAt = typeof record.createdAt === "string" ? Date.parse(record.createdAt) : NaN;
    if (Number.isFinite(createdAt) && Date.now() - createdAt > FOREIGN_PID_MAX_AGE_MS) {
      return { status: "failed", error: INTERRUPTED_ERROR };
    }
    return undefined;
  }
  // Older engine records with a `jobId` but no `pid`/`engine` are orphaned once the engine no longer reports them running.
  if (jobId && ctx?.jobStatus) return { status: "failed", error: INTERRUPTED_ERROR };
  return undefined;
}

interface JobFileEntry {
  file: string;
  value: Record<string, unknown>;
}

async function readJobFiles(root: string): Promise<JobFileEntry[]> {
  const folder = jobsFolder(root);
  const names = await readdir(folder).catch(() => undefined);
  if (!names) {
    clearJobCache(root);
    return [];
  }
  const files = names.filter((name) => name.endsWith(".json")).map((name) => path.join(folder, name));
  const present = new Set(files);
  const tracked = folderJobFiles.get(folder);
  if (tracked) {
    for (const file of tracked) {
      if (!present.has(file)) evictJobCacheEntry(file);
    }
  }
  if (!files.length) return [];
  const entries = await mapConcurrent(files, IO_CONCURRENCY, async (file): Promise<JobFileEntry | undefined> => {
    const info = await stat(file, { bigint: true }).catch(() => undefined);
    if (!info?.isFile()) {
      evictJobCacheEntry(file);
      return undefined;
    }
    const cached = jobCache.get(file);
    if (cached && cached.size === info.size && cached.mtimeNs === info.mtimeNs && cached.ctimeNs === info.ctimeNs && cached.ino === info.ino) {
      // Refresh LRU position.
      jobCache.delete(file);
      jobCache.set(file, cached);
      return { file, value: cached.value };
    }
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) {
      evictJobCacheEntry(file);
      return undefined;
    }
    let value: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
    } catch {
      value = undefined;
    }
    if (value === undefined) {
      evictJobCacheEntry(file);
      return undefined;
    }
    storeJobCacheEntry(file, { folder, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, ino: info.ino, value });
    return { file, value };
  });
  return entries.filter((entry): entry is JobFileEntry => entry !== undefined);
}

/** Reconciles orphaned `"running"` / `"queued"` files in place; caller must already hold `withCanvasLock(root)`. */
async function reconcileStaleEntriesLocked(entries: JobFileEntry[], ctx?: JobReconcileContext): Promise<Record<string, unknown>[]> {
  const reconciled = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (!staleJobOutcome(entry.value, ctx)) continue;
    // Re-read under the canvas lock so we never overwrite a record that just started or finished concurrently.
    const raw = await readFile(entry.file, "utf8").catch(() => undefined);
    if (raw === undefined) continue;
    let fresh: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      fresh = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const outcome = staleJobOutcome(fresh, ctx);
    if (!outcome) {
      reconciled.set(entry.file, fresh);
      continue;
    }
    const updated: Record<string, unknown> = {
      ...fresh,
      status: outcome.status,
      ...(typeof fresh.error === "string" && fresh.error ? {} : { error: outcome.error }),
    };
    // Per docs/compatibility.md: never overwrite malformed or newer-version files on disk.
    if (isKnownJobRecord(fresh)) {
      try {
        await writeJson(entry.file, updated);
      } catch {
        // Read-only filesystem or symlink: still return the reconciled view in memory without failing reads.
      } finally {
        evictJobCacheEntry(entry.file);
      }
    }
    reconciled.set(entry.file, updated);
  }
  return entries.map((entry) => reconciled.get(entry.file) ?? entry.value);
}

function toSortedJobs(records: Record<string, unknown>[]): JobRecord[] {
  return (records.filter((job) => typeof job.id === "string") as unknown as JobRecord[]).sort((one, other) => (other.createdAt ?? "").localeCompare(one.createdAt ?? ""));
}

async function readJobRecordsInternal(root: string, ctx: JobReconcileContext | undefined, locked: boolean): Promise<Record<string, unknown>[]> {
  const entries = await readJobFiles(root);
  if (!entries.some((entry) => staleJobOutcome(entry.value, ctx) !== undefined)) {
    return entries.map((entry) => entry.value);
  }
  return locked ? reconcileStaleEntriesLocked(entries, ctx) : withCanvasLock(root, () => reconcileStaleEntriesLocked(entries, ctx));
}

/**
 * Reads all valid JSON objects in `.ohmygame/jobs/*.json`, serving unchanged files from the mtime/size cache,
 * evicting removed files on each directory scan, and reconciling orphaned `"running"` / `"queued"` records.
 */
export function readJobRecords(root: string, ctx?: JobReconcileContext): Promise<Record<string, unknown>[]> {
  return readJobRecordsInternal(root, ctx, false);
}

async function readJobsLocked(root: string, ctx?: JobReconcileContext): Promise<JobRecord[]> {
  return toSortedJobs(await readJobRecordsInternal(root, ctx, true));
}

export async function readJobs(root: string, ctx?: JobReconcileContext): Promise<JobRecord[]> {
  return toSortedJobs(await readJobRecords(root, ctx));
}

export async function writeJob(root: string, job: JobRecord): Promise<void> {
  const file = path.join(jobsFolder(root), `${job.id}.json`);
  try {
    await writeJson(file, job);
  } finally {
    evictJobCacheEntry(file);
  }
}

/** What a run on the canvas is: the node it makes a new version of, and its record. */
export interface NodeRun {
  root: string;
  boardId: string;
  nodeId: string;
  job: JobRecord;
}

/** The node types `gen` makes, by the kind of media. */
export const NODE_TYPE = { image: "image", video: "video", audio: "audio", "3d": "model-3d" } as const;
const TOOL_ID: Record<string, string> = { image: "generate-image", video: "generate-video", audio: "generate-audio", "model-3d": "image-to-3d" };

type CanvasRef = { type: "node"; nodeId: string } | { type: "library"; assetId: string };

/**
 * Resolves reference paths passed to `gen` into canvas node links (matching existing board nodes by path or
 * byte-identical content, including `--save-as` copies) and `{ type: "library", assetId }` entries for unmatched
 * project files so generated cards always preserve every reference for subsequent UI/canvas runs. Read-only for
 * unmatched invalid paths; registers valid unmatched project files in `.ohmygame/assets.json`.
 */
async function resolveReferenceEntries(
  root: string,
  cwd: string,
  board: Board,
  type: string,
  refs: { images?: string[]; videos?: string[]; audios?: string[] },
  excludeNodeId?: string,
): Promise<{ field: "images" | "references"; entries: CanvasRef[] } | undefined> {
  const field = type === "video" ? "references" : type === "image" || type === "model-3d" ? "images" : undefined;
  if (!field) return undefined;
  const rawList =
    type === "video"
      ? [...(refs.images ?? []), ...(refs.videos ?? []), ...(refs.audios ?? [])]
      : [...(refs.images ?? [])];
  if (!rawList.length) return undefined;
  const assets = await readAssets(root).catch(() => undefined);
  if (!assets) return undefined;

  const byPath = new Map<string, string>();
  const candidates: { nodeId: string; full: string }[] = [];
  for (const node of board.nodes) {
    if (node.id === excludeNodeId) continue;
    const media = node.type === "asset" ? node.data?.mediaType : node.type;
    const compatible =
      media === "image" ||
      (type === "video" && (media === "video" || media === "audio"));
    if (!compatible) continue;
    const assetId = typeof node.data?.assetId === "string" ? node.data.assetId : undefined;
    const assetPath = assetId ? assets[assetId]?.path : undefined;
    if (!assetPath) continue;
    const normalized = assetPath.replace(/\\/g, "/");
    byPath.set(normalized, String(node.id));
    const full = path.resolve(root, normalized);
    const inside = path.relative(root, full);
    if (!inside.startsWith("..") && !path.isAbsolute(inside)) candidates.push({ nodeId: String(node.id), full });
  }

  let sized: { nodeId: string; full: string; size: number }[] | undefined;
  const loadSizes = async () => {
    if (sized) return sized;
    const loaded: { nodeId: string; full: string; size: number }[] = [];
    for (const candidate of candidates) {
      const info = await lstat(candidate.full).catch(() => undefined);
      if (info?.isFile()) loaded.push({ ...candidate, size: info.size });
    }
    sized = loaded;
    return loaded;
  };

  const entries: CanvasRef[] = [];
  const seen = new Set<string>();
  const pushNode = (nodeId: string | undefined) => {
    if (!nodeId || nodeId === excludeNodeId) return false;
    const key = `node:${nodeId}`;
    if (seen.has(key)) return true;
    seen.add(key);
    entries.push({ type: "node", nodeId });
    return true;
  };
  const pendingAssets: { full: string; rel: string; index: number }[] = [];
  for (const raw of rawList) {
    const full = path.resolve(cwd, raw);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (pushNode(byPath.get(rel))) continue;
    const info = await lstat(full).catch(() => undefined);
    if (!info?.isFile()) continue;
    let matchedNode: string | undefined;
    if (candidates.length) {
      const sameSize = (await loadSizes()).filter((entry) => entry.size === info.size);
      if (sameSize.length) {
        const bytes = await readFile(full).catch(() => undefined);
        if (bytes) {
          for (const entry of sameSize) {
            const other = await readFile(entry.full).catch(() => undefined);
            if (other && bytes.equals(other)) {
              matchedNode = entry.nodeId;
              break;
            }
          }
        }
      }
    }
    if (pushNode(matchedNode)) continue;
    const kind = assetKind(full);
    const allowed = kind === "image" || (type === "video" && (kind === "video" || kind === "audio"));
    if (!allowed) continue;
    pendingAssets.push({ full, rel, index: entries.length });
    entries.push({ type: "library", assetId: "" });
  }
  if (pendingAssets.length) {
    const registered = await registerAssets(
      root,
      pendingAssets.map(({ full, rel }) => ({ name: path.basename(full), path: rel, origin: "workspace" })),
    ).catch(() => undefined);
    const valid = new Set<number>();
    if (registered) {
      for (let i = 0; i < pendingAssets.length; i++) {
        const assetId = registered[i];
        const slot = pendingAssets[i]!.index;
        const key = assetId ? `library:${assetId}` : "";
        if (assetId && !seen.has(key)) {
          seen.add(key);
          entries[slot] = { type: "library", assetId };
          valid.add(slot);
        }
      }
    }
    if (valid.size < pendingAssets.length) {
      const placeholderSlots = new Set(pendingAssets.map((item) => item.index));
      const filtered = entries.filter((_, index) => !placeholderSlots.has(index) || valid.has(index));
      entries.splice(0, entries.length, ...filtered);
    }
  }
  return entries.length ? { field, entries } : undefined;
}

/**
 * Starts a run on the canvas, as the app's media tools do: on node `nodeId` (a new version of it), or on a new node
 * beside its upstream references (or in root columns), making the canvas when there is none. `data` is the node's
 * settings for a new node, merged into an existing one. The node shows as generating until `finishRun`.
 */
export async function startRun(
  root: string,
  target: { board?: string; node?: string; title?: string; jobId?: string; reconcile?: JobReconcileContext; images?: string[]; videos?: string[]; audios?: string[]; cwd?: string; upstream?: Record<string, string> },
  type: string,
  data: Json,
  prompt: string,
  by?: "agent",
): Promise<NodeRun> {
  return withCanvasLock(root, async () => {
    const index = await ensureIndex(root);
    const boardId = chooseBoard(index, target.board);
    const board = await readBoard(root, boardId);
    let node = target.node === undefined ? undefined : board.nodes.find((candidate) => candidate.id === target.node);
    if (target.node !== undefined && !node) throw new EngineError("not_found", `Board ${boardId} has no node ${target.node}.`, { next: "omg canvas read" });
    if (node && node.type !== type) throw new EngineError("invalid_input", `Node ${node.id} is a ${node.type} node; this makes ${type} nodes.`);
    if (node && (await readJobsLocked(root, target.reconcile)).some((job) => isActiveJobStatus(job.status) && job.context.boardId === boardId && job.context.nodeId === node!.id))
      throw new EngineError("conflict", `Node ${node.id} is already generating.`);
    const refs = await resolveReferenceEntries(
      root,
      target.cwd ?? root,
      board,
      type,
      { images: target.images, videos: target.videos, audios: target.audios },
      node ? String(node.id) : undefined,
    );
    const refPatch = refs && data[refs.field] === undefined ? { [refs.field]: refs.entries } : {};
    if (node) {
      node.data = mergePatch(node.data, { ...data, ...refPatch });
      if (target.title?.trim()) node.title = target.title.trim();
    } else {
      const nodeData = mergePatch(defaults(type), { ...data, ...refPatch });
      node = {
        id: randomUUID(),
        type,
        position: nextPlace(board.nodes, { type, sources: sourceIds({ type, data: nodeData }) }),
        ...(target.title?.trim() ? { title: target.title.trim() } : {}),
        data: nodeData,
      };
      board.nodes.push(node);
    }
    await writeBoard(root, boardId, board);
    const model = (node.data as Json).model as JobRecord["model"] | undefined;
    const job: JobRecord = {
      id: randomUUID(),
      ...(target.jobId ? { jobId: target.jobId } : {}),
      pid: process.pid,
      ...(target.reconcile?.home ? { engine: engineHomeTag(target.reconcile.home) } : {}),
      toolId: TOOL_ID[type] ?? "generate-image",
      createdAt: new Date().toISOString(),
      status: "running",
      title: prompt.slice(0, 200) || type,
      context: { boardId, nodeId: node.id },
      ...(model ? { model } : {}),
      ...(target.upstream ? { upstream: target.upstream } : {}),
      ...(by ? { by } : {}),
    };
    activeCanvasRuns.add(job.id);
    try {
      await writeJob(root, job);
    } catch (cause) {
      activeCanvasRuns.delete(job.id);
      throw cause;
    }
    return { root, boardId, nodeId: node.id, job };
  });
}

/** Records a pre-flight failure on a node so the board shows why it didn't run, without clobbering an active run. */
export async function recordNodeFailure(
  root: string,
  boardId: string,
  node: Json,
  error: string,
  jobId?: string,
  by?: "agent",
  extra?: { errorCode?: string; errorMeta?: ChatErrorDiagnostics["meta"]; reconcile?: JobReconcileContext },
): Promise<boolean> {
  return withCanvasLock(root, async () => {
    if ((await readJobsLocked(root, extra?.reconcile)).some((job) => isActiveJobStatus(job.status) && job.context.boardId === boardId && job.context.nodeId === node.id)) return false;
    const data = (node.data ?? {}) as Json;
    const model = data.model as JobRecord["model"] | undefined;
    const prompt = typeof data.prompt === "string" ? data.prompt : "";
    const job: JobRecord = {
      id: randomUUID(),
      ...(jobId ? { jobId } : {}),
      toolId: TOOL_ID[node.type] ?? "generate-image",
      createdAt: new Date().toISOString(),
      status: "failed",
      title: prompt.slice(0, 200) || String(node.type),
      context: { boardId, nodeId: String(node.id) },
      ...(model ? { model } : {}),
      ...(by ? { by } : {}),
      error,
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.errorMeta ? { errorMeta: extra.errorMeta } : {}),
    };
    await writeJob(root, job);
    return true;
  });
}

/** Ends a run: the file becomes the node's current version, or the record says why there is none. */
export async function finishRun(
  run: NodeRun,
  outcome: { file: string; prompt: string } | { error: string; errorCode?: string; errorMeta?: ChatErrorDiagnostics["meta"]; cancelled?: boolean },
): Promise<void> {
  await withCanvasLock(run.root, async () => {
    try {
      if ("error" in outcome) {
        return await writeJob(run.root, {
          ...run.job,
          status: outcome.cancelled ? "cancelled" : "failed",
          error: outcome.error,
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
          ...(outcome.errorMeta ? { errorMeta: outcome.errorMeta } : {}),
        });
      }
      const relative = path.relative(run.root, outcome.file).split(path.sep).join("/");
      const assetId = await registerAsset(run.root, { name: path.basename(outcome.file), path: relative, origin: "generated", ...(outcome.prompt ? { prompt: outcome.prompt } : {}) });
      const board = await readBoard(run.root, run.boardId).catch(() => undefined);
      const node = board?.nodes.find((candidate) => candidate.id === run.nodeId);
      // A node removed while it generated keeps nothing; the file stays in the project.
      if (board && node) {
        node.data = { ...node.data, assetId };
        await writeBoard(run.root, run.boardId, board);
      }
      await writeJob(run.root, { ...run.job, status: "succeeded", run: { files: [{ assetId, path: relative }] } });
    } finally {
      activeCanvasRuns.delete(run.job.id);
    }
  });
}
