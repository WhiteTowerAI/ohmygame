// The Characters panel: the story's characters from characters.json.
// Left: cast list & creation entry points.
// Center: live stage with all preview / tryout controls (backdrop, gaze, expressions, actions, mouth, snapshot).
// Right: persistent character editor (profile, model swap/import, default framing, motion feel, remove).
import { connect } from "./bridge.js";
import { Player } from "./vendor/livliv-player/index.js";
import { createSpeech } from "./vendor/livliv-player/voice.js";
import { TEXT, ACTIONS, STANDARD_EXPRESSIONS } from "./i18n.js";
import { readModelJson, readAvatar, describeModel, extractZipFiles } from "./package.js";
import { nameProblem, renameIn } from "./script.js";

const host = await connect();
const locale = TEXT[host.locale] ? host.locale : "en";
const t = TEXT[locale];
const actionNames = ACTIONS[locale];
const standard = STANDARD_EXPRESSIONS[locale];
const listJoin = locale === "zh-CN" ? "、" : ", ";
document.documentElement.lang = host.locale;

const CHARACTERS = "characters.json";
const THEME_FILE = "theme.css";
const COLORS = ["#e7799b", "#6b8fd6", "#e3a33b", "#5fb38a", "#9b7be0", "#d9634f", "#4fb0c6"];
const DIALOGUE_PRESETS = {
  soft: {
    bgColor: "#fff8fb",
    bgOpacity: 0.86,
    borderColor: "#ffffff",
    textColor: "#3b3343",
    nameText: "#ffffff",
    blur: 14,
    radius: 28,
    textSize: 38,
    height: 290,
    shadow: "0 18px 50px rgb(80 40 70 / 0.22)",
    textShadow: "none",
  },
  gothic: {
    bgColor: "#140e24",
    bgOpacity: 0.86,
    borderColor: "#deb868",
    textColor: "#f7f1e8",
    nameText: "#ffffff",
    blur: 16,
    radius: 20,
    textSize: 38,
    height: 290,
    shadow: "0 20px 56px rgb(4 2 12 / 0.62)",
    textShadow: "0 2px 8px rgb(0 0 0 / 0.55)",
  },
  minimal: {
    bgColor: "#10121a",
    bgOpacity: 0.78,
    borderColor: "#ffffff",
    textColor: "#f4f6ff",
    nameText: "#ffffff",
    blur: 18,
    radius: 16,
    textSize: 36,
    height: 270,
    shadow: "0 12px 34px rgb(0 0 0 / 0.34)",
    textShadow: "0 1px 4px rgb(0 0 0 / 0.4)",
  },
  paper: {
    bgColor: "#f8f0df",
    bgOpacity: 0.94,
    borderColor: "#cbb58c",
    textColor: "#3d2f22",
    nameText: "#fffaf0",
    blur: 6,
    radius: 12,
    textSize: 38,
    height: 285,
    shadow: "0 16px 40px rgb(60 40 20 / 0.24)",
    textShadow: "none",
  },
};
const defaultDialogueTheme = () => ({ ...DIALOGUE_PRESETS.soft });
// As the game's @look (engine/game.js): `free` lets the eyes wander; the stage's character stands centre, so "away" is to the right.
const LOOKS = { player: [0, 0.05], away: [1, -0.3], left: [-1, 0], right: [1, 0] };
const STRENGTHS = { light: 0.45, medium: 0.75, strong: 1 };
const QUICK_ACTION_IDS = ["nod", "shake", "tilt", "hop", "shy"];
const ACTION_GROUPS = {
  common: ["nod", "shake", "tilt", "hop", "shy", "wink"],
  happy: ["perk", "bounce", "laugh", "smug", "lean"],
  shy: ["fidget", "turnAway", "lookAway", "flinch"],
  surprised: ["startle", "gasp", "blinks", "tremble"],
  sad: ["droop", "downcast", "sigh", "closeEyes"],
  sharp: ["huff", "glare", "ponder", "skeptical", "squint"],
  stage: ["bow", "approach", "stepBack"],
};
const IMAGE_ACCEPT = "image/png,image/webp,image/jpeg,.png,.webp,.jpg,.jpeg";
const AUDIO_ACCEPT = "audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/x-m4a,.mp3,.wav,.ogg,.m4a";
const DEFAULT_SCALE = 0.9;
const DEFAULT_Y = -0.04;
const DEFAULT_FIT = "knee";
const TUNING_KEYS = ["breath", "blink", "hair", "turn", "nod", "gaze", "expr", "mouth"];
const ALL_TUNING_KEYS = [...TUNING_KEYS, "parts"];
const DEFAULT_TUNING = Object.fromEntries(ALL_TUNING_KEYS.map((k) => [k, 1]));
const LEGACY_FACE_SHADER_KEYS = ["shading", "bangsShadow", "relief"];
const UNIVERSAL_EFFECT_SLIDERS = ["hairWave", "fullBodyWave", "lashBounce", "talkCoupling", "eyeJelly"];
const EFFECT_SLIDER_KEYS = [...LEGACY_FACE_SHADER_KEYS, ...UNIVERSAL_EFFECT_SLIDERS];
const EFFECT_KEYS = ["eyeShine", ...EFFECT_SLIDER_KEYS];
const DEFAULT_EFFECTS = Object.fromEntries(EFFECT_KEYS.map((k) => [k, 0]));
const app = document.getElementById("app");
const pendingFileInputs = new Set();

const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "draggable") el.draggable = Boolean(v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== undefined && v !== false && v !== null) el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
  return el;
};

/**
 * Creates an in-DOM button-styled <label> covered by a live <input type="file">.
 * Direct hit-testing on a connected <input type="file"> works reliably inside macOS
 * Tauri WKWebView and sandboxed srcDoc iframes where detached `input.click()` is dropped,
 * and `pendingFileInputs` retains the wrapper across macOS NSOpenPanel modal sheets so JSC
 * never garbage-collects its `change` listener.
 */
function fileTriggerButton({ className = "btn", title, accept, multiple = false, onFiles }, ...children) {
  const input = h("input", {
    class: "file-overlay-input",
    type: "file",
    ...(accept ? { accept } : {}),
    ...(multiple ? { multiple: true } : {}),
  });
  input.addEventListener("pointerdown", () => pendingFileInputs.add(input));
  input.addEventListener("click", () => pendingFileInputs.add(input));
  input.addEventListener("cancel", () => pendingFileInputs.delete(input));
  input.addEventListener("change", async () => {
    pendingFileInputs.delete(input);
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length) await onFiles(files);
  });
  return h(
    "label",
    {
      class: `${className} file-trigger`,
      ...(title ? { title } : {}),
    },
    ...children,
    input,
  );
}

/** Enables wheel, trackpad, and pointer-drag horizontal scrolling inside single-row dock tracks. */
function dockScrollRow(...children) {
  const row = h("div", { class: "dock-scroll-row" }, ...children);
  row.addEventListener(
    "wheel",
    (e) => {
      if (row.scrollWidth <= row.clientWidth + 1) return;
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? row.clientWidth : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) {
        e.preventDefault();
        row.scrollLeft += dy;
      }
    },
    { passive: false },
  );
  let dragStartX = 0;
  let dragStartLeft = 0;
  let dragging = false;
  let suppressClick = false;
  row.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || row.scrollWidth <= row.clientWidth + 1) return;
    dragStartX = e.clientX;
    dragStartLeft = row.scrollLeft;
    dragging = false;
  });
  row.addEventListener("pointermove", (e) => {
    if (!(e.buttons & 1) || row.scrollWidth <= row.clientWidth + 1) return;
    const dx = e.clientX - dragStartX;
    if (!dragging && Math.abs(dx) > 4) {
      dragging = true;
      suppressClick = true;
      row.classList.add("is-dragging");
      row.setPointerCapture?.(e.pointerId);
    }
    if (dragging) row.scrollLeft = dragStartLeft - dx;
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    row.classList.remove("is-dragging");
    setTimeout(() => {
      suppressClick = false;
    }, 0);
  };
  row.addEventListener("pointerup", endDrag);
  row.addEventListener("pointercancel", endDrag);
  row.addEventListener(
    "click",
    (e) => {
      if (suppressClick) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  return row;
}

/** Wraps a dock body child in .dock-pane with auto-hiding left/right scroll buttons when overflowing. */
function wrapDockPane(content, entering = false) {
  const pane = h("div", { class: "dock-pane" + (entering ? " is-entering" : "") }, content);
  const row = content?.classList?.contains("dock-scroll-row") ? content : content?.querySelector?.(".dock-scroll-row");
  if (!row) return pane;
  const step = () => Math.max(140, Math.round(row.clientWidth * 0.65));
  const leftBtn = h(
    "button",
    {
      class: "dock-scroll-btn left",
      type: "button",
      tabindex: "-1",
      "aria-hidden": "true",
      hidden: true,
      onclick: () => row.scrollBy({ left: -step(), behavior: "smooth" }),
    },
    chevronLeftIcon(),
  );
  const rightBtn = h(
    "button",
    {
      class: "dock-scroll-btn right",
      type: "button",
      tabindex: "-1",
      "aria-hidden": "true",
      hidden: true,
      onclick: () => row.scrollBy({ left: step(), behavior: "smooth" }),
    },
    chevronRightIcon(),
  );
  const sync = () => {
    const overflow = row.scrollWidth > row.clientWidth + 2;
    leftBtn.hidden = !overflow || row.scrollLeft <= 2;
    rightBtn.hidden = !overflow || row.scrollLeft + row.clientWidth >= row.scrollWidth - 2;
  };
  pane.addEventListener(
    "wheel",
    (e) => {
      if (e.target === row || row.contains(e.target)) return;
      if (row.scrollWidth <= row.clientWidth + 1) return;
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? row.clientWidth : 1;
      const dy = e.deltaY * scale;
      if (dy !== 0) {
        e.preventDefault();
        row.scrollLeft += dy;
      }
    },
    { passive: false },
  );
  row.addEventListener("scroll", sync, { passive: true });
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(sync);
    ro.observe(pane);
    ro.observe(row);
  }
  requestAnimationFrame(sync);
  pane.append(leftBtn, rightBtn);
  return pane;
}

/** Attaches HTML5 file drag-and-drop onto an element for quick model/sprite importing. */
function bindFileDropZone(el, onDropFiles) {
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer?.types && [...e.dataTransfer.types].includes("Files");
  el.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    el.classList.add("is-dragover");
  });
  el.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  el.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) el.classList.remove("is-dragover");
  });
  el.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    el.classList.remove("is-dragover");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) await onDropFiles(files);
  });
}

const state = {
  file: undefined, // the characters.json object, as read
  error: "",
  selected: undefined,
  found: [],
  voices: [],
  bgs: [],
  featured: [],
  themeCss: "",
  theme: defaultDialogueTheme(),
  ownWriteAt: 0,
  bgMode: "soft", // soft | grid | dark
  stageBg: "",
  showDialogue: false,
  previewTab: "expr", // expr | toggles | act | gaze | mouth
  actGroup: "all",
  dockOpen: true,
  castCollapsed: false,
  openPanels: { framing: true, effects: true, voice: false, tuning: false, dialogueTheme: false },
};

const isHtmlModel = (m) => Boolean(m && /\.html?$/i.test(m));
const HTML_L2D_EMBED_HEAD = `<style>html,body{margin:0!important;padding:0!important;background:transparent!important;overflow:hidden!important}.top-bar,.side-panel,.stage-hint,.stage-glow,.stage-tint,.loading-overlay,#overlay-canvas,#bg,#toolbar,#info,#hud,#controls,.toolbar,.hud{display:none!important}.app-shell,.workspace,.stage-container{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;background:transparent!important;border:0!important;box-shadow:none!important}canvas#gl-canvas{display:block!important;width:100vw!important;height:100vh!important;background:transparent!important}</style><script>addEventListener("message",function(e){var d=e.data;if(!d||d.galL2d!==1)return;var api=window.L2D;if(api&&typeof api[d.method]==="function")try{api[d.method].apply(api,d.args||[]);}catch(_){}});</script>`;

// ---------------------------------------------------------------------------
// Icons

function svgIcon(inner, size = 14) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.875");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = inner;
  return svg;
}

const personIcon = () =>
  svgIcon(
    '<circle cx="12" cy="6" r="4"/><path d="M20 17.5C20 19.9853 20 22 12 22C4 22 4 19.9853 4 17.5C4 15.0147 7.58172 13 12 13C16.4183 13 20 15.0147 20 17.5Z"/>',
    16,
  );

const speakerIcon = () =>
  svgIcon(
    '<path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a8.5 8.5 0 0 1 0 12"/>',
    13,
  );

const resetIcon = () =>
  svgIcon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>', 13);

const actionIcons = {
  nod: () => svgIcon('<path d="M12 5v14"/><path d="M8.5 8.5L12 5l3.5 3.5"/><path d="M8.5 15.5L12 19l3.5-3.5"/>', 13),
  shake: () => svgIcon('<path d="M5 12h14"/><path d="M8.5 8.5L5 12l3.5 3.5"/><path d="M15.5 8.5L19 12l-3.5 3.5"/>', 13),
  tilt: () => svgIcon('<path d="M20 11a8 8 0 0 0-14-5"/><polyline points="6 2 6 7 11 7"/><circle cx="12" cy="14" r="2"/>', 13),
  hop: () => svgIcon('<path d="M12 18V7"/><path d="M7.5 11.5L12 7l4.5 4.5"/><path d="M7 20h10"/>', 13),
  shy: () => svgIcon('<path d="M12 20s-6.5-4.35-8.5-8.2A4.8 4.8 0 0 1 12 6.8a4.8 4.8 0 0 1 8.5 5C18.5 15.65 12 20 12 20z"/>', 12),
};

const trashIcon = () =>
  svgIcon(
    '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
    13,
  );

const headIcon = () =>
  svgIcon('<circle cx="12" cy="10" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/><rect x="3" y="3" width="18" height="18" rx="4"/>', 13);

const pauseIcon = () =>
  svgIcon('<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>', 13);

const playIcon = () => svgIcon('<polygon points="6 4 20 12 6 20 6 4"/>', 13);

const eyeIcon = () =>
  svgIcon('<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/>', 13);

const cameraIcon = () =>
  svgIcon('<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>', 13);

const sendChatIcon = () =>
  svgIcon('<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>', 13);

const swapIcon = () =>
  svgIcon('<path d="M16 3l4 4-4 4"/><path d="M20 7H4"/><path d="M8 21l-4-4 4-4"/><path d="M4 17h16"/>', 13);

const uploadIcon = () =>
  svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>', 13);

const chevronDownIcon = () => svgIcon('<polyline points="6 9 12 15 18 9"/>', 13);
const chevronUpIcon = () => svgIcon('<polyline points="18 15 12 9 6 15"/>', 13);
const chevronLeftIcon = () => svgIcon('<polyline points="15 18 9 12 15 6"/>', 13);
const chevronRightIcon = () => svgIcon('<polyline points="9 18 15 12 9 6"/>', 13);
const moonIcon = () => svgIcon('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>', 12);
const sunSmallIcon = () =>
  svgIcon(
    '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/>',
    10,
  );
const sunsetSmallIcon = () =>
  svgIcon('<path d="M17 18a5 5 0 0 0-10 0"/><line x1="12" y1="9" x2="12" y2="2"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/>', 10);
const moonSmallIcon = () => svgIcon('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>', 10);
const dialogueIcon = () => svgIcon('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>', 13);
const gridIcon = () =>
  svgIcon('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>', 12);

const imageIcon = () => svgIcon('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>', 13);
const starIcon = () => svgIcon('<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>', 12);
const closeSmallIcon = () => svgIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', 12);

// ---------------------------------------------------------------------------
// Files

async function read() {
  try {
    state.file = JSON.parse(await host.files.text(CHARACTERS));
    if (!Array.isArray(state.file.characters)) state.file.characters = [];
    state.error = "";
  } catch (error) {
    state.file = undefined;
    state.error = /not found|ENOENT|no such/i.test(String(error?.message)) ? t.noFile : t.readFailed(error?.message ?? String(error));
  }
  const listed = new Set((state.file?.characters ?? []).map((c) => c.model).filter(Boolean));
  try {
    const entries = await host.files.list("characters");
    state.found = entries
      .map((e) => (typeof e === "string" ? e : e.path ?? e.name))
      .filter((p) => /\.(livliv|html?)$/i.test(p))
      .map((p) => (p.startsWith("characters/") ? p : `characters/${p}`))
      .filter((p) => !listed.has(p));
  } catch {
    state.found = [];
  }
  try {
    const entries = await host.files.list("assets/voice");
    state.voices = entries
      .map((e) => (typeof e === "string" ? e : e.path ?? e.name))
      .filter((p) => /\.(mp3|wav|ogg|m4a)$/i.test(p))
      .map((p) => (p.startsWith("assets/voice/") ? p : `assets/voice/${p}`))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    state.voices = [];
  }
  try {
    const entries = await host.files.list("assets/bg");
    state.bgs = entries
      .map((e) => (typeof e === "string" ? e : e.path ?? e.name))
      .filter((p) => /\.(webp|png|jpe?g)$/i.test(p))
      .map((p) => (p.startsWith("assets/bg/") ? p : `assets/bg/${p}`))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    state.bgs = [];
  }
  if (state.stageBg && !state.bgs.includes(state.stageBg)) state.stageBg = "";
  try {
    state.themeCss = await host.files.text(THEME_FILE);
    state.theme = parseThemeCss(state.themeCss);
  } catch {
    state.themeCss = "";
    state.theme = defaultDialogueTheme();
  }
  const chars = state.file?.characters ?? [];
  if (!chars.some((c) => c.name === state.selected)) state.selected = chars[0]?.name;
}

function hexToRgb(hex) {
  const clean = String(hex || "").replace(/^#/, "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return [255, 248, 251];
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function rgbToHex(r, g, b) {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, "0"))
      .join("")
  );
}

function extractColorAndAlpha(cssValue, fallbackHex, fallbackAlpha = 1) {
  const s = String(cssValue || "");
  const rgbMatch = s.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)/i);
  if (rgbMatch) {
    let alpha = fallbackAlpha;
    if (rgbMatch[4] !== undefined) {
      alpha = rgbMatch[4].endsWith("%") ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
    }
    return {
      hex: rgbToHex(rgbMatch[1], rgbMatch[2], rgbMatch[3]),
      alpha: Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : fallbackAlpha)),
    };
  }
  const hexMatch = s.match(/#([0-9a-f]{6}|[0-9a-f]{3})\b/i);
  if (hexMatch) {
    const raw = hexMatch[1];
    const hex = "#" + (raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw.toLowerCase());
    return { hex, alpha: fallbackAlpha };
  }
  return { hex: fallbackHex, alpha: fallbackAlpha };
}

function parsePx(cssValue, fallback, min, max) {
  const m = String(cssValue || "").match(/(-?\d+(?:\.\d+)?)px/i);
  if (!m) return fallback;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function parseThemeCss(css) {
  const out = defaultDialogueTheme();
  const rootMatch = String(css || "").match(/:root\s*\{([\s\S]*?)\}/);
  if (!rootMatch) return out;
  const vars = {};
  const re = /(--gal-[a-z-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(rootMatch[1]))) vars[m[1].trim()] = m[2].trim();
  if (vars["--gal-box-bg"]) {
    const { hex, alpha } = extractColorAndAlpha(vars["--gal-box-bg"], out.bgColor, out.bgOpacity);
    out.bgColor = hex;
    out.bgOpacity = Math.round(alpha * 100) / 100;
  }
  if (vars["--gal-box-border"]) {
    const { hex } = extractColorAndAlpha(vars["--gal-box-border"], out.borderColor, 0.85);
    out.borderColor = hex;
  }
  if (vars["--gal-text"]) {
    const { hex } = extractColorAndAlpha(vars["--gal-text"], out.textColor, 1);
    out.textColor = hex;
  }
  if (vars["--gal-name-text"]) {
    const { hex } = extractColorAndAlpha(vars["--gal-name-text"], out.nameText, 1);
    out.nameText = hex;
  }
  if (vars["--gal-box-shadow"]) out.shadow = vars["--gal-box-shadow"];
  if (vars["--gal-text-shadow"]) out.textShadow = vars["--gal-text-shadow"];
  if (vars["--gal-blur"]) out.blur = parsePx(vars["--gal-blur"], out.blur, 0, 28);
  if (vars["--gal-radius"]) out.radius = parsePx(vars["--gal-radius"], out.radius, 0, 40);
  if (vars["--gal-text-size"]) out.textSize = parsePx(vars["--gal-text-size"], out.textSize, 28, 52);
  if (vars["--gal-box-height"]) out.height = parsePx(vars["--gal-box-height"], out.height, 200, 380);
  return out;
}

function themeCssVars(theme) {
  const [br, bg, bb] = hexToRgb(theme.bgColor);
  const alpha = Math.max(0.15, Math.min(1, Number(theme.bgOpacity) || 0.86));
  const [er, eg, eb] = hexToRgb(theme.borderColor);
  const boxBg = `rgb(${br} ${bg} ${bb} / ${alpha.toFixed(2)})`;
  const boxBorder = `2px solid rgb(${er} ${eg} ${eb} / 0.72)`;
  return {
    "--gal-text": theme.textColor,
    "--gal-name-text": theme.nameText || "#ffffff",
    "--gal-box-bg": boxBg,
    "--gal-box-border": boxBorder,
    "--gal-box-shadow": theme.shadow || "0 18px 50px rgb(0 0 0 / 0.28)",
    "--gal-blur": `${Math.round(theme.blur)}px`,
    "--gal-radius": `${Math.round(theme.radius)}px`,
    "--gal-box-height": `${Math.round(theme.height)}px`,
    "--gal-text-size": `${Math.round(theme.textSize)}px`,
    "--gal-text-shadow": theme.textShadow || "none",
  };
}

function updateThemeCssContent(existing, theme) {
  const vars = themeCssVars(theme);
  const src = String(existing || "").trim();
  if (!src || !/:root\s*\{[\s\S]*?\}/.test(src)) {
    const lines = Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`);
    return `/* The look of the game: change these to restyle the text box, choices, menus and title. */\n:root {\n${lines.join("\n")}\n}\n`;
  }
  return (
    src.replace(/:root\s*\{([\s\S]*?)\}/, (_, body) => {
      let nextBody = body;
      for (const [k, v] of Object.entries(vars)) {
        const re = new RegExp(`(${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*)([^;]+)(;)`);
        if (re.test(nextBody)) {
          nextBody = nextBody.replace(re, `$1${v}$3`);
        } else {
          nextBody = `${nextBody.replace(/\s*$/, "")}\n  ${k}: ${v};\n`;
        }
      }
      return `:root {${nextBody}}`;
    }) + "\n"
  );
}

async function writeThemeCss(theme) {
  state.theme = { ...theme };
  const next = updateThemeCssContent(state.themeCss, state.theme);
  if (next === state.themeCss) return;
  state.themeCss = next;
  state.ownWriteAt = Date.now();
  await host.files.write(THEME_FILE, next);
}

function applyDialogueThemeToBox(box, theme) {
  if (!box) return;
  const vars = themeCssVars(theme);
  const scale = 0.38;
  box.style.setProperty("--dlg-bg", vars["--gal-box-bg"]);
  box.style.setProperty("--dlg-border", vars["--gal-box-border"]);
  box.style.setProperty("--dlg-shadow", vars["--gal-box-shadow"]);
  box.style.setProperty("--dlg-blur", `${Math.round(theme.blur * 0.85)}px`);
  box.style.setProperty("--dlg-radius", `${Math.max(4, Math.round(theme.radius * 0.55))}px`);
  box.style.setProperty("--dlg-min-h", `${Math.max(76, Math.round(theme.height * scale))}px`);
  box.style.setProperty("--dlg-text", vars["--gal-text"]);
  box.style.setProperty("--dlg-name-text", vars["--gal-name-text"]);
  box.style.setProperty("--dlg-text-size", `${Math.max(11.5, Math.round(theme.textSize * 0.36 * 10) / 10)}px`);
  box.style.setProperty("--dlg-text-shadow", vars["--gal-text-shadow"]);
}

function syncStageDialogueTheme(stage) {
  const box = stage?.querySelector(".stage-dialogue-box");
  if (box) applyDialogueThemeToBox(box, state.theme);
}

async function writeCast() {
  state.ownWriteAt = Date.now();
  await host.files.write(CHARACTERS, `${JSON.stringify(state.file, null, 2)}\n`);
}

/** `name`, or name2, name3… when another character has it already. */
function uniqueName(name) {
  const taken = new Set((state.file?.characters ?? []).map((c) => c.name));
  let n = 2;
  let out = name;
  while (taken.has(out)) out = `${name}${n++}`;
  return out;
}

/** A model file in characters/ no other character uses: characters/sena.livliv, sena2.livliv… */
function modelPath(base, ext = "livliv") {
  const clean = String(base || "character").replace(/[^a-zA-Z0-9_-]/g, "") || "character";
  const safeExt = String(ext || "livliv").replace(/^\./, "").toLowerCase() || "livliv";
  const taken = new Set([...(state.file?.characters ?? []).map((c) => c.model), ...state.found]);
  let n = 2;
  let path = `characters/${clean}.${safeExt}`;
  while (taken.has(path)) path = `characters/${clean}${n++}.${safeExt}`;
  return path;
}

function nextColor() {
  const used = new Set((state.file?.characters ?? []).map((c) => c.color));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[(state.file?.characters?.length ?? 0) % COLORS.length];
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

function hasSprites(c) {
  return Boolean(!c?.model && Object.keys(spritesOf(c)).length);
}

const spriteUrls = new Map(); // image path -> Promise<object URL | undefined>
function spriteUrlFor(path) {
  if (!spriteUrls.has(path)) {
    spriteUrls.set(
      path,
      host.files
        .read(path)
        .then((blob) => URL.createObjectURL(blob))
        .catch(() => undefined),
    );
  }
  return spriteUrls.get(path);
}

const bgUrls = new Map(); // assets/bg/... -> Promise<object URL | undefined>
function bgUrlFor(path) {
  if (!bgUrls.has(path)) {
    bgUrls.set(
      path,
      host.files
        .read(path)
        .then((blob) => URL.createObjectURL(blob))
        .catch(() => undefined),
    );
  }
  return bgUrls.get(path);
}

function timeOfDayForBg(path) {
  const name = String(path || "").split("/").pop() || "";
  if (/night|midnight|晚|夜/i.test(name)) return 2;
  if (/dusk|sunset|evening|黄昏|傍晚|夕/i.test(name)) return 1;
  return 0;
}

function isAssetReferenced(path) {
  if (!path) return false;
  for (const ch of state.file?.characters ?? []) {
    if (ch.model === path) return true;
    if (Object.values(spritesOf(ch)).includes(path)) return true;
  }
  return false;
}

async function deleteUnreferencedAssets(paths) {
  for (const p of new Set(paths.filter(Boolean))) {
    if (p.startsWith("characters/") && !isAssetReferenced(p)) {
      await host.files.delete(p).catch(() => {});
      avatars.delete(p);
      spriteUrls.delete(p);
    }
  }
}

const SPRITE_KEY_PATTERNS = [
  ["default", /(?:^|[-_\s])(default|normal|neutral|base|idle|stand|默认|普通|立绘)$/i],
  ["smile", /(?:^|[-_\s])(smile|happy|joy|grin|笑|微笑|开心|高兴)$/i],
  ["shy", /(?:^|[-_\s])(shy|blush|embarrassed|害羞|脸红|羞)$/i],
  ["angry", /(?:^|[-_\s])(angry|mad|rage|furious|生气|愤怒|怒)$/i],
  ["sad", /(?:^|[-_\s])(sad|cry|crying|tear|depressed|难过|伤心|哭|悲伤)$/i],
  ["surprised", /(?:^|[-_\s])(surprised|surprise|shock|shocked|惊讶|吃惊|惊)$/i],
  ["laugh", /(?:^|[-_\s])(laugh|laughing|lol|大笑|哈哈)$/i],
  ["smirk", /(?:^|[-_\s])(smirk|evil|grin|坏笑|得意|邪笑)$/i],
  ["puffed", /(?:^|[-_\s])(puffed|pout|鼓脸|嘟嘴|气鼓鼓)$/i],
  ["tongue_out", /(?:^|[-_\s])(tongue|tongue_out|blep|吐舌|调皮)$/i],
  ["starry_eyes", /(?:^|[-_\s])(starry|starry_eyes|sparkle|星星眼|闪亮)$/i],
  ["raised_brow", /(?:^|[-_\s])(raised_brow|brow|doubt|suspicious|挑眉|怀疑)$/i],
];

function sanitizeExprKey(raw) {
  return String(raw || "")
    .trim()
    .replace(/[\s:[\]@#?"=,;{}()]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
}

function inferSpriteKey(filename, usedKeys) {
  const stem = String(filename || "").replace(/\.[^.]+$/, "").trim();
  let key = "";
  for (const [stdKey, re] of SPRITE_KEY_PATTERNS) {
    if (re.test(stem)) {
      key = stdKey;
      break;
    }
  }
  if (!key) {
    const parts = stem.split(/[-_\s]+/).filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : "";
    if (!usedKeys.has("default")) key = "default";
    else key = sanitizeExprKey(tail || stem) || "expr";
  }
  if (!usedKeys.has(key)) return key;
  let n = 2;
  while (usedKeys.has(`${key}${n}`)) n++;
  return `${key}${n}`;
}

function spriteFilePath(charName, key, ext) {
  const cleanChar = String(charName || "char").replace(/[^a-zA-Z0-9_-]/g, "") || "char";
  const cleanKey = String(key || "default").replace(/[^a-zA-Z0-9_-]/g, "") || "img";
  const taken = new Set();
  for (const ch of state.file?.characters ?? []) {
    for (const p of Object.values(spritesOf(ch))) taken.add(p);
  }
  let n = 2;
  let path = `characters/sprites/${cleanChar}_${cleanKey}.${ext}`;
  while (taken.has(path)) path = `characters/sprites/${cleanChar}_${cleanKey}${n++}.${ext}`;
  return path;
}

async function addCharacter({ name: wanted, model, blob, file, ext = "livliv", color, persona, ttsVoice, ttsPitch, ttsRate, live2d }) {
  if (!state.file) state.file = { characters: [] };
  const name = uniqueName(wanted);
  let path = model;
  if (blob) {
    path = modelPath(file, ext);
    state.ownWriteAt = Date.now();
    await host.files.write(path, blob);
  }
  const entry = { name, color: color || nextColor(), persona: persona || "" };
  if (path) entry.model = path;
  if (ttsVoice) entry.ttsVoice = ttsVoice;
  if (Number.isFinite(Number(ttsPitch))) entry.ttsPitch = Number(ttsPitch);
  if (Number.isFinite(Number(ttsRate))) entry.ttsRate = Number(ttsRate);
  if (live2d && typeof live2d === "object") entry.live2d = structuredClone(live2d);
  state.file.characters.push(entry);
  await writeCast();
  state.selected = name;
  await read();
  render();
  host.request("ui.toast", { message: t.added(name), tone: "success" }).catch(() => {});
}

async function addStaticCharacter(files, preferredName = "") {
  const list = [...files].filter((f) => /\.(png|webp|jpg|jpeg)$/i.test(f.name));
  if (!list.length) return;
  if (!state.file) state.file = { characters: [] };
  const firstStem = list[0].name.replace(/\.[^.]+$/, "");
  const baseName = preferredName || firstStem.split(/[-_\s]+/)[0] || t.newTextCharName;
  const name = uniqueName(sanitizeExprKey(baseName) || t.newTextCharName);
  const sprites = {};
  const usedKeys = new Set();
  for (const file of list) {
    const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "png").toLowerCase();
    const key = inferSpriteKey(file.name, usedKeys);
    usedKeys.add(key);
    const path = spriteFilePath(name, key, ext);
    state.ownWriteAt = Date.now();
    await host.files.write(path, file);
    spriteUrls.delete(path);
    sprites[key] = path;
  }
  if (!sprites.default) {
    const [firstKey, firstPath] = Object.entries(sprites)[0];
    delete sprites[firstKey];
    sprites.default = firstPath;
  }
  state.file.characters.push({ name, color: nextColor(), persona: "", sprites });
  await writeCast();
  state.selected = name;
  pose.expr = null;
  await read();
  render();
  host.request("ui.toast", { message: t.added(name), tone: "success" }).catch(() => {});
}

async function importSpritesFor(c, files) {
  const list = [...files].filter((f) => /\.(png|webp|jpg|jpeg)$/i.test(f.name));
  if (!list.length) {
    host.request("ui.toast", { message: t.unsupportedImportFile, tone: "warning" }).catch(() => {});
    return;
  }
  const live = state.file?.characters.find((x) => x.name === c.name);
  if (!live) return;
  const oldModel = live.model;
  const sprites = spritesOf(live);
  const usedKeys = new Set(Object.keys(sprites));
  for (const file of list) {
    const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "png").toLowerCase();
    const key = inferSpriteKey(file.name, usedKeys);
    usedKeys.add(key);
    const path = spriteFilePath(live.name, key, ext);
    state.ownWriteAt = Date.now();
    await host.files.write(path, file);
    spriteUrls.delete(path);
    sprites[key] = path;
  }
  if (!sprites.default) {
    const [firstKey, firstPath] = Object.entries(sprites)[0];
    delete sprites[firstKey];
    sprites.default = firstPath;
  }
  delete live.model;
  delete live.sprite;
  delete c.model;
  delete c.sprite;
  live.sprites = sprites;
  c.sprites = sprites;
  await writeCast();
  if (oldModel) {
    await deleteUnreferencedAssets([oldModel]);
    loaded = { model: undefined };
  }
  pose.expr = null;
  await read();
  render();
  host.request("ui.toast", { message: t.spriteAdded(list.length), tone: "success" }).catch(() => {});
}

async function replaceModel(c, { blob, file, ext = "livliv", live2d }) {
  const live = state.file?.characters.find((x) => x.name === c.name);
  if (!live) return;
  const oldAssets = [live.model, ...Object.values(spritesOf(live))];
  const newPath = modelPath(file, ext);
  state.ownWriteAt = Date.now();
  await host.files.write(newPath, blob);
  live.model = newPath;
  c.model = newPath;
  if (live2d && typeof live2d === "object") {
    live.live2d = structuredClone(live2d);
    c.live2d = structuredClone(live2d);
  } else if (ext !== "html") {
    delete live.live2d;
    delete c.live2d;
  }
  delete live.sprite;
  delete live.sprites;
  delete c.sprite;
  delete c.sprites;
  await writeCast();
  await deleteUnreferencedAssets(oldAssets.filter((p) => p !== newPath));
  avatars.delete(newPath);
  loaded = { model: undefined };
  await read();
  render();
  host.request("ui.toast", { message: t.modelUpdated(c.name), tone: "success" }).catch(() => {});
}

async function detachModel(c) {
  const ok = await host
    .request("ui.confirm", {
      title: t.detachModelTitle(c.name),
      message: t.detachModelMessage,
      confirmLabel: t.detachModel,
    })
    .catch(() => false);
  if (!ok) return;
  const live = state.file?.characters.find((x) => x.name === c.name);
  if (!live) return;
  const oldAssets = [live.model, ...Object.values(spritesOf(live))];
  delete live.model;
  delete live.sprite;
  delete live.sprites;
  delete c.model;
  delete c.sprite;
  delete c.sprites;
  await writeCast();
  await deleteUnreferencedAssets(oldAssets);
  loaded = { model: undefined };
  pose.expr = null;
  await read();
  render();
}

async function compileLayeredToLivliv(file, base, { silent = false } = {}) {
  if (!silent) {
    host.request("ui.toast", { message: t.importingLayered(file.name), tone: "success" }).catch(() => {});
  }
  const { importModel, packLivLiv } = await import("./vendor/livliv-player/import.js");
  const imported = await importModel(file, { name: base });
  return packLivLiv(imported);
}

/**
 * Unified local file importer for .livliv packages, layered .psd/.k2d/.mbtk/.zip models,
 * ZIP sprite packs (such as foxy.zip containing expression PNGs), and loose PNG/WebP/JPG sprites.
 */
async function handleImportedFiles(rawFiles, { mode = "add", target, allowImages = true } = {}) {
  const files = [...(rawFiles ?? [])];
  if (!files.length) return;

  const htmlModel = files.find((f) => /\.html?$/i.test(f.name));
  if (htmlModel) {
    const text = await htmlModel.text().catch(() => "");
    if (!/gl-canvas|window\.L2D|L2D_CONFIG/i.test(text)) {
      host.request("ui.toast", { message: t.unsupportedImportFile, tone: "warning" }).catch(() => {});
      return;
    }
    const base = htmlModel.name.replace(/\.html?$/i, "") || "character";
    const displayName = base.replace(/_live2d$/i, "") || base;
    if (mode === "replace" && target) await replaceModel(target, { blob: htmlModel, file: base, ext: "html" });
    else await addCharacter({ name: sanitizeExprKey(displayName) || base, blob: htmlModel, file: base, ext: "html" });
    return;
  }

  const livliv = files.find((f) => /\.livliv$/i.test(f.name));
  if (livliv) {
    const base = livliv.name.replace(/\.livliv$/i, "") || "character";
    let displayName = base;
    try {
      const meta = await readModelJson(livliv);
      if (meta?.meta?.name || meta?.name) displayName = meta.meta?.name || meta.name;
    } catch {}
    if (mode === "replace" && target) await replaceModel(target, { blob: livliv, file: base });
    else await addCharacter({ name: sanitizeExprKey(displayName) || base, blob: livliv, file: base });
    return;
  }

  const zipFile = files.find((f) => /\.zip$/i.test(f.name));
  if (zipFile) {
    const base = zipFile.name.replace(/\.zip$/i, "") || "character";
    const nestedLivliv = (await extractZipFiles(zipFile, (name) => /\.livliv$/i.test(name)).catch(() => []))[0];
    if (nestedLivliv) {
      await handleImportedFiles([nestedLivliv], { mode, target, allowImages });
      return;
    }
    const modelJson = await readModelJson(zipFile).catch(() => undefined);
    if (modelJson?.layers) {
      if (mode === "replace" && target) await replaceModel(target, { blob: zipFile, file: base });
      else await addCharacter({ name: sanitizeExprKey(modelJson.meta?.name || modelJson.name || base) || base, blob: zipFile, file: base });
      return;
    }
    try {
      const packed = await compileLayeredToLivliv(zipFile, base, { silent: true });
      if (mode === "replace" && target) await replaceModel(target, { blob: packed, file: base });
      else await addCharacter({ name: sanitizeExprKey(base) || "character", blob: packed, file: base });
      return;
    } catch (layeredError) {
      const zipSprites = await extractZipFiles(zipFile, (name) => /\.(png|webp|jpg|jpeg)$/i.test(name)).catch(() => []);
      if (zipSprites.length) {
        if (mode === "replace" && target) await importSpritesFor(target, zipSprites);
        else await addStaticCharacter(zipSprites, base);
        return;
      }
      host.request("ui.toast", { message: t.importLayeredFailed(layeredError?.message ?? String(layeredError)), tone: "warning" }).catch(() => {});
      return;
    }
  }

  const layered = files.find((f) => /\.(psd|k2d|mbtk)$/i.test(f.name));
  if (layered) {
    const base = layered.name.replace(/\.(psd|k2d|mbtk)$/i, "") || "character";
    try {
      const packed = await compileLayeredToLivliv(layered, base);
      if (mode === "replace" && target) await replaceModel(target, { blob: packed, file: base });
      else await addCharacter({ name: sanitizeExprKey(base) || "character", blob: packed, file: base });
    } catch (error) {
      host.request("ui.toast", { message: t.importLayeredFailed(error?.message ?? String(error)), tone: "warning" }).catch(() => {});
    }
    return;
  }

  const imgs = files.filter((f) => /\.(png|webp|jpg|jpeg)$/i.test(f.name));
  if (imgs.length && allowImages) {
    if (mode === "replace" && target) await importSpritesFor(target, imgs);
    else await addStaticCharacter(imgs);
    return;
  }

  host.request("ui.toast", { message: t.unsupportedImportFile, tone: "warning" }).catch(() => {});
}

function voicePath(base, ext) {
  const clean = String(base || "voice").replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "voice";
  const taken = new Set(state.voices);
  let n = 2;
  let path = `assets/voice/${clean}.${ext}`;
  while (taken.has(path)) path = `assets/voice/${clean}${n++}.${ext}`;
  return path;
}

async function importVoiceFile(file) {
  if (!file) return;
  const match = file.name.match(/^(.*)\.([a-z0-9]+)$/i);
  const base = match?.[1] || "voice";
  const ext = (match?.[2] || "mp3").toLowerCase();
  if (!/^(mp3|wav|ogg|m4a)$/i.test(ext)) {
    host.request("ui.toast", { message: t.unsupportedImportFile, tone: "warning" }).catch(() => {});
    return;
  }
  const path = voicePath(base, ext);
  state.ownWriteAt = Date.now();
  await host.files.write(path, file);
  voiceUrls.delete(path);
  await read();
  render();
  host.request("ui.toast", { message: t.voiceImported(path.split("/").pop()), tone: "success" }).catch(() => {});
}

async function removeCharacter(c) {
  const ok = await host.request("ui.confirm", { title: t.removeTitle(c.name), message: t.removeMessage, confirmLabel: t.remove }).catch(() => false);
  if (!ok) return;
  const oldAssets = [c.model, ...Object.values(spritesOf(c))];
  state.file.characters = state.file.characters.filter((x) => x.name !== c.name);
  await writeCast();
  await deleteUnreferencedAssets(oldAssets);
  state.selected = undefined;
  await read();
  render();
}

/**
 * Renames a character in the story files first, then in characters.json, so
 * the script never names someone who isn't there. Story files that can't be
 * read stay as they are.
 */
async function renameCharacter(live, name) {
  const names = new Set(state.file.characters.map((x) => x.name));
  let files = ["story/main.gal"];
  try {
    files = JSON.parse(await host.files.text("game.json")).story ?? files;
  } catch {}
  for (const file of files) {
    let text;
    try {
      text = await host.files.text(file);
    } catch {
      continue;
    }
    const next = renameIn(text, live.name, name, names);
    if (next !== text) {
      state.ownWriteAt = Date.now();
      await host.files.write(file, next);
    }
  }
  live.name = name;
  await writeCast();
}

// ---------------------------------------------------------------------------
// Portraits for the list, read from each package once.

const avatars = new Map(); // model path → Promise<object URL | undefined>
const HTML_PRESET_THUMBS = { fox_v3: "fox_v3", koharu: "koharu", mameta: "mameta", haku: "haku", osuzu: "osuzu" };

function avatarFor(model) {
  if (isHtmlModel(model)) {
    const raw = String(model).split("/").pop().replace(/\.html?$/i, "").replace(/_live2d\d*$/i, "");
    const match =
      HTML_PRESET_THUMBS[raw] ??
      Object.keys(HTML_PRESET_THUMBS).find((k) => raw.startsWith(k)) ??
      HTML_PRESET_THUMBS[raw.replace(/\d+$/, "")];
    return Promise.resolve(match ? new URL(`../assets/characters/${match}.webp`, import.meta.url).href : undefined);
  }
  if (!avatars.has(model)) {
    avatars.set(
      model,
      host.files
        .read(model)
        .then(readAvatar)
        .catch(() => undefined),
    );
  }
  return avatars.get(model);
}

// ---------------------------------------------------------------------------
// The live preview: one player, loaded with the selected character.

const stageCanvas = h("canvas", { class: "stage-canvas" });
const VOWEL_SHAPES = [0.65, 0.25, -0.45, 0.5, -0.6, 0.1, 0.72, -0.25];
let ttsTalkUntil = 0;
let ttsTalkPhase = 0;
let ttsTalkLevel = 0;
let ttsTalkVowel = 0;
let ttsTalkVowelTarget = 0;

let player;
let speech;
try {
  player = new Player(stageCanvas, { maxPixelRatio: 2, followPointer: false, lang: host.locale });
  speech = createSpeech(player);
  player.use({
    order: 11,
    update(frame) {
      if (speech.busy) {
        ttsTalkLevel = 0;
        return;
      }
      const dt = Math.min(0.1, frame.dt || 1 / 60);
      const active = performance.now() < ttsTalkUntil;
      let target = 0;
      if (active) {
        ttsTalkPhase += dt * 24;
        const s = Math.sin(ttsTalkPhase);
        const amp = 0.72 + 0.24 * Math.sin(ttsTalkPhase * 0.37);
        target = s > 0 ? Math.min(0.95, Math.max(0, Math.pow(s, 0.8) * amp)) : 0;
      } else {
        ttsTalkVowelTarget = 0;
      }
      ttsTalkLevel += (target - ttsTalkLevel) * Math.min(1, dt * (target > ttsTalkLevel ? 34 : 30));
      ttsTalkVowel += (ttsTalkVowelTarget - ttsTalkVowel) * Math.min(1, dt * 14);
      if (ttsTalkLevel > 0.01) {
        frame.params.mouthOpen = Math.max(frame.params.mouthOpen, ttsTalkLevel);
        frame.params.vowel = ttsTalkVowel;
      }
    },
  });
} catch {
  player = undefined;
}

const voiceUrls = new Map(); // assets/voice/... -> Promise<objectURL | undefined>
function voiceUrlFor(path) {
  if (!voiceUrls.has(path)) {
    voiceUrls.set(
      path,
      host.files
        .read(path)
        .then((blob) => URL.createObjectURL(blob))
        .catch(() => undefined),
    );
  }
  return voiceUrls.get(path);
}

const speechApi = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
let cachedSystemVoices = [];
let ttsAuditionToken = 0;
let ttsMouthTimer = 0;
let activeTtsBtn = null;

const FEMALE_VOICE_RE = /xiaoxiao|xiaoyi|huihui|yaoyao|tingting|meijia|sinji|yu-shu|lili|samantha|zira|aria|jenny|ava|allison|female/i;
const MALE_VOICE_RE = /yunxi|yunjian|yunyang|yunxia|kangkang|yating|daniel|alex|david|guy|mark|male/i;
const voiceListeners = new Set();

function refreshSystemVoices() {
  if (!speechApi) return [];
  cachedSystemVoices = speechApi.getVoices() ?? [];
  const listeners = Array.from(voiceListeners);
  for (const fn of listeners) fn();
  return cachedSystemVoices;
}
if (speechApi) {
  refreshSystemVoices();
  speechApi.addEventListener?.("voiceschanged", refreshSystemVoices);
}

function listSystemVoices() {
  const all = cachedSystemVoices.length ? cachedSystemVoices : refreshSystemVoices();
  const isZh = locale === "zh-CN";
  return [...all].sort((a, b) => {
    const aMatch = (a.lang || "").toLowerCase().startsWith(isZh ? "zh" : "en") ? 0 : 1;
    const bMatch = (b.lang || "").toLowerCase().startsWith(isZh ? "zh" : "en") ? 0 : 1;
    if (aMatch !== bMatch) return aMatch - bMatch;
    return (a.name || "").localeCompare(b.name || "");
  });
}

/** Clean up verbose Windows voice names (e.g. 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)'). */
function formatVoiceLabel(v) {
  const clean = String(v.name || "")
    .replace(/^Microsoft\s+/i, "")
    .replace(/\s+Online\s*\(Natural\)/i, "")
    .replace(/\s+-\s+.*$/, "")
    .trim();
  const tags = [v.localService === false ? t.ttsOnlineTag : "", v.lang].filter(Boolean).join(" · ");
  return tags ? `${clean || v.name} (${tags})` : clean || v.name;
}

function resolveSystemVoice(wanted) {
  const voices = listSystemVoices();
  if (!voices.length) return null;
  const isZh = locale === "zh-CN";
  const mandarin = isZh ? voices.filter((v) => /^zh[-_]cn/i.test(v.lang || "")) : [];
  const pool = mandarin.length ? mandarin : voices.filter((v) => (v.lang || "").toLowerCase().startsWith(isZh ? "zh" : "en"));
  const activePool = pool.length ? pool : voices;
  const w = String(wanted || "").trim();
  if (w) {
    const lower = w.toLowerCase();
    if (lower === "female" || lower === "male") {
      const re = lower === "female" ? FEMALE_VOICE_RE : MALE_VOICE_RE;
      const byGender = activePool.filter((v) => re.test(v.name || ""));
      if (byGender.length) {
        return byGender.find((v) => /natural|neural|enhanced|premium|online/i.test(v.name || "")) ?? byGender[0];
      }
    } else {
      const match =
        activePool.find((v) => v.name === w) ??
        activePool.find((v) => v.name.toLowerCase().includes(lower)) ??
        voices.find((v) => v.name.toLowerCase().includes(lower));
      if (match) return match;
    }
  }
  return activePool.find((v) => /xiaoxiao|yunxi|tingting|neural|natural|enhanced|premium|samantha/i.test(v.name || "")) ?? activePool[0];
}

function stopAllSpeech() {
  ttsAuditionToken++;
  clearInterval(ttsMouthTimer);
  ttsMouthTimer = 0;
  ttsTalkUntil = 0;
  activeStageL2d?.sendL2d("setMouthOpen", null);
  if (activeTtsBtn) {
    activeTtsBtn.classList.remove("playing");
    activeTtsBtn = null;
  }
  if (speechApi) {
    try {
      speechApi.cancel();
    } catch {}
  }
  speech?.stop();
}

function auditionTts(c, btn, { voiceName, pitch, rate, enabled } = {}) {
  const isEnabled = enabled !== undefined ? enabled : c.tts !== false;
  if (!speechApi || !isEnabled || !listSystemVoices().length) return;
  if (activeTtsBtn === btn && btn) {
    stopAllSpeech();
    return;
  }
  stopAllSpeech();
  const token = ++ttsAuditionToken;
  const utter = new SpeechSynthesisUtterance(t.ttsSampleLine(c.name));
  const wanted = voiceName !== undefined ? voiceName : c.ttsVoice;
  const matched = resolveSystemVoice(wanted);
  if (matched) utter.voice = matched;
  utter.lang = matched?.lang || (locale === "zh-CN" ? "zh-CN" : "en-US");
  const p = Number(pitch !== undefined ? pitch : c.ttsPitch ?? 1);
  const r = Number(rate !== undefined ? rate : c.ttsRate ?? 1);
  utter.pitch = Math.min(1.3, Math.max(0.75, Number.isFinite(p) ? p : 1));
  utter.rate = Math.min(1.45, Math.max(0.7, Number.isFinite(r) ? r : 1));
  if (btn) {
    activeTtsBtn = btn;
    btn.classList.add("playing");
  }
  const pulse = () => {
    if (token !== ttsAuditionToken) return;
    ttsTalkVowelTarget = VOWEL_SHAPES[Math.floor(Math.random() * VOWEL_SHAPES.length)];
    ttsTalkUntil = performance.now() + 260;
    activeStageL2d?.sendL2d("setMouthOpen", 0.35 + Math.random() * 0.55);
  };
  const done = () => {
    if (token !== ttsAuditionToken) return;
    clearInterval(ttsMouthTimer);
    ttsMouthTimer = 0;
    ttsTalkUntil = 0;
    activeStageL2d?.sendL2d("setMouthOpen", null);
    if (activeTtsBtn === btn) {
      btn?.classList.remove("playing");
      activeTtsBtn = null;
    }
  };
  utter.onstart = () => {
    if (token !== ttsAuditionToken) return;
    pulse();
    clearInterval(ttsMouthTimer);
    ttsMouthTimer = setInterval(pulse, 160);
  };
  utter.onboundary = pulse;
  utter.onend = done;
  utter.onerror = done;
  try {
    speechApi.speak(utter);
  } catch {
    done();
  }
}

// Clicking or dragging the character pinches soft cheeks (LivLiv 0.7+) or pokes swaying parts.
let activeTouchPointer = null;
stageCanvas.addEventListener("pointerdown", (event) => {
  if (!loaded.info || !player) return;
  const [x, y] = player.canvasToModel(event.offsetX, event.offsetY);
  if (typeof player.touch === "function" && player.touch("down", x, y)) {
    activeTouchPointer = event.pointerId;
    stageCanvas.setPointerCapture?.(event.pointerId);
    stageCanvas.style.cursor = "grabbing";
    return;
  }
  player.poke(x, y);
});
stageCanvas.addEventListener("pointermove", (event) => {
  if (activeTouchPointer !== event.pointerId || !loaded.info || !player) return;
  const [x, y] = player.canvasToModel(event.offsetX, event.offsetY);
  player.touch?.("move", x, y);
});
for (const [evName, phase] of [
  ["pointerup", "up"],
  ["pointercancel", "cancel"],
]) {
  stageCanvas.addEventListener(evName, (event) => {
    if (activeTouchPointer !== event.pointerId) return;
    activeTouchPointer = null;
    stageCanvas.style.cursor = "";
    if (!loaded.info || !player) return;
    const [x, y] = player.canvasToModel(event.offsetX, event.offsetY);
    player.touch?.(phase, x, y);
  });
}

/** What is loaded: the model's path, the player's info, and what model.json adds. */
let loaded = { model: undefined };
/** The preview's state, reset with each character. */
let pose = {
  expr: null,
  look: "player",
  doze: false,
  lastAct: null,
  fit: DEFAULT_FIT,
  strength: "strong",
  paused: false,
};
let closeSnapshotMenu = null;
let closeActPopover = null;

function applyLook(id) {
  if (!player) return;
  if (id === "follow") {
    player.followPointer = "page";
    player.lookAt(null);
    return;
  }
  player.followPointer = false;
  player.onLeave?.();
  const at = LOOKS[id];
  if (at) player.lookAt(...at);
  else player.lookAt(null);
}

function applyCharacterFraming(c) {
  if (!player) return;
  player.view.fit = c.fit ?? DEFAULT_FIT;
  player.view.zoom = Number.isFinite(Number(c.scale)) ? Number(c.scale) : DEFAULT_SCALE;
  player.view.y = Number.isFinite(Number(c.y)) ? Number(c.y) : DEFAULT_Y;
  player.view.head = false;
}

function baseTuningForExtra(extra = loaded.extra) {
  const out = { ...DEFAULT_TUNING, ...DEFAULT_EFFECTS, ...extra?.defaultTuning };
  if (extra?.legacyFaceCutout) {
    for (const k of LEGACY_FACE_SHADER_KEYS) out[k] = 0;
  }
  if (extra && !extra.hasEyeShine) out.eyeShine = 0;
  return out;
}

function sanitizeTuningForExtra(tuning, extra = loaded.extra) {
  const out = { ...baseTuningForExtra(extra), ...tuning };
  if (extra?.legacyFaceCutout) {
    for (const k of LEGACY_FACE_SHADER_KEYS) out[k] = 0;
  }
  if (extra && !extra.hasEyeShine) out.eyeShine = 0;
  return out;
}

function applyCharacterTuning(c, extra = loaded.extra) {
  if (!player) return;
  player.setTuning(sanitizeTuningForExtra(c.tuning, extra));
}

async function stripUnsupportedSavedEffects(c, extra) {
  if (!extra || !c?.tuning || typeof c.tuning !== "object") return;
  const blocked = [
    ...(extra.legacyFaceCutout ? LEGACY_FACE_SHADER_KEYS : []),
    ...(!extra.hasEyeShine ? ["eyeShine"] : []),
  ];
  if (!blocked.some((k) => k in c.tuning)) return;
  const live = state.file?.characters?.find((x) => x.name === c.name);
  const cleaned = { ...c.tuning };
  for (const k of blocked) delete cleaned[k];
  const next = Object.keys(cleaned).length ? cleaned : undefined;
  for (const target of [live, c].filter(Boolean)) {
    if (next) target.tuning = next;
    else delete target.tuning;
  }
  if (live) await writeCast().catch(() => {});
}

function applyCharacterToggles(c, info = loaded.info) {
  if (!player?.setToggles || !info?.toggles?.length) return;
  const defaults = Object.fromEntries(info.toggles.map((slot) => [slot.id, Boolean(slot.defaultOn)]));
  player.setToggles({ ...defaults, ...(c?.toggles && typeof c.toggles === "object" ? c.toggles : {}) });
}

function resetPose(c) {
  pose = {
    expr: null,
    look: "player",
    doze: false,
    lastAct: null,
    fit: c?.fit ?? DEFAULT_FIT,
    strength: "strong",
    paused: false,
  };
  stopAllSpeech();
  if (!player || !loaded.info) return;
  player.play();
  player.setExpression(null);
  player.setAway(false);
  applyLook("player");
  if (c) {
    applyCharacterFraming(c);
    applyCharacterToggles(c, loaded.info);
  }
}

const UI_PREFS_KEY = "characters_ui";

async function loadUiPrefs() {
  const saved = await host.store?.get(UI_PREFS_KEY).catch(() => null);
  if (!saved || typeof saved !== "object") return;
  if (saved.bgMode && saved.bgMode in t.bgModes) state.bgMode = saved.bgMode;
  if (typeof saved.dockOpen === "boolean") state.dockOpen = saved.dockOpen;
  if (typeof saved.castCollapsed === "boolean") state.castCollapsed = saved.castCollapsed;
}

function saveUiPrefs() {
  host.store
    ?.set(UI_PREFS_KEY, {
      bgMode: state.bgMode,
      dockOpen: state.dockOpen,
      castCollapsed: state.castCollapsed,
    })
    .catch(() => {});
}

function buildChatItem(c, imageUrl = "") {
  const parts = [`Character: ${c.name}`];
  if (c.model) parts.push(`model: ${c.model}`);
  if (state.selected === c.name && pose.expr) parts.push(`expr: ${pose.expr}`);
  if (state.selected === c.name && state.stageBg) parts.push(`bg: ${state.stageBg}`);
  const item = { name: c.name || "character", text: parts.join(" | ") };
  if (typeof imageUrl === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(imageUrl)) {
    item.imageUrl = imageUrl;
  }
  return item;
}

async function sendCharacterToChat(c) {
  let imageUrl = "";
  if (!isHtmlModel(c.model) && c.model && player && loaded.model === c.model && loaded.info) {
    try {
      imageUrl = player.snapshot();
    } catch {}
  }
  if (!imageUrl) {
    imageUrl = await captureThumbnailForLibrary(c).catch(() => "");
  }
  try {
    await host.attach(buildChatItem(c, imageUrl));
    host.request("ui.toast", { message: t.sentToChat(c.name), tone: "success" }).catch(() => {});
  } catch (error) {
    host.request("ui.toast", { message: t.sendToChatFailed(error?.message ?? String(error)), tone: "warning" }).catch(() => {});
  }
}

async function exportSnapshot(c, { head = false } = {}) {
  if (!player || !loaded.info) return;
  const prevHead = Boolean(player.view.head);
  if (head !== prevHead) player.view.head = head;
  const dataUrl = player.snapshot();
  if (head !== prevHead) {
    player.view.head = prevHead;
    player.resize?.();
  }
  const stem = `${c.name || "character"}${head ? "-head" : ""}`;
  try {
    await host.saveSnapshot(`${stem}.png`, dataUrl);
    host.request("ui.toast", { message: t.snapshotSaved(stem), tone: "success" }).catch(() => {});
  } catch (error) {
    host.request("ui.toast", { message: error?.message ?? String(error), tone: "warning" }).catch(() => {});
  }
}

function load(c) {
  if (loaded.model === c.model) return loaded.loading;
  const current = { model: c.model };
  loaded = current;
  pose = {
    expr: null,
    look: "player",
    doze: false,
    lastAct: null,
    fit: c.fit ?? DEFAULT_FIT,
    strength: "strong",
    paused: false,
  };
  stopAllSpeech();
  current.loading = (async () => {
    try {
      const blob = await host.files.read(c.model);
      const [info, json] = await Promise.all([player.load(blob), readModelJson(blob).catch(() => undefined)]);
      if (loaded !== current) return;
      const runtimeParts = Array.isArray(info.parts) ? [...new Set(info.parts.map((p) => p.kind).filter(Boolean))] : [];
      const parsedExtra = describeModel(json);
      current.extra = { ...parsedExtra, parts: runtimeParts.length ? runtimeParts : parsedExtra.parts };
      current.info = info;
      player.play();
      player.followPointer = false;
      player.onLeave?.();
      player.setAway(false);
      applyLook("player");
      applyCharacterFraming(c);
      applyCharacterTuning(c, current.extra);
      applyCharacterToggles(c, info);
      await stripUnsupportedSavedEffects(c, current.extra);
    } catch (error) {
      if (error?.name === "AbortError" || loaded !== current) return;
      current.error = error?.message ?? String(error);
    }
  })();
  return current.loading;
}

// ---------------------------------------------------------------------------
// Drawing

function render() {
  closeActPopover?.();
  closeSnapshotMenu?.();
  const chars = state.file?.characters ?? [];
  if (!chars.length) {
    host.state("No characters configured yet", { characters: [] });
    app.replaceChildren(
      h(
        "div",
        { class: "empty" },
        state.error && !state.file ? h("omg-banner", { tone: "warning" }, state.error) : undefined,
        h(
          "omg-empty",
          { heading: t.noCast, description: t.noCastHint },
          h("omg-button", { variant: "primary", onclick: () => openGallery({ mode: "add" }) }, t.add),
        ),
        foundRows(),
      ),
    );
    return;
  }
  const selected = chars.find((c) => c.name === state.selected) ?? chars[0];
  state.selected = selected.name;
  host.state(`Selected character "${selected.name}" (${chars.length} total)`, {
    selected: selected.name,
    model: selected.model ?? null,
    sprites: Object.keys(spritesOf(selected)),
    characters: chars.map((c) => c.name),
  });
  const panel = h("div", { class: "panel" + (state.castCollapsed ? " cast-collapsed" : "") });
  panel.append(castList(chars, selected, panel), ...detail(selected));
  app.replaceChildren(panel);
}

function castSubtext(c) {
  const firstLine = (c.persona ?? "").trim().split(/\r?\n/)[0] ?? "";
  if (firstLine) return firstLine;
  if (c.model) return t.liveRole;
  const spriteCount = Object.keys(spritesOf(c)).length;
  if (spriteCount) return t.staticRole(spriteCount);
  return t.textOnlyRole;
}

let castMenuEl = null;
function closeCastMenu() {
  if (!castMenuEl) return;
  castMenuEl.remove();
  castMenuEl = null;
}
addEventListener("pointerdown", (event) => {
  if (castMenuEl && !castMenuEl.contains(event.target)) closeCastMenu();
});
addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeCastMenu();
});
addEventListener("blur", closeCastMenu);

function openCastMenu(event, c) {
  event.preventDefault();
  closeCastMenu();
  const li = h("li", { role: "menuitem" }, t.sendToChat);
  li.onclick = () => {
    closeCastMenu();
    sendCharacterToChat(c);
  };
  const menu = h("ul", { class: "omg-menu cast-context-menu", role: "menu" }, li);
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.min(event.clientX, Math.max(8, innerWidth - rect.width - 8));
  const y = Math.min(event.clientY, Math.max(8, innerHeight - rect.height - 8));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  castMenuEl = menu;
}

function castList(chars, selected, panel) {
  const item = (c) => {
    const portrait = h("span", { class: "portrait", style: `--who:${c.color ?? "var(--color-text-tertiary)"}` }, personIcon());
    const loadPortrait = (url) => {
      if (!url) return;
      portrait.replaceChildren(h("img", { src: url, alt: "" }));
    };
    if (c.model) {
      avatarFor(c.model).then(loadPortrait);
    } else {
      const sprites = spritesOf(c);
      const thumbPath = sprites.default ?? Object.values(sprites)[0];
      if (thumbPath) spriteUrlFor(thumbPath).then(loadPortrait);
    }
    return h(
      "button",
      {
        class: "cast-item" + (c === selected ? " selected" : ""),
        type: "button",
        title: c.name,
        "aria-label": c.name,
        "aria-current": c === selected ? "true" : undefined,
        style: `--who:${c.color ?? "var(--color-text-tertiary)"}`,
        onclick: () => {
          state.selected = c.name;
          pose.expr = null;
          pose.lastAct = null;
          render();
        },
        oncontextmenu: (event) => openCastMenu(event, c),
      },
      portrait,
      h(
        "span",
        { class: "cast-meta" },
        h(
          "span",
          { class: "cast-title-row" },
          h("span", { class: "cast-name", title: c.name }, c.name),
          h("span", { class: "cast-dot", "aria-hidden": "true" }),
        ),
        h("span", { class: "cast-sub" }, castSubtext(c)),
      ),
    );
  };
  const toggleBtn = h(
    "button",
    {
      class: "cast-collapse-btn",
      type: "button",
      title: state.castCollapsed ? t.expandCast : t.collapseCast,
      "aria-label": state.castCollapsed ? t.expandCast : t.collapseCast,
      "aria-expanded": String(!state.castCollapsed),
      onclick: () => {
        state.castCollapsed = !state.castCollapsed;
        saveUiPrefs();
        panel.classList.toggle("cast-collapsed", state.castCollapsed);
        const label = state.castCollapsed ? t.expandCast : t.collapseCast;
        toggleBtn.title = label;
        toggleBtn.setAttribute("aria-label", label);
        toggleBtn.setAttribute("aria-expanded", String(!state.castCollapsed));
        toggleBtn.replaceChildren(state.castCollapsed ? chevronRightIcon() : chevronLeftIcon());
      },
    },
    state.castCollapsed ? chevronRightIcon() : chevronLeftIcon(),
  );
  return h(
    "nav",
    { class: "cast-list", "aria-label": t.title },
    h(
      "div",
      { class: "cast-head" },
      h("span", { class: "cast-head-title" }, t.title),
      h(
        "span",
        { class: "cast-head-right" },
        h("span", { class: "cast-count" }, String(chars.length)),
        toggleBtn,
      ),
    ),
    h("div", { class: "cast-items" }, ...chars.map(item)),
    h(
      "div",
      { class: "cast-actions" },
      h(
        "button",
        { class: "cast-add-btn", type: "button", title: t.add, "aria-label": t.add, onclick: () => openGallery({ mode: "add" }) },
        h("span", { class: "cast-add-plus", "aria-hidden": "true" }, "+"),
        h("span", { class: "cast-add-label" }, t.add),
      ),
    ),
    foundRows(),
  );
}

/** .livliv files in characters/ that aren't in the cast yet. */
function foundRows() {
  if (!state.found.length) return undefined;
  return h(
    "div",
    { class: "found" },
    h("div", { class: "group-label" }, t.found),
    ...state.found.map((p) => {
      const base = p.split("/").pop().replace(/\.(livliv|html?)$/i, "");
      return h(
        "div",
        { class: "found-row" },
        h("span", { class: "found-name", title: p }, base),
        h("button", { class: "btn small", type: "button", onclick: () => addCharacter({ name: base, model: p }) }, t.addFound),
      );
    }),
  );
}

let activeStageSprite = null;
let activeStageL2d = null;

function applyStageSpriteFraming(c, { scale, y } = {}) {
  if (!activeStageSprite?.pos) return;
  const z = Number.isFinite(Number(scale ?? c?.scale)) ? Number(scale ?? c?.scale) : DEFAULT_SCALE;
  const oy = Number.isFinite(Number(y ?? c?.y)) ? Number(y ?? c?.y) : DEFAULT_Y;
  activeStageSprite.pos.style.transform = `translate3d(0, ${(-oy * 45).toFixed(2)}%, 0) scale(${z})`;
}

function applyStageL2dFraming(c, { scale, y } = {}) {
  if (!activeStageL2d?.pos) return;
  const z = Number.isFinite(Number(scale ?? c?.scale)) ? Number(scale ?? c?.scale) : 1;
  const oy = Number.isFinite(Number(y ?? c?.y)) ? Number(y ?? c?.y) : 0;
  activeStageL2d.pos.style.transform = `translate3d(0, ${(-oy * 35).toFixed(2)}%, 0) scale(${z})`;
}

const STAGE_SPRITE_ACT_ALIAS = {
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

function playStageSpriteAct(el, name, strength = 1) {
  if (!el) return;
  el.getAnimations?.().forEach((a) => a.cancel());
  const s = Math.min(1.5, Math.max(0.25, Number(strength) || 1));
  const key = STAGE_SPRITE_ACT_ALIAS[name] ?? name;
  const specs = {
    nod: {
      duration: 520,
      frames: [
        { transform: "translate3d(0,0,0) rotate(0deg)", offset: 0 },
        { transform: `translate3d(0,${Math.round(16 * s)}px,0) rotate(${(1.5 * s).toFixed(2)}deg)`, offset: 0.38 },
        { transform: "translate3d(0,0,0) rotate(0deg)", offset: 1 },
      ],
    },
    shake: {
      duration: 640,
      frames: [
        { transform: "translate3d(0,0,0) rotate(0deg)", offset: 0 },
        { transform: `translate3d(${-Math.round(18 * s)}px,0,0) rotate(${(-2.2 * s).toFixed(2)}deg)`, offset: 0.18 },
        { transform: `translate3d(${Math.round(18 * s)}px,0,0) rotate(${(2.2 * s).toFixed(2)}deg)`, offset: 0.42 },
        { transform: `translate3d(${-Math.round(12 * s)}px,0,0) rotate(${(-1.4 * s).toFixed(2)}deg)`, offset: 0.66 },
        { transform: `translate3d(${Math.round(6 * s)}px,0,0) rotate(${(0.7 * s).toFixed(2)}deg)`, offset: 0.84 },
        { transform: "translate3d(0,0,0) rotate(0deg)", offset: 1 },
      ],
    },
    tilt: {
      duration: 850,
      frames: [
        { transform: "rotate(0deg)", offset: 0 },
        { transform: `rotate(${(6 * s).toFixed(2)}deg)`, offset: 0.25 },
        { transform: `rotate(${(6 * s).toFixed(2)}deg)`, offset: 0.68 },
        { transform: "rotate(0deg)", offset: 1 },
      ],
    },
    hop: {
      duration: 620,
      frames: [
        { transform: "translate3d(0,0,0) scale(1,1)", offset: 0 },
        { transform: `translate3d(0,${Math.round(5 * s)}px,0) scale(${(1 + 0.03 * s).toFixed(3)},${(1 - 0.04 * s).toFixed(3)})`, offset: 0.14 },
        { transform: `translate3d(0,${-Math.round(44 * s)}px,0) scale(${(1 - 0.035 * s).toFixed(3)},${(1 + 0.05 * s).toFixed(3)})`, offset: 0.46 },
        { transform: `translate3d(0,${Math.round(6 * s)}px,0) scale(${(1 + 0.03 * s).toFixed(3)},${(1 - 0.03 * s).toFixed(3)})`, offset: 0.78 },
        { transform: "translate3d(0,0,0) scale(1,1)", offset: 1 },
      ],
    },
    shy: {
      duration: 1150,
      frames: [
        { transform: "translate3d(0,0,0) rotate(0deg) scale(1)", offset: 0 },
        { transform: `translate3d(${-Math.round(8 * s)}px,${Math.round(10 * s)}px,0) rotate(${(-4.2 * s).toFixed(2)}deg) scale(${(1 - 0.035 * s).toFixed(3)})`, offset: 0.24 },
        { transform: `translate3d(${-Math.round(4 * s)}px,${Math.round(12 * s)}px,0) rotate(${(-3.4 * s).toFixed(2)}deg) scale(${(1 - 0.035 * s).toFixed(3)})`, offset: 0.52 },
        { transform: `translate3d(${-Math.round(8 * s)}px,${Math.round(10 * s)}px,0) rotate(${(-4.2 * s).toFixed(2)}deg) scale(${(1 - 0.035 * s).toFixed(3)})`, offset: 0.74 },
        { transform: "translate3d(0,0,0) rotate(0deg) scale(1)", offset: 1 },
      ],
    },
    approach: {
      duration: 1150,
      frames: [
        { transform: "translate3d(0,0,0) scale(1)", offset: 0 },
        { transform: `translate3d(0,${(6 * s).toFixed(1)}%,0) scale(${(1 + 0.16 * s).toFixed(3)})`, offset: 0.28 },
        { transform: `translate3d(0,${(6 * s).toFixed(1)}%,0) scale(${(1 + 0.16 * s).toFixed(3)})`, offset: 0.7 },
        { transform: "translate3d(0,0,0) scale(1)", offset: 1 },
      ],
    },
    stepBack: {
      duration: 1150,
      frames: [
        { transform: "translate3d(0,0,0) scale(1)", offset: 0 },
        { transform: `translate3d(0,${(-2.5 * s).toFixed(1)}%,0) scale(${(1 - 0.15 * s).toFixed(3)})`, offset: 0.28 },
        { transform: `translate3d(0,${(-2.5 * s).toFixed(1)}%,0) scale(${(1 - 0.15 * s).toFixed(3)})`, offset: 0.7 },
        { transform: "translate3d(0,0,0) scale(1)", offset: 1 },
      ],
    },
    startle: {
      duration: 740,
      frames: [
        { transform: "translate3d(0,0,0) scale(1)", offset: 0 },
        { transform: `translate3d(0,${-Math.round(28 * s)}px,0) scale(${(1 + 0.045 * s).toFixed(3)})`, offset: 0.14 },
        { transform: `translate3d(${-Math.round(5 * s)}px,${-Math.round(18 * s)}px,0) scale(${(1 + 0.03 * s).toFixed(3)})`, offset: 0.26 },
        { transform: `translate3d(${Math.round(5 * s)}px,${-Math.round(18 * s)}px,0) scale(${(1 + 0.03 * s).toFixed(3)})`, offset: 0.38 },
        { transform: `translate3d(0,${-Math.round(14 * s)}px,0) scale(${(1 + 0.02 * s).toFixed(3)})`, offset: 0.52 },
        { transform: "translate3d(0,0,0) scale(1)", offset: 1 },
      ],
    },
    gasp: {
      duration: 620,
      frames: [
        { transform: "translate3d(0,0,0) scale(1)", offset: 0 },
        { transform: `translate3d(0,${-Math.round(18 * s)}px,0) scale(${(1 + 0.03 * s).toFixed(3)})`, offset: 0.2 },
        { transform: "translate3d(0,0,0) scale(1)", offset: 1 },
      ],
    },
    flinch: {
      duration: 620,
      frames: [
        { transform: "translate3d(0,0,0) scale(1)", offset: 0 },
        { transform: `translate3d(${-Math.round(12 * s)}px,${Math.round(12 * s)}px,0) scale(${(1 - 0.04 * s).toFixed(3)})`, offset: 0.22 },
        { transform: "translate3d(0,0,0) scale(1)", offset: 1 },
      ],
    },
    tremble: {
      duration: 520,
      frames: [
        { transform: "translate3d(0,0,0)" },
        { transform: `translate3d(${-Math.round(6 * s)}px,0,0)` },
        { transform: `translate3d(${Math.round(6 * s)}px,0,0)` },
        { transform: `translate3d(${-Math.round(5 * s)}px,0,0)` },
        { transform: `translate3d(${Math.round(5 * s)}px,0,0)` },
        { transform: "translate3d(0,0,0)" },
      ],
    },
  }[key];
  if (!specs) return;
  el.animate(specs.frames, { duration: specs.duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
}

let activeL2dActionStop = null;

function stopL2dAction() {
  if (activeL2dActionStop) {
    const fn = activeL2dActionStop;
    activeL2dActionStop = null;
    fn();
  }
}

function l2dParamMax(l2d, key, fallback) {
  try {
    const defs = l2d?.iframe?.contentWindow?.L2D_CONFIG?.paramDefs;
    if (Array.isArray(defs)) {
      const d = defs.find((x) => x.key === key);
      if (d && Number.isFinite(Number(d.max)) && Number(d.max) > 0) return Number(d.max);
    }
  } catch {}
  return fallback;
}

/**
 * Drives distinct Live2D skeletal/facial parameters + coordinated stage transform
 * for actions beyond the 3 built-in motions (nod / tilt / breeze).
 */
function playL2dAction(l2d, name, strength = 1) {
  stopL2dAction();
  if (!l2d?.anim) return;
  const s = Math.min(1.4, Math.max(0.35, Number(strength) || 1));
  const anim = l2d.anim;
  const send = l2d.sendL2d;
  const maxX = Math.min(20, l2dParamMax(l2d, "angleX", 5));
  const maxY = Math.min(16, l2dParamMax(l2d, "angleY", 5));
  const maxZ = Math.min(16, l2dParamMax(l2d, "angleZ", 5));
  const maxBody = Math.min(12, l2dParamMax(l2d, "bodyAngle", 5));
  const smooth = (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const holdEnv = (u, r = 0.24, f = 0.72) => smooth(0, r, u) * (1 - smooth(f, 1, u));

  let keepBlush = false;
  try {
    keepBlush = l2d.iframe?.contentWindow?.L2D?.getExpression?.() === "shy";
  } catch {}

  const actions = {
    shake: {
      duration: 840,
      params: ["angleX", "angleZ", "bodyAngle", "eyeBallX", "wind"],
      frame(u) {
        const env = Math.sin(u * Math.PI) * (1 - u * 0.25);
        const wave = Math.sin(u * Math.PI * 4.5);
        const x = -wave * env * s;
        send("setParam", "angleX", x * maxX * 1.0);
        send("setParam", "angleZ", x * maxZ * 0.32);
        send("setParam", "bodyAngle", x * maxBody * 0.28);
        send("setParam", "eyeBallX", -x * 0.45);
        send("setParam", "wind", 0.14 + Math.abs(x) * 0.35);
        anim.style.transform = `translate3d(${(x * 7).toFixed(1)}px, 0, 0) rotate(${(x * 1.1).toFixed(2)}deg)`;
      },
    },
    hop: {
      duration: 660,
      params: ["angleY", "angleZ", "bodyAngle", "wind"],
      frame(u) {
        let ty = 0;
        let sx = 1;
        let sy = 1;
        let headY = 0;
        let headZ = 0;
        if (u < 0.15) {
          const k = smooth(0, 0.15, u);
          ty = 6 * k * s;
          sx = 1 + 0.03 * k * s;
          sy = 1 - 0.04 * k * s;
          headY = -0.4 * k * s;
        } else if (u < 0.5) {
          const k = Math.sin(((u - 0.15) / 0.35) * Math.PI * 0.5);
          ty = (6 - 54 * k) * s;
          sx = 1 - 0.035 * k * s;
          sy = 1 + 0.05 * k * s;
          headY = 0.85 * k * s;
          headZ = 0.35 * k * s;
        } else if (u < 0.8) {
          const k = (u - 0.5) / 0.3;
          const drop = smooth(0, 0.75, k);
          const land = Math.sin(k * Math.PI);
          ty = (-48 * (1 - drop) + 7 * land) * s;
          sx = 1 + 0.035 * land * s;
          sy = 1 - 0.04 * land * s;
          headY = (0.85 * (1 - drop) - 0.25 * land) * s;
          headZ = 0.35 * (1 - drop) * s;
        } else {
          const k = 1 - smooth(0.8, 1, u);
          ty = 4 * k * s;
          sx = 1 + 0.015 * k * s;
          sy = 1 - 0.015 * k * s;
          headY = -0.15 * k * s;
        }
        send("setParam", "angleY", headY * maxY);
        send("setParam", "angleZ", headZ * maxZ);
        send("setParam", "bodyAngle", headZ * maxBody * 0.5);
        send("setParam", "wind", 0.14 + Math.max(0, -ty / 48) * 0.55);
        anim.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
      },
    },
    shy: {
      duration: 1380,
      params: ["angleX", "angleY", "angleZ", "bodyAngle", "eyeBallX", "eyeBallY", ...(keepBlush ? [] : ["blush"])],
      frame(u) {
        const h = holdEnv(u, 0.22, 0.72) * s;
        const fidget = Math.sin(u * Math.PI * 4) * h * 0.14;
        send("setParam", "angleZ", (-0.95 * h + fidget) * maxZ);
        send("setParam", "angleY", -0.85 * h * maxY);
        send("setParam", "angleX", -0.75 * h * maxX);
        send("setParam", "bodyAngle", (-0.75 * h + fidget) * maxBody);
        send("setParam", "eyeBallX", -0.55 * h);
        send("setParam", "eyeBallY", -0.35 * h);
        if (!keepBlush) send("setParam", "blush", Math.min(1, h * 0.92));
        anim.style.transform = `translate3d(${(-8 * h + fidget * 14).toFixed(1)}px, ${(10 * h).toFixed(1)}px, 0) rotate(${(-2.6 * h).toFixed(2)}deg) scale(${(1 - 0.035 * h).toFixed(3)})`;
      },
    },
    startle: {
      duration: 840,
      params: ["angleY", "angleZ", "bodyAngle", "eyeLOpen", "eyeROpen", "mouthOpen", "wind"],
      frame(u) {
        const jolt = u < 0.14 ? smooth(0, 0.14, u) : 1 - smooth(0.38, 1, u);
        const shiver = u >= 0.12 && u <= 0.44 ? Math.sin((u - 0.12) * Math.PI * 12) * (1 - (u - 0.12) / 0.32) : 0;
        const gasp = u < 0.18 ? smooth(0, 0.18, u) : 1 - smooth(0.24, 0.65, u);
        send("setParam", "angleY", 0.9 * jolt * s * maxY);
        send("setParam", "angleZ", (-0.5 * jolt + shiver * 0.25) * s * maxZ);
        send("setParam", "bodyAngle", -0.35 * jolt * s * maxBody);
        send("setParam", "eyeLOpen", 1);
        send("setParam", "eyeROpen", 1);
        send("setParam", "mouthOpen", Math.max(0, Math.min(0.6, gasp * 0.55 * s)));
        send("setParam", "wind", 0.14 + jolt * 0.55);
        const tx = shiver * 6 * s;
        const ty = -26 * jolt * s;
        const sc = 1 + 0.045 * jolt * s;
        anim.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${sc.toFixed(3)})`;
      },
    },
    approach: {
      duration: 1280,
      params: ["angleY", "angleZ", "bodyAngle", "eyeBallY"],
      frame(u) {
        const h = holdEnv(u, 0.26, 0.7) * s;
        send("setParam", "angleY", 0.48 * h * maxY);
        send("setParam", "angleZ", 0.55 * h * maxZ);
        send("setParam", "bodyAngle", 0.45 * h * maxBody);
        send("setParam", "eyeBallY", 0.16 * h);
        anim.style.transform = `translate3d(0, ${(6.5 * h).toFixed(2)}%, 0) scale(${(1 + 0.2 * h).toFixed(3)})`;
      },
    },
    stepBack: {
      duration: 1280,
      params: ["angleX", "angleY", "angleZ", "bodyAngle"],
      frame(u) {
        const h = holdEnv(u, 0.26, 0.7) * s;
        send("setParam", "angleX", 0.55 * h * maxX);
        send("setParam", "angleY", -0.45 * h * maxY);
        send("setParam", "angleZ", -0.35 * h * maxZ);
        send("setParam", "bodyAngle", -0.6 * h * maxBody);
        anim.style.transform = `translate3d(0, ${(-2.5 * h).toFixed(2)}%, 0) scale(${(1 - 0.18 * h).toFixed(3)})`;
      },
    },
  };

  const spec = actions[name];
  if (!spec) {
    playStageSpriteAct(anim, name, strength);
    return;
  }

  let rafId = 0;
  let stopped = false;
  const start = performance.now();
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(rafId);
    anim.style.transform = "";
    for (const k of spec.params) send("releaseParam", k);
    if (activeL2dActionStop === cleanup) activeL2dActionStop = null;
  };
  activeL2dActionStop = cleanup;

  const step = (now) => {
    if (stopped || !anim.isConnected) {
      cleanup();
      return;
    }
    const u = Math.min(1, (now - start) / spec.duration);
    spec.frame(u);
    if (u >= 1) cleanup();
    else rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
}

function detail(c) {
  const stage = h("div", { class: `stage bg-${state.bgMode}`, style: `--who:${c.color ?? COLORS[0]}` });
  const inspector = h("aside", { class: "inspector" });
  const draw = () => {
    if (state.selected !== c.name) return;
    const prevScroll = inspector.scrollTop;
    stage.className = `stage bg-${state.bgMode}`;
    stage.style.setProperty("--who", c.color ?? COLORS[0]);
    stage.replaceChildren(...stageParts(c, stage, draw));
    inspector.replaceChildren(...inspectorParts(c, stage, draw));
    if (prevScroll > 0) inspector.scrollTop = prevScroll;
  };
  if (c.model && !isHtmlModel(c.model) && player && (loaded.model !== c.model || !loaded.info)) load(c)?.then(() => loaded.model === c.model && draw());
  draw();
  return [stage, inspector];
}

// ---------------------------------------------------------------------------
// Center Stage: Pure Preview & Tryout Controls

function stageParts(c, stage, draw) {
  stopL2dAction();
  activeStageSprite = null;
  activeStageL2d = null;
  closeActPopover?.();
  const iconBtn = (icon, label, active, onclick) =>
    h(
      "button",
      {
        class: "stage-icon-btn" + (active ? " on" : ""),
        type: "button",
        title: label,
        "aria-label": label,
        "aria-pressed": active !== undefined ? String(Boolean(active)) : undefined,
        onclick,
      },
      icon,
    );

  const bgImg = h("img", { class: "stage-bg-img", alt: "", "aria-hidden": "true", hidden: !state.stageBg });
  const syncStageBg = () => {
    const selectedBg = state.stageBg && state.bgs.includes(state.stageBg) ? state.stageBg : "";
    if (selectedBg) {
      bgImg.hidden = false;
      bgUrlFor(selectedBg).then((url) => {
        if (url && bgImg.isConnected && state.stageBg === selectedBg) bgImg.src = url;
      });
    } else {
      bgImg.hidden = true;
      bgImg.removeAttribute("src");
    }
    for (const btn of stage.querySelectorAll(".stage-seg-btn")) {
      const on = !selectedBg && btn.dataset.bg === state.bgMode;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    for (const card of stage.querySelectorAll(".scene-card[data-bg-path]")) {
      const on = card.dataset.bgPath === selectedBg;
      card.classList.toggle("on", on);
      card.setAttribute("aria-pressed", String(on));
    }
    if (activeStageL2d) activeStageL2d.sendL2d("setTimeOfDay", timeOfDayForBg(selectedBg));
  };
  stage._syncStageBg = syncStageBg;
  if (state.stageBg) syncStageBg();

  const bgSegment = () => {
    const seg = h("div", { class: "stage-seg" });
    for (const [mode, label] of Object.entries(t.bgModes)) {
      seg.append(
        h(
          "button",
          {
            class: "stage-seg-btn" + (!state.stageBg && state.bgMode === mode ? " on" : ""),
            type: "button",
            "data-bg": mode,
            "aria-pressed": String(!state.stageBg && state.bgMode === mode),
            onclick: () => {
              state.bgMode = mode;
              saveUiPrefs();
              stage.className = `stage bg-${state.bgMode}`;
              if (state.stageBg) state.stageBg = "";
              syncStageBg();
            },
          },
          label,
        ),
      );
    }
    return seg;
  };

  const buildDialogueOverlay = () => {
    if (!state.showDialogue) return undefined;
    const box = h(
      "div",
      { class: "stage-dialogue-box" },
      h("span", { class: "stage-dialogue-name" }, c.name),
      h("div", { class: "stage-dialogue-text" }, t.dialogueSample(c.name)),
      h("span", { class: "stage-dialogue-next" }, "▼"),
    );
    applyDialogueThemeToBox(box, state.theme);
    return h("div", { class: "stage-dialogue", "aria-hidden": "true" }, box);
  };

  const syncDialogue = () => {
    const vp = stage.querySelector(".stage-viewport");
    if (vp) {
      const existing = vp.querySelector(".stage-dialogue");
      const canShow = !c.model || isHtmlModel(c.model) || hasSprites(c) || loaded.model === c.model && Boolean(loaded.info);
      if (state.showDialogue && canShow) {
        if (!existing) {
          const overlay = buildDialogueOverlay();
          const note = vp.querySelector(".stage-note");
          if (overlay) {
            if (note) vp.insertBefore(overlay, note);
            else vp.append(overlay);
          }
        }
      } else if (existing) {
        existing.remove();
      }
    }
    const btn = stage.querySelector('.stage-icon-btn[data-role="dialogue"]');
    if (btn) {
      btn.classList.toggle("on", state.showDialogue);
      btn.setAttribute("aria-pressed", String(Boolean(state.showDialogue)));
    }
  };
  stage._syncDialogue = syncDialogue;

  const dialogueBtn = () =>
    h(
      "button",
      {
        class: "stage-icon-btn" + (state.showDialogue ? " on" : ""),
        type: "button",
        "data-role": "dialogue",
        title: t.dialoguePreview,
        "aria-label": t.dialoguePreview,
        "aria-pressed": String(Boolean(state.showDialogue)),
        onclick: () => {
          state.showDialogue = !state.showDialogue;
          syncDialogue();
        },
      },
      dialogueIcon(),
    );

  const sendChatBtn = () =>
    iconBtn(sendChatIcon(), t.sendToChat, undefined, () => {
      sendCharacterToChat(c);
    });

  const attachStageDrop = (vp) => {
    bindFileDropZone(vp, (files) => handleImportedFiles(files, { mode: "replace", target: c, allowImages: true }));
    return vp;
  };

  // Static sprite mode (single or multi-expression PNG/WebP)
  if (hasSprites(c)) {
    const sprites = spritesOf(c);
    const activeKey = pose.expr && sprites[pose.expr] ? pose.expr : "default";
    const activePath = sprites[activeKey] ?? Object.values(sprites)[0];
    const img = h("img", { class: "stage-sprite-img", alt: c.name, decoding: "async" });
    if (activePath) {
      spriteUrlFor(activePath).then((url) => {
        if (url && img.isConnected) img.src = url;
      });
    }
    const anim = h("div", { class: "stage-sprite-anim" }, img);
    const pos = h("div", { class: "stage-sprite-pos" }, anim);
    const wrap = h("div", { class: "stage-sprite-wrap" + (pose.paused ? " paused" : "") }, pos);
    activeStageSprite = { wrap, pos, anim, img };
    applyStageSpriteFraming(c);

    const toolbar = h(
      "div",
      { class: "stage-bar", role: "toolbar", "aria-label": t.bgLabel },
      bgSegment(),
      h("span", { class: "stage-divider", "aria-hidden": "true" }),
      dialogueBtn(),
      sendChatBtn(),
      iconBtn(pose.paused ? playIcon() : pauseIcon(), pose.paused ? t.play : t.pause, pose.paused, () => {
        pose.paused = !pose.paused;
        draw();
      }),
      iconBtn(resetIcon(), t.resetPose, undefined, () => {
        resetPose(c);
        draw();
      }),
    );

    const dock = stagePreviewDock(c, null, draw, false, sprites, stage);
    const viewport = attachStageDrop(h("div", { class: "stage-viewport" }, bgImg, wrap, toolbar, buildDialogueOverlay()));
    return [viewport, dock].filter(Boolean);
  }

  // Single-file HTML Live2D player mode (*_live2d.html)
  if (isHtmlModel(c.model)) {
    const iframe = h("iframe", { class: "stage-l2d-frame", allowtransparency: "true", title: c.name });
    const anim = h("div", { class: "stage-l2d-anim" }, iframe);
    const pos = h("div", { class: "stage-l2d-pos" }, anim);
    const wrap = h("div", { class: "stage-l2d-wrap" }, pos);
    const note = h("div", { class: "stage-note" }, t.loading);
    const sendL2d = (method, ...args) => {
      try {
        const api = iframe.contentWindow?.L2D;
        if (api && typeof api[method] === "function") {
          api[method](...args);
          return;
        }
      } catch {}
      try {
        iframe.contentWindow?.postMessage({ galL2d: 1, method, args }, "*");
      } catch {}
    };
    activeStageL2d = { wrap, pos, anim, iframe, sendL2d };
    applyStageL2dFraming(c);
    iframe.addEventListener("load", () => {
      note.remove();
      if (c.live2d?.tintBias) sendL2d("setTintBias", ...c.live2d.tintBias);
      sendL2d("setTimeOfDay", timeOfDayForBg(state.stageBg));
      if (c.live2d?.defaultExpr) sendL2d("setExpression", c.live2d.defaultExpr);
    });
    host.files
      .read(c.model)
      .then((blob) => blob.text())
      .then((html) => {
        if (!iframe.isConnected) return;
        const injected = /<\/head>/i.test(html)
          ? html.replace(/<\/head>/i, `${HTML_L2D_EMBED_HEAD}</head>`)
          : `${HTML_L2D_EMBED_HEAD}${html}`;
        iframe.srcdoc = injected;
      })
      .catch((err) => {
        if (note.isConnected) note.textContent = t.loadFailed(err?.message ?? String(err));
      });

    const toolbar = h(
      "div",
      { class: "stage-bar", role: "toolbar", "aria-label": t.bgLabel },
      bgSegment(),
      h("span", { class: "stage-divider", "aria-hidden": "true" }),
      dialogueBtn(),
      sendChatBtn(),
      iconBtn(resetIcon(), t.resetPose, undefined, () => {
        pose.expr = null;
        stopL2dAction();
        stopAllSpeech();
        sendL2d("setTimeOfDay", timeOfDayForBg(state.stageBg));
        sendL2d("setExpression", c.live2d?.defaultExpr || "normal");
        for (const chip of stage.querySelectorAll(".stage-dock .chip[data-expr]")) {
          const isNormal = chip.dataset.expr === "normal";
          chip.classList.toggle("on", isNormal);
          chip.setAttribute("aria-pressed", String(isNormal));
        }
      }),
    );

    const isZh = locale === "zh-CN";
    const l2dExprs = [
      ["normal", t.neutral],
      ["smile", standard.smile ?? (isZh ? "微笑" : "Smile")],
      ["shy", standard.shy ?? (isZh ? "害羞" : "Shy")],
      ["surprised", standard.surprised ?? (isZh ? "惊讶" : "Surprised")],
      ["angry", standard.angry ?? (isZh ? "生气" : "Angry")],
      ["sad", standard.sad ?? (isZh ? "难过" : "Sad")],
      ["wink", isZh ? "眨眼" : "Wink"],
      ["closed", isZh ? "闭眼" : "Closed"],
      ["talk", isZh ? "说话" : "Talk"],
    ];
    const l2dNativeMoves = new Set(["nod", "tilt", "breeze"]);
    const l2dMoves = [
      ["nod", actionNames.nod ?? (isZh ? "点头" : "Nod")],
      ["tilt", actionNames.tilt ?? (isZh ? "歪头" : "Tilt")],
      ["breeze", isZh ? "微风" : "Breeze"],
      ["shake", actionNames.shake ?? (isZh ? "摇头" : "Shake head")],
      ["hop", actionNames.hop ?? (isZh ? "跳一下" : "Hop")],
      ["shy", actionNames.shy ?? (isZh ? "害羞" : "Shy")],
      ["startle", actionNames.startle ?? (isZh ? "一惊" : "Startle")],
      ["approach", actionNames.approach ?? (isZh ? "凑近" : "Step closer")],
      ["stepBack", actionNames.stepBack ?? (isZh ? "后退" : "Step back")],
    ];
    const buildL2dDock = (entering = false) => {
      if (!state.dockOpen) {
        const pill = h(
          "button",
          {
            class: "stage-dock-pill" + (entering ? " is-entering" : ""),
            type: "button",
            onclick: () => {
              state.dockOpen = true;
              saveUiPrefs();
              if (pill.isConnected) pill.replaceWith(buildL2dDock(true));
            },
          },
          chevronUpIcon(),
          h("span", {}, t.expandDock),
        );
        return pill;
      }
      const l2dTabs = ["expr", "act", ...(state.bgs.length ? ["scene"] : [])];
      const activeTab = l2dTabs.includes(state.previewTab) ? state.previewTab : "expr";
      const dockBody = h("div", { class: "dock-body" });
      const buildL2dBody = (tab) => {
        if (tab === "scene") return buildSceneFilmstrip(stage);
        if (tab === "act") {
          return dockScrollRow(
            ...l2dMoves.map(([id, label]) =>
              h(
                "button",
                {
                  class: "btn action-btn",
                  type: "button",
                  onclick: () => {
                    if (l2dNativeMoves.has(id)) {
                      stopL2dAction();
                      sendL2d("playMotion", id);
                    } else {
                      playL2dAction(activeStageL2d, id, 1);
                    }
                  },
                },
                actionIcons[id] ? h("span", { class: "btn-icon" }, actionIcons[id]()) : undefined,
                h("span", {}, label),
              ),
            ),
          );
        }
        const row = dockScrollRow();
        for (const [id, label] of l2dExprs) {
          const on = (pose.expr || "normal") === id;
          row.append(
            h(
              "button",
              {
                class: "chip" + (on ? " on" : ""),
                type: "button",
                "data-expr": id,
                "aria-pressed": String(on),
                onclick: (event) => {
                  pose.expr = id === "normal" ? null : id;
                  sendL2d("setExpression", id);
                  for (const other of row.querySelectorAll(".chip")) {
                    const isCur = other === event.currentTarget;
                    other.classList.toggle("on", isCur);
                    other.setAttribute("aria-pressed", String(isCur));
                  }
                },
              },
              label,
            ),
          );
        }
        return row;
      };
      const tabButtons = l2dTabs.map((key) =>
        h(
          "button",
          {
            class: "dock-tab" + (activeTab === key ? " on" : ""),
            type: "button",
            role: "tab",
            "aria-selected": String(activeTab === key),
            onclick: () => {
              if (state.previewTab === key) return;
              state.previewTab = key;
              tabButtons.forEach((btn, i) => {
                const on = l2dTabs[i] === key;
                btn.classList.toggle("on", on);
                btn.setAttribute("aria-selected", String(on));
              });
              dockBody.replaceChildren(wrapDockPane(buildL2dBody(key), true));
            },
          },
          t.dockTabs[key],
          key === "act" ? h("span", { class: "dock-tab-count" }, String(l2dMoves.length)) : undefined,
          key === "scene" ? h("span", { class: "dock-tab-count" }, String(state.bgs.length)) : undefined,
        ),
      );
      dockBody.replaceChildren(wrapDockPane(buildL2dBody(activeTab)));
      const dock = h(
        "div",
        { class: "stage-dock" + (entering ? " is-entering" : "") },
        h(
          "div",
          { class: "dock-head" },
          h("span", { class: "dock-spacer", "aria-hidden": "true" }),
          h("div", { class: "dock-tabs", role: "tablist" }, ...tabButtons),
          h(
            "button",
            {
              class: "stage-icon-btn",
              type: "button",
              title: t.collapseDock,
              "aria-label": t.collapseDock,
              onclick: () => {
                state.dockOpen = false;
                saveUiPrefs();
                if (dock.isConnected) dock.replaceWith(buildL2dDock(true));
              },
            },
            chevronDownIcon(),
          ),
        ),
        dockBody,
      );
      return dock;
    };
    const l2dDock = buildL2dDock();
    const viewport = attachStageDrop(h("div", { class: "stage-viewport" }, bgImg, wrap, toolbar, buildDialogueOverlay(), note));
    return [viewport, l2dDock];
  }

  if (!c.model) {
    return [attachStageDrop(h("div", { class: "stage-viewport" }, bgImg, h("div", { class: "stage-note" }, t.noModel), buildDialogueOverlay()))];
  }
  if (!player) return [h("div", { class: "stage-viewport" }, h("div", { class: "stage-note" }, t.unsupported))];
  const status = loaded.error ? t.loadFailed(loaded.error) : loaded.info ? "" : t.loading;
  const info = loaded.model === c.model ? loaded.info : undefined;

  const toolbar = info
    ? h(
        "div",
        { class: "stage-bar", role: "toolbar", "aria-label": t.bgLabel },
        bgSegment(),
        h("span", { class: "stage-divider", "aria-hidden": "true" }),
        dialogueBtn(),
        sendChatBtn(),
        iconBtn(pose.paused ? playIcon() : pauseIcon(), pose.paused ? t.play : t.pause, pose.paused, () => {
          pose.paused = !pose.paused;
          if (pose.paused) player.pause();
          else player.play();
          draw();
        }),
        (() => {
          closeSnapshotMenu?.();
          const wrap = h("div", { class: "stage-menu-wrap" });
          let menuEl = null;
          const trigger = h(
            "button",
            {
              class: "stage-icon-btn",
              type: "button",
              title: t.snapshot,
              "aria-label": t.snapshot,
              "aria-haspopup": "menu",
              "aria-expanded": "false",
            },
            cameraIcon(),
          );
          const close = () => {
            if (!menuEl) return;
            menuEl.remove();
            menuEl = null;
            trigger.classList.remove("on");
            trigger.setAttribute("aria-expanded", "false");
            document.removeEventListener("pointerdown", onDocDown, true);
            document.removeEventListener("keydown", onDocKey);
            if (closeSnapshotMenu === close) closeSnapshotMenu = null;
          };
          const onDocDown = (e) => {
            if (!wrap.contains(e.target)) close();
          };
          const onDocKey = (e) => {
            if (e.key === "Escape") close();
          };
          const pick = (head) => () => {
            close();
            exportSnapshot(c, { head });
          };
          trigger.addEventListener("click", () => {
            if (menuEl) {
              close();
              return;
            }
            closeSnapshotMenu?.();
            menuEl = h(
              "div",
              { class: "stage-menu", role: "menu" },
              h("button", { class: "stage-menu-item", type: "button", role: "menuitem", onclick: pick(false) }, cameraIcon(), h("span", {}, t.snapshotCurrent)),
              h("button", { class: "stage-menu-item", type: "button", role: "menuitem", onclick: pick(true) }, headIcon(), h("span", {}, t.snapshotHead)),
            );
            wrap.append(menuEl);
            trigger.classList.add("on");
            trigger.setAttribute("aria-expanded", "true");
            closeSnapshotMenu = close;
            document.addEventListener("pointerdown", onDocDown, true);
            document.addEventListener("keydown", onDocKey);
          });
          wrap.append(trigger);
          return wrap;
        })(),
        iconBtn(resetIcon(), t.resetPose, undefined, () => {
          resetPose(c);
          draw();
        }),
      )
    : undefined;

  const partsHint =
    info && loaded.extra?.parts?.length
      ? h(
          "div",
          { class: "stage-parts-hint" },
          `${t.parts}: ${loaded.extra.parts.map((k) => t.partNames[k] ?? k).join(listJoin)} · ${t.partsHint}`,
        )
      : undefined;

  const dock = info ? stagePreviewDock(c, info, draw, false, null, stage) : undefined;
  const viewport = attachStageDrop(
    h(
      "div",
      { class: "stage-viewport" },
      bgImg,
      stageCanvas,
      toolbar,
      partsHint,
      info ? buildDialogueOverlay() : undefined,
      status ? h("div", { class: "stage-note" }, status) : undefined,
    ),
  );
  return [viewport, dock].filter(Boolean);
}

/** Horizontal 16:9 scene background filmstrip rendered inside the bottom dock's Scene tab. */
function buildSceneFilmstrip(stage) {
  const row = dockScrollRow();
  row.classList.add("scene-filmstrip");
  const pick = (path) => () => {
    state.stageBg = path;
    stage?._syncStageBg?.();
  };
  row.append(
    h(
      "button",
      {
        class: "scene-card scene-card-none" + (!state.stageBg ? " on" : ""),
        type: "button",
        "data-bg-path": "",
        "aria-pressed": String(!state.stageBg),
        title: t.sceneBgNone,
        onclick: pick(""),
      },
      imageIcon(),
      h("span", {}, t.sceneBgNone),
    ),
  );
  for (const path of state.bgs) {
    const raw = path.split("/").pop().replace(/\.[^.]+$/, "");
    const tod = timeOfDayForBg(path);
    const todKey = tod === 2 ? "night" : tod === 1 ? "dusk" : "day";
    const todIcon = tod === 2 ? moonSmallIcon() : tod === 1 ? sunsetSmallIcon() : sunSmallIcon();
    const img = h("img", { class: "scene-card-img", alt: raw, decoding: "async" });
    bgUrlFor(path).then((url) => {
      if (url && img.isConnected) img.src = url;
    });
    row.append(
      h(
        "button",
        {
          class: "scene-card" + (state.stageBg === path ? " on" : ""),
          type: "button",
          "data-bg-path": path,
          "aria-label": raw,
          "aria-pressed": String(state.stageBg === path),
          title: raw,
          onclick: pick(path),
        },
        img,
        h("span", { class: "scene-card-tod", "data-tod": todKey, "aria-hidden": "true" }, todIcon),
      ),
    );
  }
  return row;
}

/**
 * Bottom preview dock inside the character stage:
 * Expressions, Toggles, Moves (single-row quick bar + upward floating palette), Gaze/Doze, Mouth, Scene.
 */
function stagePreviewDock(c, info, draw, entering = false, staticSprites = null, stage = null) {
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const isStatic = Boolean(staticSprites);
  const hasToggles = Boolean(!isStatic && info?.toggles?.length);
  const baseTabs = isStatic ? ["expr", "act"] : Object.keys(t.dockTabs).filter((k) => k !== "scene");
  const allowedTabs = state.bgs.length ? [...baseTabs, "scene"] : baseTabs;
  const activeTab = allowedTabs.includes(state.previewTab) ? state.previewTab : allowedTabs[0];

  if (!state.dockOpen) {
    let closing = false;
    const pill = h(
      "button",
      {
        class: "stage-dock-pill" + (entering ? " is-entering" : ""),
        type: "button",
        onclick: () => {
          if (closing) return;
          closing = true;
          pill.classList.remove("is-entering");
          pill.classList.add("is-closing");
          const finish = () => {
            state.dockOpen = true;
            saveUiPrefs();
            if (pill.isConnected) pill.replaceWith(stagePreviewDock(c, info, draw, true, staticSprites, stage));
          };
          if (reducedMotion) finish();
          else setTimeout(finish, 120);
        },
      },
      chevronUpIcon(),
      h("span", {}, t.expandDock),
    );
    return pill;
  }

  let dockEl = null;

  const syncSpriteExpr = (id) => {
    pose.expr = id;
    if (isStatic) {
      const targetPath = (id && staticSprites[id]) || staticSprites.default || Object.values(staticSprites)[0];
      if (targetPath && activeStageSprite?.img) {
        spriteUrlFor(targetPath).then((url) => {
          if (url && activeStageSprite?.img?.isConnected) activeStageSprite.img.src = url;
        });
      }
      const activeKey = id && staticSprites[id] ? id : "default";
      for (const row of app.querySelectorAll(".sprite-row[data-key]")) {
        row.classList.toggle("active", row.dataset.key === activeKey);
      }
    } else {
      player.setExpression(id);
    }
  };

  const triggerAction = (id) => {
    pose.lastAct = id;
    if (pose.paused) {
      pose.paused = false;
      if (!isStatic) player.play();
      draw();
    }
    if (isStatic) playStageSpriteAct(activeStageSprite?.anim, id, STRENGTHS[pose.strength] ?? 1);
    else player.act(id, STRENGTHS[pose.strength] ?? 1);
    if (dockEl) {
      for (const btn of dockEl.querySelectorAll(".action-btn[data-act]")) {
        btn.classList.toggle("on", btn.dataset.act === id);
      }
    }
  };

  const buildBody = () => {
    closeActPopover?.();
    const tab = allowedTabs.includes(state.previewTab) ? state.previewTab : allowedTabs[0];
    if (tab === "scene") return buildSceneFilmstrip(stage);
    if (tab === "expr") {
      const exprOptions = isStatic
        ? [
            [null, t.neutral],
            ...Object.keys(staticSprites)
              .filter((k) => k !== "default" && k !== "neutral")
              .map((k) => [k, standard[k] ?? k]),
          ]
        : [[null, t.neutral], ...info.expressions.map((e) => [e.id, standard[e.id] ?? e.label ?? e.id, e.id.startsWith("x_") ? t.custom : undefined])];
      const row = dockScrollRow();
      for (const [val, label, note] of exprOptions) {
        row.append(
          h(
            "button",
            {
              class: "chip" + (val === pose.expr ? " on" : ""),
              type: "button",
              "aria-pressed": String(val === pose.expr),
              onclick: (event) => {
                syncSpriteExpr(val);
                for (const other of row.children) {
                  const on = other === event.currentTarget;
                  other.classList.toggle("on", on);
                  other.setAttribute("aria-pressed", String(on));
                }
              },
            },
            label,
            note ? h("span", { class: "chip-note" }, note) : undefined,
          ),
        );
      }
      return row;
    }

    if (tab === "toggles") {
      if (!hasToggles) {
        return h(
          "div",
          { class: "dock-empty-bar" },
          h("span", { class: "quiet", title: t.noTogglesHint }, t.noTogglesHint),
          fileTriggerButton(
            {
              className: "btn small",
              title: t.importLivlivTitle,
              multiple: true,
              onFiles: (files) => handleImportedFiles(files, { mode: "replace", target: c, allowImages: false }),
            },
            h("span", { class: "btn-icon" }, uploadIcon()),
            h("span", {}, t.importLivliv),
          ),
        );
      }
      const box = dockScrollRow();
      const refreshToggleButtons = () => {
        const active = player.toggles ?? {};
        for (const btn of box.querySelectorAll("button[data-slot]")) {
          const on = Boolean(active[btn.dataset.slot]);
          btn.classList.toggle("on", on);
          btn.setAttribute("aria-pressed", String(on));
        }
      };
      const persistToggles = async () => {
        const live = state.file?.characters.find((x) => x.name === c.name);
        if (!live) return;
        const active = player.toggles ?? {};
        const overrides = {};
        for (const slot of info.toggles) {
          const on = Boolean(active[slot.id]);
          if (on !== Boolean(slot.defaultOn)) overrides[slot.id] = on;
        }
        const next = Object.keys(overrides).length ? overrides : undefined;
        if (JSON.stringify(next ?? null) === JSON.stringify(live.toggles ?? null)) return;
        for (const target of [live, c]) {
          if (next) target.toggles = next;
          else delete target.toggles;
        }
        await writeCast();
      };
      for (const slot of info.toggles) {
        const on = Boolean(player.toggles?.[slot.id] ?? slot.defaultOn);
        box.append(
          h(
            "button",
            {
              class: "chip" + (on ? " on" : ""),
              type: "button",
              "data-slot": slot.id,
              "aria-pressed": String(on),
              title: `@toggle ${c.name} ${slot.id}${slot.group ? ` (${slot.group})` : ""}`,
              onclick: () => {
                const cur = Boolean(player.toggles?.[slot.id]);
                player.setToggles?.({ [slot.id]: !cur });
                if (pose.paused) player.resize?.();
                refreshToggleButtons();
                persistToggles().catch(() => {});
              },
            },
            slot.label || slot.id,
          ),
        );
      }
      return box;
    }

    if (tab === "act") {
      const strengthKeys = Object.keys(t.strengths);
      const strengthVal = h("span", { class: "dock-cycle-val" }, t.strengths[pose.strength] ?? t.strengths.strong);
      const strengthBtn = h(
        "button",
        {
          class: "btn dock-cycle-btn",
          type: "button",
          title: `${t.strength}: ${Object.values(t.strengths).join(" / ")}`,
          onclick: () => {
            const idx = strengthKeys.indexOf(pose.strength);
            pose.strength = strengthKeys[(idx + 1) % strengthKeys.length];
            strengthVal.textContent = t.strengths[pose.strength];
          },
        },
        h("span", { class: "dock-cycle-label" }, t.strength),
        strengthVal,
      );

      const makeActBtn = (id, onSelect) =>
        h(
          "button",
          {
            class: "btn action-btn" + (pose.lastAct === id ? " on" : ""),
            type: "button",
            "data-act": id,
            title: `@act ${c.name} ${id}`,
            onclick: () => {
              triggerAction(id);
              onSelect?.(id);
            },
          },
          actionIcons[id] ? h("span", { class: "btn-icon" }, actionIcons[id]()) : undefined,
          h("span", {}, actionNames[id] ?? id),
        );

      const customRecentBox = h("span", { style: "display:contents" });
      const syncCustomRecent = () => {
        if (pose.lastAct && !QUICK_ACTION_IDS.includes(pose.lastAct) && actionNames[pose.lastAct]) {
          customRecentBox.replaceChildren(makeActBtn(pose.lastAct));
        } else {
          customRecentBox.replaceChildren();
        }
      };
      syncCustomRecent();

      const totalMoves = Object.keys(actionNames).length;
      let popEl = null;
      const moreBtn = h(
        "button",
        {
          class: "btn dock-more-btn",
          type: "button",
          "aria-haspopup": "dialog",
          "aria-expanded": "false",
        },
        h("span", { class: "btn-icon" }, gridIcon()),
        h("span", {}, t.moreActions),
        h("span", { class: "dock-more-count" }, String(totalMoves)),
      );

      const closePop = () => {
        if (!popEl) return;
        popEl.remove();
        popEl = null;
        moreBtn.classList.remove("on");
        moreBtn.setAttribute("aria-expanded", "false");
        document.removeEventListener("pointerdown", onOutsideDown, true);
        document.removeEventListener("keydown", onEscKey);
        if (closeActPopover === closePop) closeActPopover = null;
      };
      const onOutsideDown = (e) => {
        if (!dockEl?.contains(e.target)) closePop();
      };
      const onEscKey = (e) => {
        if (e.key === "Escape") closePop();
      };

      moreBtn.addEventListener("click", () => {
        if (popEl) {
          closePop();
          return;
        }
        closeActPopover?.();
        if (!dockEl) return;
        const popGrid = h("div", { class: "dock-act-pop-grid" });
        const renderPopGrid = () => {
          const entries =
            state.actGroup === "all" || !ACTION_GROUPS[state.actGroup]
              ? Object.keys(actionNames)
              : ACTION_GROUPS[state.actGroup].filter((id) => actionNames[id]);
          popGrid.replaceChildren(
            ...entries.map((id) =>
              makeActBtn(id, () => {
                syncCustomRecent();
              }),
            ),
          );
        };
        const filterBar = h(
          "div",
          { class: "dock-filter-pills", role: "group" },
          ...Object.entries(t.actGroups).map(([gid, glabel]) =>
            h(
              "button",
              {
                class: "dock-filter-pill" + (state.actGroup === gid ? " on" : ""),
                type: "button",
                "aria-pressed": String(state.actGroup === gid),
                onclick: (event) => {
                  if (state.actGroup === gid) return;
                  state.actGroup = gid;
                  for (const other of event.currentTarget.parentElement.children) {
                    const on = other === event.currentTarget;
                    other.classList.toggle("on", on);
                    other.setAttribute("aria-pressed", String(on));
                  }
                  renderPopGrid();
                },
              },
              gid === "all" ? `${glabel} ${totalMoves}` : glabel,
            ),
          ),
        );
        renderPopGrid();
        popEl = h(
          "div",
          { class: "dock-act-popover", role: "dialog", "aria-label": t.moreActions },
          h(
            "div",
            { class: "dock-act-pop-head" },
            filterBar,
            h(
              "button",
              {
                class: "stage-icon-btn",
                type: "button",
                title: t.closeActions,
                "aria-label": t.closeActions,
                onclick: closePop,
              },
              closeSmallIcon(),
            ),
          ),
          popGrid,
        );
        dockEl.append(popEl);
        moreBtn.classList.add("on");
        moreBtn.setAttribute("aria-expanded", "true");
        closeActPopover = closePop;
        document.addEventListener("pointerdown", onOutsideDown, true);
        document.addEventListener("keydown", onEscKey);
      });

      return dockScrollRow(
        strengthBtn,
        !isStatic
          ? h(
              "button",
              {
                class: "btn action-btn",
                type: "button",
                onclick: () => {
                  if (pose.paused) {
                    pose.paused = false;
                    player.play();
                    draw();
                  }
                  player.blink();
                },
              },
              h("span", { class: "btn-icon" }, eyeIcon()),
              h("span", {}, t.blink),
            )
          : undefined,
        h("span", { class: "dock-sep", "aria-hidden": "true" }),
        ...QUICK_ACTION_IDS.filter((id) => actionNames[id]).map((id) => makeActBtn(id)),
        customRecentBox,
        h("span", { class: "dock-sep", "aria-hidden": "true" }),
        moreBtn,
      );
    }

    if (tab === "gaze") {
      const look = choices(
        Object.entries(t.lookAt),
        pose.look,
        (id) => {
          pose.look = id;
          applyLook(id);
        },
        "segmented",
      );
      const dozeBtn = h(
        "button",
        {
          class: "btn dock-toggle" + (pose.doze ? " on" : ""),
          type: "button",
          "aria-pressed": String(pose.doze),
          onclick: () => {
            pose.doze = !pose.doze;
            player.setAway(pose.doze);
            dozeBtn.classList.toggle("on", pose.doze);
            dozeBtn.setAttribute("aria-pressed", String(pose.doze));
          },
        },
        h("span", { class: "btn-icon" }, moonIcon()),
        h("span", {}, t.doze),
      );
      return dockScrollRow(look, h("span", { class: "dock-sep", "aria-hidden": "true" }), dozeBtn);
    }

    const line = dockScrollRow();
    const clearPlaying = () => {
      for (const el of line.querySelectorAll(".voice-btn.playing")) el.classList.remove("playing");
    };
    const ensurePlaying = () => {
      if (pose.paused) {
        pose.paused = false;
        player.play();
        draw();
      }
    };
    const ttsMuted = c.tts === false;
    const ttsBtn = h(
      "button",
      {
        class: "btn voice-btn",
        type: "button",
        disabled: ttsMuted || !speechApi,
        title: ttsMuted ? t.ttsMuted : t.testVoice,
        onclick: () => {
          ensurePlaying();
          clearPlaying();
          auditionTts(c, ttsBtn);
        },
      },
      h("span", { class: "btn-icon" }, speakerIcon()),
      h("span", {}, ttsMuted ? t.ttsMuted : t.testVoice),
    );
    line.append(ttsBtn, h("span", { class: "dock-sep", "aria-hidden": "true" }));

    const playUrl = (urlPromise, btn) => async () => {
      ensurePlaying();
      stopAllSpeech();
      clearPlaying();
      const url = await urlPromise;
      if (!url) return;
      speech.unlock();
      btn.classList.add("playing");
      speech.say(url, {
        onEnd: () => btn.classList.remove("playing"),
        onFail: () => btn.classList.remove("playing"),
      });
    };

    const modelStem = c.model ? c.model.split("/").pop().replace(/\.livliv$/i, "").toLowerCase() : "";
    const charName = (c.name || "").toLowerCase();
    const projectVoices = [...state.voices].sort((a, b) => {
      const aName = a.split("/").pop().toLowerCase();
      const bName = b.split("/").pop().toLowerCase();
      const aMatch = (modelStem && aName.includes(modelStem)) || (charName && aName.includes(charName)) ? 0 : 1;
      const bMatch = (modelStem && bName.includes(modelStem)) || (charName && bName.includes(charName)) ? 0 : 1;
      return aMatch - bMatch || aName.localeCompare(bName);
    });
    for (const path of projectVoices) {
      const label = path.split("/").pop().replace(/\.[^.]+$/, "");
      const btn = h(
        "button",
        { class: "btn voice-btn", type: "button", title: path },
        h("span", { class: "btn-icon" }, speakerIcon()),
        h("span", {}, label),
      );
      btn.addEventListener("click", playUrl(voiceUrlFor(path), btn));
      line.append(btn);
    }
    if (projectVoices.length) line.append(h("span", { class: "dock-sep", "aria-hidden": "true" }));
    for (const [voice, label] of Object.entries(t.voices)) {
      const btn = h("button", { class: "btn voice-btn", type: "button" }, h("span", { class: "btn-icon" }, speakerIcon()), h("span", {}, label));
      btn.addEventListener("click", playUrl(Promise.resolve(new URL(`./voices/sample-${voice}.mp3`, import.meta.url).href), btn));
      line.append(btn);
    }
    return line;
  };

  const dockBody = h("div", { class: "dock-body" });
  const tabEntries = allowedTabs.map((k) => [k, t.dockTabs[k]]);
  const tabCountFor = (key) => {
    if (key === "toggles" && hasToggles) return info.toggles.length;
    if (key === "act") return Object.keys(actionNames).length;
    if (key === "scene") return state.bgs.length;
    return 0;
  };
  const tabButtons = tabEntries.map(([key, label]) => {
    const count = tabCountFor(key);
    return h(
      "button",
      {
        class: "dock-tab" + (activeTab === key ? " on" : ""),
        type: "button",
        role: "tab",
        "aria-selected": String(activeTab === key),
        onclick: () => {
          if (state.previewTab === key) return;
          state.previewTab = key;
          tabButtons.forEach((btn, i) => {
            const on = tabEntries[i][0] === key;
            btn.classList.toggle("on", on);
            btn.setAttribute("aria-selected", String(on));
          });
          dockBody.replaceChildren(wrapDockPane(buildBody(), true));
        },
      },
      label,
      count ? h("span", { class: "dock-tab-count" }, String(count)) : undefined,
    );
  });
  const tabs = h("div", { class: "dock-tabs", role: "tablist" }, ...tabButtons);

  let closing = false;
  const dock = h(
    "div",
    { class: "stage-dock" + (entering ? " is-entering" : "") },
    h(
      "div",
      { class: "dock-head" },
      h("span", { class: "dock-spacer", "aria-hidden": "true" }),
      tabs,
      h(
        "button",
        {
          class: "stage-icon-btn",
          type: "button",
          title: t.collapseDock,
          "aria-label": t.collapseDock,
          onclick: () => {
            if (closing) return;
            closing = true;
            closeActPopover?.();
            dock.classList.remove("is-entering");
            dock.classList.add("is-closing");
            const finish = () => {
              state.dockOpen = false;
              saveUiPrefs();
              if (dock.isConnected) dock.replaceWith(stagePreviewDock(c, info, draw, true, staticSprites, stage));
            };
            if (reducedMotion) finish();
            else setTimeout(finish, 170);
          },
        },
        chevronDownIcon(),
      ),
    ),
    dockBody,
  );
  dockEl = dock;
  dockBody.replaceChildren(wrapDockPane(buildBody()));
  return dock;
}

// ---------------------------------------------------------------------------
// Right Inspector: Pure Persistent Editing

function inspectorParts(c, stage, draw) {
  const info = loaded.model === c.model ? loaded.info : undefined;
  const saved = h("span", { class: "saved-note", "aria-live": "polite" });
  const { profileBody, voiceCard, framingCard, effectsCard, tuningCard } = buildEditorCards(c, info, saved, stage);

  return [
    h(
      "section",
      { class: "section" },
      h("div", { class: "section-head" }, h("h2", { class: "section-title" }, t.sectionProfile), saved),
      profileBody,
    ),
    modelCard(c, draw),
    voiceCard,
    framingCard,
    effectsCard,
    tuningCard,
    dialogueThemeCard(stage, draw, saved),
    h(
      "div",
      { class: "inspector-foot" },
      h(
        "button",
        { class: "danger-ghost", type: "button", onclick: () => removeCharacter(c) },
        trashIcon(),
        h("span", {}, t.remove),
      ),
      h(
        "button",
        { class: "btn", type: "button", onclick: () => saveCharacterToLibrary(c) },
        h("span", { class: "btn-icon" }, starIcon()),
        h("span", {}, t.saveToLibrary),
      ),
    ),
  ].filter(Boolean);
}

/** Global project dialogue box theme editor (reads/writes theme.css, live-synced to stage preview). */
function dialogueThemeCard(stage, draw, savedNote) {
  let saveTimer;
  let noteTimer;
  const draft = { ...state.theme };

  const notifySaved = () => {
    savedNote.textContent = t.saved;
    savedNote.classList.add("show");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      savedNote.classList.remove("show");
      savedNote.textContent = "";
    }, 1600);
  };

  const commit = (now = false) => {
    state.theme = { ...draft };
    syncStageDialogueTheme(stage);
    clearTimeout(saveTimer);
    const run = async () => {
      await writeThemeCss(draft);
      notifySaved();
    };
    if (now) run();
    else saveTimer = setTimeout(run, 350);
  };

  const ensurePreview = () => {
    if (!state.showDialogue) {
      state.showDialogue = true;
      if (stage._syncDialogue) stage._syncDialogue();
      else draw();
    }
  };

  const colorPick = (label, key) => {
    const input = h("input", {
      class: "theme-color-input",
      type: "color",
      value: draft[key] || "#ffffff",
      "aria-label": label,
    });
    const chip = h("span", { class: "theme-color-dot", style: `background:${draft[key] || "#ffffff"}` });
    input.addEventListener("input", () => {
      draft[key] = input.value;
      chip.style.background = input.value;
      commit(false);
    });
    input.addEventListener("change", () => commit(true));
    return {
      el: h("label", { class: "theme-color-btn", title: label }, chip, h("span", {}, label), input),
      setValue(v) {
        input.value = v;
        chip.style.background = v;
      },
    };
  };

  const bgPick = colorPick(t.dialogueBgColor, "bgColor");
  const borderPick = colorPick(t.dialogueBorderColor, "borderColor");
  const textPick = colorPick(t.dialogueTextColor, "textColor");

  const opacityCtrl = sliderRow({
    label: t.dialogueOpacity,
    min: 0.2,
    max: 1,
    step: 0.02,
    value: draft.bgOpacity,
    format: (v) => `${Math.round(v * 100)}%`,
    onInput: (v) => {
      draft.bgOpacity = v;
      commit(false);
    },
    onChange: () => commit(true),
  });
  const blurCtrl = sliderRow({
    label: t.dialogueBlur,
    min: 0,
    max: 28,
    step: 1,
    value: draft.blur,
    format: (v) => `${Math.round(v)}px`,
    onInput: (v) => {
      draft.blur = v;
      commit(false);
    },
    onChange: () => commit(true),
  });
  const radiusCtrl = sliderRow({
    label: t.dialogueRadius,
    min: 0,
    max: 40,
    step: 1,
    value: draft.radius,
    format: (v) => `${Math.round(v)}px`,
    onInput: (v) => {
      draft.radius = v;
      commit(false);
    },
    onChange: () => commit(true),
  });
  const textSizeCtrl = sliderRow({
    label: t.dialogueTextSize,
    min: 28,
    max: 52,
    step: 1,
    value: draft.textSize,
    format: (v) => `${Math.round(v)}px`,
    onInput: (v) => {
      draft.textSize = v;
      commit(false);
    },
    onChange: () => commit(true),
  });
  const heightCtrl = sliderRow({
    label: t.dialogueHeight,
    min: 200,
    max: 380,
    step: 5,
    value: draft.height,
    format: (v) => `${Math.round(v)}px`,
    onInput: (v) => {
      draft.height = v;
      commit(false);
    },
    onChange: () => commit(true),
  });

  const syncAllControls = () => {
    bgPick.setValue(draft.bgColor);
    borderPick.setValue(draft.borderColor);
    textPick.setValue(draft.textColor);
    opacityCtrl.setValue(draft.bgOpacity);
    blurCtrl.setValue(draft.blur);
    radiusCtrl.setValue(draft.radius);
    textSizeCtrl.setValue(draft.textSize);
    heightCtrl.setValue(draft.height);
  };

  const applyPreset = (id) => {
    const p = DIALOGUE_PRESETS[id];
    if (!p) return;
    Object.assign(draft, p);
    syncAllControls();
    ensurePreview();
    commit(true);
  };

  const presetRow = h(
    "div",
    { class: "chips" },
    ...Object.entries(t.dialoguePresets).map(([id, label]) =>
      h(
        "button",
        {
          class: "chip",
          type: "button",
          onclick: () => applyPreset(id),
        },
        label,
      ),
    ),
  );

  const resetBtn = h(
    "button",
    {
      class: "sub-reset-btn",
      type: "button",
      onclick: () => applyPreset("soft"),
    },
    t.resetDefaults,
  );

  const body = h(
    "div",
    { class: "sub-panel-body" },
    h("div", { class: "quiet" }, t.dialogueThemeHint),
    presetRow,
    h("div", { class: "theme-colors" }, bgPick.el, borderPick.el, textPick.el),
    opacityCtrl.el,
    blurCtrl.el,
    radiusCtrl.el,
    textSizeCtrl.el,
    heightCtrl.el,
    h("div", { class: "sub-panel-foot" }, resetBtn),
  );

  const card = h(
    "details",
    { class: "section-details", open: state.openPanels.dialogueTheme },
    h(
      "summary",
      { class: "section-details-head" },
      h(
        "span",
        { class: "section-details-title-wrap" },
        h("span", { class: "section-title" }, t.dialogueThemeSection),
        h("span", { class: "section-scope-badge" }, t.dialogueThemeBadge),
      ),
    ),
    body,
  );
  card.addEventListener("toggle", () => {
    state.openPanels.dialogueTheme = card.open;
    if (card.open && !state.showDialogue) {
      state.showDialogue = true;
      if (stage._syncDialogue) stage._syncDialogue();
      else draw();
    }
  });
  return card;
}

/** Persistent visual card: LivLiv model, static multi-expression sprites, or text-only. */
function modelCard(c, draw) {
  const sprites = spritesOf(c);
  const spriteEntries = Object.entries(sprites).sort(([a], [b]) => (a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b)));
  const isStatic = hasSprites(c);
  const modelName = c.model ? c.model.split("/").pop() : "";
  const badge = modelName
    ? h("span", { class: "model-badge", title: c.model }, modelName)
    : isStatic
      ? h("span", { class: "model-badge" }, t.spriteCount(spriteEntries.length))
      : undefined;

  const updateSprites = async (nextMap, removedPaths = []) => {
    const live = state.file?.characters.find((x) => x.name === c.name);
    if (!live) return;
    delete live.sprite;
    delete c.sprite;
    if (Object.keys(nextMap).length) {
      live.sprites = nextMap;
      c.sprites = nextMap;
    } else {
      delete live.sprites;
      delete c.sprites;
    }
    await writeCast();
    if (removedPaths.length) await deleteUnreferencedAssets(removedPaths);
    await read();
    render();
  };

  let spriteListEl;
  if (isStatic) {
    const activeKey = pose.expr && sprites[pose.expr] ? pose.expr : "default";
    spriteListEl = h(
      "div",
      { class: "sprite-list" },
      ...spriteEntries.map(([key, path]) => {
        const thumbImg = h("img", { alt: key });
        spriteUrlFor(path).then((url) => {
          if (url && thumbImg.isConnected) thumbImg.src = url;
        });
        const isDefault = key === "default";
        const previewThis = () => {
          pose.expr = isDefault ? null : key;
          draw();
        };
        let keyEl;
        if (isDefault) {
          keyEl = h("span", { class: "sprite-default-badge" }, t.spriteDefault);
        } else {
          const keyInput = h("input", {
            class: "sprite-key-input",
            type: "text",
            value: key,
            placeholder: t.spriteExprPlaceholder,
            "aria-label": t.spriteExprPlaceholder,
          });
          const commitKey = async () => {
            const nextKey = sanitizeExprKey(keyInput.value);
            if (!nextKey || nextKey === key) {
              keyInput.value = key;
              return;
            }
            if (nextKey === "default" || sprites[nextKey]) {
              keyInput.value = key;
              host.request("ui.toast", { message: t.spriteKeyTaken, tone: "warning" }).catch(() => {});
              return;
            }
            const nextMap = {};
            for (const [k, v] of Object.entries(sprites)) nextMap[k === key ? nextKey : k] = v;
            if (pose.expr === key) pose.expr = nextKey;
            await updateSprites(nextMap);
          };
          keyInput.addEventListener("change", commitKey);
          keyInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") keyInput.blur();
          });
          keyEl = keyInput;
        }

        const setDefaultBtn = !isDefault
          ? h(
              "button",
              {
                class: "sprite-icon-btn",
                type: "button",
                title: t.spriteSetDefault,
                "aria-label": t.spriteSetDefault,
                onclick: async () => {
                  const nextMap = { ...sprites };
                  const oldDefault = nextMap.default;
                  nextMap.default = path;
                  delete nextMap[key];
                  if (oldDefault) {
                    const fallbackKey = inferSpriteKey(oldDefault.split("/").pop(), new Set(Object.keys(nextMap)));
                    nextMap[fallbackKey] = oldDefault;
                  }
                  pose.expr = null;
                  await updateSprites(nextMap);
                },
              },
              starIcon(),
            )
          : undefined;

        const removeBtn = h(
          "button",
          {
            class: "sprite-icon-btn danger",
            type: "button",
            title: t.spriteRemove,
            "aria-label": t.spriteRemove,
            onclick: async () => {
              const nextMap = { ...sprites };
              delete nextMap[key];
              if (isDefault && Object.keys(nextMap).length) {
                const [firstKey, firstPath] = Object.entries(nextMap)[0];
                delete nextMap[firstKey];
                nextMap.default = firstPath;
              }
              if (pose.expr === key) pose.expr = null;
              await updateSprites(nextMap, [path]);
            },
          },
          closeSmallIcon(),
        );

        return h(
          "div",
          { class: "sprite-row" + (activeKey === key ? " active" : ""), "data-key": key },
          h("button", { class: "sprite-thumb", type: "button", title: path, onclick: previewThis }, thumbImg),
          h("div", { class: "sprite-key-wrap" }, keyEl),
          h("div", { class: "sprite-row-actions" }, setDefaultBtn, removeBtn),
        );
      }),
    );
  }

  const card = h(
    "section",
    { class: "section" },
    h("div", { class: "section-head" }, h("h2", { class: "section-title" }, t.sectionModel), badge),
    !c.model && !isStatic ? h("div", { class: "quiet" }, t.noModelBindHint) : undefined,
    spriteListEl,
    h(
      "div",
      { class: "model-actions" },
      isStatic
        ? fileTriggerButton(
            {
              className: "btn",
              accept: IMAGE_ACCEPT,
              multiple: true,
              onFiles: (files) => importSpritesFor(c, files),
            },
            h("span", { class: "btn-icon" }, imageIcon()),
            h("span", {}, t.addSprites),
          )
        : h(
            "button",
            { class: "btn", type: "button", onclick: () => openGallery({ mode: "replace", target: c }) },
            h("span", { class: "btn-icon" }, swapIcon()),
            h("span", {}, c.model ? t.replaceModel : t.bindModel),
          ),
      isStatic
        ? h(
            "button",
            { class: "btn", type: "button", onclick: () => openGallery({ mode: "replace", target: c }) },
            h("span", { class: "btn-icon" }, swapIcon()),
            h("span", {}, t.switchToLivliv),
          )
        : fileTriggerButton(
            {
              className: "btn",
              accept: IMAGE_ACCEPT,
              multiple: true,
              onFiles: (files) => importSpritesFor(c, files),
            },
            h("span", { class: "btn-icon" }, imageIcon()),
            h("span", {}, t.importSprites),
          ),
      !isStatic
        ? fileTriggerButton(
            {
              className: "btn",
              title: t.importLivlivTitle,
              multiple: true,
              onFiles: (files) => handleImportedFiles(files, { mode: "replace", target: c, allowImages: true }),
            },
            h("span", { class: "btn-icon" }, uploadIcon()),
            h("span", {}, t.importLivliv),
          )
        : undefined,
      c.model || isStatic
        ? h(
            "button",
            { class: "sub-reset-btn", type: "button", onclick: () => detachModel(c) },
            t.detachModel,
          )
        : undefined,
    ),
    isStatic && spriteEntries.length <= 2 ? h("div", { class: "quiet" }, t.spriteHint) : undefined,
  );

  bindFileDropZone(card, (files) => handleImportedFiles(files, { mode: "replace", target: c, allowImages: true }));
  return card;
}

/** Buttons of which one is chosen at a time: [[value, label, note]]. */
function choices(options, current, pick, variant = "chips") {
  const box = h("div", { class: variant });
  const itemClass = variant === "segmented" ? "seg-btn" : "chip";
  for (const [value, label, note] of options) {
    box.append(
      h(
        "button",
        {
          class: itemClass + (value === current ? " on" : ""),
          type: "button",
          "aria-pressed": String(value === current),
          onclick: (event) => {
            pick(value);
            for (const other of box.children) {
              other.classList.toggle("on", other === event.currentTarget);
              other.setAttribute("aria-pressed", String(other === event.currentTarget));
            }
          },
        },
        label,
        note ? h("span", { class: "chip-note" }, note) : undefined,
      ),
    );
  }
  return box;
}

/** Build a compact range slider row with live formatted readout. */
function sliderRow({ label, min, max, step, value, format, onInput, onChange }) {
  const readout = h("span", { class: "slider-val" }, format(value));
  const input = h("input", {
    class: "slider-input",
    type: "range",
    min: String(min),
    max: String(max),
    step: String(step),
    value: String(value),
  });
  input.addEventListener("input", () => {
    const v = Number(input.value);
    readout.textContent = format(v);
    onInput(v);
  });
  if (onChange) input.addEventListener("change", () => onChange(Number(input.value)));
  return {
    el: h(
      "label",
      { class: "slider-row" },
      h("span", { class: "slider-label", title: label }, label),
      input,
      readout,
    ),
    setValue(v) {
      input.value = String(v);
      readout.textContent = format(v);
    },
  };
}

/** Build all persistent editing cards sharing one debounced save handler. */
function buildEditorCards(c, info, savedNote, stage) {
  let timer;
  let noteTimer;
  const isHtml = isHtmlModel(c.model);
  const defScale = isHtml ? 1 : DEFAULT_SCALE;
  const defY = isHtml ? 0 : DEFAULT_Y;
  const extra = loaded.model === c.model ? loaded.extra : undefined;
  const baseTuning = baseTuningForExtra(extra);
  const draft = {
    persona: c.persona ?? "",
    color: c.color ?? COLORS[0],
    scale: Number.isFinite(Number(c.scale)) ? Number(c.scale) : defScale,
    y: Number.isFinite(Number(c.y)) ? Number(c.y) : defY,
    fit: c.fit ?? DEFAULT_FIT,
    tuning: sanitizeTuningForExtra(c.tuning, extra),
    tts: c.tts !== false,
    ttsVoice: c.ttsVoice ?? "",
    ttsPitch: Number.isFinite(Number(c.ttsPitch)) ? Number(c.ttsPitch) : 1,
    ttsRate: Number.isFinite(Number(c.ttsRate)) ? Number(c.ttsRate) : 1,
  };
  const saved = () => {
    savedNote.textContent = t.saved;
    savedNote.classList.add("show");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      savedNote.classList.remove("show");
      savedNote.textContent = "";
    }, 1600);
  };
  const liveOf = () => state.file?.characters.find((x) => x.name === c.name);
  const namePreview = h("span", { class: "name-preview", style: `--who:${draft.color}` }, c.name);

  const syncColorVisuals = (hex) => {
    namePreview.style.setProperty("--who", hex);
    stage.style.setProperty("--who", hex);
    const selectedItem = app.querySelector(".cast-item.selected");
    selectedItem?.style.setProperty("--who", hex);
    selectedItem?.querySelector(".portrait")?.style.setProperty("--who", hex);
  };

  const compactTuning = (obj) => {
    const out = {};
    for (const k of ALL_TUNING_KEYS) {
      if (obj[k] === undefined) continue;
      const v = Math.round((Number(obj[k]) || 0) * 100) / 100;
      const defVal = Math.round((Number(baseTuning[k] ?? 1) || 0) * 100) / 100;
      if (Math.abs(v - defVal) > 0.005) out[k] = Math.round(v * 10) / 10;
    }
    for (const k of EFFECT_KEYS) {
      if (obj[k] === undefined) continue;
      if (extra?.legacyFaceCutout && LEGACY_FACE_SHADER_KEYS.includes(k)) continue;
      if (extra && !extra.hasEyeShine && k === "eyeShine") continue;
      const raw = Number(obj[k]) || 0;
      const v = k === "eyeShine" ? (raw > 0 ? 1 : 0) : Math.round(raw * 10) / 10;
      const defRaw = Number(baseTuning[k] ?? 0) || 0;
      const defVal = k === "eyeShine" ? (defRaw > 0 ? 1 : 0) : Math.round(defRaw * 10) / 10;
      if (Math.abs(v - defVal) > 0.005) out[k] = v;
    }
    return Object.keys(out).length ? out : undefined;
  };

  const save = (now = false) => {
    clearTimeout(timer);
    const run = async () => {
      const live = liveOf();
      if (!live) return;
      const nextPersona = draft.persona.trim();
      const nextColor = draft.color;
      const nextScale = Math.abs(draft.scale - defScale) > 0.001 ? Math.round(draft.scale * 100) / 100 : undefined;
      const nextY = Math.abs(draft.y - defY) > 0.001 ? Math.round(draft.y * 100) / 100 : undefined;
      const nextFit = draft.fit && draft.fit !== DEFAULT_FIT ? draft.fit : undefined;
      const nextTuning = compactTuning(draft.tuning);
      const nextTts = draft.tts ? undefined : false;
      const nextTtsVoice = draft.ttsVoice ? draft.ttsVoice : undefined;
      const nextTtsPitch = Math.abs(draft.ttsPitch - 1) > 0.001 ? Math.round(draft.ttsPitch * 100) / 100 : undefined;
      const nextTtsRate = Math.abs(draft.ttsRate - 1) > 0.001 ? Math.round(draft.ttsRate * 100) / 100 : undefined;

      const same =
        nextPersona === (live.persona ?? "") &&
        nextColor === live.color &&
        nextScale === live.scale &&
        nextY === live.y &&
        nextFit === live.fit &&
        nextTts === live.tts &&
        nextTtsVoice === live.ttsVoice &&
        nextTtsPitch === live.ttsPitch &&
        nextTtsRate === live.ttsRate &&
        JSON.stringify(nextTuning ?? null) === JSON.stringify(live.tuning ?? null);
      if (same) return;

      for (const target of [live, c]) {
        target.persona = nextPersona;
        target.color = nextColor;
        if (nextScale !== undefined) target.scale = nextScale;
        else delete target.scale;
        if (nextY !== undefined) target.y = nextY;
        else delete target.y;
        if (nextFit !== undefined) target.fit = nextFit;
        else delete target.fit;
        if (nextTuning !== undefined) target.tuning = nextTuning;
        else delete target.tuning;
        if (nextTts !== undefined) target.tts = nextTts;
        else delete target.tts;
        if (nextTtsVoice !== undefined) target.ttsVoice = nextTtsVoice;
        else delete target.ttsVoice;
        if (nextTtsPitch !== undefined) target.ttsPitch = nextTtsPitch;
        else delete target.ttsPitch;
        if (nextTtsRate !== undefined) target.ttsRate = nextTtsRate;
        else delete target.ttsRate;
      }

      await writeCast();
      saved();
      syncColorVisuals(c.color);
      const sub = app.querySelector(".cast-item.selected .cast-sub");
      if (sub) sub.textContent = castSubtext(c);
    };
    if (now) run();
    else timer = setTimeout(run, 500);
  };

  const nameInput = h("omg-input", { label: t.name, value: c.name, hint: t.nameHint });
  const others = () => (state.file?.characters ?? []).filter((x) => x.name !== c.name).map((x) => x.name);
  const problemOf = (name) => {
    const why = nameProblem(name, others());
    return why ? t.nameProblems[why] : "";
  };
  const syncDialogueName = (name) => {
    const dlgName = stage.querySelector(".stage-dialogue-name");
    const dlgText = stage.querySelector(".stage-dialogue-text");
    if (dlgName) dlgName.textContent = name;
    if (dlgText) dlgText.textContent = t.dialogueSample(name);
  };
  nameInput.addEventListener("input", () => {
    const trimmed = nameInput.value.trim();
    const why = problemOf(trimmed);
    if (why) nameInput.setAttribute("error", why);
    else nameInput.removeAttribute("error");
    const shown = trimmed || c.name;
    namePreview.textContent = shown;
    syncDialogueName(shown);
  });
  nameInput.addEventListener("change", async () => {
    const name = nameInput.value.trim();
    if (name === c.name || problemOf(name)) return;
    const live = liveOf();
    if (!live) return;
    try {
      await renameCharacter(live, name);
    } catch (error) {
      nameInput.setAttribute("error", t.renameFailed(error?.message ?? String(error)));
      return;
    }
    c.name = name;
    state.selected = name;
    saved();
    namePreview.textContent = name;
    syncDialogueName(name);
    const item = app.querySelector(".cast-item.selected .cast-name");
    if (item) {
      item.textContent = name;
      item.setAttribute("title", name);
    }
  });

  // Preset swatches + custom native color input
  const swatches = h("div", { class: "swatches" });
  const colorInput = h("input", {
    type: "color",
    class: "color-custom-input",
    value: draft.color,
    "aria-label": t.customColor,
    title: t.customColor,
  });
  const customWrap = h("label", { class: "swatch custom", title: t.customColor }, colorInput);

  const updateSwatchSelection = (hex) => {
    const lower = hex.toLowerCase();
    let matched = false;
    for (const btn of swatches.querySelectorAll(".swatch.preset")) {
      const on = btn.dataset.color.toLowerCase() === lower;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
      if (on) matched = true;
    }
    customWrap.classList.toggle("on", !matched);
    customWrap.style.setProperty("--swatch", hex);
    colorInput.value = hex;
  };

  for (const hex of COLORS) {
    swatches.append(
      h("button", {
        class: "swatch preset",
        type: "button",
        "data-color": hex,
        style: `--swatch:${hex}`,
        "aria-label": hex,
        onclick: () => {
          draft.color = hex;
          updateSwatchSelection(hex);
          syncColorVisuals(hex);
          save(true);
        },
      }),
    );
  }
  colorInput.addEventListener("input", () => {
    draft.color = colorInput.value;
    updateSwatchSelection(draft.color);
    syncColorVisuals(draft.color);
  });
  colorInput.addEventListener("change", () => save(true));
  swatches.append(customWrap);
  updateSwatchSelection(draft.color);

  const colorField = h(
    "div",
    { class: "field-block" },
    h("div", { class: "field-head" }, h("span", { class: "field-label" }, t.color), namePreview),
    swatches,
  );

  const persona = h("omg-textarea", { label: t.persona, rows: "4", value: draft.persona, placeholder: t.personaHint });
  persona.addEventListener("input", () => ((draft.persona = persona.value), save()));
  persona.addEventListener("change", () => save(true));

  const profileBody = h("div", { class: "story" }, nameInput, colorField, persona);

  let framingCard;
  let effectsCard;
  let tuningCard;

  const isLiveReady = Boolean(info && player);
  const isStatic = hasSprites(c);
  if (isLiveReady || isStatic || isHtml) {
    // Card: Default Framing (open by default)
    const scaleCtrl = sliderRow({
      label: t.scale,
      min: 0.6,
      max: 1.4,
      step: 0.02,
      value: draft.scale,
      format: (v) => `${v.toFixed(2)}×`,
      onInput: (v) => {
        draft.scale = v;
        if (isLiveReady) player.view.zoom = v;
        else if (isHtml) applyStageL2dFraming(c, { scale: v, y: draft.y });
        else applyStageSpriteFraming(c, { scale: v, y: draft.y });
        save();
      },
      onChange: () => save(true),
    });
    const yCtrl = sliderRow({
      label: t.offsetY,
      min: -0.3,
      max: 0.3,
      step: 0.01,
      value: draft.y,
      format: (v) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)),
      onInput: (v) => {
        draft.y = v;
        if (isLiveReady) player.view.y = v;
        else if (isHtml) applyStageL2dFraming(c, { scale: draft.scale, y: v });
        else applyStageSpriteFraming(c, { scale: draft.scale, y: v });
        save();
      },
      onChange: () => save(true),
    });

    const framingBody = h("div", { class: "sub-panel-body" }, scaleCtrl.el, yCtrl.el);
    let fitBox;
    if (isLiveReady && info.fullBody) {
      fitBox = choices(
        Object.entries(t.fit),
        draft.fit,
        (id) => {
          draft.fit = id;
          pose.fit = id;
          player.view.fit = id;
          save(true);
        },
        "segmented",
      );
      framingBody.append(h("div", { class: "inline-subrow" }, h("span", { class: "slider-label" }, t.framing), fitBox));
    }

    const resetFramingBtn = h(
      "button",
      {
        class: "sub-reset-btn",
        type: "button",
        onclick: () => {
          draft.scale = defScale;
          draft.y = defY;
          draft.fit = DEFAULT_FIT;
          pose.fit = DEFAULT_FIT;
          scaleCtrl.setValue(defScale);
          yCtrl.setValue(defY);
          if (isLiveReady) {
            player.view.zoom = defScale;
            player.view.y = defY;
            player.view.fit = DEFAULT_FIT;
          } else if (isHtml) {
            applyStageL2dFraming(c, { scale: defScale, y: defY });
          } else {
            applyStageSpriteFraming(c, { scale: defScale, y: defY });
          }
          if (fitBox) {
            const keys = Object.keys(t.fit);
            [...fitBox.children].forEach((btn, i) => {
              const on = keys[i] === DEFAULT_FIT;
              btn.classList.toggle("on", on);
              btn.setAttribute("aria-pressed", String(on));
            });
          }
          save(true);
        },
      },
      t.resetDefaults,
    );
    framingBody.append(h("div", { class: "sub-panel-foot" }, resetFramingBtn));

    framingCard = h(
      "details",
      { class: "section-details", open: state.openPanels.framing },
      h("summary", { class: "section-details-head" }, h("span", { class: "section-title" }, t.defaultFraming)),
      framingBody,
    );
    framingCard.addEventListener("toggle", () => {
      state.openPanels.framing = framingCard.open;
    });
  }

  if (isLiveReady) {
    // Card: LivLiv 0.7 Motion & Shader Effects (unlocks 3D face shaders on 4.3 hole-face models like Nana)
    const isLegacyFace = Boolean(extra?.legacyFaceCutout);
    const canEyeShine = Boolean(extra?.hasEyeShine);
    const activeEffectSliders = (isLegacyFace ? UNIVERSAL_EFFECT_SLIDERS : EFFECT_SLIDER_KEYS).filter(
      (k) => k !== "fullBodyWave" || info.fullBody || (draft.tuning.fullBodyWave ?? 0) > 0,
    );
    const effectCtrls = new Map();
    let eyeShineSwitch;
    if (canEyeShine) {
      const eyeShineOn = (draft.tuning.eyeShine ?? 0) > 0;
      eyeShineSwitch = h("omg-switch", { "aria-label": t.effectNames.eyeShine, checked: eyeShineOn });
      eyeShineSwitch.addEventListener("change", () => {
        const v = eyeShineSwitch.checked ? 1 : 0;
        draft.tuning.eyeShine = v;
        player.setTuning({ eyeShine: v });
        save(true);
      });
    }

    const applyEffectBatch = (value) => {
      const patch = {};
      for (const k of EFFECT_KEYS) {
        const blocked =
          (k === "fullBodyWave" && !info.fullBody) ||
          (isLegacyFace && LEGACY_FACE_SHADER_KEYS.includes(k)) ||
          (k === "eyeShine" && !canEyeShine);
        const recVal = k === "shading" && (baseTuning.shading ?? 0) > 0 ? baseTuning.shading : value;
        const nextVal = value > 0 ? (blocked ? 0 : recVal) : 0;
        draft.tuning[k] = nextVal;
        patch[k] = nextVal;
      }
      if (eyeShineSwitch) eyeShineSwitch.checked = patch.eyeShine > 0;
      for (const [k, ctrl] of effectCtrls) ctrl.setValue(patch[k] ?? 0);
      player.setTuning(patch);
      save(true);
    };

    const effectsBody = h(
      "div",
      { class: "sub-panel-body" },
      h("div", { class: "quiet" }, t.effectsHint),
      h(
        "div",
        { class: "fx-preset-bar" },
        h(
          "button",
          {
            class: "btn accent-soft",
            type: "button",
            onclick: () => applyEffectBatch(1),
          },
          h("span", { class: "btn-icon" }, starIcon()),
          h("span", {}, t.effectsEnableRecommended),
        ),
        h(
          "button",
          {
            class: "sub-reset-btn",
            type: "button",
            onclick: () => applyEffectBatch(0),
          },
          t.effectsDisableAll,
        ),
      ),
      eyeShineSwitch
        ? h("div", { class: "switch-row" }, h("span", { class: "slider-label" }, t.effectNames.eyeShine), eyeShineSwitch)
        : undefined,
    );

    for (const key of activeEffectSliders) {
      const ctrl = sliderRow({
        label: t.effectNames[key] ?? key,
        min: 0,
        max: 1.5,
        step: 0.1,
        value: draft.tuning[key] ?? 0,
        format: (v) => `${Math.round(v * 100)}%`,
        onInput: (v) => {
          draft.tuning[key] = v;
          player.setTuning({ [key]: v });
          save();
        },
        onChange: () => save(true),
      });
      effectCtrls.set(key, ctrl);
      effectsBody.append(ctrl.el);
    }
    if (isLegacyFace) {
      effectsBody.append(h("div", { class: "quiet" }, t.effectsLegacyNote));
    }

    effectsCard = h(
      "details",
      { class: "section-details", open: state.openPanels.effects },
      h(
        "summary",
        { class: "section-details-head" },
        h(
          "span",
          { class: "section-details-title-wrap" },
          h("span", { class: "section-title" }, t.effectsSection),
          h("span", { class: "section-scope-badge accent" }, t.effectsBadge),
        ),
      ),
      effectsBody,
    );
    effectsCard.addEventListener("toggle", () => {
      state.openPanels.effects = effectsCard.open;
    });

    // Card: Motion Feel Tuning (collapsible)
    const hasSoftParts = Boolean(info.parts?.length || loaded.extra?.parts?.length);
    const activeTuningKeys = hasSoftParts ? ALL_TUNING_KEYS : TUNING_KEYS;
    const tuningCtrls = new Map();
    const tuningBody = h("div", { class: "sub-panel-body" });
    for (const key of activeTuningKeys) {
      const ctrl = sliderRow({
        label: t.tuningNames[key] ?? key,
        min: 0,
        max: 2,
        step: 0.1,
        value: draft.tuning[key] ?? baseTuning[key] ?? 1,
        format: (v) => `${Math.round(v * 100)}%`,
        onInput: (v) => {
          draft.tuning[key] = v;
          player.setTuning({ [key]: v });
          save();
        },
        onChange: () => save(true),
      });
      tuningCtrls.set(key, ctrl);
      tuningBody.append(ctrl.el);
    }
    const resetTuningBtn = h(
      "button",
      {
        class: "sub-reset-btn",
        type: "button",
        onclick: () => {
          const patch = {};
          for (const k of ALL_TUNING_KEYS) {
            const defVal = baseTuning[k] ?? 1;
            draft.tuning[k] = defVal;
            patch[k] = defVal;
            tuningCtrls.get(k)?.setValue(defVal);
          }
          player.setTuning(patch);
          save(true);
        },
      },
      t.resetDefaults,
    );
    tuningBody.append(h("div", { class: "sub-panel-foot" }, resetTuningBtn));

    tuningCard = h(
      "details",
      { class: "section-details", open: state.openPanels.tuning },
      h("summary", { class: "section-details-head" }, h("span", { class: "section-title" }, t.motionTuning)),
      tuningBody,
    );
    tuningCard.addEventListener("toggle", () => {
      state.openPanels.tuning = tuningCard.open;
    });
  }

  // Card: Character Voice & Speech (collapsible, available for both live & text-only characters)
  const voiceSelect = h("omg-select", { class: "select-input", size: "sm", "aria-label": t.ttsVoice, value: draft.ttsVoice });
  const noVoicesNote = h("div", { class: "quiet" }, t.ttsNoVoices);
  const testVoiceBtn = h(
    "button",
    {
      class: "btn voice-btn",
      type: "button",
      onclick: () =>
        auditionTts(c, testVoiceBtn, {
          voiceName: draft.ttsVoice,
          pitch: draft.ttsPitch,
          rate: draft.ttsRate,
          enabled: draft.tts,
        }),
    },
    h("span", { class: "btn-icon" }, speakerIcon()),
    h("span", {}, t.testVoice),
  );

  const PRESET_VALUES = new Set(["", "female", "male"]);
  const populateVoices = () => {
    const current = draft.ttsVoice;
    const list = listSystemVoices();
    const hasDeviceVoices = Boolean(speechApi && list.length);
    const options = [
      h("option", { value: "" }, t.ttsAuto),
      h("option", { value: "female" }, t.ttsPresetFemale),
      h("option", { value: "male" }, t.ttsPresetMale),
    ];
    const deviceOptions = [];
    const seen = new Set();
    if (current && !PRESET_VALUES.has(current.toLowerCase()) && !list.some((v) => v.name === current)) {
      deviceOptions.push(h("option", { value: current }, t.ttsMissingVoice(current)));
      seen.add(current);
    }
    for (const v of list) {
      if (seen.has(v.name)) continue;
      seen.add(v.name);
      deviceOptions.push(h("option", { value: v.name }, formatVoiceLabel(v)));
    }
    if (deviceOptions.length) {
      options.push(h("option", { value: "__device_header__", disabled: true }, `── ${t.ttsGroupDevice} ──`), ...deviceOptions);
    }
    voiceSelect.setAttribute("value", current);
    voiceSelect.replaceChildren(...options);
    noVoicesNote.style.display = hasDeviceVoices ? "none" : "";
    testVoiceBtn.disabled = !draft.tts || !hasDeviceVoices;
  };
  populateVoices();
  const onVoicesChanged = () => {
    if (!voiceSelect.isConnected) {
      voiceListeners.delete(onVoicesChanged);
      return;
    }
    populateVoices();
  };
  voiceListeners.add(onVoicesChanged);
  voiceSelect.addEventListener("change", () => {
    draft.ttsVoice = voiceSelect.value;
    save(true);
  });

  const pitchCtrl = sliderRow({
    label: t.ttsPitch,
    min: 0.75,
    max: 1.3,
    step: 0.01,
    value: draft.ttsPitch,
    format: (v) => v.toFixed(2),
    onInput: (v) => {
      draft.ttsPitch = v;
      save();
    },
    onChange: () => save(true),
  });
  const rateCtrl = sliderRow({
    label: t.ttsRate,
    min: 0.7,
    max: 1.45,
    step: 0.02,
    value: draft.ttsRate,
    format: (v) => `${v.toFixed(2)}×`,
    onInput: (v) => {
      draft.ttsRate = v;
      save();
    },
    onChange: () => save(true),
  });

  const voiceFields = h(
    "div",
    { class: "voice-fields" + (draft.tts ? "" : " muted") },
    h("div", { class: "select-row" }, h("span", { class: "slider-label" }, t.ttsVoice), voiceSelect),
    pitchCtrl.el,
    rateCtrl.el,
  );

  const ttsSwitch = h("omg-switch", { "aria-label": t.ttsEnable, checked: draft.tts });
  ttsSwitch.addEventListener("change", () => {
    draft.tts = ttsSwitch.checked;
    voiceFields.classList.toggle("muted", !draft.tts);
    testVoiceBtn.disabled = !draft.tts || !speechApi || !listSystemVoices().length;
    if (!draft.tts) stopAllSpeech();
    save(true);
  });

  const resetVoiceBtn = h(
    "button",
    {
      class: "sub-reset-btn",
      type: "button",
      onclick: () => {
        draft.tts = true;
        draft.ttsVoice = "";
        draft.ttsPitch = 1;
        draft.ttsRate = 1;
        ttsSwitch.checked = true;
        voiceFields.classList.remove("muted");
        testVoiceBtn.disabled = !speechApi || !listSystemVoices().length;
        voiceSelect.setAttribute("value", "");
        pitchCtrl.setValue(1);
        rateCtrl.setValue(1);
        save(true);
      },
    },
    t.resetDefaults,
  );

  const voiceBody = h(
    "div",
    { class: "sub-panel-body" },
    h("div", { class: "switch-row" }, h("span", { class: "slider-label" }, t.ttsEnable), ttsSwitch),
    voiceFields,
    h(
      "div",
      { class: "voice-actions" },
      testVoiceBtn,
      fileTriggerButton(
        {
          className: "btn",
          accept: AUDIO_ACCEPT,
          multiple: false,
          onFiles: (files) => importVoiceFile(files[0]),
        },
        h("span", { class: "btn-icon" }, uploadIcon()),
        h("span", {}, t.importVoice),
      ),
      resetVoiceBtn,
    ),
    noVoicesNote,
    state.voices.length ? h("div", { class: "quiet" }, t.projectVoicesHint(state.voices.length)) : undefined,
  );

  const voiceCard = h(
    "details",
    { class: "section-details", open: state.openPanels.voice },
    h("summary", { class: "section-details-head" }, h("span", { class: "section-title" }, t.voiceSection)),
    voiceBody,
  );
  voiceCard.addEventListener("toggle", () => {
    state.openPanels.voice = voiceCard.open;
    if (voiceCard.open) populateVoices();
  });

  return { profileBody, voiceCard, framingCard, effectsCard, tuningCard };
}

function imgToThumbDataUrl(img) {
  if (!img?.complete || !img.naturalWidth) return "";
  try {
    const maxW = 320;
    const maxH = 480;
    const scale = Math.min(1, maxW / (img.naturalWidth || maxW), maxH / (img.naturalHeight || maxH));
    const w = Math.max(1, Math.round((img.naturalWidth || maxW) * scale));
    const hPx = Math.max(1, Math.round((img.naturalHeight || maxH) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = hPx;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, w, hPx);
    const webp = canvas.toDataURL("image/webp", 0.86);
    if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(webp)) return webp;
    return canvas.toDataURL("image/png");
  } catch {
    return "";
  }
}

async function urlToThumbDataUrl(url) {
  if (!url) return "";
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    return imgToThumbDataUrl(img);
  } catch {
    return "";
  }
}

async function captureThumbnailForLibrary(c) {
  if (c.model) {
    const av = await avatarFor(c.model).catch(() => "");
    if (av) {
      const dataUrl = await urlToThumbDataUrl(av);
      if (dataUrl) return dataUrl;
    }
    if (!isHtmlModel(c.model) && player && loaded.model === c.model && loaded.info) {
      try {
        const snap = player.snapshot();
        if (snap) return await urlToThumbDataUrl(snap);
      } catch {}
    }
    if (isHtmlModel(c.model)) {
      try {
        const frame = app.querySelector(".stage-l2d-frame");
        const glCanvas = frame?.contentDocument?.getElementById("gl-canvas");
        if (glCanvas) {
          const snap = glCanvas.toDataURL("image/webp", 0.86);
          if (snap && snap.length > 200) return await urlToThumbDataUrl(snap);
        }
      } catch {}
    }
  } else {
    const sprites = spritesOf(c);
    const first = sprites.default ?? Object.values(sprites)[0];
    if (first) {
      const url = await spriteUrlFor(first).catch(() => "");
      if (url) return await urlToThumbDataUrl(url);
    }
  }
  return "";
}

async function saveCharacterToLibrary(c) {
  const live = state.file?.characters.find((x) => x.name === c.name) ?? c;
  try {
    const thumbDataUrl = await captureThumbnailForLibrary(live);
    await host.userLibrary.save(live, thumbDataUrl);
    host.request("ui.toast", { message: t.savedToLibrary(live.name), tone: "success" }).catch(() => {});
  } catch (err) {
    host.request("ui.toast", { message: t.saveToLibraryFailed(err?.message ?? String(err)), tone: "warning" }).catch(() => {});
  }
}

async function applyUserLibraryItem(item, { mode = "add", target } = {}) {
  const applied = await host.userLibrary.apply(item.id, item.name);
  const meta = applied.character ?? item;
  if (mode === "replace" && target) {
    const live = state.file?.characters.find((x) => x.name === target.name);
    if (!live) return;
    const oldAssets = [live.model, ...Object.values(spritesOf(live))];
    delete live.model;
    delete live.sprite;
    delete live.sprites;
    delete live.live2d;
    delete target.model;
    delete target.sprite;
    delete target.sprites;
    delete target.live2d;
    if (applied.model) {
      live.model = applied.model;
      target.model = applied.model;
      if (meta.live2d && typeof meta.live2d === "object") {
        live.live2d = structuredClone(meta.live2d);
        target.live2d = structuredClone(meta.live2d);
      }
    } else if (applied.sprites && Object.keys(applied.sprites).length) {
      live.sprites = applied.sprites;
      target.sprites = applied.sprites;
    }
    await writeCast();
    const keep = new Set([applied.model, ...Object.values(applied.sprites ?? {})].filter(Boolean));
    await deleteUnreferencedAssets(oldAssets.filter((p) => !keep.has(p)));
    loaded = { model: undefined };
    pose.expr = null;
    await read();
    render();
    host.request("ui.toast", { message: t.modelUpdated(target.name), tone: "success" }).catch(() => {});
    return;
  }
  if (!state.file) state.file = { characters: [] };
  const name = uniqueName(meta.name || t.newTextCharName);
  const entry = {
    name,
    color: meta.color || nextColor(),
    persona: meta.persona || "",
    ...(applied.model ? { model: applied.model } : {}),
    ...(applied.sprites && Object.keys(applied.sprites).length ? { sprites: applied.sprites } : {}),
    ...(meta.scale !== undefined ? { scale: meta.scale } : {}),
    ...(meta.y !== undefined ? { y: meta.y } : {}),
    ...(meta.fit ? { fit: meta.fit } : {}),
    ...(meta.tuning && typeof meta.tuning === "object" ? { tuning: structuredClone(meta.tuning) } : {}),
    ...(meta.toggles && typeof meta.toggles === "object" ? { toggles: structuredClone(meta.toggles) } : {}),
    ...(meta.tts === false ? { tts: false } : {}),
    ...(meta.ttsVoice ? { ttsVoice: meta.ttsVoice } : {}),
    ...(meta.ttsPitch !== undefined ? { ttsPitch: meta.ttsPitch } : {}),
    ...(meta.ttsRate !== undefined ? { ttsRate: meta.ttsRate } : {}),
    ...(meta.live2d && typeof meta.live2d === "object" ? { live2d: structuredClone(meta.live2d) } : {}),
  };
  state.file.characters.push(entry);
  await writeCast();
  state.selected = name;
  pose.expr = null;
  await read();
  render();
  host.request("ui.toast", { message: t.added(name), tone: "success" }).catch(() => {});
}

async function openGallery({ mode = "add", target } = {}) {
  const [featuredList, userList] = await Promise.all([
    state.featured.length
      ? Promise.resolve(state.featured)
      : fetch(new URL("../assets/characters/index.json", import.meta.url))
          .then((r) => r.json())
          .then((j) => {
            state.featured = j.characters ?? [];
            return state.featured;
          }),
    host.userLibrary.list().catch(() => []),
  ]);
  const isAdd = mode === "add";
  const dialog = h("omg-dialog", {
    class: "gallery-dialog",
    heading: isAdd ? t.add : t.gallery,
    open: true,
    "close-label": t.close,
  });
  const closeDialog = () => {
    dialog.removeAttribute("open");
    dialog.remove();
  };
  dialog.append(
    h(
      "div",
      { class: "add-char-bar" },
      h("span", { class: "add-char-bar-title" }, t.galleryPresetTitle),
      h(
        "div",
        { class: "add-char-bar-actions" },
        fileTriggerButton(
          {
            className: "add-bar-btn",
            title: t.importAssetDesc,
            multiple: true,
            onFiles: async (files) => {
              closeDialog();
              await handleImportedFiles(files, { mode, target, allowImages: true });
            },
          },
          uploadIcon(),
          h("span", {}, t.importAsset),
        ),
        isAdd
          ? h(
              "button",
              {
                class: "add-bar-btn",
                type: "button",
                title: t.addTextCharDesc,
                onclick: () => {
                  closeDialog();
                  addCharacter({ name: t.newTextCharName });
                },
              },
              h("span", {}, `+ ${t.addTextChar}`),
            )
          : undefined,
      ),
    ),
  );

  const userItems = isAdd ? userList : userList.filter((u) => u.modelFile || (u.spriteFiles && Object.keys(u.spriteFiles).length));
  if (userItems.length) {
    const myGrid = h("omg-grid", { min: "136", gap: "3" });
    const mySection = h(
      "section",
      { class: "gallery-section" },
      h(
        "div",
        { class: "gallery-section-head" },
        h("span", { class: "gallery-section-title" }, t.galleryMyTitle),
        h("span", { class: "gallery-section-note" }, t.galleryMyHint),
      ),
      myGrid,
    );
    const kindBadge = (u) => {
      if (u.kind === "html") return "Live2D";
      if (u.kind === "sprites") return t.staticRole(Object.keys(u.spriteFiles ?? {}).length);
      if (u.kind === "text") return t.textOnlyRole;
      return "LivLiv";
    };
    for (const u of userItems) {
      const tile = h("omg-tile", {
        heading: u.name,
        badge: kindBadge(u),
        ...(u.thumbDataUrl ? { src: u.thumbDataUrl } : {}),
        alt: u.name,
        ratio: "2/3",
        fit: "cover",
        onclick: async () => {
          closeDialog();
          await applyUserLibraryItem(u, { mode, target });
        },
      });
      const delBtn = h(
        "button",
        {
          class: "gallery-tile-del",
          type: "button",
          title: t.removeFromLibraryTitle(u.name),
          "aria-label": t.removeFromLibraryTitle(u.name),
          onclick: async (e) => {
            e.stopPropagation();
            const ok = await host
              .request("ui.confirm", {
                title: t.removeFromLibraryTitle(u.name),
                message: t.removeFromLibraryMessage,
                confirmLabel: t.removeFromLibrary,
              })
              .catch(() => false);
            if (!ok) return;
            await host.userLibrary.remove(u.id);
            wrap.remove();
            if (!myGrid.children.length) mySection.remove();
            host.request("ui.toast", { message: t.removedFromLibrary(u.name), tone: "success" }).catch(() => {});
          },
        },
        closeSmallIcon(),
      );
      const wrap = h("div", { class: "gallery-tile-wrap" }, tile, delBtn);
      myGrid.append(wrap);
    }
    dialog.append(mySection);
  }

  const pickFeatured = (f) => async () => {
    closeDialog();
    const isHtml = f.type === "html";
    const url = isHtml
      ? new URL(f.modelUrl, import.meta.url)
      : new URL(`../assets/characters/${f.id}.livliv`, import.meta.url);
    const blob = await (await fetch(url)).blob();
    const fileBase = isHtml ? `${f.id}_live2d` : f.id;
    if (mode === "replace" && target) {
      await replaceModel(target, { blob, file: fileBase, ext: isHtml ? "html" : "livliv", live2d: f.live2d });
    } else {
      await addCharacter({
        name: f.name,
        blob,
        file: fileBase,
        ext: isHtml ? "html" : "livliv",
        color: f.color,
        persona: f.persona,
        ttsVoice: f.ttsVoice,
        ttsPitch: f.ttsPitch,
        ttsRate: f.ttsRate,
        live2d: f.live2d,
      });
    }
  };

  const live2dPresets = featuredList.filter((f) => f.type === "html");
  const livlivPresets = featuredList.filter((f) => f.type !== "html");

  if (live2dPresets.length) {
    dialog.append(
      h(
        "section",
        { class: "gallery-section" },
        h(
          "div",
          { class: "gallery-section-head" },
          h("span", { class: "gallery-section-title" }, t.galleryLive2dTitle),
          h("span", { class: "gallery-section-note" }, t.galleryLive2dHint),
        ),
        h(
          "omg-grid",
          { min: "136", gap: "3" },
          ...live2dPresets.map((f) =>
            h("omg-tile", {
              heading: f.name,
              badge: "Live2D",
              src: new URL(`../assets/characters/${f.id}.webp`, import.meta.url).href,
              alt: f.name,
              ratio: "2/3",
              fit: "cover",
              onclick: pickFeatured(f),
            }),
          ),
        ),
      ),
    );
  }

  if (livlivPresets.length) {
    dialog.append(
      h(
        "section",
        { class: "gallery-section" },
        h(
          "div",
          { class: "gallery-section-head" },
          h("span", { class: "gallery-section-title" }, t.galleryLivlivTitle),
        ),
        h(
          "omg-grid",
          { min: "136", gap: "3" },
          ...livlivPresets.map((f) =>
            h("omg-tile", {
              heading: f.name,
              badge: f.fullBody ? t.fullBodyBadge : undefined,
              src: new URL(`../assets/characters/${f.id}.webp`, import.meta.url).href,
              alt: f.name,
              ratio: "2/3",
              fit: "cover",
              onclick: pickFeatured(f),
            }),
          ),
        ),
        h("div", { class: "add-char-footnote" }, t.galleryHint),
      ),
    );
  }

  dialog.addEventListener("omg-close", () => dialog.remove());
  document.body.append(dialog);
}

// ---------------------------------------------------------------------------

host.on("files", async ({ paths } = {}) => {
  const isOwnWrite = Date.now() - state.ownWriteAt < 1500;
  if (!paths && Date.now() - state.ownWriteAt < 3000) return;
  if (
    paths &&
    !paths.some(
      (p) =>
        p === CHARACTERS ||
        p === THEME_FILE ||
        p.startsWith("characters/") ||
        p.startsWith("assets/voice/") ||
        p.startsWith("assets/bg/"),
    )
  ) {
    return;
  }
  const visualSig = (c) => c?.model ?? JSON.stringify(c?.sprites ?? c?.sprite ?? null);
  const prevVisuals = new Map((state.file?.characters ?? []).map((c) => [c.name, visualSig(c)]));
  const before = JSON.stringify(state.file);
  const beforeVoices = JSON.stringify(state.voices);
  const beforeBgs = JSON.stringify(state.bgs);
  const beforeTheme = state.themeCss;
  await read();
  if (!isOwnWrite) {
    const nextChars = state.file?.characters ?? [];
    const added = nextChars.find((c) => !prevVisuals.has(c.name));
    if (added) {
      state.selected = added.name;
      pose.expr = null;
      pose.lastAct = null;
    } else {
      const replaced = nextChars.find((c) => prevVisuals.has(c.name) && prevVisuals.get(c.name) !== visualSig(c));
      if (replaced) {
        state.selected = replaced.name;
        loaded = { model: undefined };
        pose.expr = null;
        pose.lastAct = null;
      }
    }
  }
  const models = paths?.filter((p) => p.startsWith("characters/")) ?? [];
  for (const p of models) {
    avatars.delete(p);
    spriteUrls.delete(p);
  }
  const voices = paths?.filter((p) => p.startsWith("assets/voice/")) ?? [];
  for (const p of voices) voiceUrls.delete(p);
  const bgs = paths?.filter((p) => p.startsWith("assets/bg/")) ?? [];
  for (const p of bgs) bgUrls.delete(p);
  if (
    JSON.stringify(state.file) !== before ||
    JSON.stringify(state.voices) !== beforeVoices ||
    JSON.stringify(state.bgs) !== beforeBgs ||
    state.themeCss !== beforeTheme ||
    models.length ||
    voices.length ||
    bgs.length
  ) {
    if (models.includes(loaded.model)) loaded = { model: undefined };
    render();
  }
});

try {
  await loadUiPrefs();
  await read();
  render();
} catch (err) {
  app.replaceChildren(h("div", { class: "empty" }, h("omg-banner", { tone: "bad" }, String(err?.message ?? err))));
}
