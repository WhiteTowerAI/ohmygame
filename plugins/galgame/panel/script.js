// Reads .gal story files into scenes of steps. Used by the game (engine/game.js)
// and by the checker (engine/check.mjs), so both read a story the same way.
// The format is described in the Galgame Skill's references/script.md.

const SCENE = /^===\s*(?:scene\s*:\s*)?([A-Za-z0-9_][\w.-]*)\s*===\s*$/;
// What can't be in a character's name: the script writes it before a colon
// and as a command's value, so no spaces and none of the script's own marks.
const NAME_CHAR = "[^\\s:：\\[\\]@#?\"“”「」=,;{}()（）]";
const SAY = new RegExp(`^(${NAME_CHAR}{1,24})\\s*(?:\\[([^\\]]*)\\])?\\s*[:：]\\s*(.*)$`, "u");
const CHOICE = /^\?\s*(.+?)\s*->\s*([A-Za-z0-9_][\w.-]*)\s*(?:\{([^}]*)\})?\s*(?:if\s+(.+))?$/;

/** Splits `a b="c d" e=f` into tokens, keeping quoted text together. */
export function tokenize(text) {
  const out = [];
  const re = /\s*([^\s"=]+=)?("(?:[^"\\]|\\.)*"|\S+)/g;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0].trim()) break;
    const key = m[1] ? m[1].slice(0, -1) : undefined;
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"') && value.length > 1) value = JSON.parse(value);
    out.push(key ? { key, value } : { value });
  }
  return out;
}

/** `@show sena pos=left expr=shy` → { name: "show", args: ["sena"], opts: { pos: "left", expr: "shy" } } */
function command(text) {
  const [head = "", ...rest] = tokenize(text);
  const args = [];
  const opts = {};
  for (const token of rest) {
    if (token.key) opts[token.key] = token.value;
    else args.push(token.value);
  }
  return { name: head.value?.toLowerCase() ?? "", args, opts };
}

/** `shy, voice=v001` → { expr: "shy", voice: "v001" } */
function sayOptions(text) {
  const out = {};
  for (const part of (text ?? "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq < 0) out.expr = item;
    else out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return out;
}

function unquote(text) {
  const t = text.trim();
  if (t.length > 1 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("“") && t.endsWith("”")) || (t.startsWith("「") && t.endsWith("」")))) return t.slice(1, -1);
  return t;
}

// ---------------------------------------------------------------------------
// Expressions: numbers, true/false, "strings", dotted variable names,
// ! - * / % + - < <= > >= == != && || and parentheses. No calls, no access
// beyond the variables, so a story can't run code.

function lex(source) {
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"\\]|\\.)*")|([A-Za-z_][\w.]*)|(&&|\|\||[<>!=]=|[-+*/%<>!()]))/y;
  let at = 0;
  while (at < source.length) {
    if (/^\s*$/.test(source.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(source);
    if (!m) throw new Error(`can't read "${source.slice(at).trim()}"`);
    at = re.lastIndex;
    if (m[1]) tokens.push({ t: "num", v: Number(m[1]) });
    else if (m[2]) tokens.push({ t: "str", v: JSON.parse(m[2]) });
    else if (m[3]) tokens.push(m[3] === "true" || m[3] === "false" ? { t: "bool", v: m[3] === "true" } : { t: "var", v: m[3] });
    else tokens.push({ t: "op", v: m[4] });
  }
  return tokens;
}

const LEVELS = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];

/** Parses an expression into a tree; throws on a mistake. */
export function parseExpression(source) {
  const tokens = lex(source);
  let i = 0;
  const peek = () => tokens[i];
  const level = (n) => {
    if (n === LEVELS.length) return unary();
    let left = level(n + 1);
    while (peek()?.t === "op" && LEVELS[n].includes(peek().v)) {
      const op = tokens[i++].v;
      left = { op, a: left, b: level(n + 1) };
    }
    return left;
  };
  const unary = () => {
    const tok = peek();
    if (tok?.t === "op" && (tok.v === "!" || tok.v === "-")) {
      i++;
      return { op: tok.v === "!" ? "not" : "neg", a: unary() };
    }
    if (tok?.t === "op" && tok.v === "(") {
      i++;
      const inner = level(0);
      if (peek()?.v !== ")") throw new Error("missing )");
      i++;
      return inner;
    }
    if (!tok || tok.t === "op") throw new Error(tok ? `unexpected "${tok.v}"` : "expression ends too soon");
    i++;
    return tok.t === "var" ? { var: tok.v } : { value: tok.v };
  };
  const tree = level(0);
  if (i < tokens.length) throw new Error(`unexpected "${tokens[i].v}"`);
  return tree;
}

/** Variable names an expression reads. */
export function variablesOf(tree, out = new Set()) {
  if (!tree) return out;
  if (tree.var) out.add(tree.var);
  variablesOf(tree.a, out);
  variablesOf(tree.b, out);
  return out;
}

export function evaluate(tree, vars) {
  if ("value" in tree) return tree.value;
  if (tree.var) return vars[tree.var] ?? 0;
  const a = () => evaluate(tree.a, vars);
  const b = () => evaluate(tree.b, vars);
  switch (tree.op) {
    case "not": return !a();
    case "neg": return -a();
    case "||": return a() || b();
    case "&&": return a() && b();
    case "==": return a() === b();
    case "!=": return a() !== b();
    case "<": return a() < b();
    case "<=": return a() <= b();
    case ">": return a() > b();
    case ">=": return a() >= b();
    case "+": return a() + b();
    case "-": return a() - b();
    case "*": return a() * b();
    case "/": return a() / b();
    case "%": return a() % b();
  }
  return undefined;
}

/** `affinity.sena += 10` → { var, op, value: tree } */
export function parseAssignment(source) {
  const m = /^\s*([A-Za-z_][\w.]*)\s*(\+=|-=|=)\s*(.+)$/.exec(source);
  if (!m) throw new Error(`"${source.trim()}" isn't name = value, += or -=`);
  return { var: m[1], op: m[2], value: parseExpression(m[3]) };
}

export function assign(assignment, vars) {
  const value = evaluate(assignment.value, vars);
  const now = vars[assignment.var] ?? 0;
  vars[assignment.var] = assignment.op === "+=" ? now + value : assignment.op === "-=" ? now - value : value;
}

// ---------------------------------------------------------------------------

/**
 * Reads one file's text into `story` (made by `emptyStory()`): its scenes and
 * steps, and a problem for each line it can't read. Each step keeps `file`
 * and `line` so problems and the game can point back to it.
 *
 * `names` are the characters' names. `Name: text` is that character's line
 * only when Name is one of them; otherwise the whole line is narration (it
 * keeps `speaker`, so the checker can ask whether a name was mistyped).
 */
export function parseInto(story, file, text, names = new Set()) {
  let scene;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const problem = (line, message) => story.problems.push({ file, line, message });
  const push = (line, step) => {
    if (!scene) return problem(line, "this line is outside a scene: start the file with === scene: name ===");
    step.file = file;
    step.line = line;
    // Lines of choices that follow each other form one menu.
    const last = scene.steps[scene.steps.length - 1];
    if (step.t === "choice" && last?.t === "menu") last.options.push(step);
    else if (step.t === "choice") scene.steps.push({ t: "menu", options: [step], file, line });
    else scene.steps.push(step);
  };
  lines.forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (!text || text.startsWith("#") || text.startsWith("//")) return;
    const head = SCENE.exec(text);
    if (head) {
      if (story.scenes[head[1]]) problem(line, `scene "${head[1]}" is already in ${story.scenes[head[1]].file}`);
      scene = { id: head[1], file, line, steps: [] };
      story.scenes[head[1]] = scene;
      story.order.push(head[1]);
      return;
    }
    try {
      if (text.startsWith("->")) {
        push(line, { t: "jump", target: text.slice(2).trim() });
      } else if (text.startsWith("?")) {
        const m = CHOICE.exec(text);
        if (!m) throw new Error("a choice is ? text -> scene, maybe followed by { a += 1 } and if condition");
        push(line, {
          t: "choice",
          text: unquote(m[1]),
          target: m[2],
          effects: (m[3] ?? "").split(";").map((s) => s.trim()).filter(Boolean).map(parseAssignment),
          when: m[4] ? parseExpression(m[4]) : undefined,
        });
      } else if (text.startsWith("@")) {
        const cmd = command(text.slice(1));
        if (cmd.name === "set") {
          push(line, { t: "set", assignment: parseAssignment(text.slice(1).trim().slice(3)) });
        } else if (cmd.name === "if") {
          const m = /^@if\s+(.+?)\s*->\s*([A-Za-z0-9_][\w.-]*)\s*$/.exec(text);
          if (!m) throw new Error("@if is @if condition -> scene");
          push(line, { t: "if", when: parseExpression(m[1]), target: m[2] });
        } else if (cmd.name === "jump") {
          push(line, { t: "jump", target: cmd.args[0] ?? "" });
        } else if (cmd.name === "end") {
          push(line, { t: "end", id: cmd.args[0] ?? "end", title: cmd.opts.title ?? cmd.args.slice(1).join(" ") });
        } else if (cmd.name) {
          push(line, { t: "cmd", ...cmd });
        } else {
          throw new Error("a command is @name followed by its settings");
        }
      } else {
        const m = SAY.exec(text);
        if (m && names.has(m[1])) {
          push(line, { t: "say", who: m[1], ...sayOptions(m[2]), text: unquote(m[3]) });
        } else {
          push(line, { t: "say", who: null, text: unquote(text.startsWith(":") || text.startsWith("：") ? text.slice(1) : text), ...(m ? { speaker: m[1] } : {}) });
        }
      }
    } catch (error) {
      problem(line, error.message);
    }
  });
  return story;
}

export function emptyStory() {
  return { scenes: {}, order: [], problems: [] };
}

/** `[wait=300]` pauses inside a line: returns the text without them and where each pause falls. */
export function splitPauses(text) {
  const pauses = [];
  let plain = "";
  let last = 0;
  for (const m of text.matchAll(/\[wait=(\d+)\]/g)) {
    plain += text.slice(last, m.index);
    pauses.push({ at: [...plain].length, ms: Number(m[1]) });
    last = m.index + m[0].length;
  }
  plain += text.slice(last);
  return { plain, pauses };
}

/** Framings a character can be shown at. */
export const FITS = ["frame", "knee", "whole"];
/** Where @look can point, besides another character. `free` lets the eyes wander. */
export const LOOKS = ["player", "front", "away", "left", "right", "free"];
/** Short moves @act can play on a character (LivLiv Player 0.7.3). */
export const ACTION_IDS = [
  "nod",
  "shake",
  "tilt",
  "hop",
  "shy",
  "perk",
  "lean",
  "fidget",
  "turnAway",
  "startle",
  "blinks",
  "droop",
  "downcast",
  "huff",
  "glare",
  "ponder",
  "bounce",
  "tremble",
  "sigh",
  "bow",
  "laugh",
  "lookAway",
  "approach",
  "stepBack",
  "squint",
  "closeEyes",
  "wink",
  "smug",
  "skeptical",
  "gasp",
  "flinch",
];

// ---------------------------------------------------------------------------
// Characters go by one name: the one the player reads, the one the script
// writes (`濑名: ……`, `@show 濑名`).

/** Characters whose commands take a character first. */
export const CHARACTER_COMMANDS = ["show", "hide", "expr", "act", "look", "move", "doze", "toggle"];

/** characters.json's characters by name. */
export function castOf(file) {
  const cast = {};
  for (const c of file?.characters ?? []) {
    const name = String(c.name ?? "").trim();
    if (name && !cast[name]) cast[name] = { ...c, name };
  }
  return cast;
}

/** Why `name` can't be a character's name, or "" when it can. `others` are the other characters' names. */
export function nameProblem(name, others = []) {
  if (!name) return "empty";
  if ([...name].length > 24) return "long";
  if (!new RegExp(`^${NAME_CHAR}+$`, "u").test(name)) return "marks";
  if (LOOKS.includes(name)) return "reserved";
  if (others.includes(name)) return "taken";
  return "";
}

/**
 * Whether narration's `Word:` looks meant as a character's line: a word like
 * an id (`me`), or nearly one of `names` (a typo, part of a name).
 */
export function meantAsName(word, names) {
  const near = (a, b) => {
    const [x, y] = [[...a], [...b]];
    return x.length === y.length && x.filter((ch, i) => ch !== y[i]).length <= 1;
  };
  return /^[A-Za-z_][\w-]*$/.test(word) || [...names].some((n) => near(word, n) || word.includes(n) || n.includes(word));
}

/**
 * The story file's text with character `from` renamed `to`: in lines they
 * say, and where a command names them. Lines that only mention the name in
 * what someone says stay as they are.
 */
export function renameIn(text, from, to, names) {
  const story = emptyStory();
  parseInto(story, "", text, names);
  const lines = text.split("\n");
  for (const id of story.order) {
    for (const s of story.scenes[id].steps) {
      const at = s.line - 1;
      if (s.t === "say" && s.who === from) lines[at] = lines[at].replace(from, to);
      if (s.t !== "cmd") continue;
      const named = (CHARACTER_COMMANDS.includes(s.name) && s.args[0] === from) || (s.name === "look" && s.args[1] === from) || s.opts.target === from;
      if (named) lines[at] = lines[at].split(/(\s+)/).map((w) => (w === from ? to : w === `target=${from}` ? `target=${to}` : w)).join("");
    }
  }
  return lines.join("\n");
}

/** Every command the game knows, with the settings each one takes. The checker uses this list. */
export const COMMANDS = {
  bg: { args: 1, opts: ["fade", "light", "wait"] },
  light: { args: 1, opts: ["fade"] },
  weather: { args: 1, opts: ["amount"] },
  bgm: { args: 1, opts: ["fade", "volume"] },
  bgs: { args: 1, opts: ["fade", "volume"] },
  se: { args: 1, opts: ["volume"] },
  show: { args: 1, opts: ["pos", "expr", "fade", "zoom", "y", "fit"] },
  hide: { args: 1, opts: ["fade"] },
  expr: { args: 2, opts: ["weight", "speed", "blink"] },
  act: { args: 2, opts: ["strength"] },
  look: { args: 2, opts: [] },
  doze: { args: 1, opts: [] },
  toggle: { args: 2, opts: [] },
  move: { args: 1, opts: ["pos", "duration"] },
  camera: { args: 0, opts: ["zoom", "target", "duration", "x", "y"] },
  shake: { args: 0, opts: ["strength", "duration"] },
  flash: { args: 0, opts: ["color", "duration"] },
  cg: { args: 1, opts: ["fade"] },
  inspect: { args: 1, opts: ["x", "y", "zoom", "label", "detail", "fade"] },
  clue: { args: 1, opts: ["title", "desc", "img", "x", "y", "zoom"] },
  banner: { args: 1, opts: ["sub", "color", "duration"] },
  hud: { args: 0, opts: ["place", "time"] },
  hotspot: { args: 1, opts: ["x", "y", "label"] },
  wait: { args: 1, opts: [] },
};
