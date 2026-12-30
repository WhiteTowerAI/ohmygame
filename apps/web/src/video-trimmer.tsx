// Video viewer and trimmer, matching ImageDialog's viewer frame: opens in lightweight view mode (native controls,
// metadata, reveal, download, optional trim and plugin tools) and switches into VideoTrimmer on demand so merely
// watching a video never fetches the whole blob for filmstrip decoding. Without WebCodecs, trimming stays disabled.
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { claimAudioPlayback, releaseAudioPlayback } from "./audio-waveform.ts";
import { download } from "./download.ts";
import { fileUrl, projectClient, upload } from "./engine.ts";
import { formatDuration } from "./format.ts";
import { Download, MoreHorizontal, Scissors, Spinner, WandSparkles } from "./icons.ts";
import { t } from "./i18n.ts";
import { RevealFileButton } from "./image-viewer.tsx";
import { useForegroundVideo, useVideoLifecycle } from "./media-thumbnails.ts";
import { type MediaTool, runTool } from "./media-tools.ts";
import { Button, CategoryMark, Dialog, type DialogNav, DropdownMenu, IconButton, type MenuEntry } from "./ui/index.ts";
import { canTrim, trimVideo, trimmedVideoType, type VideoTrim } from "./video-trim.ts";
import { formatTime, VideoTrimEditor } from "./video-trim-editor.tsx";

/** The editor with its save: encoding and saving never run in the editor. With `onCancel`, offers Cancel to leave trim mode. */
export function VideoTrimmer({
  url,
  label,
  loadSource,
  visible = true,
  onSave,
  onCancel,
  onBusyChange,
}: {
  url: string;
  label: string;
  loadSource: (signal?: AbortSignal) => Promise<Blob>;
  visible?: boolean;
  onSave: (video: Blob, trim: VideoTrim) => Promise<void>;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { trim, setTrim, saving, error, save } = useVideoTrimSave(
    loadSource,
    onSave,
  );
  const isSaving = Boolean(saving);

  useEffect(() => {
    if (!isSaving) return;
    onBusyChange?.(true);
    return () => onBusyChange?.(false);
  }, [isSaving, onBusyChange]);

  return (
    <VideoTrimEditor
      key={url}
      url={url}
      label={label}
      trim={trim}
      onTrimChange={setTrim}
      disabled={isSaving}
      visible={visible}
      renderFooter={({ trim: selected, changed, reset, pause }) => (
        <div className="video-trimmer-footer">
          <span className="video-trimmer-summary" aria-live="polite">
            {trimSummary(selected, changed)}
          </span>
          {error ? (
            <span className="video-trimmer-error" role="alert">
              {error}
            </span>
          ) : null}
          {!canTrim() ? (
            <>
              <span className="video-trimmer-summary">{t("videoTrim.noWebCodecs")}</span>
              {onCancel ? (
                <Button variant="ghost" onClick={onCancel}>
                  {t("common.cancel")}
                </Button>
              ) : null}
            </>
          ) : saving ? (
            <>
              <TrimProgress progress={saving.progress} />
              <Button
                disabled={saving.uploading}
                onClick={() => saving.controller.abort()}
              >
                {t("common.cancel")}
              </Button>
            </>
          ) : (
            <>
              {changed ? (
                <Button variant="ghost" onClick={reset}>
                  {t("videoTrim.reset")}
                </Button>
              ) : null}
              {onCancel ? (
                <Button variant="ghost" onClick={onCancel}>
                  {t("common.cancel")}
                </Button>
              ) : null}
              <Button
                variant="primary"
                icon={<Scissors size="sm" />}
                disabled={!changed}
                title={t("videoTrim.saveTitle")}
                onClick={() => selected && void save(selected, pause)}
              >
                {t("videoTrim.save")}
              </Button>
            </>
          )}
        </div>
      )}
    />
  );
}

/**
 * The trim being edited and its save: encodes the kept part, then hands it to
 * `onSave`. Encoding can be cancelled through `saving.controller`; the upload
 * in `onSave` cannot, so `saving.uploading` marks when Cancel stops working.
 */
export function useVideoTrimSave(
  loadSource: (signal?: AbortSignal) => Promise<Blob>,
  onSave: (video: Blob, trim: VideoTrim) => Promise<void>,
) {
  const source = useRef<{ load: (signal?: AbortSignal) => Promise<Blob>; blob: Blob } | undefined>(undefined);
  const pending = useRef(false);
  const [trim, setTrim] = useState<VideoTrim>();
  const [saving, setSaving] = useState<{
    progress: number;
    controller: AbortController;
    uploading?: boolean;
  }>();
  const [error, setError] = useState<string>();
  const file = useCallback(
    async (signal?: AbortSignal) => {
      if (source.current?.load === loadSource) return source.current.blob;
      const blob = await loadSource(signal);
      if (!signal?.aborted) source.current = { load: loadSource, blob };
      return blob;
    },
    [loadSource],
  );

  useEffect(() => () => saving?.controller.abort(), [saving?.controller]);

  const save = async (selected: VideoTrim, pause: () => void) => {
    if (pending.current) return;
    pending.current = true;
    const controller = new AbortController();
    pause();
    setError(undefined);
    setSaving({ progress: 0, controller });
    try {
      const video = await trimVideo(await file(controller.signal), selected, {
        signal: controller.signal,
        onProgress: (progress) =>
          setSaving((current) =>
            current?.controller === controller
              ? { ...current, progress }
              : current,
          ),
      });
      if (controller.signal.aborted) return;
      // Upload is not cancellable. Do not offer a Cancel button that cannot stop it.
      setSaving((current) =>
        current ? { ...current, uploading: true } : current,
      );
      await onSave(video, selected);
      setTrim(undefined);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          t("videoTrim.failed", {
            error: cause instanceof Error ? cause.message : String(cause),
          }),
        );
    } finally {
      pending.current = false;
      setSaving((current) =>
        current?.controller === controller ? undefined : current,
      );
    }
  };

  return { file, trim, setTrim, saving, error, save };
}

/** What the trim footer says: the kept range, or how to choose one. */
export function trimSummary(
  trim: VideoTrim | undefined,
  changed: boolean,
): string {
  return trim && changed
    ? t("videoTrim.kept", {
        start: formatTime(trim.start),
        end: formatTime(trim.end),
        length: (trim.end - trim.start).toFixed(1),
      })
    : t("videoTrim.hint");
}

export function TrimProgress({ progress }: { progress: number }) {
  return (
    <span
      className="video-trimmer-progress"
      role="progressbar"
      aria-label={t("videoTrim.saving")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
    >
      <Spinner size="sm" />
      {t("videoTrim.savingPercent", { percent: Math.round(progress * 100) })}
    </span>
  );
}

/** A trimmed video, named after the original with a trimmed suffix, for the caller to keep. */
export function trimmedVideoFile(video: Blob, originalName: string): { file: File; mediaType: ReturnType<typeof trimmedVideoType>["mediaType"] } {
  const type = trimmedVideoType(video.type);
  const stem = originalName.replace(/\.[^./]+$/, "") || "video";
  const name = `${t("videoTrim.fileName", { name: stem }).slice(0, 190)}.${type.extension}`;
  return { file: new File([video], name, { type: type.mediaType }), mediaType: type.mediaType };
}

/** Saves a trimmed video beside the one it came from (`original`, in the project), under a name that is free; its path. */
export async function saveTrimmed(root: string, original: string, video: Blob): Promise<string> {
  const { file } = trimmedVideoFile(video, original.slice(original.lastIndexOf("/") + 1));
  const folder = original.slice(0, original.lastIndexOf("/") + 1);
  const uploaded = await upload(file, file.name);
  const result = await projectClient(root).run("file_new", { path: folder + file.name, from: uploaded, free: true });
  return (result.data as { path: string }).path;
}

/** A project's video at `url` for trimming, its kind from its name, which decides what a trim is saved as. */
export async function videoFile(url: string, path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(t("videoTrim.unavailable"));
  return new Blob([await response.blob()], { type: /\.webm$/i.test(path) ? "video/webm" : "video/mp4" });
}

/** Shared lightweight video stage with explicit decoder teardown, foreground priority, and broken-media fallback. */
function VideoStage({
  url,
  name,
  autoPlay = false,
  visible = true,
  broken,
  onMeta,
  onError,
}: {
  url: string;
  name: string;
  autoPlay?: boolean;
  visible?: boolean;
  broken: boolean;
  onMeta: (info: { width: number; height: number; duration?: number }) => void;
  onError: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  useVideoLifecycle(videoRef, broken ? undefined : url);
  useForegroundVideo(visible && !broken && playing);
  useEffect(() => {
    if (!visible) videoRef.current?.pause();
  }, [visible]);
  useEffect(() => {
    const el = videoRef.current;
    if (autoPlay && visible && !broken && el) claimAudioPlayback(el);
    return () => {
      if (el) releaseAudioPlayback(el);
    };
  }, [autoPlay, visible, broken, url]);

  return (
    <div className={`video-viewer-stage${broken ? " is-broken" : ""}`}>
      {broken ? (
        <div className="video-viewer-broken">
          <CategoryMark category="video" size={32} />
          <span>{t("videoTrim.unavailable")}</span>
        </div>
      ) : (
        <video
          key={url}
          ref={videoRef}
          src={url}
          controls
          autoPlay={autoPlay}
          playsInline
          preload="metadata"
          aria-label={name}
          onPlay={(event) => {
            claimAudioPlayback(event.currentTarget);
            setPlaying(true);
          }}
          onPause={(event) => {
            if (!event.currentTarget.paused) return;
            releaseAudioPlayback(event.currentTarget);
            setPlaying(false);
          }}
          onEnded={(event) => {
            releaseAudioPlayback(event.currentTarget);
            setPlaying(false);
          }}
          onLoadedMetadata={(event) => {
            const element = event.currentTarget;
            onMeta({
              width: element.videoWidth,
              height: element.videoHeight,
              duration: Number.isFinite(element.duration) && element.duration >= 0 ? element.duration : undefined,
            });
          }}
          onError={onError}
        />
      )}
    </div>
  );
}

function videoMeta(info: { width: number; height: number; duration?: number } | undefined): string {
  return [
    info && info.width > 0 && info.height > 0 ? `${info.width} × ${info.height}` : undefined,
    info?.duration !== undefined ? formatDuration(info.duration) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Inline video viewer for the Code panel: opens in lightweight native playback mode and switches to VideoTrimmer on demand. */
export function VideoFileView({
  root,
  path,
  url,
  visible = true,
  onSaved,
}: {
  root: string;
  path: string;
  url: string;
  visible?: boolean;
  onSaved: (path: string) => void;
}) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const load = useCallback((signal?: AbortSignal) => videoFile(url, path, signal), [url, path]);
  const [trimmingUrl, setTrimmingUrl] = useState<string>();
  const [loaded, setLoaded] = useState<{ url: string; width: number; height: number; duration?: number }>();
  const [failedUrl, setFailedUrl] = useState<string>();
  const trimming = trimmingUrl === url;
  const broken = failedUrl === url;
  const info = loaded?.url === url ? loaded : undefined;
  const trimSupported = canTrim();
  const meta = videoMeta(info);

  if (trimming) {
    return (
      <VideoTrimmer
        key={url}
        url={url}
        label={name}
        loadSource={load}
        visible={visible}
        onCancel={() => setTrimmingUrl(undefined)}
        onSave={async (video) => {
          const saved = await saveTrimmed(root, path, video);
          setTrimmingUrl(undefined);
          onSaved(saved);
        }}
      />
    );
  }

  return (
    <div className="video-file-viewer">
      <VideoStage
        url={url}
        name={name}
        visible={visible}
        broken={broken}
        onMeta={(next) => setLoaded({ url, ...next })}
        onError={() => setFailedUrl(url)}
      />
      <div className="image-viewer-footer">
        <span className="image-viewer-size">{meta}</span>
        <IconButton
          label={trimSupported ? t("videoTrim.trim") : t("videoTrim.noWebCodecs")}
          disabled={broken || !trimSupported}
          onClick={() => setTrimmingUrl(url)}
        >
          <Scissors size="md" />
        </IconButton>
      </div>
    </div>
  );
}

/** A project's video in a dialog: opens in view mode (like ImageDialog) and switches to VideoTrimmer on demand. */
export function VideoDialog({
  root,
  path,
  version,
  editable = true,
  tools = [],
  details,
  nav,
  onClose,
  onSaved,
}: {
  root: string;
  path: string;
  version?: string;
  editable?: boolean;
  tools?: MediaTool[];
  details?: ReactNode;
  nav?: DialogNav;
  onClose: () => void;
  onSaved?: (paths: string[]) => void;
}) {
  const url = fileUrl(root, path, version);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const load = useCallback((signal?: AbortSignal) => videoFile(url, path, signal), [url, path]);
  const [trimmingUrl, setTrimmingUrl] = useState<string>();
  const [loaded, setLoaded] = useState<{ url: string; width: number; height: number; duration?: number }>();
  const [failedUrl, setFailedUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{ url: string; text: string }>();
  const canEdit = editable && Boolean(onSaved);
  const trimming = canEdit && trimmingUrl === url;
  const broken = failedUrl === url;
  const info = loaded?.url === url ? loaded : undefined;
  const error = errorState?.url === url ? errorState.text : undefined;
  const trimSupported = canTrim();
  useForegroundVideo(true);
  const meta = videoMeta(info);
  const toolItems: MenuEntry[] = canEdit
    ? tools.map((tool) => ({
        label: tool.title,
        icon: <WandSparkles size="sm" />,
        onSelect: () => {
          setBusy(true);
          setErrorState(undefined);
          void runTool(root, tool.name, path).then(
            (paths) => {
              setBusy(false);
              onSaved?.(paths);
            },
            (cause: unknown) => {
              setErrorState({ url, text: t("imageViewer.failed", { error: cause instanceof Error ? cause.message : String(cause) }) });
              setBusy(false);
            },
          );
        },
      }))
    : [];

  return (
    <Dialog
      open
      size="lg"
      title={name}
      nav={!trimming && !busy ? nav : undefined}
      onClose={() => !busy && onClose()}
      className="image-viewer-dialog video-viewer-dialog"
      backdropClassName="ui-backdrop-viewer ui-backdrop-video"
    >
      {trimming ? (
        <VideoTrimmer
          key={url}
          url={url}
          label={name}
          loadSource={load}
          onCancel={() => setTrimmingUrl(undefined)}
          onBusyChange={setBusy}
          onSave={async (video) => onSaved?.([await saveTrimmed(root, path, video)])}
        />
      ) : (
        <div className="image-viewer">
          <VideoStage
            url={url}
            name={name}
            autoPlay
            broken={broken}
            onMeta={(next) => setLoaded({ url, ...next })}
            onError={() => setFailedUrl(url)}
          />
          {error && (
            <p className="image-viewer-error" role="alert">
              {error}
            </p>
          )}
          <div className="image-viewer-footer">
            <span className="image-viewer-size">{meta}</span>
            <RevealFileButton root={root} path={path} />
            <IconButton label={t("imageViewer.download")} onClick={() => download(url, name)}>
              <Download size="md" />
            </IconButton>
            {canEdit && (
              <IconButton
                label={trimSupported ? t("videoTrim.trim") : t("videoTrim.noWebCodecs")}
                disabled={busy || broken || !trimSupported}
                onClick={() => {
                  setErrorState(undefined);
                  setTrimmingUrl(url);
                }}
              >
                <Scissors size="md" />
              </IconButton>
            )}
            {toolItems.length > 0 && (
              <DropdownMenu
                placement="bottom-end"
                items={toolItems}
                trigger={(props) => (
                  <IconButton {...props} label={t("videoTrim.tools")} disabled={busy || broken}>
                    {busy ? <Spinner size="sm" /> : <MoreHorizontal size="md" />}
                  </IconButton>
                )}
              />
            )}
          </div>
          {details}
        </div>
      )}
    </Dialog>
  );
}
