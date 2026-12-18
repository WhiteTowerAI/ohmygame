// Recording the game while the person plays, as OhMyGame's (game-recording.tsx): "Record the game" in the game's
// More menu, the time while it records (which stops it), then the recording saved to the project's media. The game's
// page records itself (the preview bridge, preview/bridge.ts: its largest canvas and its Web Audio) and sends a piece
// each second; this page streams each piece straight to the engine's upload file so long recordings stay bounded in RAM,
// then moves the finished file into .ohmygame/media/recordings/.
import { useCallback, useEffect, useRef, useState } from "react";
import { openUploadStream, projectClient, type UploadStream } from "./engine.ts";
import type { GameLink } from "./native-game.tsx";
import { Spinner, Stop } from "./icons.ts";
import { t } from "./i18n.ts";
import { Button, useToast } from "./ui/index.ts";

/** A recording stops by itself after this long, or this large; what was recorded is kept. */
const MAX_MS = 10 * 60_000;
const MAX_BYTES = 500 * 1024 * 1024;
/** Bounded in-memory queue between MediaRecorder chunks and sequential disk appends so slow I/O never OOMs the renderer. */
const MAX_QUEUE_CHUNKS = 16;
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const HARD_QUEUE_CHUNKS = MAX_QUEUE_CHUNKS * 2;
const HARD_QUEUE_BYTES = MAX_QUEUE_BYTES * 2;
/** If the game bridge never confirms start/stop, recover the UI instead of sticking disabled forever. */
const START_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 5_000;
export const RECORDINGS = ".ohmygame/media/recordings";

type Status = "idle" | "starting" | "recording" | "stopping" | "saving";

interface RecordingSession {
  name: string;
  bytes: number;
  chunksReceived: number;
  chunksUploaded: number;
  stream?: UploadStream;
  opening?: Promise<UploadStream>;
  queue: Blob[];
  queuedBytes: number;
  draining: boolean;
  drainWaiters: (() => void)[];
  error?: string;
  aborted: boolean;
  finalizing: boolean;
}

export interface GameRecording {
  status: Status;
  startedAt?: number;
  start(): void;
  stop(): void;
}

function notifyDrained(session: RecordingSession): void {
  if (session.draining) return;
  if (session.queue.length > 0 && !session.aborted && !session.error) return;
  const waiters = session.drainWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function waitDrained(session: RecordingSession): Promise<void> {
  if (!session.draining && (session.queue.length === 0 || session.aborted || Boolean(session.error))) return Promise.resolve();
  return new Promise<void>((resolve) => session.drainWaiters.push(resolve));
}

/** The recording of the game `game` links to; `onSaved` gets the saved file's path in the project. */
export function useGameRecording(game: GameLink, root: string, onSaved?: (path: string) => void): GameRecording {
  const toast = useToast();
  const [status, setStatus] = useState<Status>("idle");
  const [startedAt, setStartedAt] = useState<number>();
  const sessionRef = useRef<RecordingSession | null>(null);
  const statusNow = useRef(status);
  statusNow.current = status;
  const setStatusNow = useCallback((next: Status) => {
    statusNow.current = next;
    setStatus(next);
  }, []);
  const saved = useRef(onSaved);
  saved.current = onSaved;

  const ask = useCallback((action: "start" | "stop") => game.post({ ohmygame: "record", action }), [game]);
  const stop = useCallback(() => {
    if (statusNow.current !== "recording") return;
    setStatusNow("stopping");
    ask("stop");
  }, [ask, setStatusNow]);
  const failed = useCallback((description?: string) => toast({ title: t("gameRecording.failed"), ...(description ? { description } : {}), tone: "danger" }), [toast]);

  const abortSession = useCallback((session: RecordingSession) => {
    session.aborted = true;
    session.queue.length = 0;
    session.queuedBytes = 0;
    const stream = session.stream;
    session.stream = undefined;
    if (stream) void stream.abort();
    else if (session.opening) void session.opening.then((opened) => opened.abort(), () => {});
    notifyDrained(session);
  }, []);

  const drain = useCallback(
    async (session: RecordingSession) => {
      if (session.draining) return;
      session.draining = true;
      try {
        while (!session.aborted && !session.error && session.queue.length > 0) {
          if (!session.stream) {
            session.opening ??= openUploadStream(session.name);
            const opened = await session.opening;
            if (session.aborted) {
              void opened.abort();
              return;
            }
            session.stream = opened;
          }
          const next = session.queue.shift()!;
          session.queuedBytes = Math.max(0, session.queuedBytes - next.size);
          await session.stream.append(next);
          session.chunksUploaded += 1;
        }
      } catch (cause) {
        if (!session.aborted) session.error ??= cause instanceof Error ? cause.message : String(cause);
        session.queue.length = 0;
        session.queuedBytes = 0;
        const stream = session.stream;
        session.stream = undefined;
        if (stream) void stream.abort();
        if (session.error && sessionRef.current === session && (statusNow.current === "recording" || statusNow.current === "stopping")) {
          sessionRef.current = null;
          ask("stop");
          setStartedAt(undefined);
          setStatusNow("idle");
          failed(session.error);
        }
      } finally {
        session.draining = false;
        notifyDrained(session);
      }
    },
    [ask, failed, setStatusNow],
  );

  const enqueue = useCallback(
    (session: RecordingSession, chunk: Blob) => {
      if (session.aborted || session.error || session.finalizing) return;
      if (session.queue.length >= HARD_QUEUE_CHUNKS || session.queuedBytes + chunk.size > HARD_QUEUE_BYTES) {
        session.error = t("gameRecording.uploadFellBehind");
        abortSession(session);
        if (sessionRef.current === session && (statusNow.current === "recording" || statusNow.current === "stopping")) {
          sessionRef.current = null;
          ask("stop");
          setStartedAt(undefined);
          setStatusNow("idle");
          failed(session.error);
        }
        return;
      }
      session.chunksReceived += 1;
      session.bytes += chunk.size;
      session.queue.push(chunk);
      session.queuedBytes += chunk.size;
      void drain(session);
      if (statusNow.current === "recording" && (session.bytes >= MAX_BYTES || session.queue.length >= MAX_QUEUE_CHUNKS || session.queuedBytes >= MAX_QUEUE_BYTES)) {
        stop();
      }
    },
    [abortSession, ask, drain, failed, setStatusNow, stop],
  );

  const save = useCallback(async () => {
    const session = sessionRef.current;
    if (!session || session.finalizing) {
      if (statusNow.current !== "idle") {
        setStartedAt(undefined);
        setStatusNow("idle");
        failed(t("gameRecording.nothing"));
      }
      return;
    }
    session.finalizing = true;
    sessionRef.current = null;
    setStartedAt(undefined);
    if (session.error) {
      abortSession(session);
      setStatusNow("idle");
      failed(session.error);
      return;
    }
    if (session.chunksReceived === 0) {
      abortSession(session);
      setStatusNow("idle");
      failed(t("gameRecording.nothing"));
      return;
    }
    setStatusNow("saving");
    try {
      await waitDrained(session);
      if (session.error) throw new Error(session.error);
      if (session.aborted) return;
      if (!session.stream || session.chunksUploaded === 0) {
        abortSession(session);
        failed(t("gameRecording.nothing"));
        return;
      }
      const stream = session.stream;
      session.stream = undefined;
      const uploaded = await stream.finish();
      const result = await projectClient(root).run("file_new", { path: `${RECORDINGS}/${session.name}`, from: uploaded, free: true });
      const savedPath = (result.data as { path: string }).path;
      toast({
        title: t("gameRecording.saved"),
        description: savedPath.slice(savedPath.lastIndexOf("/") + 1),
        tone: "success",
        ...(saved.current ? { action: { label: t("gameRecording.show"), onClick: () => saved.current?.(savedPath) } } : {}),
      });
    } catch (cause) {
      abortSession(session);
      failed(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStatusNow("idle");
    }
  }, [abortSession, failed, root, setStatusNow, toast]);

  useEffect(() =>
    game.listen((said) => {
      const data = said as { ohmygame?: string; data?: unknown; mimeType?: unknown; reason?: unknown } | null;
      if (!data || typeof data !== "object") return;
      const now = statusNow.current;
      if (data.ohmygame === "record-started" && now === "starting") {
        const mime = typeof data.mimeType === "string" && data.mimeType ? data.mimeType : "video/webm";
        const mp4 = mime.startsWith("video/mp4");
        sessionRef.current = {
          name: `recording-${stamp(new Date())}.${mp4 ? "mp4" : "webm"}`,
          bytes: 0,
          chunksReceived: 0,
          chunksUploaded: 0,
          queue: [],
          queuedBytes: 0,
          draining: false,
          drainWaiters: [],
          aborted: false,
          finalizing: false,
        };
        setStartedAt(Date.now());
        setStatusNow("recording");
      } else if (data.ohmygame === "record-data" && data.data instanceof Blob && (now === "recording" || now === "stopping")) {
        const active = sessionRef.current;
        if (active) enqueue(active, data.data);
      } else if (data.ohmygame === "record-stopped" && (now === "recording" || now === "stopping")) {
        void save();
      } else if (data.ohmygame === "record-failed" && (now === "starting" || now === "recording" || now === "stopping")) {
        const active = sessionRef.current;
        if (now !== "starting" && active && active.chunksReceived > 0) {
          void save();
        } else {
          if (active) {
            sessionRef.current = null;
            abortSession(active);
          }
          setStartedAt(undefined);
          setStatusNow("idle");
          failed(data.reason === "no-canvas" ? t("gameRecording.noCanvas") : data.reason === "unsupported" ? t("gameRecording.unsupported") : String(data.reason ?? ""));
        }
      } else if (data.ohmygame === "bridge" && (now === "recording" || now === "stopping")) {
        // The game's page loaded again: its recorder is gone; what came before is kept.
        void save();
      }
    }),
  [abortSession, enqueue, failed, game, save, setStatusNow]);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const cleanup = () => {
      const active = sessionRef.current;
      if (active && !active.finalizing) {
        sessionRef.current = null;
        abortSession(active);
        ask("stop");
      } else if (statusNow.current === "starting") {
        ask("stop");
      }
      if (statusNow.current !== "idle" && statusNow.current !== "saving") {
        statusNow.current = "idle";
        if (mounted.current) {
          setStartedAt(undefined);
          setStatus("idle");
        }
      }
    };
    window.addEventListener("pagehide", cleanup);
    return () => {
      window.removeEventListener("pagehide", cleanup);
      cleanup();
    };
  }, [abortSession, ask, root]);

  useEffect(() => {
    if (status !== "recording" || startedAt === undefined) return;
    const timer = setTimeout(stop, Math.max(0, startedAt + MAX_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [startedAt, status, stop]);

  useEffect(() => {
    if (status !== "starting") return;
    const timer = setTimeout(() => {
      if (statusNow.current !== "starting") return;
      setStatusNow("idle");
      ask("stop");
      failed();
    }, START_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ask, failed, setStatusNow, status]);

  useEffect(() => {
    if (status !== "stopping") return;
    const timer = setTimeout(() => {
      if (statusNow.current !== "stopping") return;
      void save();
    }, STOP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [save, status]);

  return {
    status,
    ...(startedAt === undefined ? {} : { startedAt }),
    start: () => {
      if (statusNow.current !== "idle") return;
      if (sessionRef.current && !sessionRef.current.finalizing) abortSession(sessionRef.current);
      sessionRef.current = null;
      setStatusNow("starting");
      ask("start");
    },
    stop,
  };
}

/** A recording on its way: its time (which stops it), then saving. Nothing otherwise. */
export function GameRecordStatus({ recording }: { recording: GameRecording }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (recording.status !== "recording") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [recording.status]);
  if (recording.status === "saving" || recording.status === "starting" || recording.status === "stopping")
    return (
      <Button size="sm" variant="ghost" className="preview-record-button" disabled icon={<Spinner size="sm" />}>
        {recording.status === "saving" ? t("gameRecording.saving") : null}
      </Button>
    );
  if (recording.status !== "recording") return null;
  const time = clock((now - (recording.startedAt ?? now)) / 1000);
  return (
    <Button size="sm" variant="ghost" className="preview-record-button is-recording" aria-label={t("gameRecording.recordingStatus", { time })} title={t("gameRecording.stop")} icon={<Stop size="xs" />} onClick={recording.stop}>
      {time}
    </Button>
  );
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const two = (value: number) => String(value).padStart(2, "0");
const stamp = (date: Date) => `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
