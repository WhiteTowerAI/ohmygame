import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CanvasBoardEditorV2 } from "benchmark-source/src/renderer/canvas-editor-v2";
import { CanvasTableStorage } from "benchmark-source/src/renderer/canvas-table-storage";
import { t } from "benchmark-source/src/renderer/i18n";
import { applyCanvasOps } from "benchmark-source/src/shared/canvas-core/ops";
import "benchmark-source/src/renderer/styles.css";
import "@xyflow/react/dist/style.css";

const assets = Array.from({ length: 2400 }, (_, i) => ({
  id: `asset-${i}`,
  name: `tile${i}.png`,
  path: `media/tile${i}.png`,
  mediaType: "image",
  contentType: "image/png",
  size: 256,
  createdAt: "2026-01-01T00:00:00Z",
}));
// The board as the daemon keeps it: what the editor's operations change.
let saved = {
  id: "b",
  version: 2,
  viewport: { width: 1280, height: 720 },
  nodes: Array.from({ length: 320 }, (_, i) => ({
    id: `node-${i}`,
    position: { x: (i % 24) * 360 + 20, y: Math.floor(i / 24) * 200 + 20 },
    ...(i % 2
      ? {
          type: "asset",
          data: {
            mediaType: "image",
            assetId: assets[(i * 131) % assets.length].id,
          },
        }
      : { type: "file", data: { path: `file-${i}.txt` } }),
  })),
  edges: [],
};
let revision = 0;
let flush;
const streams = new Set();
const encoder = new TextEncoder();
const samples = [];
Object.assign(window, {
  measureBoardNodes(project) {
    const start = performance.now();
    const result = project();
    samples.push(performance.now() - start);
    return result;
  },
  takeBoardSamples: () => samples.splice(0),
  savedPosition: async () => {
    await flush?.();
    return saved.nodes.find((node) => node.id === "node-0")?.position;
  },
});
// Only the canvas is mounted. This stands in for the daemon: the board, its operations, and their events.
window.fetch = async (input, init = {}) => {
  const url = new URL(String(input), location.href).pathname;
  if (url.endsWith("/canvas/events"))
    return new Response(
      new ReadableStream({
        start(controller) {
          streams.add(controller);
          init.signal?.addEventListener("abort", () => streams.delete(controller));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  if (url.endsWith("/boards/b/ops")) {
    const { ops, batch } = JSON.parse(init.body);
    saved = applyCanvasOps(saved, ops).board;
    const from = String(revision++);
    const event = { boardId: "b", from, revision: String(revision), ops, batch };
    for (const stream of streams)
      stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    return Response.json({ from, revision: String(revision) });
  }
  if (url.endsWith("/boards/b"))
    return Response.json({
      board: {
        ...structuredClone(saved),
        editorLayout: { version: 1, nodes: {}, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" },
      },
      revision: String(revision),
    });
  if (url.endsWith("/boards/b/view")) return new Response(null, { status: 204 });
  if (url.endsWith("/boards/b/versions")) return Response.json({});
  if (url.endsWith("/canvas/jobs")) return Response.json([]);
  return Response.json({
    models: [],
    providers: [],
    nodes: [],
    presets: [],
    operations: [],
    runtimes: [],
    agents: [],
    defaults: {},
  });
};
function Fixture() {
  const [catalog, setCatalog] = useState(assets);
  Object.assign(window, {
    changeCatalog(present) {
      const original = assets[131];
      setCatalog(
        present
          ? assets.map((asset) => (asset === original ? { ...asset, name: "renamed.png" } : asset))
          : assets.filter((asset) => asset.id !== original.id),
      );
    },
    missingAsset: t("assetCanvas.missingAsset"),
  });
  return (
    <CanvasBoardEditorV2
      project={{ id: "p", type: "asset-canvas" }}
      boardId="b"
      documents={{ projectId: "p", documents: [] }}
      tables={{ storage: new CanvasTableStorage("p"), open() {}, add() {} }}
      assets={catalog}
      onSaveReady={(callback) => {
        flush = callback;
      }}
    />
  );
}
createRoot(document.getElementById("root")).render(<Fixture />);
