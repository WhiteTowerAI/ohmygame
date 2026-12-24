// The Galgame plugin's entries: `omg galgame check` for agents and developers to validate story scripts, characters,
// variables and assets, plus page-only entries (`agents: false`) used by the Characters and Story panels to read, list,
// write and clean up project files inside OhMyGame's v3 sandboxed iframe model.
import crypto from "node:crypto";
import fs from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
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
  splitPauses,
  variablesOf,
} from "./panel/script.js";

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
