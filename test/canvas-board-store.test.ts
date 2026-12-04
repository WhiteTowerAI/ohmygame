import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCanvasOps, CanvasOpError, type CanvasBoardContent, type CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { AssetCanvasDocument, AssetCanvasNode } from "../src/shared/contracts.js";
import type { CanvasOpsEvent } from "../src/shared/canvas-workspace.js";
import { CanvasBoardStore, type CanvasBoardTransport } from "../src/renderer/canvas-board-store.js";
import { importOldCanvasDraft } from "../src/renderer/canvas-old-drafts.js";
import { observeWorkspaceVersion } from "../src/renderer/workspace-version.js";
import { createAssetCanvasDocument } from "../src/shared/asset-canvas.js";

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

  it("undoes only its own change, keeping what the agent changed in the same node since", async () => {
    const daemon = new Daemon(), store = await daemon.open(), agent = await daemon.open();
    store.apply([{ op: "update-node", id: "brief", patch: { position: { x: 400, y: 400 } } }]);
    await settle(); daemon.deliver();
    agent.apply([{ op: "update-node", id: "brief", patch: { title: "Agent title" } }]);
    await settle(); daemon.deliver();
    store.undo();
    await settle(); daemon.deliver();
    expect(daemon.board.nodes[0]).toMatchObject({ title: "Agent title", position: { x: 0, y: 0 } });
    expect(store.state().canUndo).toBe(false);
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

  it("keeps showing the board while its file can't be read, and says why until it can", async () => {
    const daemon = new Daemon(), transport = daemon.transport(), load = transport.load;
    const store = await CanvasBoardStore.open(transport, () => {});
    transport.load = async () => { throw new Error("canvas/boards/main.json: Unexpected end of JSON input"); };
    store.receive({ boardId: "main", from: "99", revision: "100", ops: [] });
    await settle();
    expect(store.state().readError).toBe("canvas/boards/main.json: Unexpected end of JSON input");
    expect(ids(store)).toEqual(["brief", "notes"]);
    transport.load = load;
    await store.refresh();
    expect(store.state().readError).toBeUndefined();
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

describe("edits the old board editor kept in this browser", () => {
  const key = "canvas-board:project:main";
  let entries: Map<string, string>;
  beforeEach(() => {
    vi.useFakeTimers();
    observeWorkspaceVersion("project", "0");
    entries = new Map();
    vi.stubGlobal("localStorage", { getItem: (name: string) => entries.get(name) ?? null, removeItem: (name: string) => { entries.delete(name); } });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  /** A board as the old editor kept it, with its nodes' places in its layout too. */
  const kept = (nodes: unknown[]) => {
    const board = createAssetCanvasDocument();
    board.nodes = nodes as AssetCanvasDocument["nodes"];
    board.editorLayout.nodes = Object.fromEntries((nodes as AssetCanvasNode[]).map((node) => [node.id, node.position]));
    return board;
  };

  it("go on the board as one change where they still apply, and are then forgotten", async () => {
    const daemon = new Daemon();
    const base = kept([text("brief"), text("notes", 400)]);
    const local = kept([{ ...text("brief"), title: "Hero brief" }, { ...text("notes", 400), title: "Old notes" }, text("idea", 800)]);
    entries.set(key, JSON.stringify({ base, local }));
    // Since the draft was kept, the notes were removed on disk; the draft's change to them is left out.
    daemon.edit((board) => ({ ...board, nodes: board.nodes.filter((node) => node.id !== "notes") }));
    const store = await daemon.open();
    importOldCanvasDraft("project", "main", store);
    await settle();
    expect(daemon.sent).toEqual([[{ op: "add-node", node: text("idea", 800) }, { op: "update-node", id: "brief", patch: { title: "Hero brief" } }]]);
    expect(entries.has(key)).toBe(false);
    // It undoes as one change.
    daemon.deliver();
    store.undo();
    expect(ids(store)).toEqual(["brief"]);
    expect(store.state().board.nodes[0]).not.toHaveProperty("title");
  });

  it("bring nodes of earlier types up to date", async () => {
    const daemon = new Daemon();
    entries.set(key, JSON.stringify({ base: kept([]), local: kept([
      { id: "theme", type: "music", position: { x: 0, y: 400 }, data: { prompt: "harbor theme", instrumental: true, lyrics: "la" } },
      { id: "character", type: "image", position: { x: 400, y: 400 }, data: { prompt: "pixel knight", generationMode: "character-asset", params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } },
    ]) }));
    const store = await daemon.open();
    importOldCanvasDraft("project", "main", store);
    const [theme, character] = store.state().board.nodes.slice(2);
    expect(theme).toMatchObject({ type: "audio", data: { prompt: "harbor theme", params: { instrumental: true } } });
    expect(theme!.data).not.toHaveProperty("lyrics");
    expect(character!.data).toMatchObject({ prompt: expect.stringContaining("production-oriented 2D pixel art game character") });
    expect(character!.data).not.toHaveProperty("generationMode");
  });

  it("stay where they are when they can't be read, and come only from the board's own workspace", async () => {
    const daemon = new Daemon(), store = await daemon.open();
    entries.set(key, "{not json");
    importOldCanvasDraft("project", "main", store);
    expect(entries.get(key)).toBe("{not json");
    // A draft from before the project was restored belongs to another copy of its files.
    observeWorkspaceVersion("project", "restored");
    entries.set(key, JSON.stringify({ base: kept([]), local: kept([text("idea", 800)]) }));
    importOldCanvasDraft("project", "main", store);
    await settle();
    expect(daemon.sent).toEqual([]);
    expect(entries.has(key)).toBe(true);
  });
});
