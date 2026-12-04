import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RunToolRequest, ToolJob } from "../shared/contracts.js";
import { MEDIA_JOBS_DIRECTORY } from "../shared/project-layout.js";
import { migrateLegacyAudioJob } from "../shared/audio-legacy.js";
import { CanvasError, canvasPath, readCanvasFile } from "./canvas-files.js";
import { replaceFile } from "./replace-file.js";

// Generation history: one file per job in `.ohmygame/jobs/`, so saving one job
// never rewrites the others. A job in a project's folder is that project's.

/** A job as the daemon keeps it: also how to resume its provider task and what it read. */
export type StoredJob = ToolJob & { recoveryId?: string; inputRevision?: string; pluginOutput?: string };

const STATUSES = new Set(["running", "succeeded", "failed", "cancelled"]);
const JOB_ID = /^[a-zA-Z0-9-]{1,120}$/;
/** Failed and cancelled jobs kept; a successful one stays, since it made something. */
const UNSUCCESSFUL_KEPT = 80;

const isJob = (value: unknown): value is StoredJob => {
  const job = value as Partial<StoredJob> | null;
  return Boolean(job && typeof job === "object" && typeof job.id === "string" && JOB_ID.test(job.id) && typeof job.toolId === "string"
    && typeof job.createdAt === "string" && STATUSES.has(job.status ?? "") && (job.context === undefined || typeof job.context?.nodeId === "string"));
};

/**
 * The project's jobs, newest first, after moving an older `canvas/jobs.json`
 * into the folder. A job file this version can't read is left out and left as
 * it is.
 */
export async function readMediaJobs(workspace: string): Promise<StoredJob[]> {
  await moveCanvasHistory(workspace);
  return readFolder(workspace);
}

/** Every job, including those an older `canvas/jobs.json` still holds as it holds them, without changing anything. A job file it can't read fails it. */
export async function inspectMediaJobs(workspace: string): Promise<HistoricalJob[]> {
  const jobs = await readFolder(workspace, true), known = new Set(jobs.map((job) => job.id));
  return [...jobs, ...(await readCanvasHistory(workspace) ?? []).filter((job) => !known.has(job.id))];
}

export async function writeMediaJob(workspace: string, job: StoredJob): Promise<void> {
  const directory = await jobsDirectory(workspace, true);
  const destination = path.join(directory, `${job.id}.json`), temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(job)}\n`, { flag: "wx" });
    await replaceFile(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Forgets failed and cancelled jobs beyond the newest ones kept; `jobs` is newest first. Returns those left; a file that can't be removed goes next time. */
export async function pruneMediaJobs(workspace: string, jobs: readonly StoredJob[]): Promise<StoredJob[]> {
  const dropped = new Set(jobs.filter((job) => job.status === "failed" || job.status === "cancelled").slice(UNSUCCESSFUL_KEPT).map((job) => job.id));
  if (!dropped.size) return [...jobs];
  const directory = await jobsDirectory(workspace, false).catch(() => undefined);
  if (directory) for (const id of dropped) await rm(path.join(directory, `${id}.json`), { force: true }).catch(() => {});
  return jobs.filter((job) => !dropped.has(job.id));
}

async function jobsDirectory(workspace: string, create: true): Promise<string>;
async function jobsDirectory(workspace: string, create: false): Promise<string | undefined>;
async function jobsDirectory(workspace: string, create: boolean): Promise<string | undefined> {
  let directory = workspace;
  for (const part of MEDIA_JOBS_DIRECTORY.split("/")) {
    directory = path.join(directory, part);
    if (create) await mkdir(directory).catch((cause: NodeJS.ErrnoException) => { if (cause.code !== "EEXIST") throw cause; });
    const stats = await lstat(directory).catch((cause: NodeJS.ErrnoException) => { if (cause.code === "ENOENT" && !create) return undefined; throw cause; });
    if (!stats) return undefined;
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw new CanvasError(`${MEDIA_JOBS_DIRECTORY} must be a folder, not a link`, 409);
  }
  return directory;
}

async function readFolder(workspace: string, strict = false): Promise<StoredJob[]> {
  const directory = await jobsDirectory(workspace, false);
  if (!directory) return [];
  const jobs: StoredJob[] = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const job = await readFile(path.join(directory, name), "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined);
    if (isJob(job) && name === `${job.id}.json`) jobs.push(job);
    else if (strict) throw new CanvasError(`${MEDIA_JOBS_DIRECTORY}/${name} can't be read`, 409);
  }
  // Jobs started together tie; their order mustn't depend on how the disk lists files.
  return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

// compat: since beta.5.13, remove from beta.7 and 2027-01-05. The canvas kept every job in `canvas/jobs.json`.

/** A job as `canvas/jobs.json` may hold it: versions before beta.5.12 also kept an unfinished job's input for retry. */
export type HistoricalJob = StoredJob & { input?: RunToolRequest; resuming?: true };

async function readCanvasHistory(workspace: string): Promise<HistoricalJob[] | undefined> {
  let value: unknown;
  try {
    // Inputs kept for retry could hold inline images, beyond the size of other canvas files.
    const text = await readCanvasFile(workspace, "jobs.json", Infinity);
    if (text === undefined) return undefined;
    value = JSON.parse(text);
  } catch (cause) {
    throw new CanvasError(`canvas/jobs.json can't be read, so it is left as it is: ${cause instanceof Error ? cause.message : String(cause)}`, 409);
  }
  if (!Array.isArray(value) || value.length > 1000 || !value.every((job) => isJob(job) && typeof job.context?.boardId === "string"
    && [undefined, true].includes((job as HistoricalJob).resuming))) throw new CanvasError("canvas/jobs.json is from another version of OhMyGame or damaged, so it is left as it is.", 409);
  return value as HistoricalJob[];
}

async function moveCanvasHistory(workspace: string): Promise<void> {
  const history = await readCanvasHistory(workspace);
  if (!history) return;
  // A file already there, even one this version can't read, is kept.
  const directory = await jobsDirectory(workspace, false);
  const present = new Set(directory ? await readdir(directory) : []);
  for (const { input: _input, resuming: _resuming, ...job } of history) if (!present.has(`${job.id}.json`)) await writeMediaJob(workspace, migrateLegacyAudioJob(job));
  await rm(await canvasPath(workspace, "jobs.json"), { force: true });
}
