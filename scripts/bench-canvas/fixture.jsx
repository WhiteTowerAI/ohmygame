import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CanvasBoardEditor } from "benchmark-source/src/renderer/asset-canvas-workspace";
import { CanvasTableStorage } from "benchmark-source/src/renderer/canvas-table-storage";
import { t } from "benchmark-source/src/renderer/i18n";
import { createAssetCanvasDocument } from "benchmark-source/src/shared/asset-canvas";
import "benchmark-source/src/renderer/styles.css";
import "@xyflow/react/dist/style.css";

const board = createAssetCanvasDocument();
const assets = Array.from({ length: 2400 }, (_, i) => ({
  id: `asset-${i}`,
  name: `tile${i}.png`,
  path: `media/tile${i}.png`,
  mediaType: "image",
  contentType: "image/png",
  size: 256,
  createdAt: "2026-01-01T00:00:00Z",
}));
board.nodes = Array.from({ length: 320 }, (_, i) => ({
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
}));
board.editorLayout.nodes = Object.fromEntries(
  board.nodes.map((node) => [node.id, node.position]),
);
board.editorLayout.viewport = { x: 0, y: 0, zoom: 1 };
let saved = board;
let flush;
const storage = {
  key: "p:b",
  boardId: "b",
  load: async () => structuredClone(saved),
  save: async (next) => (saved = next),
  refresh: async () => undefined,
  jobs: async () => [],
  reconcile: (_submitted, current) => current,
  resolveConflict: async (_baseline, current) => current,
};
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
// Only the canvas is mounted. These reads normally come from the daemon.
window.fetch = async () =>
  Response.json({
    models: [],
    providers: [],
    nodes: [],
    presets: [],
    operations: [],
    runtimes: [],
    agents: [],
    defaults: {},
  });
function Fixture() {
  const [catalog, setCatalog] = useState(assets);
  Object.assign(window, {
    changeCatalog(present) {
      const original = assets[131];
      setCatalog(
        present
          ? [{ ...original, name: "renamed.png" }, ...assets]
          : assets.filter((asset) => asset.id !== original.id),
      );
    },
    missingAsset: t("assetCanvas.missingAsset"),
  });
  return (
    <CanvasBoardEditor
      project={{ id: "p", type: "asset-canvas" }}
      storage={storage}
      documents={{ documents: [] }}
      tables={{ storage: new CanvasTableStorage("p"), open() {}, add() {} }}
      assets={catalog}
      onSaveReady={(callback) => {
        flush = callback;
      }}
    />
  );
}
createRoot(document.getElementById("root")).render(<Fixture />);
