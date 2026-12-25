// The Galgame runtime: reads game.json, characters.json and the story files, then
// plays the story on a stage with live characters, a text box, choices,
// saves, a backlog, auto and skip. The story and its pictures and sounds are
// the project's; this folder is the engine and is meant to stay as it is.
import { Player } from "./vendor/livliv-player/index.js";
import { createSpeech } from "./vendor/livliv-player/voice.js";
import { emptyStory, parseInto, evaluate, assign, splitPauses, castOf } from "./script.js";
import { createHtmlLive2DActor, isHtmlLive2D } from "./live2d-host.js";
import { Weather } from "./weather.js";
import { TEXT } from "./text.js";

const params = new URLSearchParams(location.search);
const $ = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
  return el;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------------------------------------------------------------------------
// Loading

async function json(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

const game = await json("game.json");
const castList = await json("characters.json").catch(() => ({ characters: [] }));
const i18n = await json(game.i18n ?? "story/i18n.json").catch(() => null);
const hasI18n = Boolean(i18n && (i18n.lines || i18n.names || i18n.choices));
// Characters by name: the script writes the name the player reads.
const cast = castOf(castList);
const story = emptyStory();
for (const file of game.story ?? ["story/main.gal"]) {
  const res = await fetch(file, { cache: "no-cache" });
  if (!res.ok) story.problems.push({ file, line: 0, message: `can't load (${res.status})` });
  else parseInto(story, file, await res.text(), new Set(Object.keys(cast)));
}
for (const p of story.problems) console.warn(`[galgame] ${p.file}:${p.line} ${p.message}`);
const hasCluesInStory = Object.values(story.scenes).some((sc) => sc.steps.some((s) => s.t === "cmd" && s.name === "clue"));

const lang = (game.language && game.language !== "auto" ? game.language : navigator.language).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
const t = TEXT[lang];
document.documentElement.lang = lang;
document.title = game.title ?? "Galgame";

const portrait = game.orientation === "portrait";
const W = portrait ? 1080 : 1920;
const H = portrait ? 1920 : 1080;
const KEY = `galgame:${game.id ?? game.title ?? "game"}:`;

const store = {
  get(name, fallback) {
    try {
      const v = localStorage.getItem(KEY + name);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(name, value) {
    try {
      localStorage.setItem(KEY + name, JSON.stringify(value));
    } catch {}
  },
};

const config = Object.assign({ textSpeed: 45, autoDelay: 1200, bgm: 0.7, se: 0.8, voice: 1, ttsEnabled: true, ttsRate: 1.0, skipUnread: false, displayLang: "both" }, store.get("config", {}));
const DISPLAY_LANGS = [
  { id: "both", label: "双语" },
  { id: "zh", label: "中文" },
  { id: "ja", label: "日本語" },
];
function displayLangMode() {
  if (!hasI18n) return "zh";
  return DISPLAY_LANGS.some((d) => d.id === config.displayLang) ? config.displayLang : "both";
}
function displayLangLabel() {
  return DISPLAY_LANGS.find((d) => d.id === displayLangMode())?.label ?? "双语";
}
function formatSpeaker(who) {
  if (!who) return "";
  const entry = hasI18n ? i18n.names?.[who] : null;
  if (!entry) return who;
  const mode = displayLangMode();
  if (mode === "ja") return entry.ja || who;
  if (mode === "zh") return entry.zh || who;
  return entry.ja && entry.zh && entry.ja !== entry.zh ? `${entry.ja} / ${entry.zh}` : (entry.ja || entry.zh || who);
}
function formatDialogue(plain) {
  if (!hasI18n) return { primary: plain, secondary: "" };
  const ja = i18n.lines?.[plain];
  if (!ja) return { primary: plain, secondary: "" };
  const mode = displayLangMode();
  if (mode === "ja") return { primary: ja, secondary: "" };
  if (mode === "zh") return { primary: plain, secondary: "" };
  return { primary: ja, secondary: plain };
}
function formatChoice(text) {
  const ja = hasI18n ? i18n.choices?.[text] : "";
  if (!ja) return { main: text, sub: "" };
  const mode = displayLangMode();
  if (mode === "ja") return { main: ja, sub: "" };
  if (mode === "zh") return { main: text, sub: "" };
  return { main: ja, sub: text };
}
function formatHudText(raw, dict) {
  if (!raw || !hasI18n || !dict?.[raw]) return raw;
  const mode = displayLangMode();
  const ja = dict[raw];
  if (mode === "ja") return ja;
  if (mode === "zh") return raw;
  return ja !== raw ? `${ja} · ${raw}` : raw;
}
function formatEndingTitle(step) {
  const entry = hasI18n && step?.id ? i18n.endings?.[step.id] : null;
  if (!entry) return step?.title ?? "";
  const mode = displayLangMode();
  if (mode === "ja") return entry.ja || step.title || "";
  if (mode === "zh") return entry.zh || step.title || "";
  return entry.ja && entry.zh && entry.ja !== entry.zh ? `${entry.ja} — ${entry.zh}` : (entry.ja || entry.zh || step.title || "");
}
const seen = new Set(store.get("seen", []));
const endings = new Set(store.get("endings", []));
let seenDirty = false;
setInterval(() => {
  if (seenDirty) {
    store.set("seen", [...seen]);
    seenDirty = false;
  }
}, 2000);

// Paths: an id without an extension gets the folder's usual one.
function asset(folder, id, ext) {
  if (!id) return "";
  if (/^(?:https?:|data:|blob:)/.test(id) || id.includes("/")) return id;
  return `assets/${folder}/${id}${/\.[a-z0-9]+$/i.test(id) ? "" : ext}`;
}

// ---------------------------------------------------------------------------
// The screen: a fixed-size stage scaled to fit the window.

const root = document.getElementById("game") ?? document.body.appendChild($("div", { id: "game" }));
root.classList.add("gal-root");
const screen = $("div", { class: "gal-screen" + (portrait ? " portrait" : "") });
screen.style.width = `${W}px`;
screen.style.height = `${H}px`;
const world = $("div", { class: "gal-world" });
const bgA = $("div", { class: "gal-bg" });
const bgB = $("div", { class: "gal-bg" });
const bgWrap = $("div", { class: "gal-bg-wrap" }, bgA, bgB);
const vignette = $("div", { class: "gal-vignette" });
const charsLayer = $("div", { class: "gal-chars" });
const fgRays = $("div", { class: "gal-fg-rays" });
const tint = $("div", { class: "gal-tint" });
const weatherCanvas = $("canvas", { class: "gal-weather", width: W, height: H });
world.append(bgWrap, vignette, fgRays, charsLayer, tint, weatherCanvas);
const cgLayer = $("div", { class: "gal-cg" });
const flashLayer = $("div", { class: "gal-flash" });
const bannerSub = $("div", { class: "gal-banner-sub" });
const bannerTitle = $("div", { class: "gal-banner-title" });
const bannerEl = $("div", { class: "gal-banner" }, bannerSub, bannerTitle);
const ui = $("div", { class: "gal-ui" });
const overlay = $("div", { class: "gal-overlay" });
screen.append(world, cgLayer, flashLayer, bannerEl, ui, overlay);
root.append(screen);

// Smooth 2.5D pointer parallax across background, characters, light rays, and particles.
let targetPx = 0;
let targetPy = 0;
let curPx = 0;
let curPy = 0;
screen.addEventListener("pointermove", (e) => {
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  targetPx = clamp(((e.clientX - rect.left) / rect.width - 0.5) * 2, -1, 1);
  targetPy = clamp(((e.clientY - rect.top) / rect.height - 0.5) * 2, -1, 1);
});
screen.addEventListener("pointerleave", () => {
  targetPx = 0;
  targetPy = 0;
});
(function parallaxTick() {
  curPx += (targetPx - curPx) * 0.08;
  curPy += (targetPy - curPy) * 0.08;
  if (Math.abs(curPx) > 0.001 || Math.abs(curPy) > 0.001) {
    world.style.setProperty("--px", curPx.toFixed(4));
    world.style.setProperty("--py", curPy.toFixed(4));
  }
  requestAnimationFrame(parallaxTick);
})();

function fit() {
  const s = Math.min(root.clientWidth / W, root.clientHeight / H);
  screen.style.transform = `translate(-50%, -50%) scale(${s})`;
}
addEventListener("resize", fit);
fit();

const weather = new Weather(weatherCanvas);

// HUD, picture-in-picture evidence inspect card, clue toast, and interactive scene hotspots.
const hudPlace = $("span", { class: "gal-hud-place" });
const hudTime = $("span", { class: "gal-hud-time" });
const hudPill = $("div", { class: "gal-hud-pill" }, $("span", { class: "gal-hud-diamond" }), hudPlace, hudTime);
const hudCluesBtn = $("button", { class: "gal-hud-clues empty", type: "button", onclick: (e) => (e.stopPropagation(), openClues()) });
const hudEl = $("div", { class: "gal-hud" }, hudPill, hudCluesBtn);

const inspectImg = $("div", { class: "gal-inspect-img" });
const inspectLabel = $("div", { class: "gal-inspect-label" });
const inspectDetail = $("div", { class: "gal-inspect-detail" });
const inspectBadge = $("div", { class: "gal-inspect-badge" }, t.inspectHint ?? "");
const inspectEl = $(
  "div",
  {
    class: "gal-inspect",
    onclick: (e) => {
      e.stopPropagation();
      inspectEl.classList.toggle("zoomed");
    },
  },
  $("div", { class: "gal-inspect-view" }, inspectImg),
  $("div", { class: "gal-inspect-meta" }, $("div", {}, inspectLabel, inspectDetail), inspectBadge),
);
const toastEl = $("div", { class: "gal-toast" });
const hotspotsEl = $("div", { class: "gal-hotspots" });

// Text box
const nameEl = $("div", { class: "gal-name" });
const textEl = $("div", { class: "gal-text" });
const textSubEl = $("div", { class: "gal-text-sub empty" });
const nextEl = $("div", { class: "gal-next", "aria-hidden": "true" }, "▼");
const quick = $("div", { class: "gal-quick" });
const box = $("div", { class: "gal-box" }, nameEl, textEl, textSubEl, nextEl, quick);
const menuEl = $("div", { class: "gal-menu" });
ui.append(hudEl, toastEl, inspectEl, hotspotsEl, menuEl, box);

const quickButtons = {};
const quickItems = [
  ["auto", t.auto],
  ["skip", t.skip],
  ...(hasI18n ? [["lang", displayLangLabel()]] : []),
  ...(hasCluesInStory ? [["clues", t.clues ?? "Clues"]] : []),
  ["log", t.log],
  ["save", t.save],
  ["load", t.load],
  ["config", t.config],
  ["hide", t.hide],
  ["title", t.title],
];
for (const [id, label] of quickItems) {
  quickButtons[id] = $("button", { class: "gal-q", type: "button", onclick: (e) => (e.stopPropagation(), quickAction(id)) }, label);
  quick.append(quickButtons[id]);
}

// ---------------------------------------------------------------------------
// State

const state = {
  scene: undefined,
  pc: 0,
  vars: {},
  stage: { bg: "", light: "", weather: "", bgm: "", bgs: "", cg: "", inspect: null, hud: null, chars: {}, camera: null },
  clues: [],
  log: [],
  mode: "title", // title | play | menu | ending
  auto: false,
  skip: false,
  hidden: false,
};
let pendingHotspots = [];
let toastTimer = 0;
let runToken = 0;
let typing = null;
let waitingVoice = false;
let autoTimer = 0;

function initialVars() {
  return structuredClone(game.vars ?? {});
}

// ---------------------------------------------------------------------------
// Characters

const actors = new Map();

function positionX(pos) {
  if (pos === undefined || pos === "") return 0;
  const n = Number(pos);
  if (Number.isFinite(n)) return clamp(n, -1, 1);
  const named = portrait
    ? { farleft: -0.32, left: -0.22, center: 0, right: 0.22, farright: 0.32 }
    : { farleft: -0.38, left: -0.26, center: 0, right: 0.26, farright: 0.38 };
  return named[String(pos).replace(/[-_]/g, "")] ?? 0;
}

function spritesOf(info) {
  const map = {};
  if (info?.sprite && typeof info.sprite === "string") map.default = info.sprite;
  if (info?.sprites && typeof info.sprites === "object") {
    for (const [k, v] of Object.entries(info.sprites)) {
      if (k && typeof v === "string" && v) map[k] = v;
    }
  }
  return map;
}

function hasVisual(info) {
  return Boolean(info?.model || Object.keys(spritesOf(info)).length);
}

const SPRITE_ACT_ALIAS = {
  perk: "hop",
  bounce: "hop",
  laugh: "hop",
  lean: "tilt",
  wink: "tilt",
  ponder: "tilt",
  skeptical: "tilt",
  smug: "tilt",
  squint: "tilt",
  closeEyes: "nod",
  blinks: "nod",
  bow: "nod",
  droop: "shy",
  downcast: "shy",
  sigh: "shy",
  fidget: "shy",
  turnAway: "shake",
  lookAway: "shake",
  huff: "shake",
  glare: "nod",
};

function playSpriteAct(el, name, strength = 1) {
  if (!el) return;
  const s = clamp(Number(strength) || 1, 0.25, 1.5);
  const key = SPRITE_ACT_ALIAS[name] ?? name;
  const frames = {
    nod: [
      { transform: "translate3d(0,0,0) rotate(0deg)" },
      { transform: `translate3d(0,${Math.round(18 * s)}px,0) rotate(${(1.2 * s).toFixed(2)}deg)` },
      { transform: "translate3d(0,0,0) rotate(0deg)" },
    ],
    shake: [
      { transform: "translate3d(0,0,0)" },
      { transform: `translate3d(${-Math.round(16 * s)}px,0,0)` },
      { transform: `translate3d(${Math.round(16 * s)}px,0,0)` },
      { transform: `translate3d(${-Math.round(9 * s)}px,0,0)` },
      { transform: "translate3d(0,0,0)" },
    ],
    tilt: [
      { transform: "rotate(0deg)" },
      { transform: `rotate(${(5.5 * s).toFixed(2)}deg)` },
      { transform: "rotate(0deg)" },
    ],
    hop: [
      { transform: "translate3d(0,0,0) scale(1,1)" },
      { transform: `translate3d(0,${-Math.round(34 * s)}px,0) scale(${(1 - 0.02 * s).toFixed(3)},${(1 + 0.03 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1,1)" },
    ],
    shy: [
      { transform: "translate3d(0,0,0) rotate(0deg) scale(1)" },
      { transform: `translate3d(0,${Math.round(10 * s)}px,0) rotate(${(-3.2 * s).toFixed(2)}deg) scale(${(1 - 0.025 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) rotate(0deg) scale(1)" },
    ],
    approach: [
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: `translate3d(0,${Math.round(8 * s)}px,0) scale(${(1 + 0.045 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1)" },
    ],
    stepBack: [
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: `translate3d(0,${-Math.round(6 * s)}px,0) scale(${(1 - 0.045 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1)" },
    ],
    startle: [
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: `translate3d(0,${-Math.round(22 * s)}px,0) scale(${(1 + 0.02 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1)" },
    ],
    gasp: [
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: `translate3d(0,${-Math.round(18 * s)}px,0) scale(${(1 + 0.02 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1)" },
    ],
    flinch: [
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: `translate3d(${-Math.round(10 * s)}px,${Math.round(16 * s)}px,0) scale(${(1 - 0.03 * s).toFixed(3)})` },
      { transform: "translate3d(0,0,0) scale(1)" },
    ],
    tremble: [
      { transform: "translate3d(0,0,0)" },
      { transform: `translate3d(${-Math.round(6 * s)}px,0,0)` },
      { transform: `translate3d(${Math.round(6 * s)}px,0,0)` },
      { transform: `translate3d(${-Math.round(5 * s)}px,0,0)` },
      { transform: `translate3d(${Math.round(5 * s)}px,0,0)` },
      { transform: "translate3d(0,0,0)" },
    ],
  }[key];
  if (!frames) return;
  el.animate(frames, { duration: key === "shake" || key === "tremble" ? 340 : 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
}

function createSpriteActor(id, sprites) {
  const wrap = $("div", { class: "gal-char gal-sprite" });
  wrap.style.width = `${W}px`;
  wrap.style.height = `${H}px`;
  const imgA = $("img", { class: "gal-sprite-img", alt: id, decoding: "async" });
  const imgB = $("img", { class: "gal-sprite-img", alt: id, decoding: "async" });
  const anim = $("div", { class: "gal-sprite-anim" }, imgA, imgB);
  const pos = $("div", { class: "gal-sprite-pos" }, anim);
  wrap.append(pos);
  charsLayer.append(wrap);

  const fallback = sprites.default ?? Object.values(sprites)[0];
  let front = imgA;
  let currentSrc = "";
  let voiceAudio = null;
  const view = { x: 0, y: -0.04, zoom: 0.9, fit: "knee" };

  const applyView = () => {
    pos.style.transform = `translate3d(${(view.x * W * 0.5).toFixed(1)}px, ${(-view.y * H * 0.45).toFixed(1)}px, 0) scale(${view.zoom})`;
  };

  const setExpression = (expr) => {
    const nextSrc = (expr && expr !== "neutral" ? sprites[expr] : null) ?? fallback;
    if (!nextSrc || nextSrc === currentSrc) return;
    const back = front === imgA ? imgB : imgA;
    currentSrc = nextSrc;
    back.src = nextSrc;
    back.classList.add("shown");
    front.classList.remove("shown");
    front = back;
  };

  const speech = {
    busy: false,
    volume: 1,
    unlock() {},
    stop() {
      if (voiceAudio) {
        voiceAudio.pause();
        voiceAudio = null;
      }
      this.busy = false;
    },
    say(url, { onEnd, onFail } = {}) {
      this.stop();
      const audio = new Audio(url);
      audio.volume = clamp(this.volume, 0, 1);
      voiceAudio = audio;
      this.busy = true;
      const done = (cb) => () => {
        if (voiceAudio === audio) {
          voiceAudio = null;
          this.busy = false;
        }
        cb?.();
      };
      audio.onended = done(onEnd);
      audio.onerror = done(onFail);
      audio.play().catch(done(onFail));
    },
  };

  const preload = Promise.all(
    [...new Set(Object.values(sprites))].map(
      (src) =>
        new Promise((resolve) => {
          const img = new Image();
          img.onload = img.onerror = resolve;
          img.src = src;
        }),
    ),
  );
  setExpression(null);
  applyView();

  return {
    id,
    type: "sprite",
    canvas: wrap,
    player: {
      view,
      toggles: {},
      setExpression,
      act: (name, strength = 1) => playSpriteAct(anim, name, strength),
      lookAt() {},
      setAway() {},
      setTuning() {},
      setToggles() {},
    },
    applyView,
    speech,
    ready: preload,
    x: 0,
    shown: false,
    talkUntil: 0,
    talkPhase: 0,
    talkLevel: 0,
    talkVowel: 0,
    talkVowelTarget: 0,
  };
}

async function actor(id) {
  if (actors.has(id)) return actors.get(id);
  const info = cast[id];
  if (!info) return null;
  if (!info.model) {
    const sprites = spritesOf(info);
    if (!Object.keys(sprites).length) return null;
    const a = createSpriteActor(id, sprites);
    actors.set(id, a);
    return a;
  }
  if (isHtmlLive2D(info.model)) {
    const a = createHtmlLive2DActor(id, info, { charsLayer, W, H, state, clamp, playSpriteAct });
    actors.set(id, a);
    return a;
  }
  const canvas = $("canvas", { class: "gal-char" });
  canvas.style.width = `${W}px`;
  canvas.style.height = `${H}px`;
  charsLayer.append(canvas);
  let player;
  try {
    player = new Player(canvas, { maxPixelRatio: 1, followPointer: false, lang });
  } catch (error) {
    console.warn(`[galgame] ${id}: this browser can't draw live characters`, error);
    canvas.remove();
    return null;
  }
  const a = {
    id,
    canvas,
    player,
    speech: createSpeech(player),
    ready: null,
    x: 0,
    shown: false,
    talkUntil: 0,
    talkPhase: Math.random() * Math.PI * 2,
    talkLevel: 0,
    talkVowel: 0,
    talkVowelTarget: 0,
  };
  // Procedural syllable lip-sync and expressive speaking body language whenever no recorded voice audio is active.
  player.use({
    order: 11,
    update(frame) {
      if (a.speech.busy) {
        a.talkLevel = 0;
        return;
      }
      const dt = Math.min(0.1, frame.dt || 1 / 60);
      const active = a.shown && !state.skip && performance.now() < a.talkUntil;
      let target = 0;
      if (active) {
        // Natural ~2.2 syllables/sec anime speech cadence with subtle breath pauses and varied aperture.
        a.talkPhase += dt * 13.8;
        const s = Math.sin(a.talkPhase);
        const breath = Math.sin(a.talkPhase * 0.23) > -0.68 ? 1 : 0;
        const amp = 0.48 + 0.26 * Math.sin(a.talkPhase * 0.41);
        target = s > 0.08 && breath ? clamp(Math.pow(s, 0.9) * amp, 0, 0.78) : 0;
      } else {
        a.talkVowelTarget = 0;
      }
      a.talkLevel += (target - a.talkLevel) * Math.min(1, dt * (target > a.talkLevel ? 18 : 15));
      a.talkVowel += (a.talkVowelTarget - a.talkVowel) * Math.min(1, dt * 10);
      if (a.talkLevel > 0.01) {
        frame.params.mouthOpen = Math.max(frame.params.mouthOpen, a.talkLevel);
        frame.params.vowel = a.talkVowel;
        const p = a.talkPhase;
        const lvl = a.talkLevel;
        frame.add({
          angleX: Math.sin(p * 0.22) * 1.4 * lvl,
          angleY: Math.sin(p * 0.35) * 1.5 * lvl,
          angleZ: Math.cos(p * 0.26) * 1.0 * lvl,
          bodyX: Math.sin(p * 0.2) * 0.6 * lvl,
          browLY: Math.max(0, Math.sin(p * 0.32)) * 0.12 * lvl,
          browRY: Math.max(0, Math.sin(p * 0.32)) * 0.12 * lvl,
        });
      }
    },
  });
  if (audioUnlocked) a.speech.unlock();
  a.ready = player
    .load(info.model)
    .then((model) => {
      a.model = model;
      if (info.tuning && typeof info.tuning === "object") player.setTuning(info.tuning);
      if (info.toggles && typeof info.toggles === "object") player.setToggles?.(info.toggles);
    })
    .catch((error) => console.warn(`[galgame] ${id}: can't load ${info.model}`, error));
  actors.set(id, a);
  return a;
}

function placeActor(a, x, opts = {}) {
  const info = cast[a.id] ?? {};
  a.x = x;
  a.player.view.x = x;
  a.player.view.y = Number(opts.y ?? info.y ?? (a.type === "html-live2d" ? 0 : -0.04));
  a.player.view.zoom = Number(opts.zoom ?? info.scale ?? (a.type === "html-live2d" ? 1 : 0.9));
  a.player.view.fit = opts.fit ?? info.fit ?? "knee";
  a.applyView?.();
}

/** Points a character's eyes: at the player, away, left, right, at another character, or free to wander. */
function look(a, to) {
  if (to === "free") a.player.lookAt(null);
  else if (to === "player" || to === "front") a.player.lookAt(0, 0.05);
  else if (to === "away") a.player.lookAt(a.x > 0 ? 1 : -1, -0.3);
  else if (to === "left") a.player.lookAt(-1, 0);
  else if (to === "right") a.player.lookAt(1, 0);
  else if (state.stage.chars[to]) a.player.lookAt(clamp((positionX(state.stage.chars[to].pos) - a.x) * 3, -1, 1), 0);
}

async function showActor(id, opts = {}, instant = false) {
  const a = await actor(id);
  if (!a) return;
  await a.ready;
  const was = state.stage.chars[id];
  const fit = opts.fit ?? was?.fit;
  placeActor(a, positionX(opts.pos ?? was?.pos), { ...opts, fit });
  a.player.setTimeOfDay?.(lightToTod(state.stage.light));
  const expr = opts.expr ?? was?.expr;
  a.player.setExpression(expr && expr !== "neutral" ? expr : null);
  const savedToggles = was?.toggles ?? (cast[id]?.toggles && typeof cast[id].toggles === "object" ? cast[id].toggles : undefined);
  if (savedToggles) a.player.setToggles?.(savedToggles);
  // A saved game brings back where they looked and whether they dozed.
  const gaze = opts.look ?? was?.look ?? "player";
  look(a, gaze);
  const doze = Boolean(opts.doze ?? was?.doze);
  a.player.setAway(doze);
  a.canvas.style.transition = instant ? "none" : `opacity ${Number(opts.fade ?? 350)}ms ease`;
  a.canvas.classList.add("shown");
  a.shown = true;
  const activeToggles = a.player.toggles && Object.keys(a.player.toggles).length ? { ...a.player.toggles } : savedToggles;
  state.stage.chars[id] = { pos: opts.pos ?? was?.pos ?? "center", expr: expr ?? null, y: opts.y, zoom: opts.zoom, fit, look: gaze, doze, ...(activeToggles ? { toggles: activeToggles } : {}) };
}

function hideActor(id, fade = 300, instant = false) {
  const a = actors.get(id);
  delete state.stage.chars[id];
  if (!a) return;
  a.canvas.style.transition = instant ? "none" : `opacity ${fade}ms ease`;
  a.canvas.classList.remove("shown", "dim", "speaking");
  a.shown = false;
  a.talkUntil = 0;
  a.speech.stop();
}

function focus(who) {
  const hasModel = Boolean(who) && hasVisual(cast[who]);
  const glow = cast[who]?.color ?? "#c792f5";
  for (const a of actors.values()) {
    const isSpeaker = hasModel && a.shown && a.id === who;
    a.canvas.classList.toggle("speaking", isSpeaker);
    if (isSpeaker) a.canvas.style.setProperty("--who-glow", glow);
    a.canvas.classList.toggle("dim", hasModel && a.shown && !isSpeaker);
  }
}

// ---------------------------------------------------------------------------
// Background, light, CG, camera

let bgFront = bgA;
function setBg(id, fade = 600, instant = false) {
  state.stage.bg = id ?? "";
  const back = bgFront === bgA ? bgB : bgA;
  const off = !id || id === "off" || id === "black";
  back.style.backgroundImage = off ? "none" : `url("${asset("bg", id, ".webp")}")`;
  back.style.transition = instant ? "none" : `opacity ${fade}ms ease`;
  bgFront.style.transition = back.style.transition;
  back.classList.add("shown");
  bgFront.classList.remove("shown");
  bgFront = back;
}

const LIGHTS = ["day", "sunset", "dusk", "night", "indoor", "rain"];
function lightToTod() {
  return 0;
}
function setLight(name) {
  state.stage.light = LIGHTS.includes(name) ? name : "";
  screen.dataset.light = state.stage.light;
  for (const a of actors.values()) a.player.setTimeOfDay?.(0);
}

function setCg(id, fade = 600) {
  state.stage.cg = !id || id === "off" ? "" : id;
  cgLayer.style.transition = `opacity ${fade}ms ease`;
  if (state.stage.cg) cgLayer.style.backgroundImage = `url("${asset("cg", id, ".webp")}")`;
  cgLayer.classList.toggle("shown", Boolean(state.stage.cg));
}

function setCamera(opts = {}, instant = false) {
  if (opts === null || opts.reset) {
    state.stage.camera = null;
    world.style.transition = instant ? "none" : "transform 600ms ease";
    world.style.transform = "";
    return;
  }
  const zoom = Number(opts.zoom ?? 1);
  let x = Number(opts.x ?? 0);
  let y = Number(opts.y ?? 0);
  if (opts.target && state.stage.chars[opts.target]) {
    x = positionX(state.stage.chars[opts.target].pos);
    y = y || 0.12;
  }
  state.stage.camera = { zoom, x, y };
  const duration = Number(opts.duration ?? 600);
  world.style.transition = instant ? "none" : `transform ${duration}ms cubic-bezier(.3,.1,.2,1)`;
  // Move the point (x, y) — shares of the screen from its centre, y up — to the centre, then zoom.
  world.style.transform = `scale(${zoom}) translate(${(-x * W) / 2}px, ${(y * H) / 2}px)`;
}

function shake(strength = 1, duration = 400) {
  screen.animate(
    Array.from({ length: 8 }, (_, i) => ({ translate: i === 7 ? "0 0" : `${(Math.random() - 0.5) * 24 * strength}px ${(Math.random() - 0.5) * 16 * strength}px` })),
    { duration, easing: "linear" },
  );
}

function flash(color = "#fff", duration = 400) {
  flashLayer.style.background = color;
  flashLayer.animate([{ opacity: 0.9 }, { opacity: 0 }], { duration, easing: "ease-out" });
}

function setInspect(id, opts = {}) {
  const off = !id || id === "off";
  state.stage.inspect = off ? null : { id, x: Number(opts.x ?? 50), y: Number(opts.y ?? 50), zoom: Number(opts.zoom ?? 1), label: opts.label ?? "", detail: opts.detail ?? "" };
  inspectEl.classList.remove("zoomed");
  if (off) {
    inspectEl.classList.remove("shown");
    return;
  }
  const cur = state.stage.inspect;
  inspectImg.style.backgroundImage = `url("${asset("cg", cur.id, ".webp")}")`;
  inspectImg.style.setProperty("--ix", `${cur.x}%`);
  inspectImg.style.setProperty("--iy", `${cur.y}%`);
  inspectImg.style.setProperty("--iz", String(cur.zoom));
  inspectLabel.textContent = cur.label;
  inspectDetail.textContent = cur.detail;
  inspectDetail.style.display = cur.detail ? "" : "none";
  inspectEl.classList.add("shown");
}

function renderHud() {
  const cur = state.stage.hud;
  if (!cur) {
    hudEl.classList.remove("shown");
    return;
  }
  hudPlace.textContent = formatHudText(cur.place, i18n?.places);
  hudTime.textContent = formatHudText(cur.time, i18n?.times);
  hudTime.style.display = cur.time ? "" : "none";
  hudEl.classList.toggle("shown", Boolean(cur.place || cur.time));
  renderHudClues();
}

function setHud(opts = {}) {
  if (!opts || opts.clear) {
    state.stage.hud = null;
    renderHud();
    return;
  }
  const prev = state.stage.hud ?? { place: "", time: "" };
  state.stage.hud = { place: opts.place ?? prev.place, time: opts.time ?? prev.time };
  renderHud();
}

function renderHudClues() {
  const count = state.clues.length;
  hudCluesBtn.textContent = `${t.clues ?? "Clues"} · ${count}`;
  hudCluesBtn.classList.toggle("empty", !hasCluesInStory || count === 0);
}

function addClue(id, opts = {}, silent = false) {
  if (!id) return;
  const entry = {
    id,
    title: opts.title ?? id,
    desc: opts.desc ?? "",
    img: opts.img ?? "",
    x: Number(opts.x ?? 50),
    y: Number(opts.y ?? 50),
    zoom: Number(opts.zoom ?? 1),
  };
  const idx = state.clues.findIndex((c) => c.id === id);
  if (idx >= 0) state.clues[idx] = entry;
  else state.clues.push(entry);
  renderHudClues();
  if (silent || state.skip) return;
  const thumb = entry.img
    ? $(
        "div",
        { class: "gal-toast-thumb" },
        $("div", {
          class: "gal-toast-thumb-img",
          style: `background-image:url("${asset("cg", entry.img, ".webp")}");--ix:${entry.x}%;--iy:${entry.y}%;--iz:${entry.zoom}`,
        }),
      )
    : undefined;
  toastEl.replaceChildren(
    thumb,
    $("div", {}, $("div", { class: "gal-toast-tag" }, t.clueAdded ?? "Evidence Added"), $("div", { class: "gal-toast-title" }, entry.title), entry.desc ? $("div", { class: "gal-toast-desc" }, entry.desc) : undefined),
  );
  toastEl.classList.add("shown");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("shown"), 3400);
}

function showBanner(title, opts = {}) {
  if (state.skip) return;
  const dur = Number(opts.duration ?? 1300);
  bannerSub.textContent = opts.sub ?? "";
  bannerTitle.textContent = title ?? "";
  bannerEl.style.setProperty("--banner-color", opts.color ?? "#df6c96");
  bannerEl.style.setProperty("--banner-dur", `${dur}ms`);
  bannerEl.classList.remove("active");
  void bannerEl.offsetWidth;
  bannerEl.classList.add("active");
}

// ---------------------------------------------------------------------------
// Sound

let audioUnlocked = false;
const channels = { bgm: null, bgs: null };

function ramp(audio, to, ms, then) {
  const from = audio.volume;
  const start = performance.now();
  const tick = (now) => {
    const k = ms ? clamp((now - start) / ms, 0, 1) : 1;
    audio.volume = clamp(from + (to - from) * k, 0, 1);
    if (k < 1) requestAnimationFrame(tick);
    else then?.();
  };
  requestAnimationFrame(tick);
}

function setLoop(channel, id, opts = {}) {
  const fade = Number(opts.fade ?? 800);
  const old = channels[channel];
  const off = !id || id === "stop" || id === "off";
  state.stage[channel] = off ? "" : id;
  if (old && old.dataset.id === id) return;
  if (old) ramp(old, 0, fade, () => old.pause());
  channels[channel] = null;
  if (off) return;
  const audio = new Audio(asset(channel, id, ".mp3"));
  audio.dataset.id = id;
  audio.loop = true;
  audio.volume = 0;
  audio.dataset.level = String(Number(opts.volume ?? 1));
  channels[channel] = audio;
  if (audioUnlocked) audio.play().catch(() => {});
  ramp(audio, Number(audio.dataset.level) * config.bgm, fade);
}

function playSe(id, opts = {}) {
  if (!audioUnlocked || state.skip) return;
  const audio = new Audio(asset("se", id, ".mp3"));
  audio.volume = clamp(Number(opts.volume ?? 1) * config.se, 0, 1);
  audio.play().catch(() => {});
}

let loneVoice = null;
function playVoice(who, id, text) {
  stopVoices();
  if (!audioUnlocked || !id || state.skip) return Promise.resolve();
  const url = asset("voice", id, ".mp3");
  const a = actors.get(who);
  return new Promise((resolve) => {
    waitingVoice = true;
    const done = () => ((waitingVoice = false), resolve());
    if (a?.shown) {
      a.speech.volume = config.voice;
      a.speech.say(url, { ...(text ? { text, lang } : {}), onEnd: done, onFail: done });
    } else {
      loneVoice = new Audio(url);
      loneVoice.volume = config.voice;
      loneVoice.onended = loneVoice.onerror = done;
      loneVoice.play().catch(done);
    }
  });
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

let bgmDuck = 1;
function setBgmDuck(ducked) {
  const nextDuck = ducked ? 0.55 : 1;
  if (bgmDuck === nextDuck) return;
  bgmDuck = nextDuck;
  const bgm = channels.bgm;
  if (bgm) ramp(bgm, Number(bgm.dataset.level) * config.bgm * bgmDuck, ducked ? 120 : 280);
}

// Real human TTS fallback via browser / OS Web Speech API when a line has no recorded .mp3 voice file.
const speechApi = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
let cachedVoices = [];
let ttsToken = 0;
let ttsMouthTimer = 0;

function refreshVoices() {
  if (!speechApi) return;
  cachedVoices = speechApi.getVoices() ?? [];
}
if (speechApi) {
  refreshVoices();
  speechApi.addEventListener?.("voiceschanged", refreshVoices);
}

const FEMALE_VOICE_RE = /xiaoxiao|xiaoyi|huihui|yaoyao|tingting|meijia|sinji|yu-shu|lili|samantha|zira|aria|jenny|ava|allison|female/i;
const MALE_VOICE_RE = /yunxi|yunjian|yunyang|yunxia|kangkang|yating|daniel|alex|david|guy|mark|male/i;

function pickTtsVoice(who) {
  if (!cachedVoices.length) refreshVoices();
  if (!cachedVoices.length) return null;
  const isZh = lang.startsWith("zh");
  const mandarin = isZh ? cachedVoices.filter((v) => /^zh[-_]cn/i.test(v.lang || "")) : [];
  const pool = mandarin.length ? mandarin : cachedVoices.filter((v) => (v.lang || "").toLowerCase().startsWith(isZh ? "zh" : "en"));
  if (!pool.length) return cachedVoices[0] ?? null;
  const info = cast[who] ?? {};
  const wanted = String(info.ttsVoice || "").trim();
  if (wanted) {
    const lower = wanted.toLowerCase();
    if (lower === "female" || lower === "male") {
      const re = lower === "female" ? FEMALE_VOICE_RE : MALE_VOICE_RE;
      const byGender = pool.filter((v) => re.test(v.name || ""));
      if (byGender.length) {
        const natural = byGender.find((v) => /natural|neural|enhanced|premium|online/i.test(v.name || ""));
        return natural ?? byGender[0];
      }
    } else {
      const match =
        pool.find((v) => v.name === wanted) ??
        pool.find((v) => v.name.toLowerCase().includes(lower)) ??
        cachedVoices.find((v) => v.name.toLowerCase().includes(lower));
      if (match) return match;
    }
  }
  const preferred = pool.filter((v) => /xiaoxiao|yunxi|tingting|neural|natural|enhanced|premium|samantha/i.test(v.name));
  const list = preferred.length ? preferred : pool;
  return list[hashString(who || "") % list.length] ?? list[0];
}

function speakTts(who, plainText) {
  const info = cast[who] ?? {};
  if (!speechApi || !audioUnlocked || state.skip || !who || !config.ttsEnabled || info.tts === false || config.voice <= 0.01) return Promise.resolve();
  const cleaned = plainText
    .replace(/[【】「」『』《》（）()]/g, " ")
    .replace(/[…—]{2,}/g, "，")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return Promise.resolve();
  const myToken = ++ttsToken;
  try {
    speechApi.cancel();
  } catch {}
  const speaker = actors.get(who);
  const utter = new SpeechSynthesisUtterance(cleaned);
  const v = pickTtsVoice(who);
  if (v) utter.voice = v;
  utter.lang = v?.lang || (lang.startsWith("zh") ? "zh-CN" : "en-US");
  utter.pitch = clamp(Number(info.ttsPitch ?? 1.0), 0.75, 1.3);
  utter.rate = clamp(Number(info.ttsRate ?? 1.0) * Number(config.ttsRate ?? 1.0), 0.7, 1.45);
  utter.volume = clamp(config.voice, 0, 1);

  return new Promise((resolve) => {
    waitingVoice = true;
    let settled = false;
    const maxMs = Math.max(2500, cleaned.length * 360);
    let safetyTimer = 0;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      clearInterval(ttsMouthTimer);
      ttsMouthTimer = 0;
      if (myToken === ttsToken) {
        waitingVoice = false;
        if (speaker) speaker.talkUntil = 0;
        setBgmDuck(false);
      }
      resolve();
    };
    const keepMouthMoving = () => {
      if (myToken !== ttsToken || !speaker?.shown) return;
      speaker.talkVowelTarget = VOWEL_SHAPES[Math.floor(Math.random() * VOWEL_SHAPES.length)];
      speaker.talkUntil = performance.now() + 260;
    };
    utter.onstart = () => {
      if (myToken !== ttsToken) return;
      setBgmDuck(true);
      keepMouthMoving();
      clearInterval(ttsMouthTimer);
      ttsMouthTimer = setInterval(keepMouthMoving, 160);
    };
    utter.onboundary = () => keepMouthMoving();
    utter.onend = finish;
    utter.onerror = finish;
    safetyTimer = setTimeout(finish, maxMs);
    try {
      speechApi.speak(utter);
    } catch {
      finish();
    }
  });
}

function stopVoices() {
  ttsToken++;
  clearInterval(ttsMouthTimer);
  ttsMouthTimer = 0;
  if (speechApi) {
    try {
      speechApi.cancel();
    } catch {}
  }
  for (const a of actors.values()) {
    a.talkUntil = 0;
    a.speech.stop();
  }
  if (loneVoice) {
    loneVoice.pause();
    loneVoice = null;
  }
  waitingVoice = false;
  setBgmDuck(false);
}

function unlockAudio() {
  if (!audioUnlocked) {
    audioUnlocked = true;
    for (const a of actors.values()) a.speech.unlock();
    for (const audio of Object.values(channels)) audio?.play().catch(() => {});
    refreshVoices();
  }
}

// ---------------------------------------------------------------------------
// Running the story

function scene() {
  return story.scenes[state.scene];
}

function goto(target) {
  if (!story.scenes[target]) {
    console.warn(`[galgame] no scene "${target}"`);
    return false;
  }
  state.scene = target;
  state.pc = 0;
  return true;
}

async function command(step, token) {
  const { name, args, opts } = step;
  const fade = opts.fade !== undefined ? Number(opts.fade) : undefined;
  switch (name) {
    case "bg":
      if (opts.light !== undefined) setLight(opts.light);
      setBg(args[0], state.skip ? 0 : fade ?? 600);
      if (opts.wait !== undefined && !state.skip) await sleep(fade ?? 600);
      break;
    case "light":
      setLight(args[0]);
      break;
    case "weather":
      state.stage.weather = args[0] === "off" ? "" : args[0];
      weather.set(state.stage.weather, Number(opts.amount ?? 1));
      break;
    case "bgm":
    case "bgs":
      setLoop(name, args[0], opts);
      break;
    case "se":
      playSe(args[0], opts);
      break;
    case "show":
      await showActor(args[0], opts, state.skip);
      break;
    case "hide":
      hideActor(args[0], fade ?? 300, state.skip);
      break;
    case "expr": {
      const a = actors.get(args[0]);
      if (state.stage.chars[args[0]]) state.stage.chars[args[0]].expr = args[1];
      const weight = opts.weight !== undefined ? Number(opts.weight) : 1;
      const exprOpts = {
        ...(opts.speed !== undefined ? { speed: Number(opts.speed) } : {}),
        ...(opts.blink !== undefined ? { blink: opts.blink !== "false" && opts.blink !== "0" } : {}),
      };
      a?.player.setExpression(args[1] === "neutral" ? null : args[1], weight, exprOpts);
      break;
    }
    case "act":
      if (!state.skip) actors.get(args[0])?.player.act(args[1], Number(opts.strength ?? 1));
      break;
    case "look": {
      const a = actors.get(args[0]);
      if (state.stage.chars[args[0]]) state.stage.chars[args[0]].look = args[1];
      if (a) look(a, args[1]);
      break;
    }
    case "doze": {
      // @doze id, and @doze id off to wake them.
      const on = args[1] !== "off";
      if (state.stage.chars[args[0]]) state.stage.chars[args[0]].doze = on;
      actors.get(args[0])?.player.setAway(on);
      break;
    }
    case "toggle": {
      const a = actors.get(args[0]);
      const slot = args[1];
      if (!slot) break;
      const cur = a?.player?.toggles?.[slot] ?? state.stage.chars[args[0]]?.toggles?.[slot] ?? false;
      const on = args[2] === "off" ? false : args[2] === "on" ? true : !cur;
      a?.player?.setToggles?.({ [slot]: on });
      if (state.stage.chars[args[0]]) {
        state.stage.chars[args[0]].toggles = {
          ...state.stage.chars[args[0]].toggles,
          ...(a?.player?.toggles ?? { [slot]: on }),
        };
      }
      break;
    }
    case "move": {
      const a = actors.get(args[0]);
      if (!a) break;
      const to = positionX(opts.pos);
      const from = a.x;
      const duration = state.skip ? 0 : Number(opts.duration ?? 500);
      if (state.stage.chars[args[0]]) state.stage.chars[args[0]].pos = opts.pos;
      const start = performance.now();
      const tick = (now) => {
        const k = duration ? clamp((now - start) / duration, 0, 1) : 1;
        const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
        placeActor(a, from + (to - from) * e, state.stage.chars[args[0]] ?? {});
        if (k < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      break;
    }
    case "camera":
      setCamera(args[0] === "reset" ? null : opts, state.skip);
      break;
    case "shake":
      if (!state.skip) shake(Number(opts.strength ?? 1), Number(opts.duration ?? 400));
      break;
    case "flash":
      if (!state.skip) flash(opts.color ?? "#fff", Number(opts.duration ?? 400));
      break;
    case "cg":
      setCg(args[0], state.skip ? 0 : fade ?? 600);
      break;
    case "inspect":
      setInspect(args[0], opts);
      break;
    case "clue":
      addClue(args[0], opts);
      break;
    case "banner":
      showBanner(args[0], opts);
      break;
    case "hud":
      setHud(args[0] === "clear" ? { clear: true } : opts);
      break;
    case "hotspot":
      pendingHotspots.push({ index: Number(args[0] ?? 0), x: Number(opts.x ?? 50), y: Number(opts.y ?? 50), label: opts.label ?? "" });
      break;
    case "wait":
      if (!state.skip) await sleep(Number(args[0] ?? 500));
      break;
    default:
      console.warn(`[galgame] ${step.file}:${step.line} unknown command @${name}`);
  }
  return token === runToken;
}

async function run() {
  const token = ++runToken;
  clearTimeout(autoTimer);
  for (let guard = 0; guard < 10000; guard++) {
    const sc = scene();
    if (!sc) return showProblem(t.noScene(state.scene));
    const step = sc.steps[state.pc];
    if (!step) {
      // A scene that ends without -> or @end goes on to the next one in the files.
      const next = story.order[story.order.indexOf(state.scene) + 1];
      if (!next) return showEnding({ id: "end", title: "" });
      goto(next);
      continue;
    }
    switch (step.t) {
      case "say":
        return say(step);
      case "menu":
        return showMenu(step);
      case "end":
        return showEnding(step);
      case "set":
        assign(step.assignment, state.vars);
        state.pc++;
        break;
      case "if":
        if (evaluate(step.when, state.vars)) goto(step.target);
        else state.pc++;
        break;
      case "jump":
        if (!goto(step.target)) return showProblem(t.noScene(step.target));
        break;
      case "cmd":
        if (!(await command(step, token))) return;
        state.pc++;
        break;
    }
  }
}

function lineKey(step) {
  return `${step.file}:${step.line}`;
}

const SILENT_CHAR = /[\s，。！？；：、…—,.!?;:\-()（）「」『』【】《》“”‘’"'·~～]/;
const VOWEL_SHAPES = [0.65, 0.25, -0.45, 0.5, -0.6, 0.1, 0.72, -0.25];

let lastSpeaker = "";
let currentSayStep = null;
let currentMenuStep = null;

function setDisplayLang(nextMode) {
  if (!hasI18n) return;
  config.displayLang = nextMode;
  store.set("config", config);
  if (quickButtons.lang) quickButtons.lang.textContent = displayLangLabel();
  renderHud();
  if (state.mode === "play" && currentSayStep) {
    const step = currentSayStep;
    const shownName = formatSpeaker(step.who);
    nameEl.textContent = shownName;
    nameEl.classList.toggle("empty", !shownName);
    const { plain } = splitPauses(step.text);
    const { primary, secondary } = formatDialogue(plain);
    if (typing) typing.finish();
    textEl.textContent = primary;
    textSubEl.textContent = secondary;
    textSubEl.classList.toggle("empty", !secondary);
  } else if (state.mode === "menu" && currentMenuStep) {
    showMenu(currentMenuStep);
  }
}

function cycleDisplayLang() {
  const idx = DISPLAY_LANGS.findIndex((d) => d.id === displayLangMode());
  setDisplayLang(DISPLAY_LANGS[(idx + 1) % DISPLAY_LANGS.length].id);
}

async function say(step) {
  state.mode = "play";
  currentSayStep = step;
  currentMenuStep = null;
  const info = step.who ? cast[step.who] : undefined;
  const name = formatSpeaker(step.who);
  const speaker = step.who ? actors.get(step.who) : undefined;
  if (step.who && step.expr && state.stage.chars[step.who]) {
    state.stage.chars[step.who].expr = step.expr;
    speaker?.player.setExpression(step.expr === "neutral" ? null : step.expr);
  }
  focus(step.who);
  nameEl.textContent = name;
  const whoColor = info?.color ?? "var(--gal-accent)";
  nameEl.style.setProperty("--who", whoColor);
  box.style.setProperty("--who", whoColor);
  nameEl.classList.toggle("empty", !name);
  box.classList.toggle("narration", !step.who);
  menuEl.replaceChildren();
  hotspotsEl.replaceChildren();
  const { plain, pauses } = splitPauses(step.text);
  const { primary, secondary } = formatDialogue(plain);
  textSubEl.textContent = secondary;
  textSubEl.classList.toggle("empty", !secondary);
  state.log.push({ name, text: secondary ? `${primary}\n${secondary}` : primary, voice: step.voice, who: step.who, color: info?.color });
  if (state.log.length > 200) state.log.shift();
  const wasSeen = seen.has(lineKey(step));
  seen.add(lineKey(step));
  seenDirty = true;
  if (state.skip && !wasSeen && !config.skipUnread) setSkip(false);
  if (!state.skip && speaker?.shown) {
    const excited = /[！!]/.test(plain);
    const questioning = /[？?]/.test(plain);
    if (step.expr === "angry") speaker.player.act("shake", 0.55);
    else if (step.expr === "shy") speaker.player.act("shy", 0.5);
    else if (excited) speaker.player.act("hop", 0.5);
    else if (questioning) speaker.player.act("tilt", 0.48);
    else if (step.who && step.who !== lastSpeaker) speaker.player.act("nod", 0.38);
  }
  lastSpeaker = step.who ?? "";
  const voice = step.voice ? playVoice(step.who, step.voice, plain) : speakTts(step.who, plain);
  await typeText(primary, primary === plain ? pauses : [], speaker?.shown ? speaker : undefined);
  if (state.skip) return setTimeout(() => state.skip && next(), 60);
  if (state.auto) {
    await voice;
    scheduleAuto(primary);
  }
}

function typeText(text, pauses, speaker) {
  textEl.textContent = "";
  nextEl.classList.remove("shown");
  const chars = [...text];
  const fast = state.skip || config.textSpeed >= 100;
  return new Promise((resolve) => {
    let i = 0;
    let timer;
    const finish = () => {
      clearTimeout(timer);
      if (speaker && !waitingVoice) speaker.talkUntil = 0;
      textEl.textContent = text;
      nextEl.classList.add("shown");
      typing = null;
      resolve();
    };
    typing = { finish };
    if (fast) return finish();
    const charInterval = 1000 / config.textSpeed;
    const pulseMouth = (ch, hasPause) => {
      if (SILENT_CHAR.test(ch)) {
        if (speaker && !waitingVoice) speaker.talkUntil = 0;
        return;
      }
      if (speaker && !speaker.speech.busy) {
        const code = ch.codePointAt(0) ?? 0;
        speaker.talkVowelTarget = VOWEL_SHAPES[code % VOWEL_SHAPES.length];
        speaker.talkUntil = performance.now() + (hasPause ? Math.min(95, charInterval * 1.1) : clamp(charInterval * 1.65, 85, 220));
      }
    };
    const step = () => {
      const ch = chars[i];
      i++;
      textEl.textContent = chars.slice(0, i).join("");
      if (i >= chars.length) return finish();
      const pause = pauses.find((p) => p.at === i);
      pulseMouth(ch, Boolean(pause?.ms));
      timer = setTimeout(step, (pause?.ms ?? 0) + charInterval);
    };
    timer = setTimeout(step, charInterval);
  });
}

function scheduleAuto(text) {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (state.auto && state.mode === "play" && !typing && !waitingVoice && !overlay.childElementCount) next();
  }, config.autoDelay + [...text].length * 25);
}

function next() {
  if (state.mode !== "play") return;
  if (typing) return typing.finish();
  stopVoices();
  state.pc++;
  run();
}

function showMenu(step) {
  state.mode = "menu";
  currentMenuStep = step;
  setSkip(false);
  focus(null);
  const pinMap = new Map(pendingHotspots.map((h) => [h.index, h]));
  pendingHotspots = [];
  const menuNodes = [];
  const pinNodes = [];
  step.options.forEach((o, rawIndex) => {
    if (o.when && !evaluate(o.when, state.vars)) return;
    const pin = pinMap.get(rawIndex);
    const { main, sub } = formatChoice(o.text);
    if (pin) {
      pinNodes.push(
        $(
          "button",
          {
            class: "gal-hotspot",
            type: "button",
            style: `left:${pin.x}%;top:${pin.y}%`,
            onclick: (e) => {
              e.stopPropagation();
              choose(o);
            },
          },
          $("span", { class: "gal-hotspot-dot" }),
          $("span", { class: "gal-hotspot-label" }, pin.label || main),
        ),
      );
    } else {
      menuNodes.push(
        $(
          "button",
          {
            class: "gal-choice" + (seen.has(`${lineKey(o)}:chosen`) ? " chosen" : ""),
            type: "button",
            onclick: (e) => {
              e.stopPropagation();
              choose(o);
            },
          },
          main,
          sub ? $("span", { class: "gal-choice-sub" }, sub) : undefined,
        ),
      );
    }
  });
  menuEl.replaceChildren(...menuNodes);
  if (pinNodes.length) pinNodes.push($("div", { class: "gal-hotspot-hint" }, t.hotspotHint ?? ""));
  hotspotsEl.replaceChildren(...pinNodes);
}

function choose(option) {
  currentMenuStep = null;
  menuEl.replaceChildren();
  hotspotsEl.replaceChildren();
  pendingHotspots = [];
  seen.add(`${lineKey(option)}:chosen`);
  seenDirty = true;
  const { main, sub } = formatChoice(option.text);
  state.log.push({ name: "", text: `▸ ${sub ? `${main} / ${sub}` : main}`, choice: true });
  for (const effect of option.effects) assign(effect, state.vars);
  state.mode = "play";
  if (goto(option.target)) run();
  else showProblem(t.noScene(option.target));
}

function showEnding(step) {
  state.mode = "ending";
  currentSayStep = null;
  currentMenuStep = null;
  setAuto(false);
  setSkip(false);
  stopVoices();
  endings.add(step.id);
  store.set("endings", [...endings]);
  ui.classList.remove("playing");
  const endingTitle = formatEndingTitle(step);
  const card = $(
    "div",
    { class: "gal-ending" },
    $("div", { class: "gal-ending-mark" }, "END"),
    endingTitle ? $("div", { class: "gal-ending-title" }, endingTitle) : undefined,
    credits(),
    $("button", { class: "gal-button", type: "button", onclick: () => toTitle() }, t.backToTitle),
  );
  openOverlay(card, { modal: true }).classList.add("ending");
}

function showProblem(message) {
  console.warn(`[galgame] ${message}`);
  textEl.textContent = message;
  nameEl.classList.add("empty");
}

// ---------------------------------------------------------------------------
// Auto, skip, hide

function setAuto(on) {
  state.auto = on;
  quickButtons.auto.classList.toggle("on", on);
  if (on && !typing && state.mode === "play") scheduleAuto("");
}

function setSkip(on) {
  state.skip = on;
  quickButtons.skip.classList.toggle("on", on);
  if (on) {
    stopVoices();
    if (typing) typing.finish();
    else if (state.mode === "play") next();
  }
}

function setHidden(on) {
  state.hidden = on;
  ui.classList.toggle("hidden", on);
}

function quickAction(id) {
  if (id === "auto") setAuto(!state.auto);
  else if (id === "skip") setSkip(!state.skip);
  else if (id === "lang") cycleDisplayLang();
  else if (id === "clues") openClues();
  else if (id === "log") openLog();
  else if (id === "save") openSlots("save");
  else if (id === "load") openSlots("load");
  else if (id === "config") openConfig();
  else if (id === "hide") setHidden(true);
  else if (id === "title") confirmBox(t.confirmTitle, () => toTitle());
}

// ---------------------------------------------------------------------------
// Overlays: title, backlog, save and load, settings

function openOverlay(content, { modal = false, onClose } = {}) {
  const sheet = $("div", { class: "gal-sheet" + (modal ? " modal" : "") }, content);
  sheet.close = () => {
    sheet.remove();
    onClose?.();
  };
  if (!modal) sheet.addEventListener("click", (e) => e.target === sheet && sheet.close());
  overlay.append(sheet);
  return sheet;
}

function closeTopOverlay() {
  const top = overlay.lastElementChild;
  if (top && !top.classList.contains("modal")) top.close();
  return Boolean(top);
}

function panel(title, body, sheetRef) {
  return $(
    "div",
    { class: "gal-panel" },
    $("div", { class: "gal-panel-head" }, $("h2", {}, title), $("button", { class: "gal-close", type: "button", "aria-label": t.close, onclick: () => sheetRef.sheet?.close() }, "✕")),
    body,
  );
}

function openLog() {
  const ref = {};
  const list = $(
    "div",
    { class: "gal-log" },
    ...state.log.map((entry) =>
      $(
        "div",
        { class: "gal-log-row" + (entry.choice ? " choice" : "") },
        $("div", { class: "gal-log-name", style: entry.color ? `color:${entry.color}` : undefined }, entry.name),
        $("div", { class: "gal-log-text" }, entry.text),
        entry.voice ? $("button", { class: "gal-log-voice", type: "button", "aria-label": t.replay, onclick: () => playVoice(entry.who, entry.voice, entry.text) }, "♪") : undefined,
      ),
    ),
  );
  ref.sheet = openOverlay(panel(t.log, list, ref));
  list.scrollTop = list.scrollHeight;
}

function openClues() {
  const ref = {};
  const body = state.clues.length
    ? $(
        "div",
        { class: "gal-clue-grid" },
        ...state.clues.map((c) =>
          $(
            "button",
            {
              class: "gal-clue-card",
              type: "button",
              onclick: () => {
                ref.sheet?.close();
                if (c.img) setInspect(c.img, { x: c.x, y: c.y, zoom: c.zoom, label: c.title, detail: c.desc });
              },
            },
            c.img
              ? $(
                  "div",
                  { class: "gal-clue-thumb" },
                  $("div", {
                    class: "gal-clue-thumb-img",
                    style: `background-image:url("${asset("cg", c.img, ".webp")}");--ix:${c.x}%;--iy:${c.y}%;--iz:${c.zoom}`,
                  }),
                )
              : undefined,
            $("div", {}, $("div", { class: "gal-clue-title" }, c.title), $("div", { class: "gal-clue-desc" }, c.desc)),
          ),
        ),
      )
    : $("div", { style: "font-size:28px;color:var(--gal-muted);padding:32px 0;text-align:center" }, t.noClues ?? "No evidence yet");
  ref.sheet = openOverlay(panel(t.clues ?? "Evidence", body, ref));
}

function snapshot() {
  const current = scene()?.steps[state.pc];
  return {
    time: Date.now(),
    scene: state.scene,
    pc: state.pc,
    vars: state.vars,
    stage: state.stage,
    clues: state.clues,
    log: state.log.slice(-60),
    preview: { text: current?.t === "say" ? splitPauses(current.text).plain : "", name: current?.who ?? "", bg: state.stage.bg },
  };
}

async function restore(data) {
  runToken++;
  stopVoices();
  setAuto(false);
  setSkip(false);
  closeAllOverlays();
  state.scene = data.scene;
  state.pc = data.pc;
  state.vars = structuredClone(data.vars ?? {});
  state.clues = structuredClone(data.clues ?? []);
  state.log = data.log ?? [];
  renderHudClues();
  await applyStage(data.stage ?? {});
  showGameUi();
  run();
}

async function applyStage(stage) {
  setLight(stage.light ?? "");
  setBg(stage.bg ?? "", 0, true);
  setCg(stage.cg ?? "", 0);
  setInspect(stage.inspect?.id ?? "off", stage.inspect ?? {});
  setHud(stage.hud ?? { clear: true });
  weather.set(stage.weather ?? "", 1);
  state.stage.weather = stage.weather ?? "";
  setLoop("bgm", stage.bgm ?? "", { fade: 300 });
  setLoop("bgs", stage.bgs ?? "", { fade: 300 });
  for (const id of Object.keys(state.stage.chars)) if (!stage.chars?.[id]) hideActor(id, 0, true);
  state.stage.chars = {};
  for (const [id, c] of Object.entries(stage.chars ?? {})) await showActor(id, c, true);
  setCamera(stage.camera ?? null, true);
}

function slotsData() {
  return store.get("slots", {});
}

function openSlots(mode) {
  const ref = {};
  const slots = slotsData();
  const grid = $("div", { class: "gal-slots" });
  const draw = () => {
    grid.replaceChildren(
      ...Array.from({ length: 9 }, (_, i) => {
        const s = slots[i];
        return $(
          "button",
          {
            class: "gal-slot" + (s ? "" : " empty"),
            type: "button",
            disabled: mode === "load" && !s,
            onclick: () => {
              if (mode === "save") {
                const write = () => {
                  slots[i] = snapshot();
                  store.set("slots", slots);
                  draw();
                };
                if (s) confirmBox(t.overwrite, write);
                else write();
              } else if (s) {
                restore(s);
              }
            },
          },
          $("div", { class: "gal-slot-pic", style: s?.preview?.bg ? `background-image:url("${asset("bg", s.preview.bg, ".webp")}")` : undefined }),
          $(
            "div",
            { class: "gal-slot-info" },
            $("div", { class: "gal-slot-no" }, `${t.slot} ${i + 1}`),
            $("div", { class: "gal-slot-time" }, s ? new Date(s.time).toLocaleString(lang) : t.empty),
            $("div", { class: "gal-slot-text" }, s ? `${s.preview?.name ? s.preview.name + "：" : ""}${s.preview?.text ?? ""}` : ""),
          ),
        );
      }),
    );
  };
  draw();
  ref.sheet = openOverlay(panel(mode === "save" ? t.save : t.load, grid, ref));
}

function openConfig() {
  const ref = {};
  const row = (label, key, min, max, step, format = (v) => v) => {
    const value = $("span", { class: "gal-config-value" }, String(format(config[key])));
    const input = $("input", { type: "range", min, max, step, value: config[key] });
    input.addEventListener("input", () => {
      config[key] = Number(input.value);
      value.textContent = String(format(config[key]));
      store.set("config", config);
      for (const audio of Object.values(channels)) if (audio) audio.volume = clamp(Number(audio.dataset.level) * config.bgm, 0, 1);
    });
    return $("label", { class: "gal-config-row" }, $("span", {}, label), input, value);
  };
  const pct = (v) => `${Math.round(v * 100)}%`;
  const ttsEnabled = $("input", { type: "checkbox", checked: config.ttsEnabled });
  ttsEnabled.addEventListener("change", () => {
    config.ttsEnabled = ttsEnabled.checked;
    store.set("config", config);
    if (!config.ttsEnabled) stopVoices();
  });
  const skipUnread = $("input", { type: "checkbox", checked: config.skipUnread });
  skipUnread.addEventListener("change", () => {
    config.skipUnread = skipUnread.checked;
    store.set("config", config);
  });
  let langRow;
  if (hasI18n) {
    const seg = $("div", { class: "gal-lang-seg" });
    const drawLangSeg = () => {
      const cur = displayLangMode();
      seg.replaceChildren(
        ...DISPLAY_LANGS.map((d) =>
          $(
            "button",
            {
              class: "gal-lang-btn" + (d.id === cur ? " on" : ""),
              type: "button",
              onclick: () => {
                setDisplayLang(d.id);
                drawLangSeg();
              },
            },
            d.label,
          ),
        ),
      );
    };
    drawLangSeg();
    langRow = $("div", { class: "gal-config-row check" }, $("span", {}, "语言 / 言語"), seg);
  }
  const body = $(
    "div",
    { class: "gal-config" },
    langRow,
    row(t.textSpeed, "textSpeed", 10, 100, 5, (v) => (v >= 100 ? t.instant : v)),
    row(t.autoDelay, "autoDelay", 300, 4000, 100, (v) => `${(v / 1000).toFixed(1)}s`),
    row(t.bgmVolume, "bgm", 0, 1, 0.05, pct),
    row(t.seVolume, "se", 0, 1, 0.05, pct),
    row(t.voiceVolume, "voice", 0, 1, 0.05, pct),
    row(t.ttsRate ?? "Speech speed", "ttsRate", 0.75, 1.35, 0.05, (v) => `${Number(v).toFixed(2)}x`),
    $("label", { class: "gal-config-row check" }, $("span", {}, t.ttsEnabled ?? "Character TTS"), ttsEnabled),
    $("label", { class: "gal-config-row check" }, $("span", {}, t.skipUnread), skipUnread),
  );
  ref.sheet = openOverlay(panel(t.config, body, ref));
}

function confirmBox(message, yes) {
  const ref = {};
  ref.sheet = openOverlay(
    $(
      "div",
      { class: "gal-panel small" },
      $("p", {}, message),
      $(
        "div",
        { class: "gal-row" },
        $("button", { class: "gal-button ghost", type: "button", onclick: () => ref.sheet.close() }, t.cancel),
        $("button", { class: "gal-button", type: "button", onclick: () => (ref.sheet.close(), yes()) }, t.ok),
      ),
    ),
  );
}

function closeAllOverlays() {
  overlay.replaceChildren();
}

function credits() {
  const lines = [...(game.credits ?? [])];
  return lines.length ? $("div", { class: "gal-credits" }, ...lines.map((l) => $("div", {}, l))) : undefined;
}

function showGameUi() {
  ui.classList.add("playing");
  setHidden(false);
}

async function newGame(at) {
  runToken++;
  closeAllOverlays();
  state.vars = initialVars();
  state.clues = [];
  state.log = [];
  pendingHotspots = [];
  hotspotsEl.replaceChildren();
  renderHudClues();
  await applyStage({});
  goto(at && story.scenes[at] ? at : game.start && story.scenes[game.start] ? game.start : story.order[0]);
  showGameUi();
  run();
}

function toTitle() {
  runToken++;
  state.mode = "title";
  setAuto(false);
  setSkip(false);
  stopVoices();
  setBgmDuck(false);
  ui.classList.remove("playing");
  closeAllOverlays();
  pendingHotspots = [];
  hotspotsEl.replaceChildren();
  for (const id of Object.keys(state.stage.chars)) hideActor(id, 300);
  setCamera(null);
  setCg("");
  setInspect("off");
  setHud({ clear: true });
  setLight(game.titleLight ?? "");
  setBg(game.titleBackground ?? "", 600);
  weather.set(game.titleWeather ?? "", 1);
  setLoop("bgm", game.titleMusic ?? "", { fade: 800 });
  setLoop("bgs", "", {});
  const slots = slotsData();
  const latest = Object.values(slots).sort((a, b) => b.time - a.time)[0];
  const start = (fn) => () => {
    unlockAudio();
    fn();
  };
  const totalEndings = new Set(
    Object.values(story.scenes)
      .flatMap((sc) => sc.steps)
      .filter((s) => s.t === "end" && s.id)
      .map((s) => s.id),
  ).size;
  const isPlaque = game.titleLayout === "japanese-plaque";
  let menu;
  if (isPlaque) {
    const lines = Array.isArray(game.titleLines) && game.titleLines.length >= 2 ? game.titleLines : [game.title ?? "", ""];
    const plaqueBtn = (jp, zh, onclick, disabled = false) =>
      $("button", { class: "gal-title-item", type: "button", disabled, onclick }, $("span", {}, jp), $("small", {}, zh));
    menu = $(
      "div",
      { class: "gal-title plaque" },
      game.titleBadge ? $("div", { class: "gal-title-kicker" }, game.titleBadge) : undefined,
      $(
        "div",
        { class: "gal-title-plaque" },
        $("div", { class: "gal-title-vert" }, $("span", { class: "l1" }, lines[0]), $("span", { class: "l2" }, lines[1])),
        game.titleSeal ? $("div", { class: "gal-title-seal" }, game.titleSeal) : undefined,
      ),
      game.subtitle ? $("div", { class: "gal-title-sub" }, game.subtitle) : undefined,
      $(
        "div",
        { class: "gal-title-menu" },
        plaqueBtn("はじめから", "从头开始", start(() => newGame())),
        plaqueBtn("つづきから", "继续", start(() => latest && restore(latest)), !latest),
        plaqueBtn("ロード", "读档", start(() => openSlots("load"))),
        plaqueBtn("設定", "设置", () => openConfig()),
      ),
      endings.size ? $("div", { class: "gal-title-endings" }, t.endingsSeen(endings.size, totalEndings)) : undefined,
    );
  } else {
    menu = $(
      "div",
      { class: "gal-title" },
      game.titleBadge ? $("div", { class: "gal-title-badge" }, game.titleBadge) : undefined,
      $("div", { class: "gal-title-name" }, game.title ?? ""),
      $("div", { class: "gal-title-divider", "aria-hidden": "true" }),
      game.subtitle ? $("div", { class: "gal-title-sub" }, game.subtitle) : undefined,
      $(
        "div",
        { class: "gal-title-menu" },
        $("button", { class: "gal-title-item primary", type: "button", onclick: start(() => newGame()) }, t.start),
        latest ? $("button", { class: "gal-title-item", type: "button", onclick: start(() => restore(latest)) }, t.continue) : undefined,
        $("button", { class: "gal-title-item", type: "button", onclick: start(() => openSlots("load")) }, t.load),
        $("button", { class: "gal-title-item", type: "button", onclick: () => openConfig() }, t.config),
      ),
      endings.size ? $("div", { class: "gal-title-endings" }, t.endingsSeen(endings.size, totalEndings)) : undefined,
      $("div", { class: "gal-title-credits" }, ...(game.credits ?? []).map((c) => $("span", {}, c))),
    );
  }
  openOverlay(menu, { modal: true });
}

// ---------------------------------------------------------------------------
// Input

addEventListener("pointerdown", unlockAudio, { passive: true });
screen.addEventListener("click", () => {
  if (overlay.childElementCount) return;
  if (state.hidden) return setHidden(false);
  if (state.skip) return setSkip(false);
  unlockAudio();
  next();
});
screen.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (overlay.childElementCount) return closeTopOverlay();
  if (state.mode === "play" || state.mode === "menu") setHidden(!state.hidden);
});
screen.addEventListener(
  "wheel",
  (e) => {
    if (overlay.childElementCount || state.mode === "title") return;
    if (e.deltaY < 0) openLog();
    else next();
  },
  { passive: true },
);
addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!closeTopOverlay() && state.mode !== "title" && state.mode !== "ending") openConfig();
    return;
  }
  if (overlay.childElementCount || state.mode === "title") return;
  if (e.key === "Control" && !e.repeat) setSkip(true);
  else if (e.key === " " || e.key === "Enter") {
    e.preventDefault();
    if (state.hidden) setHidden(false);
    else next();
  }
  else if (e.key === "a" || e.key === "A") setAuto(!state.auto);
  else if (e.key === "h" || e.key === "H") setHidden(!state.hidden);
  else if (e.key === "l" || e.key === "L" || e.key === "ArrowUp") openLog();
});
addEventListener("keyup", (e) => {
  if (e.key === "Control") setSkip(false);
});

// ---------------------------------------------------------------------------
// For playtests and tools: window.galgame reads the state and drives the game.
// ?scene=name starts that scene at once, with the variables game.json starts with.

window.galgame = {
  state,
  story,
  problems: story.problems,
  next,
  start: (at) => (unlockAudio(), newGame(at)),
  choose: (i) => {
    const sc = scene();
    const step = sc?.steps[state.pc];
    if (step?.t !== "menu") return false;
    const options = step.options.filter((o) => !o.when || evaluate(o.when, state.vars));
    if (!options[i]) return false;
    choose(options[i]);
    return true;
  },
  /** Where the story is: the scene, the line it shows and its choices. */
  where: () => {
    const step = scene()?.steps[state.pc];
    return {
      mode: state.mode,
      scene: state.scene,
      file: step?.file,
      line: step?.line,
      text: step?.t === "say" ? splitPauses(step.text).plain : undefined,
      choices: step?.t === "menu" ? step.options.filter((o) => !o.when || evaluate(o.when, state.vars)).map((o) => o.text) : undefined,
    };
  },
};

window.__OHMYGAME_PLAYTEST__ = () => {
  const step = scene()?.steps[state.pc];
  return {
    title: game.title ?? "Galgame",
    ...window.galgame.where(),
    speaker: state.mode === "play" ? (step?.who ?? null) : null,
    typing: Boolean(typing),
    stage: {
      bg: state.stage.bg || null,
      cg: state.stage.cg || null,
      inspect: state.stage.inspect?.id ?? null,
      light: state.stage.light || null,
      weather: state.stage.weather || null,
      bgm: state.stage.bgm || null,
      characters: Object.keys(state.stage.chars),
    },
    clues: state.clues.map((c) => c.id),
    vars: state.vars,
    problems: story.problems.length,
  };
};

async function stageCover() {
  runToken++;
  state.mode = "title";
  ui.classList.remove("playing");
  closeAllOverlays();
  const bgId = game.titleBackground ?? "";
  setLight(game.titleLight ?? "");
  setBg(bgId, 0, true);
  weather.set(game.titleWeather ?? "", 1);
  if (bgId && bgId !== "off" && bgId !== "black") {
    await new Promise((resolve) => {
      const img = new Image();
      img.onload = img.onerror = resolve;
      img.src = asset("bg", bgId, ".webp");
    });
  }
  const leads = (castList.characters ?? [])
    .map((c) => c?.name)
    .filter((n) => n && hasVisual(cast[n]))
    .slice(0, 2);
  const isPlaque = game.titleLayout === "japanese-plaque";
  if (leads.length === 2) {
    await Promise.all([
      showActor(leads[0], { pos: isPlaque ? -0.44 : -0.26, expr: "smile" }, true),
      showActor(leads[1], { pos: isPlaque ? -0.02 : 0.26, expr: "happy" }, true),
    ]);
  } else if (leads.length === 1) {
    await showActor(leads[0], { pos: isPlaque ? -0.22 : 0, expr: "smile" }, true);
  }
  if (isPlaque) {
    const lines = Array.isArray(game.titleLines) && game.titleLines.length >= 2 ? game.titleLines : [game.title ?? "", ""];
    const plaque = $(
      "div",
      { class: "gal-title plaque" },
      $(
        "div",
        { class: "gal-title-plaque", style: "animation:none" },
        $("div", { class: "gal-title-vert" }, $("span", { class: "l1" }, lines[0]), $("span", { class: "l2" }, lines[1])),
        game.titleSeal ? $("div", { class: "gal-title-seal" }, game.titleSeal) : undefined,
      ),
      game.subtitle ? $("div", { class: "gal-title-sub" }, game.subtitle) : undefined,
    );
    const sheet = openOverlay(plaque, { modal: true });
    sheet.style.animation = "none";
  } else if (game.title) {
    const banner = $(
      "div",
      { class: "gal-title" },
      $("div", { class: "gal-title-name" }, game.title),
      game.subtitle ? $("div", { class: "gal-title-sub" }, game.subtitle) : undefined,
    );
    const sheet = openOverlay(banner, { modal: true });
    sheet.style.animation = "none";
  }
  await document.fonts?.ready;
  await sleep(450);
  document.documentElement.dataset.coverReady = "true";
}

if (params.has("cover")) stageCover();
else if (params.get("scene")) newGame(params.get("scene"));
else toTitle();
