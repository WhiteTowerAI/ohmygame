// Isolated test project (`<studio>/sandbox/`) for Plugin Studio: gives project-scoped plugin panels, commands,
// `omg plugin check` examples, and `omg plugin shot` a deterministic playable sample game (or an empty sandbox or a
// sanitized copy of a real game project) without ever risking the Plugin Studio's own files or a live game project.
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { PluginLabTarget } from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { isWithinPath } from "../core/relative.ts";
import { keyedLock, readStoredAsync, writeStoredAsync } from "../core/stored.ts";
import { chosenPlugin, chosenSkill, findProject, isSandboxProject, PROJECT_FILE, projectFileText, projectRoot, readProjectSettings } from "../project/paths.ts";

const LAB_STATE_FILE = ".ohmygame/plugin-lab.json";
const FIXTURE_VERSION = 1;
const MAX_COPY_FILES = 2_000;
const MAX_COPY_BYTES = 50 * 1024 * 1024;

interface PluginLabState {
  version: 1;
  revision: number;
  mode: "fixture" | "empty" | "copy";
  source?: string;
  fixtureVersion?: number;
}

const DEFAULT_STATE: PluginLabState = { version: 1, revision: 0, mode: "fixture", fixtureVersion: FIXTURE_VERSION };

const sandboxLock = keyedLock();

// ---------------------------------------------------------------------------
// Minimal deterministic binary asset encoders (zero external dependencies)
// ---------------------------------------------------------------------------

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Encodes an RGBA pixel buffer into a valid PNG. */
function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

function renderSprite(grid: readonly string[], palette: Record<string, readonly [number, number, number, number]>): Buffer {
  const height = grid.length;
  const width = grid[0]!.length;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = grid[y]!;
    for (let x = 0; x < width; x++) {
      const color = palette[row[x]!];
      if (!color) continue;
      const offset = (y * width + x) * 4;
      rgba[offset] = color[0];
      rgba[offset + 1] = color[1];
      rgba[offset + 2] = color[2];
      rgba[offset + 3] = color[3];
    }
  }
  return encodePng(width, height, rgba);
}

/** Encodes a short 8 kHz 8-bit mono PCM WAV chirp (~1.6 KB). */
function encodeJumpWav(): Buffer {
  const sampleRate = 8000;
  const sampleCount = 1200; // 150 ms
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + sampleCount, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(sampleCount, 40);
  const data = Buffer.alloc(sampleCount);
  let phase = 0;
  for (let i = 0; i < sampleCount; i++) {
    const t = i / sampleCount;
    const freq = 320 + t * 520;
    const env = Math.sin(Math.PI * t) * 0.45;
    phase += (2 * Math.PI * freq) / sampleRate;
    data[i] = Math.max(0, Math.min(255, Math.round(128 + Math.sin(phase) * 127 * env)));
  }
  return Buffer.concat([header, data]);
}

let cachedFixture: Record<string, string | Buffer> | undefined;

function sampleFixtureFiles(): Record<string, string | Buffer> {
  if (cachedFixture) return cachedFixture;
  const hero = renderSprite(
    [
      "....bbbbbbbb....",
      "...bccccccccb...",
      "..bcddddddddcb..",
      "..bcdwddddwdcb..",
      "..bcdkddddkdcb..",
      "..bcddddddddcb..",
      "...bccccccccb...",
      "....baaaaaab....",
      "...baaaaaaaab...",
      "..baaggggggaab..",
      "..baaggggggaab..",
      "...baaaaaaaab...",
      "....b..bb..b....",
      "...bb..bb..bb...",
      "...bb......bb...",
      "................",
    ],
    {
      b: [27, 38, 59, 255],
      c: [72, 149, 239, 255],
      d: [144, 224, 239, 255],
      w: [255, 255, 255, 255],
      k: [20, 25, 38, 255],
      a: [58, 134, 255, 255],
      g: [255, 190, 11, 255],
    },
  );
  const slime = renderSprite(
    [
      "................",
      "................",
      ".....gggggg.....",
      "...ggllllllgg...",
      "..gllhhhhhhllg..",
      ".gllhhhhhhhhllg.",
      ".glhhwhhhhwhhlg.",
      ".glhhkhhhhkhhlg.",
      ".gllhhhhhhhhllg.",
      ".gllllllllllllg.",
      "..gggggggggggg..",
      "...gggggggggg...",
      "................",
      "................",
      "................",
      "................",
    ],
    {
      g: [26, 94, 52, 255],
      l: [64, 192, 87, 255],
      h: [140, 233, 154, 255],
      w: [255, 255, 255, 255],
      k: [15, 23, 20, 255],
    },
  );
  const coin = renderSprite(
    [
      "................",
      ".....oooooo.....",
      "...ooyyyyyyoo...",
      "..oyyhhhhhhyyo..",
      "..oyhhggggghyo..",
      ".oyhggyyyygghyo.",
      ".oyhgyyhhgyghyo.",
      ".oyhgyyhhgyghyo.",
      ".oyhgyyhhgyghyo.",
      ".oyhggyyyygghyo.",
      "..oyhhggggghyo..",
      "..oyyhhhhhhyyo..",
      "...ooyyyyyyoo...",
      ".....oooooo.....",
      "................",
      "................",
    ],
    {
      o: [146, 64, 14, 255],
      y: [245, 158, 11, 255],
      h: [254, 240, 138, 255],
      g: [217, 119, 6, 255],
    },
  );
  const ground = renderSprite(
    [
      "gggggggggggggggg",
      "gllgllgllgllgllg",
      "gggggggggggggggg",
      "dddddddddddddddd",
      "ddbbddddbbddddbd",
      "dddddddddddddddd",
      "dbddddbbddddbbdd",
      "dddddddddddddddd",
      "ddddbbddddbbdddd",
      "dddddddddddddddd",
      "ddbbddddddddbbdd",
      "dddddddddddddddd",
      "dbddddbbddddddbd",
      "dddddddddddddddd",
      "ddddbbddddbbdddd",
      "bbbbbbbbbbbbbbbb",
    ],
    {
      g: [47, 133, 90, 255],
      l: [104, 211, 145, 255],
      d: [139, 94, 60, 255],
      b: [92, 61, 46, 255],
    },
  );
  const level1 = JSON.stringify(
    {
      name: "Meadow Run",
      tileSize: 16,
      width: 20,
      height: 12,
      palette: {
        sky: "#1d2b53",
        grass: "#2f855a",
        dirt: "#8b5e3c",
        gold: "#f59e0b",
      },
      spawn: { x: 2, y: 8 },
      coins: [
        { x: 6, y: 7 },
        { x: 10, y: 6 },
        { x: 14, y: 7 },
      ],
      enemies: [{ type: "slime", x: 12, y: 8, patrol: [9, 16] }],
    },
    null,
    2,
  );
  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Meadow Run (Sample Game)</title>
  <style>
    html, body { margin: 0; height: 100%; background: #101624; color: #eef2ff; font-family: system-ui, sans-serif; overflow: hidden; display: grid; place-items: center; }
    canvas { width: min(100vw, 640px); height: auto; aspect-ratio: 16 / 10; image-rendering: pixelated; border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35); background: #1d2b53; }
    .hud { position: fixed; top: 10px; left: 12px; font-size: 13px; opacity: 0.9; }
  </style>
</head>
<body>
  <div class="hud" id="hud">Coins: 0</div>
  <canvas id="game" width="320" height="200"></canvas>
  <script type="module" src="./game.js"></script>
</body>
</html>
`;
  const gameJs = `const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
const hud = document.getElementById("hud");

const loadImage = (src) =>
  new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });

const [level, heroImg, slimeImg, coinImg, groundImg] = await Promise.all([
  fetch("./data/level1.json").then((r) => r.json()),
  loadImage("./assets/sprites/hero.png"),
  loadImage("./assets/sprites/slime.png"),
  loadImage("./assets/sprites/coin.png"),
  loadImage("./assets/tiles/ground.png"),
]);

const keys = new Set();
addEventListener("keydown", (e) => keys.add(e.code));
addEventListener("keyup", (e) => keys.delete(e.code));

const state = {
  x: level.spawn.x * 16,
  y: level.spawn.y * 16,
  vy: 0,
  score: 0,
  coins: level.coins.map((c) => ({ x: c.x * 16, y: c.y * 16, taken: false })),
  slimeX: (level.enemies[0]?.x ?? 12) * 16,
  slimeDir: 1,
};

function tick() {
  if (keys.has("ArrowLeft") || keys.has("KeyA")) state.x = Math.max(0, state.x - 1.8);
  if (keys.has("ArrowRight") || keys.has("KeyD")) state.x = Math.min(304, state.x + 1.8);
  if ((keys.has("Space") || keys.has("ArrowUp") || keys.has("KeyW")) && state.y >= 128) state.vy = -4.2;
  state.vy += 0.25;
  state.y = Math.min(128, state.y + state.vy);
  if (state.y >= 128) state.vy = 0;

  state.slimeX += state.slimeDir * 0.6;
  if (state.slimeX < 144 || state.slimeX > 256) state.slimeDir *= -1;

  for (const coin of state.coins) {
    if (!coin.taken && Math.hypot(state.x - coin.x, state.y - coin.y) < 14) {
      coin.taken = true;
      state.score += 1;
      hud.textContent = "Coins: " + state.score;
    }
  }

  ctx.fillStyle = level.palette.sky;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let gx = 0; gx < canvas.width; gx += 16) {
    for (let gy = 144; gy < canvas.height; gy += 16) {
      if (groundImg) ctx.drawImage(groundImg, gx, gy);
    }
  }
  for (const coin of state.coins) {
    if (!coin.taken && coinImg) ctx.drawImage(coinImg, coin.x, coin.y);
  }
  if (slimeImg) ctx.drawImage(slimeImg, state.slimeX, 128);
  if (heroImg) ctx.drawImage(heroImg, state.x, state.y);

  window.__OHMYGAME_PLAYTEST__ = { score: state.score, x: Math.round(state.x), y: Math.round(state.y) };
  requestAnimationFrame(tick);
}

tick();
`;
  cachedFixture = {
    [PROJECT_FILE]: projectFileText({ sandbox: true, title: "Sample Game" }),
    "index.html": indexHtml,
    "game.js": gameJs,
    "data/level1.json": `${level1}\n`,
    "assets/sprites/hero.png": hero,
    "assets/sprites/slime.png": slime,
    "assets/sprites/coin.png": coin,
    "assets/tiles/ground.png": ground,
    "assets/audio/jump.wav": encodeJumpWav(),
  };
  return cachedFixture;
}

function parseLabState(raw: Record<string, unknown>): PluginLabState | undefined {
  if (raw.version !== 1) return undefined;
  const mode = raw.mode === "fixture" || raw.mode === "empty" || raw.mode === "copy" ? raw.mode : undefined;
  const revision = typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : undefined;
  if (!mode || revision === undefined) return undefined;
  return {
    version: 1,
    revision,
    mode,
    ...(typeof raw.source === "string" && raw.source ? { source: raw.source } : {}),
    ...(typeof raw.fixtureVersion === "number" ? { fixtureVersion: raw.fixtureVersion } : {}),
  };
}

async function readLabState(studioRoot: string): Promise<PluginLabState> {
  const file = path.join(studioRoot, LAB_STATE_FILE);
  return (await readStoredAsync<PluginLabState>(file, DEFAULT_STATE, parseLabState)).value;
}

async function writeLabState(studioRoot: string, state: PluginLabState): Promise<void> {
  await writeStoredAsync(path.join(studioRoot, LAB_STATE_FILE), state);
}

async function countSandboxFiles(sandboxDir: string): Promise<{ files: number; hasGame: boolean }> {
  let files = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === PROJECT_FILE) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files++;
    }
  };
  await walk(sandboxDir);
  return { files, hasGame: existsSync(path.join(sandboxDir, "index.html")) };
}

async function clearSandboxDir(studioRoot: string): Promise<string> {
  const realStudio = await realpath(studioRoot);
  const sandboxDir = path.join(realStudio, "sandbox");
  const info = await lstat(sandboxDir).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    throw new EngineError("conflict", `${sandboxDir} is a symbolic link; remove it before resetting the sandbox.`);
  }
  await rm(sandboxDir, { recursive: true, force: true, maxRetries: 10 });
  await mkdir(sandboxDir, { recursive: true });
  return await realpath(sandboxDir);
}

async function populateSample(sandboxDir: string): Promise<void> {
  for (const [relative, content] of Object.entries(sampleFixtureFiles())) {
    const dest = path.join(sandboxDir, relative);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
}

async function buildTarget(studioRoot: string, state: PluginLabState): Promise<PluginLabTarget> {
  const sandboxDir = await realpath(path.join(studioRoot, "sandbox")).catch(() => path.join(studioRoot, "sandbox"));
  const stats = await countSandboxFiles(sandboxDir);
  return {
    root: sandboxDir,
    mode: state.mode,
    revision: state.revision,
    ...(state.source ? { source: state.source } : {}),
    ...stats,
  };
}

/** Ensures `<studio>/sandbox/` exists with `"sandbox": true` and returns its `PluginLabTarget`. */
export async function ensurePluginSandbox(studioRoot: string): Promise<PluginLabTarget> {
  const realStudio = await realpath(studioRoot).catch(() => path.resolve(studioRoot));
  return sandboxLock(realStudio, async () => {
    const sandboxDir = path.join(realStudio, "sandbox");
    const marker = path.join(sandboxDir, PROJECT_FILE);
    const hasValidMarker = existsSync(marker) && isSandboxProject(await readProjectSettings(sandboxDir));
    let state = await readLabState(realStudio);
    if (!hasValidMarker || state.revision === 0) {
      if (!hasValidMarker && existsSync(sandboxDir)) {
        const existingEntries = await readdir(sandboxDir).catch(() => []);
        if (existingEntries.length > 0) {
          throw new EngineError(
            "conflict",
            "Refusing to overwrite existing non-sandbox folder sandbox/; move or delete it first, or run `omg plugin lab --action reset --yes`.",
          );
        }
      }
      const clean = await clearSandboxDir(realStudio);
      await populateSample(clean);
      state = { version: 1, revision: Math.max(1, state.revision + 1), mode: "fixture", fixtureVersion: FIXTURE_VERSION };
      await writeLabState(realStudio, state);
    }
    return buildTarget(realStudio, state);
  });
}

/** Resets `<studio>/sandbox/` to either the built-in `"sample"` game fixture or an `"empty"` project. */
export async function resetPluginSandbox(studioRoot: string, fixture: "sample" | "empty" = "sample"): Promise<PluginLabTarget> {
  const realStudio = await realpath(studioRoot).catch(() => path.resolve(studioRoot));
  return sandboxLock(realStudio, async () => {
    const previous = await readLabState(realStudio);
    const clean = await clearSandboxDir(realStudio);
    if (fixture === "sample") {
      await populateSample(clean);
    } else {
      await writeFile(path.join(clean, PROJECT_FILE), projectFileText({ sandbox: true, title: "Empty Sandbox" }));
    }
    const next: PluginLabState = {
      version: 1,
      revision: previous.revision + 1,
      mode: fixture === "sample" ? "fixture" : "empty",
      ...(fixture === "sample" ? { fixtureVersion: FIXTURE_VERSION } : {}),
    };
    await writeLabState(realStudio, next);
    return buildTarget(realStudio, next);
  });
}

const EXCLUDED_COPY_SEGMENTS = new Set([".git", "node_modules", ".ohmygame", ".DS_Store"]);

function isExcludedCopyName(name: string): boolean {
  if (EXCLUDED_COPY_SEGMENTS.has(name)) return true;
  if (name === ".env" || name.startsWith(".env.")) return true;
  return false;
}

/** Validates that `sourceFolder` is a real OhMyGame game project (never arbitrary directories or another Studio/sandbox). */
export async function validateSandboxCopySource(
  studioRoot: string,
  sourceFolder: string,
): Promise<{ root: string; settings: Record<string, unknown> }> {
  const realStudio = await realpath(studioRoot).catch(() => path.resolve(studioRoot));
  const realSource = await realpath(sourceFolder).catch(() => {
    throw new EngineError("not_found", `No project folder ${sourceFolder}`);
  });
  const info = await stat(realSource).catch(() => undefined);
  if (!info?.isDirectory()) throw new EngineError("invalid_input", `${sourceFolder} is not a folder.`);
  if (isWithinPath(realStudio, realSource) || isWithinPath(realSource, realStudio)) {
    throw new EngineError("invalid_input", "Choose a game project outside this Plugin Studio to copy into sandbox/.");
  }
  if (!existsSync(path.join(realSource, PROJECT_FILE))) {
    throw new EngineError("invalid_input", `${sourceFolder} is not an OhMyGame project (missing ${PROJECT_FILE}).`);
  }
  const sourceSettings = await readProjectSettings(realSource);
  if (isSandboxProject(sourceSettings)) {
    throw new EngineError("invalid_input", "Cannot copy an internal Studio sandbox into another sandbox.");
  }
  if (await chosenPlugin(realSource, sourceSettings)) {
    throw new EngineError("invalid_input", "Choose a game project (not another Plugin Studio) to copy into sandbox/.");
  }
  if (await chosenSkill(realSource, sourceSettings)) {
    throw new EngineError("invalid_input", "Choose a game project (not a Skill Studio) to copy into sandbox/.");
  }
  return { root: realSource, settings: sourceSettings };
}

/** Copies a real game project's non-sensitive files into `<studio>/sandbox/` as a clean, disposable test target. */
export async function copyProjectToSandbox(studioRoot: string, sourceFolder: string): Promise<PluginLabTarget> {
  const realStudio = await realpath(studioRoot).catch(() => path.resolve(studioRoot));
  const { root: realSource, settings: sourceSettings } = await validateSandboxCopySource(realStudio, sourceFolder);

  return sandboxLock(realStudio, async () => {
    const previous = await readLabState(realStudio);
    // Walk first so oversized or invalid trees fail before wiping the existing sandbox.
    const toCopy: { rel: string; src: string }[] = [];
    let totalBytes = 0;
    const scan = async (dir: string, relBase: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (isExcludedCopyName(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await scan(full, rel);
        } else if (entry.isFile()) {
          if (rel === PROJECT_FILE) continue;
          const fileStat = await stat(full);
          totalBytes += fileStat.size;
          if (toCopy.length >= MAX_COPY_FILES) {
            throw new EngineError("invalid_input", `Project has more than ${MAX_COPY_FILES} files; choose a smaller game to copy into sandbox/.`);
          }
          if (totalBytes > MAX_COPY_BYTES) {
            throw new EngineError("invalid_input", `Project exceeds the ${Math.round(MAX_COPY_BYTES / 1024 / 1024)} MB sandbox copy limit.`);
          }
          toCopy.push({ rel, src: full });
        }
      }
    };
    await scan(realSource, "");

    const clean = await clearSandboxDir(realStudio);
    for (const item of toCopy) {
      const dest = path.join(clean, item.rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(item.src, dest);
    }
    const title = typeof sourceSettings.title === "string" && sourceSettings.title.trim() ? sourceSettings.title.trim() : path.basename(realSource);
    await writeFile(path.join(clean, PROJECT_FILE), projectFileText({ sandbox: true, title }));

    const next: PluginLabState = {
      version: 1,
      revision: previous.revision + 1,
      mode: "copy",
      source: realSource,
    };
    await writeLabState(realStudio, next);
    return buildTarget(realStudio, next);
  });
}

/**
 * Resolves the target project root for a plugin entry call, `plugin_check` example, or `plugin_shot`:
 * - Inside a Plugin Studio (outside `sandbox/`): `scope === "project"` resolves to `<studio>/sandbox/` (auto-initialized),
 *   while `scope === "global"` returns `undefined` so global entries never treat the Studio source repo as `host.project`.
 * - Inside `<studio>/sandbox/` or any regular game project: resolves normally.
 */
export async function resolvePluginTarget(cwd: string | undefined, scope: "project" | "global"): Promise<string | undefined> {
  if (!cwd) return undefined;
  const found = await findProject(cwd).catch(() => undefined);
  if (found && (await chosenPlugin(found))) {
    if (scope === "global") return undefined;
    return (await ensurePluginSandbox(found)).root;
  }
  return scope === "project" ? await projectRoot(cwd) : found;
}
