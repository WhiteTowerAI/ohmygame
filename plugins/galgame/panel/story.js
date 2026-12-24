// The Story panel: the story's scenes, choices and endings drawn from the
// .gal files, and the selected scene to read. It only shows the story; the
// agent writes it. The scripts are read with a copy of the engine's own
// reader (script.js, kept the same as templates/galgame/engine/script.js).
import { connect } from "./bridge.js";
import { emptyStory, parseInto, castOf, meantAsName, CHARACTER_COMMANDS } from "./script.js";
import { readAvatar } from "./package.js";
import { STORY_TEXT } from "./story-i18n.js";
import { ACTIONS, STANDARD_EXPRESSIONS } from "./i18n.js";

const host = await connect();
const locale = STORY_TEXT[host.locale] ? host.locale : "en";
const t = STORY_TEXT[locale];
const actionNames = ACTIONS[locale];
const exprNames = STANDARD_EXPRESSIONS[locale];
document.documentElement.lang = host.locale;
const app = document.getElementById("app");

const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v === true) el.setAttribute(k, "");
    else if (v !== undefined && v !== false && v !== null) el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
  return el;
};
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

const state = { selected: undefined, model: undefined, error: "", view: undefined, editingSource: false, ownWriteAt: 0 };

// ---------------------------------------------------------------------------
// Reading & light editing of .gal files

async function updateGalLine(file, lineNo, transform) {
  if (!file || !lineNo) return false;
  const text = await host.files.text(file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const idx = lineNo - 1;
  if (idx < 0 || idx >= lines.length) return false;
  const nextLine = transform(lines[idx]);
  if (nextLine === undefined || nextLine === lines[idx]) return false;
  lines[idx] = nextLine;
  state.ownWriteAt = Date.now();
  await host.files.write(file, lines.join(eol));
  return true;
}

function replaceSayLineText(rawLine, step, newText) {
  const clean = String(newText ?? "").replace(/\r?\n+/g, " ").trim();
  if (!clean) return rawLine;
  if (step.who) {
    const m = rawLine.match(/^(\s*[^:\n：]+?[:：]\s*)(.*)$/);
    if (m) return `${m[1]}${clean}`;
  } else {
    const colon = rawLine.match(/^(\s*[:：]\s*)(.*)$/);
    if (colon) return `${colon[1]}${clean}`;
    const indent = rawLine.match(/^(\s*)(.*)$/);
    if (indent) return `${indent[1]}${clean}`;
  }
  return rawLine;
}

function replaceOptionLineText(rawLine, newText) {
  const clean = String(newText ?? "").replace(/\r?\n+/g, " ").trim();
  if (!clean) return rawLine;
  const m = rawLine.match(/^(\s*\?\s*)(.*?)(\s*->.*)$/);
  if (!m) return rawLine;
  const safe = clean.includes("->") ? `"${clean.replace(/"/g, '\\"')}"` : clean;
  return `${m[1]}${safe}${m[3]}`;
}

function sceneSliceRange(model, scene, totalLines) {
  const start = Math.max(0, (scene.line || 1) - 1);
  let end = totalLines;
  for (const s of model.scenes.values()) {
    if (s.scene.file === scene.file && s.scene.line > scene.line) {
      end = Math.min(end, s.scene.line - 1);
    }
  }
  return [start, end];
}

async function readSceneSource(model, scene) {
  const text = await host.files.text(scene.file);
  const lines = text.split(/\r?\n/);
  const [start, end] = sceneSliceRange(model, scene, lines.length);
  return lines.slice(start, end).join("\n").replace(/\n+$/, "");
}

async function writeSceneSource(model, scene, nextSlice) {
  const text = await host.files.text(scene.file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const [start, end] = sceneSliceRange(model, scene, lines.length);
  const replacement = String(nextSlice ?? "").replace(/\r?\n$/, "").split(/\r?\n/);
  if (end < lines.length && replacement.length && replacement[replacement.length - 1] !== "") {
    replacement.push("");
  }
  const nextLines = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
  state.ownWriteAt = Date.now();
  await host.files.write(scene.file, nextLines.join(eol));
}

async function readProject() {
  let game;
  try {
    game = JSON.parse(await host.files.text("game.json"));
  } catch (error) {
    return { error: /not found|ENOENT|no such/i.test(String(error?.message)) ? t.noGame : t.readFailed("game.json", error?.message ?? error) };
  }
  let cast = {};
  try {
    cast = castOf(JSON.parse(await host.files.text("characters.json")));
  } catch {
    cast = {};
  }
  const names = new Set(Object.keys(cast));
  const story = emptyStory();
  const files = Array.isArray(game.story) && game.story.length ? game.story : ["story/main.gal"];
  const failed = [];
  for (const file of files) {
    try {
      parseInto(story, file, await host.files.text(file), names);
    } catch (error) {
      failed.push(t.readFailed(file, error?.message ?? error));
    }
  }
  return { game, cast, story, failed };
}

/** Exactly what each choice, jump and condition leads to, and what each scene says about itself. */
function analyse({ game, cast, story }) {
  const names = new Set(Object.keys(cast));
  const order = story.order;
  const start = story.scenes[game.start] ? game.start : order[0];
  const scenes = new Map();
  for (const [index, id] of order.entries()) {
    const scene = story.scenes[id];
    const edges = [];
    const endings = [];
    const who = new Set();
    const problems = [];
    for (const step of scene.steps) {
      if (step.t === "menu") for (const o of step.options) edges.push({ to: o.target, kind: "choice", label: o.text, when: o.when, line: o.line });
      else if (step.t === "if") edges.push({ to: step.target, kind: "if", when: step.when, line: step.line });
      else if (step.t === "jump") edges.push({ to: step.target, kind: "jump", line: step.line });
      else if (step.t === "end") endings.push({ id: step.id, title: step.title || step.id });
      if (step.t === "say" && step.who) who.add(step.who);
      if (step.t === "cmd" && step.name === "show" && step.args[0]) who.add(step.args[0]);
      // Any command that names someone must name a character.
      if (step.t === "cmd" && CHARACTER_COMMANDS.includes(step.name) && step.args[0] && !cast[step.args[0]]) problems.push(t.noCharacter(step.args[0]));
      if (step.t === "say" && step.speaker && meantAsName(step.speaker, names)) problems.push(t.notSpeaker(step.speaker));
    }
    const last = scene.steps[scene.steps.length - 1];
    // A scene that doesn't end with a jump, a choice or an ending runs on into the next one.
    if (!last || !["jump", "end", "menu"].includes(last.t)) {
      const next = order[index + 1];
      if (next) edges.push({ to: next, kind: "next" });
    }
    for (const e of edges) if (!story.scenes[e.to]) problems.push(t.noScene(e.to));
    scenes.set(id, { id, scene, edges, endings, who: [...who].filter((w) => cast[w]), problems: [...new Set(problems)] });
  }
  // Problems the reader found, put in the scene whose lines they're in.
  for (const p of story.problems) {
    const inFile = order.filter((id) => story.scenes[id].file === p.file);
    const owner = inFile.filter((id) => story.scenes[id].line <= p.line).at(-1) ?? inFile[0];
    if (owner) scenes.get(owner).problems.push(`${p.message} (${p.file}:${p.line})`);
  }
  // What can be reached from the start.
  const reached = new Set();
  const queue = start ? [start] : [];
  while (queue.length) {
    const id = queue.shift();
    if (reached.has(id) || !scenes.has(id)) continue;
    reached.add(id);
    for (const e of scenes.get(id).edges) queue.push(e.to);
  }
  return { cast, start, scenes, reached };
}

// ---------------------------------------------------------------------------
// Laying the scenes out: rows by how many steps from the start, endings under
// their scene, scenes nothing leads to at the bottom.

const NODE = { w: 168, h: 56 };
const END = { w: 148, h: 34 };
const GAP = { x: 64, y: 92 }; // room across for a label beside each line
const PAD = 32;

function layout(model) {
  // Rows by the longest way from the start, so a scene sits below every scene
  // that leads to it; a jump back up (to a scene already on the way) doesn't count.
  const targets = (id) => model.scenes.get(id).edges.map((e) => e.to).filter((to) => model.scenes.has(to));
  const rowsFrom = (roots, base) => {
    const depth = new Map();
    const done = new Set();
    const onWay = new Set();
    const back = new Set();
    const topo = [];
    const visit = (id) => {
      if (done.has(id) || placed.has(id)) return;
      onWay.add(id);
      for (const to of targets(id)) {
        if (onWay.has(to)) back.add(`${id}>${to}`);
        else visit(to);
      }
      onWay.delete(id);
      done.add(id);
      topo.unshift(id);
    };
    for (const r of roots) visit(r);
    for (const id of topo) if (!depth.has(id)) depth.set(id, base);
    for (const id of topo) for (const to of targets(id)) if (!back.has(`${id}>${to}`) && !placed.has(to) && done.has(to)) depth.set(to, Math.max(depth.get(to), depth.get(id) + 1));
    for (const [id, d] of depth) {
      placed.add(id);
      rowOf.set(id, d);
    }
  };
  const rowOf = new Map();
  const placed = new Set();
  if (model.start) rowsFrom([model.start], 0);
  // Scenes nothing leads to go below, each with what only it leads to.
  for (const id of model.scenes.keys()) {
    if (placed.has(id)) continue;
    const below = Math.max(-1, ...[...rowOf].map(([k, d]) => d + (model.scenes.get(k).endings.length ? 1 : 0)));
    rowsFrom([id], below + 1);
  }
  const depth = rowOf;
  // Nodes: scenes, and an ending node under each scene that ends.
  const nodes = [];
  for (const [id, s] of model.scenes) {
    nodes.push({ key: id, kind: "scene", id, row: depth.get(id), ...NODE });
    s.endings.forEach((ending, i) => nodes.push({ key: `end:${id}:${i}`, kind: "end", id, ending, row: depth.get(id) + 1, ...END }));
  }
  // A line that skips rows passes a waypoint in each row between, which takes
  // a little room there, so it goes round the scenes instead of through them.
  const routes = new Map(); // edge → the nodes it runs through, first to last
  const parents = new Map(nodes.map((n) => [n.key, []]));
  for (const [id, s] of model.scenes) {
    s.edges.forEach((e, k) => {
      if (!model.scenes.has(e.to)) return;
      const [a, b] = [depth.get(id), depth.get(e.to)];
      const chain = [id];
      for (let r = a + 1; r < b; r++) {
        const key = `via:${id}:${k}:${r}`;
        nodes.push({ key, kind: "via", row: r, w: 12, h: NODE.h });
        parents.set(key, [chain.at(-1)]);
        chain.push(key);
      }
      chain.push(e.to);
      if (b > a) parents.get(e.to).push(chain.at(-2));
      routes.set(e, chain);
    });
    s.endings.forEach((_, i) => parents.get(`end:${id}:${i}`).push(id));
  }
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const rows = [];
  for (const n of nodes) (rows[n.row] ??= []).push(n);
  const place = () => {
    const width = Math.max(...rows.filter(Boolean).map((r) => r.reduce((w, n) => w + n.w, 0) + GAP.x * (r.length - 1)));
    rows.forEach((row, r) => {
      if (!row) return;
      const total = row.reduce((w, n) => w + n.w, 0) + GAP.x * (row.length - 1);
      let x = PAD + (width - total) / 2;
      for (const n of row) {
        n.x = x;
        n.y = PAD + r * (NODE.h + GAP.y);
        x += n.w + GAP.x;
      }
    });
    return width;
  };
  place();
  for (let pass = 0; pass < 2; pass++) {
    rows.forEach((row, r) => {
      if (!row || r === 0) return;
      const centre = (n) => {
        const above = parents.get(n.key).map((k) => byKey.get(k)).filter((p) => p && p.row < n.row);
        return above.length ? above.reduce((s, p) => s + p.x + p.w / 2, 0) / above.length : n.x;
      };
      row.sort((a, b) => centre(a) - centre(b));
    });
    place();
  }
  const width = place() + PAD * 2 + 80;
  const height = PAD * 2 + rows.length * NODE.h + (rows.length - 1) * GAP.y;
  return { nodes, byKey, routes, width, height };
}

// ---------------------------------------------------------------------------
// Text

const OPS = { "==": "=", "!=": "≠", "<=": "≤", ">=": "≥", "<": "<", ">": ">", "+": "+", "-": "−", "*": "×", "/": "÷", "%": "%" };
function formatExpr(tree, top = true) {
  if (!tree) return "";
  if ("value" in tree) return typeof tree.value === "string" ? `“${tree.value}”` : String(tree.value);
  if (tree.var) return tree.var;
  if (tree.op === "not") return `!${formatExpr(tree.a, false)}`;
  if (tree.op === "neg") return `−${formatExpr(tree.a, false)}`;
  const op = tree.op === "&&" ? ` ${t.and} ` : tree.op === "||" ? ` ${t.or} ` : ` ${OPS[tree.op] ?? tree.op} `;
  const text = `${formatExpr(tree.a, false)}${op}${formatExpr(tree.b, false)}`;
  return top ? text : `(${text})`;
}
const formatEffect = (e) => `${e.var} ${e.op === "=" ? "=" : e.op === "+=" ? "+" : "−"}${formatExpr(e.value)}`;
const exprOf = (id) => (id && id !== "neutral" ? exprNames[id] ?? id : "");

function describe(cmd) {
  const c = t.cmd;
  const [a, b] = cmd.args;
  const o = cmd.opts;
  switch (cmd.name) {
    case "bg": return a === "off" || a === "black" ? c.bgOff : c.bg(a, o.light);
    case "light": return c.light(a);
    case "weather": return c.weather(a);
    case "show": return c.show(a, exprOf(o.expr));
    case "hide": return c.hide(a);
    case "expr": return c.expr(a, exprOf(b) || b);
    case "act": return c.act(a, actionNames[b] ?? b);
    case "look": return c.look(a, t.looks[b] ?? b);
    case "doze": return c.doze(a, b === "off");
    case "move": return c.move(a, o.pos ?? "");
    case "camera": return a === "reset" || o.reset !== undefined ? c.cameraReset : c.camera(o.zoom, o.target ? o.target : "");
    case "shake": return c.shake;
    case "flash": return c.flash;
    case "cg": return c.cg(a);
    case "bgm": return c.bgm(a);
    case "bgs": return c.bgs(a);
    case "se": return c.se(a);
    case "wait": return c.wait(a);
    default: return `@${cmd.name} ${cmd.args.join(" ")}`.trim();
  }
}

// ---------------------------------------------------------------------------
// Portraits for the scenes' characters, read from each package once.

const avatars = new Map();
function avatarFor(model) {
  if (/\.html?$/i.test(model)) return Promise.resolve(undefined);
  if (!avatars.has(model)) avatars.set(model, host.files.read(model).then(readAvatar).catch(() => undefined));
  return avatars.get(model);
}
function portrait(id) {
  const c = state.model.cast[id];
  const el = h("span", { class: "portrait", title: c?.name || id, style: `--who:${c?.color ?? "var(--color-text-tertiary)"}` }, (c?.name || id).slice(0, 1));
  if (c?.model) avatarFor(c.model).then((url) => url && el.replaceChildren(h("img", { src: url, alt: "" })));
  return el;
}

// ---------------------------------------------------------------------------
// Drawing

let graphEl;
let graphSize;
let nodeEls = new Map();

function publishSceneState() {
  if (state.error || !state.model?.scenes?.size) {
    host.state(state.error || "No scenes yet", null);
    return;
  }
  const current = state.model.scenes.get(state.selected);
  if (!current) return;
  host.state(`Selected scene "${current.id}" (${current.scene.file}:${current.scene.line})`, {
    selected: current.id,
    file: current.scene.file,
    line: current.scene.line,
    reachable: state.model.reached.has(current.id),
    problems: current.problems,
    totalScenes: state.model.scenes.size,
  });
}

function render() {
  if (state.error) {
    publishSceneState();
    app.replaceChildren(h("div", { class: "empty" }, h("omg-banner", { tone: "warning" }, state.error)));
    return;
  }
  const model = state.model;
  if (!model.scenes.size) {
    publishSceneState();
    app.replaceChildren(h("div", { class: "empty" }, ...model.failed.map((f) => h("omg-banner", { tone: "warning" }, f)), h("omg-empty", { heading: t.empty, description: t.emptyHint })));
    return;
  }
  if (!model.scenes.has(state.selected)) state.selected = model.start;
  publishSceneState();
  const wrap = h("div", { class: "graph-wrap" }, graph(model));
  const detail = h("aside", { class: "detail" });
  app.replaceChildren(h("div", { class: "story" }, h("div", { class: "main" }, ...model.failed.map((f) => h("omg-banner", { tone: "warning" }, f)), wrap), detail));
  canvas(wrap);
  drawDetail(detail);
}

function graph(model) {
  const { nodes, byKey, routes, width, height } = layout(model);
  const box = h("div", { class: "graph", style: `width:${width}px;height:${height}px` });
  const lines = svg("svg", { class: "edges", width, height, viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" });
  const defs = svg("defs");
  const marker = svg("marker", { id: "arrow", viewBox: "0 0 8 8", refX: "7", refY: "4", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" });
  marker.append(svg("path", { d: "M1 1 7 4 1 7", fill: "none", stroke: "context-stroke", "stroke-width": "1.25", "stroke-linecap": "round", "stroke-linejoin": "round" }));
  defs.append(marker);
  lines.append(defs);
  box.append(lines);

  const labels = [];
  const taken = new Set();
  // How far a label beside the line into `n` can run before it meets the next
  // thing in that row: a scene's edge, or the line through a waypoint.
  const roomRight = (n) => {
    const next = nodes.filter((m) => m.row === n.row && m.x > n.x).sort((a, b) => a.x - b.x)[0];
    const stop = !next ? Infinity : next.kind === "via" ? next.x + next.w / 2 : next.x;
    return stop - (n.x + n.w / 2 + 6) - 6;
  };
  const edge = (from, to, e, via = []) => {
    let d;
    let mid;
    let side = false;
    let room = 150;
    if (to.row > from.row) {
      // Down through each waypoint: a curve between rows, straight past a waypoint.
      const stops = [from, ...via, to];
      d = "";
      for (let i = 0; i < stops.length - 1; i++) {
        const [p, q] = [stops[i], stops[i + 1]];
        const [x1, y1, x2, y2] = [p.x + p.w / 2, p.y + p.h, q.x + q.w / 2, q.y];
        const k = (y2 - y1) / 2;
        d += `${i ? ` L${x1} ${y1}` : `M${x1} ${y1}`} C${x1} ${y1 + k}, ${x2} ${y2 - k}, ${x2} ${y2}`;
        // The label reads to the right of the line where it comes straight
        // down into the next row, just above the arrow.
        if (i === 0) {
          mid = [x2 + 6, y2 - 22];
          side = true;
          room = roomRight(q) - 6;
        }
      }
    } else if (to.row === from.row) {
      // Along the row: side to side, with the label above the line.
      const right = to.x > from.x;
      const [x1, x2, y] = [right ? from.x + from.w : from.x, right ? to.x : to.x + to.w, from.y + from.h / 2];
      d = `M${x1} ${y} L${x2} ${y}`;
      mid = [(x1 + x2) / 2, y - 12];
    } else {
      // Back to an earlier row: round the right-hand side.
      const [x1, y1, x2, y2] = [from.x + from.w, from.y + from.h / 2, to.x + to.w, to.y + to.h / 2];
      const out = Math.max(x1, x2) + 48;
      d = `M${x1} ${y1} C${out} ${y1}, ${out} ${y2}, ${x2} ${y2}`;
      mid = [(x1 + 3 * out + 3 * out + x2) / 8, (y1 + 3 * y1 + 3 * y2 + y2) / 8];
    }
    lines.append(svg("path", { d, class: `edge ${e?.kind ?? "end"}`, "marker-end": "url(#arrow)" }));
    const text = [e?.kind === "choice" ? e.label : "", e?.when ? t.when(formatExpr(e.when)) : ""].filter(Boolean).join(" · ");
    if (!text) return;
    // Two labelled lines into one place stack instead of covering each other.
    while (side && taken.has(`${mid[0]},${mid[1]}`)) mid[1] -= 20;
    taken.add(`${mid[0]},${mid[1]}`);
    labels.push(h("span", { class: `edge-label ${e.kind}${side ? " side" : ""}`, title: text, style: `left:${mid[0]}px;top:${mid[1]}px;max-width:${Math.min(150, room)}px` }, text));
  };
  for (const [id, s] of model.scenes) {
    const from = byKey.get(id);
    for (const e of s.edges) if (byKey.has(e.to)) edge(from, byKey.get(e.to), e, (routes.get(e) ?? []).slice(1, -1).map((k) => byKey.get(k)));
    s.endings.forEach((_, i) => edge(from, byKey.get(`end:${id}:${i}`)));
  }

  nodeEls = new Map();
  for (const n of nodes) {
    if (n.kind === "via") continue;
    const s = model.scenes.get(n.id);
    const style = `left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px`;
    if (n.kind === "end") {
      box.append(h("div", { class: "end-node", style, title: n.ending.title }, h("span", { class: "end-mark" }, t.ending), h("span", { class: "end-title" }, n.ending.title)));
      continue;
    }
    const first = s.scene.steps.find((step) => step.t === "say");
    const el = h(
      "button",
      {
        class: "node" + (n.id === state.selected ? " selected" : "") + (model.reached.has(n.id) ? "" : " unreached"),
        type: "button",
        style,
        "aria-pressed": String(n.id === state.selected),
        onclick: () => select(n.id),
      },
      h(
        "span",
        { class: "node-head" },
        h("span", { class: "node-name" }, n.id),
        n.id === model.start ? h("span", { class: "start" }, t.start) : undefined,
        s.problems.length ? h("span", { class: "dot-bad", title: s.problems.join("\n") }) : undefined,
      ),
      h("span", { class: "node-foot" }, h("span", { class: "faces" }, ...s.who.slice(0, 4).map(portrait)), first ? h("span", { class: "node-line" }, first.text.replace(/\[wait=\d+\]/g, "")) : undefined),
    );
    nodeEls.set(n.id, el);
    box.append(el);
  }
  box.append(...labels);
  graphEl = box;
  graphSize = { width, height, byKey };
  return box;
}

// The graph is a canvas that moves as the app's Canvas does: the middle button
// or a swipe moves it, a pinch (or ⌘/Ctrl and the wheel) zooms at the app's
// pace, within its range. Nothing here can be selected, so the left button
// moves it too, and a double-click on the empty stage fits it again. The view
// lasts while the story changes underneath.
const ZOOM = { min: 0.1, max: 2 };
const MAC = navigator.platform.startsWith("Mac");
const KEEP = 64; // this much of the graph always stays in view

function canvas(wrap) {
  if (!state.view) state.view = fitView(wrap);
  showView(wrap);
  let drag;
  wrap.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    // The middle button would otherwise start the browser's own autoscroll.
    if (e.button === 1) e.preventDefault();
    drag = { id: e.pointerId, px: e.clientX, py: e.clientY, x: state.view.x, y: state.view.y, moved: false };
  });
  wrap.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const [dx, dy] = [e.clientX - drag.px, e.clientY - drag.py];
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      // Only now, so a plain click still reaches the scene under the pointer.
      drag.moved = true;
      wrap.setPointerCapture(e.pointerId);
      wrap.classList.add("panning");
    }
    Object.assign(state.view, { x: drag.x + dx, y: drag.y + dy });
    showView(wrap);
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.moved) {
      wrap.classList.remove("panning");
      // The drag ends in a click; it shouldn't pick the scene it ended on.
      const swallow = (c) => c.stopPropagation();
      addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => removeEventListener("click", swallow, true), 0);
    }
    drag = undefined;
  };
  wrap.addEventListener("pointerup", end);
  wrap.addEventListener("pointercancel", end);
  wrap.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const v = state.view;
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        // A pinch arrives as a wheel with Ctrl held. Zoom about the pointer.
        const r = wrap.getBoundingClientRect();
        const [px, py] = [e.clientX - r.left, e.clientY - r.top];
        // The app's pinch step (editor-canvas.tsx, pinchedViewport).
        const delta = -e.deltaY * (e.deltaMode === 1 ? 0.05 : e.deltaMode ? 1 : 0.002) * (MAC ? 10 : 1);
        const z = Math.min(ZOOM.max, Math.max(ZOOM.min, v.z * 2 ** delta));
        Object.assign(v, { x: px - ((px - v.x) * z) / v.z, y: py - ((py - v.y) * z) / v.z, z });
      } else Object.assign(v, { x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit });
      showView(wrap);
    },
    { passive: false },
  );
  wrap.addEventListener("dblclick", (e) => {
    if (e.target.closest(".node, .end-node, .edge-label")) return;
    state.view = fitView(wrap);
    showView(wrap, true);
  });
  // Tabbing to a scene off the stage brings it into view.
  wrap.addEventListener("focusin", (e) => {
    const id = [...nodeEls].find(([, el]) => el === e.target)?.[0];
    if (id) reveal(id);
  });
}

/** The whole graph centred with a fifth to spare and at most full size, as the
 *  app fits its Canvas; a big story stops shrinking while its text can still
 *  be read, and then starts from the top. */
function fitView(wrap) {
  const { width, height } = graphSize;
  const [w, h] = [wrap.clientWidth, wrap.clientHeight];
  const z = Math.max(0.75, Math.min(1, w / (width * 1.2), h / (height * 1.2)));
  return { x: (w - width * z) / 2, y: height * z > h ? 0 : (h - height * z) / 2, z };
}

function showView(wrap, ease = false) {
  const v = state.view;
  const { width, height } = graphSize;
  v.x = Math.min(wrap.clientWidth - KEEP, Math.max(KEEP - width * v.z, v.x));
  v.y = Math.min(wrap.clientHeight - KEEP, Math.max(KEEP - height * v.z, v.y));
  graphEl.classList.toggle("easing", ease);
  graphEl.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
}

/** Moves the view so the scene is on the stage, if it isn't already. */
function reveal(id) {
  const wrap = app.querySelector(".graph-wrap");
  const n = graphSize?.byKey.get(id);
  if (!wrap || !n) return;
  const v = state.view;
  const [left, top] = [v.x + n.x * v.z, v.y + n.y * v.z];
  const [right, bottom] = [left + n.w * v.z, top + n.h * v.z];
  if (left >= 0 && top >= 0 && right <= wrap.clientWidth && bottom <= wrap.clientHeight) return;
  Object.assign(v, { x: wrap.clientWidth / 2 - (n.x + n.w / 2) * v.z, y: wrap.clientHeight / 2 - (n.y + n.h / 2) * v.z });
  showView(wrap, true);
}

function select(id, scroll = false) {
  state.selected = id;
  state.editingSource = false;
  publishSceneState();
  for (const [key, el] of nodeEls) {
    el.classList.toggle("selected", key === id);
    el.setAttribute("aria-pressed", String(key === id));
  }
  if (scroll) reveal(id);
  drawDetail(app.querySelector(".detail"));
}

function makeInlineEditable(el, initialValue, { multiline = true, onSave }) {
  el.classList.add("editable-text");
  el.title = t.clickToEdit;
  el.addEventListener("click", (event) => {
    event.stopPropagation();
    const input = multiline
      ? h("textarea", { class: "inline-edit", rows: String(Math.max(2, Math.min(6, Math.ceil(initialValue.length / 26)))) })
      : h("input", { class: "inline-edit", type: "text" });
    input.value = initialValue;
    let finished = false;
    const cancel = () => {
      if (finished) return;
      finished = true;
      input.replaceWith(el);
    };
    const commit = async () => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      if (!next || next === initialValue.trim()) {
        input.replaceWith(el);
        return;
      }
      const changed = await onSave(next);
      if (changed) {
        host.request("ui.toast", { message: t.saved, tone: "success" }).catch(() => {});
        await refresh();
      } else {
        input.replaceWith(el);
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commit();
      }
    });
    input.addEventListener("blur", commit);
    el.replaceWith(input);
    input.focus();
    input.select();
  });
  return el;
}

function drawDetail(detail) {
  if (!detail) return;
  const model = state.model;
  const s = model.scenes.get(state.selected);
  if (!s) return detail.replaceChildren(h("p", { class: "quiet" }, t.pick));

  const head = h(
    "div",
    { class: "scene-head" },
    h("h2", { class: "scene-name", title: s.id }, s.id),
    h(
      "div",
      { class: "scene-actions" },
      h(
        "button",
        {
          class: "scene-btn",
          type: "button",
          onclick: () => {
            state.editingSource = !state.editingSource;
            drawDetail(detail);
          },
        },
        state.editingSource ? t.doneEdit : t.editSource,
      ),
    ),
  );

  if (state.editingSource) {
    const editor = h("textarea", { class: "source-editor", spellcheck: "false" });
    const saveNow = async () => {
      await writeSceneSource(model, s.scene, editor.value);
      state.editingSource = false;
      host.request("ui.toast", { message: t.saved, tone: "success" }).catch(() => {});
      await refresh();
    };
    editor.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveNow();
      } else if (e.key === "Escape") {
        e.preventDefault();
        state.editingSource = false;
        drawDetail(detail);
      }
    });
    readSceneSource(model, s.scene)
      .then((src) => {
        if (editor.isConnected) editor.value = src;
      })
      .catch(() => {});

    detail.replaceChildren(
      ...[
        head,
        h("p", { class: "quiet" }, t.sourceHint),
        s.problems.length && h("omg-banner", { tone: "bad" }, h("div", { class: "problems" }, ...s.problems.map((p) => h("div", {}, p)))),
        h(
          "div",
          { class: "source-wrap" },
          editor,
          h(
            "div",
            { class: "source-foot" },
            h(
              "button",
              {
                class: "scene-btn",
                type: "button",
                onclick: () => {
                  state.editingSource = false;
                  drawDetail(detail);
                },
              },
              t.cancel,
            ),
            h("button", { class: "scene-btn primary", type: "button", onclick: saveNow }, t.saveSource),
          ),
        ),
      ].filter(Boolean),
    );
    return;
  }

  const go = (to) => (model.scenes.has(to) ? h("button", { class: "go", type: "button", onclick: () => select(to, true) }, `→ ${to}`) : h("span", { class: "go missing" }, `→ ${to}`));
  const lines = [];
  s.scene.steps.forEach((step, i) => {
    const prev = s.scene.steps[i - 1];
    if (step.t === "say") {
      const c = step.who ? model.cast[step.who] : undefined;
      const textEl = makeInlineEditable(
        h("span", { class: "text" }, step.text.replace(/\[wait=\d+\]/g, "")),
        step.text,
        {
          multiline: true,
          onSave: (nextText) => updateGalLine(s.scene.file, step.line, (raw) => replaceSayLineText(raw, step, nextText)),
        },
      );
      lines.push(
        h(
          "div",
          { class: "say" + (step.who ? "" : " narration") },
          step.who ? h("span", { class: "who", style: `color:${c?.color ?? "inherit"}` }, step.who, step.expr && step.expr !== "neutral" ? h("span", { class: "expr" }, exprOf(step.expr)) : undefined) : undefined,
          textEl,
        ),
      );
    } else if (step.t === "cmd") lines.push(h("div", { class: "direction" }, describe(step)));
    else if (step.t === "set") lines.push(h("div", { class: "direction mono" }, formatEffect(step.assignment)));
    else if (step.t === "if") lines.push(h("div", { class: "flow" }, h("span", { class: "cond" }, t.when(formatExpr(step.when))), go(step.target)));
    else if (step.t === "jump") lines.push(h("div", { class: "flow" }, prev?.t === "if" ? h("span", { class: "cond" }, t.otherwise) : undefined, go(step.target)));
    else if (step.t === "end") lines.push(h("div", { class: "ending" }, h("span", { class: "end-mark" }, t.ending), step.title || step.id));
    else if (step.t === "menu")
      lines.push(
        h(
          "div",
          { class: "menu" },
          ...step.options.map((o) => {
            const optText = makeInlineEditable(h("span", { class: "option-text" }, o.text), o.text, {
              multiline: false,
              onSave: (nextText) => updateGalLine(s.scene.file, o.line, (raw) => replaceOptionLineText(raw, nextText)),
            });
            return h(
              "div",
              { class: "option" },
              optText,
              h("span", { class: "option-meta" }, go(o.target), o.effects.length ? h("span", { class: "mono" }, o.effects.map(formatEffect).join(", ")) : undefined, o.when ? h("span", { class: "cond" }, t.when(formatExpr(o.when))) : undefined),
            );
          }),
        ),
      );
  });
  const next = s.edges.find((e) => e.kind === "next");
  if (next) lines.push(h("div", { class: "flow" }, h("span", { class: "cond" }, t.runsOn), go(next.to)));
  detail.replaceChildren(
    ...[
      head,
      !model.reached.has(s.id) && h("p", { class: "quiet" }, t.unreachable),
      s.problems.length && h("omg-banner", { tone: "bad" }, h("div", { class: "problems" }, ...s.problems.map((p) => h("div", {}, p)))),
      h("div", { class: "script" }, ...lines),
    ].filter(Boolean),
  );
}

// ---------------------------------------------------------------------------

async function refresh() {
  const project = await readProject();
  if (project.error) {
    state.error = project.error;
    state.model = undefined;
  } else {
    state.error = "";
    state.model = { ...analyse(project), failed: project.failed };
  }
  render();
}

host.on("files", ({ paths } = {}) => {
  if (!paths && Date.now() - state.ownWriteAt < 2000) return;
  if (paths && !paths.some((p) => p === "game.json" || p === "characters.json" || p.endsWith(".gal") || p.startsWith("characters/"))) return;
  if (paths?.some((p) => p.startsWith("characters/"))) avatars.clear();
  refresh();
});

try {
  await refresh();
} catch (err) {
  app.replaceChildren(h("div", { class: "empty" }, h("omg-banner", { tone: "bad" }, String(err?.message ?? err))));
}
