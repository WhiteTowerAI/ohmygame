import { describe, expect, it } from "vitest";
import {
  createAssetCanvasDocument,
  isAssetCanvasDocument,
} from "../src/shared/asset-canvas.js";
import type {
  AssetCanvasDocument,
  AssetCanvasNode,
} from "../src/shared/contracts.js";
import { mergeCanvasDocument } from "../src/shared/canvas-workspace.js";

function canvas(): AssetCanvasDocument {
  const board = createAssetCanvasDocument();
  board.nodes = [
    {
      id: "background",
      type: "image",
      position: { x: 10, y: 20 },
      data: {
        prompt: "A garage",
        params: { resolution: "2K", aspectRatio: "16:9" },
        images: [],
      },
    },
  ];
  board.editorLayout.nodes.background = board.nodes[0]!.position;
  return board;
}

function convert(board: AssetCanvasDocument, assetId = "garage"): void {
  board.nodes[0] = {
    ...board.nodes[0]!,
    type: "asset",
    data: { assetId, mediaType: "image" },
  };
}

function concurrentImageReference(side: "local" | "remote") {
  const base = canvas();
  const target: Extract<AssetCanvasNode, { type: "image" }> = {
    id: "target",
    type: "image",
    position: { x: 500, y: 20 },
    data: {
      prompt: "Use the background as a reference",
      params: { resolution: "2K", aspectRatio: "16:9" },
      images: [],
    },
  };
  base.nodes.push(target);
  base.editorLayout.nodes.target = target.position;
  const local = structuredClone(base),
    remote = structuredClone(base);
  const converted = side === "local" ? local : remote;
  const referenced = side === "local" ? remote : local;
  referenced.nodes[1] = {
    ...target,
    data: {
      ...target.data,
      images: [{ type: "node", nodeId: "background" }],
    },
  };
  return { base, local, remote, converted, referenced };
}

// React Flow serialization and agent JSON writes can use different object key orders.
function reorder(node: AssetCanvasNode): AssetCanvasNode {
  return {
    data: Object.fromEntries(Object.entries(node.data).reverse()),
    position: { y: node.position.y, x: node.position.x },
    type: node.type,
    id: node.id,
  } as AssetCanvasNode;
}

describe("canvas node type changes", () => {
  it.each(["local", "remote"] as const)(
    "adopts a %s conversion when the other node is unchanged",
    (side) => {
      const base = canvas(),
        local = structuredClone(base),
        remote = structuredClone(base);
      const changed = side === "local" ? local : remote;
      const unchanged = side === "local" ? remote : local;
      unchanged.nodes[0] = reorder(unchanged.nodes[0]!);
      convert(changed);

      const merged = mergeCanvasDocument(base, local, remote)!;
      expect(merged.nodes[0]).toEqual(changed.nodes[0]);
      expect(merged.nodes[0]!.data).not.toHaveProperty("prompt");
      expect(isAssetCanvasDocument(merged)).toBe(true);
    },
  );

  it("accepts identical conversions on both sides with different object key orders", () => {
    const base = canvas(),
      local = structuredClone(base),
      remote = structuredClone(base);
    convert(local);
    convert(remote);
    remote.nodes[0] = reorder(remote.nodes[0]!);

    const merged = mergeCanvasDocument(base, local, remote)!;
    expect(merged.nodes[0]).toEqual(local.nodes[0]);
    expect(isAssetCanvasDocument(merged)).toBe(true);
  });

  it.each(["local", "remote"] as const)(
    "preserves a conflict when a %s conversion competes with an edit",
    (side) => {
      const base = canvas(),
        local = structuredClone(base),
        remote = structuredClone(base);
      convert(side === "local" ? local : remote);
      (side === "local" ? remote : local).nodes[0]!.title = "My background";

      expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
    },
  );

  it("preserves a conflict between different converted assets", () => {
    const base = canvas(),
      local = structuredClone(base),
      remote = structuredClone(base);
    convert(local, "home");
    convert(remote, "garage");

    expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
  });

  it.each(["local", "remote"] as const)(
    "conflicts when a %s text conversion invalidates a concurrent image reference",
    (side) => {
      const { base, local, remote, converted } = concurrentImageReference(side);
      converted.nodes[0] = {
        ...converted.nodes[0]!,
        type: "text",
        data: { text: "Background notes", instruction: "" },
      };
      for (const document of [base, local, remote]) {
        expect(isAssetCanvasDocument(document)).toBe(true);
      }

      expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
    },
  );

  it.each(["local", "remote"] as const)(
    "keeps a concurrent image reference compatible with a %s asset conversion",
    (side) => {
      const { base, local, remote, converted, referenced } =
        concurrentImageReference(side);
      convert(converted);
      for (const document of [base, local, remote]) {
        expect(isAssetCanvasDocument(document)).toBe(true);
      }

      const merged = mergeCanvasDocument(base, local, remote)!;
      expect(merged.nodes[0]).toEqual(converted.nodes[0]);
      expect(merged.nodes[1]).toEqual(referenced.nodes[1]);
      expect(isAssetCanvasDocument(merged)).toBe(true);
    },
  );

  it("keeps independent edits to another node and rebuilds the converted layout", () => {
    const base = canvas();
    base.nodes.push({
      id: "notes",
      type: "text",
      position: { x: 500, y: 20 },
      data: { text: "Notes", instruction: "" },
    });
    base.editorLayout.nodes.notes = base.nodes[1]!.position;
    const local = structuredClone(base),
      remote = structuredClone(base);
    local.nodes[1]!.title = "Updated notes";
    convert(remote);
    remote.nodes[0]!.position = { x: 100, y: 200 };

    const merged = mergeCanvasDocument(base, local, remote)!;
    expect(merged.nodes[0]).toEqual(remote.nodes[0]);
    expect(merged.nodes[1]!.title).toBe("Updated notes");
    expect(merged.editorLayout.nodes.background).toEqual({ x: 100, y: 200 });
    expect(isAssetCanvasDocument(merged)).toBe(true);
  });
});

it("merges a group change with content edits but conflicts with a competing move in the old coordinate space", () => {
  const base = canvas();
  const group: AssetCanvasNode = {
    id: "group",
    type: "group",
    position: { x: 0, y: 0 },
    width: 500,
    height: 400,
    data: { name: "Scenes" },
  };
  base.nodes.push(group);
  base.editorLayout.nodes.group = { x: 0, y: 0, width: 500, height: 400 };
  const local = structuredClone(base),
    remote = structuredClone(base);
  // A parent at the origin changes the coordinate space without changing the numeric position.
  local.nodes[0]!.parentId = "group";
  remote.nodes[0]!.title = "Garage scene";
  expect(mergeCanvasDocument(base, local, remote)?.nodes[0]).toMatchObject({
    parentId: "group",
    title: "Garage scene",
  });
  remote.nodes[0]!.position = { x: 50, y: 20 };
  remote.editorLayout.nodes.background = { x: 50, y: 20 };
  expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
});

it("merges edits to different settings of one node and conflicts on the same one", () => {
  const base = canvas();
  base.nodes[0]!.title = "Garage";
  const local = structuredClone(base),
    remote = structuredClone(base);
  const params = (board: AssetCanvasDocument) =>
    (board.nodes[0] as Extract<AssetCanvasNode, { type: "image" }>).data.params;
  params(local).resolution = "4K";
  params(remote).aspectRatio = "1:1";
  expect(mergeCanvasDocument(base, local, remote)?.nodes[0]).toMatchObject({
    data: { params: { resolution: "4K", aspectRatio: "1:1" } },
  });
  params(remote).resolution = "1K";
  expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
});
