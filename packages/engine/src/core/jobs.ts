import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { CallResult, JobFinishedEvent, JobProgress, JobState } from "@omg/protocol";
import { EngineError, errorBody } from "./errors.ts";
import { approxBytes, type EventLog } from "./events.ts";
import { samePath } from "./relative.ts";

export type ProgressDetail = number | { fraction?: number; prompt?: true };
export type ProgressReporter = (message: string, detail?: ProgressDetail) => void;

/** Maximum length of a single progress message: generous enough for full OAuth/OIDC URLs while bounding EventLog memory. */
export const MAX_PROGRESS_MESSAGE = 4096;

/** Bounds a progress message cleanly to `MAX_PROGRESS_MESSAGE` UTF-16 code units without splitting a surrogate pair. */
export function clampProgressMessage(text: string): string {
  if (text.length <= MAX_PROGRESS_MESSAGE) return text;
  let end = MAX_PROGRESS_MESSAGE;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Chat that owns a job (`OMG_CHAT` + canonical owning project root, when known). */
export interface JobOwner {
  chat: string;
  project?: string;
}

/** Maps a caller working directory to its canonical owning project root without coupling `core/` to `project/`. */
export type ProjectResolver = (cwd: string) => string;

/** Builds a canonical `JobOwner` from a validated chat id and optional caller cwd. */
export function jobOwner(chat: string | undefined, cwd: string | undefined, resolveProject?: ProjectResolver): JobOwner | undefined {
  if (!chat) return undefined;
  let project: string | undefined;
  if (cwd) {
    if (resolveProject) {
      project = resolveProject(cwd);
    } else {
      try {
        project = realpathSync(cwd);
      } catch {
        project = path.resolve(cwd);
      }
    }
  }
  return { chat, ...(project ? { project } : {}) };
}

export interface JobStartOptions {
  generation?: { linked: boolean };
  owner?: JobOwner;
}

function ownerMatches(jobOwner: JobOwner | undefined, caller: JobOwner): boolean {
  if (!jobOwner || jobOwner.chat !== caller.chat) return false;
  if (jobOwner.project || caller.project) {
    return Boolean(jobOwner.project && caller.project && samePath(jobOwner.project, caller.project));
  }
  return true;
}

const KEEP_FINISHED_MS = 6 * 60 * 60_000;
/** Finished jobs kept at most, newest first: each holds its result, and reads like `chat show` return a whole chat. */
export const KEEP_FINISHED = 200;
/** Aggregate finished-result memory cap across retained jobs so large reads cannot pin hundreds of megabytes. */
export const MAX_FINISHED_RESULT_BYTES = 32 * 1024 * 1024;

interface Job {
  generation?: { linked: boolean };
  owner?: JobOwner;
  state: JobState;
  resultBytes: number;
  controller: AbortController;
  settled: Promise<void>;
  waiters: Set<() => void>;
  progressListeners: Set<(progress: JobProgress) => void>;
  wake: () => void;
}

/**
 * Every call runs as a job. A caller waits as long as it likes; a job outlives
 * the request, because a provider may already be charging for it. Only
 * `cancel` stops one.
 */
export class Jobs {
  readonly #jobs = new Map<string, Job>();
  readonly #maxResultBytes: number;
  #refusing: string | undefined;

  readonly events: EventLog;
  readonly now: () => number;

  constructor(events: EventLog, now: () => number = Date.now, maxResultBytes = MAX_FINISHED_RESULT_BYTES) {
    this.events = events;
    this.now = now;
    this.#maxResultBytes = Math.max(1024, maxResultBytes);
  }

  /** While set, new jobs fail with this: an update is putting the new version in place. */
  refuse(message: string | undefined): void {
    this.#refusing = message;
  }

  start(
    entry: string,
    work: (signal: AbortSignal, progress: ProgressReporter, id: string) => Promise<CallResult>,
    about: Pick<JobState, "cwd" | "subject"> = {},
    options?: JobStartOptions,
  ): JobState {
    return this.startHandle(entry, work, about, options).state;
  }

  /** Starts a job and returns both its mutable `JobState` and a `settled` promise that resolves once finished. */
  startHandle(
    entry: string,
    work: (signal: AbortSignal, progress: ProgressReporter, id: string) => Promise<CallResult>,
    about: Pick<JobState, "cwd" | "subject"> = {},
    options?: JobStartOptions,
  ): { state: JobState; settled: Promise<void> } {
    const generation = options?.generation;
    const owner = options?.owner;
    if (this.#refusing) throw new EngineError("unavailable", this.#refusing);
    this.#prune();
    const controller = new AbortController();
    const state: JobState = { id: randomUUID(), entry, status: "running", ...about, startedAt: new Date(this.now()).toISOString() };
    const progressListeners = new Set<(progress: JobProgress) => void>();
    const progress: ProgressReporter = (message, detail) => {
      if (state.status !== "running") return;
      const fraction = typeof detail === "number" ? detail : detail?.fraction;
      const safeFraction = typeof fraction === "number" && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : undefined;
      const prompt = typeof detail === "object" && detail?.prompt === true ? true : undefined;
      state.progress = {
        message: clampProgressMessage(String(message)),
        ...(safeFraction === undefined ? {} : { fraction: safeFraction }),
        ...(prompt ? { prompt: true } : {}),
      };
      this.events.publish("job.progress", { id: state.id, entry, progress: state.progress });
      for (const listener of progressListeners) {
        try {
          listener(state.progress);
        } catch {
          progressListeners.delete(listener);
        }
      }
    };
    const waiters = new Set<() => void>();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => (resolveSettled = resolve));
    const wake = () => {
      resolveSettled();
      progressListeners.clear();
      if (!waiters.size) return;
      const pending = [...waiters];
      waiters.clear();
      for (const notify of pending) notify();
    };
    const job: Job = { state, resultBytes: 0, controller, settled, waiters, progressListeners, wake, generation, ...(owner ? { owner } : {}) };
    this.#jobs.set(state.id, job);
    this.events.publish("job.started", { id: state.id, entry, ...about });
    void (async () => {
      try {
        const result = await work(controller.signal, progress, state.id);
        if (state.status === "running") {
          Object.assign(state, { status: "succeeded", result });
          job.resultBytes = approxBytes(result);
        }
      } catch (cause) {
        if (state.status === "running") Object.assign(state, { status: "failed", error: errorBody(cause) });
      }
      // Cancelled: `cancel` said it finished and pruned already.
      if (state.status === "cancelled") {
        wake();
        return;
      }
      state.finishedAt ??= new Date(this.now()).toISOString();
      const files = state.status === "succeeded" ? state.result?.files : undefined;
      this.events.publish("job.finished", { id: state.id, entry, status: state.status, ...about, ...(files?.length ? { files } : {}) } satisfies JobFinishedEvent);
      wake();
      this.#prune();
    })();
    return { state, settled };
  }

  /** Drops the stored payload of a finished job after it was already delivered synchronously, keeping its summary. */
  releaseResult(id: string): void {
    const job = this.#jobs.get(id);
    if (!job || job.state.status === "running") return;
    job.state.result = undefined;
    job.resultBytes = 0;
  }

  /** Only the originating chat (matching both chat ID and canonical owning project) can link an agent's job receipt to its result. */
  forChat(owner: JobOwner, id: string) {
    const job = this.#jobs.get(id);
    if (!job?.generation || !ownerMatches(job.owner, owner)) return;
    return { state: job.state, settled: job.settled, generation: job.generation };
  }

  /** Read-only status lookup for a job id without throwing or enforcing chat ownership (used for reconciling disk records). */
  status(id: string): JobState["status"] | undefined {
    const job = this.#jobs.get(id);
    if (!job) return undefined;
    if (job.state.finishedAt && Date.parse(job.state.finishedAt) < this.now() - KEEP_FINISHED_MS) {
      this.#jobs.delete(id);
      return undefined;
    }
    return job.state.status;
  }

  get(id: string, owner?: JobOwner): JobState {
    let job = this.#jobs.get(id);
    if (job?.state.finishedAt && Date.parse(job.state.finishedAt) < this.now() - KEEP_FINISHED_MS) {
      this.#jobs.delete(id);
      job = undefined;
    }
    if (!job) throw new EngineError("not_found", `No job ${id}. Finished jobs are kept for six hours (the last 200), and none survive an engine restart.`, { next: "omg jobs" });
    if (owner && !ownerMatches(job.owner, owner)) throw new EngineError("unauthorized", "This job belongs to another chat.");
    return job.state;
  }

  /** Resolves when the job finishes, `ms` passes, or `options.signal` aborts. Notifies `onProgress` for active/live progress while waiting. */
  async wait(id: string, ms: number, options?: { onProgress?: (progress: JobProgress) => void; signal?: AbortSignal; owner?: JobOwner }): Promise<JobState> {
    const state = this.get(id, options?.owner);
    const job = this.#jobs.get(id);
    if (!job || state.status !== "running" || ms <= 0 || options?.signal?.aborted) return state;
    let activeListener = options?.onProgress;
    if (activeListener && state.progress) {
      try {
        activeListener(state.progress);
      } catch {
        // A failing caller listener must never abort waiting or stay subscribed.
        activeListener = undefined;
      }
      if (state.status !== "running" || options?.signal?.aborted) return state;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        job.waiters.delete(finish);
        if (activeListener) job.progressListeners.delete(activeListener);
        options?.signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      job.waiters.add(finish);
      if (activeListener) job.progressListeners.add(activeListener);
      options?.signal?.addEventListener("abort", finish, { once: true });
    });
    return job.state;
  }

  /** `why`: said to whoever waits for it instead of only that it was cancelled. */
  cancel(id: string, why?: string, owner?: JobOwner): JobState {
    const state = this.get(id, owner);
    const job = this.#jobs.get(id);
    if (job && state.status === "running") {
      Object.assign(state, { status: "cancelled", finishedAt: new Date(this.now()).toISOString(), ...(why ? { error: { code: "cancelled", message: why, retryable: true } } : {}) });
      try {
        job.controller.abort(new EngineError("cancelled", "Cancelled"));
      } catch {
        // A misbehaving abort listener must not block cancellation or event delivery.
      }
      this.events.publish("job.finished", { id, entry: state.entry, status: "cancelled", ...(state.cwd ? { cwd: state.cwd } : {}), ...(state.subject ? { subject: state.subject } : {}) } satisfies JobFinishedEvent);
      job.wake();
      this.#prune();
    }
    return state;
  }

  list(owner?: JobOwner): JobState[] {
    this.#prune();
    return [...this.#jobs.values()]
      .filter((job) => !owner || ownerMatches(job.owner, owner))
      .map((job) => job.state)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get running(): number {
    return [...this.#jobs.values()].filter((job) => job.state.status === "running").length;
  }

  /** Approximate bytes of finished job results currently retained in memory. */
  get retainedResultBytes(): number {
    let total = 0;
    for (const job of this.#jobs.values()) total += job.resultBytes;
    return total;
  }

  #prune(): void {
    const cutoff = this.now() - KEEP_FINISHED_MS;
    const finished: [string, number, Job][] = [];
    for (const [id, job] of this.#jobs) {
      if (!job.state.finishedAt) continue;
      const at = Date.parse(job.state.finishedAt);
      if (at < cutoff) this.#jobs.delete(id);
      else finished.push([id, at, job]);
    }
    if (finished.length > KEEP_FINISHED) {
      finished.sort((a, b) => b[1] - a[1]);
      for (const [id] of finished.splice(KEEP_FINISHED)) this.#jobs.delete(id);
    }
    // Enforce aggregate result byte budget across remaining finished jobs, evicting oldest non-generation results first.
    let totalBytes = 0;
    for (const [, , job] of finished) totalBytes += job.resultBytes;
    if (totalBytes <= this.#maxResultBytes) return;
    finished.sort((a, b) => Number(Boolean(a[2].generation)) - Number(Boolean(b[2].generation)) || a[1] - b[1]);
    for (const [id, , job] of finished) {
      if (totalBytes <= this.#maxResultBytes) break;
      if (job.resultBytes <= 0) continue;
      totalBytes -= job.resultBytes;
      this.#jobs.delete(id);
    }
  }
}
