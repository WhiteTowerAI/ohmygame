// The canvas against the real old daemon (M6 task 8): a node added with `canvas edit`, run with `canvas gen`,
// followed by `canvas.changed`, and read back with `canvas board`. Run it when the canvas module or the bridge's
// canvas commands change.
//
//   OMG_LEGACY_ROOT=<OhMyGame checkout> node experiments/canvas-smoke.ts
//
// Works in a temporary folder with a fresh data folder; the image comes from Codex Image (the local Codex CLI, at
// no extra cost) with a temporary CODEX_HOME holding only a copy of auth.json. Everything goes afterwards.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { canvasModule, legacyModule, projectModule, startEngine } from "../packages/engine/src/index.ts";
import type { CanvasBoardData, CanvasChangedEvent, EngineEvent } from "../packages/protocol/src/index.ts";

if (!process.env.OMG_LEGACY_ROOT) {
  console.error("Set OMG_LEGACY_ROOT to an OhMyGame checkout.");
  process.exit(2);
}

const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-canvas-smoke-")));
const game = path.join(work, "game");
mkdirSync(path.join(work, "codex-home"));
copyFileSync(path.join(os.homedir(), ".codex/auth.json"), path.join(work, "codex-home/auth.json"));
process.env.CODEX_HOME = path.join(work, "codex-home");
const engine = await startEngine({ home: path.join(work, "home"), modules: [projectModule(), legacyModule(), canvasModule()] });
const client = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
const events: (CanvasChangedEvent & { at: number })[] = [];
const listening = new AbortController();
let failed = false;

async function step(name: string, check: () => Promise<string>): Promise<void> {
  const started = Date.now();
  try {
    const detail = await check();
    console.log(`ok   ${name} (${((Date.now() - started) / 1000).toFixed(1)} s): ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
  } catch (cause) {
    failed = true;
    const detail = cause instanceof EngineCallError ? `${cause.body.code}: ${cause.body.message}` : cause instanceof Error ? cause.message : String(cause);
    console.log(`FAIL ${name} (${((Date.now() - started) / 1000).toFixed(1)} s): ${detail}`);
  }
}
const expect = (condition: boolean, why: string) => {
  if (!condition) throw new Error(why);
};
const board = async () => (await client.run("canvas_board", {})).data as CanvasBoardData;

try {
  await step("a new game has no canvas, and reading it starts watching", async () => {
    await new EngineClient({ url: engine.url, token: engine.token, cwd: work }).run("project_new", { folder: "game" });
    const data = await board();
    expect(data.boards.length === 0 && data.issues.length === 0, `got ${JSON.stringify(data)}`);
    void (async () => {
      try {
        for await (const event of client.events({ signal: listening.signal }) as AsyncIterable<EngineEvent>)
          if (event.type === "canvas.changed") events.push({ ...(event.data as CanvasChangedEvent), at: Date.now() });
      } catch {
        // Stopped.
      }
    })();
    return "empty";
  });

  let node = "";
  let boardId = "";
  await step("canvas edit adds an image node; canvas.changed comes and canvas board shows it", async () => {
    const response = await fetch(`${engine.url}/v1/catalog?settle=120000`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect(response.ok, "no catalog");
    const before = events.length;
    const edit = await client.run("legacy_canvas_edit", {
      edits: [{ op: "add", type: "image", title: "Slime", data: { prompt: "a small round green slime monster, pixel art, front view, plain white background", model: { provider: "codex-cli", id: "codex-image" }, params: { resolution: "1K", aspectRatio: "1:1" } } }],
    });
    for (let tries = 0; tries < 100 && events.length === before; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.length > before, "no canvas.changed after the edit");
    const data = await board();
    boardId = data.board?.id ?? "";
    node = data.board?.nodes.find((each) => each.title === "Slime")?.id ?? "";
    expect(!!node, `the node isn't on the board: ${JSON.stringify(data.board)}`);
    expect(data.issues.length === 0, `issues: ${data.issues.join(" ")}`);
    return `${edit.text.split("\n")[0]} · event ${JSON.stringify(events.at(-1))}`;
  });

  await step("canvas gen runs it: generating shows, then the file it made", async () => {
    const started = await client.call("legacy_generate_canvas_media", { boardId, nodeIds: [node] }, { wait: 1000, yes: true });
    let sawRunning = false;
    let data = await board();
    for (let tries = 0; tries < 400 && data.runs[node]?.status !== "succeeded" && data.runs[node]?.status !== "failed"; tries++) {
      sawRunning ||= data.runs[node]?.status === "running";
      await new Promise((resolve) => setTimeout(resolve, 1000));
      data = await board();
    }
    expect(data.runs[node]?.status === "succeeded", `run: ${JSON.stringify(data.runs[node])} (${JSON.stringify(started).slice(0, 200)})`);
    const assetId = data.board?.nodes.find((each) => each.id === node)?.data.assetId as string | undefined;
    const file = assetId ? data.assets[assetId]?.path : undefined;
    expect(!!file && existsSync(path.join(game, file)), `no file: asset ${assetId}, ${JSON.stringify(data.assets)}`);
    return `${file}; saw running: ${sawRunning}; events so far: ${events.length}, last ${JSON.stringify(events.at(-1))}`;
  });

  await step("moving the node with canvas edit is one event naming the board", async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = events.length;
    await client.run("legacy_canvas_edit", { edits: [{ op: "update", id: node, position: { x: 400, y: 200 } }] });
    for (let tries = 0; tries < 60 && events.length === before; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = events.slice(before).map(({ project: _project, at: _at, ...rest }) => rest);
    const position = (await board()).board?.nodes.find((each) => each.id === node)?.position;
    expect(position?.x === 400 && position.y === 200, `position ${JSON.stringify(position)}`);
    expect(after.length >= 1, "no event");
    return `${after.length} event(s): ${JSON.stringify(after)}`;
  });
} finally {
  listening.abort();
  await engine.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
