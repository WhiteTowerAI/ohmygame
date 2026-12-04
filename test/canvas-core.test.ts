import { describe, expect, it } from "vitest";
import { Check } from "typebox/value";
import { applyCanvasOps, canvasDiffOps, CANVAS_OPS_SCHEMA, CanvasOpError, type CanvasBoardContent, type CanvasOp } from "../src/shared/canvas-core/ops.js";
import { MAX_ASSET_CANVAS_NODES } from "../src/shared/asset-canvas-schema.js";
import type { AssetCanvasNode } from "../src/shared/contracts.js";

const text = (id: string, x = 0): AssetCanvasNode => ({ id, type: "text", position: { x, y: 0 }, data: { text: id, instruction: "" } });
const image: AssetCanvasNode = { id: "hero", type: "image", position: { x: 400, y: 0 }, data: { prompt: "A knight", promptSource: { type: "node", nodeId: "brief" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } };
const board = (): CanvasBoardContent => ({
  id: "main", version: 2, viewport: { width: 1280, height: 720 },
  nodes: [text("brief"), image, text("notes", 800)],
  edges: [{ id: "brief-hero", source: "brief", target: "hero" }],
});
const conflict = (run: () => unknown) => {
  try { run(); } catch (cause) { return cause instanceof CanvasOpError && cause.conflict ? cause.message : `not a conflict: ${String(cause)}`; }
  return "no error";
};

describe("canvas core operations", () => {
  it("applies each operation to a copy and undoes it with the inverse", () => {
    const before = board(), copy = structuredClone(before);
    const cases: CanvasOp[][] = [
      [{ op: "add-node", node: text("idea", 1200) }],
      [{ op: "add-node", node: { id: "area", type: "group", position: { x: -20, y: -20 }, width: 500, height: 300, data: { name: "Hero" } }, index: 0 }, { op: "update-node", id: "hero", patch: { parentId: "area", position: { x: 20 } } }],
      [{ op: "update-node", id: "notes", patch: { width: 420, height: 260 } }],
      [{ op: "update-node", id: "hero", patch: { title: "Knight", data: { prompt: "A tall knight", promptSource: null, params: { aspectRatio: "16:9" } } } }],
      [{ op: "update-node", id: "hero", patch: { data: { assetId: "v2" } } }],
      [{ op: "add-edge", edge: { id: "notes-hero", source: "notes", target: "hero" } }],
      [{ op: "remove-edge", id: "brief-hero" }],
      [{ op: "update-node", id: "hero", patch: { data: { promptSource: null } } }, { op: "remove-edge", id: "brief-hero" }, { op: "remove-node", id: "brief" }],
    ];
    for (const ops of cases) {
      const { board: after, inverse } = applyCanvasOps(before, ops);
      expect(after).not.toEqual(before);
      expect(applyCanvasOps(after, inverse).board).toEqual(before);
      expect(before).toEqual(copy);
    }
    const moved = applyCanvasOps(before, cases[1]!).board;
    expect(moved.nodes[0]).toMatchObject({ id: "area" });
    expect(moved.nodes.find((node) => node.id === "hero")).toMatchObject({ parentId: "area", position: { x: 20, y: 0 } });
    expect(applyCanvasOps(before, cases[3]!).board.nodes[1]).toEqual({
      ...image, title: "Knight", data: { prompt: "A tall knight", params: { resolution: "1K", aspectRatio: "16:9" }, images: [] },
    });
    // Removing restores the node where it was, keeping the order nodes are drawn in.
    const { inverse } = applyCanvasOps(before, [{ op: "remove-node", id: "notes" }]);
    expect(inverse).toEqual([{ op: "add-node", node: before.nodes[2], index: 2 }]);
  });

  it("checks the board once all operations are applied, and leaves it unchanged when they fail", () => {
    const before = board();
    // The node goes before what read it; the board is only checked at the end.
    expect(() => applyCanvasOps(before, [{ op: "remove-node", id: "brief" }, { op: "remove-edge", id: "brief-hero" }, { op: "update-node", id: "hero", patch: { data: { promptSource: null } } }])).not.toThrow();
    expect(() => applyCanvasOps(before, [{ op: "remove-node", id: "brief" }])).toThrow(/edge brief-hero references a missing Node/);
    expect(() => applyCanvasOps(before, [{ op: "update-node", id: "hero", patch: { data: { params: { resolution: "8K" } } } }])).toThrow(/^Node hero \/data/);
    expect(() => applyCanvasOps(before, [{ op: "update-node", id: "hero", patch: { width: 300 } }])).toThrow(/image nodes size to their content/);
    expect(() => applyCanvasOps(before, [{ op: "add-node", node: { ...text("loose"), position: undefined } as unknown as AssetCanvasNode }])).toThrow(/has no position/);
    for (const patch of [{ id: "other" }, { type: "image" }, JSON.parse('{"__proto__":{"x":1}}')]) {
      expect(() => applyCanvasOps(before, [{ op: "update-node", id: "notes", patch }])).toThrow(CanvasOpError);
    }
    expect(before).toEqual(board());
  });

  it("calls an operation on something the board doesn't have, or already has, a conflict", () => {
    const before = board();
    expect(conflict(() => applyCanvasOps(before, [{ op: "update-node", id: "gone", patch: { title: "x" } }]))).toBe("The board has no node gone");
    expect(conflict(() => applyCanvasOps(before, [{ op: "remove-edge", id: "gone" }]))).toBe("The board has no edge gone");
    expect(conflict(() => applyCanvasOps(before, [{ op: "add-node", node: text("notes") }]))).toBe("The board already has node notes");
    expect(conflict(() => applyCanvasOps(before, [{ op: "add-edge", edge: { id: "brief-hero", source: "notes", target: "hero" } }]))).toBe("The board already has edge brief-hero");
  });

  it("gives the same board whichever of two clients' operations on different nodes lands first", () => {
    const first: CanvasOp[] = [{ op: "update-node", id: "hero", patch: { position: { x: 500, y: 40 }, data: { params: { aspectRatio: "16:9" } } } }];
    const second: CanvasOp[] = [{ op: "update-node", id: "hero", patch: { data: { prompt: "A green knight" } } }, { op: "update-node", id: "notes", patch: { data: { text: "Later" } } }, { op: "add-node", node: text("idea", 1200) }];
    const one = applyCanvasOps(applyCanvasOps(board(), first).board, second).board;
    const other = applyCanvasOps(applyCanvasOps(board(), second).board, first).board;
    expect(one).toEqual(other);
    expect(one.nodes.find((node) => node.id === "hero")).toMatchObject({ position: { x: 500, y: 40 }, data: { prompt: "A green knight", params: { aspectRatio: "16:9" } } });
  });

  it("refuses to take a board past its node limit", () => {
    const full: CanvasBoardContent = { ...board(), edges: [], nodes: Array.from({ length: MAX_ASSET_CANVAS_NODES }, (_, index) => text(`n${index}`, index * 10)) };
    expect(() => applyCanvasOps(full, [{ op: "update-node", id: "n0", patch: { title: "First" } }])).not.toThrow();
    expect(() => applyCanvasOps(full, [{ op: "add-node", node: text("one-more") }])).toThrow(/\/nodes: .*2000/);
  });

  it("works out the operations between two boards, sending only what changed", () => {
    const before = board();
    const after: CanvasBoardContent = {
      ...before,
      nodes: [
        { ...text("brief"), position: { x: 0, y: 40 } },
        { ...image, title: "Knight", data: { ...image.data, promptSource: undefined, params: { ...image.data.params, aspectRatio: "16:9" } } } as AssetCanvasNode,
        { id: "notes", type: "group", position: { x: 800, y: 0 }, width: 500, height: 400, data: { name: "Notes" } },
        text("idea", 1200),
      ],
      edges: [{ id: "brief-hero", source: "brief", target: "hero", label: "reads" } as CanvasBoardContent["edges"][number]],
    };
    const ops = canvasDiffOps(before, after);
    expect(applyCanvasOps(before, ops, { check: false }).board).toEqual(after);
    expect(ops).toEqual([
      { op: "remove-edge", id: "brief-hero" },
      // A node that changed type goes and comes back where it is.
      { op: "remove-node", id: "notes" },
      { op: "add-node", node: after.nodes[2], index: 2 },
      { op: "add-node", node: after.nodes[3], index: 3 },
      { op: "update-node", id: "brief", patch: { position: { y: 40 } } },
      { op: "update-node", id: "hero", patch: { title: "Knight", data: { promptSource: null, params: { aspectRatio: "16:9" } } } },
      { op: "add-edge", edge: after.edges[0] },
    ]);
    expect(canvasDiffOps(before, board())).toEqual([]);
  });

  it("describes the operations a request may carry", () => {
    expect(Check(CANVAS_OPS_SCHEMA, [{ op: "update-node", id: "hero", patch: { title: "Knight" } }, { op: "add-node", node: text("idea"), index: 0 }])).toBe(true);
    for (const ops of [[], [{ op: "move", id: "hero" }], [{ op: "remove-node", id: "hero", extra: true }], [{ op: "update-node", id: "hero", patch: null }], [{ op: "add-node", node: {} }]])
      expect(Check(CANVAS_OPS_SCHEMA, ops)).toBe(false);
  });
});
