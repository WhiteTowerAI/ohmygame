// Custom flat-aesthetic audio waveform player shared by Canvas audio nodes, AudioDialog, Code preview, and Chat turn diffs.
// Avoids native macOS WebKit/browser `<audio controls>` chrome, decodes waveforms lazily via OfflineAudioContext,
// coordinates single-active playback across the app, and releases `<audio>` file handles on unmount.
import { type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  audioFormatLabel,
  cachedAudioWaveform,
  CARD_WAVEFORM_BARS,
  claimAudioPlayback,
  confirmAudioPlayback,
  formatAudioTime,
  isInteractiveSpaceTarget,
  loadAudioWaveform,
  releaseAudioElement,
  releaseAudioPlayback,
  SPACE_TAP_MAX_MS,
  VIEWER_WAVEFORM_BARS,
  type AudioWaveformData,
} from "./audio-waveform.ts";
import { formatBytes } from "./format.ts";
import { t } from "./i18n.ts";
import { Pause, Play, Repeat, Volume2, VolumeX } from "./icons.ts";
import { useNearViewport } from "./media-thumbnails.ts";

export interface AudioPlayerProps {
  src: string;
  /** Compact `card` for Canvas nodes / turn diffs; roomy `viewer` for AudioDialog and Code panel preview. */
  variant?: "card" | "viewer";
  /** Project-relative path or display filename used for the uppercase format pill (`WAV`, `MP3`, `OGG`, …). */
  fileName?: string;
  /** Optional byte size shown in `viewer` mode and used to skip waveform decoding on >20 MB files. */
  fileBytes?: number;
  /** Pause inline playback automatically while an external viewer modal is open over this card. */
  suspended?: boolean;
  /** Defer cold waveform/metadata decoding (e.g. while Canvas is zoomed out in overview or actively moving). */
  deferDecode?: boolean;
  /** Auto-start playback once mounted (used by `AudioDialog`). */
  autoPlay?: boolean;
  /**
   * Optional Spacebar play/pause shortcut:
   * - `"tap"` triggers on a quick Space release (<280ms with no pointer drag) so Canvas Space+Drag panning stays intact.
   * - `"direct"` triggers immediately on Space keydown (used inside `AudioDialog`).
   */
  spaceShortcut?: "tap" | "direct";
  /** Optional double-click handler on the card background (e.g. opening `AudioDialog` from a Canvas node). */
  onOpen?: () => void;
  className?: string;
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export function AudioPlayer({
  src,
  variant = "card",
  fileName,
  fileBytes,
  suspended = false,
  deferDecode = false,
  autoPlay = false,
  spaceShortcut,
  onOpen,
  className,
}: AudioPlayerProps) {
  const barCount = variant === "viewer" ? VIEWER_WAVEFORM_BARS : CARD_WAVEFORM_BARS;
  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekRef = useRef<number | undefined>(undefined);
  const scrubbingRef = useRef(false);
  const nearViewport = useNearViewport(rootRef, { rootMargin: variant === "viewer" ? "600px" : "300px" });

  const [waveform, setWaveform] = useState<AudioWaveformData | null | undefined>(() => cachedAudioWaveform(src, barCount));
  const [metaDuration, setMetaDuration] = useState<number>();
  const [currentTime, setCurrentTime] = useState(0);
  const [scrubRatio, setScrubRatio] = useState<number>();
  const [hoverRatio, setHoverRatio] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [muted, setMuted] = useState(false);

  const duration = metaDuration ?? (waveform && waveform.duration > 0 ? waveform.duration : undefined);
  const format = audioFormatLabel(fileName);

  // Reset per-URL playback state when `src` changes in place (e.g. switching versions on a Canvas node).
  const prevSrcRef = useRef(src);
  useEffect(() => {
    if (prevSrcRef.current === src) return;
    prevSrcRef.current = src;
    const audio = audioRef.current;
    if (audio) releaseAudioElement(audio);
    pendingSeekRef.current = undefined;
    scrubbingRef.current = false;
    setWaveform(cachedAudioWaveform(src, barCount));
    setMetaDuration(undefined);
    setCurrentTime(0);
    setScrubRatio(undefined);
    setPlaying(false);
  }, [src, barCount]);

  // Attach `src` imperatively rather than as a JSX prop so transitioning from idle (`no src`)
  // to playing inside a user gesture never triggers a second React `src` write that aborts `play()`.
  const attachSource = useCallback(
    (preload: "auto" | "metadata"): HTMLAudioElement | null => {
      const audio = audioRef.current;
      if (!audio) return null;
      if (audio.getAttribute("src") !== src) {
        audio.preload = preload;
        audio.src = src;
        audio.load();
      } else if (preload === "auto" && audio.preload !== "auto") {
        audio.preload = "auto";
      }
      return audio;
    },
    [src],
  );

  // Lazily decode waveform peaks + duration once near the viewport (serving cached peaks immediately even when deferred).
  useEffect(() => {
    if (!nearViewport) return;
    const cached = cachedAudioWaveform(src, barCount);
    if (cached !== undefined) {
      setWaveform(cached);
      return;
    }
    if (deferDecode) return;
    const controller = new AbortController();
    let live = true;
    void loadAudioWaveform(src, barCount, { fileBytes, signal: controller.signal }).then((result) => {
      if (!live) return;
      setWaveform(result);
    });
    return () => {
      live = false;
      controller.abort();
    };
  }, [src, barCount, fileBytes, nearViewport, deferDecode]);

  // Fall back to `preload="metadata"` only when waveform decode failed or was skipped (>20 MB) so duration still loads.
  useEffect(() => {
    if (!nearViewport || deferDecode || waveform !== null) return;
    attachSource("metadata");
  }, [nearViewport, deferDecode, waveform, attachSource]);

  // Pause inline playback when a modal viewer opens over this card.
  useEffect(() => {
    if (!suspended) return;
    const audio = audioRef.current;
    if (audio && !audio.paused) audio.pause();
  }, [suspended]);

  // Release `<audio>` file handle cleanly on unmount via React's callback-ref null pass.
  const setAudioNode = useCallback((node: HTMLAudioElement | null) => {
    if (audioRef.current && audioRef.current !== node) releaseAudioElement(audioRef.current);
    audioRef.current = node;
  }, []);

  // Auto-play support for `AudioDialog` (runs after the `src`-change reset above).
  useEffect(() => {
    if (!autoPlay) return;
    const audio = attachSource("auto");
    if (!audio) return;
    claimAudioPlayback(audio);
    void audio.play().catch(() => {
      releaseAudioPlayback(audio);
      setPlaying(false);
    });
  }, [autoPlay, attachSource]);

  const hasPeaks = Boolean(waveform?.peaks);
  // Smooth playhead animation while playing without triggering redundant 60Hz React renders when neither bar nor timestamp changed.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let lastBar = -1;
    let lastTick = -1;
    let lastTime = -1;
    const tick = () => {
      const audio = audioRef.current;
      if (audio && !scrubbingRef.current) {
        const next = audio.currentTime;
        const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
        if (hasPeaks && total && total > 0) {
          const ratio = clamp01(next / total);
          const bar = Math.floor(ratio * barCount + 0.5);
          const displayTick = total < 10 ? Math.round(next * 10) : Math.floor(next);
          if (bar !== lastBar || displayTick !== lastTick) {
            lastBar = bar;
            lastTick = displayTick;
            setCurrentTime(next);
          }
        } else if (Math.abs(next - lastTime) >= 0.016) {
          lastTime = next;
          setCurrentTime(next);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, hasPeaks, duration, barCount]);

  const togglePlay = useCallback(() => {
    const audio = attachSource("auto");
    if (!audio) return;
    if (audio.paused) {
      if (duration && audio.currentTime >= duration - 0.02) audio.currentTime = 0;
      claimAudioPlayback(audio);
      void audio.play().catch(() => {
        releaseAudioPlayback(audio);
        setPlaying(false);
      });
    } else {
      audio.pause();
    }
  }, [attachSource, duration]);

  const togglePlayRef = useRef(togglePlay);
  togglePlayRef.current = togglePlay;

  // Optional Spacebar audition shortcut: `"tap"` preserves Canvas Space+Drag panning; `"direct"` toggles immediately in AudioDialog.
  useEffect(() => {
    if (!spaceShortcut || suspended) return;
    if (spaceShortcut === "direct") {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.code !== "Space" || event.repeat || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
        if (isInteractiveSpaceTarget(event.target)) return;
        event.preventDefault();
        togglePlayRef.current();
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
    let pending: { at: number; dragged: boolean } | undefined;
    const ownsCanvasEvent = (target: EventTarget | null): boolean => {
      const root = rootRef.current;
      if (!root || root.getClientRects().length === 0) return false;
      const canvasEl = root.closest(".canvas-flow, .canvas-page");
      if (!canvasEl || canvasEl.getClientRects().length === 0) return false;
      if (target instanceof Node && canvasEl.contains(target)) return true;
      return (target === document.body || target === document.documentElement) && canvasEl.matches(":hover");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isInteractiveSpaceTarget(event.target) || document.querySelector('[role="dialog"]') || !ownsCanvasEvent(event.target)) return;
      pending = { at: performance.now(), dragged: false };
    };
    const onPointerDown = () => {
      if (pending) pending.dragged = true;
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" || !pending) return;
      const tap = pending;
      pending = undefined;
      if (tap.dragged || performance.now() - tap.at >= SPACE_TAP_MAX_MS) return;
      if (isInteractiveSpaceTarget(event.target) || document.querySelector('[role="dialog"]') || !ownsCanvasEvent(event.target)) return;
      togglePlayRef.current();
    };
    const onBlur = () => {
      pending = undefined;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [spaceShortcut, suspended]);

  const seekToRatio = useCallback(
    (ratio: number) => {
      const clamped = clamp01(ratio);
      const audio = attachSource("auto");
      if (!audio) return;
      const targetDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
      if (targetDuration && targetDuration > 0 && Number.isFinite(audio.duration) && audio.duration > 0) {
        const nextTime = clamped * targetDuration;
        audio.currentTime = nextTime;
        setCurrentTime(nextTime);
        pendingSeekRef.current = undefined;
      } else {
        pendingSeekRef.current = clamped;
        if (targetDuration && targetDuration > 0) setCurrentTime(clamped * targetDuration);
      }
    },
    [attachSource, duration],
  );

  const ratioFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  };

  const onTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    scrubbingRef.current = true;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Best-effort capture; pointerup still fires on the element.
    }
    const ratio = ratioFromClientX(event.clientX);
    setScrubRatio(ratio);
    seekToRatio(ratio);
  };

  const onTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const ratio = ratioFromClientX(event.clientX);
    setHoverRatio(ratio);
    if (!scrubbingRef.current) return;
    event.stopPropagation();
    setScrubRatio(ratio);
    seekToRatio(ratio);
  };

  const finishScrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    event.stopPropagation();
    scrubbingRef.current = false;
    const ratio = ratioFromClientX(event.clientX);
    setScrubRatio(undefined);
    seekToRatio(ratio);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  };

  const cancelScrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    event.stopPropagation();
    scrubbingRef.current = false;
    setScrubRatio(undefined);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
  };

  const onTrackKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const total = duration ?? 0;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      togglePlay();
      return;
    }
    const isSeekKey =
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowDown" ||
      event.key === "Home" ||
      event.key === "End";
    if (!isSeekKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!total) return;
    const step = Math.min(total < 10 ? 0.5 : 5, Math.max(0.05, total / 10));
    let next = currentTime;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") next = Math.min(total, currentTime + step);
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = Math.max(0, currentTime - step);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = total;
    seekToRatio(next / total);
  };

  const syncDuration = (el: HTMLAudioElement) => {
    if (!Number.isFinite(el.duration) || el.duration <= 0) return;
    setMetaDuration(el.duration);
    if (pendingSeekRef.current !== undefined) {
      el.currentTime = pendingSeekRef.current * el.duration;
      setCurrentTime(el.currentTime);
      pendingSeekRef.current = undefined;
    }
  };

  const progress = scrubRatio ?? (duration && duration > 0 ? clamp01(currentTime / duration) : 0);
  const shownTime = scrubRatio !== undefined && duration ? scrubRatio * duration : currentTime;
  const peaks = waveform?.peaks;
  const viewWidth = barCount * 6 - 3;
  const viewHeight = variant === "viewer" ? 76 : 48;

  return (
    <div
      ref={rootRef}
      className={`audio-player is-${variant}${playing ? " is-playing" : ""}${className ? ` ${className}` : ""}`}
      onDoubleClick={
        onOpen
          ? (event) => {
              if ((event.target as HTMLElement).closest("button, .audio-player-track")) return;
              onOpen();
            }
          : undefined
      }
    >
      <audio
        ref={setAudioNode}
        loop={loop}
        muted={muted}
        onLoadedMetadata={(event) => syncDuration(event.currentTarget)}
        onDurationChange={(event) => syncDuration(event.currentTarget)}
        onPlay={(event) => {
          setPlaying(confirmAudioPlayback(event.currentTarget));
        }}
        onPause={(event) => {
          if (!event.currentTarget.paused) return;
          releaseAudioPlayback(event.currentTarget);
          setPlaying(false);
        }}
        onEnded={(event) => {
          const el = event.currentTarget;
          releaseAudioPlayback(el);
          setPlaying(false);
          if (!el.loop) {
            el.currentTime = 0;
            setCurrentTime(0);
          }
        }}
        onTimeUpdate={(event) => {
          // While playing, the throttled rAF loop drives discrete bar/timestamp updates without redundant renders.
          if (!playing && !scrubbingRef.current) setCurrentTime(event.currentTarget.currentTime);
        }}
      />
      <div
        ref={trackRef}
        className="audio-player-track nodrag nopan"
        role="slider"
        tabIndex={0}
        aria-label={t("audio.seek")}
        aria-valuemin={0}
        aria-valuemax={duration ? Math.round(duration * 10) / 10 : 0}
        aria-valuenow={Math.round(shownTime * 10) / 10}
        aria-valuetext={`${formatAudioTime(shownTime, duration)} / ${duration !== undefined ? formatAudioTime(duration, duration) : "--:--"}`}
        onPointerDown={onTrackPointerDown}
        onPointerMove={onTrackPointerMove}
        onPointerUp={finishScrub}
        onPointerCancel={cancelScrub}
        onPointerLeave={() => setHoverRatio(undefined)}
        onKeyDown={onTrackKeyDown}
      >
        {peaks ? (
          <svg className="audio-player-waveform" viewBox={`0 0 ${viewWidth} ${viewHeight}`} preserveAspectRatio="none" aria-hidden="true">
            {peaks.map((heightRatio, index) => {
              const barHeight = Math.max(4, heightRatio * (viewHeight - 4));
              const y = (viewHeight - barHeight) / 2;
              const barMid = (index + 0.5) / peaks.length;
              const isPlayed = progress > 0 && barMid <= progress;
              const isHover = hoverRatio !== undefined && !isPlayed && barMid <= hoverRatio;
              return (
                <rect
                  key={index}
                  x={index * 6}
                  y={y}
                  width={3}
                  height={barHeight}
                  rx={1.5}
                  className={isPlayed ? "is-played" : isHover ? "is-hover" : undefined}
                />
              );
            })}
          </svg>
        ) : (
          <div className="audio-player-rail" aria-hidden="true">
            <div className="audio-player-rail-fill" style={{ width: `${progress * 100}%` }} />
            <span className="audio-player-rail-thumb" style={{ left: `${progress * 100}%` }} />
          </div>
        )}
      </div>
      <div className="audio-player-controls">
        <button
          type="button"
          className={`audio-player-play nodrag nopan${playing ? " is-playing" : ""}`}
          aria-label={t(playing ? "audio.pause" : "audio.play")}
          title={t(playing ? "audio.pause" : "audio.play")}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            togglePlay();
          }}
        >
          {playing ? <Pause size={variant === "viewer" ? 14 : 12} /> : <Play size={variant === "viewer" ? 14 : 12} />}
        </button>
        <span className="audio-player-time">
          <span>{formatAudioTime(shownTime, duration)}</span>
          <span className="audio-player-time-sep">/</span>
          <span className="audio-player-time-total">{duration !== undefined ? formatAudioTime(duration, duration) : "--:--"}</span>
        </span>
        <div className="audio-player-meta">
          {format ? <span className="audio-player-format">{format}</span> : null}
          {variant === "viewer" && fileBytes !== undefined && fileBytes > 0 ? (
            <span className="audio-player-bytes">{formatBytes(fileBytes)}</span>
          ) : null}
          {variant === "viewer" ? (
            <button
              type="button"
              className={`audio-player-toggle nodrag nopan${muted ? " is-active" : ""}`}
              aria-label={t(muted ? "audio.unmute" : "audio.mute")}
              title={t(muted ? "audio.unmute" : "audio.mute")}
              aria-pressed={muted}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setMuted((value) => !value);
              }}
            >
              {muted ? <VolumeX size="sm" /> : <Volume2 size="sm" />}
            </button>
          ) : null}
          <button
            type="button"
            className={`audio-player-toggle nodrag nopan${loop ? " is-active" : ""}`}
            aria-label={t("audio.loop")}
            title={t("audio.loop")}
            aria-pressed={loop}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setLoop((value) => !value);
            }}
          >
            <Repeat size={variant === "viewer" ? "sm" : "xs"} />
          </button>
        </div>
      </div>
    </div>
  );
}
