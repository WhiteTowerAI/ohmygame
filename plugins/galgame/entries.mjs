// The Galgame plugin's entries: `omg galgame check` and character library commands (`omg galgame characters library`,
// `omg galgame characters add`) for agents and developers, plus page-only entries (`agents: false`) used by the
// Characters and Story panels inside OhMyGame's v3 sandboxed iframe model.
import crypto from "node:crypto";
import fs from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  ACTION_IDS,
  CHARACTER_COMMANDS,
  COMMANDS,
  FITS,
  LOOKS,
  castOf,
  emptyStory,
  meantAsName,
  nameProblem,
  parseInto,
  renameIn,
  splitPauses,
  variablesOf,
} from "./panel/script.js";

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CAST_COLORS = ["#e7799b", "#6b8fd6", "#e3a33b", "#5fb38a", "#9b7be0", "#d9634f", "#4fb0c6"];

/** Normalizes and validates a project-relative path, rejecting traversal or protected folders. */
function inProject(file, what, { allowWrite = false } = {}) {
  const clean = String(file ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!clean || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) {
    throw new Error(`${what} must be a relative path inside the project; got ${String(file)}.`);
  }
  const top = clean.split("/")[0];
  if (top === ".git" || top === ".ohmygame" || clean.startsWith(".ohmygame/")) {
    throw new Error(`${what} cannot access ${clean}.`);
  }
  if (allowWrite && (top === "engine" || top.startsWith("."))) {
    throw new Error(`${what} cannot modify ${clean}.`);
  }
  return clean;
}

const ALLOWED_PANEL_WRITE_FILES = new Set(["characters.json", "game.json", "theme.css"]);
const ALLOWED_PANEL_WRITE_DIRS = ["characters/", "assets/", "story/"];

function isAllowedPanelWritePath(clean) {
  return (
    ALLOWED_PANEL_WRITE_FILES.has(clean) ||
    ALLOWED_PANEL_WRITE_DIRS.some((prefix) => clean.startsWith(prefix)) ||
    clean.endsWith(".gal")
  );
}

async function assertRealpathInsideProject(projectRoot, clean) {
  const rootReal = await realpath(projectRoot);
  const targetPath = path.join(rootReal, clean);
  let probe = path.dirname(targetPath);
  while (probe !== rootReal && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const probeReal = await realpath(probe);
  if (probeReal !== rootReal && !probeReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(`path resolves outside project root: ${clean}`);
  }
  if (fs.existsSync(targetPath)) {
    const targetReal = await realpath(targetPath);
    if (!targetReal.startsWith(`${rootReal}${path.sep}`)) {
      throw new Error(`path resolves outside project root: ${clean}`);
    }
  }
}

function sanitizeMediaFilename(raw) {
  const base = path.posix.basename(String(raw ?? "").replace(/\\/g, "/"));
  let cleaned = "";
  for (const ch of base) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code <= 0x1f || '<>:"/\\|?*'.includes(ch) ? "_" : ch;
  }
  return cleaned.replace(/_+/g, "_").replace(/^\.+/, "") || "snapshot.png";
}

let userLibraryQueue = Promise.resolve();
function withUserLibraryLock(fn) {
  const next = userLibraryQueue.then(fn, fn);
  userLibraryQueue = next.catch(() => {});
  return next;
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
}

/** Reads expressions and toggle slots declared inside a .livliv ZIP archive's model.json or HTML Live2D player. */
const HTML_LIVE2D_EXPRESSIONS = ["normal", "smile", "happy", "shy", "surprised", "sad", "angry", "wink", "closed", "talk"];
const MAX_MODEL_JSON_BYTES = 4 * 1024 * 1024;
function modelMetaOf(fullPath) {
  if (/\.html?$/i.test(fullPath)) {
    const html = fs.readFileSync(fullPath, "utf8");
    if (!/\bL2D\b|gl-canvas/i.test(html)) throw new Error("isn't a recognized HTML Live2D player");
    return { expressions: [...HTML_LIVE2D_EXPRESSIONS], toggles: [] };
  }
  const buf = fs.readFileSync(fullPath);
  const minEnd = Math.max(0, buf.length - 22 - 0xffff);
  let end = buf.length - 22;
  while (end >= minEnd && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < minEnd || end < 0) throw new Error("isn't a .livliv package (no ZIP directory)");
  let p = buf.readUInt32LE(end + 16);
  const count = buf.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    if (p < 0 || p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error("has a corrupted ZIP central directory");
    }
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entryEnd = p + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > buf.length) throw new Error("has a truncated ZIP central directory entry");
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    if (name === "model.json" || name.endsWith("/model.json")) {
      if (method !== 0 && method !== 8) {
        throw new Error(`uses unsupported ZIP compression method ${method} for model.json`);
      }
      if (uncompressedSize > MAX_MODEL_JSON_BYTES || (method === 0 && compressedSize > MAX_MODEL_JSON_BYTES)) {
        throw new Error("model.json exceeds 4 MiB limit");
      }
      if (local < 0 || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
        throw new Error("has a corrupted ZIP local header for model.json");
      }
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      if (start < 0 || start + compressedSize > buf.length) {
        throw new Error("has truncated model.json data");
      }
      const data = buf.subarray(start, start + compressedSize);
      const rawBytes = method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_MODEL_JSON_BYTES }) : data;
      const json = JSON.parse(rawBytes.toString("utf8"));
      const rawExpr = json.expressions ?? (Array.isArray(json.layers) && json.layers.some((l) => l.id === "expr_smile") ? [{ id: "smile" }] : []);
      const expressions = (Array.isArray(rawExpr) ? rawExpr.map((e) => e.id ?? e.name) : Object.keys(rawExpr)).filter(Boolean);
      const rawToggles = json.toggles ?? [];
      const toggles = (Array.isArray(rawToggles) ? rawToggles.map((t) => t.id ?? t.name) : Object.keys(rawToggles)).filter(Boolean);
      return { expressions, toggles };
    }
    p = entryEnd;
  }
  throw new Error("has no model.json");
}

function spritesOf(c) {
  const map = {};
  if (c?.sprite && typeof c.sprite === "string") map.default = c.sprite;
  if (c?.sprites && typeof c.sprites === "object") {
    for (const [k, v] of Object.entries(c.sprites)) {
      if (k && typeof v === "string" && v) map[k] = v;
    }
  }
  return map;
}

function assetPath(folder, id, ext) {
  if (/^(?:https?:|data:)/.test(id)) return null;
  if (id.includes("/")) return id;
  return `assets/${folder}/${id}${/\.[a-z0-9]+$/i.test(id) ? "" : ext}`;
}

/** Runs the full static Galgame story, character, expression, variable and asset check on `root`. */
function checkGalgameProject(root) {
  const errors = [];
  const warnings = [];
  const at = (file, line) => (line ? `${file}:${line}` : file);
  const error = (file, line, message) => errors.push(`${at(file, line)}  ${message}`);
  const warn = (file, line, message) => warnings.push(`${at(file, line)}  ${message}`);
  const exists = (rel) => fs.existsSync(path.join(root, rel));

  function readJson(file, fallback) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) {
      if (fallback === undefined) error(file, 0, "is missing");
      return fallback;
    }
    try {
      return JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (e) {
      error(file, 0, `isn't valid JSON: ${e.message}`);
      return fallback ?? {};
    }
  }

  const game = readJson("game.json");
  const castFile = readJson("characters.json", { characters: [] });
  const NAME_PROBLEMS = {
    empty: "has no name",
    long: "has a name longer than 24 characters",
    marks: 'has spaces or one of : [ ] @ # ? " = , ; { } ( ) in its name, which the script can\'t write',
    reserved: `is named like a place @look points (${LOOKS.join(", ")})`,
    taken: "has the same name as another character",
  };
  const seen = [];
  for (const [i, c] of (castFile.characters ?? []).entries()) {
    const name = String(c.name ?? "").trim();
    const problem = nameProblem(name, seen);
    if (problem) error("characters.json", 0, `character ${i + 1}${name ? ` (${name})` : ""} ${NAME_PROBLEMS[problem]}`);
    seen.push(name);
  }

  const cast = castOf(castFile);
  for (const [name, c] of Object.entries(cast)) {
    c.expressions = [];
    c.toggleSlots = [];
    if (c.fit && !FITS.includes(c.fit)) error("characters.json", 0, `${name}: there's no framing "${c.fit}" (${FITS.join(", ")})`);
    const sprites = spritesOf(c);
    const spriteEntries = Object.entries(sprites);
    c.hasVisual = Boolean(c.model || spriteEntries.length);
    if (c.model) {
      if (!exists(c.model)) error("characters.json", 0, `${name}: model ${c.model} is missing`);
      else {
        try {
          const meta = modelMetaOf(path.join(root, c.model));
          c.expressions = meta.expressions;
          c.toggleSlots = meta.toggles;
        } catch (e) {
          error("characters.json", 0, `${name}: ${c.model} ${e.message}`);
        }
      }
    } else if (spriteEntries.length) {
      for (const [key, file] of spriteEntries) {
        if (!exists(file)) error("characters.json", 0, `${name}: sprite "${key}" (${file}) is missing`);
      }
      c.expressions = Object.keys(sprites).filter((k) => k !== "default" && k !== "neutral");
    }
  }
  const names = new Set(Object.keys(cast));

  const files = game?.story ?? ["story/main.gal"];
  const story = emptyStory();
  for (const file of files) {
    if (!exists(file)) error("game.json", 0, `story file ${file} is missing`);
    else parseInto(story, file, fs.readFileSync(path.join(root, file), "utf8"), names);
  }
  for (const p of story.problems) error(p.file, p.line, p.message);
  if (fs.existsSync(path.join(root, "story"))) {
    for (const f of fs.readdirSync(path.join(root, "story"))) {
      if (f.endsWith(".gal") && !files.includes(`story/${f}`)) warn("game.json", 0, `story/${f} isn't in "story", so the game doesn't read it`);
    }
  }

  const start = game?.start ?? story.order[0];
  if (!story.order.length) error("story", 0, "has no scenes");
  else if (!story.scenes[start]) error("game.json", 0, `start scene "${start}" isn't in the story`);

  const known = new Set(Object.keys(game?.vars ?? {}));
  const assigned = new Set(known);
  const read = [];
  const stepsOf = (scene) => scene.steps.flatMap((s) => (s.t === "menu" ? [s, ...s.options] : [s]));
  for (const id of story.order) {
    for (const s of stepsOf(story.scenes[id])) {
      if (s.t === "set") assigned.add(s.assignment.var);
      if (s.t === "choice") for (const e of s.effects) assigned.add(e.var);
    }
  }

  const shown = new Set();
  const maxChars = Number(game?.maxLineLength ?? (game?.orientation === "portrait" ? 70 : 90));
  const checkTarget = (s, target) => {
    if (!story.scenes[target]) error(s.file, s.line, `there's no scene "${target}"`);
  };
  const checkExpr = (s, who, expr) => {
    const c = cast[who];
    if (!c || !c.hasVisual || !expr || expr === "neutral" || expr === "default") return;
    if (c.expressions.length && !c.expressions.includes(expr)) {
      error(s.file, s.line, `${who} has no expression "${expr}" (has: neutral, ${c.expressions.join(", ")})`);
    }
  };
  const checkFile = (s, folder, id, ext) => {
    if (!id || ["off", "stop", "black", "reset"].includes(id)) return;
    const rel = assetPath(folder, id, ext);
    if (rel && !exists(rel)) error(s.file, s.line, `${rel} is missing`);
  };

  for (const id of story.order) {
    const scene = story.scenes[id];
    const last = scene.steps[scene.steps.length - 1];
    if (!last) warn(scene.file, scene.line, `scene "${id}" is empty`);
    else if (!["jump", "end", "menu"].includes(last.t)) {
      warn(scene.file, scene.line, `scene "${id}" doesn't end with -> scene, a choice or @end, so it runs on into the next scene in the file`);
    }
    for (const s of stepsOf(scene)) {
      if (s.t === "say") {
        if (s.speaker && meantAsName(s.speaker, names)) {
          warn(s.file, s.line, `"${s.speaker}" isn't a character in characters.json, so this line is narration; if it's dialogue, use a character's name`);
        }
        if (s.who) checkExpr(s, s.who, s.expr);
        if (s.voice) checkFile(s, "voice", s.voice, ".mp3");
        const len = [...splitPauses(s.text).plain].length;
        if (len > maxChars) warn(s.file, s.line, `this line is ${len} characters, more than the text box shows well (${maxChars}); split it`);
        if (!s.text) warn(s.file, s.line, "empty line of dialogue");
      } else if (s.t === "choice") {
        checkTarget(s, s.target);
        if (s.when) read.push([s, s.when]);
      } else if (s.t === "if") {
        checkTarget(s, s.target);
        read.push([s, s.when]);
      } else if (s.t === "set") {
        read.push([s, s.assignment.value]);
      } else if (s.t === "jump") {
        checkTarget(s, s.target);
      } else if (s.t === "cmd") {
        const spec = COMMANDS[s.name];
        if (!spec) {
          error(s.file, s.line, `there's no command @${s.name}`);
          continue;
        }
        if (s.args.length < spec.args) error(s.file, s.line, `@${s.name} needs ${spec.args} value${spec.args > 1 ? "s" : ""} before its settings`);
        for (const k of Object.keys(s.opts)) {
          if (!spec.opts.includes(k)) warn(s.file, s.line, `@${s.name} has no setting "${k}" (has: ${spec.opts.join(", ") || "none"})`);
        }
        const who = s.args[0];
        if (CHARACTER_COMMANDS.includes(s.name)) {
          if (!cast[who]) error(s.file, s.line, `"${who}" isn't in characters.json`);
          else if (!cast[who].hasVisual) error(s.file, s.line, `"${who}" has no model or sprites in characters.json, so it can't be on stage`);
        }
        if (s.name === "show") {
          shown.add(who);
          checkExpr(s, who, s.opts.expr);
        }
        if (s.name === "expr") checkExpr(s, who, s.args[1]);
        if (s.name === "show" && s.opts.fit && !FITS.includes(s.opts.fit)) error(s.file, s.line, `there's no framing "${s.opts.fit}" (${FITS.join(", ")})`);
        if (s.name === "look" && s.args[1] && !LOOKS.includes(s.args[1]) && !cast[s.args[1]]) {
          error(s.file, s.line, `@look can't point at "${s.args[1]}" (${LOOKS.join(", ")}, or a character's name)`);
        }
        if (s.name === "camera" && s.opts.target && !cast[s.opts.target]) error(s.file, s.line, `"${s.opts.target}" isn't in characters.json`);
        if (s.name === "doze" && s.args[1] && s.args[1] !== "off") error(s.file, s.line, `@doze takes a character and optionally "off", not "${s.args[1]}"`);
        if (s.name === "toggle") {
          const slot = s.args[1];
          const mode = s.args[2];
          if (mode && mode !== "on" && mode !== "off") error(s.file, s.line, `@toggle takes a character, a toggle slot, and optionally "on" or "off", not "${mode}"`);
          if (slot && cast[who]?.model && !cast[who].toggleSlots.includes(slot)) {
            error(s.file, s.line, cast[who].toggleSlots.length ? `${who} has no toggle "${slot}" (has: ${cast[who].toggleSlots.join(", ")})` : `${who} declares no toggle slots`);
          }
        }
        if (s.name === "act" && s.args[1] && !ACTION_IDS.includes(s.args[1])) {
          error(s.file, s.line, `there's no action "${s.args[1]}" (${ACTION_IDS.join(", ")})`);
        }
        if (s.name === "bg") checkFile(s, "bg", s.args[0], ".webp");
        if (s.name === "cg") checkFile(s, "cg", s.args[0], ".webp");
        if (s.name === "inspect" && s.args[0] !== "off") checkFile(s, "cg", s.args[0], ".webp");
        if (s.name === "clue" && s.opts.img) checkFile(s, "cg", s.opts.img, ".webp");
        if (s.name === "bgm" || s.name === "bgs" || s.name === "se") checkFile(s, s.name, s.args[0], ".mp3");
        if (s.name === "light" && !["day", "sunset", "dusk", "night", "indoor", "rain", "none"].includes(s.args[0])) {
          error(s.file, s.line, `there's no light "${s.args[0]}" (day, sunset, dusk, night, indoor, rain, none)`);
        }
        if (s.name === "bg" && s.opts.light && !["day", "sunset", "dusk", "night", "indoor", "rain", "none"].includes(s.opts.light)) {
          error(s.file, s.line, `there's no light "${s.opts.light}"`);
        }
        if (s.name === "weather" && !["petals", "rain", "snow", "embers", "off"].includes(who)) {
          error(s.file, s.line, `there's no weather "${who}" (petals, rain, snow, embers, off)`);
        }
      }
    }
  }
  for (const [s, tree] of read) {
    for (const v of variablesOf(tree)) {
      if (!assigned.has(v)) error(s.file, s.line, `variable "${v}" is never set; give it a starting value in game.json "vars"`);
    }
  }
  if (game?.titleBackground) checkFile({ file: "game.json", line: 0 }, "bg", game.titleBackground, ".webp");
  if (game?.titleMusic) checkFile({ file: "game.json", line: 0 }, "bgm", game.titleMusic, ".mp3");

  const reach = new Set();
  const queue = story.scenes[start] ? [start] : [];
  while (queue.length) {
    const id = queue.shift();
    if (reach.has(id) || !story.scenes[id]) continue;
    reach.add(id);
    const steps = story.scenes[id].steps;
    for (const s of stepsOf(story.scenes[id])) if (s.target) queue.push(s.target);
    const last = steps[steps.length - 1];
    if (!last || !["jump", "end", "menu"].includes(last.t)) {
      const next = story.order[story.order.indexOf(id) + 1];
      if (next) queue.push(next);
    }
  }
  for (const id of story.order) {
    if (!reach.has(id)) warn(story.scenes[id].file, story.scenes[id].line, `nothing leads to scene "${id}"`);
  }
  const ends = [...new Set(story.order.flatMap((id) => story.scenes[id].steps.filter((s) => s.t === "end").map((s) => s.id)))];
  for (const id of Object.keys(cast)) {
    if (cast[id].hasVisual && !shown.has(id)) warn("characters.json", 0, `${id} is never shown with @show`);
  }

  const lines = [
    `${story.order.length} scene${story.order.length === 1 ? "" : "s"}, ${ends.length} ending${ends.length === 1 ? "" : "s"}${ends.length ? ` (${ends.join(", ")})` : ""}, ${Object.keys(cast).length} character${Object.keys(cast).length === 1 ? "" : "s"}`,
  ];
  if (errors.length) lines.push("", `Errors (${errors.length}):`, ...errors.map((e) => `  ${e}`));
  if (warnings.length) lines.push("", `Warnings (${warnings.length}):`, ...warnings.map((w) => `  ${w}`));
  if (!errors.length && !warnings.length) lines.push("No problems found.");
  return {
    text: lines.join("\n"),
    data: {
      isGalgame: true,
      scenes: story.order.length,
      endings: ends,
      characters: Object.keys(cast).length,
      errors,
      warnings,
    },
  };
}

const presetMetaCache = new Map();

function resolvePresetModelPath(preset) {
  let resolved;
  if (preset.type === "html" && typeof preset.modelUrl === "string" && preset.modelUrl.trim()) {
    resolved = path.resolve(PLUGIN_ROOT, "panel", preset.modelUrl);
  } else {
    const safeId = String(preset.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    resolved = path.resolve(PLUGIN_ROOT, "assets", "characters", `${safeId}.livliv`);
  }
  if (!resolved.startsWith(`${PLUGIN_ROOT}${path.sep}`) || !fs.existsSync(resolved)) {
    throw new Error(`Preset model file is missing for "${String(preset.id ?? "")}".`);
  }
  return resolved;
}

function cachedModelMeta(fullPath) {
  if (presetMetaCache.has(fullPath)) return presetMetaCache.get(fullPath);
  const meta = modelMetaOf(fullPath);
  presetMetaCache.set(fullPath, meta);
  return meta;
}

async function loadPresetCharacters() {
  const indexPath = path.join(PLUGIN_ROOT, "assets", "characters", "index.json");
  const raw = JSON.parse(await readFile(indexPath, "utf8"));
  const list = Array.isArray(raw?.characters) ? raw.characters : [];
  const presets = [];
  for (const p of list) {
    if (!p || typeof p.id !== "string") continue;
    const filePath = resolvePresetModelPath(p);
    let expressions = [];
    let toggles = [];
    try {
      const meta = cachedModelMeta(filePath);
      expressions = meta.expressions;
      toggles = meta.toggles;
    } catch {}
    presets.push({
      id: p.id,
      name: String(p.name ?? p.id).trim(),
      source: "preset",
      kind: p.type === "html" ? "html" : "livliv",
      fullBody: Boolean(p.fullBody),
      color: p.color || "",
      persona: p.persona || "",
      ...(p.ttsVoice ? { ttsVoice: p.ttsVoice } : {}),
      ...(p.ttsPitch !== undefined ? { ttsPitch: p.ttsPitch } : {}),
      ...(p.ttsRate !== undefined ? { ttsRate: p.ttsRate } : {}),
      ...(p.live2d && typeof p.live2d === "object" ? { live2d: p.live2d } : {}),
      expressions,
      toggles,
      _filePath: filePath,
    });
  }
  return { credit: String(raw?.credit ?? ""), presets };
}

async function loadPersonalCharacters(host) {
  if (!host?.data) return [];
  const libDir = path.join(host.data, "user-characters");
  const indexPath = path.join(libDir, "index.json");
  let list = [];
  try {
    const parsed = JSON.parse(await readFile(indexPath, "utf8"));
    if (Array.isArray(parsed?.characters)) list = parsed.characters;
  } catch {
    return [];
  }
  const out = [];
  for (const u of list) {
    if (!u || typeof u.id !== "string") continue;
    const safeId = u.id.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) continue;
    const itemDir = path.join(libDir, "files", safeId);
    let expressions = [];
    let toggles = [];
    if (u.modelFile) {
      const mf = path.join(itemDir, path.basename(u.modelFile));
      if (fs.existsSync(mf)) {
        try {
          const meta = modelMetaOf(mf);
          expressions = meta.expressions;
          toggles = meta.toggles;
        } catch {}
      }
    } else if (u.spriteFiles && typeof u.spriteFiles === "object") {
      expressions = Object.keys(u.spriteFiles).filter((k) => k !== "default" && k !== "neutral");
    }
    let kind = u.kind;
    if (!kind) {
      if (u.modelFile) kind = /\.html?$/i.test(u.modelFile) ? "html" : "livliv";
      else if (u.spriteFiles) kind = "sprites";
      else kind = "text";
    }
    out.push({
      ...u,
      id: safeId,
      name: String(u.name ?? safeId).trim(),
      source: "personal",
      kind,
      color: u.color || "",
      persona: u.persona || "",
      expressions,
      toggles,
      _itemDir: itemDir,
    });
  }
  return out;
}

function toPublicLibraryItem(item) {
  return {
    id: item.id,
    name: item.name,
    source: item.source,
    kind: item.kind,
    ...(typeof item.fullBody === "boolean" ? { fullBody: item.fullBody } : {}),
    ...(item.color ? { color: item.color } : {}),
    ...(item.persona ? { persona: item.persona } : {}),
    ...(item.fit ? { fit: item.fit } : {}),
    expressions: item.expressions ?? [],
    toggles: item.toggles ?? [],
    ...(item.savedAt ? { savedAt: item.savedAt } : {}),
  };
}

function findLibraryCharacter(queryRaw, sourceMode, presets, personal) {
  const q = String(queryRaw ?? "").trim();
  if (!q) throw new Error("Character ID or name is required.");
  const qLower = q.toLowerCase();
  const allowPreset = sourceMode !== "personal";
  const allowPersonal = sourceMode !== "preset";

  const personalById = allowPersonal ? personal.find((p) => p.id.toLowerCase() === qLower) : undefined;
  const presetById = allowPreset ? presets.find((p) => p.id.toLowerCase() === qLower) : undefined;
  if (personalById && presetById) {
    throw new Error(
      `Character ID "${q}" exists in both personal library and built-in presets; pass source="personal" or source="preset".`,
    );
  }
  if (personalById) return personalById;
  if (presetById) return presetById;

  const personalByName = allowPersonal
    ? personal.find((p) => String(p.name ?? "").trim().toLowerCase() === qLower)
    : undefined;
  const presetByName = allowPreset
    ? presets.find((p) => String(p.name ?? "").trim().toLowerCase() === qLower)
    : undefined;
  if (personalByName && presetByName) {
    throw new Error(
      `Character "${q}" exists in both personal library (${personalByName.id}) and built-in presets (${presetByName.id}); pass source="personal", source="preset", or the exact id.`,
    );
  }
  if (personalByName) return personalByName;
  if (presetByName) return presetByName;

  const available = [];
  if (allowPreset && presets.length) {
    available.push(`presets: ${presets.map((p) => `${p.id} (${p.name})`).join(", ")}`);
  }
  if (allowPersonal) {
    available.push(
      personal.length
        ? `personal: ${personal.map((p) => `${p.id} (${p.name})`).join(", ")}`
        : "personal: (empty)",
    );
  }
  throw new Error(`No character matching "${q}" found (${available.join("; ")}).`);
}

function nextCastColor(characters) {
  const used = new Set((characters ?? []).map((c) => c.color).filter(Boolean));
  return DEFAULT_CAST_COLORS.find((c) => !used.has(c)) ?? DEFAULT_CAST_COLORS[(characters?.length ?? 0) % DEFAULT_CAST_COLORS.length];
}

function sanitizeCastName(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/[\s:[\]@#?"=,;{}()]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
}

function describeNameProblem(name, problem) {
  if (problem === "empty") return "Character name cannot be empty.";
  if (problem === "long") return `Character name "${name}" is longer than 24 characters.`;
  if (problem === "marks") return `Character name "${name}" cannot contain spaces or : [ ] @ # ? " = , ; { } ( ).`;
  if (problem === "reserved") return `Character name "${name}" is reserved by @look (${LOOKS.join(", ")}).`;
  return `Character "${name}" is already in characters.json; pass replace="${name}" to swap their model, or pass a different asName.`;
}

function uniqueCastName(baseName, existingNames) {
  const taken = new Set(existingNames);
  let out = baseName;
  let n = 2;
  while (taken.has(out) || nameProblem(out, existingNames)) {
    const suffix = String(n++);
    const stem = baseName.slice(0, Math.max(1, 24 - suffix.length));
    out = `${stem}${suffix}`;
  }
  return out;
}

function allocateProjectFile(projectRoot, dirRel, stemRaw, extWithDot, reservedPaths) {
  const cleanStem = String(stemRaw || "character").replace(/[^a-zA-Z0-9_-]/g, "") || "character";
  const ext = extWithDot.startsWith(".") ? extWithDot.toLowerCase() : `.${extWithDot.toLowerCase()}`;
  let rel = `${dirRel}/${cleanStem}${ext}`;
  let n = 1;
  while (reservedPaths.has(rel) || fs.existsSync(path.join(projectRoot, rel))) {
    n++;
    rel = `${dirRel}/${cleanStem}${n}${ext}`;
  }
  reservedPaths.add(rel);
  return rel;
}

async function removeUnreferencedProjectAssets(projectRoot, candidatePaths, characters) {
  const referenced = new Set();
  for (const ch of characters ?? []) {
    if (ch?.model) referenced.add(ch.model);
    for (const p of Object.values(spritesOf(ch))) referenced.add(p);
  }
  const rootReal = await realpath(projectRoot).catch(() => undefined);
  if (!rootReal) return;
  const charsReal = await realpath(path.join(rootReal, "characters")).catch(() => undefined);
  if (!charsReal || !charsReal.startsWith(`${rootReal}${path.sep}`)) return;
  for (const rel of new Set(candidatePaths.filter(Boolean))) {
    if (referenced.has(rel) || !rel.startsWith("characters/")) continue;
    const targetReal = await realpath(path.join(rootReal, rel)).catch(() => undefined);
    if (targetReal && targetReal.startsWith(`${charsReal}${path.sep}`)) {
      await rm(targetReal, { force: true }).catch(() => {});
    }
  }
}

function formatLibraryLine(item) {
  const tags = [item.kind === "html" ? "HTML Live2D" : item.kind === "sprites" ? "sprites" : item.kind === "text" ? "text-only" : "LivLiv"];
  if (item.fullBody) tags.push("full-body");
  const expr = item.expressions?.length ? ` | expr: ${item.expressions.join(", ")}` : "";
  const tog = item.toggles?.length ? ` | toggles: ${item.toggles.join(", ")}` : "";
  const bio = item.persona ? ` — ${item.persona}` : "";
  return `  - ${item.id} (${item.name}) [${tags.join(", ")}]${expr}${tog}${bio}`;
}

export default [
  {
    name: "check",
    summary: "Check the project's Galgame story scripts, characters, variables, expressions and asset files",
    description:
      "Reads game.json, characters.json and every listed .gal story file in the project, checking scene jumps, choices, variable initialization, character expressions (.livliv models and static sprites), line lengths and referenced assets under assets/.",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: {
        strict: {
          type: "boolean",
          description: "Fail with an error when any script or asset errors are found",
        },
      },
    },
    examples: [{ input: {}, about: "Check the current Galgame project's scripts, characters and assets" }],
    async run(input, host) {
      if (!host.project || !fs.existsSync(path.join(host.project, "game.json"))) {
        if (input?.strict) throw new Error("game.json is missing in this project.");
        return {
          text: "No game.json in this project (not a Galgame project).",
          data: { isGalgame: false, scenes: 0, endings: [], characters: 0, errors: [], warnings: [] },
        };
      }
      const result = checkGalgameProject(host.project);
      if (input?.strict && result.data.errors.length) throw new Error(result.text);
      return result;
    },
  },
  {
    name: "characters_library",
    command: ["characters", "library"],
    summary: "List available characters in the built-in preset library and the user's personal character library",
    description:
      "Lists built-in HTML Live2D and LivLiv (.livliv) character presets shipped with the Galgame plugin alongside saved templates in the user's personal character library, including supported expressions and toggle slots.",
    risk: "read",
    input: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: ["all", "preset", "personal"],
          description: "Which library to list: 'all' (default), 'preset', or 'personal'",
        },
      },
    },
    examples: [{ input: {}, about: "List built-in preset characters and saved personal library characters" }],
    async run(input, host) {
      const source = input?.source ?? "all";
      const { credit, presets } = source === "personal" ? { credit: "", presets: [] } : await loadPresetCharacters();
      const personal = source === "preset" ? [] : await loadPersonalCharacters(host);
      const publicPresets = presets.map(toPublicLibraryItem);
      const publicPersonal = personal.map(toPublicLibraryItem);

      const lines = [];
      if (source !== "personal") {
        lines.push(`Built-in presets (${publicPresets.length}):`, ...publicPresets.map(formatLibraryLine));
      }
      if (source !== "preset") {
        if (lines.length) lines.push("");
        lines.push(
          `Personal library (${publicPersonal.length}):`,
          ...(publicPersonal.length ? publicPersonal.map(formatLibraryLine) : ["  (none saved yet)"]),
        );
      }
      return {
        text: lines.join("\n"),
        data: {
          credit,
          presets: publicPresets,
          personal: publicPersonal,
        },
      };
    },
  },
  {
    name: "character_add",
    command: ["characters", "add"],
    summary: "Add a character from the built-in preset library or personal library to the project, or replace an existing character's model",
    description:
      "Copies a character model (.livliv or HTML Live2D) or sprite set from the built-in preset library or the user's personal character library into characters/, registers or updates the entry in characters.json, and ensures LivLiv attribution in game.json when adding a LivLiv preset. Open Galgame panels refresh automatically.",
    risk: "write",
    scope: "project",
    positional: ["character"],
    input: {
      type: "object",
      required: ["character"],
      properties: {
        character: {
          type: "string",
          minLength: 1,
          description: "Preset ID or name (e.g. 'd03ft', 'Nana', 'v05', 'Lilith', 'fox_v3', '狐狸巫女') or personal library ID or name (e.g. 'u_...')",
        },
        source: {
          type: "string",
          enum: ["auto", "preset", "personal"],
          description: "Library to search: 'auto' (default), 'preset', or 'personal'",
        },
        asName: {
          type: "string",
          description: "Optional custom character name in characters.json and .gal scripts (no spaces or script punctuation)",
        },
        replace: {
          type: "string",
          description: "Optional existing character name in characters.json whose visual model/sprites should be replaced in place",
        },
        color: {
          type: "string",
          description: "Optional nameplate hex color override (e.g. '#e7799b')",
        },
        persona: {
          type: "string",
          description: "Optional persona / voice notes override in characters.json",
        },
      },
    },
    examples: [
      { input: { character: "d03ft", source: "preset" }, about: "Add the built-in Nana (.livliv) preset character to the project" },
      { input: { character: "v05", asName: "莉莉丝", persona: "冷静神秘的转校生" }, about: "Add preset Lilith under a custom Chinese script name and persona" },
    ],
    async run(input, host) {
      if (!host.project) throw new Error("character_add must run inside a Galgame project.");
      const sourceMode = input?.source ?? "auto";
      const [{ presets }, personal] = await Promise.all([
        sourceMode === "personal" ? Promise.resolve({ presets: [] }) : loadPresetCharacters(),
        sourceMode === "preset" ? Promise.resolve([]) : loadPersonalCharacters(host),
      ]);
      const chosen = findLibraryCharacter(input?.character, sourceMode, presets, personal);

      const charsJsonPath = path.join(host.project, "characters.json");
      let castData = { characters: [] };
      if (fs.existsSync(charsJsonPath)) {
        const parsed = JSON.parse(await readFile(charsJsonPath, "utf8"));
        castData = parsed && typeof parsed === "object" ? parsed : { characters: [] };
        if (!Array.isArray(castData.characters)) castData.characters = [];
      }

      const replaceName = typeof input?.replace === "string" ? input.replace.trim() : "";
      const explicitAsName = typeof input?.asName === "string" ? input.asName.trim() : "";
      const colorOverride = typeof input?.color === "string" ? input.color.trim() : "";
      const hasPersonaOverride = typeof input?.persona === "string";
      const personaOverride = hasPersonaOverride ? input.persona.trim() : "";

      const reservedPaths = new Set();
      for (const ch of castData.characters) {
        if (ch?.model) reservedPaths.add(ch.model);
        for (const p of Object.values(spritesOf(ch))) reservedPaths.add(p);
      }

      const writtenFiles = [];
      const copyAssetsFor = async (displayStem) => {
        let newModel;
        let newSprites;
        if (chosen.source === "preset") {
          const isHtml = chosen.kind === "html";
          const ext = isHtml ? ".html" : ".livliv";
          const stem = isHtml ? `${chosen.id}_live2d` : chosen.id;
          const bytes = await readFile(chosen._filePath);
          const rel = allocateProjectFile(host.project, "characters", stem, ext, reservedPaths);
          await assertRealpathInsideProject(host.project, rel);
          writtenFiles.push(await host.write(rel, bytes));
          newModel = rel;
        } else if (chosen.modelFile) {
          const ext = (path.extname(chosen.modelFile) || ".livliv").toLowerCase();
          const src = path.join(chosen._itemDir, path.basename(chosen.modelFile));
          const bytes = await readFile(src);
          const stem = String(displayStem || chosen.name || chosen.id).replace(/[^a-zA-Z0-9_-]/g, "") || chosen.id;
          const rel = allocateProjectFile(host.project, "characters", stem, ext, reservedPaths);
          await assertRealpathInsideProject(host.project, rel);
          writtenFiles.push(await host.write(rel, bytes));
          newModel = rel;
        } else if (chosen.spriteFiles && typeof chosen.spriteFiles === "object" && Object.keys(chosen.spriteFiles).length) {
          newSprites = {};
          const stem = String(displayStem || chosen.name || chosen.id).replace(/[^a-zA-Z0-9_-]/g, "") || "character";
          for (const [key, fname] of Object.entries(chosen.spriteFiles)) {
            const ext = (path.extname(fname) || ".png").toLowerCase();
            const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, "") || "img";
            const bytes = await readFile(path.join(chosen._itemDir, path.basename(fname)));
            const rel = allocateProjectFile(host.project, "characters/sprites", `${stem}_${safeKey}`, ext, reservedPaths);
            await assertRealpathInsideProject(host.project, rel);
            writtenFiles.push(await host.write(rel, bytes));
            newSprites[key] = rel;
          }
        }
        return { newModel, newSprites };
      };

      let finalEntry;
      let action = "added";

      if (replaceName) {
        const target = castData.characters.find((c) => c.name === replaceName);
        if (!target) {
          const names = castData.characters.map((c) => c.name).join(", ") || "(empty)";
          throw new Error(`Character "${replaceName}" is not in characters.json (current cast: ${names}).`);
        }
        if (chosen.kind === "text") {
          throw new Error(
            `Library character "${chosen.name}" (${chosen.id}) is text-only and has no model or sprites to replace "${replaceName}".`,
          );
        }

        let nextName = target.name;
        if (explicitAsName && explicitAsName !== target.name) {
          const others = castData.characters.filter((c) => c !== target).map((c) => c.name);
          const prob = nameProblem(explicitAsName, others);
          if (prob) throw new Error(describeNameProblem(explicitAsName, prob));
          nextName = explicitAsName;
        }

        const oldAssets = [target.model, ...Object.values(spritesOf(target))].filter(Boolean);
        const { newModel, newSprites } = await copyAssetsFor(nextName);

        delete target.model;
        delete target.sprite;
        delete target.sprites;
        delete target.live2d;
        if (newModel) {
          target.model = newModel;
          if (chosen.live2d && typeof chosen.live2d === "object") {
            target.live2d = structuredClone(chosen.live2d);
          }
        } else if (newSprites) {
          target.sprites = newSprites;
        }
        if (colorOverride) target.color = colorOverride;
        if (hasPersonaOverride) target.persona = personaOverride;

        if (nextName !== target.name) {
          const allNames = new Set(castData.characters.map((c) => c.name));
          let storyFiles = ["story/main.gal"];
          const gamePath = path.join(host.project, "game.json");
          if (fs.existsSync(gamePath)) {
            try {
              const g = JSON.parse(await readFile(gamePath, "utf8"));
              if (Array.isArray(g?.story) && g.story.length) storyFiles = g.story;
            } catch {}
          }
          for (const relStory of storyFiles) {
            const cleanStory = inProject(relStory, "story", { allowWrite: true });
            const fullStory = path.join(host.project, cleanStory);
            if (!fs.existsSync(fullStory)) continue;
            const srcText = await readFile(fullStory, "utf8");
            const renamed = renameIn(srcText, target.name, nextName, allNames);
            if (renamed !== srcText) {
              await assertRealpathInsideProject(host.project, cleanStory);
              writtenFiles.push(await host.write(cleanStory, new TextEncoder().encode(renamed)));
            }
          }
          target.name = nextName;
        }

        await assertRealpathInsideProject(host.project, "characters.json");
        writtenFiles.push(
          await host.write("characters.json", new TextEncoder().encode(`${JSON.stringify(castData, null, 2)}\n`)),
        );
        await removeUnreferencedProjectAssets(host.project, oldAssets, castData.characters);
        finalEntry = target;
        action = "replaced";
      } else {
        const existingNames = castData.characters.map((c) => c.name);
        let finalName;
        if (explicitAsName) {
          const prob = nameProblem(explicitAsName, existingNames);
          if (prob) throw new Error(describeNameProblem(explicitAsName, prob));
          finalName = explicitAsName;
        } else {
          let base = sanitizeCastName(chosen.name) || sanitizeCastName(chosen.id) || "角色";
          if (nameProblem(base, [])) base = sanitizeCastName(chosen.id) || "character";
          finalName = uniqueCastName(base, existingNames);
        }

        const { newModel, newSprites } = await copyAssetsFor(finalName);
        finalEntry = {
          name: finalName,
          color: colorOverride || chosen.color || nextCastColor(castData.characters),
          persona: hasPersonaOverride ? personaOverride : chosen.persona || "",
          ...(newModel ? { model: newModel } : {}),
          ...(newSprites ? { sprites: newSprites } : {}),
          ...(chosen.scale !== undefined ? { scale: chosen.scale } : {}),
          ...(chosen.y !== undefined ? { y: chosen.y } : {}),
          ...(chosen.fit ? { fit: chosen.fit } : {}),
          ...(chosen.tuning && typeof chosen.tuning === "object" ? { tuning: structuredClone(chosen.tuning) } : {}),
          ...(chosen.toggles && typeof chosen.toggles === "object" && !Array.isArray(chosen.toggles)
            ? { toggles: structuredClone(chosen.toggles) }
            : {}),
          ...(chosen.tts === false ? { tts: false } : {}),
          ...(chosen.ttsVoice ? { ttsVoice: chosen.ttsVoice } : {}),
          ...(chosen.ttsPitch !== undefined ? { ttsPitch: chosen.ttsPitch } : {}),
          ...(chosen.ttsRate !== undefined ? { ttsRate: chosen.ttsRate } : {}),
          ...(chosen.live2d && typeof chosen.live2d === "object" ? { live2d: structuredClone(chosen.live2d) } : {}),
        };
        castData.characters.push(finalEntry);
        await assertRealpathInsideProject(host.project, "characters.json");
        writtenFiles.push(
          await host.write("characters.json", new TextEncoder().encode(`${JSON.stringify(castData, null, 2)}\n`)),
        );
      }

      if (chosen.source === "preset" && chosen.kind === "livliv") {
        const gamePath = path.join(host.project, "game.json");
        if (fs.existsSync(gamePath)) {
          try {
            const gameJson = JSON.parse(await readFile(gamePath, "utf8"));
            if (gameJson && typeof gameJson === "object") {
              const credits = Array.isArray(gameJson.credits) ? [...gameJson.credits] : [];
              if (!credits.some((line) => /livliv/i.test(String(line)))) {
                const isEn = String(gameJson.language ?? "").toLowerCase().startsWith("en");
                credits.push(isEn ? "Characters: LivLiv (livliv.ai)" : "角色：LivLiv（livliv.ai）");
                gameJson.credits = credits;
                await assertRealpathInsideProject(host.project, "game.json");
                writtenFiles.push(
                  await host.write("game.json", new TextEncoder().encode(`${JSON.stringify(gameJson, null, 2)}\n`)),
                );
              }
            }
          } catch {}
        }
      }

      const exprHint = chosen.expressions?.length ? ` (expressions: neutral, ${chosen.expressions.join(", ")})` : "";
      const summary =
        action === "replaced"
          ? `Replaced "${replaceName}"${finalEntry.name !== replaceName ? ` (renamed to "${finalEntry.name}")` : ""} with ${chosen.source} character "${chosen.name}" (${chosen.id})${exprHint}.`
          : `Added "${finalEntry.name}" from ${chosen.source} library (${chosen.id}, ${chosen.kind})${exprHint}.`;

      return {
        text: summary,
        data: {
          action,
          source: chosen.source,
          sourceId: chosen.id,
          character: finalEntry,
          expressions: chosen.expressions ?? [],
          toggles: Array.isArray(chosen.toggles) ? chosen.toggles : [],
        },
        files: writtenFiles,
      };
    },
  },
  {
    name: "panel_read",
    agents: false,
    summary: "Read a UTF-8 project file or list a project folder for the Galgame panels",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: {
        file: { type: "string", description: "Project-relative UTF-8 text file to read" },
        folder: { type: "string", description: "Project-relative folder to list" },
      },
    },
    async run(input, host) {
      if (!host.project) {
        return { text: "Not in a project.", data: { inProject: false, exists: false, files: [] } };
      }
      const rootReal = await realpath(host.project);
      if (typeof input.file === "string" && input.file.trim()) {
        const clean = inProject(input.file, "file");
        const target = path.join(rootReal, clean);
        const real = await realpath(target).catch(() => undefined);
        if (!real || !real.startsWith(`${rootReal}${path.sep}`)) {
          return { text: `No ${clean}`, data: { inProject: true, exists: false } };
        }
        const info = await stat(real).catch(() => undefined);
        if (!info?.isFile()) return { text: `No ${clean}`, data: { inProject: true, exists: false } };
        const content = await readFile(real, "utf8");
        return { text: `Read ${clean}`, data: { inProject: true, exists: true, text: content } };
      }
      if (typeof input.folder === "string" && input.folder.trim()) {
        const clean = inProject(input.folder, "folder");
        const target = path.join(rootReal, clean);
        const real = await realpath(target).catch(() => undefined);
        if (!real || !real.startsWith(`${rootReal}${path.sep}`)) {
          return { text: `No ${clean}`, data: { inProject: true, files: [] } };
        }
        const items = await readdir(real, { withFileTypes: true }).catch(() => []);
        const files = items
          .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
          .map((entry) => `${clean}/${entry.name}`)
          .sort();
        return { text: `Listed ${clean}`, data: { inProject: true, files } };
      }
      return { text: "Ready", data: { inProject: true } };
    },
  },
  {
    name: "panel_write",
    agents: false,
    summary: "Write a project file from the Galgame Characters or Story panel",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
        text: { type: "string" },
        base64: { type: "string" },
        saveMedia: { type: "boolean" },
      },
    },
    async run(input, host) {
      let bytes;
      if (typeof input.base64 === "string") {
        bytes = new Uint8Array(Buffer.from(input.base64, "base64"));
      } else if (typeof input.text === "string") {
        bytes = new TextEncoder().encode(input.text);
      } else {
        throw new Error("panel_write requires either text or base64.");
      }
      if (input.saveMedia) {
        const safeName = sanitizeMediaFilename(input.path);
        const saved = await host.save(safeName, bytes);
        const savedPath = host.project ? path.relative(host.project, saved).split(path.sep).join("/") : saved;
        return { text: `Saved ${savedPath}`, data: { savedPath }, files: [saved] };
      }
      if (!host.project) throw new Error("Not in a project.");
      const clean = inProject(input.path, "path", { allowWrite: true });
      if (!isAllowedPanelWritePath(clean)) {
        throw new Error(`panel_write only modifies Galgame project files; got ${clean}.`);
      }
      await assertRealpathInsideProject(host.project, clean);
      const written = await host.write(clean, bytes);
      return { text: `Saved ${clean}`, files: [written] };
    },
  },
  {
    name: "panel_delete",
    agents: false,
    summary: "Remove an unreferenced character model or sprite file from characters/",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
      },
    },
    async run(input, host) {
      const clean = inProject(input.path, "path", { allowWrite: true });
      if (!clean.startsWith("characters/")) {
        throw new Error(`panel_delete only removes files inside characters/; got ${clean}.`);
      }
      const rootReal = await realpath(host.project);
      const charsReal = await realpath(path.join(rootReal, "characters")).catch(() => undefined);
      if (!charsReal || !charsReal.startsWith(`${rootReal}${path.sep}`)) {
        return { text: `Nothing to remove at ${clean}` };
      }
      const targetReal = await realpath(path.join(rootReal, clean)).catch(() => undefined);
      if (!targetReal || !targetReal.startsWith(`${charsReal}${path.sep}`)) {
        return { text: `Nothing to remove at ${clean}` };
      }
      await rm(targetReal, { force: true });
      return { text: `Removed ${clean}`, files: [path.join(host.project, clean)] };
    },
  },
  {
    name: "user_library_list",
    agents: false,
    summary: "List the current user's private saved character templates",
    risk: "read",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      if (!host.data) return { text: "No user library folder.", data: { characters: [] } };
      const libDir = path.join(host.data, "user-characters");
      const indexPath = path.join(libDir, "index.json");
      let list = [];
      try {
        const parsed = JSON.parse(await readFile(indexPath, "utf8"));
        if (Array.isArray(parsed?.characters)) list = parsed.characters;
      } catch {
        return { text: "0 saved user characters", data: { characters: [] } };
      }
      const out = [];
      for (const item of list) {
        if (!item || typeof item.id !== "string") continue;
        let thumbDataUrl = "";
        const thumbName = item.thumbFile || item.spriteFiles?.default || Object.values(item.spriteFiles ?? {})[0];
        if (thumbName) {
          const thumbPath = path.join(libDir, "files", item.id, path.basename(thumbName));
          try {
            const buf = await readFile(thumbPath);
            const ext = path.extname(thumbPath).toLowerCase();
            const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/webp";
            thumbDataUrl = `data:${mime};base64,${buf.toString("base64")}`;
          } catch {}
        }
        out.push({ ...item, thumbDataUrl });
      }
      return { text: `${out.length} saved user characters`, data: { characters: out } };
    },
  },
  {
    name: "user_library_save",
    agents: false,
    summary: "Save a project character into the current user's private template library",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      required: ["character"],
      properties: {
        character: { type: "object" },
        thumbDataUrl: { type: "string" },
      },
    },
    async run(input, host) {
      if (!host.data) throw new Error("User plugin data directory is unavailable.");
      const c = input.character ?? {};
      const name = String(c.name ?? "").trim();
      if (!name) throw new Error("Character needs a name.");
      const libDir = path.join(host.data, "user-characters");
      const filesRoot = path.join(libDir, "files");
      await mkdir(filesRoot, { recursive: true });
      const id = `u_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const itemDir = path.join(filesRoot, id);
      await mkdir(itemDir, { recursive: true });

      const rootReal = host.project ? await realpath(host.project) : "";
      let kind = "text";
      let modelFile;
      let spriteFiles;

      if (typeof c.model === "string" && c.model.trim() && rootReal) {
        const clean = inProject(c.model, "model");
        const srcReal = await realpath(path.join(rootReal, clean)).catch(() => undefined);
        if (!srcReal || !srcReal.startsWith(`${rootReal}${path.sep}`)) {
          throw new Error(`Model file not found: ${clean}`);
        }
        const ext = (path.extname(srcReal) || ".livliv").toLowerCase();
        modelFile = `model${ext}`;
        await copyFile(srcReal, path.join(itemDir, modelFile));
        kind = /\.html?$/i.test(ext) ? "html" : "livliv";
      } else {
        const sprites = spritesOf(c);
        const entries = Object.entries(sprites);
        if (entries.length && rootReal) {
          spriteFiles = {};
          let idx = 0;
          for (const [k, rel] of entries) {
            const clean = inProject(rel, "sprite");
            const srcReal = await realpath(path.join(rootReal, clean)).catch(() => undefined);
            if (!srcReal || !srcReal.startsWith(`${rootReal}${path.sep}`)) continue;
            const ext = (path.extname(srcReal) || ".png").toLowerCase();
            const safeKey = String(k).replace(/[^a-zA-Z0-9_-]/g, "_") || `s${idx}`;
            const destName = `${idx++}_${safeKey}${ext}`;
            await copyFile(srcReal, path.join(itemDir, destName));
            spriteFiles[k] = destName;
          }
          if (Object.keys(spriteFiles).length) kind = "sprites";
          else spriteFiles = undefined;
        }
      }

      let thumbFile;
      if (typeof input.thumbDataUrl === "string" && input.thumbDataUrl.startsWith("data:image/")) {
        const m = input.thumbDataUrl.match(/^data:image\/(webp|png|jpeg|jpg);base64,(.+)$/i);
        if (m) {
          const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
          thumbFile = `thumb.${ext}`;
          await writeFile(path.join(itemDir, thumbFile), Buffer.from(m[2], "base64"));
        }
      }

      const entry = {
        id,
        name,
        kind,
        ...(modelFile ? { modelFile } : {}),
        ...(spriteFiles ? { spriteFiles } : {}),
        ...(thumbFile ? { thumbFile } : {}),
        color: c.color || "",
        persona: c.persona || "",
        ...(c.scale !== undefined ? { scale: c.scale } : {}),
        ...(c.y !== undefined ? { y: c.y } : {}),
        ...(c.fit ? { fit: c.fit } : {}),
        ...(c.tuning && typeof c.tuning === "object" ? { tuning: c.tuning } : {}),
        ...(c.toggles && typeof c.toggles === "object" ? { toggles: c.toggles } : {}),
        ...(c.tts === false ? { tts: false } : {}),
        ...(c.ttsVoice ? { ttsVoice: c.ttsVoice } : {}),
        ...(c.ttsPitch !== undefined ? { ttsPitch: c.ttsPitch } : {}),
        ...(c.ttsRate !== undefined ? { ttsRate: c.ttsRate } : {}),
        ...(c.live2d && typeof c.live2d === "object" ? { live2d: c.live2d } : {}),
        savedAt: new Date().toISOString(),
      };

      const indexPath = path.join(libDir, "index.json");
      await withUserLibraryLock(async () => {
        let list = [];
        try {
          const parsed = JSON.parse(await readFile(indexPath, "utf8"));
          if (Array.isArray(parsed?.characters)) list = parsed.characters;
        } catch {}
        list.unshift(entry);
        await writeJsonAtomic(indexPath, { characters: list });
      });
      return { text: `Saved ${name} to personal character library`, data: { character: entry } };
    },
  },
  {
    name: "user_library_apply",
    agents: false,
    summary: "Copy a character from the user's private library into the current project",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
        fileBase: { type: "string" },
      },
    },
    async run(input, host) {
      if (!host.data || !host.project) throw new Error("Project or user library is unavailable.");
      const id = String(input.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const libDir = path.join(host.data, "user-characters");
      const indexPath = path.join(libDir, "index.json");
      const parsed = JSON.parse(await readFile(indexPath, "utf8"));
      const item = (parsed?.characters ?? []).find((x) => x.id === id);
      if (!item) throw new Error(`Saved character not found: ${id}`);

      const itemDir = path.join(libDir, "files", id);
      const baseClean = String(input.fileBase || item.name || id).replace(/[^a-zA-Z0-9_-]/g, "") || "character";
      const writtenFiles = [];
      let model;
      let sprites;

      if (item.modelFile) {
        const ext = (path.extname(item.modelFile) || ".livliv").toLowerCase();
        const src = path.join(itemDir, path.basename(item.modelFile));
        const bytes = await readFile(src);
        let n = 1;
        let rel = `characters/${baseClean}${ext}`;
        while (fs.existsSync(path.join(host.project, rel))) rel = `characters/${baseClean}${++n}${ext}`;
        writtenFiles.push(await host.write(rel, bytes));
        model = rel;
      } else if (item.spriteFiles && typeof item.spriteFiles === "object") {
        sprites = {};
        for (const [key, fname] of Object.entries(item.spriteFiles)) {
          const ext = (path.extname(fname) || ".png").toLowerCase();
          const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, "") || "img";
          const bytes = await readFile(path.join(itemDir, path.basename(fname)));
          let n = 1;
          let rel = `characters/sprites/${baseClean}_${safeKey}${ext}`;
          while (fs.existsSync(path.join(host.project, rel))) rel = `characters/sprites/${baseClean}_${safeKey}${++n}${ext}`;
          writtenFiles.push(await host.write(rel, bytes));
          sprites[key] = rel;
        }
      }

      return {
        text: `Applied ${item.name} from personal character library`,
        data: { character: item, model, sprites },
        files: writtenFiles,
      };
    },
  },
  {
    name: "user_library_delete",
    agents: false,
    summary: "Delete a character from the current user's private template library",
    risk: "write",
    input: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
      },
    },
    async run(input, host) {
      if (!host.data) return { text: "No user library folder." };
      const id = String(input.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const libDir = path.join(host.data, "user-characters");
      const indexPath = path.join(libDir, "index.json");
      const updated = await withUserLibraryLock(async () => {
        let list = [];
        try {
          const parsed = JSON.parse(await readFile(indexPath, "utf8"));
          if (Array.isArray(parsed?.characters)) list = parsed.characters;
        } catch {
          return false;
        }
        const next = list.filter((x) => x.id !== id);
        await writeJsonAtomic(indexPath, { characters: next });
        return true;
      });
      if (!updated) return { text: "User library empty." };
      await rm(path.join(libDir, "files", id), { recursive: true, force: true });
      return { text: `Removed ${id} from personal character library` };
    },
  },
];
