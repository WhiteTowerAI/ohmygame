import type { ApprovalDecision, ApprovalRequestDetails } from "../../shared/agent-runtimes.js";
import type { NativeActivity, NativeTask } from "../../shared/contracts.js";
import { record } from "./driver-context.js";
import type { NativeActivityStore } from "./native-activity.js";

/** A thread Codex started for a subagent of this conversation's thread, or of another subagent. */
export interface CodexChild {
  threadId: string;
  title: string;
  /** Started while planning, so it may only read too. */
  readOnly: boolean;
  /** Its running turn, to stop it with. */
  turnId?: string;
  /** The turn of the conversation's thread the running turn works for. */
  rootTurnId?: string;
}

interface Command {
  threadId: string;
  itemId: string;
  turnId?: string;
  processId?: string;
  command: string;
  output: string;
  /** It outlived its turn, so it shows as a task. */
  background: boolean;
}

/** What the tracker asks of the app server. */
export interface CodexTaskControl {
  /** Routes a subagent thread's messages to this conversation. */
  bind(threadId: string): void;
  /** The thread's commands still running, by item. */
  terminals(threadId: string): Promise<Array<{ itemId: string; processId?: string }>>;
  terminate(threadId: string, processId: string): Promise<void>;
  interrupt(threadId: string, turnId: string): Promise<void>;
}

/** How often running background commands are checked, as Codex may not report a command's end. */
const TERMINAL_POLL_MS = 2_000;
const MAX_COMMAND_OUTPUT = 4_000;
/** Commands of finished turns that never reported their end are dropped after this many. */
const MAX_COMMANDS = 200;

const subagentTask = (threadId: string) => `subagent:${threadId}`;
const terminalTask = (threadId: string, itemId: string) => `terminal:${threadId}:${itemId}`;

/**
 * Follows Codex's subagents and background commands across turns, from the
 * app server's notifications for the conversation's thread and its subagents'
 * threads, and shows them as the conversation's native tasks.
 */
export class CodexTasks {
  readonly #children = new Map<string, CodexChild>();
  readonly #commands = new Map<string, Command>();
  #poll?: ReturnType<typeof setTimeout>;
  #polling = false;
  #closed = false;

  constructor(
    private readonly store: NativeActivityStore,
    private readonly control: CodexTaskControl,
  ) {}

  child(threadId: unknown): CodexChild | undefined {
    return typeof threadId === "string" ? this.#children.get(threadId) : undefined;
  }

  get hasBackgroundWork(): boolean {
    return this.store.hasRunningTasks;
  }

  snapshot(): NativeActivity {
    return this.store.snapshot();
  }

  answer(requestId: string, decision: ApprovalDecision): boolean {
    return this.store.answer(requestId, decision);
  }

  /**
   * Reads one notification of the conversation's thread (`root`) or a subagent's.
   * `readOnly` says whether the root's current turn is a planning one.
   */
  notification(root: string, method: string, params: Record<string, unknown>, readOnly: boolean): void {
    if (this.#closed) return;
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId || (threadId !== root && !this.#children.has(threadId))) return;
    const child = this.#children.get(threadId);
    switch (method) {
      case "item/started":
      case "item/completed": {
        const item = record(params.item);
        if (!item) return;
        if (item.type === "subAgentActivity" || item.type === "collabAgentToolCall")
          this.#subagentItem(threadId, item, child?.readOnly ?? readOnly);
        else if (item.type === "commandExecution")
          this.#commandItem(threadId, params.turnId, item, method === "item/completed");
        else if (child && item.type === "agentMessage" && method === "item/completed" && typeof item.text === "string")
          this.store.output(subagentTask(threadId), `${item.text}\n`);
        return;
      }
      case "item/commandExecution/outputDelta": {
        const command = typeof params.itemId === "string" ? this.#commands.get(params.itemId) : undefined;
        if (!command || typeof params.delta !== "string") return;
        command.output = (command.output + params.delta).slice(-MAX_COMMAND_OUTPUT);
        if (command.background) this.store.output(terminalTask(command.threadId, command.itemId), params.delta);
        return;
      }
      case "turn/started": {
        const turn = record(params.turn);
        if (!child || typeof turn?.id !== "string") return;
        child.turnId = turn.id;
        child.rootTurnId = typeof turn.rootTurnId === "string" ? turn.rootTurnId : undefined;
        this.store.run(subagentTask(threadId), "subagent", { title: child.title, canCancel: true });
        return;
      }
      case "turn/completed": {
        const turn = record(params.turn);
        const turnId = typeof turn?.id === "string" ? turn.id : undefined;
        this.#detach(threadId, turnId);
        if (!child || (turnId && child.turnId && turnId !== child.turnId)) return;
        child.turnId = undefined;
        this.store.offerCancel(subagentTask(threadId), false);
        this.store.finish(subagentTask(threadId), turn?.status === "failed" ? "failed" : turn?.status === "interrupted" ? "cancelled" : "completed");
        return;
      }
      case "thread/closed":
        if (child) this.store.finish(subagentTask(threadId), "interrupted");
        return;
      case "serverRequest/resolved":
        this.store.withdraw(params.requestId);
        return;
    }
  }

  /** Asks the person about a subagent's request; no decision once it stops. */
  ask(threadId: string, rpcId: string | number, request: ApprovalRequestDetails): Promise<ApprovalDecision | undefined> {
    const child = this.#children.get(threadId);
    if (!child) return Promise.resolve(undefined);
    return this.store.ask(subagentTask(threadId), rpcId, child.title, request);
  }

  async cancel(id: string): Promise<void> {
    const command = [...this.#commands.values()].find((entry) => entry.background && terminalTask(entry.threadId, entry.itemId) === id);
    if (command) {
      const processId = command.processId;
      await this.store.cancel(id, async () => {
        if (!processId) throw new Error("Codex has not identified this command's process");
        await this.control.terminate(command.threadId, processId);
        this.#schedulePoll(0);
      });
      return;
    }
    const child = [...this.#children.values()].find((entry) => subagentTask(entry.threadId) === id);
    const turnId = child?.turnId;
    await this.store.cancel(id, async () => {
      if (!child || !turnId) throw new Error("This task cannot be stopped");
      await this.control.interrupt(child.threadId, turnId);
    });
  }

  /** Stops what still runs, as the conversation lets go of the server it runs on. */
  async stopAll(): Promise<void> {
    const stops: Array<Promise<unknown>> = [];
    for (const command of this.#commands.values())
      if (command.background && command.processId)
        stops.push(this.control.terminate(command.threadId, command.processId));
    for (const child of this.#children.values())
      if (child.turnId) stops.push(this.control.interrupt(child.threadId, child.turnId));
    await Promise.allSettled(stops);
  }

  /** The app server went away, and with it everything it ran. */
  disconnect(): void {
    clearTimeout(this.#poll);
    this.#poll = undefined;
    this.#commands.clear();
    for (const child of this.#children.values()) child.turnId = undefined;
    this.store.disconnect();
  }

  close(): void {
    this.#closed = true;
    this.disconnect();
    this.store.close();
  }

  #subagentItem(threadId: string, item: Record<string, unknown>, readOnly: boolean): void {
    if (item.type === "subAgentActivity") {
      const agent = item.agentThreadId;
      if (typeof agent !== "string" || !agent) return;
      if (item.kind === "started") this.#register(agent, agentTitle(item.agentPath), readOnly);
      // A subagent that ends after its parent's turn reports it here, after its own turn's end.
      else if (item.kind === "interrupted") this.store.finish(subagentTask(agent), "cancelled");
      return;
    }
    if (item.tool === "spawnAgent" && Array.isArray(item.receiverThreadIds))
      for (const agent of item.receiverThreadIds)
        if (typeof agent === "string" && agent) this.#register(agent, promptTitle(item.prompt), readOnly);
    const states = record(item.agentsStates);
    for (const [agent, raw] of Object.entries(states ?? {})) {
      const status = collabStatus(record(raw)?.status);
      if (status && this.#children.get(agent)?.turnId === undefined) this.store.finish(subagentTask(agent), status);
    }
  }

  #register(threadId: string, title: string, readOnly: boolean): void {
    if (this.#children.has(threadId)) return;
    this.#children.set(threadId, { threadId, title, readOnly });
    this.control.bind(threadId);
    this.store.run(subagentTask(threadId), "subagent", { title });
  }

  #commandItem(threadId: string, turnId: unknown, item: Record<string, unknown>, completed: boolean): void {
    const itemId = item.id;
    if (typeof itemId !== "string") return;
    let command = this.#commands.get(itemId);
    if (!completed) {
      if (command || item.status !== "inProgress") return;
      command = {
        threadId,
        itemId,
        ...(typeof turnId === "string" ? { turnId } : {}),
        command: commandText(item.command),
        output: "",
        background: false,
      };
      this.#commands.set(itemId, command);
      this.#trim();
    }
    if (!command) return;
    if (typeof item.processId === "string" && item.processId) {
      command.processId = item.processId;
      if (command.background) this.store.offerCancel(terminalTask(threadId, itemId), true);
    }
    if (!completed) return;
    this.#commands.delete(itemId);
    if (!command.background) return;
    const id = terminalTask(threadId, itemId);
    if (typeof item.aggregatedOutput === "string" && !command.output) this.store.output(id, item.aggregatedOutput);
    this.store.finish(id, item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0) ? "failed" : "completed");
  }

  /** A turn's commands that outlived it and carry on as tasks. */
  backgroundCommands(threadId: string, turnId: string): string[] {
    return [...this.#commands.values()]
      .filter((command) => command.background && command.threadId === threadId && command.turnId === turnId)
      .map(({ itemId }) => itemId);
  }

  /** Commands still running when their turn ended carry on in the background. */
  #detach(threadId: string, turnId: string | undefined): void {
    let detached = false;
    for (const command of this.#commands.values()) {
      if (command.threadId !== threadId || command.background || (turnId && command.turnId && command.turnId !== turnId)) continue;
      command.background = true;
      detached = true;
      this.store.run(terminalTask(threadId, command.itemId), "terminal", {
        title: command.command,
        output: command.output,
        canCancel: Boolean(command.processId),
      });
    }
    if (detached) this.#schedulePoll(0);
  }

  #trim(): void {
    if (this.#commands.size <= MAX_COMMANDS) return;
    const stale = [...this.#commands.values()].find(({ background }) => !background);
    if (stale) this.#commands.delete(stale.itemId);
  }

  #schedulePoll(delay = TERMINAL_POLL_MS): void {
    if (this.#closed || this.#polling) return;
    clearTimeout(this.#poll);
    this.#poll = setTimeout(() => void this.#check(), delay);
    this.#poll.unref?.();
  }

  /** Codex can end a turn without reporting the end of a command whose shell already exited. */
  async #check(): Promise<void> {
    this.#poll = undefined;
    const threads = new Set([...this.#commands.values()].filter(({ background }) => background).map(({ threadId }) => threadId));
    if (!threads.size) return;
    this.#polling = true;
    try {
      for (const threadId of threads) {
        let live: Array<{ itemId: string; processId?: string }>;
        try {
          live = await this.control.terminals(threadId);
        } catch {
          // Without the list, each command's own end is what tells.
          continue;
        }
        const running = new Map(live.map((entry) => [entry.itemId, entry.processId]));
        for (const command of [...this.#commands.values()]) {
          if (command.threadId !== threadId || !command.background) continue;
          const id = terminalTask(threadId, command.itemId);
          if (!running.has(command.itemId)) {
            this.#commands.delete(command.itemId);
            this.store.finish(id, "completed");
            continue;
          }
          const processId = running.get(command.itemId);
          if (processId && !command.processId) {
            command.processId = processId;
            this.store.offerCancel(id, true);
          }
        }
      }
    } finally {
      this.#polling = false;
    }
    if (!this.#closed && [...this.#commands.values()].some(({ background }) => background)) this.#schedulePoll();
  }
}

/** A command as the person would type it, without the shell Codex wraps it in. */
export function commandText(value: unknown): string {
  const text = Array.isArray(value)
    ? value.map(String).join(" ")
    : typeof value === "string"
      ? value
      : "";
  const wrapped = text.match(/^\S*\/(?:ba|z)?sh -l?c (["'])([\s\S]*)\1$/);
  return wrapped ? wrapped[2]! : text;
}

function agentTitle(path: unknown): string {
  const name = typeof path === "string" ? path.split("/").filter(Boolean).at(-1) : undefined;
  return name && name !== "root" ? name : "Codex subagent";
}

function promptTitle(prompt: unknown): string {
  const line = typeof prompt === "string" ? prompt.trim().split("\n")[0]?.trim() : "";
  return line ? line.slice(0, 80) : "Codex subagent";
}

function collabStatus(status: unknown): Exclude<NativeTask["status"], "running"> | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "interrupted":
    case "shutdown":
      return "cancelled";
    case "errored":
    case "notFound":
      return "failed";
    default:
      return undefined;
  }
}
