const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { setTimeout: delay } = require("node:timers/promises");

async function buildAndRun() {
  const source = path.resolve(process.argv[2] || path.join(__dirname, "../.."));
  const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-canvas-drag-"));
  try {
    const { build } = await import("vite");
    const { default: react } = await import("@vitejs/plugin-react");
    const { canvasValidatorPlugin } = await import(
      pathToFileURL(path.join(source, "scripts/canvas-validator-plugin.ts"))
    );
    const ts = require("typescript");
    await build({
      root: __dirname,
      configFile: false,
      base: "./",
      logLevel: "warn",
      define: {
        __APP_VERSION__: JSON.stringify("benchmark"),
        __APP_CHANGELOG__: "[]",
      },
      resolve: {
        alias: { "benchmark-source": source },
        dedupe: ["react", "react-dom"],
        conditions: ["ohmygame-source", "module", "browser", "production"],
      },
      plugins: [
        {
          name: "measure-board-projection",
          enforce: "pre",
          transform(code, id) {
            if (
              !id
                .replaceAll("\\", "/")
                .endsWith("/src/renderer/canvas-board-editor.tsx")
            )
              return;
            const ast = ts.createSourceFile(
              id,
              code,
              ts.ScriptTarget.Latest,
              true,
              ts.ScriptKind.TSX,
            );
            // The nodes React Flow is given, worked out again whenever the board or the selection changes.
            let projection;
            function find(node) {
              if (
                ts.isVariableDeclaration(node) &&
                node.name.getText(ast) === "shownFlow" &&
                node.initializer &&
                ts.isCallExpression(node.initializer)
              )
                projection = node.initializer.arguments[0];
              else ts.forEachChild(node, find);
            }
            find(ast);
            assert(
              projection,
              "The canvas projection changed; update the benchmark probe",
            );
            return (
              code.slice(0, projection.getStart(ast)) +
              "() => window.measureBoardNodes(" +
              projection.getText(ast) +
              ")" +
              code.slice(projection.end)
            );
          },
        },
        canvasValidatorPlugin(),
        react(),
      ],
      build: {
        outDir: directory,
        emptyOutDir: false,
        reportCompressedSize: false,
      },
    });
    const child = spawn(require("electron"), [__filename, directory], {
      stdio: "inherit",
    });
    const result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve(code ?? signal));
    });
    assert.equal(result, 0, "Electron benchmark failed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function percentiles(values) {
  assert(values.length, "No samples collected");
  const sorted = values.toSorted((a, b) => a - b);
  return {
    n: sorted.length,
    p50: Number(sorted[Math.ceil(sorted.length * 0.5) - 1].toFixed(2)),
    p95: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
  };
}

async function measureDrag() {
  const { app, BrowserWindow } = require("electron");
  const directory = process.argv[2];
  app.setPath("userData", path.join(directory, "profile"));
  app.setPath("sessionData", path.join(directory, "session"));
  app.dock?.hide();
  try {
    await app.whenReady();
    const window = new BrowserWindow({
      width: 1280,
      height: 800,
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    const page = window.webContents;
    const run = (expression) => page.executeJavaScript(expression);
    await window.loadFile(path.join(directory, "index.html"));
    await page.insertCSS(
      ".viewer-pane.canvas-pane,.canvas-workspace,.canvas-surface,.canvas-pane-body,.canvas-flow { height:720px!important; min-height:720px!important; max-height:none!important }",
    );
    const selector = ".react-flow__node[data-id=node-0]";
    const node = `document.querySelector('${selector}')`;
    let nodeCount = 0;
    for (let i = 0; i < 100 && nodeCount !== 320; i++) {
      await delay(60);
      nodeCount = await run(
        "document.querySelectorAll('.react-flow__node').length",
      );
    }
    assert.equal(nodeCount, 320);
    await delay(500);
    const projection = [],
      frames = [];
    const positions = [];
    for (let round = 0; round < 6; round++) {
      const before = await run("window.savedPosition()");
      const { x, y } = await run(
        `(()=>{const b=${node}.getBoundingClientRect();return {x:Math.round(b.left)+25,y:Math.round(b.top)+20}})()`,
      );
      await run("window.takeBoardSamples()");
      page.sendInputEvent({
        type: "mouseDown",
        button: "left",
        clickCount: 1,
        x,
        y,
      });
      const direction = round % 2 === 0 ? 1 : -1;
      for (let step = 1; step <= 20; step++) {
        const start = performance.now();
        page.sendInputEvent({
          type: "mouseMove",
          modifiers: ["leftButtonDown"],
          x: x + direction * (10 + step * 2),
          y,
        });
        await run(
          "new Promise(resolve => requestAnimationFrame(() => resolve(true)))",
        );
        if (round && step > 1) frames.push(performance.now() - start);
      }
      page.sendInputEvent({
        type: "mouseUp",
        button: "left",
        clickCount: 1,
        x: x + direction * 50,
        y,
      });
      await delay(100);
      const after = await run("window.savedPosition()");
      assert(
        Math.sign(after.x - before.x) === direction,
        "Drag did not persist the expected movement",
      );
      assert.equal(
        await run(`new DOMMatrix(getComputedStyle(${node}).transform).m41`),
        after.x,
        "Displayed and saved positions differ",
      );
      positions.push(after.x);
      const samples = await run("window.takeBoardSamples()");
      assert(samples.length >= 4, "Drag did not update the displayed canvas");
      if (round) projection.push(...samples);
    }
    const assetText =
      "document.querySelector('.react-flow__node[data-id=node-1]').textContent";
    for (const present of [true, false]) {
      await run(`window.changeCatalog(${present})`);
      const expected = present
        ? "renamed.png"
        : await run("window.missingAsset");
      let label = "";
      for (let i = 0; i < 40 && !label.includes(expected); i++) {
        await delay(25);
        label = await run(assetText);
      }
      assert(
        label.includes(expected),
        "The canvas did not refresh an asset's name or missing-file label",
      );
    }
    console.log(
      JSON.stringify({
        electron: process.versions.electron,
        nodes: nodeCount,
        assets: 2400,
        positions,
        projectionMs: percentiles(projection),
        frameWaitMs: percentiles(frames),
      }),
    );
  } finally {
    app.quit();
  }
}
(process.versions.electron ? measureDrag() : buildAndRun()).catch((error) => {
  console.error(error);
  if (process.versions.electron) require("electron").app.exit(1);
  else process.exitCode = 1;
});
