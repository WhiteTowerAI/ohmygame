// Live interactive AI playtest viewer: streams the persistent Chromium session via MJPEG (`/v1/play-stream`),
// renders dsh-style virtual cursor glide, click ripples, key HUD, live AI thought narration, and player controls
// (pause, human takeover with direct input forwarding, handback, live nudge, bug mark, think-pause toggle, stop).
import type { PlaytestOpEvent, PlaytestSessionSummary, PlaytestThoughtEvent, PlaytestTimelineEntry } from "@omg/protocol";
import { type CSSProperties, type FormEvent, type KeyboardEvent, type PointerEvent, type WheelEvent, useCallback, useEffect, useRef, useState } from "react";
import { fileUrl, onNewEvents, projectClient } from "../engine.ts";
import { t } from "../i18n.ts";
import {
  ArrowUp,
  Ban,
  Bot,
  Camera,
  ChevronDown,
  ChevronUp,
  CircleStop,
  Clock,
  DangerCircle,
  Gamepad2,
  Hand,
  Pause,
  Play,
  Sparkles,
  Spinner,
  WindowFrame,
} from "../icons.ts";
import { Button, IconButton, Tooltip, useToast } from "../ui/index.ts";

interface PointerVisual {
  x: number;
  y: number;
  toX?: number;
  toY?: number;
  action: string;
  pulse: number;
}

const formatElapsed = (startedAt: string, nowMs: number) => {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "00:00";
  const secs = Math.max(0, Math.floor((nowMs - start) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

function ElapsedTimer({ startedAt }: { startedAt: string }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return (
    <span className="playtest-live-timer" aria-label={t("playtest.live.stageLabel")}>
      {formatElapsed(startedAt, nowMs)}
    </span>
  );
}

const formatEntryOffset = (startedAt: string, entryAt: string) => {
  const start = Date.parse(startedAt);
  const at = Date.parse(entryAt);
  if (!Number.isFinite(start) || !Number.isFinite(at)) return "";
  const secs = Math.max(0, Math.floor((at - start) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const KEY_LABELS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Space: "Space",
  " ": "Space",
  Escape: "Esc",
  Enter: "↵",
};

const formatKeycap = (key: string) => KEY_LABELS[key] ?? (key.startsWith("Key") && key.length === 4 ? key.slice(3) : key);

export function PlaytestLive({
  root,
  session,
  visible = true,
  onSessionChange,
}: {
  root: string;
  session: PlaytestSessionSummary;
  visible?: boolean;
  onSessionChange: (next: PlaytestSessionSummary) => void;
}) {
  const toast = useToast();
  const client = useRef(projectClient(root));
  useEffect(() => {
    client.current = projectClient(root);
  }, [root]);

  const [busy, setBusy] = useState(false);
  const [nudgeText, setNudgeText] = useState("");
  const [heldKeys, setHeldKeys] = useState<string[]>(session.heldKeys);
  const [opLabel, setOpLabel] = useState<string>();
  const [pointer, setPointer] = useState<PointerVisual | undefined>(
    session.pointer ? { x: session.pointer.x, y: session.pointer.y, action: "move", pulse: 0 } : undefined,
  );
  const [playerRipple, setPlayerRipple] = useState<{ x: number; y: number; seq: number }>();
  const [timeline, setTimeline] = useState<PlaytestTimelineEntry[]>(session.timeline);
  const [feedCollapsed, setFeedCollapsed] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const lastMoveAt = useRef(0);
  const pulseSeq = useRef(0);
  const offscreenDownRef = useRef<{ x: number; y: number; clientX: number; clientY: number; button: "left" | "middle" | "right"; pointerId: number } | null>(null);

  useEffect(() => {
    setHeldKeys(session.heldKeys);
    setTimeline(session.timeline);
    setPointer(session.pointer ? { x: session.pointer.x, y: session.pointer.y, action: "move", pulse: 0 } : undefined);
    setOpLabel(undefined);
    setFrameReady(false);
    setPlayerRipple(undefined);
  }, [session.sessionId]);

  useEffect(() => {
    if (!visible) setFrameReady(false);
  }, [visible]);

  useEffect(() => {
    setHeldKeys(session.heldKeys);
  }, [session.heldKeys]);

  useEffect(() => {
    if (session.status === "paused" || session.status === "takeover") setOpLabel(undefined);
  }, [session.status]);

  // Subscribe to fine-grained operation and thought events for this live session.
  useEffect(() => {
    return onNewEvents((event) => {
      if (event.type === "playtest.op") {
        const op = event.data as PlaytestOpEvent;
        if (op.sessionId !== session.sessionId) return;
        setHeldKeys(op.heldKeys);
        if (op.phase === "done") {
          setOpLabel(undefined);
          return;
        }
        if (op.label) setOpLabel(op.label);
        if (op.phase === "prepare" && op.x !== undefined && op.y !== undefined) {
          setPointer({
            x: op.x,
            y: op.y,
            ...(op.toX !== undefined && op.toY !== undefined ? { toX: op.toX, toY: op.toY } : {}),
            action: op.action,
            pulse: op.action === "click" || op.action === "drag" ? ++pulseSeq.current : pulseSeq.current,
          });
        }
        return;
      }
      if (event.type === "playtest.thought") {
        const note = event.data as PlaytestThoughtEvent;
        if (note.sessionId !== session.sessionId) return;
        setTimeline((prev) => (prev.some((item) => item.id === note.entry.id) ? prev : [...prev.slice(-79), note.entry]));
      }
    });
  }, [session.sessionId]);

  // Keep the latest thought/nudge visible at the bottom of the compact feed.
  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [timeline.length]);

  // Focus the live stage automatically when the player enters takeover mode so keyboard controls work immediately.
  useEffect(() => {
    if (session.status === "takeover") stageRef.current?.focus();
  }, [session.status]);

  const runControl = useCallback(
    async (payload: Record<string, unknown>, silent = false) => {
      if (!silent) setBusy(true);
      try {
        const result = await client.current.run("playtest_control", { session: session.sessionId, ...payload });
        const next = (result.data as { session?: PlaytestSessionSummary } | undefined)?.session;
        if (next) onSessionChange(next);
        return result;
      } catch (cause) {
        if (!silent) toast({ title: t("playtest.live.actionFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
        return undefined;
      } finally {
        if (!silent) setBusy(false);
      }
    },
    [onSessionChange, session.sessionId, toast],
  );

  const stopSession = async () => {
    setBusy(true);
    try {
      await client.current.run("playtest_stop", { session: session.sessionId, note: t("playtest.live.stoppedByPlayer") });
    } catch (cause) {
      toast({ title: t("playtest.live.actionFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const revokeAppAccess = async () => {
    if (!session.appId) return;
    setBusy(true);
    try {
      await client.current.run("playtest_consent", { action: "revoke", appId: session.appId, scope: "always" });
      toast({ title: t("playtest.live.revokedToast", { app: session.appName || session.appId }) });
    } catch (cause) {
      toast({ title: t("playtest.live.actionFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const sendNudge = async (event: FormEvent) => {
    event.preventDefault();
    const text = nudgeText.trim();
    if (!text) return;
    setNudgeText("");
    await runControl({ action: "nudge", text });
  };

  const markMoment = async () => {
    const result = await runControl({ action: "mark", text: t("playtest.live.markedNote") });
    if (result) toast({ title: t("playtest.live.markedToast") });
  };

  const normalizedPoint = (event: PointerEvent<HTMLDivElement>): { x: number; y: number } | undefined => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return undefined;
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  };

  const mouseButton = (button: number): "left" | "middle" | "right" => (button === 2 ? "right" : button === 1 ? "middle" : "left");

  const isTakeover = session.status === "takeover";
  const isPaused = session.status === "paused";
  const isNativeWindow = session.target === "window";
  const isOffscreenNative = isNativeWindow && Boolean(session.offscreen);

  const statusTone = isTakeover ? "is-takeover" : isPaused ? "is-paused" : "is-active";
  const statusLabel =
    session.status === "playing"
      ? t("playtest.live.statusPlaying")
      : session.status === "thinking"
        ? t("playtest.live.statusThinking")
        : session.status === "paused"
          ? t("playtest.live.statusPaused")
          : t("playtest.live.statusTakeover");

  // Forward stage pointer/keyboard input for headless web playtests AND background-staged native games.
  // For on-screen native windows, the player interacts directly with the visible OS window.
  const forwardStageInput = isTakeover && (!isNativeWindow || isOffscreenNative);

  const onStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isTakeover && isNativeWindow && !isOffscreenNative) {
      void runControl({ action: "takeover" }, true);
      return;
    }
    if (!forwardStageInput) return;
    event.currentTarget.focus();
    const point = normalizedPoint(event);
    if (!point) return;
    const button = mouseButton(event.button);
    if (isOffscreenNative) {
      // Do NOT switch OS focus away from OhMyGame while the mouse button is held down (AppKit/WKWebView
      // would cancel pointer tracking and swallow pointerup, forcing 2 clicks per action). Dispatch one atomic
      // `click` or `drag` on release so OhMyGame stays active throughout the gesture and regains focus immediately.
      offscreenDownRef.current = { ...point, clientX: event.clientX, clientY: event.clientY, button, pointerId: event.pointerId };
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if capture is unavailable.
      }
      return;
    }
    void runControl({ action: "input", event: { kind: "mousedown", ...point, button } }, true);
  };
  const finishOffscreenPointer = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const down = offscreenDownRef.current;
    if (!down) return;
    offscreenDownRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(down.pointerId)) event.currentTarget.releasePointerCapture(down.pointerId);
    } catch {
      // Ignore release errors.
    }
    if (cancelled) return;
    const up = normalizedPoint(event) ?? { x: down.x, y: down.y };
    const dist = Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY);
    setPlayerRipple({ x: up.x, y: up.y, seq: ++pulseSeq.current });
    if (dist >= 6) {
      void runControl({ action: "input", event: { kind: "drag", x: down.x, y: down.y, toX: up.x, toY: up.y, button: down.button } }, true);
    } else {
      void runControl({ action: "input", event: { kind: "click", x: up.x, y: up.y, button: down.button } }, true);
    }
  };
  const onStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!forwardStageInput) return;
    if (isOffscreenNative) {
      finishOffscreenPointer(event, false);
      return;
    }
    const point = normalizedPoint(event);
    if (!point) return;
    void runControl({ action: "input", event: { kind: "mouseup", ...point, button: mouseButton(event.button) } }, true);
  };
  const onStagePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (isOffscreenNative) finishOffscreenPointer(event, true);
  };
  const onStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!forwardStageInput || isOffscreenNative) return;
    const dragging = event.buttons > 0;
    const now = performance.now();
    if (now - lastMoveAt.current < 45) return;
    lastMoveAt.current = now;
    const point = normalizedPoint(event);
    if (!point) return;
    void runControl({ action: "input", event: { kind: "mousemove", ...point, ...(dragging ? { dragging: true } : {}) } }, true);
  };
  const onStageWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!forwardStageInput) return;
    event.preventDefault();
    void runControl({ action: "input", event: { kind: "wheel", deltaY: event.deltaY } }, true);
  };
  const onStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!forwardStageInput || event.repeat) return;
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", " "].includes(event.key)) event.preventDefault();
    void runControl({ action: "input", event: { kind: "keydown", key: event.key === " " ? "Space" : event.key } }, true);
  };
  const onStageKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!forwardStageInput) return;
    void runControl({ action: "input", event: { kind: "keyup", key: event.key === " " ? "Space" : event.key } }, true);
  };

  const streamSrc = visible ? `/v1/play-stream?session=${encodeURIComponent(session.sessionId)}` : undefined;
  const latestNote = timeline.filter((e) => e.kind !== "system").at(-1) ?? timeline.at(-1);

  return (
    <div className={`playtest-live ${statusTone}`}>
      <div className="playtest-live-header">
        <div className="playtest-live-bar">
          <div className="playtest-live-status">
            <span className={`playtest-live-pill ${statusTone}`}>
              <span className="playtest-live-dot" aria-hidden="true" />
              {statusLabel}
            </span>
            {isNativeWindow && session.appName ? (
              <span className="playtest-live-chip" title={session.appId || session.appName}>
                <WindowFrame size="xs" aria-hidden="true" />
                <span>{session.appName}</span>
              </span>
            ) : null}
            <ElapsedTimer startedAt={session.startedAt} />
            {session.errorCount > 0 ? (
              <span className="playtest-live-errors">
                <DangerCircle size="xs" aria-hidden="true" />
                {session.errorCount === 1 ? t("playtest.oneError") : t("playtest.errors", { count: session.errorCount })}
              </span>
            ) : null}
          </div>
          <div className="playtest-live-controls">
            {!isTakeover ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                icon={isPaused ? <Play size="xs" /> : <Pause size="xs" />}
                onClick={() => void runControl({ action: isPaused ? "resume" : "pause" })}
              >
                {isPaused ? t("playtest.live.resume") : t("playtest.live.pause")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant={isTakeover ? "primary" : "secondary"}
              disabled={busy}
              icon={isTakeover ? <Bot size="xs" /> : <Hand size="xs" />}
              onClick={() => void runControl({ action: isTakeover ? "handback" : "takeover" })}
            >
              {isTakeover ? t("playtest.live.handback") : t("playtest.live.takeover")}
            </Button>
            <span className="playtest-live-divider" aria-hidden="true" />
            {!isNativeWindow ? (
              <Tooltip content={t("playtest.live.thinkPauseHint")}>
                <IconButton
                  size="sm"
                  active={session.thinkPause}
                  disabled={busy}
                  label={t("playtest.live.thinkPause")}
                  onClick={() => void runControl({ action: "think_pause", enabled: !session.thinkPause })}
                >
                  <Clock size="sm" />
                </IconButton>
              </Tooltip>
            ) : session.appId ? (
              <Tooltip content={t("playtest.live.revokeAppHint")}>
                <IconButton size="sm" disabled={busy} label={t("playtest.live.revokeApp")} onClick={() => void revokeAppAccess()}>
                  <Ban size="sm" />
                </IconButton>
              </Tooltip>
            ) : null}
            <Tooltip content={t("playtest.live.mark")}>
              <IconButton size="sm" disabled={busy} label={t("playtest.live.mark")} onClick={() => void markMoment()}>
                <Camera size="sm" />
              </IconButton>
            </Tooltip>
            <Tooltip content={t("playtest.live.stop")}>
              <IconButton
                size="sm"
                className="playtest-live-stop"
                disabled={busy}
                label={t("playtest.live.stop")}
                onClick={() => void stopSession()}
              >
                <CircleStop size="sm" />
              </IconButton>
            </Tooltip>
          </div>
        </div>
        {session.goal ? (
          <div className="playtest-live-meta">
            <span className="playtest-live-goal" title={session.goal}>
              {session.goal}
            </span>
          </div>
        ) : null}
      </div>

      <div className={`playtest-live-stage-wrap${isTakeover ? " is-takeover" : ""}${isPaused ? " is-paused" : ""}`}>
        <div
          ref={stageRef}
          className={`playtest-live-stage${isTakeover ? " is-takeover" : ""}`}
          style={{ "--playtest-aspect": String(session.width / session.height) } as CSSProperties}
          tabIndex={isTakeover ? 0 : -1}
          aria-label={t("playtest.live.stageLabel")}
          onPointerDown={onStagePointerDown}
          onPointerUp={onStagePointerUp}
          onPointerCancel={onStagePointerCancel}
          onPointerMove={onStagePointerMove}
          onWheel={onStageWheel}
          onKeyDown={onStageKeyDown}
          onKeyUp={onStageKeyUp}
          onContextMenu={(event) => isTakeover && event.preventDefault()}
        >
          {streamSrc ? (
            <img
              className={`playtest-live-frame${frameReady ? " is-ready" : ""}`}
              src={streamSrc}
              alt={session.title || t("panels.playtest")}
              draggable={false}
              onLoad={() => setFrameReady(true)}
            />
          ) : null}
          {!frameReady ? (
            <div className="playtest-live-connecting" aria-live="polite">
              <Spinner size="md" />
              <span>{t("playtest.live.connecting")}</span>
            </div>
          ) : null}

          {/* Virtual pointer glide, drag path, and click ripple driven by dsh-style prepare events. */}
          {!isTakeover && pointer ? (
            <div className="playtest-live-overlay" aria-hidden="true">
              {pointer.toX !== undefined && pointer.toY !== undefined ? (
                <svg className="playtest-live-drag-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
                  <line
                    x1={pointer.x * 100}
                    y1={pointer.y * 100}
                    x2={pointer.toX * 100}
                    y2={pointer.toY * 100}
                    className="playtest-live-drag-line"
                  />
                  <circle cx={pointer.toX * 100} cy={pointer.toY * 100} r="1.1" className="playtest-live-drag-end" />
                </svg>
              ) : null}
              <div className="playtest-live-cursor" style={{ left: `${pointer.x * 100}%`, top: `${pointer.y * 100}%` }}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                  <path d="M5 3L19 12.5L12.2 13.8L9 20.5L5 3Z" fill="var(--color-accent)" stroke="#fff" strokeWidth="1.9" strokeLinejoin="round" />
                </svg>
                {pointer.pulse > 0 ? <span key={pointer.pulse} className="playtest-live-ripple" /> : null}
              </div>
            </div>
          ) : null}

          {/* Instant tactile click feedback when the player clicks in Takeover mode. */}
          {isTakeover && playerRipple ? (
            <div className="playtest-live-overlay" aria-hidden="true">
              <span
                key={playerRipple.seq}
                className="playtest-live-player-ripple"
                style={{ left: `${playerRipple.x * 100}%`, top: `${playerRipple.y * 100}%` }}
              />
            </div>
          ) : null}

          {/* Key HUD and active action badge. */}
          {(heldKeys.length > 0 || opLabel) && (
            <div className="playtest-live-hud" aria-hidden="true">
              {heldKeys.map((key) => (
                <kbd key={key} className="playtest-live-key">
                  {formatKeycap(key)}
                </kbd>
              ))}
              {opLabel ? <span className="playtest-live-op">{opLabel}</span> : null}
            </div>
          )}

          {isTakeover ? (
            <div className="playtest-live-takeover-hint">
              <Gamepad2 size="xs" aria-hidden="true" />
              <span>{t(isNativeWindow && !isOffscreenNative ? "playtest.live.takeoverNativeHint" : "playtest.live.takeoverHint")}</span>
            </div>
          ) : null}
        </div>
      </div>

      {/* Collapsible live AI thought stream and integrated player nudge composer. */}
      <div className={`playtest-live-thoughts${feedCollapsed ? " is-collapsed" : ""}`}>
        <div className="playtest-live-thoughts-head">
          <button
            type="button"
            className="playtest-live-thoughts-toggle"
            aria-expanded={!feedCollapsed}
            aria-label={t(feedCollapsed ? "playtest.live.expandThoughts" : "playtest.live.collapseThoughts")}
            onClick={() => setFeedCollapsed((v) => !v)}
          >
            <Sparkles size="xs" className="playtest-live-thoughts-icon" aria-hidden="true" />
            <span className="playtest-live-thoughts-title">{t("playtest.live.thoughtsHeader")}</span>
            {timeline.length > 0 ? <span className="playtest-live-count">{timeline.length}</span> : null}
            {feedCollapsed && latestNote ? <span className="playtest-live-preview">{latestNote.text}</span> : null}
            <span className="playtest-live-chevron" aria-hidden="true">
              {feedCollapsed ? <ChevronUp size="xs" /> : <ChevronDown size="xs" />}
            </span>
          </button>
        </div>
        {!feedCollapsed ? (
          <div ref={feedRef} className="playtest-live-feed" aria-live="polite">
            {timeline.length === 0 ? (
              <p className="playtest-live-empty">
                <Spinner size="xs" aria-hidden="true" />
                <span>{t("playtest.live.waitingThoughts")}</span>
              </p>
            ) : (
              timeline.map((entry) => {
                const offset = formatEntryOffset(session.startedAt, entry.at);
                return (
                  <div key={entry.id} className={`playtest-live-entry is-${entry.kind}`}>
                    {entry.kind !== "system" ? (
                      <span className={`playtest-live-entry-badge is-${entry.kind}`} aria-hidden="true">
                        {entry.kind === "thought" ? <Sparkles size="xs" /> : entry.kind === "mark" ? <Camera size="xs" /> : <Gamepad2 size="xs" />}
                      </span>
                    ) : null}
                    <div className="playtest-live-entry-body">
                      <span className="playtest-live-entry-text">{entry.text}</span>
                      {offset ? <span className="playtest-live-entry-time">{offset}</span> : null}
                    </div>
                    {entry.screenshot ? (
                      <a className="playtest-live-entry-shot" href={fileUrl(root, entry.screenshot)} target="_blank" rel="noreferrer">
                        <img src={fileUrl(root, entry.screenshot)} alt="" />
                      </a>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        ) : null}
        <form className="playtest-live-nudge" onSubmit={(event) => void sendNudge(event)}>
          <input
            type="text"
            className="playtest-live-nudge-input"
            value={nudgeText}
            onChange={(event) => setNudgeText(event.target.value)}
            placeholder={t("playtest.live.nudgePlaceholder")}
            aria-label={t("playtest.live.nudgePlaceholder")}
          />
          <button
            type="submit"
            className="playtest-live-nudge-send"
            disabled={busy || !nudgeText.trim()}
            aria-label={t("playtest.live.nudgeSend")}
          >
            <ArrowUp size="xs" />
          </button>
        </form>
      </div>
    </div>
  );
}
