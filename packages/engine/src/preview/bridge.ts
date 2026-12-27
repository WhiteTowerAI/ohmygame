// The script the preview puts in each page of the game the project has (not a plugin's build, nor a playtest), for the
// web UI showing it: as OhMyGame's preview bridge (preview-proxy.ts), the next click picks an element for the chat
// when asked, instead of reaching the game, and goes to the page that asked by postMessage. The game's uncaught
// errors go there too. And it records the game
// while the person plays, when asked: the largest canvas and the game's audio (Web Audio and HTMLMediaElement), a
// piece each second to the page, which saves them. In the desktop shell the game is a view of its own, not a frame
// (apps/desktop/src/game_view.rs): the shell gives it __omgHost to tell the page, and passes the page's asks as omg-host.
import { AUDIO_TAP_HELPER } from "./audio-tap.ts";

export const BRIDGE = `(() => {
  const host = window.__omgHost;
  if (window.__omgBridge || window.__omgPlaytest || (window.parent === window && !host)) return;
  window.__omgBridge = true;
  const isAllowedHostOrigin = (origin) => {
    if (!origin || origin === "null") return false;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const h = parsed.hostname.toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1" || h === location.hostname.toLowerCase();
    } catch {
      return false;
    }
  };
  let hostOrigin;
  try {
    const refOrigin = document.referrer ? new URL(document.referrer).origin : "";
    if (isAllowedHostOrigin(refOrigin)) hostOrigin = refOrigin;
  } catch {}
  const tell = (message) => {
    const payload = { ohmygame: message.type, ...message };
    if (host) return host.post(payload);
    if (hostOrigin) return window.parent.postMessage(payload, hostOrigin);
    if (message.type === "bridge") window.parent.postMessage(payload, "*");
  };
  ${AUDIO_TAP_HELPER}
  // Recording what the person plays, when the page asks: the largest canvas, and the sound the game sends to any Web
  // Audio destination or same-origin/CORS <audio>/<video> (including sources created after recording starts), mixed
  // onto one audio track so MediaRecorder never fails on multiple audio tracks.
  const audioTap = createAudioTap();
  const RECORD_TYPES = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  let recorder;
  let abortRecording;
  let activeMixer;
  const wakeMixer = () => {
    if (activeMixer) activeMixer.wake();
  };
  const largestCanvas = () => {
    let best, most = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      const box = canvas.getBoundingClientRect();
      if (box.width * box.height > most) { most = box.width * box.height; best = canvas; }
    }
    return best;
  };
  const stopMixer = () => {
    window.removeEventListener("pointerdown", wakeMixer, true);
    window.removeEventListener("keydown", wakeMixer, true);
    const active = activeMixer;
    activeMixer = undefined;
    if (active) active.stop();
  };
  let starting = false;
  let cancelStart = false;
  const startRecording = async () => {
    if (recorder || starting) return;
    const canvas = largestCanvas();
    if (!canvas) return tell({ type: "record-failed", reason: "no-canvas" });
    if (!canvas.captureStream || !window.MediaRecorder) return tell({ type: "record-failed", reason: "unsupported" });
    starting = true;
    cancelStart = false;
    let own;
    let stream;
    let pendingMixer;
    let ended = false;
    const cleanup = () => {
      starting = false;
      cancelStart = false;
      if (recorder === own) {
        recorder = undefined;
        abortRecording = undefined;
      }
      audioTap.disableMediaTap();
      if (stream) {
        for (const track of stream.getVideoTracks()) track.stop();
      }
      if (pendingMixer) {
        pendingMixer.stop();
        pendingMixer = undefined;
      }
      stopMixer();
    };
    try {
      stream = canvas.captureStream(30);
      audioTap.enableMediaTap();
      let addedAudio = false;
      pendingMixer = audioTap.createMixer({ keepAlive: true });
      // A fresh AudioContext can start momentarily "suspended" (especially on Windows) before its audio thread
      // reaches "running". Probe resume briefly so late AudioContexts are captured without stalling un-interacted
      // video-only tabs where autoplay policy keeps the context suspended.
      let mixerBlocked = false;
      if (pendingMixer && pendingMixer.context.state === "suspended") {
        let probeTimer;
        await Promise.race([
          pendingMixer.context.resume().catch(() => {}),
          new Promise((resolve) => { probeTimer = setTimeout(resolve, 200); }),
        ]);
        clearTimeout(probeTimer);
        if (cancelStart) {
          cleanup();
          return tell({ type: "record-stopped", mimeType: "" });
        }
        mixerBlocked = pendingMixer.context.state !== "running";
      }
      if (pendingMixer && pendingMixer.context.state === "running") {
        const audioTrack = pendingMixer.stream && pendingMixer.stream.getAudioTracks()[0];
        if (audioTrack) {
          activeMixer = pendingMixer;
          pendingMixer = undefined;
          stream.addTrack(audioTrack);
          addedAudio = true;
          window.addEventListener("pointerdown", wakeMixer, true);
          window.addEventListener("keydown", wakeMixer, true);
          wakeMixer();
        } else {
          pendingMixer.stop();
          pendingMixer = undefined;
        }
      } else if (pendingMixer) {
        pendingMixer.stop();
        pendingMixer = undefined;
      }
      if (!addedAudio && !mixerBlocked && audioTap.hasTaps()) {
        const track = audioTap.firstTrack();
        if (track) stream.addTrack(track);
      }
      const mimeType = RECORD_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      own = recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 4000000 });
      abortRecording = () => {
        ended = true;
        cleanup();
      };
      own.ondataavailable = (event) => { if (event.data && event.data.size) tell({ type: "record-data", data: event.data }); };
      own.onerror = (event) => {
        if (ended) return;
        ended = true;
        cleanup();
        tell({ type: "record-failed", reason: String((event && event.error && event.error.message) || "MediaRecorder error") });
      };
      own.onstop = () => {
        if (ended) return;
        ended = true;
        cleanup();
        tell({ type: "record-stopped", mimeType: own.mimeType });
      };
      own.start(1000);
      starting = false;
    } catch (error) {
      ended = true;
      cleanup();
      return tell({ type: "record-failed", reason: String((error && error.message) || error) });
    }
    tell({ type: "record-started", mimeType: own.mimeType });
  };
  let picking = false;
  let outline;
  const targetOf = (event) => {
    const target = event.composedPath ? event.composedPath()[0] : event.target;
    return target instanceof Element && target !== document.documentElement && target !== document.body ? target : undefined;
  };
  const selectorOf = (element) => {
    const parts = [];
    for (let node = element; node && node !== document.documentElement && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
      let part = node.tagName.toLowerCase();
      const classes = [...node.classList].slice(0, 2);
      if (classes.length) part += classes.map((name) => "." + CSS.escape(name)).join("");
      const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [];
      if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      parts.unshift(part);
    }
    return parts.join(" > ");
  };
  const describe = (element) => {
    const bounds = element.getBoundingClientRect();
    const label = element.getAttribute("aria-label") || element.getAttribute("alt") || element.getAttribute("title") || element.textContent || "";
    return { tag: element.tagName.toLowerCase(), text: label.replace(/\\s+/g, " ").trim().slice(0, 120), selector: selectorOf(element).slice(0, 500), box: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, page: location.pathname + location.search };
  };
  const showOutline = (element) => {
    if (!outline) {
      outline = document.createElement("div");
      outline.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #7c8cff;border-radius:3px;background:rgba(124,140,255,.12)";
    }
    if (!element) return outline.remove();
    const bounds = element.getBoundingClientRect();
    Object.assign(outline.style, { left: bounds.x - 2 + "px", top: bounds.y - 2 + "px", width: bounds.width + 4 + "px", height: bounds.height + 4 + "px" });
    if (!outline.isConnected) document.documentElement.append(outline);
  };
  const swallow = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const onOver = (event) => showOutline(targetOf(event));
  const onClick = (event) => {
    swallow(event);
    const target = targetOf(event);
    setPicking(false);
    tell({ type: "picked", pick: target ? describe(target) : null });
  };
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    swallow(event);
    setPicking(false);
    tell({ type: "picked", pick: null });
  };
  const blocked = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "contextmenu"];
  const setPicking = (active) => {
    if (active === picking) return;
    picking = active;
    const method = active ? "addEventListener" : "removeEventListener";
    window[method]("pointermove", onOver, true);
    window[method]("click", onClick, true);
    window[method]("keydown", onKey, true);
    for (const type of blocked) window[method](type, swallow, true);
    document.documentElement.style.cursor = active ? "crosshair" : "";
    if (!active) showOutline(undefined);
  };
  const asked = (data) => {
    if (!data) return;
    if (data.ohmygame === "pick") setPicking(data.active === true);
    if (data.ohmygame === "record") {
      if (data.action === "start") void startRecording();
      else if (starting && !recorder) cancelStart = true;
      else if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch (error) {
          if (abortRecording) abortRecording();
          tell({ type: "record-failed", reason: String((error && error.message) || error) });
        }
      }
    }
  };
  // The game's own errors as the person plays it, for the page to show: what was thrown, the first few.
  let errors = 0;
  const failed = (what, where) => {
    const message = String(what ?? "").trim() || "Uncaught (in promise) " + String(what);
    if (errors++ >= 5) return;
    tell({ type: "game-error", message: message.slice(0, 4000), ...(where ? { where } : {}) });
  };
  window.addEventListener("error", (event) => failed((event.error && event.error.stack) || event.message, event.filename ? event.filename.replace(location.origin, "") + ":" + event.lineno : undefined));
  window.addEventListener("unhandledrejection", (event) => failed(event.reason && typeof event.reason === "object" ? event.reason.stack || event.reason.message || event.reason : event.reason));
  // Observe WebGL context loss/restoration in capture phase (these events do not bubble) without calling
  // preventDefault(), so games and engines keep full ownership of their own restoration logic.
  const primaryCanvas = () => {
    const visible = largestCanvas();
    if (visible) return visible;
    let best, most = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      const area = (canvas.width || 0) * (canvas.height || 0);
      if (area > most) { most = area; best = canvas; }
    }
    return best;
  };
  const lostCanvases = new Set();
  const hasPrimaryLost = () => {
    for (const canvas of [...lostCanvases]) {
      if (!canvas.isConnected) lostCanvases.delete(canvas);
    }
    if (!lostCanvases.size) return false;
    const primary = primaryCanvas();
    return primary ? lostCanvases.has(primary) : lostCanvases.size > 0;
  };
  window.addEventListener("webglcontextlost", (event) => {
    if (!(event.target instanceof HTMLCanvasElement)) return;
    lostCanvases.add(event.target);
    if (hasPrimaryLost()) tell({ type: "webgl-lost" });
  }, true);
  window.addEventListener("webglcontextrestored", (event) => {
    if (!(event.target instanceof HTMLCanvasElement)) return;
    lostCanvases.delete(event.target);
    if (!hasPrimaryLost()) tell({ type: "webgl-restored" });
  }, true);
  if (host) window.addEventListener("omg-host", (event) => asked(event.detail));
  else window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !isAllowedHostOrigin(event.origin)) return;
    if (hostOrigin && event.origin !== hostOrigin) return;
    hostOrigin = event.origin;
    asked(event.data);
  });
  if (!host) {
    // Games often call preventDefault() on mousedown (canvas drag, pointer lock), which cancels the browser's default
    // focus transfer from the parent page (such as the chat composer) into this iframe. Claim focus on capture-phase
    // pointerdown so keyboard input reaches the game without interfering with element picking or in-game inputs.
    window.addEventListener("pointerdown", () => {
      if (!picking && !document.hasFocus()) window.focus();
    }, { capture: true, passive: true });
  }
  tell({ type: "bridge" });
})();
`;
export const BRIDGE_PATH = "/__ohmygame/bridge.js";
export const BRIDGE_TAG = `<script src="${BRIDGE_PATH}"></script>`;
