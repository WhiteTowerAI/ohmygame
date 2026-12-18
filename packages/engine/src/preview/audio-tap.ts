// Shared browser-side audio tap embedded into both the live preview bridge (bridge.ts) and headless playtest
// recording (record.ts). Captures all Web Audio graphs routed to any AudioContext.destination (including contexts
// created after recording starts) and same-origin/CORS HTMLMediaElements (<audio>, <video>, including detached
// `new Audio()` instances) without affecting playback or colliding with a game's own createMediaElementSource calls.
//
// Kept as a plain JS snippet string because the engine package has no DOM types.

/**
 * Defines `createAudioTap()` in the enclosing IIFE scope.
 *
 * API returned by `createAudioTap()`:
 * - `hasTaps()`: whether any Web Audio context or HTMLMediaElement has been tapped so far.
 * - `firstTrack()`: fallback raw audio track from the first tapped source if mixer creation fails.
 * - `counts()`: `{ webAudio, htmlMedia }` count of distinct audio sources observed.
 * - `onSource(fn)`: subscribe to newly discovered audio taps (`fn(tap)`), returns unsubscribe.
 * - `enableMediaTap()`: taps currently playing `<audio>`/`<video>` (DOM and detached) and hooks future `.play()`.
 * - `disableMediaTap()`: stops tapping newly played media elements (already-wrapped elements keep playing).
 * - `createMixer(options?)`: creates one mixed `AudioContext` combining all existing and future taps onto `bus`,
 *   optionally connected to a `MediaStreamAudioDestinationNode` (`stream`) and silent `keepAlive`.
 */
export const AUDIO_TAP_HELPER = `
  const createAudioTap = () => {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    const ignoredContexts = new WeakSet();
    const taps = new Map();
    const tapOrder = [];
    const gameMediaSources = new WeakSet();
    const mediaNodes = new WeakMap();
    const countedMedia = new WeakSet();
    const seenMediaRefs = new Set();
    const listeners = new Set();
    let rawConnect;
    let rawDisconnect;
    let rawCreateMediaElementSource;
    let mediaCtx;
    let mediaTap;
    let mediaTapActive = false;
    let webAudioCount = 0;
    let htmlMediaCount = 0;

    const connectRaw = (from, to) => (rawConnect ? rawConnect.call(from, to) : from.connect(to));
    const disconnectRaw = (from) => (rawDisconnect ? rawDisconnect.call(from) : from.disconnect());

    const notify = (tap) => {
      for (const listener of listeners) {
        try { listener(tap); } catch {}
      }
    };

    const wakeContext = (ctx) => {
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
    };

    if (window.AudioNode && AudioNode.prototype.connect) {
      rawConnect = AudioNode.prototype.connect;
      rawDisconnect = AudioNode.prototype.disconnect;
      const tapOf = (context) => {
        if (!context || ignoredContexts.has(context) || typeof context.createMediaStreamDestination !== "function") return undefined;
        let tap = taps.get(context);
        if (!tap) {
          try {
            tap = context.createMediaStreamDestination();
            taps.set(context, tap);
            tapOrder.push(tap);
            webAudioCount++;
          } catch {
            return undefined;
          }
        }
        return tap;
      };
      AudioNode.prototype.connect = function (target, ...rest) {
        const result = rawConnect.call(this, target, ...rest);
        try {
          const tap = target && this.context && target === this.context.destination ? tapOf(this.context) : undefined;
          if (tap) {
            rawConnect.call(this, tap, rest[0] || 0);
            notify(tap);
          }
        } catch {}
        return result;
      };
      AudioNode.prototype.disconnect = function (...rest) {
        const result = rawDisconnect.apply(this, rest);
        try {
          if (rest[0] && this.context && rest[0] === this.context.destination && taps.has(this.context)) {
            const tap = taps.get(this.context);
            if (rest.length > 1) rawDisconnect.call(this, tap, rest[1]);
            else rawDisconnect.call(this, tap);
          }
        } catch {}
        return result;
      };
    }

    const patchCreateMediaElementSource = (Ctor) => {
      if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.createMediaElementSource !== "function") return;
      const original = Ctor.prototype.createMediaElementSource;
      if (!rawCreateMediaElementSource) rawCreateMediaElementSource = original;
      Ctor.prototype.createMediaElementSource = function (element) {
        if (!ignoredContexts.has(this) && element) gameMediaSources.add(element);
        return original.call(this, element);
      };
    };
    if (window.AudioContext) patchCreateMediaElementSource(window.AudioContext);
    if (window.webkitAudioContext && window.webkitAudioContext !== window.AudioContext) patchCreateMediaElementSource(window.webkitAudioContext);

    const canTapMedia = (element) => {
      if (!element || gameMediaSources.has(element)) return false;
      const raw = element.currentSrc || element.src || (element.querySelector && element.querySelector("source") && element.querySelector("source").src) || "";
      if (!raw) return false;
      if (raw.startsWith("blob:") || raw.startsWith("data:")) return true;
      try {
        if (new URL(raw, location.href).origin === location.origin) return true;
      } catch {
        return false;
      }
      return element.crossOrigin !== null && element.crossOrigin !== undefined;
    };

    const ensureMediaCtx = () => {
      if (mediaCtx && mediaTap) return true;
      if (!AudioCtor) return false;
      try {
        mediaCtx = new AudioCtor();
        ignoredContexts.add(mediaCtx);
        mediaTap = mediaCtx.createMediaStreamDestination();
        tapOrder.push(mediaTap);
        return true;
      } catch {
        mediaCtx = undefined;
        mediaTap = undefined;
        return false;
      }
    };

    const rememberMedia = (element) => {
      if (typeof WeakRef !== "function" || !element) return;
      for (const ref of seenMediaRefs) {
        const value = ref.deref();
        if (!value) seenMediaRefs.delete(ref);
        else if (value === element) return;
      }
      if (seenMediaRefs.size >= 64) {
        const oldest = seenMediaRefs.values().next().value;
        if (oldest) seenMediaRefs.delete(oldest);
      }
      seenMediaRefs.add(new WeakRef(element));
    };

    const connectMediaElement = (element, attachTap) => {
      if (!element) return;
      const existing = mediaNodes.get(element);
      if (existing && mediaCtx) {
        try {
          connectRaw(existing, mediaCtx.destination);
          if (attachTap && mediaTap) {
            connectRaw(existing, mediaTap);
            notify(mediaTap);
          }
          wakeContext(mediaCtx);
        } catch {}
        return;
      }
      if (!attachTap || !canTapMedia(element) || !ensureMediaCtx()) return;
      try {
        const source = rawCreateMediaElementSource ? rawCreateMediaElementSource.call(mediaCtx, element) : mediaCtx.createMediaElementSource(element);
        mediaNodes.set(element, source);
        if (!countedMedia.has(element)) {
          countedMedia.add(element);
          htmlMediaCount++;
        }
        connectRaw(source, mediaCtx.destination);
        connectRaw(source, mediaTap);
        // Disconnect finished one-shot Audio objects so ephemeral SFX instances can be GC'd;
        // replaying the same element reconnects it inside the play() hook above.
        element.addEventListener("ended", () => {
          try { disconnectRaw(source); } catch {}
        });
        wakeContext(mediaCtx);
        notify(mediaTap);
      } catch {}
    };

    if (window.HTMLMediaElement && HTMLMediaElement.prototype.play) {
      const rawPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        try {
          rememberMedia(this);
          if (mediaNodes.has(this) || mediaTapActive) connectMediaElement(this, mediaTapActive);
        } catch {}
        return rawPlay.apply(this, args);
      };
    }

    const enableMediaTap = () => {
      mediaTapActive = true;
      try {
        for (const el of document.querySelectorAll("audio, video")) {
          if (!el.paused && !el.ended) connectMediaElement(el, true);
        }
        for (const ref of seenMediaRefs) {
          const el = ref.deref();
          if (!el) seenMediaRefs.delete(ref);
          else if (!el.paused && !el.ended) connectMediaElement(el, true);
        }
      } catch {}
    };

    const disableMediaTap = () => {
      mediaTapActive = false;
    };

    const createMixer = (options = {}) => {
      if (!AudioCtor) return undefined;
      let context;
      let bus;
      let destination;
      let keepAliveSource;
      const wired = new WeakSet();
      try {
        context = options.sampleRate ? new AudioCtor({ sampleRate: options.sampleRate }) : new AudioCtor();
        ignoredContexts.add(context);
        bus = context.createGain();
        if (options.destination !== false) {
          destination = context.createMediaStreamDestination();
          connectRaw(bus, destination);
        }
      } catch {
        if (context) context.close().catch(() => {});
        return undefined;
      }
      const wake = () => {
        wakeContext(context);
        wakeContext(mediaCtx);
      };
      const wire = (tap) => {
        if (!tap || wired.has(tap)) return;
        try {
          const source = context.createMediaStreamSource(tap.stream);
          connectRaw(source, bus);
          wired.add(tap);
          wake();
        } catch {}
      };
      if (options.keepAlive) {
        try {
          const constant = context.createConstantSource();
          const silent = context.createGain();
          silent.gain.value = 0;
          connectRaw(constant, silent);
          connectRaw(silent, bus);
          constant.start();
          keepAliveSource = constant;
        } catch {}
      }
      for (const tap of tapOrder) wire(tap);
      const onTap = (tap) => wire(tap);
      listeners.add(onTap);
      return {
        context,
        bus,
        stream: destination ? destination.stream : undefined,
        connectRaw,
        wake,
        stop() {
          listeners.delete(onTap);
          if (keepAliveSource) {
            try { keepAliveSource.stop(); } catch {}
            keepAliveSource = undefined;
          }
          if (destination) {
            for (const track of destination.stream.getAudioTracks()) {
              try { track.stop(); } catch {}
            }
          }
          context.close().catch(() => {});
        },
      };
    };

    return {
      hasTaps: () => taps.size > 0 || htmlMediaCount > 0,
      firstTrack: () => {
        for (const tap of tapOrder) {
          const track = tap.stream.getAudioTracks()[0];
          if (track) return track;
        }
        return undefined;
      },
      counts: () => ({ webAudio: webAudioCount, htmlMedia: htmlMediaCount }),
      onSource: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      enableMediaTap,
      disableMediaTap,
      createMixer,
    };
  };
`;
