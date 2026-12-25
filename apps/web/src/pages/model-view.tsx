// A .glb or .gltf to turn and play, as OhMyGame's model preview: drag to turn, the wheel to zoom, and under it Play
// and the clip when the model has animations. three.js loads only when a model is on screen (model-scene.ts); stills
// persist in CacheStorage and share the ref-counted Object URL LRU so reloading or scrolling shows 3D tiles with zero WebGL work.
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { download } from "../download.ts";
import { RevealFileButton } from "../reveal-file-button.tsx";
import { fileUrl } from "../engine.ts";
import { t } from "../i18n.ts";
import { Box, Download, MoreHorizontal, Pause, Play, TriangleAlert, WandSparkles } from "../icons.ts";
import { acquireExistingMem, acquireMem, readCachedBlob, releaseMem, useNearViewport, writeCachedBlob } from "../media-thumbnails.ts";
import { type MediaTool, runTool } from "../media-tools.ts";
import { Button, CategoryMark, Dialog, type DialogNav, DropdownMenu, IconButton, type MenuEntry, Select, Spinner } from "../ui/index.ts";
import type { ModelPayload, ModelScene } from "./model-scene.ts";

/** Models larger than this require explicit opt-in on the canvas rather than auto-downloading/parsing. */
export const LARGE_MODEL_BYTES = 32 * 1024 * 1024;

/** Whether the viewer can show this file. */
export const viewable = (path: string) => /\.(glb|gltf)$/i.test(path);

/** The file at `url` (`fileUrl`), the folder it is in and how its own files (a .gltf's) are found. */
async function source(url: string, signal?: AbortSignal): Promise<ModelPayload> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${response.status}`);
  const query = new URL(url, location.href).searchParams;
  const root = query.get("root") ?? "";
  const path = query.get("path") ?? "";
  return { bytes: await response.arrayBuffer(), folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", resolve: (relative: string) => fileUrl(root, relative) };
}

/** Stills persisted in CacheStorage across reloads; theme-independent because stills render on alpha with RoomEnvironment. */
const STILL_CACHE = "omg-3d-stills-v2";
const LEGACY_STILL_CACHE = "omg-3d-stills-v1";
const MAX_STILL_CACHE_ENTRIES = 160;
let legacyStillCachePruned = false;

function pruneLegacyStillCache(): void {
  if (legacyStillCachePruned || typeof caches === "undefined") return;
  legacyStillCachePruned = true;
  void caches.delete(LEGACY_STILL_CACHE).catch(() => {});
}

/** Canonical theme-independent cache key shared across Assets, Canvas, MediaPicker, and Chat tiles. */
export function stillCacheKey(url: string, version: string): string {
  const parsed = new URL(url, typeof location === "undefined" ? "http://engine" : location.href);
  const revision = parsed.searchParams.get("v") || version;
  if (revision) parsed.searchParams.set("v", revision);
  return parsed.toString();
}

interface InFlightStill {
  promise: Promise<Blob>;
  controller: AbortController;
  waiters: number;
}

const inFlightStills = new Map<string, InFlightStill>();

function requestStill(key: string, url: string): { promise: Promise<Blob>; cancel: () => void } {
  let entry = inFlightStills.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = (async () => {
      pruneLegacyStillCache();
      const stored = await readCachedBlob(STILL_CACHE, key);
      if (stored) return stored;
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const { renderModelStill } = await import("./model-scene.ts");
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const blob = await renderModelStill((signal) => source(url, signal), 320, controller.signal);
      void writeCachedBlob(STILL_CACHE, key, blob, MAX_STILL_CACHE_ENTRIES);
      return blob;
    })().finally(() => {
      if (inFlightStills.get(key) === entry) inFlightStills.delete(key);
    });
    entry = { promise, controller, waiters: 0 };
    inFlightStills.set(key, entry);
  }
  entry.waiters += 1;
  let cancelled = false;
  const current = entry;
  return {
    promise: current.promise,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      current.waiters -= 1;
      if (current.waiters === 0 && inFlightStills.get(key) === current) {
        current.controller.abort();
        inFlightStills.delete(key);
      }
    },
  };
}

/** A model as a picture for a tile, drawn once it's near the viewport and kept warm in the ref-counted LRU; `version` busts cache on edit. */
export const ModelStill = memo(function ModelStill({ url, version }: { url: string; version: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(holder, { rootMargin: "160px", trackExit: true });
  const key = stillCacheKey(url, version);
  const memKey = `model:${key}`;
  const [loaded, setLoaded] = useState<{ memKey: string; src: string }>();

  useEffect(() => {
    if (!near) {
      setLoaded(undefined);
      return;
    }
    const existing = acquireExistingMem(memKey);
    if (existing) {
      setLoaded({ memKey, src: existing.objectUrl });
      return () => releaseMem(memKey);
    }

    let cancelled = false;
    let heldKey: string | undefined;
    const { promise, cancel } = requestStill(key, url);
    promise.then(
      (blob) => {
        if (cancelled) return;
        heldKey = memKey;
        const acquired = acquireMem(memKey, blob);
        setLoaded({ memKey, src: acquired.objectUrl });
      },
      (cause: unknown) => {
        if (cancelled || (cause instanceof DOMException && cause.name === "AbortError")) return;
        console.error("3D still failed", cause);
      },
    );
    return () => {
      cancelled = true;
      cancel();
      if (heldKey) releaseMem(heldKey);
    };
  }, [url, key, memKey, near]);

  const shownSrc = near && loaded?.memKey === memKey ? loaded.src : undefined;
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
});

/**
 * `url` is the file's address (`fileUrl`); a .gltf's own files are fetched next to it. `interactive` off leaves the
 * pointer to the page; `controls` off hides Play; `autoPlay` starts the first clip. Reuses its WebGLRenderer + PMREM
 * environment across `url` switches and pauses rAF when offscreen or hidden.
 */
export function ModelView({
  url,
  label,
  interactive = true,
  controls = true,
  autoPlay = false,
  posterVersion,
}: {
  url: string;
  label: string;
  interactive?: boolean;
  controls?: boolean;
  autoPlay?: boolean;
  /** Optional version token to keep the cached 3D still visible underneath while the live WebGL model loads. */
  posterVersion?: string;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const shown = useRef<ModelScene | undefined>(undefined);
  const scenePromise = useRef<Promise<ModelScene> | undefined>(undefined);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const visible = useNearViewport(stage, { rootMargin: "100px", trackExit: true });
  const [seen, setSeen] = useState(visible);
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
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

  // Dispose the shared WebGLRenderer + PMREM only on unmount so switching models in ModelDialog/Code reuses it.
  useEffect(() => {
    return () => {
      scenePromise.current = undefined;
      shown.current?.dispose();
      shown.current = undefined;
    };
  }, []);

  // Loads once it's on screen; switching `url` replaces the mesh in place without tearing down the WebGL context.
  useEffect(() => {
    const element = canvas.current;
    if (!element || !seen) return;
    const controller = new AbortController();
    let active = true;
    setState("loading");
    setClips([]);
    setClip(undefined);
    setPlaying(autoPlay);
    void (async () => {
      try {
        const ensureScene = async (): Promise<ModelScene> => {
          if (shown.current) return shown.current;
          if (!scenePromise.current) {
            const pending = import("./model-scene.ts").then(({ createModelScene }) => {
              if (scenePromise.current !== pending) throw new DOMException("Aborted", "AbortError");
              const created = createModelScene(element, interactiveRef.current);
              created.setPaused(!visibleRef.current || hiddenRef.current);
              shown.current = created;
              return created;
            });
            scenePromise.current = pending;
          }
          return scenePromise.current;
        };
        const [scene, payload] = await Promise.all([ensureScene(), source(url, controller.signal)]);
        if (!active || controller.signal.aborted) return;
        const loaded = await scene.load(payload, controller.signal);
        if (!active || controller.signal.aborted) return;
        setClips(loaded.clips);
        setState("ready");
      } catch (cause) {
        if (!active || controller.signal.aborted || (cause instanceof DOMException && cause.name === "AbortError")) return;
        console.error("3D preview failed", cause);
        shown.current?.clear();
        setState("failed");
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [url, seen, autoPlay]);

  useEffect(() => shown.current?.setInteractive(interactive), [interactive, state]);
  useEffect(() => shown.current?.setPaused(!visible || hidden), [visible, hidden, state]);
  useEffect(() => shown.current?.play(controls && playing ? (clip ?? clips[0]) : undefined), [controls, playing, clip, clips, state]);

  return (
    <div className={`model-view${interactive ? " nodrag nowheel" : ""}`} role="img" aria-label={label}>
      <div ref={stage} className="model-view-stage">
        {posterVersion && state !== "ready" && state !== "failed" && (
          <span className="model-view-poster" aria-hidden="true">
            <ModelStill url={url} version={posterVersion} />
          </span>
        )}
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
        <ModelView url={url} label={name} autoPlay />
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
