// The project page's Game, Playtest and Assets panels (project.tsx lays them out).
import type { PlaytestSessionSummary, PlaytestWindowInfo } from "@omg/protocol";
import { type DragEvent, type PointerEvent, type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { keepChoice, useChoice } from "../choices.ts";
import { copyText } from "../clipboard.ts";
import { type DroppedEntry, useFileDrop } from "../file-drop.ts";
import { GAME_IFRAME_ALLOW, GAME_IFRAME_SANDBOX } from "../game-frame.ts";
import { nativeGame, NativeGameFallback, useNativeGame } from "../native-game.tsx";
import { ago, fileUrl, fileVersion, isLocal, projectClient, useNow } from "../engine.ts";
import { within } from "../paths.ts";
import { language, t } from "../i18n.ts";
import { Ban, Camera, ChevronLeft, ChevronRight, CircleCheck, DangerCircle, Eye, FolderOpen, Gamepad2, Globe2, Image, MessageCircle, Pause, Play, RefreshCw, Running, Search, Sparkles, Spinner, TriangleAlert, Upload, WindowFrame, X } from "../icons.ts";
import { refreshProjects } from "../shell.tsx";
import { Button, CategoryMark, ContextMenu, Empty, IconButton, Loading, MediaTile, SearchInput, Select, Tabs, useToast } from "../ui/index.ts";
import { useListPage } from "../list-window.tsx";
import { useForegroundVideo, useMediaThumbnail, useVideoLifecycle } from "../media-thumbnails.ts";
import { beginPointerDrag, type ChatDropItem } from "./chat-drop.ts";
import type { useFileActions } from "./code-actions.tsx";
import { intoProject } from "./media-picker.tsx";
import { LARGE_MODEL_BYTES, ModelStill, viewable } from "./model-view.tsx";
import { type Playtest, type Asset, useOpenFile } from "./project.tsx";
import { PlaytestLive } from "./playtest-live.tsx";
import { ASSET_EXTENSIONS, isSupportedAsset } from "./project-refresh.ts";
import { formatBytes } from "../format.ts";
import { GameIcon } from "../game-icon.tsx";
import { filesInEntry } from "../pick.ts";

/** Sizes to try the game at, as a tablet or a phone sees it, in CSS pixels; "fit" fills the panel. */
export const GAME_SIZES = { fit: undefined, tablet: [768, 1024], mobile: [375, 667], landscape: [667, 375] } as const;
export type GameSize = keyof typeof GAME_SIZES;

export interface GameRuntimeError {
  /** Full error message (including `at <where>` when provided by the bridge). */
  text: string;
  /** Project-relative file path when `where` resolves to a file in the project. */
  file?: string;
}

/** `error`: the preview didn't start; `crashes`: up to 5 runtime errors since the game loaded. Both can go to the chat's agent to fix (`onFix`). */
export function GamePanel({
  title,
  preview,
  subpage,
  onResetSubpage,
  empty,
  reloads,
  size = "fit",
  error,
  onRetry,
  crashes = [],
  onCrashClose,
  onOpenFile,
  onFix,
  frame,
  picking,
  visible = true,
  graphicsLost = false,
  away = false,
  onPlayHere,
  onShowWindow,
  onMaker,
}: {
  title: string;
  preview?: string;
  subpage?: string;
  onResetSubpage?: () => void;
  empty: false | "empty" | "taptap-maker";
  reloads: number;
  size?: GameSize;
  error?: string;
  onRetry: () => void;
  crashes?: readonly GameRuntimeError[];
  onCrashClose: () => void;
  onOpenFile?: (path: string) => void;
  onFix: (what: "start" | "crash", error: string) => void;
  frame: RefObject<HTMLIFrameElement | null>;
  picking: boolean;
  visible?: boolean;
  graphicsLost?: boolean;
  away?: boolean;
  onPlayHere?: () => void;
  onShowWindow?: () => void;
  onMaker?: () => void;
}) {
  // As OhMyGame's empty preview: where the game will be, and how to get one. A TapTap Maker game runs in Maker's own
  // window, from the TapTap Maker plugin's panel; without the plugin, the Plugins page adds it.
  if (empty && !error && (empty === "taptap-maker" || !preview))
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          {empty === "taptap-maker" ? (
            <Empty
              fill
              title={t("game.makerTitle")}
              description={t(onMaker ? "game.makerDescription" : "game.makerAdd")}
              action={onMaker ? <Button onClick={onMaker}>{t("game.makerOpen")}</Button> : <Button onClick={() => navigate("/plugins")}>{t("game.makerPlugins")}</Button>}
            />
          ) : (
            <Empty fill art={<GameIcon name="controller" tone="neutral" size={40} />} title={t("game.emptyTitle")} />
          )}
        </div>
      </section>
    );
  if (error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          <GameBuildError error={error} onRetry={onRetry} onFix={() => onFix("start", error)} />
        </div>
      </section>
    );
  if (away && preview)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          <div className="community-player-away" role="status">
            <strong>{t("community.poppedOut")}</strong>
            <div className="community-player-away-actions">
              {onPlayHere ? <Button onClick={onPlayHere}>{t("community.playHere")}</Button> : null}
              {onShowWindow ? (
                <Button variant="ghost" onClick={onShowWindow}>
                  {t("community.showWindow")}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </section>
    );
  return (
    <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
      <div className="coding-workspace-preview-panel">
        {subpage ? (
          <div className="game-subpage" role="status">
            <Globe2 size="sm" aria-hidden="true" />
            {onOpenFile ? (
              <button type="button" className="game-subpage-path" title={subpage} onClick={() => onOpenFile(subpage)}>
                <code>{subpage}</code>
              </button>
            ) : (
              <span className="game-subpage-path" title={subpage}>
                <code>{subpage}</code>
              </span>
            )}
            {onResetSubpage ? (
              empty ? (
                <IconButton size="sm" label={t("game.closePage")} onClick={onResetSubpage}>
                  <X size="xs" />
                </IconButton>
              ) : (
                <Button size="sm" variant="ghost" onClick={onResetSubpage}>
                  {t("game.backToGame")}
                </Button>
              )
            ) : null}
          </div>
        ) : null}
        <div className="viewer-stage viewer-stage-fit">
          {/* A device's size, smaller where the panel is: the game sees the size it really gets. */}
          <div className="preview-frame-wrap" style={GAME_SIZES[size] ? { maxWidth: GAME_SIZES[size][0], maxHeight: GAME_SIZES[size][1] } : undefined}>
            {preview && (nativeGame() ? <NativeGamePreview url={preview} reload={reloads} title={title} onRetry={onRetry} /> : <IframeGamePreview frame={frame} url={preview} reload={reloads} title={title} visible={visible} onRetry={onRetry} />)}
          </div>
        </div>
        {picking ? (
          <span className="preview-pick-hint" role="status">
            {t("game.pickHint")}
          </span>
        ) : null}
        {graphicsLost ? (
          <div className="game-error" role="alert">
            <DangerCircle size="sm" aria-hidden="true" />
            <span className="game-error-text">{t("game.graphicsLost")}</span>
            <Button size="sm" onClick={onRetry}>
              {t("game.reload")}
            </Button>
          </div>
        ) : null}
        {crashes.length ? (
          <GameError
            errors={crashes}
            onFix={() => onFix("crash", crashes.map((item) => item.text).join("\n\n"))}
            onOpenFile={onOpenFile}
            onClose={onCrashClose}
          />
        ) : null}
      </div>
    </section>
  );
}

const BUILD_ERROR_LINE_LIMIT = 6;
const BUILD_ERROR_CHAR_LIMIT = 400;
const BUILD_ERROR_SUMMARY_CHARS = 320;
const BUILD_ERROR_KEYWORD = /\b(error|err!|failed|cannot|could not|syntaxerror|referenceerror|typeerror|enoent|unexpected)\b|✘/i;
const STACK_FRAME_LINE = /^\s*at\s+/;
const SCRIPT_ECHO_LINE = /^>\s+/;

/** Splits a long game build error into a concise summary upfront while folding the full verbose build log. */
export function summarizeBuildError(raw: string): { summary: string; isLong: boolean } {
  const trimmed = raw.replace(/\r\n?/g, "\n").trim();
  const lines = trimmed.split("\n");
  const isLong = lines.length > BUILD_ERROR_LINE_LIMIT || trimmed.length > BUILD_ERROR_CHAR_LIMIT;
  if (!isLong) return { summary: trimmed, isLong: false };
  const nonEmpty = lines.map((line) => line.trim()).filter(Boolean);
  const diagnostic = nonEmpty.filter((line) => !STACK_FRAME_LINE.test(line) && !SCRIPT_ECHO_LINE.test(line) && BUILD_ERROR_KEYWORD.test(line));
  let picked: string[];
  if (diagnostic.length) {
    picked = diagnostic.slice(0, 2);
    const tail = diagnostic.at(-1);
    if (tail && !picked.includes(tail)) picked.push(tail);
  } else {
    const meaningful = nonEmpty.filter((line) => !STACK_FRAME_LINE.test(line) && !SCRIPT_ECHO_LINE.test(line));
    picked = (meaningful.length ? meaningful : nonEmpty).slice(0, 3);
  }
  const joined = picked.join("\n");
  const summary = joined.length > BUILD_ERROR_SUMMARY_CHARS ? `${joined.slice(0, BUILD_ERROR_SUMMARY_CHARS - 1).trimEnd()}…` : joined;
  return { summary, isLong: true };
}

/** Preview startup/build failure view: short errors show inline; long stack traces fold behind a collapsible details block. */
function GameBuildError({ error, onRetry, onFix }: { error: string; onRetry: () => void; onFix: () => void }) {
  const toast = useToast();
  const { summary, isLong } = useMemo(() => summarizeBuildError(error), [error]);
  return (
    <Empty
      key={error}
      fill
      title={t("game.notRunning")}
      description={
        isLong ? (
          summary.split("\n").map((line, index) => (
            <p key={index}>{line}</p>
          ))
        ) : (
          summary
        )
      }
      tone="error"
      action={
        <>
          <Button onClick={onRetry}>{t("common.retry")}</Button>
          <Button onClick={onFix}>{t("game.fix")}</Button>
          {isLong ? (
            <Button
              variant="ghost"
              onClick={() => void copyText(error).then((copied) => copied && toast({ title: t("game.copied") }))}
            >
              {t("game.copyError")}
            </Button>
          ) : null}
        </>
      }
      details={isLong ? error : undefined}
    />
  );
}

/** The game's runtime errors, under it (the desktop's game view would cover anything over it): pager when multiple, file jump, copy, fix. */
function GameError({
  errors,
  onFix,
  onOpenFile,
  onClose,
}: {
  errors: readonly GameRuntimeError[];
  onFix: () => void;
  onOpenFile?: (path: string) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const [index, setIndex] = useState(0);
  const clamped = Math.min(index, errors.length - 1);
  const active = errors[clamped]!;
  const allText = errors.map((item) => item.text).join("\n\n");
  return (
    <div className="game-error" role="alert">
      <DangerCircle size="sm" aria-hidden="true" />
      {errors.length > 1 ? (
        <span className="game-error-pager">
          <IconButton size="sm" label={t("game.previousError")} disabled={clamped === 0} onClick={() => setIndex(Math.max(0, clamped - 1))}>
            <ChevronLeft size="xs" />
          </IconButton>
          <span className="game-error-count">
            {clamped + 1}/{errors.length}
          </span>
          <IconButton size="sm" label={t("game.nextError")} disabled={clamped >= errors.length - 1} onClick={() => setIndex(Math.min(errors.length - 1, clamped + 1))}>
            <ChevronRight size="xs" />
          </IconButton>
        </span>
      ) : null}
      <span className="game-error-text" title={active.text}>
        {t("game.crashed")}
        <code>{active.text.split("\n")[0]}</code>
      </span>
      {active.file && onOpenFile ? (
        <Button size="sm" variant="ghost" onClick={() => onOpenFile(active.file!)}>
          {t("game.openFile")}
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        onClick={() => void copyText(allText).then((copied) => copied && toast({ title: t("game.copied") }))}
      >
        {t("game.copyError")}
      </Button>
      <Button size="sm" onClick={onFix}>
        {t("game.fix")}
      </Button>
      <IconButton size="sm" label={t("common.close")} onClick={onClose}>
        <X size="sm" />
      </IconButton>
    </div>
  );
}

const FRAME_CRASH_WINDOW_MS = 30_000;
const FRAME_CRASH_LIMIT = 3;
const NATIVE_LOAD_SPINNER_DELAY_MS = 1200;

/** Browser & Windows game preview iframe: defers remounts while hidden so 3D games never boot at 0×0, hides unstyled loads until ready, and recovers from WebView2 iframe crashes. */
function IframeGamePreview({
  frame,
  url,
  reload,
  title,
  visible,
  onRetry,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
  url: string;
  reload: number;
  title: string;
  visible: boolean;
  onRetry: () => void;
}) {
  const [applied, setApplied] = useState(() => ({ url, reload }));
  const [frameBump, setFrameBump] = useState(0);
  const [frameCrashed, setFrameCrashed] = useState(false);
  const pendingRecover = useRef(false);
  const crashTimes = useRef<number[]>([]);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(() => {
    if (!visible) return;
    if (applied.url !== url || applied.reload !== reload) {
      setApplied({ url, reload });
      setFrameCrashed(false);
      pendingRecover.current = false;
      crashTimes.current = [];
    } else if (pendingRecover.current) {
      pendingRecover.current = false;
      setFrameBump((count) => count + 1);
    }
  }, [visible, url, reload, applied]);

  useEffect(() => {
    const onFrameCrashed = () => {
      if (!visibleRef.current) {
        pendingRecover.current = true;
        return;
      }
      const now = Date.now();
      crashTimes.current = crashTimes.current.filter((at) => now - at <= FRAME_CRASH_WINDOW_MS);
      crashTimes.current.push(now);
      if (crashTimes.current.length <= FRAME_CRASH_LIMIT) {
        setFrameBump((count) => count + 1);
      } else {
        setFrameCrashed(true);
      }
    };
    window.addEventListener("omg-frame-crashed", onFrameCrashed);
    return () => window.removeEventListener("omg-frame-crashed", onFrameCrashed);
  }, []);

  const loadKey = `${applied.url}#${applied.reload}#${frameBump}`;
  const [loadedKey, setLoadedKey] = useState<string>();
  const ready = loadedKey === loadKey;
  useEffect(() => {
    if (ready || frameCrashed) return;
    const timer = setTimeout(() => setLoadedKey(loadKey), 1500);
    return () => clearTimeout(timer);
  }, [loadKey, ready, frameCrashed]);

  if (frameCrashed) {
    return (
      <div className="preview-frame" role="region" aria-label={title}>
        <NativeGameFallback
          status="crashed"
          onRetry={() => {
            crashTimes.current = [];
            setFrameCrashed(false);
            onRetry();
          }}
        />
      </div>
    );
  }
  return (
    <iframe
      ref={frame}
      key={loadKey}
      className={`preview-frame${ready ? "" : " is-loading"}`}
      src={applied.url}
      title={title}
      sandbox={GAME_IFRAME_SANDBOX}
      allow={GAME_IFRAME_ALLOW}
      referrerPolicy="origin"
      onLoad={() => setLoadedKey(loadKey)}
    />
  );
}

/** The game in the desktop shell: its own view over this box (native-game.tsx), a still while a menu covers it, and inline recovery if loading fails or crashes repeatedly. */
function NativeGamePreview({ url, reload, title, onRetry }: { url: string; reload: number; title: string; onRetry: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const { still, status, error } = useNativeGame(box, url, reload);
  const [showSpinner, setShowSpinner] = useState(false);
  const recoveredUrl = useRef<string | undefined>(undefined);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  // Attempt one automatic preview re-acquisition when navigation fails (e.g. an evicted or restarted preview port).
  useEffect(() => {
    if (status === "ready") {
      recoveredUrl.current = undefined;
      return;
    }
    if (status !== "failed") return;
    if (recoveredUrl.current === url) return;
    recoveredUrl.current = url;
    onRetryRef.current();
  }, [status, url]);

  useEffect(() => {
    if (status !== "loading") {
      setShowSpinner(false);
      return;
    }
    const timer = setTimeout(() => setShowSpinner(true), NATIVE_LOAD_SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status, url, reload]);

  return (
    <div ref={box} className="preview-frame" data-native-game-preview="" role="region" aria-label={title}>
      {still ? <img className="preview-frame-still" src={still} alt="" /> : null}
      {status === "loading" && showSpinner && !still ? <Loading /> : null}
      <NativeGameFallback
        status={status}
        error={error}
        onRetry={() => {
          recoveredUrl.current = url;
          onRetry();
        }}
      />
    </div>
  );
}

/** A playtest's outcome in a few words, and how it reads. */
function outcome(playtest: Playtest): { text: string; tone: string; problems: string[] } {
  const problems = [...(playtest.errors ?? []), ...(playtest.failedRequests ?? []), ...(playtest.console ?? []).filter((line) => /^(?:player \d+:\s*)?error(?::|\b)/i.test(line))];
  if (playtest.incomplete) return { text: t("playtest.incomplete"), tone: "", problems };
  if (playtest.stoppedAt) return { text: t("playtest.stopped"), tone: "is-danger", problems };
  if (problems.length) return { text: t(problems.length === 1 ? "playtest.oneError" : "playtest.errors", { count: problems.length }), tone: "is-danger", problems };
  return { text: t("playtest.clean"), tone: "is-success", problems };
}

/** Playtest recording player with explicit decoder teardown, foreground priority, and pause when hidden. */
function PlaytestVideo({ src, poster, visible }: { src: string; poster?: string; visible: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  useVideoLifecycle(videoRef, src);
  useForegroundVideo(visible && playing);
  useEffect(() => {
    if (!visible) videoRef.current?.pause();
  }, [visible]);

  return (
    <video
      key={src}
      ref={videoRef}
      className="playtest-video"
      src={src}
      poster={poster}
      controls
      playsInline
      preload="metadata"
      aria-label={t("playtest.recording")}
      onPlay={() => setPlaying(true)}
      onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)}
    />
  );
}

/**
 * The playtests kept, newest first: the one chosen with all its screenshots and its recording. An AI playtest is often
 * several runs of `omg play`, so each can be looked at; a new one is shown unless the person explicitly selected an older run.
 */
interface NativeWindowChoice extends PlaytestWindowInfo {
  consent: "allow" | "deny" | "ask";
}

interface NativePermissionsInfo {
  platform: string;
  available: boolean;
  screenRecording: boolean;
  accessibility: boolean;
  detail?: string;
}

/** Compact native OS window picker & per-app consent manager (Godot, Unity, TapTap Maker, standalone builds). */
function NativeWindowPicker({
  root,
  onStartWindow,
  onClose,
}: {
  root: string;
  onStartWindow: (win: NativeWindowChoice) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [permissions, setPermissions] = useState<NativePermissionsInfo>();
  const [windows, setWindows] = useState<NativeWindowChoice[]>([]);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const res = await projectClient(root).run("playtest_windows", {});
      const data = res.data as { permissions?: NativePermissionsInfo; windows?: NativeWindowChoice[] } | undefined;
      setPermissions(data?.permissions);
      setWindows(data?.windows ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [root]);

  useEffect(() => {
    void load();
  }, [load]);

  const setConsent = async (win: NativeWindowChoice, action: "allow" | "revoke", reload = true): Promise<boolean> => {
    try {
      await projectClient(root).run("playtest_consent", {
        action,
        appId: win.appId,
        appName: win.appName,
        scope: action === "allow" ? "project" : "always",
      });
      if (reload) await load();
      return true;
    } catch (cause) {
      toast({ title: t("playtest.live.actionFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
      return false;
    }
  };

  return (
    <div className="playtest-native-picker">
      <div className="playtest-native-head">
        <strong>
          <WindowFrame size="sm" aria-hidden="true" /> {t("playtest.native.title")}
        </strong>
        <div className="playtest-native-head-actions">
          <IconButton size="sm" label={t("playtest.native.refresh")} disabled={loading} onClick={() => void load()}>
            <RefreshCw size="sm" />
          </IconButton>
          <IconButton size="sm" label={t("common.close")} onClick={onClose}>
            <X size="sm" />
          </IconButton>
        </div>
      </div>
      {permissions && !permissions.available ? (
        <p className="playtest-native-note">{permissions.detail || t("playtest.native.unavailable")}</p>
      ) : null}
      {permissions && permissions.available && (!permissions.screenRecording || !permissions.accessibility) ? (
        <div className="playtest-native-perms">
          <div className="playtest-native-perm-chips">
            <span className={`playtest-native-perm-chip ${permissions.screenRecording ? "is-ok" : "is-missing"}`}>
              {permissions.screenRecording ? <CircleCheck size="xs" aria-hidden="true" /> : <TriangleAlert size="xs" aria-hidden="true" />}
              {t("playtest.native.permScreen")}
            </span>
            <span className={`playtest-native-perm-chip ${permissions.accessibility ? "is-ok" : "is-missing"}`}>
              {permissions.accessibility ? <CircleCheck size="xs" aria-hidden="true" /> : <TriangleAlert size="xs" aria-hidden="true" />}
              {t("playtest.native.permAccessibility")}
            </span>
          </div>
          <p className="playtest-native-note is-warn">{t("playtest.native.permissionsHint")}</p>
        </div>
      ) : null}
      {error ? <p className="playtest-native-note is-danger">{error}</p> : null}
      {loading ? (
        <div className="playtest-native-loading">
          <Spinner size="sm" />
        </div>
      ) : windows.length === 0 ? (
        <p className="playtest-native-note">{t("playtest.native.empty")}</p>
      ) : (
        <ul className="playtest-native-list">
          {windows.map((win) => (
            <li key={win.windowId} className="playtest-native-row">
              <div className="playtest-native-info">
                <div className="playtest-native-app-row">
                  <span className="playtest-native-app">{win.appName}</span>
                  {win.consent === "allow" ? (
                    <span className="playtest-native-badge is-allowed">{t("playtest.native.allowed")}</span>
                  ) : win.consent === "deny" ? (
                    <span className="playtest-native-badge is-denied">{t("playtest.native.denied")}</span>
                  ) : null}
                </div>
                {win.title && win.title !== win.appName ? (
                  <span className="playtest-native-win-title" title={win.title}>
                    {win.title}
                  </span>
                ) : null}
                <span className="playtest-native-meta">
                  {Math.round(win.bounds.width)}×{Math.round(win.bounds.height)}
                </span>
              </div>
              <div className="playtest-native-row-actions">
                {win.consent === "allow" ? (
                  <IconButton size="sm" label={t("playtest.live.revokeApp")} onClick={() => void setConsent(win, "revoke")}>
                    <Ban size="sm" />
                  </IconButton>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    if (win.consent !== "allow" && !(await setConsent(win, "allow", false))) return;
                    onStartWindow(win);
                    onClose();
                  }}
                >
                  {t("playtest.native.play")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PlaytestPanel({
  root,
  playtests,
  live,
  onLiveChange,
  error,
  playing,
  visible = true,
  onPlaytest,
  onAsk,
  onAskWindow,
  onFix,
}: {
  root: string;
  playtests: Playtest[] | undefined;
  live?: PlaytestSessionSummary;
  onLiveChange?: (next: PlaytestSessionSummary) => void;
  error?: string;
  playing: boolean;
  visible?: boolean;
  onPlaytest: () => void;
  onAsk: () => void;
  onAskWindow?: (win: PlaytestWindowInfo) => void;
  onFix?: (playtest: Playtest) => void;
}) {
  const [chosen, setChosen] = useState<string>();
  const [pickingWindow, setPickingWindow] = useState(false);
  if (live && live.status !== "stopped") {
    return (
      <div className="playtest is-live">
        <PlaytestLive root={root} session={live} visible={visible} onSessionChange={(next) => onLiveChange?.(next)} />
      </div>
    );
  }
  if (playtests === undefined) return null;
  // AI playtest: the chat's agent plays it, as the game toolbar's button asks; the quick check needs no agent.
  const ask = (
    <Button variant="primary" size="sm" icon={<Running size="sm" />} onClick={onAsk}>
      {t("game.playtest")}
    </Button>
  );
  const windowBtn =
    onAskWindow && isLocal() ? (
      <Button variant="secondary" size="sm" aria-pressed={pickingWindow} icon={<WindowFrame size="sm" />} onClick={() => setPickingWindow((v) => !v)}>
        {t("playtest.native.trigger")}
      </Button>
    ) : null;
  const button = (
    <Button variant="secondary" size="sm" disabled={playing} icon={playing ? <Spinner size="sm" /> : <Eye size="sm" />} onClick={onPlaytest}>
      {t("playtest.quick")}
    </Button>
  );
  const keyOf = (each: Playtest) => each.folder ?? each.at;
  const playtest = (chosen ? playtests.find((each) => keyOf(each) === chosen || each.at === chosen) : undefined) ?? playtests[0];
  if (!playtest)
    return (
      <div className="playtest">
        {pickingWindow && onAskWindow ? <NativeWindowPicker root={root} onStartWindow={onAskWindow} onClose={() => setPickingWindow(false)} /> : null}
        <Empty
          fill
          title={playing ? t("playtest.playing") : t("playtest.none")}
          description={error}
          tone={error ? "error" : undefined}
          action={
            playing ? undefined : (
              <>
                {ask}
                {windowBtn}
                {button}
              </>
            )
          }
        />
      </div>
    );
  const { text, tone, problems } = outcome(playtest);
  return (
    <div className="playtest">
      <div className="playtest-head">
        {playtests.length > 1 ? (
          <Select
            size="sm"
            label={t("playtest.runs")}
            value={keyOf(playtest)}
            onChange={(value) => setChosen(value === (playtests[0] ? keyOf(playtests[0]) : undefined) ? undefined : value)}
            options={playtests.map((each) => ({ value: keyOf(each), label: t(each.screenshots.length === 1 ? "playtest.runOne" : "playtest.run", { time: ago(each.at), count: each.screenshots.length, outcome: outcome(each).text }) }))}
          />
        ) : (
          <strong>{t("playtest.last")}</strong>
        )}
        <span className={`playtest-status ${tone}`}>{text}</span>
        {/* The menu of runs says when each was; one alone says it here. */}
        {playing || playtests.length === 1 ? <span className="playtest-time">{playing ? t("playtest.playing") : ago(playtest.at)}</span> : null}
        <div className="playtest-actions">
          {onFix && (problems.length > 0 || Boolean(playtest.timeline?.some((entry) => entry.kind === "mark"))) ? (
            <Button size="sm" variant="secondary" onClick={() => onFix(playtest)}>
              {t("game.fix")}
            </Button>
          ) : null}
          {windowBtn}
          {button}
          {ask}
        </div>
      </div>
      {pickingWindow && onAskWindow ? <NativeWindowPicker root={root} onStartWindow={onAskWindow} onClose={() => setPickingWindow(false)} /> : null}
      {error && <p className="playtest-problems is-danger">{error}</p>}
      {playtest.video && (
        <PlaytestVideo
          key={playtest.video}
          src={fileUrl(root, playtest.video)}
          poster={playtest.screenshots.length ? fileUrl(root, playtest.screenshots.at(-1)!) : undefined}
          visible={visible}
        />
      )}
      <div className="playtest-shots">
        {playtest.screenshots.map((shot) => (
          <a key={shot} href={fileUrl(root, shot)} target="_blank" rel="noreferrer">
            <img src={fileUrl(root, shot)} alt="" />
          </a>
        ))}
      </div>
      {(playtest.stoppedAt || problems.length > 0) && (
        <ul className="playtest-problems is-danger">
          {playtest.stoppedAt && <li>{t("playtest.stoppedAt", { step: playtest.stoppedAt })}</li>}
          {problems.slice(0, 5).map((problem, index) => (
            <li key={index} title={problem}>
              {problem}
            </li>
          ))}
        </ul>
      )}
      {playtest.timeline && playtest.timeline.length > 0 && (
        <div className="playtest-timeline">
          <div className="playtest-timeline-head">
            <Sparkles size="xs" aria-hidden="true" />
            <span>{t("playtest.live.timelineTitle")}</span>
            <span className="playtest-live-count">{playtest.timeline.length}</span>
          </div>
          <ul className="playtest-timeline-list">
            {playtest.timeline.map((entry) => (
              <li key={entry.id} className={`playtest-live-entry is-${entry.kind}`}>
                {entry.kind !== "system" ? (
                  <span className={`playtest-live-entry-badge is-${entry.kind}`} aria-hidden="true">
                    {entry.kind === "thought" ? <Sparkles size="xs" /> : entry.kind === "mark" ? <Camera size="xs" /> : <Gamepad2 size="xs" />}
                  </span>
                ) : null}
                <div className="playtest-live-entry-body">
                  <span className="playtest-live-entry-text">{entry.text}</span>
                </div>
                {entry.screenshot ? (
                  <a className="playtest-live-entry-shot" href={fileUrl(root, entry.screenshot)} target="_blank" rel="noreferrer">
                    <img src={fileUrl(root, entry.screenshot)} alt="" />
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {playtest.state !== undefined && <p className="playtest-problems">{describeState(playtest.state)}</p>}
    </div>
  );
}

/** score: 300 · lives: 3 · player: {"x":12} */
function describeState(state: unknown): string {
  if (!state || typeof state !== "object" || Array.isArray(state)) return JSON.stringify(state);
  return Object.entries(state)
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" · ");
}

function Job({ subject, startedAt }: { subject: string; startedAt: string }) {
  const seconds = Math.max(0, Math.floor((useNow(true) - Date.parse(startedAt)) / 1000));
  return (
    <div className="asset-job">
      <Spinner size="sm" />
      <span className="asset-job-subject" title={subject}>
        {subject}
      </span>
      <span className="asset-job-time">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </div>
  );
}

/** `cover` is the card's picture: a chosen one is an asset here, marked and with a menu to go back to the playtest's. */
const KINDS = ["image", "audio", "video", "model"] as const satisfies readonly Asset["kind"][];
const ASSET_ACCEPT = [...ASSET_EXTENSIONS].map((ext) => `.${ext}`).join(",");
const MAX_IMPORT_BATCH = 50;

const IS_MAC = /Mac/.test(navigator.platform);

type AssetsProps = {
  root: string;
  cover: string | undefined;
  icon: string | undefined;
  assets: Asset[] | undefined;
  jobs: { id: string; subject: string; startedAt: string }[];
  /** The project's file actions: rename and delete. */
  actions: ReturnType<typeof useFileActions>;
  /** Files were made (a crop, a trim): the list is read again. */
  onChanged: () => void;
  /** Sends an asset into the project's chat box. */
  onAttach?: (item: ChatDropItem) => void;
  /** Shared drop/upload state so the panel header toolbar triggers the same picker. */
  importer: ReturnType<typeof useAssetImport>;
};

const nameOf = (asset: Pick<Asset, "path">) => {
  const slash = Math.max(asset.path.lastIndexOf("/"), asset.path.lastIndexOf("\\"));
  return slash >= 0 ? asset.path.slice(slash + 1) : asset.path;
};
const folderOf = (asset: Asset) => {
  const slash = asset.path.lastIndexOf("/");
  return slash > 0 ? asset.path.slice(0, slash) : "";
};

export const ASSETS_SORT_KEY = "omg.assets-sort";
export const ASSET_SORTS = ["newest", "oldest", "largest", "smallest", "name"] as const;
export type AssetSort = (typeof ASSET_SORTS)[number];
export const ASSET_SOURCES = ["generated", "imported", "recorded", "project"] as const;
export type AssetSource = (typeof ASSET_SOURCES)[number];
export const ASSET_TIME_RANGES = ["all", "today", "week", "month"] as const;
export type AssetTimeRange = (typeof ASSET_TIME_RANGES)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const TIME_RANGE_MS: Record<Exclude<AssetTimeRange, "all">, number> = {
  today: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
};

/** Validates a stored asset sort choice, falling back to `"newest"`. */
export function parseAssetSort(value: string | null | undefined): AssetSort {
  return value && (ASSET_SORTS as readonly string[]).includes(value) ? (value as AssetSort) : "newest";
}

/** Classifies an asset's source: recording paths first, then origin metadata, then project-relative path prefixes. */
export function assetSourceOf(asset: Pick<Asset, "path" | "origin"> | string): AssetSource {
  const normalized = (typeof asset === "string" ? asset : asset.path).replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (normalized.startsWith(".ohmygame/media/recordings/") || normalized.startsWith(".ohmygame/playtest/") || normalized.startsWith(".ohmygame/playtests/")) {
    return "recorded";
  }
  const origin = typeof asset === "string" ? undefined : asset.origin;
  if (origin === "generated") return "generated";
  if (origin === "uploaded" || origin === "source") return "imported";
  if (
    normalized.startsWith(".ohmygame/media/imported/") ||
    normalized.startsWith(".ohmygame/media/files/") ||
    normalized.startsWith(".ohmygame/imported/")
  ) {
    return "imported";
  }
  if (normalized.startsWith(".ohmygame/media/")) return "generated";
  return "project";
}

/** Whether an asset timestamp (ISO string or epoch ms) falls within `range` relative to `now`. */
export function matchesAssetTime(modifiedAt: string | number | undefined, range: AssetTimeRange, now = Date.now()): boolean {
  if (range === "all") return true;
  const time = typeof modifiedAt === "number" ? modifiedAt : typeof modifiedAt === "string" ? Date.parse(modifiedAt) : Number.NaN;
  if (!Number.isFinite(time)) return false;
  return time >= now - TIME_RANGE_MS[range];
}

function assetTimestamp(modifiedAt: string): number | undefined {
  const time = Date.parse(modifiedAt);
  return Number.isFinite(time) ? time : undefined;
}

function compareAssets(left: Pick<Asset, "path" | "size" | "modifiedAt">, right: Pick<Asset, "path" | "size" | "modifiedAt">, sort: AssetSort): number {
  if (sort === "largest") return right.size - left.size;
  if (sort === "smallest") return left.size - right.size;
  if (sort === "name") return nameOf(left).localeCompare(nameOf(right), undefined, { numeric: true, sensitivity: "base" });
  const leftTime = assetTimestamp(left.modifiedAt);
  const rightTime = assetTimestamp(right.modifiedAt);
  // Assets with no parseable timestamp stay at the end in either direction.
  if (leftTime === undefined || rightTime === undefined) return Number(leftTime === undefined) - Number(rightTime === undefined);
  return sort === "newest" ? rightTime - leftTime : leftTime - rightTime;
}

/** Returns a sorted copy of `assets`, breaking equal primary keys deterministically by path. */
export function sortAssets<T extends Pick<Asset, "path" | "size" | "modifiedAt">>(assets: readonly T[], sort: AssetSort): T[] {
  return [...assets].sort((left, right) => compareAssets(left, right, sort) || left.path.localeCompare(right.path));
}

/** What's known of an asset, under it in its viewer: where it came from, what made it, its size, time and path. */
function AssetFacts({ asset }: { asset: Asset }) {
  const credit = asset.credit;
  const origin =
    asset.origin === "generated"
      ? t("assets.origin.generated")
      : asset.origin === "uploaded"
        ? t("assets.origin.uploaded")
        : credit
          ? [credit.source, credit.author, credit.license].filter(Boolean).join(" · ")
          : undefined;
  const row = (label: string, value: ReactNode) => (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
  return (
    <dl className="library-sheet-props asset-facts">
      {origin && row(t("assets.origin.label"), credit?.url && /^https?:\/\//i.test(credit.url) ? <a href={credit.url} target="_blank" rel="noreferrer">{origin}</a> : origin)}
      {asset.model && row(t("assets.model"), asset.model)}
      {asset.prompt && row(t("assets.prompt"), <span className="asset-facts-prompt">{asset.prompt}</span>)}
      {row(t("assets.size"), formatBytes(asset.size))}
      {row(t("assets.modified"), new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeStyle: "short" }).format(Date.parse(asset.modifiedAt)))}
      {row(t("assets.path"), asset.path)}
    </dl>
  );
}

/** One asset grid tile using bounded image/video WebP thumbnails and cached 3D stills. */
function AssetTile({
  asset,
  url,
  version,
  folder,
  badge,
  action,
  onClick,
  onPointerDown,
}: {
  asset: Asset;
  url: string;
  version: string;
  folder: string;
  badge?: string;
  action?: ReactNode;
  onClick: () => void;
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  const tileRef = useRef<HTMLButtonElement>(null);
  const thumbKind = asset.kind === "video" ? "video" : "image";
  const wantsThumb = asset.kind === "image" || asset.kind === "video";
  const thumb = useMediaThumbnail(tileRef, wantsThumb ? url : undefined, thumbKind, {
    bytes: asset.kind === "image" ? asset.size : undefined,
    rootMargin: "160px",
    trackExit: true,
  });
  return (
    <MediaTile
      ref={tileRef}
      src={wantsThumb ? thumb.src : undefined}
      preview={asset.kind === "model" && viewable(asset.path) && asset.size <= LARGE_MODEL_BYTES ? <ModelStill url={url} version={version} /> : undefined}
      category={asset.kind}
      name={nameOf(asset)}
      title={asset.path}
      meta={folder ? `${folder} · ${formatBytes(asset.size)}` : formatBytes(asset.size)}
      ratio="1 / 1"
      badge={badge}
      action={action}
      actionReveal={asset.kind !== "audio"}
      onClick={onClick}
      onPointerDown={onPointerDown}
    />
  );
}

/** Drag-and-drop and file-picker import into `.ohmygame/media/imported/`, shared by AssetsPanel and its header toolbar. */
export function useAssetImport(root: string, onImported: () => void) {
  const toast = useToast();
  const [dropping, setDropping] = useState(false);
  const [importing, setImporting] = useState(false);
  const dragDepth = useRef(0);
  const picker = useRef<HTMLInputElement>(null);

  const importFiles = async (incoming: (File | { path: string; name: string })[]) => {
    if (!incoming.length || importing) return;
    const supported = incoming.filter((file) => isSupportedAsset(file.name));
    const skipped = incoming.length - supported.length;
    if (!supported.length) {
      toast({ title: t("assets.unsupported"), tone: "danger" });
      return;
    }
    const batch = supported.slice(0, MAX_IMPORT_BATCH);
    const overLimit = supported.length - batch.length;
    setImporting(true);
    const added: string[] = [];
    let firstError: string | undefined;
    try {
      for (const file of batch) {
        try {
          const saved = await intoProject(root, file);
          added.push(saved.slice(saved.lastIndexOf("/") + 1));
        } catch (cause) {
          firstError ??= (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
        }
      }
    } finally {
      setImporting(false);
    }
    if (added.length) {
      onImported();
      const notes = [
        ...(skipped > 0 ? [t("assets.skipped", { count: skipped })] : []),
        ...(overLimit > 0 ? [t("assets.limitReached", { max: MAX_IMPORT_BATCH })] : []),
        ...(firstError ? [firstError] : []),
      ];
      toast({
        title: added.length === 1 ? t("assets.importedOne", { name: added[0]! }) : t("assets.imported", { count: added.length }),
        ...(notes.length ? { description: notes.join(" · ") } : {}),
        tone: firstError ? "danger" : "success",
      });
    } else if (firstError) {
      toast({ title: t("assets.importFailed"), description: firstError, tone: "danger" });
    }
  };
  const importNative = (entries: DroppedEntry[]) => {
    const files = entries.filter((entry) => !entry.dir).map((entry) => ({ path: entry.path, name: entry.name }));
    void importFiles(files);
  };

  // External files only (in a browser/phone without the desktop shell).
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  const dropHandlers = {
    onDragEnter: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth.current += 1;
      setDropping(true);
    },
    onDragOver: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current || !event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
        dragDepth.current = 0;
        setDropping(false);
      }
    },
    onDrop: (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth.current = 0;
      setDropping(false);
      // Directory entries must be read synchronously during the drop event before awaiting anything.
      const entries = [...event.dataTransfer.items].flatMap((item): (File | FileSystemDirectoryEntry)[] => {
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) return [entry as FileSystemDirectoryEntry];
        const file = item.getAsFile();
        return file ? [file] : [];
      });
      const fallback = entries.length ? [] : [...event.dataTransfer.files];
      void (async () => {
        const expanded: File[] = [...fallback];
        for (const item of entries) {
          if (item instanceof File) expanded.push(item);
          else {
            try {
              const nested = await filesInEntry(item);
              expanded.push(...nested.map((each) => each.file));
            } catch (cause) {
              toast({ title: t("assets.importFailed"), description: cause instanceof Error ? cause.message : String(cause), tone: "danger" });
            }
          }
        }
        await importFiles(expanded);
      })();
    },
  };

  return {
    dropping,
    setDropping,
    importing,
    picker,
    pick: () => picker.current?.click(),
    importFiles,
    importNative,
    dropHandlers,
  };
}

/** Pauses an audio element and drops its src/decoder so Chromium/WebKit/Windows release open file handles immediately. */
function releaseAudio(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  audio.pause();
  if (audio.hasAttribute("src") || audio.currentSrc) {
    audio.removeAttribute("src");
    audio.load();
  }
}

export function AssetsPanel({ root, cover, icon, assets, jobs, actions, onChanged, onAttach, importer }: AssetsProps) {
  const assetVersions = useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of assets ?? []) {
      const version = fileVersion(asset);
      if (version) map.set(asset.path, version);
    }
    return map;
  }, [assets]);
  const [openFile, dialog] = useOpenFile(root, onChanged, { fileVersions: assetVersions });
  const toast = useToast();
  const paneRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<"all" | Asset["kind"]>("all");
  const [source, setSource] = useState<"all" | AssetSource>("all");
  const [timeRange, setTimeRange] = useState<AssetTimeRange>("all");
  const [query, setQuery] = useState("");
  const sort = parseAssetSort(useChoice(ASSETS_SORT_KEY));
  const setSort = (next: AssetSort) => keepChoice(ASSETS_SORT_KEY, next);
  const [prevRoot, setPrevRoot] = useState(root);
  if (root !== prevRoot) {
    setPrevRoot(root);
    setKind("all");
    setSource("all");
    setTimeRange("all");
    setQuery("");
  }
  useFileDrop(paneRef, {
    disabled: importer.importing,
    onHover: importer.setDropping,
    onDrop: importer.importNative,
  });
  // One sound at a time plays on the tiles; callback ref guarantees decoder/file handles release on unmount too.
  const player = useRef<HTMLAudioElement | null>(null);
  const setPlayer = useCallback((node: HTMLAudioElement | null) => {
    if (player.current && player.current !== node) {
      releaseAudio(player.current);
    }
    player.current = node;
  }, []);
  const [playing, setPlaying] = useState<string>();
  const local = isLocal();
  const reveal = async (file: string) => {
    try {
      await projectClient(root).run("project_reveal", { file });
    } catch (cause) {
      toast({ title: t("assets.revealFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  const setPicture = async (entry: "project_cover" | "project_icon", input: { image?: string; auto?: boolean; clear?: boolean }) => {
    try {
      await projectClient(root).run(entry, input);
      await refreshProjects();
    } catch (cause) {
      toast({ title: t("assets.coverFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  const stop = useCallback(() => {
    releaseAudio(player.current);
    setPlaying(undefined);
  }, []);
  useEffect(() => {
    stop();
  }, [root, stop]);
  useEffect(() => {
    if (playing && assets && !assets.some((asset) => asset.path === playing)) {
      stop();
    }
  }, [assets, playing, stop]);
  const listen = (path: string) => {
    const audio = player.current;
    if (!audio) return;
    if (playing === path) return stop();
    releaseAudio(audio);
    const nextUrl = fileUrl(root, path, assetVersions.get(path));
    audio.src = nextUrl;
    setPlaying(path);
    // A sound picked before this one started is stopped by this one, not the other way round.
    audio.play().catch(() => {
      if (audio.getAttribute("src") === nextUrl) releaseAudio(audio);
      setPlaying((current) => (current === path ? undefined : current));
    });
  };
  // Kinds and sources the project actually has; with only one, there's nothing to pick.
  const kinds = useMemo(() => (assets ? KINDS.filter((each) => assets.some((asset) => asset.kind === each)) : []), [assets]);
  const shownKind = kinds.includes(kind as Asset["kind"]) ? kind : "all";
  const sources = useMemo(() => (assets ? ASSET_SOURCES.filter((each) => assets.some((asset) => assetSourceOf(asset) === each)) : []), [assets]);
  const shownSource: "all" | AssetSource = source !== "all" && sources.includes(source) ? source : "all";
  const words = query.trim().toLowerCase();
  const { narrowed, shown, inGameAssets, generatedAssets } = useMemo(() => {
    if (!assets) return { narrowed: [] as Asset[], shown: [] as Asset[], inGameAssets: [] as Asset[], generatedAssets: [] as Asset[] };
    const now = Date.now();
    const filtered = assets.filter(
      (asset) =>
        (shownSource === "all" || assetSourceOf(asset) === shownSource) &&
        matchesAssetTime(asset.modifiedAt, timeRange, now) &&
        (!words || asset.path.toLowerCase().includes(words) || !!asset.prompt?.toLowerCase().includes(words)),
    );
    const sorted = sortAssets(shownKind === "all" ? filtered : filtered.filter((asset) => asset.kind === shownKind), sort);
    const inGame: Asset[] = [];
    const generated: Asset[] = [];
    for (const asset of sorted) {
      if (asset.inGame) inGame.push(asset);
      else generated.push(asset);
    }
    return { narrowed: filtered, shown: sorted, inGameAssets: inGame, generatedAssets: generated };
  }, [assets, shownSource, timeRange, words, shownKind, sort]);
  const hasActiveFilters = shownKind !== "all" || shownSource !== "all" || timeRange !== "all" || words.length > 0;
  const clearFilters = () => {
    setKind("all");
    setSource("all");
    setTimeRange("all");
    setQuery("");
  };
  const pageKey = `${root}\0${shownKind}\0${shownSource}\0${timeRange}\0${words}\0${sort}`;
  const page = useListPage(shown.length, { batch: 36, root: listRef, resetKey: pageKey });
  if (!assets) return null;
  const uploadButton = (
    <Button variant="secondary" size="sm" icon={importer.importing ? <Spinner size="sm" /> : <Upload size="sm" />} disabled={importer.importing} onClick={importer.pick}>
      {t(importer.importing ? "assets.importing" : "assets.upload")}
    </Button>
  );
  const openAsset = (asset: Asset) => {
    stop();
    const ordered = [...inGameAssets, ...generatedAssets];
    openFile(
      asset.path,
      <AssetFacts asset={asset} />,
      ordered.map((each) => ({ path: each.path, details: <AssetFacts asset={each} /> })),
    );
  };
  const group = (title: string, items: Asset[], visibleCount: number, inGame: boolean) => {
    if (!items.length || visibleCount <= 0) return null;
    const shownItems = items.slice(0, visibleCount);
    return (
      <section className="asset-group">
        <h3>
          <span>{title}</span>
          <span className="asset-group-count">{items.length}</span>
        </h3>
        <div className="asset-grid">
          {shownItems.map((asset) => {
            const isCover = !!cover && within(root, cover) === asset.path;
            const isIcon = !!icon && within(root, icon) === asset.path;
            const canCover = asset.kind === "image" && /\.(png|jpe?g|webp|gif)$/i.test(asset.path);
            const version = fileVersion(asset);
            const url = fileUrl(root, asset.path, version);
            const dropItem: ChatDropItem = asset.kind === "image" ? { name: nameOf(asset), imageUrl: url } : { name: nameOf(asset), fileUrl: url };
            const target = { path: asset.path, folder: false };
            const items = [
              ...(onAttach ? [{ label: t("assets.sendToChat"), icon: <MessageCircle size="sm" />, onSelect: () => onAttach(dropItem) }, "separator" as const] : []),
              ...(canCover
                ? [
                    isCover ? { label: t("assets.autoCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { auto: true }) } : { label: t("assets.setCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { image: asset.path }) },
                    isIcon ? { label: t("assets.clearIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { clear: true }) } : { label: t("assets.setIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { image: asset.path }) },
                    "separator" as const,
                  ]
                : []),
              ...actions.fileItems(target),
              // Finder opens on the computer running the engine: of no use from a phone.
              ...(local ? [{ label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void reveal(asset.path) }] : []),
              "separator" as const,
              actions.deleteItem(target),
            ];
            const listening = playing === asset.path;
            const folder = inGame ? folderOf(asset) : "";
            return (
              <ContextMenu key={asset.path} items={items}>
                <AssetTile
                  asset={asset}
                  url={url}
                  version={version ?? asset.modifiedAt}
                  folder={folder}
                  badge={[isCover && t("assets.cover"), isIcon && t("assets.icon")].filter(Boolean).join(" · ") || undefined}
                  action={
                    asset.kind === "audio" ? (
                      <IconButton className="asset-tile-action" label={listening ? t("assets.pause") : t("assets.play")} active={listening} onClick={() => listen(asset.path)}>
                        {listening ? <Pause size="sm" /> : <Play size="sm" />}
                      </IconButton>
                    ) : onAttach ? (
                      <IconButton className="asset-tile-action" label={t("assets.sendToChat")} onClick={() => onAttach(dropItem)}>
                        <MessageCircle size="sm" />
                      </IconButton>
                    ) : undefined
                  }
                  onClick={() => openAsset(asset)}
                  onPointerDown={(event) => beginPointerDrag(event, dropItem, root, "assets")}
                />
              </ContextMenu>
            );
          })}
        </div>
      </section>
    );
  };
  return (
    <div ref={paneRef} className="assets-pane" {...importer.dropHandlers}>
      {importer.dropping ? (
        <div className="assets-drop-overlay" role="status">
          <Upload size="md" aria-hidden="true" />
          <span>{t("assets.drop")}</span>
        </div>
      ) : null}
      <input
        ref={importer.picker}
        className="visually-hidden"
        type="file"
        accept={ASSET_ACCEPT}
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = [...(event.target.files ?? [])];
          event.target.value = "";
          void importer.importFiles(picked);
        }}
      />
      {!assets.length && !jobs.length ? (
        <Empty fill art={<GameIcon name="palette" tone="neutral" size={40} />} title={t("assets.none")} action={uploadButton} />
      ) : (
        <div ref={listRef} className="assets">
          {assets.length > 0 && (
            <div className="assets-toolbar">
              {kinds.length > 1 && (
                <Tabs
                  variant="pills"
                  label={t("assets.kinds")}
                  value={shownKind}
                  onChange={setKind}
                  tabs={[
                    { value: "all" as const, label: t("assets.kind.all"), count: narrowed.length },
                    ...kinds.map((each) => ({ value: each, label: t(`assets.kind.${each}`), icon: <CategoryMark category={each} />, count: narrowed.filter((asset) => asset.kind === each).length })),
                  ]}
                />
              )}
              <div className="assets-search">
                <SearchInput value={query} onChange={setQuery} label={t("assets.search")} placeholder={t("assets.search")} />
              </div>
              {sources.length > 1 && (
                <Select
                  label={t("assets.source.label")}
                  value={shownSource}
                  onChange={setSource}
                  options={[
                    { value: "all" as const, label: t("assets.source.all") },
                    ...sources.map((each) => ({ value: each, label: t(`assets.source.${each}`) })),
                  ]}
                />
              )}
              <Select
                label={t("assets.time.label")}
                value={timeRange}
                onChange={setTimeRange}
                options={ASSET_TIME_RANGES.map((value) => ({ value, label: t(`assets.time.${value}`) }))}
              />
              {hasActiveFilters && (
                <Button variant="ghost" onClick={clearFilters}>
                  {t("assets.clearFilters")}
                </Button>
              )}
              <span className="assets-sort">
                <Select label={t("assets.sort.label")} value={sort} onChange={setSort} options={ASSET_SORTS.map((value) => ({ value, label: t(`assets.sort.${value}`) }))} />
              </span>
            </div>
          )}
          {jobs.map((job) => (
            <Job key={job.id} subject={job.subject} startedAt={job.startedAt} />
          ))}
          {group(t("assets.inGame"), inGameAssets, page.limit, true)}
          {group(t("assets.generated"), generatedAssets, page.limit - inGameAssets.length, false)}
          {page.more}
          {assets.length > 0 && !shown.length && (
            <Empty
              icon={<Search size="md" />}
              title={t("assets.noMatch")}
              action={
                hasActiveFilters ? (
                  <Button variant="secondary" size="sm" onClick={clearFilters}>
                    {t("assets.clearFilters")}
                  </Button>
                ) : undefined
              }
            />
          )}
        </div>
      )}
      <audio ref={setPlayer} hidden onEnded={stop} />
      {dialog}
    </div>
  );
}
