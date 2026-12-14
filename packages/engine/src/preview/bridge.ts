// The script the preview puts in each page of the game the project has (not a plugin's build, nor a playtest), for the
// web UI showing it: as OhMyGame's preview bridge (preview-proxy.ts), the next click picks an element for the chat
// when asked, instead of reaching the game, and goes to the page that asked by postMessage. The game's uncaught
// errors go there too. And it records the game
// while the person plays, when asked: the largest canvas and the game's Web Audio, a
// piece each second to the page, which saves them. In the desktop shell the game is a view of its own, not a frame
// (apps/desktop/src/game_view.rs): the shell gives it __omgHost to tell the page, and passes the page's asks as omg-host.
export const BRIDGE = `(() => {
  const host = window.__omgHost;
  if (window.__omgBridge || window.__omgPlaytest || (window.parent === window && !host)) return;
  window.__omgBridge = true;
  const tell = (message) => (host ? host.post({ ohmygame: message.type, ...message }) : window.parent.postMessage({ ohmygame: message.type, ...message }, "*"));
  // Recording what the person plays, when the page asks: the largest canvas, and the sound the game sends to any Web
  // Audio destination (including AudioContexts created after recording starts), mixed onto one audio track so
  // MediaRecorder never fails on multiple audio tracks.
  const taps = new Map();
  let rawConnect;
  let mixer;
  let mixed;
  let wiredTaps = new WeakSet();
  const wakeMixer = () => {
    if (mixer && mixer.state === "suspended") mixer.resume().catch(() => {});
  };
  const wireTap = (tap) => {
    if (!tap || !mixer || !mixed || wiredTaps.has(tap)) return;
    try {
      const source = mixer.createMediaStreamSource(tap.stream);
      if (rawConnect) rawConnect.call(source, mixed);
      else source.connect(mixed);
      wiredTaps.add(tap);
      wakeMixer();
    } catch {}
  };
  if (window.AudioNode && AudioNode.prototype.connect) {
    const connect = AudioNode.prototype.connect;
    rawConnect = connect;
    const disconnect = AudioNode.prototype.disconnect;
    const tapOf = (context) => {
      if (context === mixer) return undefined;
      if (!taps.has(context)) {
        try { taps.set(context, context.createMediaStreamDestination()); } catch { return undefined; }
      }
      return taps.get(context);
    };
    AudioNode.prototype.connect = function (target, ...rest) {
      const result = connect.call(this, target, ...rest);
      try {
        const tap = target && target === this.context.destination ? tapOf(this.context) : undefined;
        if (tap) {
          connect.call(this, tap, rest[0] || 0);
          wireTap(tap);
        }
      } catch {}
      return result;
    };
    AudioNode.prototype.disconnect = function (...rest) {
      const result = disconnect.apply(this, rest);
      try {
        if (rest[0] && rest[0] === this.context.destination && taps.has(this.context)) disconnect.call(this, taps.get(this.context));
      } catch {}
      return result;
    };
  }
  const RECORD_TYPES = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  let recorder;
  let abortRecording;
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
    const active = mixer;
    mixer = undefined;
    mixed = undefined;
    wiredTaps = new WeakSet();
    if (active) active.close().catch(() => {});
  };
  const startRecording = () => {
    if (recorder) return;
    const canvas = largestCanvas();
    if (!canvas) return tell({ type: "record-failed", reason: "no-canvas" });
    if (!canvas.captureStream || !window.MediaRecorder) return tell({ type: "record-failed", reason: "unsupported" });
    let own;
    let stream;
    let ended = false;
    const cleanup = () => {
      if (recorder === own) {
        recorder = undefined;
        abortRecording = undefined;
      }
      if (stream) {
        for (const track of stream.getVideoTracks()) track.stop();
        if (mixed) for (const track of mixed.stream.getAudioTracks()) track.stop();
      }
      stopMixer();
    };
    try {
      stream = canvas.captureStream(30);
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      let addedAudio = false;
      // Only attach a mixer audio track when the game already has Web Audio taps: an idle suspended
      // MediaStreamAudioDestinationNode can stall MediaRecorder muxing on video-only games.
      if (AudioCtor && taps.size > 0) {
        try {
          mixer = new AudioCtor();
          mixed = mixer.createMediaStreamDestination();
          wiredTaps = new WeakSet();
          for (const tap of taps.values()) wireTap(tap);
          const audioTrack = mixed.stream.getAudioTracks()[0];
          if (audioTrack) {
            stream.addTrack(audioTrack);
            addedAudio = true;
            window.addEventListener("pointerdown", wakeMixer, true);
            window.addEventListener("keydown", wakeMixer, true);
            wakeMixer();
          } else {
            stopMixer();
          }
        } catch {
          stopMixer();
        }
      }
      if (!addedAudio && taps.size > 0) {
        for (const tap of taps.values()) {
          const track = tap.stream.getAudioTracks()[0];
          if (track) { stream.addTrack(track); break; }
        }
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
      if (data.action === "start") startRecording();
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
  if (host) window.addEventListener("omg-host", (event) => asked(event.detail));
  else window.addEventListener("message", (event) => event.source === window.parent && asked(event.data));
  tell({ type: "bridge" });
})();
`;
export const BRIDGE_PATH = "/__ohmygame/bridge.js";
export const BRIDGE_TAG = `<script src="${BRIDGE_PATH}"></script>`;
