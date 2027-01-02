// What `omg plugin new` writes, and the files a plugin is made of (what `check` measures and `publish` packs).
// As OhMyGame's create-ohmygame-plugin: an entry, and a creative interactive starter page and Skill when asked for.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isOsMetadata, relativePath } from "../core/relative.ts";

const titleCase = (name: string) =>
  name
    .split("-")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");

/** The files of a new plugin called `name`, by path. */
export function scaffold(name: string, options: { page: boolean; skill: boolean }): Record<string, string> {
  const prefix = name.replaceAll("-", "_");
  const title = titleCase(name);
  const manifest = {
    name,
    displayName: title,
    version: "0.1.0",
    description: `What ${title} does, in one sentence`,
    entries: "./entries.mjs",
    ...(options.page ? { pages: [{ id: "panel", place: "project", file: "pages/panel.html", title }] } : {}),
    ...(options.skill ? { skills: "skills" } : {}),
  };
  const files: Record<string, string> = {
    "omg-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "entries.mjs": `// ${title}'s backend entries (set agents: false on entries only pages call; delete entries.mjs and omit "entries" if a panel needs no backend).
export default [
  {
    name: "hello",
    summary: "Say hello to someone",
    risk: "read",
    positional: ["name"],
    input: {
      type: "object",
      properties: { name: { type: "string", description: "Who to greet", default: "world" } },
    },
    // omg plugin check runs these (for entries that only read) and checks their input against the schema.
    examples: [{ input: { name: "Ada" } }],
    async run(input, host) {
      host.progress(\`Greeting \${input.name}\`);
      return { text: \`Hello, \${input.name}!\`, data: { greeted: input.name } };
    },
  },
];
`,
    "README.md": [
      `# ${title}`,
      "",
      "An OhMyGame plugin.",
      "",
      "- `omg plugin check .` checks it and runs its entries' examples.",
      "- `omg plugin dev . --studio --yes` links this folder inside a Plugin Studio (omit `--studio` to install globally); saving a file loads it again.",
      ...(options.page ? [`- \`omg plugin shot ${name} --strict\` renders light and dark PNGs and checks layout/runtime health.`] : []),
      `- \`omg ${name} hello Ada\` runs its entry.`,
      "",
    ].join("\n"),
    ".gitignore": "node_modules/\n",
  };
  if (options.page) {
    files["pages/panel.html"] = `<!doctype html>
<!-- Minimal interactive canvas starter. Reshape the visual stage, direct manipulation gestures, and compact controls for what this plugin does (see .agents/skills/ohmygame-plugin/SKILL.md). -->
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
    <script type="module" src="/_ohmygame/ui/1/index.js" data-live-theme></script>
    <script type="module" src="panel.js"></script>
    <style>
      .workbench {
        min-height: 100%;
        padding: var(--space-3);
        display: flex;
        flex-direction: column;
        gap: var(--space-3);
      }
      .stage-wrap {
        position: relative;
        flex: 1 1 240px;
        min-height: 220px;
        border-radius: var(--radius-lg);
        border: 1px solid var(--color-border);
        background: var(--color-stage);
        display: grid;
        place-items: center;
        overflow: hidden;
      }
      .stage-wrap[data-bg="checker"] {
        background-image:
          linear-gradient(45deg, var(--color-fill) 25%, transparent 25%),
          linear-gradient(-45deg, var(--color-fill) 25%, transparent 25%),
          linear-gradient(45deg, transparent 75%, var(--color-fill) 75%),
          linear-gradient(-45deg, transparent 75%, var(--color-fill) 75%);
        background-size: 16px 16px;
        background-position: 0 0, 0 8px, 8px -8px, -8px 0;
      }
      .stage-wrap[data-bg="dark"] { background: #141416; }
      .stage-wrap[data-bg="light"] { background: #f8f8fa; }
      canvas {
        image-rendering: pixelated;
        cursor: crosshair;
      }
      .floating-bar {
        position: absolute;
        top: var(--space-2);
        right: var(--space-2);
        display: flex;
        align-items: center;
        gap: var(--space-1);
        padding: var(--space-1);
        border-radius: var(--radius-md);
        background: var(--color-float);
        border: 1px solid var(--color-border);
        box-shadow: var(--shadow-float);
      }
      .swatches {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .swatch {
        width: 22px;
        height: 22px;
        padding: 0;
        border-radius: var(--radius-sm);
        border: 1px solid var(--color-border-strong);
        cursor: pointer;
      }
      .swatch[aria-pressed="true"] {
        outline: 2px solid var(--color-accent);
        outline-offset: 2px;
      }
      .controls {
        display: grid;
        gap: var(--space-2);
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-2);
      }
    </style>
  </head>
  <body>
    <omg-panel flush>
      <main class="workbench">
        <div class="stage-wrap" id="stage" data-bg="checker">
          <canvas id="canvas" width="16" height="16"></canvas>
          <div class="floating-bar">
            <omg-segmented id="bg" size="sm" value="checker" aria-label="Backdrop">
              <option value="checker" data-icon="grid-lines">Checker</option>
              <option value="dark" data-icon="eye-off">Dark</option>
              <option value="light" data-icon="eye">Light</option>
            </omg-segmented>
            <omg-tooltip content="Reset sprite">
              <omg-button id="reset" size="sm" variant="ghost" icon aria-label="Reset sprite">
                <omg-icon name="reset" size="sm"></omg-icon>
              </omg-button>
            </omg-tooltip>
          </div>
        </div>
        <div class="controls">
          <omg-slider id="zoom" inline label="Zoom" min="6" max="16" step="2" value="10" unit="×"></omg-slider>
          <div class="actions">
            <div class="swatches" id="swatches" role="group" aria-label="Brush color"></div>
            <omg-command-button id="greet" size="sm" variant="primary" command="${prefix}_hello" input='{"name":"Ada"}'>
              <omg-icon name="check" size="sm"></omg-icon>
              <span id="run-label">Run</span>
            </omg-command-button>
          </div>
        </div>
      </main>
    </omg-panel>
  </body>
</html>
`;
    files["pages/panel.js"] = `// Interactive pixel-preview starter. Loading /_ohmygame/ui/1/index.js sets window.omg and live theme sync.
const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
const copy = zh
  ? {
      backdrop: "画布背景",
      checker: "棋盘格",
      dark: "深色",
      light: "浅色",
      brushColor: "画笔颜色",
      color: (n) => \`颜色 \${n}\`,
      zoom: "缩放",
      reset: "重置像素画",
      run: "运行示例",
      resetDone: "已恢复示例像素画",
    }
  : {
      backdrop: "Backdrop",
      checker: "Checker",
      dark: "Dark",
      light: "Light",
      brushColor: "Brush color",
      color: (n) => \`Color \${n}\`,
      zoom: "Zoom",
      reset: "Reset sprite",
      run: "Run sample",
      resetDone: "Sprite reset",
    };

const PALETTE = ["#1f2430", "#ff6b6b", "#ffd166", "#4ecdc4", "#f7fff7"];
const SEED = [
  "....11111111....",
  "..112222222211..",
  ".12222333322221.",
  ".12223333332221.",
  "1222233333322221",
  "1224422222244221",
  "1224422222244221",
  "1222222222222221",
  ".11111111111111.",
  "...1555555551...",
  "...1515555151...",
  "...1555555551...",
  "...1552222551...",
  "....15555551....",
  ".....111111.....",
  "................",
];

const stage = document.getElementById("stage");
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const bg = document.getElementById("bg");
const zoom = document.getElementById("zoom");
const resetBtn = document.getElementById("reset");
const swatches = document.getElementById("swatches");
const runLabel = document.getElementById("run-label");

bg.setAttribute("aria-label", copy.backdrop);
for (const opt of bg.querySelectorAll("option")) {
  if (opt.value === "checker") opt.textContent = copy.checker;
  else if (opt.value === "dark") opt.textContent = copy.dark;
  else if (opt.value === "light") opt.textContent = copy.light;
}
swatches.setAttribute("aria-label", copy.brushColor);
zoom.setAttribute("label", copy.zoom);
resetBtn.setAttribute("aria-label", copy.reset);
resetBtn.closest("omg-tooltip")?.setAttribute("content", copy.reset);
runLabel.textContent = copy.run;

const makeSeed = () => SEED.map((row) => [...row].map((ch) => (ch === "." ? -1 : Number(ch) - 1)));
let pixels = makeSeed();
let activeColor = 1;
let painting = false;

function draw() {
  const scale = Number(zoom.value) || 10;
  canvas.style.width = \`\${16 * scale}px\`;
  canvas.style.height = \`\${16 * scale}px\`;
  ctx.clearRect(0, 0, 16, 16);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const idx = pixels[y][x];
      if (idx < 0) continue;
      ctx.fillStyle = PALETTE[idx];
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

function publishState(note) {
  const filled = pixels.flat().filter((idx) => idx >= 0).length;
  omg.state(note ?? \`16×16 sprite (\${filled} px, \${zoom.value}×)\`, { bg: bg.value, zoom: Number(zoom.value), activeColor, filled });
}

function paintAt(event) {
  const rect = canvas.getBoundingClientRect();
  const x = Math.floor(((event.clientX - rect.left) / rect.width) * 16);
  const y = Math.floor(((event.clientY - rect.top) / rect.height) * 16);
  if (x < 0 || x >= 16 || y < 0 || y >= 16) return;
  pixels[y][x] = event.buttons === 2 ? -1 : activeColor;
  draw();
}

for (let i = 0; i < PALETTE.length; i++) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "swatch";
  btn.style.background = PALETTE[i];
  btn.setAttribute("aria-label", copy.color(i + 1));
  btn.setAttribute("aria-pressed", String(i === activeColor));
  btn.addEventListener("click", () => {
    activeColor = i;
    for (const [idx, node] of [...swatches.children].entries()) node.setAttribute("aria-pressed", String(idx === activeColor));
    publishState();
  });
  swatches.appendChild(btn);
}

canvas.addEventListener("pointerdown", (e) => {
  painting = true;
  canvas.setPointerCapture(e.pointerId);
  paintAt(e);
});
canvas.addEventListener("pointermove", (e) => {
  if (painting) paintAt(e);
});
canvas.addEventListener("pointerup", () => {
  if (!painting) return;
  painting = false;
  publishState();
  void omg.store.set("pixels", pixels);
});
canvas.addEventListener("pointercancel", () => {
  painting = false;
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

bg.addEventListener("change", () => {
  stage.dataset.bg = bg.value;
  void omg.store.set("bg", bg.value);
  publishState();
});
zoom.addEventListener("input", () => {
  draw();
});
zoom.addEventListener("change", () => {
  draw();
  void omg.store.set("zoom", Number(zoom.value));
  publishState();
});
resetBtn.addEventListener("click", () => {
  pixels = makeSeed();
  draw();
  void omg.store.set("pixels", pixels);
  omg.toast(copy.resetDone);
  publishState();
});

addEventListener("omg-command-result", (event) => {
  const text = event.detail.result.text;
  omg.toast(text, { tone: "good" });
  publishState(text);
});
addEventListener("omg-theme-change", draw);

try {
  const saved = await omg.store.get();
  if (Array.isArray(saved?.pixels) && saved.pixels.length === 16) pixels = saved.pixels;
  if (typeof saved?.bg === "string") {
    bg.value = saved.bg;
    stage.dataset.bg = saved.bg;
  }
  if (typeof saved?.zoom === "number") zoom.value = saved.zoom;
} catch {}
draw();
publishState();
`;
  }
  if (options.skill)
    files[`skills/${name}/SKILL.md`] = `---
name: ${name}
description: How to use ${title}'s commands well. Use when the person asks for what ${title} does.
---

# ${title}

1. Run \`omg ${name} hello <name>\` to greet someone.
`;
  return files;
}

/** The files a plugin is made of, relative to its folder: all but hidden ones, OS clutter and node_modules. */
export async function pluginFiles(root: string): Promise<{ files: string[]; bytes: number; dirs: number; symlinks: string[] }> {
  const files: string[] = [];
  const symlinks: string[] = [];
  let bytes = 0;
  let dirs = 0;
  const walk = async (dir: string) => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.name === "node_modules" || isOsMetadata(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) {
        symlinks.push(relativePath(root, full));
      } else if (item.isDirectory()) {
        dirs++;
        await walk(full);
      } else if (item.isFile()) {
        files.push(relativePath(root, full));
        bytes += (await stat(full)).size;
      }
    }
  };
  await walk(root);
  return { files: files.sort(), bytes, dirs, symlinks: symlinks.sort() };
}
