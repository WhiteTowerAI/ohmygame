// Single-file HTML Live2D host for Galgame runtime.
// Loads self-contained *_live2d.html players inside transparent same-origin iframes,
// hides the standalone viewer chrome, drives requestAnimationFrame only while on stage,
// and exposes the same actor/player interface as LivLiv & sprite actors.

const EMBED_CSS = `
html, body { background: transparent !important; overflow: hidden !important; margin: 0 !important; padding: 0 !important; }
.top-bar, .side-panel, .stage-hint, .stage-glow, .stage-tint, .loading-overlay, #overlay-canvas { display: none !important; }
.app-shell { width: 100vw !important; height: 100vh !important; display: block !important; }
.workspace { display: block !important; padding: 0 !important; margin: 0 !important; gap: 0 !important; width: 100vw !important; height: 100vh !important; }
.stage-container { width: 100vw !important; height: 100vh !important; background: none !important; border: 0 !important;
  box-shadow: none !important; border-radius: 0 !important; cursor: default !important; }
`;

const PAD = 18;
const CANVAS_W = 1536;
const CANVAS_H = 2048;
const FACE_PX = 54;
const EYE_LINE = 455;
const BOTTOM_FADE = 0.16;

export const HTML_LIVE2D_EXPRESSIONS = [
  "normal",
  "smile",
  "happy",
  "shy",
  "surprised",
  "sad",
  "angry",
  "wink",
  "closed",
  "talk",
];

export function isHtmlLive2D(modelPath) {
  return Boolean(modelPath && /\.html?$/i.test(String(modelPath)));
}

function hasOldWholeBodyBreath(win) {
  try {
    return Array.prototype.some.call(win.document.scripts, (s) => /breathVal\s*\*\s*11\.5/.test(s.textContent || ""));
  } catch {
    return false;
  }
}

function buildMaskGradient(topFade, bottomFade) {
  const stops = [];
  if (topFade > 0) {
    stops.push("transparent 0%", `black ${(topFade * 100).toFixed(1)}%`);
  } else {
    stops.push("black 0%");
  }
  if (bottomFade > 0) {
    stops.push(`black ${((1 - bottomFade) * 100).toFixed(1)}%`, "transparent 100%");
  } else {
    stops.push("black 100%");
  }
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}

// Shared rAF driver for all visible HTML Live2D actors.
const liveActors = new Set();
let driverRunning = false;
let lastDriverTime = 0;

function startDriver() {
  if (driverRunning) return;
  driverRunning = true;
  lastDriverTime = performance.now();
  const tick = (now) => {
    const dt = Math.min(0.1, Math.max(0, (now - lastDriverTime) / 1000));
    lastDriverTime = now;
    for (const a of liveActors) {
      if (!a.shown) continue;
      a._drive(dt, now);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export function createHtmlLive2DActor(id, info, { charsLayer, W, H, state, clamp, playSpriteAct }) {
  const l2d = info.live2d ?? {};
  const fit = l2d.fit ?? { eye: 510, mouth: 625 };
  const eyeMouth = Math.max(40, (fit.mouth ?? 625) - (fit.eye ?? 510));
  const faceScale = Number(l2d.faceScale ?? 1);
  const eyeOffset = Number(l2d.eyeOffset ?? 0);
  const scale = (FACE_PX * faceScale) / eyeMouth;
  const dispW = CANVAS_W * scale;
  const dispH = CANVAS_H * scale;
  const baseTop = EYE_LINE + eyeOffset - (fit.eye ?? 510) * scale;

  const wrap = document.createElement("div");
  wrap.className = "gal-char gal-l2d";
  wrap.style.width = `${W}px`;
  wrap.style.height = `${H}px`;
  if (Number.isFinite(l2d.z)) wrap.style.setProperty("--l2d-z", String(l2d.z));

  const pos = document.createElement("div");
  pos.className = "gal-l2d-pos";

  const anim = document.createElement("div");
  anim.className = "gal-l2d-anim";

  const crop = document.createElement("div");
  crop.className = "gal-l2d-crop";
  crop.style.width = `${Math.round(dispW)}px`;
  crop.style.height = `${Math.round(dispH)}px`;
  const mask = buildMaskGradient(Number(l2d.topFade ?? 0), BOTTOM_FADE);
  crop.style.webkitMaskImage = mask;
  crop.style.maskImage = mask;

  const frame = document.createElement("iframe");
  frame.className = "gal-l2d-frame";
  frame.setAttribute("title", id);
  frame.setAttribute("scrolling", "no");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.style.width = `${Math.round(dispW + PAD * 2)}px`;
  frame.style.height = `${Math.round(dispH + PAD * 2)}px`;
  frame.style.left = `${-PAD}px`;
  frame.style.top = `${-PAD}px`;

  crop.append(frame);
  anim.append(crop);
  pos.append(anim);
  wrap.append(pos);
  charsLayer.append(wrap);

  const view = { x: 0, y: Number(info.y ?? 0), zoom: Number(info.scale ?? 1), fit: info.fit ?? "knee" };
  let win = null;
  let rafQ = [];
  let vts = 0;
  let isReady = false;
  let mouthHeld = false;
  let voiceAudio = null;

  const getApi = () => {
    if (!isReady || !win) return null;
    try {
      return win.L2D || null;
    } catch {
      return null;
    }
  };

  const setMouth = (v) => {
    const L = getApi();
    if (!L) return;
    try {
      if (v == null) {
        if (!mouthHeld) return;
        if (L.setMouthOpen) {
          L.setMouthOpen(null);
          mouthHeld = false;
        } else if (L.params) {
          L.params.mouthOpen = 0;
        }
        return;
      }
      const clamped = clamp(v, 0, 1);
      if (!mouthHeld) {
        if (L.setMouthOpen) L.setMouthOpen(clamped);
        else L.setParam?.("mouthOpen", clamped);
        mouthHeld = true;
      } else if (L.params) {
        L.params.mouthOpen = clamped;
      }
    } catch {}
  };

  const applyView = () => {
    const cx = W * 0.5 + view.x * W * 0.5;
    const left = cx - dispW * 0.5;
    const top = baseTop - view.y * H * 0.35;
    const z = Number.isFinite(view.zoom) && view.zoom > 0 ? view.zoom : 1;
    pos.style.left = `${left.toFixed(1)}px`;
    pos.style.top = `${top.toFixed(1)}px`;
    pos.style.transform = z !== 1 ? `scale(${z.toFixed(3)})` : "";
  };

  const setExpression = (expr) => {
    const L = getApi();
    if (!L) return;
    const defaultExpr = l2d.defaultExpr || "normal";
    let targetExpr = defaultExpr;
    let motion = null;
    if (expr && expr !== "neutral") {
      if (l2d.keepEyesOpen) {
        targetExpr = defaultExpr;
        if ((expr === "happy" || expr === "smile") && !l2d.noNodMotion) motion = "nod";
        else if (expr === "surprised") motion = "tilt";
      } else {
        const alias = {
          normal: "normal",
          smile: "normal",
          happy: "normal",
          shy: "shy",
          surprised: "normal",
          sad: "normal",
          angry: "normal",
          wink: "wink",
          closed: "closed",
          talk: "talk",
        };
        targetExpr = alias[expr] ?? expr;
      }
    }
    try {
      if (!L.setExpression?.(targetExpr)) L.setExpression?.(defaultExpr);
      if (motion && L.playMotion) L.playMotion(motion);
      mouthHeld = false;
    } catch {}
  };

  let activeAct = null;
  const stopAct = () => {
    if (!activeAct) return;
    const L = getApi();
    if (L?.releaseParam) {
      for (const k of activeAct.params) {
        try {
          L.releaseParam(k);
        } catch {}
      }
    }
    anim.style.transform = "";
    activeAct = null;
  };
  const paramMax = (key, fallback) => {
    try {
      const defs = win?.L2D_CONFIG?.paramDefs;
      if (Array.isArray(defs)) {
        const d = defs.find((x) => x.key === key);
        if (d && Number.isFinite(Number(d.max)) && Number(d.max) > 0) return Number(d.max);
      }
    } catch {}
    return fallback;
  };

  const act = (name, strength = 1) => {
    stopAct();
    const L = getApi();
    if (L?.playMotion) {
      try {
        if (name === "nod" && !l2d.noNodMotion) {
          L.playMotion("nod");
          return;
        }
        if (name === "tilt" || name === "breeze") {
          L.playMotion(name);
          return;
        }
      } catch {}
    }
    if (L?.setParam && ["shake", "hop", "shy", "startle", "approach", "stepBack"].includes(name)) {
      const s = clamp(Number(strength) || 1, 0.35, 1.4);
      const maxX = Math.min(20, paramMax("angleX", 5));
      const maxY = Math.min(16, paramMax("angleY", 5));
      const maxZ = Math.min(16, paramMax("angleZ", 5));
      const maxBody = Math.min(12, paramMax("bodyAngle", 5));
      const smooth = (a, b, x) => {
        const t = clamp((x - a) / (b - a), 0, 1);
        return t * t * (3 - 2 * t);
      };
      const holdEnv = (u, r = 0.24, f = 0.72) => smooth(0, r, u) * (1 - smooth(f, 1, u));
      let keepBlush = false;
      try {
        keepBlush = L.getExpression?.() === "shy";
      } catch {}
      const specs = {
        shake: {
          duration: 0.84,
          params: ["angleX", "angleZ", "bodyAngle", "eyeBallX", "wind"],
          frame(u) {
            const env = Math.sin(u * Math.PI) * (1 - u * 0.25);
            const x = -Math.sin(u * Math.PI * 4.5) * env * s;
            L.setParam("angleX", x * maxX);
            L.setParam("angleZ", x * maxZ * 0.32);
            L.setParam("bodyAngle", x * maxBody * 0.28);
            L.setParam("eyeBallX", -x * 0.45);
            L.setParam("wind", 0.14 + Math.abs(x) * 0.35);
            anim.style.transform = `translate3d(${(x * 7).toFixed(1)}px, 0, 0) rotate(${(x * 1.1).toFixed(2)}deg)`;
          },
        },
        hop: {
          duration: 0.66,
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
            L.setParam("angleY", headY * maxY);
            L.setParam("angleZ", headZ * maxZ);
            L.setParam("bodyAngle", headZ * maxBody * 0.5);
            L.setParam("wind", 0.14 + Math.max(0, -ty / 48) * 0.55);
            anim.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
          },
        },
        shy: {
          duration: 1.38,
          params: ["angleX", "angleY", "angleZ", "bodyAngle", "eyeBallX", "eyeBallY", ...(keepBlush ? [] : ["blush"])],
          frame(u) {
            const h = holdEnv(u, 0.22, 0.72) * s;
            const fidget = Math.sin(u * Math.PI * 4) * h * 0.14;
            L.setParam("angleZ", (-0.95 * h + fidget) * maxZ);
            L.setParam("angleY", -0.85 * h * maxY);
            L.setParam("angleX", -0.75 * h * maxX);
            L.setParam("bodyAngle", (-0.75 * h + fidget) * maxBody);
            L.setParam("eyeBallX", -0.55 * h);
            L.setParam("eyeBallY", -0.35 * h);
            if (!keepBlush) L.setParam("blush", Math.min(1, h * 0.92));
            anim.style.transform = `translate3d(${(-8 * h + fidget * 14).toFixed(1)}px, ${(10 * h).toFixed(1)}px, 0) rotate(${(-2.6 * h).toFixed(2)}deg) scale(${(1 - 0.035 * h).toFixed(3)})`;
          },
        },
        startle: {
          duration: 0.84,
          params: ["angleY", "angleZ", "bodyAngle", "eyeLOpen", "eyeROpen", "mouthOpen", "wind"],
          frame(u) {
            const jolt = u < 0.14 ? smooth(0, 0.14, u) : 1 - smooth(0.38, 1, u);
            const shiver = u >= 0.12 && u <= 0.44 ? Math.sin((u - 0.12) * Math.PI * 12) * (1 - (u - 0.12) / 0.32) : 0;
            const gasp = u < 0.18 ? smooth(0, 0.18, u) : 1 - smooth(0.24, 0.65, u);
            L.setParam("angleY", 0.9 * jolt * s * maxY);
            L.setParam("angleZ", (-0.5 * jolt + shiver * 0.25) * s * maxZ);
            L.setParam("bodyAngle", -0.35 * jolt * s * maxBody);
            L.setParam("eyeLOpen", 1);
            L.setParam("eyeROpen", 1);
            L.setParam("mouthOpen", clamp(gasp * 0.55 * s, 0, 0.6));
            L.setParam("wind", 0.14 + jolt * 0.55);
            anim.style.transform = `translate3d(${(shiver * 6 * s).toFixed(1)}px, ${(-26 * jolt * s).toFixed(1)}px, 0) scale(${(1 + 0.045 * jolt * s).toFixed(3)})`;
          },
        },
        approach: {
          duration: 1.28,
          params: ["angleY", "angleZ", "bodyAngle", "eyeBallY"],
          frame(u) {
            const h = holdEnv(u, 0.26, 0.7) * s;
            L.setParam("angleY", 0.48 * h * maxY);
            L.setParam("angleZ", 0.55 * h * maxZ);
            L.setParam("bodyAngle", 0.45 * h * maxBody);
            L.setParam("eyeBallY", 0.16 * h);
            anim.style.transform = `translate3d(0, ${(6.5 * h).toFixed(2)}%, 0) scale(${(1 + 0.2 * h).toFixed(3)})`;
          },
        },
        stepBack: {
          duration: 1.28,
          params: ["angleX", "angleY", "angleZ", "bodyAngle"],
          frame(u) {
            const h = holdEnv(u, 0.26, 0.7) * s;
            L.setParam("angleX", 0.55 * h * maxX);
            L.setParam("angleY", -0.45 * h * maxY);
            L.setParam("angleZ", -0.35 * h * maxZ);
            L.setParam("bodyAngle", -0.6 * h * maxBody);
            anim.style.transform = `translate3d(0, ${(-2.5 * h).toFixed(2)}%, 0) scale(${(1 - 0.18 * h).toFixed(3)})`;
          },
        },
      };
      activeAct = { ...specs[name], t: 0 };
      return;
    }
    playSpriteAct(anim, name, strength);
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
      setMouth(null);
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
          setMouth(null);
        }
        cb?.();
      };
      audio.onended = done(onEnd);
      audio.onerror = done(onFail);
      audio.play().catch(done(onFail));
    },
  };

  const actor = {
    id,
    type: "html-live2d",
    canvas: wrap,
    player: {
      view,
      toggles: {},
      setExpression,
      act,
      lookAt() {},
      setAway() {},
      setTuning() {},
      setToggles() {},
      setTimeOfDay(tod) {
        const L = getApi();
        try {
          L?.setTimeOfDay?.(tod);
        } catch {}
      },
    },
    applyView,
    speech,
    ready: null,
    x: 0,
    shown: false,
    talkUntil: 0,
    talkPhase: Math.random() * Math.PI * 2,
    talkLevel: 0,
    talkVowel: 0,
    talkVowelTarget: 0,
    _drive(dt, now) {
      if (!isReady) return;
      if (activeAct) {
        activeAct.t += dt;
        const u = Math.min(1, activeAct.t / activeAct.duration);
        try {
          activeAct.frame(u);
        } catch {}
        if (u >= 1) stopAct();
      }
      // Procedural mouth open when speaking without recorded audio
      const active = this.shown && !state.skip && (speech.busy || now < this.talkUntil);
      let target = 0;
      if (active) {
        this.talkPhase += dt * 13.8;
        const s = Math.sin(this.talkPhase);
        const breath = Math.sin(this.talkPhase * 0.23) > -0.68 ? 1 : 0;
        const amp = 0.52 + 0.28 * Math.sin(this.talkPhase * 0.41);
        target = s > 0.08 && breath ? clamp(Math.pow(s, 0.9) * amp, 0, 0.85) : 0;
      }
      this.talkLevel += (target - this.talkLevel) * Math.min(1, dt * (target > this.talkLevel ? 18 : 15));
      if (this.talkLevel > 0.02) setMouth(this.talkLevel);
      else if (mouthHeld) setMouth(null);

      if (rafQ.length) {
        vts += Math.max(0, dt) * 1000;
        const q = rafQ;
        rafQ = [];
        for (let i = 0; i < q.length; i++) {
          try {
            q[i](vts);
          } catch {}
        }
      }
    },
  };

  let srcUrl = info.model;
  const qp = [];
  if (l2d.headScale !== undefined && l2d.headScale !== null && Number.isFinite(Number(l2d.headScale)) && Number(l2d.headScale) !== 1) {
    qp.push(`headScale=${encodeURIComponent(Number(l2d.headScale))}`);
  }
  if (l2d.bodyScale !== undefined && l2d.bodyScale !== null && Number.isFinite(Number(l2d.bodyScale)) && Number(l2d.bodyScale) !== 1) {
    qp.push(`bodyScale=${encodeURIComponent(Number(l2d.bodyScale))}`);
  }
  if (qp.length) srcUrl += (srcUrl.includes("?") ? "&" : "?") + qp.join("&");

  actor.ready = new Promise((resolve) => {
    let pollTimer = 0;
    let timeoutTimer = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(pollTimer);
      clearTimeout(timeoutTimer);
      resolve();
    };
    timeoutTimer = setTimeout(finish, 30000);
    frame.addEventListener("load", () => {
      try {
        win = frame.contentWindow;
        const doc = win.document;
        if (!doc.getElementById("gal-l2d-embed")) {
          const st = doc.createElement("style");
          st.id = "gal-l2d-embed";
          st.textContent = EMBED_CSS;
          (doc.head || doc.documentElement).appendChild(st);
        }
        rafQ = [];
        vts = win.performance.now();
        win.requestAnimationFrame = (cb) => {
          rafQ.push(cb);
          return rafQ.length;
        };
        win.cancelAnimationFrame = () => {};
        try {
          win.dispatchEvent(new win.Event("resize"));
        } catch {}
      } catch {
        finish();
        return;
      }
      const poll = () => {
        if (settled) return;
        let ok = false;
        try {
          ok = Boolean(win?.L2D?.ready);
        } catch {
          ok = false;
        }
        if (ok) {
          const L = win.L2D;
          try {
            L.setTimeOfDay?.(0);
          } catch {}
          try {
            L.setExpression?.(l2d.defaultExpr || "normal");
          } catch {}
          const lp = { ...(l2d.lockParams ?? {}) };
          if (l2d.breathLock !== undefined && l2d.breathLock !== null) {
            const old = hasOldWholeBodyBreath(win);
            if (l2d.breathLock === true || (l2d.breathLock === "auto" && old)) lp.breath = 0.5;
            else {
              try {
                L.releaseParam?.("breath");
              } catch {}
            }
          }
          for (const [k, v] of Object.entries(lp)) {
            try {
              L.setParam?.(k, v);
            } catch {}
          }
          isReady = true;
          // Advance 2 frames immediately so the WebGL canvas paints before fade-in.
          actor._drive(1 / 60, performance.now());
          actor._drive(1 / 60, performance.now());
          finish();
          return;
        }
        // Pump queued rAF frames during initialization if player needs them to become ready.
        if (rafQ.length) {
          vts += 16.67;
          const q = rafQ;
          rafQ = [];
          for (let i = 0; i < q.length; i++) {
            try {
              q[i](vts);
            } catch {}
          }
        }
        pollTimer = setTimeout(poll, 80);
      };
      poll();
    });
    frame.src = srcUrl;
  });

  applyView();
  liveActors.add(actor);
  startDriver();
  return actor;
}
