import { applyCanvasOps, type CanvasBoardContent, type CanvasOp } from "../shared/canvas-core/ops.js";
import type { CanvasOpsEvent } from "../shared/canvas-workspace.js";

/** How a board store reaches the daemon. */
export interface CanvasBoardTransport {
  /** The board as the daemon has it now; undefined when it is still at `knownRevision`. */
  load(knownRevision?: string): Promise<{ board: CanvasBoardContent; revision: string } | undefined>;
  send(ops: readonly CanvasOp[], batch: string): Promise<{ from: string; revision: string }>;
}

export interface CanvasBoardState {
  board: CanvasBoardContent;
  canUndo: boolean;
  canRedo: boolean;
  /** Why the board couldn't be read again, as when its file was left invalid; the board shown is the last one read. */
  readError?: string;
}

interface Batch { id: string; ops: CanvasOp[]; state: "waiting" | "sending" | "sent"; coalesce?: string }
interface Step { ops: CanvasOp[]; inverse: CanvasOp[]; coalesce?: string }

/** How long typing waits before it is sent, gathering what follows into the same change. */
const COALESCE_DELAY = 400;
/** How long a change the daemon applied may wait for its event before the board is read again. */
const EVENT_DELAY = 2_000;
const MAX_UNDO = 200;

/**
 * One board as the daemon last confirmed it, with this editor's changes on top until the daemon has applied them.
 * Changes show at once and go to the daemon one batch at a time, as operations; what others change arrives as
 * the daemon's events, in order. A gap in those events, or a change to the board's file, reads the board again.
 * Changes not sent yet are applied again on top, and any that no longer apply are dropped and reported.
 * Undo and redo send the operations that reverse a change.
 */
export class CanvasBoardStore {
  readonly #transport: CanvasBoardTransport;
  readonly #session = crypto.randomUUID();
  readonly #onError: (message: string) => void;
  readonly #listeners = new Set<() => void>();
  readonly #seen: string[] = [];
  #confirmed: CanvasBoardContent;
  #revision: string;
  #pending: Batch[] = [];
  #undo: Step[] = [];
  #redo: Step[] = [];
  #state: CanvasBoardState;
  #count = 0;
  #sending: Promise<void> | undefined;
  #loading: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stall: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #readError: string | undefined;

  constructor(transport: CanvasBoardTransport, initial: { board: CanvasBoardContent; revision: string }, onError: (message: string) => void) {
    this.#transport = transport;
    this.#onError = onError;
    this.#confirmed = initial.board;
    this.#revision = initial.revision;
    this.#remember(initial.revision);
    this.#state = this.#snapshot(initial.board);
  }

  static async open(transport: CanvasBoardTransport, onError: (message: string) => void): Promise<CanvasBoardStore> {
    const initial = await transport.load();
    if (!initial) throw new Error("The board could not be read");
    return new CanvasBoardStore(transport, initial, onError);
  }

  get boardId(): string { return this.#confirmed.id; }
  readonly subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  readonly state = (): CanvasBoardState => this.#state;

  /**
   * Shows a change at once and sends it. Throws, changing nothing, when it can't apply to the board as shown.
   * Changes with the same `coalesce` key in a row, such as typing, are sent together and undone as one.
   */
  apply(ops: readonly CanvasOp[], { coalesce, undoable = true }: { coalesce?: string; undoable?: boolean } = {}): void {
    if (!ops.length) return;
    const { board, inverse } = applyCanvasOps(this.#state.board, ops);
    const last = this.#pending.at(-1);
    if (coalesce && last?.state === "waiting" && last.coalesce === coalesce) last.ops.push(...ops);
    else this.#pending.push({ id: `${this.#session}:${++this.#count}`, ops: [...ops], state: "waiting", ...(coalesce ? { coalesce } : {}) });
    if (undoable) {
      const top = this.#undo.at(-1);
      if (coalesce && top?.coalesce === coalesce) { top.ops.push(...ops); top.inverse.unshift(...inverse); }
      else { this.#undo.push({ ops: [...ops], inverse, ...(coalesce ? { coalesce } : {}) }); if (this.#undo.length > MAX_UNDO) this.#undo.shift(); }
      this.#redo = [];
    }
    this.#show(board);
    this.#schedule(coalesce ? COALESCE_DELAY : 0);
  }

  undo(): void { this.#step(this.#undo, this.#redo, "inverse"); }
  redo(): void { this.#step(this.#redo, this.#undo, "ops"); }
  /** Ends a run of changes with one `coalesce` key, so the next one is undone on its own. */
  settle(): void {
    const top = this.#undo.at(-1);
    if (top?.coalesce) delete top.coalesce;
    const last = this.#pending.at(-1);
    if (last?.coalesce) delete last.coalesce;
    this.#schedule(0);
  }

  /** An event from the daemon: another change to this board, or one of this editor's, now applied. */
  receive(event: CanvasOpsEvent): void {
    if (this.#closed || event.boardId !== this.boardId) return;
    if (event.from === this.#revision) {
      this.#confirmed = applyCanvasOps(this.#confirmed, event.ops, { check: false }).board;
      this.#advance(event.revision);
      if (event.batch) this.#pending = this.#pending.filter((batch) => batch.id !== event.batch);
      this.#rebase();
    } else if (!this.#seen.includes(event.revision)) void this.refresh();
  }

  /**
   * Reads the board again, as after its file changed, once the change being sent has arrived. When it can't be
   * read, `readError` says why until a later read succeeds.
   */
  refresh(): Promise<void> {
    this.#loading ??= (async () => {
      try {
        await this.#sending;
        const loaded = await this.#transport.load(this.#revision);
        if (this.#closed) return;
        const failed = this.#readError !== undefined;
        this.#readError = undefined;
        if (!loaded) { if (failed) this.#show(this.#state.board); return; }
        this.#confirmed = loaded.board;
        this.#advance(loaded.revision);
        // What was sent is on disk now.
        this.#pending = this.#pending.filter((batch) => batch.state === "waiting");
        this.#rebase();
      } catch (cause) {
        if (this.#closed) return;
        this.#readError = cause instanceof Error ? cause.message : String(cause);
        this.#show(this.#state.board);
      } finally { this.#loading = undefined; }
    })();
    return this.#loading;
  }

  /** Sends what is waiting and resolves once the daemon has it, as before closing. */
  async flush(): Promise<void> {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = undefined; }
    while (this.#pending.some((batch) => batch.state === "waiting") || this.#sending) {
      void this.#send();
      await this.#sending;
    }
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#stall);
    this.#listeners.clear();
  }

  #step(from: Step[], to: Step[], direction: "ops" | "inverse"): void {
    const step = from.pop();
    if (!step) return;
    try { this.apply(step[direction], { undoable: false }); }
    catch (cause) {
      this.#show(this.#state.board);
      this.#onError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    delete step.coalesce;
    to.push(step);
    this.#show(this.#state.board);
  }

  #schedule(delay: number): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#send(); }, delay);
  }

  #send(): Promise<void> | undefined {
    if (this.#sending || this.#closed) return this.#sending;
    // In order: a batch still gathering typing holds back the ones after it.
    const batch = this.#pending.find((candidate) => candidate.state === "waiting");
    if (!batch || (batch.coalesce && this.#timer)) return undefined;
    batch.state = "sending";
    this.#sending = (async () => {
      try {
        const { from, revision } = await this.#transport.send(batch.ops, batch.id);
        if (!this.#pending.includes(batch)) return;
        batch.state = "sent";
        if (from === this.#revision) {
          this.#confirmed = applyCanvasOps(this.#confirmed, batch.ops, { check: false }).board;
          this.#advance(revision);
          this.#pending = this.#pending.filter((candidate) => candidate !== batch);
          this.#rebase();
        } else {
          // Others' changes came first; their events bring this one too, or the board is read again.
          clearTimeout(this.#stall);
          this.#stall = setTimeout(() => { if (this.#pending.includes(batch)) void this.refresh(); }, EVENT_DELAY);
        }
      } catch (cause) {
        this.#pending = this.#pending.filter((candidate) => candidate !== batch);
        this.#rebase();
        this.#onError(cause instanceof Error ? cause.message : String(cause));
        // The daemon's board may differ from what this editor assumed.
        if ((cause as { status?: number }).status === 409) void this.refresh();
      } finally { this.#sending = undefined; }
      if (this.#pending.some((candidate) => candidate.state === "waiting")) void this.#send();
    })();
    return this.#sending;
  }

  /** Shows the confirmed board with this editor's changes on top, dropping those that no longer apply. */
  #rebase(): void {
    let board = this.#confirmed;
    const dropped: string[] = [];
    this.#pending = this.#pending.filter((batch) => {
      try { board = applyCanvasOps(board, batch.ops).board; return true; }
      catch (cause) {
        // A change already sent stays until the daemon's answer; the daemon decides whether it applied.
        if (batch.state !== "waiting") return true;
        dropped.push(cause instanceof Error ? cause.message : String(cause));
        return false;
      }
    });
    this.#show(board);
    if (dropped.length) this.#onError(dropped[0]!);
  }

  #advance(revision: string): void {
    this.#revision = revision;
    this.#remember(revision);
  }

  #remember(revision: string): void {
    this.#seen.push(revision);
    if (this.#seen.length > 50) this.#seen.shift();
  }

  #show(board: CanvasBoardContent): void {
    this.#state = this.#snapshot(board);
    for (const listener of [...this.#listeners]) listener();
  }

  #snapshot(board: CanvasBoardContent): CanvasBoardState {
    return { board, canUndo: this.#undo.length > 0, canRedo: this.#redo.length > 0, ...(this.#readError ? { readError: this.#readError } : {}) };
  }
}
