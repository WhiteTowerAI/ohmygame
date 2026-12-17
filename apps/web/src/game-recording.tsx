// Recording the game while the person plays, as OhMyGame's (game-recording.tsx): "Record the game" in the game's
// More menu, the time while it records (which stops it), then the recording saved to the project's media. The game's
// page records itself (the preview bridge, preview/bridge.ts: its largest canvas and its Web Audio) and sends a piece
// each second; this page keeps them and saves the file in .ohmygame/media/recordings/.
import { useCallback, useEffect, useRef, useState } from "react";
import { projectClient, upload } from "./engine.ts";
import type { GameLink } from "./native-game.tsx";
import { Spinner, Stop } from "./icons.ts";
import { t } from "./i18n.ts";
import { Button, useToast } from "./ui/index.ts";

/** A recording stops by itself after this long, or this large; what was recorded is kept. */
const MAX_MS = 10 * 60_000;
const MAX_BYTES = 500 * 1024 * 1024;
/** If the game bridge never confirms start/stop, recover the UI instead of sticking disabled forever. */
const START_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 5_000;
export const RECORDINGS = ".ohmygame/media/recordings";

type Status = "idle" | "starting" | "recording" | "stopping" | "saving";

export interface GameRecording {
  status: Status;
  startedAt?: number;
  start(): void;
  stop(): void;
}

/** The recording of the game `game` links to; `onSaved` gets the saved file's path in the project. */
export function useGameRecording(game: GameLink, root: string, onSaved?: (path: string) => void): GameRecording {
  const toast = useToast();
  const [status, setStatus] = useState<Status>("idle");
  const [startedAt, setStartedAt] = useState<number>();
  const parts = useRef<Blob[]>([]);
  const bytes = useRef(0);
  const type = useRef("video/webm");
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

  const save = useCallback(async () => {
    const pieces = parts.current;
    parts.current = [];
    bytes.current = 0;
    setStartedAt(undefined);
    if (!pieces.length) {
      setStatusNow("idle");
      failed(t("gameRecording.nothing"));
      return;
    }
    setStatusNow("saving");
    try {
      const mp4 = type.current.startsWith("video/mp4");
      const name = `recording-${stamp(new Date())}.${mp4 ? "mp4" : "webm"}`;
      const uploaded = await upload(new Blob(pieces, { type: mp4 ? "video/mp4" : "video/webm" }), name);
      const result = await projectClient(root).run("file_new", { path: `${RECORDINGS}/${name}`, from: uploaded, free: true });
      const path = (result.data as { path: string }).path;
      toast({ title: t("gameRecording.saved"), description: path.slice(path.lastIndexOf("/") + 1), tone: "success", ...(saved.current ? { action: { label: t("gameRecording.show"), onClick: () => saved.current?.(path) } } : {}) });
    } catch (cause) {
      failed(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStatusNow("idle");
    }
  }, [failed, root, setStatusNow, toast]);

  useEffect(() =>
    game.listen((said) => {
      const data = said as { ohmygame?: string; data?: unknown; mimeType?: unknown; reason?: unknown } | null;
      if (!data || typeof data !== "object") return;
      const now = statusNow.current;
      if (data.ohmygame === "record-started" && now === "starting") {
        if (typeof data.mimeType === "string" && data.mimeType) type.current = data.mimeType;
        setStartedAt(Date.now());
        setStatusNow("recording");
      } else if (data.ohmygame === "record-data" && data.data instanceof Blob && (now === "recording" || now === "stopping")) {
        parts.current.push(data.data);
        bytes.current += data.data.size;
        if (now === "recording" && bytes.current >= MAX_BYTES) stop();
      } else if (data.ohmygame === "record-stopped" && (now === "recording" || now === "stopping")) {
        void save();
      } else if (data.ohmygame === "record-failed" && (now === "starting" || now === "recording" || now === "stopping")) {
        if (now !== "starting" && parts.current.length) {
          void save();
        } else {
          setStartedAt(undefined);
          setStatusNow("idle");
          failed(data.reason === "no-canvas" ? t("gameRecording.noCanvas") : data.reason === "unsupported" ? t("gameRecording.unsupported") : String(data.reason ?? ""));
        }
      } else if (data.ohmygame === "bridge" && (now === "recording" || now === "stopping")) {
        // The game's page loaded again: its recorder is gone; what came before is kept.
        void save();
      }
    }),
  [failed, game, save, setStatusNow, stop]);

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
      parts.current = [];
      bytes.current = 0;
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
