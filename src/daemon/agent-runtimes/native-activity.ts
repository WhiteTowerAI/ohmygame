import { randomUUID } from "node:crypto";
import type {
  ApprovalDecision,
  ApprovalRequestDetails,
} from "../../shared/agent-runtimes.js";
import type { NativeActivity, NativeTask } from "../../shared/contracts.js";
import { MAX_FINISHED_TASKS, type NativeTaskResult } from "./native-task-history.js";

interface Task extends Omit<NativeTask, "canCancel"> {
  cancelOffered: boolean;
}

/** How soon a change of what tasks run, or of an approval, is published. */
const STATE_PUBLISH_MS = 120;
/** How soon new output alone is published. */
const OUTPUT_PUBLISH_MS = 1_000;
/** The output a task keeps: its latest part. */
const MAX_OUTPUT = 4_000;
const MAX_TASKS = 80;

/**
 * A coding agent's work that runs apart from the conversation's turns, such as
 * subagents and background terminals: what runs, its recent output, and the
 * approvals it waits for. Drivers report it; the person sees and stops it.
 */
export class NativeActivityStore {
  #tasks = new Map<string, Task>();
  #approvals = new Map<
    string,
    {
      rpcId: string | number;
      item: NativeActivity["approvals"][number];
      resolve: (decision?: ApprovalDecision) => void;
    }
  >();
  #publishTimer?: ReturnType<typeof setTimeout>;
  /** When the scheduled publish is due. */
  #publishAt = 0;
  #closed = false;

  constructor(
    private readonly publish?: (activity?: NativeActivity) => void,
    private readonly recordResult?: (result: NativeTaskResult) => void,
  ) {}

  get hasRunningTasks(): boolean {
    return [...this.#tasks.values()].some(({ status }) => status === "running");
  }

  snapshot(): NativeActivity {
    const tasks = [...this.#tasks.values()].reverse();
    return {
      tasks: [
        ...tasks.filter(({ status }) => status === "running"),
        ...tasks.filter(({ status }) => status !== "running").slice(0, MAX_FINISHED_TASKS),
      ].map(({ cancelOffered, ...task }) => ({
        ...task,
        canCancel: cancelOffered && task.status === "running" && !task.stopping,
      })),
      approvals: [...this.#approvals.values()].map(({ item }) => item),
    };
  }

  status(id: string): NativeTask["status"] | undefined {
    return this.#tasks.get(id)?.status;
  }

  /** Shows a task as running, keeping what it already showed unless it had finished. */
  run(
    id: string,
    kind: NativeTask["kind"],
    details: { title?: string; description?: string; output?: string; canCancel?: boolean } = {},
  ): void {
    if (this.#closed) return;
    let task = this.#tasks.get(id);
    if (!task) {
      task = { id, kind, output: "", status: "running", cancelOffered: false, stopping: false };
      this.#tasks.set(id, task);
      this.#evict();
    } else if (task.status !== "running") {
      task.status = "running";
      task.stopping = false;
      task.output = "";
      // Running again, it is among the latest.
      this.#tasks.delete(id);
      this.#tasks.set(id, task);
    }
    if (details.title !== undefined) task.title = details.title.slice(0, 500);
    if (details.description !== undefined) task.description = details.description.slice(0, 2_000);
    if (details.output !== undefined) task.output = details.output.replaceAll("\r\n", "\n").slice(-MAX_OUTPUT);
    if (details.canCancel !== undefined) task.cancelOffered = details.canCancel;
    this.#changed();
  }

  /** Whether the person may stop the task now. */
  offerCancel(id: string, offered: boolean): void {
    const task = this.#tasks.get(id);
    if (!task || task.cancelOffered === offered) return;
    task.cancelOffered = offered;
    this.#changed();
  }

  /** Adds output a task wrote, keeping its latest part. */
  output(id: string, text: string): void {
    const task = this.#tasks.get(id);
    if (!task || !text) return;
    task.output = (task.output + text.replaceAll("\r\n", "\n")).slice(-MAX_OUTPUT);
    // Output alone, which a running command may write constantly, is published less often.
    this.#changed(OUTPUT_PUBLISH_MS);
  }

  finish(id: string, status: Exclude<NativeTask["status"], "running">): void {
    const task = this.#tasks.get(id);
    if (!task || task.status !== "running") return;
    task.status = task.stopping && status === "completed" ? "cancelled" : status;
    task.stopping = false;
    for (const [requestId, pending] of this.#approvals) {
      if (pending.item.taskId === id) this.#settle(requestId);
    }
    const { kind, title, description, output } = task;
    this.recordResult?.({ kind, title, description, status: task.status, output });
    this.#changed();
  }

  async cancel(id: string, send: () => Promise<void>): Promise<void> {
    const task = this.#tasks.get(id);
    if (task?.status !== "running" || !task.cancelOffered || task.stopping)
      throw new Error("This task cannot be stopped");
    task.stopping = true;
    this.#changed();
    try {
      await send();
    } catch (error) {
      task.stopping = false;
      this.#changed();
      throw error;
    }
  }

  /** Asks the person on the task's behalf; no decision when the task ends or the request is withdrawn first. */
  ask(
    taskId: string,
    rpcId: string | number,
    title: string,
    request: ApprovalRequestDetails,
  ): Promise<ApprovalDecision | undefined> {
    if (this.#closed || this.#tasks.get(taskId)?.status !== "running")
      return Promise.resolve(undefined);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      this.#approvals.set(requestId, {
        rpcId,
        item: { requestId, taskId, title, request },
        resolve,
      });
      this.#changed();
    });
  }

  answer(requestId: string, decision: ApprovalDecision): boolean {
    const pending = this.#approvals.get(requestId);
    if (!pending) return false;
    if (decision === "allow-always" && !pending.item.request.always)
      throw new Error("This request can only be allowed once");
    this.#settle(requestId, decision);
    return true;
  }

  /** The agent withdrew a request, for example because its turn ended. */
  withdraw(rpcId: unknown): void {
    for (const [id, pending] of this.#approvals) {
      if (pending.rpcId === rpcId) this.#settle(id);
    }
  }

  /** The agent went away: nothing still running can report its end. */
  disconnect(): void {
    for (const [id] of this.#approvals) this.#settle(id);
    for (const id of this.#tasks.keys()) this.finish(id, "interrupted");
    this.#changed();
  }

  close(): void {
    if (this.#closed) return;
    this.disconnect();
    this.#closed = true;
    clearTimeout(this.#publishTimer);
    this.#publishTimer = undefined;
    this.publish?.();
  }

  #evict(): void {
    if (this.#tasks.size <= MAX_TASKS) return;
    const finished = [...this.#tasks.values()].find(({ status }) => status !== "running");
    if (finished) this.#tasks.delete(finished.id);
  }

  #settle(id: string, decision?: ApprovalDecision): void {
    const pending = this.#approvals.get(id);
    this.#approvals.delete(id);
    pending?.resolve(decision);
    this.#changed();
  }

  #changed(delay = STATE_PUBLISH_MS): void {
    if (this.#closed || !this.publish) return;
    const at = Date.now() + delay;
    if (this.#publishTimer) {
      if (this.#publishAt <= at) return;
      clearTimeout(this.#publishTimer);
    }
    this.#publishAt = at;
    this.#publishTimer = setTimeout(() => {
      this.#publishTimer = undefined;
      this.publish?.(this.snapshot());
    }, delay);
    this.#publishTimer.unref?.();
  }
}
