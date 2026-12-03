import { randomUUID } from "node:crypto";
import type {
  ApprovalDecision,
  ApprovalRequestDetails,
} from "../../shared/agent-runtimes.js";
import type { NativeActivity, NativeTask } from "../../shared/contracts.js";
import { record } from "./driver-context.js";

interface Task extends Omit<NativeTask, "canCancel"> {
  sessionId: string;
  terminalId?: string;
  parentId: string;
  visible: boolean;
  cancelOffered: boolean;
  stopping: boolean;
}

/** How soon a change of what tasks run, or of an approval, is published. */
const STATE_PUBLISH_MS = 120;
/** How soon new output alone is published. */
const OUTPUT_PUBLISH_MS = 1_000;

const taskId = (
  kind: NativeTask["kind"],
  sessionId: string,
  terminalId?: string,
) => JSON.stringify([kind, sessionId, terminalId]);

function childStatus(
  state: Record<string, unknown>,
): NativeTask["status"] | undefined {
  if (state.state === "running" || state.state === "requires_action")
    return "running";
  if (state.state === "unknown") return "interrupted";
  if (state.state !== "idle" || typeof state.stopReason !== "string")
    return undefined;
  if (state.stopReason === "cancelled") return "cancelled";
  if (state.stopReason === "error" || state.stopReason === "refusal")
    return "failed";
  return "completed";
}

/** Keeps ACP work addressable independently of the current foreground turn. */
export class AcpActivity {
  #tasks = new Map<string, Task>();
  #background = new Map<string, Set<string>>();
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

  constructor(private readonly publish?: (activity?: NativeActivity) => void) {}

  get hasBackgroundWork(): boolean {
    return [...this.#background.values()].some((ids) => ids.size > 0);
  }

  snapshot(): NativeActivity {
    const tasks = [...this.#tasks.values()]
      .filter(({ visible }) => visible)
      .reverse();
    return {
      tasks: [
        ...tasks.filter(({ status }) => status === "running"),
        ...tasks.filter(({ status }) => status !== "running").slice(0, 20),
      ].map(
        ({
          id,
          kind,
          title,
          description,
          output,
          status,
          stopping,
          cancelOffered,
        }) => ({
          id,
          kind,
          title,
          description,
          output,
          status,
          stopping,
          canCancel: cancelOffered && status === "running" && !stopping,
        }),
      ),
      approvals: [...this.#approvals.values()].map(({ item }) => item),
    };
  }

  backgroundTerminal(sessionId: string, terminalId: string): boolean {
    return (
      this.#background
        .get(sessionId)
        ?.has(taskId("terminal", sessionId, terminalId)) ?? false
    );
  }

  backgroundChild(sessionId: string): boolean {
    const child = this.#tasks.get(taskId("subagent", sessionId));
    if (child?.status !== "running") return false;
    const seen = new Set<string>();
    for (
      let task: Task | undefined = child;
      task && !seen.has(task.id);
      task = this.#tasks.get(taskId("subagent", task.parentId))
    ) {
      if (this.#background.get(task.parentId)?.has(task.id)) return true;
      seen.add(task.id);
    }
    return false;
  }

  async cancel(id: string, send: (task: Task) => Promise<void>): Promise<void> {
    const task = this.#tasks.get(id);
    if (
      !task?.visible ||
      task.status !== "running" ||
      !task.cancelOffered ||
      task.stopping
    )
      throw new Error("This task cannot be stopped");
    task.stopping = true;
    this.#changed();
    try {
      await send(task);
    } catch (error) {
      task.stopping = false;
      this.#changed();
      throw error;
    }
  }

  ask(
    sessionId: string,
    rpcId: string | number,
    title: string,
    request: ApprovalRequestDetails,
  ): Promise<ApprovalDecision | undefined> {
    if (
      this.#closed ||
      this.#tasks.get(taskId("subagent", sessionId))?.status !== "running"
    )
      return Promise.resolve(undefined);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      this.#approvals.set(requestId, {
        rpcId,
        item: {
          requestId,
          taskId: taskId("subagent", sessionId),
          title,
          request,
        },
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

  cancelRequest(rpcId: unknown): void {
    for (const [id, pending] of this.#approvals) {
      if (pending.rpcId === rpcId) this.#settle(id);
    }
  }

  disconnect(): void {
    this.#background.clear();
    for (const [id] of this.#approvals) this.#settle(id);
    for (const [id, task] of this.#tasks) {
      if (!task.visible) this.#tasks.delete(id);
      else if (task.status === "running") this.#finish(task, "interrupted");
    }
    this.#changed();
  }

  close(): void {
    this.#closed = true;
    this.disconnect();
    clearTimeout(this.#publishTimer);
    this.publish?.();
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    if (this.#closed) return;
    const child = this.#tasks.get(taskId("subagent", sessionId));
    switch (update.sessionUpdate) {
      case "subagent_update": {
        if (typeof update.sessionId !== "string") return;
        const task = this.#task("subagent", update.sessionId, sessionId);
        const title = update.title;
        if (typeof title === "string") task.title = title.slice(0, 500);
        if (typeof update.description === "string")
          task.description = update.description.slice(0, 2_000);
        this.#capabilities(task, update);
        const state = record(update.state);
        if (state) this.#state(task, state);
        break;
      }
      case "state_update":
        if (child) this.#state(child, update);
        if (Array.isArray(update.background))
          this.#setBackground(sessionId, update.background);
        break;
      case "agent_message_chunk": {
        const content = record(update.content);
        if (
          !child ||
          content?.type !== "text" ||
          typeof content.text !== "string"
        )
          return;
        child.output = (child.output + content.text).slice(-4_000);
        this.#changed(OUTPUT_PUBLISH_MS);
        return;
      }
      case "terminal_update":
      case "terminal_output_chunk": {
        if (typeof update.terminalId !== "string") return;
        const task = this.#task(
          "terminal",
          sessionId,
          sessionId,
          update.terminalId,
        );
        const shown = { title: task.title, status: task.status, cancelOffered: task.cancelOffered };
        if (typeof update.command === "string")
          task.title = update.command.slice(0, 500);
        this.#capabilities(task, update);
        const snapshot = record(update.output)?.data;
        const data = snapshot ?? update.data;
        if (typeof data === "string") {
          const output = Buffer.from(data, "base64")
            .toString("utf8")
            .replaceAll("\r\n", "\n");
          task.output = (
            (snapshot === undefined ? task.output : "") + output
          ).slice(-4_000);
        }
        const exit = record(update.exitStatus);
        if (exit) {
          const status =
            exit.exitCode === 0
              ? "completed"
              : task.stopping
                ? "cancelled"
                : exit.exitCode == null && exit.signal == null
                  ? "completed"
                  : "failed";
          this.#finish(task, status);
        }
        if (!task.visible) return;
        // Output alone, which a running command may write constantly, is published less often.
        if (shown.title === task.title && shown.status === task.status && shown.cancelOffered === task.cancelOffered) {
          this.#changed(OUTPUT_PUBLISH_MS);
          return;
        }
        break;
      }
      default:
        return;
    }
    this.#changed();
  }

  #task(
    kind: NativeTask["kind"],
    sessionId: string,
    parentId: string,
    terminalId?: string,
  ): Task {
    const id = taskId(kind, sessionId, terminalId);
    const known = this.#tasks.get(id);
    if (known) return known;
    const task: Task = {
      id,
      kind,
      sessionId,
      parentId,
      terminalId,
      output: "",
      status: "running",
      visible: kind === "subagent",
      cancelOffered: false,
      stopping: false,
    };
    this.#tasks.set(id, task);
    if (this.#tasks.size > 80) {
      // Foreground terminal output is kept briefly in case the command detaches.
      const previous =
        [...this.#tasks.values()].find((entry) => !entry.visible) ??
        [...this.#tasks.values()].find((entry) => entry.status !== "running");
      if (previous && previous !== task) this.#tasks.delete(previous.id);
    }
    return task;
  }

  #capabilities(task: Task, update: Record<string, unknown>): void {
    const capabilities = record(update.capabilities);
    if (capabilities && "cancel" in capabilities)
      task.cancelOffered =
        capabilities.cancel === true ||
        record(capabilities.cancel) !== undefined;
  }

  #state(task: Task, state: Record<string, unknown>): void {
    const status = childStatus(state);
    if (status === "running" && task.status !== "running") {
      task.status = status;
      task.stopping = false;
      task.output = "";
    } else if (status && status !== "running") {
      this.#finish(task, status);
    }
  }

  #setBackground(sessionId: string, entries: unknown[]): void {
    const next = new Set<string>();
    const previous = this.#background.get(sessionId);
    for (const raw of entries) {
      const entry = record(raw);
      if (entry?.type === "terminal" && typeof entry.terminalId === "string") {
        const task = this.#task(
          "terminal",
          sessionId,
          sessionId,
          entry.terminalId,
        );
        task.visible = true;
        if (!previous?.has(task.id)) task.status = "running";
        next.add(task.id);
      }
      if (entry?.type === "subagent" && typeof entry.sessionId === "string")
        next.add(taskId("subagent", entry.sessionId));
      if (entry?.type === "tool_call" && typeof entry.toolCallId === "string")
        next.add(JSON.stringify(["tool_call", sessionId, entry.toolCallId]));
    }
    if (next.size) this.#background.set(sessionId, next);
    else this.#background.delete(sessionId);
    for (const id of previous ?? []) {
      if (next.has(id)) continue;
      const task = this.#tasks.get(id);
      if (task?.kind === "terminal" && task.status === "running")
        this.#finish(task, task.stopping ? "cancelled" : "completed");
    }
  }

  #finish(task: Task, status: NativeTask["status"]): void {
    task.status = status;
    task.stopping = false;
    for (const [id, pending] of this.#approvals) {
      if (pending.item.taskId === task.id) this.#settle(id);
    }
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
    this.#publishTimer.unref();
  }
}
