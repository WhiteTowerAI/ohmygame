import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCanvasOps, CanvasOpError, type CanvasBoardContent, type CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { AssetCanvasNode } from "../src/shared/contracts.js";
import type { CanvasOpsEvent } from "../src/shared/canvas-workspace.js";
import { CanvasBoardStore, type CanvasBoardTransport } from "../src/renderer/canvas-board-store.js";

const text = (id: string, x = 0): AssetCanvasNode => ({ id, type: "text", position: { x, y: 0 }, data: { text: id, instruction: "" } });

/** The daemon in small: it applies operations to its board in turn and tells every window, as `/canvas/events` does. */
class Daemon {
  board: CanvasBoardContent = { id: "main", version: 2, viewport: { width: 1280, height: 720 }, nodes: [text("brief"), text("notes", 400)], edges: [] };
  revision = 1;
  sent: CanvasOp[][] = [];
  windows: CanvasBoardStore[] = [];
  /** Events wait here until `deliver`, as they would on the stream. */
  events: CanvasOpsEvent[] = [];
  apply(ops: readonly CanvasOp[], batch?: string) {
    let next: CanvasBoardContent;
    try { next = applyCanvasOps(this.board, ops).board; }
    catch (cause) { throw Object.assign(new Error((cause as Error).message), { status: cause instanceof CanvasOpError && cause.conflict ? 409 : 400 }); }
    const from = String(this.revision);
    this.board = next;
    this.revision++;
    this.events.push({ boardId: "main", from, revision: String(this.revision), ops, ...(batch ? { batch } : {}) });
    return { from, revision: String(this.revision) };
  }
  /** Changes the board's file, as an edit outside the app does. */
  edit(change: (board: CanvasBoardContent) => CanvasBoardContent) { this.board = change(this.board); this.revision++; }
  transport(): CanvasBoardTransport {
    return {
      load: async (known) => known === String(this.revision) ? undefined : { board: structuredClone(this.board), revision: String(this.revision) },
      send: async (ops, batch) => { this.sent.push([...ops]); return this.apply(ops, batch); },
    };
  }
  async open(errors: string[] = []) {
    const store = await CanvasBoardStore.open(this.transport(), (message) => errors.push(message));
    this.windows.push(store);
    return store;
  }
  deliver() { for (const event of this.events.splice(0)) for (const window of this.windows) window.receive(event); }
}

const settle = async () => { await vi.runAllTimersAsync(); };
const ids = (store: CanvasBoardStore) => store.state().board.nodes.map((node) => node.id);
const textOf = (store: CanvasBoardStore, id: string) => (store.state().board.nodes.find((node) => node.id === id)?.data as { text?: string } | undefined)?.text;

describe("canvas board store", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows a change at once, sends it as operations and keeps the board the daemon confirms", async () => {
    const daemon = new Daemon(), store = await daemon.open();
    const seen = vi.fn();
    store.subscribe(seen);
    const before = store.state().board.nodes[1];
    store.apply([{ op: "update-node", id: "brief", patch: { position: { x: 40 } } }]);
    expect(store.state().board.nodes[0]!.position).toEqual({ x: 40, y: 0 });
    // A node that didn't change keeps its object, so its body isn't drawn again.
    expect(store.state().board.nodes[1]).toBe(before);
    expect(seen).toHaveBeenCalledTimes(1);
    await settle();
    expect(daemon.sent).toEqual([[{ op: "update-node", id: "brief", patch: { position: { x: 40 } } }]]);
    daemon.deliver();
    expect(store.state().board).toEqual(daemon.board);
    expect(() => store.apply([{ op: "remove-node", id: "gone" }])).toThrow("The board has no node gone");
  });

  it("brings two windows to the same board whichever change lands first", async () => {
    const daemon = new Daemon(), one = await daemon.open(), other = await daemon.open();
    one.apply([{ op: "update-node", id: "brief", patch: { data: { text: "From one" } } }]);
    other.apply([{ op: "add-node", node: text("idea", 800) }]);
    await settle();
    // The second change was applied after the first, which `other` hasn't heard of yet: its events bring both.
    daemon.deliver();
    await settle();
    for (const window of [one, other]) {
      expect(window.state().board).toEqual(daemon.board);
      expect(textOf(window, "brief")).toBe("From one");
      expect(ids(window)).toEqual(["brief", "notes", "idea"]);
    }
  });

  it("sends a run of typing together and undoes it as one", async () => {
    const daemon = new Daemon(), store = await daemon.open();
    for (const typed of ["H", "Hi", "Hi!"]) store.apply([{ op: "update-node", id: "notes", patch: { data: { text: typed } } }], { coalesce: "text:notes" });
    expect(textOf(store, "notes")).toBe("Hi!");
    await settle();
    expect(daemon.sent).toHaveLength(1);
    daemon.deliver();
    store.settle();
    store.apply([{ op: "update-node", id: "brief", patch: { title: "Brief" } }]);
    await settle(); daemon.deliver();
    store.undo();
    expect(store.state().board.nodes[0]!.title).toBeUndefined();
    store.undo();
    expect(textOf(store, "notes")).toBe("notes");
    expect(store.state()).toMatchObject({ canUndo: false, canRedo: true });
    await settle(); daemon.deliver();
    expect(textOf({ state: () => ({ board: daemon.board }) } as CanvasBoardStore, "notes")).toBe("notes");
    store.redo();
    expect(textOf(store, "notes")).toBe("Hi!");
  });

  it("drops a change that no longer applies after another window's, and says why", async () => {
    const daemon = new Daemon(), errors: string[] = [], one = await daemon.open(errors), other = await daemon.open();
    other.apply([{ op: "remove-node", id: "notes" }]);
    await settle();
    // `one` is still typing in the node the other window removed.
    one.apply([{ op: "update-node", id: "notes", patch: { data: { text: "Late" } } }], { coalesce: "text:notes" });
    daemon.deliver();
    expect(ids(one)).toEqual(["brief"]);
    expect(errors).toEqual(["The board has no node notes"]);
    await settle();
    expect(daemon.sent).toHaveLength(1);
  });

  it("reads the board again after a gap in its events or a change to its file", async () => {
    const daemon = new Daemon(), store = await daemon.open();
    daemon.edit((board) => ({ ...board, nodes: [...board.nodes, text("outside", 900)] }));
    await store.refresh();
    expect(ids(store)).toEqual(["brief", "notes", "outside"]);
    // An event from a revision this window never had means it missed one.
    daemon.edit((board) => ({ ...board, nodes: board.nodes.slice(1) }));
    store.receive({ boardId: "main", from: "99", revision: "100", ops: [] });
    await settle();
    expect(ids(store)).toEqual(["notes", "outside"]);
  });

  it("keeps what this window hasn't sent when the board is read again", async () => {
    const daemon = new Daemon(), store = await daemon.open();
    store.apply([{ op: "update-node", id: "brief", patch: { data: { text: "Typing" } } }], { coalesce: "text:brief" });
    daemon.edit((board) => ({ ...board, nodes: [...board.nodes, text("outside", 900)] }));
    await store.refresh();
    expect(ids(store)).toEqual(["brief", "notes", "outside"]);
    expect(textOf(store, "brief")).toBe("Typing");
    await store.flush();
    expect((daemon.board.nodes[0]!.data as { text: string }).text).toBe("Typing");
  });

  it("puts back a change the daemon refused and reads the board again on a conflict", async () => {
    const daemon = new Daemon(), errors: string[] = [], store = await daemon.open(errors);
    // The node is gone on disk, but this window doesn't know yet.
    daemon.edit((board) => ({ ...board, nodes: [board.nodes[0]!] }));
    store.apply([{ op: "update-node", id: "notes", patch: { title: "Notes" } }]);
    await settle();
    expect(errors).toEqual(["The board has no node notes"]);
    expect(ids(store)).toEqual(["brief"]);
  });
});
