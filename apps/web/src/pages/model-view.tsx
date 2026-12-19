// A .glb or .gltf to turn and play, as OhMyGame's model preview: drag to turn, the wheel to zoom, and under it Play
// and the clip when the model has animations. three.js loads only when a model is on screen (model-scene.ts); stills
// persist in CacheStorage so reloading a project shows 3D tiles with zero WebGL work.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { download } from "../download.ts";
import { RevealFileButton } from "../image-viewer.tsx";
import { fileUrl } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, Download, MoreHorizontal, Pause, Play, TriangleAlert, WandSparkles } from "../icons.ts";
import { readCachedBlob, useNearViewport, writeCachedBlob } from "../media-thumbnails.ts";
import { type MediaTool, runTool } from "../media-tools.ts";
import { Button, CategoryMark, Dialog, type DialogNav, DropdownMenu, IconButton, type MenuEntry, Select, Spinner } from "../ui/index.ts";
import type { ModelScene } from "./model-scene.ts";

/** Models larger than this require explicit opt-in on the canvas rather than auto-downloading/parsing. */
export const LARGE_MODEL_BYTES = 32 * 1024 * 1024;

/** Whether the viewer can show this file. */
export const viewable = (path: string) => /\.(glb|gltf)$/i.test(path);

/** The file at `url` (`fileUrl`), the folder it is in and how its own files (a .gltf's) are found. */
async function source(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status}`);
  const query = new URL(url, location.href).searchParams;
  const root = query.get("root") ?? "";
  const path = query.get("path") ?? "";
  return { bytes: await response.arrayBuffer(), folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", resolve: (relative: string) => fileUrl(root, relative) };
}

/** Stills drawn this session as WebP/PNG blobs, by cache key; persisted in CacheStorage across reloads. */
const MAX_STILLS = 64;
const STILL_CACHE = "omg-3d-stills-v1";
const MAX_STILL_CACHE_ENTRIES = 160;
const stills = new Map<string, Promise<Blob>>();

function currentTheme(): string {
  return typeof document !== "undefined" ? (document.documentElement.dataset.appearance || "dark") : "dark";
}

function stillCacheKey(url: string, version: string, theme: string): string {
  const parsed = new URL(url, typeof location === "undefined" ? "http://engine" : location.href);
  parsed.searchParams.set("still_v", version);
  parsed.searchParams.set("still_theme", theme);
  return parsed.toString();
}

function rememberStill(key: string, promise: Promise<Blob>): void {
  stills.delete(key);
  stills.set(key, promise);
  while (stills.size > MAX_STILLS) {
    const oldest = stills.keys().next().value;
    if (oldest === undefined) break;
    stills.delete(oldest);
  }
}

function loadStillBlob(url: string, version: string): Promise<Blob> {
  const key = stillCacheKey(url, version, currentTheme());
  const cached = stills.get(key);
  if (cached) {
    stills.delete(key);
    stills.set(key, cached);
    return cached;
  }
  const pending = (async () => {
    const stored = await readCachedBlob(STILL_CACHE, key);
    if (stored) return stored;
    const [{ modelStill }, { bytes, folder, resolve }] = await Promise.all([import("./model-scene.ts"), source(url)]);
    const blob = await modelStill(bytes, folder, resolve, 320);
    void writeCachedBlob(STILL_CACHE, key, blob, MAX_STILL_CACHE_ENTRIES);
    return blob;
  })();
  rememberStill(key, pending);
  void pending.catch(() => {
    if (stills.get(key) === pending) stills.delete(key);
  });
  return pending;
}

/** A model as a picture for a tile, drawn once it's near the viewport and released offscreen; `version` busts cache on edit. */
export const ModelStill = ({ url, version }: { url: string; version: string }) => <Still key={`${url}#${version}`} url={url} version={version} />;

function Still({ url, version }: { url: string; version: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(holder, { rootMargin: "160px", trackExit: true });
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    if (!near) {
      setSrc(undefined);
      return;
    }
    let live = true;
    let ownedUrl: string | undefined;
    loadStillBlob(url, version).then(
      (blob) => {
        if (!live) return;
        ownedUrl = URL.createObjectURL(blob);
        setSrc(ownedUrl);
      },
      (cause: unknown) => console.error("3D still failed", cause),
    );
    return () => {
      live = false;
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [url, version, near]);

  const shownSrc = near ? src : undefined;
  return (
    <span ref={holder} className="model-still">
      {shownSrc ? (
        <img src={shownSrc} alt="" draggable={false} decoding="async" />
      ) : (
        <span className="model-still-mark">
          <CategoryMark category="model" size={20} />
        </span>
      )}
    </span>
  );
}

/**
 * `url` is the file's address (`fileUrl`); a .gltf's own files are fetched next to it. `interactive` off leaves the
 * pointer to the page; `controls` off hides Play; `autoPlay` starts the first clip. Pauses rAF when offscreen or hidden.
 */
export function ModelView({ url, label, interactive = true, controls = true, autoPlay = false }: { url: string; label: string; interactive?: boolean; controls?: boolean; autoPlay?: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const shown = useRef<ModelScene>(undefined);
  const visible = useNearViewport(stage, { rootMargin: "100px", trackExit: true });
  const [seen, setSeen] = useState(visible);
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  const [state, setState] = useState<"waiting" | "loading" | "ready" | "failed">("waiting");
  const [clips, setClips] = useState<string[]>([]);
  const [clip, setClip] = useState<string>();
  const [playing, setPlaying] = useState(autoPlay);

  useEffect(() => {
    if (visible && !seen) setSeen(true);
  }, [visible, seen]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Loads once it's on screen; a canvas of models doesn't start them all at once.
  useEffect(() => {
    const element = canvas.current;
    if (!element || !seen) return;
    let done = false;
    let scene: ModelScene | undefined;
    setState("loading");
    setClips([]);
    setClip(undefined);
    void (async () => {
      try {
        const [{ showModel }, { bytes, folder, resolve }] = await Promise.all([import("./model-scene.ts"), source(url)]);
        if (done) return;
        scene = await showModel(element, bytes, folder, resolve, interactive);
        if (done) return scene.dispose();
        shown.current = scene;
        setClips(scene.clips);
        setState("ready");
      } catch (cause) {
        console.error("3D preview failed", cause);
        if (!done) setState("failed");
      }
    })();
    return () => {
      done = true;
      scene?.dispose();
      shown.current = undefined;
    };
    // `interactive` is set below without loading again.
  }, [url, seen]);

  useEffect(() => shown.current?.setInteractive(interactive), [interactive, state]);
  useEffect(() => shown.current?.setPaused(!visible || hidden), [visible, hidden, state]);
  useEffect(() => shown.current?.play(controls && playing ? (clip ?? clips[0]) : undefined), [controls, playing, clip, clips, state]);

  return (
    <div className={`model-view${interactive ? " nodrag nowheel" : ""}`} role="img" aria-label={label}>
      <div ref={stage} className="model-view-stage">
        <canvas ref={canvas} />
        {state !== "ready" && (
          <span className={`model-view-state${state === "failed" ? " is-failed" : ""}`} role={state === "failed" ? "alert" : undefined}>
            {state === "failed" ? <TriangleAlert size="md" aria-hidden="true" /> : state === "loading" ? <Spinner size={20} /> : <Box size="lg" aria-hidden="true" />}
            {state === "failed" ? t("modelView.failed") : null}
          </span>
        )}
      </div>
      {controls && state === "ready" && clips.length > 0 && (
        // A model with nothing to play is a still: it gets no controls.
        <div className="model-view-controls nodrag">
          <Button size="sm" icon={playing ? <Pause size="sm" /> : <Play size="sm" />} aria-pressed={playing} onClick={() => setPlaying((value) => !value)}>
            {playing ? t("modelView.pause") : t("modelView.play")}
          </Button>
          {clips.length > 1 && <Select size="sm" label={t("modelView.clip")} value={clip ?? clips[0]} options={clips.map((name) => ({ value: name, label: name.replace(/_/g, " ") }))} onChange={setClip} />}
        </div>
      )}
    </div>
  );
}

/** A model opened from the assets, files, or canvas: as big as the window allows, its first clip playing; tools and `details` under it. */
export function ModelDialog({
  url,
  name,
  root,
  path,
  editable = true,
  tools = [],
  details,
  nav,
  onClose,
  onSaved,
}: {
  url: string;
  name: string;
  root?: string;
  path?: string;
  editable?: boolean;
  tools?: MediaTool[];
  details?: ReactNode;
  nav?: DialogNav;
  onClose: () => void;
  onSaved?: (paths: string[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<{ url: string; text: string }>();
  const error = errorState?.url === url ? errorState.text : undefined;
  const toolItems: MenuEntry[] =
    editable && root && path && onSaved
      ? tools.map((tool) => ({
          label: tool.title,
          icon: <WandSparkles size="sm" />,
          onSelect: () => {
            setBusy(true);
            setErrorState(undefined);
            void runTool(root, tool.name, path).then(
              (paths) => onSaved(paths),
              (cause: unknown) => {
                setErrorState({ url, text: t("imageViewer.failed", { error: cause instanceof Error ? cause.message : String(cause) }) });
                setBusy(false);
              },
            );
          },
        }))
      : [];
  return (
    <Dialog open onClose={() => !busy && onClose()} size="lg" title={name} nav={!busy ? nav : undefined} className="model-dialog" backdropClassName="ui-backdrop-viewer">
      <div className="image-viewer">
        <ModelView key={url} url={url} label={name} autoPlay />
        {error && (
          <p className="image-viewer-error" role="alert">
            {error}
          </p>
        )}
        <div className="image-viewer-footer">
          {root && path && <RevealFileButton root={root} path={path} />}
          <IconButton label={t("imageViewer.download")} onClick={() => download(url, name)}>
            <Download size="md" />
          </IconButton>
          {toolItems.length > 0 && (
            <DropdownMenu
              placement="bottom-end"
              items={toolItems}
              trigger={(props) => (
                <IconButton {...props} label={t("modelView.tools")} disabled={busy}>
                  {busy ? <Spinner size={16} /> : <MoreHorizontal size="md" />}
                </IconButton>
              )}
            />
          )}
        </div>
        {details}
      </div>
    </Dialog>
  );
}
