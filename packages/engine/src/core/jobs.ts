import { randomUUID } from "node:crypto";
import type { CallResult, JobFinishedEvent, JobState } from "@omg/protocol";
import { EngineError, errorBody } from "./errors.ts";
import type { EventLog } from "./events.ts";

const KEEP_FINISHED_MS = 6 * 60 * 60_000;
/** Finished jobs kept at most, newest first: each holds its result, and reads like `chat show` return a whole chat. */
export const KEEP_FINISHED = 200;
/** High-frequency UI input entries get their own tiny cap so scrolling or typing in a panel cannot evict real jobs. */
const EPHEMERAL_ENTRIES = new Set(["browser_input"]);
const KEEP_EPHEMERAL_FINISHED = 10;

interface Job {
  generation?: { chat: string; linked: boolean };
  state: JobState;
  controller: AbortController;
  settled: Promise<void>;
  wake: () => void;
}

/**
 * Every call runs as a job. A caller waits as long as it likes; a job outlives
 * the request, because a provider may already be charging for it. Only
 * `cancel` stops one.
 */
export class Jobs {
  readonly #jobs = new Map<string, Job>();
  #refusing: string | undefined;

  readonly events: EventLog;
  readonly now: () => number;

  constructor(events: EventLog, now: () => number = Date.now) {
    this.events = events;
    this.now = now;
  }

  /** While set, new jobs fail with this: an update is putting the new version in place. */
  refuse(message: string | undefined): void {
    this.#refusing = message;
  }

  start(
    entry: string,
    work: (signal: AbortSignal, progress: (message: string, fraction?: number) => void, id: string) => Promise<CallResult>,
    about: Pick<JobState, "cwd" | "subject"> = {},
    generation?: Job["generation"],
  ): JobState {
    if (this.#refusing) throw new EngineError("unavailable", this.#refusing);
    this.#prune();
    const controller = new AbortController();
    const state: JobState = { id: randomUUID(), entry, status: "running", ...about, startedAt: new Date(this.now()).toISOString() };
    const progress = (message: string, fraction?: number) => {
      if (state.status !== "running") return;
      state.progress = { message, ...(fraction === undefined ? {} : { fraction: Math.max(0, Math.min(1, fraction)) }) };
      this.events.publish("job.progress", { id: state.id, entry, progress: state.progress });
    };
    let wake!: () => void;
    const settled = new Promise<void>((resolve) => (wake = resolve));
    const job: Job = { state, controller, settled, wake, generation };
    this.#jobs.set(state.id, job);
    this.events.publish("job.started", { id: state.id, entry, ...about });
    void (async () => {
      try {
        const result = await work(controller.signal, progress, state.id);
        if (state.status === "running") Object.assign(state, { status: "succeeded", result });
      } catch (cause) {
        if (state.status === "running") Object.assign(state, { status: "failed", error: errorBody(cause) });
      }
      // Cancelled: `cancel` said it finished already.
      if (state.status === "cancelled") {
        wake();
        return;
      }
      state.finishedAt ??= new Date(this.now()).toISOString();
      const files = state.status === "succeeded" ? state.result?.files : undefined;
      this.events.publish("job.finished", { id: state.id, entry, status: state.status, ...about, ...(files?.length ? { files } : {}) } satisfies JobFinishedEvent);
      wake();
    })();
    return state;
  }

  /** Only the originating chat can link an agent's job receipt to its result. */
  forChat(chat: string, id: string) {
    const job = this.#jobs.get(id);
    if (job?.generation?.chat !== chat) return;
    return { state: job.state, settled: job.settled, generation: job.generation };
  }

  get(id: string): JobState {
    const job = this.#jobs.get(id);
    if (!job) throw new EngineError("not_found", `No job ${id}. Finished jobs are kept for six hours (the last 200), and none survive an engine restart.`, { next: "omg jobs" });
    return job.state;
  }

  /** Resolves when the job finishes or `ms` passes, whichever is first. */
  async wait(id: string, ms: number): Promise<JobState> {
    const job = this.#jobs.get(id);
    if (!job) return this.get(id);
    if (job.state.status !== "running" || ms <= 0) return job.state;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.settled, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    return job.state;
  }

  /** `why`: said to whoever waits for it instead of only that it was cancelled. */
  cancel(id: string, why?: string): JobState {
    const job = this.#jobs.get(id);
    const state = this.get(id);
    if (job && state.status === "running") {
      Object.assign(state, { status: "cancelled", finishedAt: new Date(this.now()).toISOString(), ...(why ? { error: { code: "cancelled", message: why, retryable: true } } : {}) });
      try {
        job.controller.abort(new EngineError("cancelled", "Cancelled"));
      } catch {
        // A misbehaving abort listener must not block cancellation or event delivery.
      }
      this.events.publish("job.finished", { id, entry: state.entry, status: "cancelled", ...(state.cwd ? { cwd: state.cwd } : {}), ...(state.subject ? { subject: state.subject } : {}) } satisfies JobFinishedEvent);
      job.wake();
    }
    return state;
  }

  list(): JobState[] {
    this.#prune();
    return [...this.#jobs.values()].map((job) => job.state).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get running(): number {
    return [...this.#jobs.values()].filter((job) => job.state.status === "running").length;
  }

  #prune(): void {
    const cutoff = this.now() - KEEP_FINISHED_MS;
    const finished: [string, number][] = [];
    const ephemeral: [string, number][] = [];
    for (const [id, job] of this.#jobs) {
      if (!job.state.finishedAt) continue;
      const at = Date.parse(job.state.finishedAt);
      if (at < cutoff) this.#jobs.delete(id);
      else if (EPHEMERAL_ENTRIES.has(job.state.entry)) ephemeral.push([id, at]);
      else finished.push([id, at]);
    }
    if (ephemeral.length > KEEP_EPHEMERAL_FINISHED) {
      ephemeral.sort((a, b) => b[1] - a[1]);
      for (const [id] of ephemeral.slice(KEEP_EPHEMERAL_FINISHED)) this.#jobs.delete(id);
    }
    if (finished.length <= KEEP_FINISHED) return;
    finished.sort((a, b) => b[1] - a[1]);
    for (const [id] of finished.slice(KEEP_FINISHED)) this.#jobs.delete(id);
  }
}
