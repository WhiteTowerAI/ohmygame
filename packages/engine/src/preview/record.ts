// A playtest as a video (`omg play --record`), with nothing but the playtest's own browser: Chromium's screencast
// sends the game's page as JPEG frames whenever it paints, while an injected audio tap captures Web Audio and
// same-origin/CORS <audio>/<video> PCM (even under `--mute-audio`). A second recorder page draws each frame on a
// canvas and plays the received PCM through an AudioWorklet jitter buffer into one MediaRecorder (WebM VP9/VP8 + Opus).
// HTML on top of the game is in it too. A recording stops growing at MAX_SECONDS or MAX_BYTES; the playtest goes on.
import { writeFile } from "node:fs/promises";
import type { Browser, CDPSession, Page } from "playwright-core";
import { AUDIO_TAP_HELPER } from "./audio-tap.ts";
import { withTimeout } from "./browser.ts";

const MAX_SECONDS = 60;
const MAX_BYTES = 50 * 1024 * 1024;
/** At most this many frames a second reach the encoder; a busier game skips some. */
const FRAME_RATE = 30;
const BITRATE = 4_000_000;
const AUDIO_BITRATE = 128_000;
const AUDIO_SAMPLE_RATE = 48_000;
const AUDIO_CHUNK_FRAMES = 1_920; // 40 ms at 48 kHz
const AUDIO_ACTIVE_THRESHOLD = 1e-4; // -80 dBFS
const AUDIO_MAX_QUEUE = 8;
const FLUSH_TIMEOUT_MS = 5_000;
const FINISH_TIMEOUT_MS = 15_000;
const RECORDER_URL = "http://127.0.0.1/__omg-recorder";

// AudioWorklet running on the game page to pack stereo Float32 samples into 40 ms Int16 PCM chunks and skip pure silence.
const CAPTURE_WORKLET_SOURCE = `
class PlaytestAudioTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkFrames = ${AUDIO_CHUNK_FRAMES};
    this.threshold = ${AUDIO_ACTIVE_THRESHOLD};
    this.pcm = new Int16Array(this.chunkFrames * 2);
    this.filled = 0;
    this.peak = 0;
    this.tail = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const left = input[0];
    const right = input[1] || left;
    if (!left) return true;
    for (let i = 0; i < left.length; i++) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      const abs = Math.max(Math.abs(l), Math.abs(r));
      if (abs > this.peak) this.peak = abs;
      const at = this.filled * 2;
      this.pcm[at] = l < 0 ? Math.round(l * 32768) : Math.round(l * 32767);
      this.pcm[at + 1] = r < 0 ? Math.round(r * 32768) : Math.round(r * 32767);
      this.filled++;
      if (this.filled >= this.chunkFrames) {
        const active = this.peak > this.threshold;
        if (active || this.tail > 0) {
          this.tail = active ? 2 : this.tail - 1;
          const out = this.pcm;
          this.pcm = new Int16Array(this.chunkFrames * 2);
          this.port.postMessage({ pcm: out, frames: this.filled, peak: this.peak, active }, [out.buffer]);
        }
        this.filled = 0;
        this.peak = 0;
      }
    }
    return true;
  }
}
registerProcessor("playtest-audio-tap", PlaytestAudioTap);
`;

// Injected into the game page via addInitScript when audio recording is enabled: taps Web Audio and same-origin/CORS
// HTMLMediaElement sources and streams non-silent 48 kHz stereo Int16 PCM chunks to Node via `__omgPlayAudio`.
const PLAY_AUDIO_CAPTURE = `(() => {
  if (window.__omgPlayAudioInstalled) return;
  window.__omgPlayAudioInstalled = true;
  ${AUDIO_TAP_HELPER}
  const audioTap = createAudioTap();
  audioTap.enableMediaTap();

  let mixer;
  let started = false;
  let lastWebAudio = 0;
  let lastHtmlMedia = 0;

  const send = (payload) => {
    const fn = window.__omgPlayAudio;
    if (typeof fn === "function") {
      try { void fn(payload); } catch {}
    }
  };

  const toBase64 = (int16) => {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let text = "";
    for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return btoa(text);
  };

  const emitChunk = (pcm, frames, peak, active) => {
    const counts = audioTap.counts();
    lastWebAudio = counts.webAudio;
    lastHtmlMedia = counts.htmlMedia;
    send({ pcm: toBase64(pcm), frames, peak, active, webAudio: counts.webAudio, htmlMedia: counts.htmlMedia });
  };

  const emitMeta = () => {
    const counts = audioTap.counts();
    if (counts.webAudio === lastWebAudio && counts.htmlMedia === lastHtmlMedia) return;
    lastWebAudio = counts.webAudio;
    lastHtmlMedia = counts.htmlMedia;
    send({ metaOnly: true, webAudio: counts.webAudio, htmlMedia: counts.htmlMedia });
  };

  const attachScriptProcessorFallback = (activeMixer) => {
    try {
      const ctx = activeMixer.context;
      if (typeof ctx.createScriptProcessor !== "function") return;
      const proc = ctx.createScriptProcessor(2048, 2, 2);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      let tail = 0;
      proc.onaudioprocess = (event) => {
        const left = event.inputBuffer.getChannelData(0);
        const right = event.inputBuffer.numberOfChannels > 1 ? event.inputBuffer.getChannelData(1) : left;
        let peak = 0;
        const pcm = new Int16Array(left.length * 2);
        for (let i = 0; i < left.length; i++) {
          const l = Math.max(-1, Math.min(1, left[i]));
          const r = Math.max(-1, Math.min(1, right[i]));
          const abs = Math.max(Math.abs(l), Math.abs(r));
          if (abs > peak) peak = abs;
          pcm[i * 2] = l < 0 ? Math.round(l * 32768) : Math.round(l * 32767);
          pcm[i * 2 + 1] = r < 0 ? Math.round(r * 32768) : Math.round(r * 32767);
        }
        const active = peak > ${AUDIO_ACTIVE_THRESHOLD};
        if (active || tail > 0) {
          tail = active ? 2 : tail - 1;
          emitChunk(pcm, left.length, peak, active);
        }
      };
      activeMixer.connectRaw(activeMixer.bus, proc);
      activeMixer.connectRaw(proc, silent);
      activeMixer.connectRaw(silent, ctx.destination);
      activeMixer.wake();
    } catch {}
  };

  const ensureCapture = () => {
    emitMeta();
    if (started) return;
    started = true;
    mixer = audioTap.createMixer({ sampleRate: ${AUDIO_SAMPLE_RATE}, destination: false });
    if (!mixer) return;
    const ctx = mixer.context;
    const startWorklet = async () => {
      if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") {
        attachScriptProcessorFallback(mixer);
        return;
      }
      let blobUrl;
      try {
        blobUrl = URL.createObjectURL(new Blob([${JSON.stringify(CAPTURE_WORKLET_SOURCE)}], { type: "application/javascript" }));
        await ctx.audioWorklet.addModule(blobUrl);
        if (ctx.state === "closed") return;
        const node = new AudioWorkletNode(ctx, "playtest-audio-tap", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: "explicit",
        });
        node.port.onmessage = (event) => {
          const { pcm, frames, peak, active } = event.data;
          emitChunk(pcm, frames, peak, active);
        };
        const silent = ctx.createGain();
        silent.gain.value = 0;
        mixer.connectRaw(mixer.bus, node);
        mixer.connectRaw(node, silent);
        mixer.connectRaw(silent, ctx.destination);
        mixer.wake();
      } catch {
        attachScriptProcessorFallback(mixer);
      } finally {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      }
    };
    void startWorklet();
  };

  audioTap.onSource(() => ensureCapture());
})();`;

// AudioWorklet running on the recorder page: plays incoming 48 kHz stereo Int16 PCM through a bounded jitter buffer
// with click-free fade-in/out and continuous silence fill so MediaRecorder's audio clock never stalls.
const RECORDER_WORKLET_SOURCE = `
class PlaytestAudioPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = ${AUDIO_SAMPLE_RATE * 2};
    this.prebuffer = ${AUDIO_CHUNK_FRAMES};
    this.maxBuffer = ${Math.round(AUDIO_SAMPLE_RATE * 0.2)};
    this.targetBuffer = ${Math.round(AUDIO_SAMPLE_RATE * 0.06)};
    this.fadeSamples = 64;
    this.bufL = new Float32Array(this.capacity);
    this.bufR = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.buffered = 0;
    this.playing = false;
    this.fadeIn = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.port.onmessage = (event) => {
      const pcm = event.data && event.data.pcm;
      if (!pcm || !pcm.length) return;
      const frames = pcm.length >> 1;
      for (let i = 0; i < frames; i++) {
        this.bufL[this.writePos] = pcm[i * 2] / 32768;
        this.bufR[this.writePos] = pcm[i * 2 + 1] / 32768;
        this.writePos = (this.writePos + 1) % this.capacity;
      }
      if (this.buffered + frames > this.capacity) {
        const overflow = this.buffered + frames - this.capacity;
        this.readPos = (this.readPos + overflow) % this.capacity;
        this.buffered = this.capacity;
      } else {
        this.buffered += frames;
      }
      if (this.buffered > this.maxBuffer) {
        const drop = this.buffered - this.targetBuffer;
        this.readPos = (this.readPos + drop) % this.capacity;
        this.buffered = this.targetBuffer;
      }
      if (!this.playing && this.buffered >= this.prebuffer) {
        this.playing = true;
        this.fadeIn = this.fadeSamples;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const outL = out[0];
    const outR = out[1] || outL;
    for (let i = 0; i < outL.length; i++) {
      if (this.playing && this.buffered > 0) {
        let l = this.bufL[this.readPos];
        let r = this.bufR[this.readPos];
        this.readPos = (this.readPos + 1) % this.capacity;
        this.buffered--;
        if (this.fadeIn > 0) {
          const gain = (this.fadeSamples - this.fadeIn) / this.fadeSamples;
          l *= gain;
          r *= gain;
          this.fadeIn--;
        }
        outL[i] = l;
        outR[i] = r;
        this.lastL = l;
        this.lastR = r;
      } else {
        if (this.playing) this.playing = false;
        if (Math.abs(this.lastL) > 1e-5 || Math.abs(this.lastR) > 1e-5) {
          this.lastL *= 0.92;
          this.lastR *= 0.92;
          outL[i] = this.lastL;
          outR[i] = this.lastR;
        } else {
          this.lastL = 0;
          this.lastR = 0;
          outL[i] = 0;
          outR[i] = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("playtest-audio-player", PlaytestAudioPlayer);
`;

// Runs in the recorder page: `__frame(jpeg)` draws a video frame, `__audio(b64)` pushes a PCM chunk, `__finish()`
// returns the WebM as base64. Kept as a string because the engine has no DOM types.
function buildRecorderScript(width: number, height: number, withAudio: boolean): string {
  return `(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = ${width};
    canvas.height = ${height};
    document.body.append(canvas);
    const context = canvas.getContext("2d");
    const videoStream = canvas.captureStream(0);
    const [track] = videoStream.getVideoTracks();
    const tracks = [track];
    let audioCtx;
    let audioPlayer;
    let hasAudioTrack = false;
    if (${withAudio ? "true" : "false"} && window.AudioContext && typeof AudioWorkletNode !== "undefined") {
      let workletUrl;
      try {
        audioCtx = new AudioContext({ sampleRate: ${AUDIO_SAMPLE_RATE} });
        workletUrl = URL.createObjectURL(new Blob([${JSON.stringify(RECORDER_WORKLET_SOURCE)}], { type: "text/javascript" }));
        await audioCtx.audioWorklet.addModule(workletUrl);
        audioPlayer = new AudioWorkletNode(audioCtx, "playtest-audio-player", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        const audioDest = audioCtx.createMediaStreamDestination();
        audioPlayer.connect(audioDest);
        const audioTrack = audioDest.stream.getAudioTracks()[0];
        if (audioTrack) {
          tracks.push(audioTrack);
          hasAudioTrack = true;
        }
      } catch {
        if (audioCtx) {
          audioCtx.close().catch(() => {});
          audioCtx = undefined;
          audioPlayer = undefined;
        }
      } finally {
        if (workletUrl) URL.revokeObjectURL(workletUrl);
      }
    }
    const stream = new MediaStream(tracks);
    const candidates = hasAudioTrack
      ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
      : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    const type = candidates.find((each) => MediaRecorder.isTypeSupported(each));
    if (!type) throw new Error("This browser can't record video.");
    const recorder = new MediaRecorder(stream, {
      mimeType: type,
      videoBitsPerSecond: ${BITRATE},
      ...(hasAudioTrack ? { audioBitsPerSecond: ${AUDIO_BITRATE} } : {}),
    });
    const parts = [];
    let bytes = 0;
    let recordError = "";
    recorder.ondataavailable = (event) => {
      if (event.data.size && bytes < ${MAX_BYTES}) {
        parts.push(event.data);
        bytes += event.data.size;
      }
    };
    recorder.onerror = (event) => {
      recordError = String((event && event.error && event.error.message) || "MediaRecorder error");
    };
    let began = 0;
    let drawing = Promise.resolve();
    let drawn = 0;
    const fromBase64 = (encoded) => {
      const raw = atob(encoded);
      const buf = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
      return buf;
    };
    window.__audio = (encoded) => {
      if (!audioPlayer || recordError || recorder.state !== "recording") return;
      const buf = fromBase64(encoded);
      const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength >> 1);
      audioPlayer.port.postMessage({ pcm }, [pcm.buffer]);
    };
    window.__frame = (data) => {
      drawing = drawing.then(async () => {
        if (recordError) return;
        const picture = await createImageBitmap(new Blob([fromBase64(data)], { type: "image/jpeg" }));
        context.drawImage(picture, 0, 0, canvas.width, canvas.height);
        picture.close();
        if (recorder.state === "inactive") {
          began = performance.now();
          try {
            recorder.start(1000);
          } catch (cause) {
            recordError = String((cause && cause.message) || cause);
            return;
          }
        }
        track.requestFrame();
        drawn++;
      }).catch(() => {});
      return drawing;
    };
    window.__finish = async () => {
      await drawing;
      if (recorder.state === "inactive") {
        if (audioCtx) await audioCtx.close().catch(() => {});
        return { video: "", duration: 0, drawn, ...(recordError ? { error: recordError } : {}) };
      }
      // Push one final video frame at the stop timestamp so visually static scenes with audio keep full video length.
      if (drawn && !recordError) {
        try { track.requestFrame(); } catch {}
      }
      // A busy machine's encoder may have given nothing yet: ask for what it has, with the last picture again, until it
      // has given some (3 s at most), so a short playtest isn't an empty video.
      for (let tries = 0; drawn && !bytes && !recordError && recorder.state !== "inactive" && tries < 30; tries++) {
        track.requestFrame();
        try { recorder.requestData(); } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      let finishStop = () => {};
      const stopped = new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        finishStop = done;
        const timer = setTimeout(done, 5000);
        recorder.onstop = done;
        const previousError = recorder.onerror;
        recorder.onerror = (event) => {
          if (previousError) previousError(event);
          done();
        };
      });
      try {
        if (recorder.state !== "inactive") recorder.stop();
        else finishStop();
      } catch (cause) {
        recordError = String((cause && cause.message) || cause);
        finishStop();
      }
      await stopped;
      if (audioCtx) await audioCtx.close().catch(() => {});
      const duration = performance.now() - began;
      const blob = new Blob(parts, { type: "video/webm" });
      const buffer = new Uint8Array(await blob.arrayBuffer());
      let text = "";
      for (let at = 0; at < buffer.length; at += 0x8000) text += String.fromCharCode(...buffer.subarray(at, at + 0x8000));
      return { video: btoa(text), duration, drawn, ...(recordError ? { error: recordError } : {}) };
    };
    return hasAudioTrack;
  })()`;
}

export interface RecordOptions {
  width: number;
  height: number;
  /** Capture game audio (Web Audio and HTMLMediaElement) alongside video; true by default. */
  audio?: boolean;
  /** Optional raw base64 JPEG frame observer so a live viewer shares the same CDP screencast without duplicate encoding. */
  onFrame?: (base64Jpeg: string) => void;
}

export interface RecordingAudio {
  /** Whether audible (non-silent) game audio was captured during the recording. */
  captured: boolean;
  /** Approximate duration of audible audio in milliseconds. */
  activeMs: number;
  /** Peak amplitude in dBFS (0 is full scale), present when `captured` is true. */
  peakDb?: number;
  /** Distinct audio sources observed on the game page. */
  sources: { webAudio: number; htmlMedia: number };
}

export interface Recording {
  /** Stops and writes the video to `file`; why there is none when it isn't written. */
  finish(file: string): Promise<{ saved: true; audio?: RecordingAudio } | { saved: false; why: string }>;
}

interface AudioChunkPayload {
  metaOnly?: boolean;
  pcm?: string;
  frames?: number;
  peak?: number;
  active?: boolean;
  webAudio?: number;
  htmlMedia?: number;
}

/** Starts recording `page`, a `width`×`height` game; the recorder page is closed by `finish` or with the browser. */
export async function record(browser: Browser, page: Page, options: RecordOptions): Promise<Recording> {
  const { width, height } = options;
  const captureAudio = options.audio !== false;
  const recorder = await browser.newPage({ viewport: { width, height } });
  if (captureAudio) {
    // Serve the recorder page from a virtual loopback origin so `isSecureContext` is true
    // (AudioWorklet is unavailable on `about:blank`) without touching the network or preview server.
    await recorder.route(RECORDER_URL, (route) =>
      route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>recorder</title>" }),
    );
    await recorder.goto(RECORDER_URL, { waitUntil: "domcontentloaded" });
  }
  const audioReady = await recorder.evaluate<boolean>(buildRecorderScript(width, height, captureAudio));
  const audioActive = captureAudio && audioReady;
  // The game stays the page in front, so it isn't treated as hidden.
  await page.bringToFront();

  const started = Date.now();
  const minGap = 1000 / FRAME_RATE;
  let last = 0;
  let frames = 0;
  let recorderStarted = false;
  let stopped = false;
  let crashed = false;
  let inFlight = false;
  let pending: string | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let sending = Promise.resolve();

  // Audio capture state (used only when `audioActive` is true).
  let audioActiveMs = 0;
  let audioPeak = 0;
  let webAudioSources = 0;
  let htmlMediaSources = 0;
  let audioInFlight = false;
  let audioSending = Promise.resolve();
  const audioQueue: string[] = [];

  const drainAudio = () => {
    if (audioInFlight || stopped || crashed || !audioQueue.length) return;
    const chunk = audioQueue.shift()!;
    audioInFlight = true;
    const waitFirstFrame = recorderStarted ? Promise.resolve() : sending;
    audioSending = waitFirstFrame
      .then(() =>
        withTimeout(
          recorder.evaluate((encoded) => (globalThis as unknown as { __audio?(data: string): void }).__audio?.(encoded), chunk),
          FLUSH_TIMEOUT_MS,
          "encoding audio chunk",
        ),
      )
      .catch(() => {})
      .finally(() => {
        audioInFlight = false;
        if (!stopped && !crashed && audioQueue.length) drainAudio();
      });
  };

  if (audioActive) {
    await page.exposeBinding("__omgPlayAudio", (_source, raw: AudioChunkPayload) => {
      if (!raw || typeof raw !== "object") return;
      if (typeof raw.webAudio === "number") webAudioSources = Math.max(webAudioSources, raw.webAudio);
      if (typeof raw.htmlMedia === "number") htmlMediaSources = Math.max(htmlMediaSources, raw.htmlMedia);
      if (stopped || crashed || Date.now() - started > MAX_SECONDS * 1000) return;
      if (raw.metaOnly || typeof raw.pcm !== "string" || !raw.pcm || frames === 0) return;
      if (raw.active) {
        const chunkFrames = typeof raw.frames === "number" && raw.frames > 0 ? raw.frames : AUDIO_CHUNK_FRAMES;
        audioActiveMs += (chunkFrames / AUDIO_SAMPLE_RATE) * 1000;
        if (typeof raw.peak === "number" && raw.peak > audioPeak) audioPeak = raw.peak;
      }
      if (audioQueue.length >= AUDIO_MAX_QUEUE) audioQueue.shift();
      audioQueue.push(raw.pcm);
      drainAudio();
    });
    await page.addInitScript(PLAY_AUDIO_CAPTURE);
  }

  const session: CDPSession = await page.context().newCDPSession(page);
  recorder.on("crash", () => {
    crashed = true;
    stopped = true;
    pending = undefined;
    audioQueue.length = 0;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  });
  const push = (data: string) => {
    last = Date.now();
    frames++;
    inFlight = true;
    sending = withTimeout(
      recorder.evaluate((encoded) => (globalThis as unknown as { __frame(data: string): Promise<void> }).__frame(encoded), data),
      FLUSH_TIMEOUT_MS,
      "encoding video frame",
    )
      .then(() => {
        recorderStarted = true;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        if (stopped || crashed || pending === undefined) return;
        const wait = minGap - (Date.now() - last);
        if (wait <= 0) flush();
        else if (!flushTimer) flushTimer = setTimeout(flush, Math.ceil(wait));
      });
  };
  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pending === undefined || inFlight || crashed) return;
    const data = pending;
    pending = undefined;
    push(data);
  };
  session.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
    void session.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
    options.onFrame?.(frame.data);
    const now = Date.now();
    if (stopped || crashed || now - started > MAX_SECONDS * 1000) return;
    if (inFlight) {
      // Bound backpressure: keep only the newest frame while the current encode is in flight.
      pending = frame.data;
      return;
    }
    const wait = minGap - (now - last);
    if (wait <= 0) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      pending = undefined;
      push(frame.data);
      return;
    }
    // Keep the latest frame within the rate-limit window so a burst's final paint isn't dropped.
    pending = frame.data;
    if (!flushTimer) flushTimer = setTimeout(flush, Math.ceil(wait));
  });
  await session.send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
  return {
    async finish(file) {
      stopped = true;
      audioQueue.length = 0;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      await session.send("Page.stopScreencast").catch(() => {});
      try {
        if (crashed || recorder.isClosed()) return { saved: false, why: "the recorder page crashed" };
        await withTimeout(Promise.all([sending, audioSending]), FLUSH_TIMEOUT_MS, "flushing recording").catch(() => {});
        if (!crashed && !recorder.isClosed() && pending !== undefined) {
          const finalFrame = pending;
          pending = undefined;
          push(finalFrame);
          await withTimeout(sending, FLUSH_TIMEOUT_MS, "flushing final video frame").catch(() => {});
        }
        if (!frames) return { saved: false, why: "the game showed no frames" };
        const finished = await withTimeout(
          recorder.evaluate(() => (globalThis as unknown as { __finish(): Promise<{ video: string; duration: number; drawn: number; error?: string }> }).__finish()),
          FINISH_TIMEOUT_MS,
          "finishing recording",
        ).catch((cause: unknown) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
        if (!("video" in finished)) return { saved: false, why: finished.error };
        const { video, duration, drawn, error } = finished;
        const bytes = Buffer.from(video, "base64");
        // The browser can encode nothing at all; an empty file isn't a video. The counts say where it stopped.
        if (!bytes.length) return { saved: false, why: error ? `the browser recorder failed: ${error}` : `the browser encoded none of its ${frames} frames (${drawn} drawn)` };
        await writeFile(file, withDuration(bytes, duration));
        if (!audioActive) return { saved: true };
        const captured = audioActiveMs > 0 && audioPeak > 0;
        const peakDb = captured ? Math.round(20 * Math.log10(Math.min(1, audioPeak)) * 10) / 10 : undefined;
        return {
          saved: true,
          audio: {
            captured,
            activeMs: Math.round(audioActiveMs),
            ...(peakDb !== undefined ? { peakDb } : {}),
            sources: { webAudio: webAudioSources, htmlMedia: htmlMediaSources },
          },
        };
      } finally {
        await session.detach().catch(() => {});
        await recorder.close().catch(() => {});
      }
    },
  };
}

const INFO = 0x1549a966;
const DURATION = 0x4489;

/** A WebM's element at `at`: its id (marker kept), where its content starts, and its size (undefined: unknown). */
function element(bytes: Buffer, at: number): { id: number; start: number; size: number | undefined } {
  const idLength = Math.clz32(bytes[at]!) - 23;
  let id = 0;
  for (let index = 0; index < idLength; index++) id = id * 256 + bytes[at + index]!;
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt]!) - 23;
  let size = bytes[sizeAt]! & (0xff >> sizeLength);
  let unknown = size === 0xff >> sizeLength;
  for (let index = 1; index < sizeLength; index++) {
    size = size * 256 + bytes[sizeAt + index]!;
    unknown &&= bytes[sizeAt + index] === 0xff;
  }
  return { id, start: sizeAt + sizeLength, size: unknown ? undefined : size };
}

/**
 * MediaRecorder's WebM says nothing of how long it is, so players can't show its length or seek in it: this adds
 * the Duration to its Segment's Info. Anything not laid out as expected is left as it is.
 */
export function withDuration(webm: Buffer, ms: number): Buffer {
  try {
    const header = element(webm, 0);
    if (header.size === undefined) return webm;
    const segment = element(webm, header.start + header.size);
    // The Segment's size is unknown as MediaRecorder writes it, so growing the Info doesn't change it.
    if (segment.id !== 0x18538067 || segment.size !== undefined) return webm;
    let at = segment.start;
    while (at < webm.length) {
      const child = element(webm, at);
      if (child.size === undefined) return webm;
      if (child.id === INFO) {
        const content = webm.subarray(child.start, child.start + child.size);
        for (let inner = 0; inner < content.length; ) {
          const field = element(content, inner);
          if (field.id === DURATION || field.size === undefined) return webm;
          inner = field.start + field.size;
        }
        const duration = Buffer.alloc(11);
        duration.set([0x44, 0x89, 0x88]);
        duration.writeDoubleBE(ms, 3);
        const size = Buffer.alloc(8);
        size[0] = 0x01;
        size.writeUIntBE(content.length + duration.length, 2, 6);
        return Buffer.concat([webm.subarray(0, at + 4), size, content, duration, webm.subarray(child.start + child.size)]);
      }
      at = child.start + child.size;
    }
  } catch {
    // Not the WebM expected: as it is.
  }
  return webm;
}
