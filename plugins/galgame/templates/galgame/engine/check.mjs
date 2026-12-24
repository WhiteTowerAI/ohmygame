#!/usr/bin/env node
// Checks the story before anyone plays it: run `node engine/check.mjs` in the
// project. It reads game.json, characters.json and every story file the same way the
// game does, then lists what would go wrong: a scene that isn't there, a
// character or expression that doesn't exist, a missing picture or sound, a
// variable that is never given a value, a scene nothing leads to, a line too
// long for the text box. Exits with 1 when there is an error.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { emptyStory, parseInto, variablesOf, splitPauses, castOf, nameProblem, meantAsName, ACTION_IDS, CHARACTER_COMMANDS, COMMANDS, FITS, LOOKS } from "./script.js";

// fileURLToPath, not URL.pathname: a project under "Application Support" has a space in its path.
const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const errors = [];
const warnings = [];
const at = (file, line) => (line ? `${file}:${line}` : file);
const error = (file, line, message) => errors.push(`${at(file, line)}  ${message}`);
const warn = (file, line, message) => warnings.push(`${at(file, line)}  ${message}`);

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

const exists = (rel) => fs.existsSync(path.join(root, rel));
function asset(folder, id, ext) {
  if (/^(?:https?:|data:)/.test(id)) return null;
  if (id.includes("/")) return id;
  return `assets/${folder}/${id}${/\.[a-z0-9]+$/i.test(id) ? "" : ext}`;
}

/** The expressions and toggle slots a .livliv package or single-file HTML Live2D player has. */
const HTML_LIVE2D_EXPRESSIONS = ["normal", "smile", "happy", "shy", "surprised", "sad", "angry", "wink", "closed", "talk"];
const MAX_MODEL_JSON_BYTES = 4 * 1024 * 1024;
function modelMetaOf(file) {
  const full = path.join(root, file);
  if (/\.html?$/i.test(file)) {
    const html = fs.readFileSync(full, "utf8");
    if (!/\bL2D\b|gl-canvas/i.test(html)) throw new Error("isn't a recognized HTML Live2D player");
    return { expressions: [...HTML_LIVE2D_EXPRESSIONS], toggles: [] };
  }
  const buf = fs.readFileSync(full);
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

const game = readJson("game.json");
const castFile = readJson("characters.json", { characters: [] });
// Characters go by one name, the one the script writes.
const NAME_PROBLEMS = {
  empty: "has no name",
  long: "has a name longer than 24 characters",
  marks: "has spaces or one of : [ ] @ # ? \" = , ; { } ( ) in its name, which the script can't write",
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
        const meta = modelMetaOf(c.model);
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
for (const id of story.order) for (const s of stepsOf(story.scenes[id])) {
  if (s.t === "set") assigned.add(s.assignment.var);
  if (s.t === "choice") for (const e of s.effects) assigned.add(e.var);
}

const shown = new Set();
const maxChars = Number(game?.maxLineLength ?? (game?.orientation === "portrait" ? 70 : 90));
const checkTarget = (s, target) => {
  if (!story.scenes[target]) error(s.file, s.line, `there's no scene "${target}"`);
};
const checkExpr = (s, who, expr) => {
  const c = cast[who];
  if (!c || !c.hasVisual || !expr || expr === "neutral" || expr === "default") return;
  if (c.expressions.length && !c.expressions.includes(expr)) error(s.file, s.line, `${who} has no expression "${expr}" (has: neutral, ${c.expressions.join(", ")})`);
};
const checkFile = (s, folder, id, ext) => {
  if (!id || ["off", "stop", "black", "reset"].includes(id)) return;
  const rel = asset(folder, id, ext);
  if (rel && !exists(rel)) error(s.file, s.line, `${rel} is missing`);
};

for (const id of story.order) {
  const scene = story.scenes[id];
  const last = scene.steps[scene.steps.length - 1];
  if (!last) warn(scene.file, scene.line, `scene "${id}" is empty`);
  else if (!["jump", "end", "menu"].includes(last.t)) warn(scene.file, scene.line, `scene "${id}" doesn't end with -> scene, a choice or @end, so it runs on into the next scene in the file`);
  for (const s of stepsOf(scene)) {
    if (s.t === "say") {
      // `Name: text` with a name no character has reads as narration. Say so
      // when it looks meant as a name: a word like an id, or nearly a name.
      if (s.speaker && meantAsName(s.speaker, names)) warn(s.file, s.line, `"${s.speaker}" isn't a character in characters.json, so this line is narration; if it's dialogue, use a character's name`);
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
      for (const k of Object.keys(s.opts)) if (!spec.opts.includes(k)) warn(s.file, s.line, `@${s.name} has no setting "${k}" (has: ${spec.opts.join(", ") || "none"})`);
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
      if (s.name === "look" && s.args[1] && !LOOKS.includes(s.args[1]) && !cast[s.args[1]]) error(s.file, s.line, `@look can't point at "${s.args[1]}" (${LOOKS.join(", ")}, or a character's name)`);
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
      if (s.name === "act" && s.args[1] && !ACTION_IDS.includes(s.args[1])) error(s.file, s.line, `there's no action "${s.args[1]}" (${ACTION_IDS.join(", ")})`);
      if (s.name === "bg") checkFile(s, "bg", s.args[0], ".webp");
      if (s.name === "cg") checkFile(s, "cg", s.args[0], ".webp");
      if (s.name === "inspect" && s.args[0] !== "off") checkFile(s, "cg", s.args[0], ".webp");
      if (s.name === "clue" && s.opts.img) checkFile(s, "cg", s.opts.img, ".webp");
      if (s.name === "bgm" || s.name === "bgs" || s.name === "se") checkFile(s, s.name, s.args[0], ".mp3");
      if (s.name === "light" && !["day", "sunset", "dusk", "night", "indoor", "rain", "none"].includes(s.args[0])) error(s.file, s.line, `there's no light "${s.args[0]}" (day, sunset, dusk, night, indoor, rain, none)`);
      if (s.name === "bg" && s.opts.light && !["day", "sunset", "dusk", "night", "indoor", "rain", "none"].includes(s.opts.light)) error(s.file, s.line, `there's no light "${s.opts.light}"`);
      if (s.name === "weather" && !["petals", "rain", "snow", "embers", "off"].includes(who)) error(s.file, s.line, `there's no weather "${who}" (petals, rain, snow, embers, off)`);
    }
  }
}
for (const [s, tree] of read) for (const v of variablesOf(tree)) if (!assigned.has(v)) error(s.file, s.line, `variable "${v}" is never set; give it a starting value in game.json "vars"`);
for (const k of ["titleBackground"]) if (game?.[k]) checkFile({ file: "game.json", line: 0 }, "bg", game[k], ".webp");
if (game?.titleMusic) checkFile({ file: "game.json", line: 0 }, "bgm", game.titleMusic, ".mp3");

// Scenes nothing leads to, and endings.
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
for (const id of story.order) if (!reach.has(id)) warn(story.scenes[id].file, story.scenes[id].line, `nothing leads to scene "${id}"`);
const ends = story.order.flatMap((id) => story.scenes[id].steps.filter((s) => s.t === "end").map((s) => s.id));

for (const id of Object.keys(cast)) if (cast[id].hasVisual && !shown.has(id)) warn("characters.json", 0, `${id} is never shown with @show`);

const out = [];
out.push(`${story.order.length} scenes, ${ends.length} ending${ends.length === 1 ? "" : "s"}${ends.length ? ` (${[...new Set(ends)].join(", ")})` : ""}, ${Object.keys(cast).length} characters`);
if (errors.length) out.push("", `Errors (${errors.length}):`, ...errors.map((e) => `  ${e}`));
if (warnings.length) out.push("", `Warnings (${warnings.length}):`, ...warnings.map((w) => `  ${w}`));
if (!errors.length && !warnings.length) out.push("No problems found.");
console.log(out.join("\n"));
process.exit(errors.length ? 1 : 0);
