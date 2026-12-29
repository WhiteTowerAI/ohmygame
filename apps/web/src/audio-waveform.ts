// Pure audio waveform peak sampling, formatting, bounded Web Audio decode cache, and single-active playback coordination.
// Zero React dependencies so unit tests and non-UI callers can use these helpers directly.

export interface AudioWaveformData {
  peaks: number[];
  duration: number;
}

export interface PauseableAudio {
  pause(): void;
}

export const CARD_WAVEFORM_BARS = 48;
export const VIEWER_WAVEFORM_BARS = 72;
export const SPACE_TAP_MAX_MS = 280;
// Common multiple of CARD_WAVEFORM_BARS (48 × 3) and VIEWER_WAVEFORM_BARS (72 × 2) so one decode serves both sizes.
const CANONICAL_WAVEFORM_BARS = 144;
const MIN_BAR_HEIGHT = 0.12;
const MAX_WAVEFORM_ENTRIES = 120;
const MAX_WAVEFORM_BYTES = 20 * 1024 * 1024;
const DECODE_CONCURRENCY = 2;

interface InFlightWaveform {
  promise: Promise<AudioWaveformData | null>;
  controller: AbortController;
  refs: number;
}

const waveformCache = new Map<string, AudioWaveformData | null>();
const inFlightWaveforms = new Map<string, InFlightWaveform>();

let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];

function runDecodeSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  const acquire =
    activeDecodes < DECODE_CONCURRENCY
      ? ((activeDecodes += 1), Promise.resolve())
      : new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            const index = decodeWaiters.indexOf(wake);
            if (index >= 0) decodeWaiters.splice(index, 1);
            reject(new DOMException("Aborted", "AbortError"));
          };
          const wake = () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          decodeWaiters.push(wake);
        });
  return acquire.then(async () => {
    try {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return await task();
    } finally {
      const next = decodeWaiters.shift();
      if (next) next();
      else activeDecodes = Math.max(0, activeDecodes - 1);
    }
  });
}

function cacheWaveform(url: string, value: AudioWaveformData | null): AudioWaveformData | null {
  waveformCache.delete(url);
  waveformCache.set(url, value);
  while (waveformCache.size > MAX_WAVEFORM_ENTRIES) {
    const oldest = waveformCache.keys().next().value;
    if (oldest === undefined) break;
    waveformCache.delete(oldest);
  }
  return value;
}

/** Max-pools canonical cached peaks down to `barCount` (zero re-fetch/re-decode across card and viewer sizes). */
export function downsampleWaveformPeaks(peaks: readonly number[], barCount: number): number[] {
  const count = Math.max(0, Math.floor(barCount));
  if (count === 0) return [];
  if (peaks.length === 0) return Array.from({ length: count }, () => MIN_BAR_HEIGHT);
  if (peaks.length === count) return [...peaks];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * peaks.length) / count);
    const end = Math.max(start + 1, Math.floor(((i + 1) * peaks.length) / count));
    let peak = MIN_BAR_HEIGHT;
    for (let j = start; j < Math.min(end, peaks.length); j++) {
      const value = peaks[j] ?? MIN_BAR_HEIGHT;
      if (value > peak) peak = value;
    }
    out.push(peak);
  }
  return out;
}

function projectWaveform(data: AudioWaveformData | null, barCount: number): AudioWaveformData | null {
  if (!data) return null;
  return {
    duration: data.duration,
    peaks: downsampleWaveformPeaks(data.peaks, barCount),
  };
}

/**
 * Downsamples one or more PCM channel buffers into `barCount` normalized peak heights in `[0.12, 1]`.
 * Scans every sample per bucket so periodic tones and single-sample transients are never aliased away.
 */
export function sampleWaveformPeaks(channels: readonly ArrayLike<number>[], barCount: number): number[] {
  const count = Math.max(0, Math.floor(barCount));
  if (count === 0) return [];
  const length = channels[0]?.length ?? 0;
  if (length === 0) return Array.from({ length: count }, () => MIN_BAR_HEIGHT);

  const raw = new Float32Array(count);
  let maxPeak = 0;
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * length) / count);
    const end = Math.max(start + 1, Math.floor(((i + 1) * length) / count));
    let peak = 0;
    for (let ch = 0; ch < channels.length; ch++) {
      const data = channels[ch]!;
      const limit = Math.min(end, data.length);
      for (let sample = start; sample < limit; sample++) {
        const value = Math.abs(data[sample] ?? 0);
        if (value > peak) peak = value;
      }
    }
    raw[i] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }

  if (maxPeak < 0.001) return Array.from({ length: count }, () => MIN_BAR_HEIGHT);
  const scale = Math.max(maxPeak, 0.05);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const normalized = Math.min(1, raw[i]! / scale);
    const shaped = Math.pow(normalized, 0.85);
    out.push(Math.round((MIN_BAR_HEIGHT + shaped * (1 - MIN_BAR_HEIGHT)) * 1000) / 1000);
  }
  return out;
}

/**
 * Formats audio timestamps cleanly: sub-10s SFX use tenth-of-a-second precision (`0.4s / 1.2s`) so short
 * hits never collapse to `0:00 / 0:00`, while longer clips use `m:ss` (`0:04 / 0:16`).
 */
export function formatAudioTime(seconds: number | undefined, referenceDuration?: number): string {
  const short = referenceDuration !== undefined && Number.isFinite(referenceDuration) && referenceDuration > 0 && referenceDuration < 10;
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return short ? "0.0s" : "0:00";
  if (short) {
    const clamped = Math.min(seconds, referenceDuration);
    return `${clamped.toFixed(1)}s`;
  }
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Extracts a short uppercase format badge (`WAV`, `MP3`, `OGG`, `M4A`, …) from a filename or URL path. */
export function audioFormatLabel(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const clean = fileName.split(/[?#]/, 1)[0] ?? "";
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  const ext = base.slice(dot + 1).toUpperCase();
  return /^[A-Z0-9]{2,5}$/.test(ext) ? ext : undefined;
}

/** Reads a response body up to `maxBytes`, cancelling the stream immediately if it exceeds the cap. */
async function readBoundedArrayBuffer(response: Response, maxBytes: number): Promise<ArrayBuffer | null> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader && Number(lengthHeader) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength > maxBytes ? null : buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

async function decodeBuffer(buffer: ArrayBuffer): Promise<AudioBuffer> {
  if (typeof OfflineAudioContext !== "undefined") {
    const ctx = new OfflineAudioContext(1, 1, 44100);
    return await ctx.decodeAudioData(buffer);
  }
  if (typeof AudioContext !== "undefined") {
    const ctx = new AudioContext();
    try {
      return await ctx.decodeAudioData(buffer);
    } finally {
      void ctx.close().catch(() => {});
    }
  }
  throw new Error("Web Audio API unavailable");
}

/** Synchronously checks the waveform LRU cache (`null` means decoding previously failed permanently or was skipped). */
export function cachedAudioWaveform(url: string, barCount: number): AudioWaveformData | null | undefined {
  if (!waveformCache.has(url)) return undefined;
  const value = waveformCache.get(url)!;
  waveformCache.delete(url);
  waveformCache.set(url, value);
  return projectWaveform(value, barCount);
}

/**
 * Fetches and decodes `url` into `barCount` waveform peaks + duration using an offline audio context
 * (never opens an audio output device), bounded by a 20 MB streaming cap and 2-slot concurrency limit.
 * Multiple concurrent callers share one ref-counted request so aborting one never cancels another.
 */
export function loadAudioWaveform(
  url: string,
  barCount: number,
  options: { fileBytes?: number; signal?: AbortSignal } = {},
): Promise<AudioWaveformData | null> {
  if (options.signal?.aborted) return Promise.resolve(null);
  if (waveformCache.has(url)) return Promise.resolve(cachedAudioWaveform(url, barCount) ?? null);
  if (options.fileBytes !== undefined && options.fileBytes > MAX_WAVEFORM_BYTES) {
    cacheWaveform(url, null);
    return Promise.resolve(null);
  }

  let entry = inFlightWaveforms.get(url);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightWaveform = {
      controller,
      refs: 0,
      promise: runDecodeSlot(async () => {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          // Only cache permanent client errors; transient 5xx can recover on next view.
          return response.status >= 400 && response.status < 500 ? cacheWaveform(url, null) : null;
        }
        const buffer = await readBoundedArrayBuffer(response, MAX_WAVEFORM_BYTES);
        if (!buffer) return cacheWaveform(url, null);
        let decoded: AudioBuffer;
        try {
          decoded = await decodeBuffer(buffer);
        } catch {
          return cacheWaveform(url, null);
        }
        const channels: Float32Array[] = [];
        const channelCount = Math.min(decoded.numberOfChannels, 2);
        for (let ch = 0; ch < channelCount; ch++) channels.push(decoded.getChannelData(ch));
        const peaks = sampleWaveformPeaks(channels, CANONICAL_WAVEFORM_BARS);
        const duration = Number.isFinite(decoded.duration) && decoded.duration >= 0 ? decoded.duration : 0;
        return cacheWaveform(url, { peaks, duration });
      }, controller.signal)
        .catch(() => null)
        .finally(() => {
          if (inFlightWaveforms.get(url) === created) inFlightWaveforms.delete(url);
        }),
    };
    inFlightWaveforms.set(url, created);
    entry = created;
  }

  const active = entry;
  active.refs += 1;
  const callerSignal = options.signal;
  return new Promise<AudioWaveformData | null>((resolve) => {
    let settled = false;
    const releaseRef = () => {
      active.refs = Math.max(0, active.refs - 1);
      if (active.refs === 0) {
        if (inFlightWaveforms.get(url) === active) inFlightWaveforms.delete(url);
        active.controller.abort();
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      releaseRef();
      resolve(null);
    };
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    void active.promise.then((data) => {
      if (settled) return;
      settled = true;
      callerSignal?.removeEventListener("abort", onAbort);
      active.refs = Math.max(0, active.refs - 1);
      resolve(projectWaveform(data, barCount));
    });
  });
}

// --- Single-active audio playback coordination & safe handle teardown ---

let activePlayback: PauseableAudio | undefined;

/** Ensures only one audio player plays at a time across Canvas, Assets, Chat, Code, and AudioDialog. */
export function claimAudioPlayback(target: PauseableAudio): void {
  if (activePlayback && activePlayback !== target) {
    try {
      activePlayback.pause();
    } catch {
      // Element may already be detached.
    }
  }
  activePlayback = target;
}

/**
 * Guards `onPlay` handlers against delayed play events from a previously preempted audio element.
 * Returns `true` when `target` is allowed to own playback (current owner or idle); pauses `target` and
 * returns `false` if another player has already claimed playback in the meantime.
 */
export function confirmAudioPlayback(target: PauseableAudio): boolean {
  if (activePlayback && activePlayback !== target) {
    try {
      target.pause();
    } catch {
      // Element may already be detached.
    }
    return false;
  }
  activePlayback = target;
  return true;
}

/** Releases the single-active playback slot when `target` pauses, ends, or unmounts. */
export function releaseAudioPlayback(target: PauseableAudio): void {
  if (activePlayback === target) activePlayback = undefined;
}

/** Pauses an audio element and drops its src/decoder so Chromium/WebKit/Windows release open file handles immediately. */
export function releaseAudioElement(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  releaseAudioPlayback(audio);
  audio.pause();
  if (audio.hasAttribute("src") || audio.currentSrc) {
    audio.removeAttribute("src");
    audio.load();
  }
}

/**
 * Returns whether a global `Space` key event targets an editable or interactive element that already
 * handles Space natively, so media shortcuts never hijack typing or double-toggle focused controls.
 */
export function isInteractiveSpaceTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { isContentEditable?: boolean; tagName?: string; closest?: (selector: string) => unknown };
  if (el.isContentEditable) return true;
  if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT|BUTTON|A|AUDIO|VIDEO)$/.test(el.tagName)) return true;
  if (typeof el.closest === "function") {
    return Boolean(
      el.closest("input, textarea, select, button, a, audio, video, [contenteditable='true'], [role='slider'], [role='button'], [role='menuitem'], [role='option']"),
    );
  }
  return false;
}

/** Test-only reset for isolated unit tests. */
export function resetAudioWaveformStateForTest(): void {
  for (const entry of inFlightWaveforms.values()) entry.controller.abort();
  waveformCache.clear();
  inFlightWaveforms.clear();
  activePlayback = undefined;
}
