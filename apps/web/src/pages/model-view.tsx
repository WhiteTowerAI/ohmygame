// A .glb or .gltf to orbit, pan, zoom, and play: left-drag to orbit, right-drag or Shift-drag to pan, wheel to zoom,
// double-click or R to reset camera, Space to play/pause animations, G for floor grid, W for wireframe.
// three.js loads only when a model is on screen (model-scene.ts); stills persist in CacheStorage and share the
// ref-counted Object URL LRU so reloading or scrolling shows 3D tiles with zero WebGL work.
import { memo, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { download } from "../download.ts";
import { fileUrl } from "../engine.ts";
import { formatDuration } from "../format.ts";
import { t } from "../i18n.ts";
import { Box, Download, GridLines, MoreHorizontal, Pause, Play, RotateCcw, TriangleAlert, WandSparkles, Wireframe } from "../icons.ts";
import { RevealFileButton } from "../image-viewer.tsx";
import { isComposing, type KeyEventLike } from "../keys.ts";
import { acquireExistingMem, acquireMem, readCachedBlob, useHeldMemKey, useNearViewport, writeCachedBlob } from "../media-thumbnails.ts";
import { type MediaTool, runTool } from "../media-tools.ts";
import { Button, CategoryMark, Dialog, type DialogNav, DropdownMenu, FLOATING_OVERLAY_SELECTOR, IconButton, type MenuEntry, Select, Spinner } from "../ui/index.ts";
import type { ModelClipInfo, ModelPayload, ModelScene, ModelStats } from "./model-scene.ts";

/** Models larger than this require explicit opt-in on the canvas rather than auto-downloading/parsing. */
export const LARGE_MODEL_BYTES = 32 * 1024 * 1024;

/** Whether the viewer can show this file. */
export const viewable = (path: string) => /\.(glb|gltf)$/i.test(path);

export type ModelShortcutAction = "togglePlay" | "reset" | "toggleGrid" | "toggleWireframe" | "zoomIn" | "zoomOut";

export interface ModelShortcutEventLike extends KeyEventLike {
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
}

interface TargetElementLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

function isEditableShortcutTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as TargetElementLike;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const inputType = (el.type ?? "text").toLowerCase();
    return inputType !== "range" && inputType !== "button" && inputType !== "checkbox" && inputType !== "radio";
  }
  return false;
}

function isSpaceNativeControl(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as TargetElementLike;
  const tag = el.tagName?.toUpperCase();
  if (tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || tag === "SELECT") return true;
  if (tag === "INPUT" && ["button", "checkbox", "radio", "submit", "reset"].includes((el.type ?? "").toLowerCase())) return true;
  if (el.getAttribute?.("role") === "button") return true;
  return Boolean(el.closest?.("button, a[href], summary, select, [role='button']"));
}

/**
 * Classifies bare-key 3D viewer shortcuts while yielding to modifiers, IME composition, open popovers,
 * editable fields, native Space-activatable controls, and Dialog gallery navigation (`ArrowLeft`/`ArrowRight`).
 */
export function classifyModelShortcut(
  event: ModelShortcutEventLike,
  options: { hasClips: boolean; popoverOpen?: boolean },
): ModelShortcutAction | undefined {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isComposing(event) || options.popoverOpen) {
    return undefined;
  }
  if (isEditableShortcutTarget(event.target)) return undefined;
  const key = event.key ?? "";
  const code = event.code ?? "";
  if (code === "Space" || key === " ") {
    if (!options.hasClips || isSpaceNativeControl(event.target)) return undefined;
    return "togglePlay";
  }
  if (key === "r" || key === "R") return "reset";
  if (key === "g" || key === "G") return "toggleGrid";
  if (key === "w" || key === "W") return "toggleWireframe";
  if (key === "+" || key === "=" || code === "NumpadAdd") return "zoomIn";
  if (key === "-" || key === "_" || code === "NumpadSubtract") return "zoomOut";
  return undefined;
}

/** Formats a triangle or vertex count compactly (`420`, `12.4k`, `1.2M`). */
export function formatCompactCount(count: number): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const value = safe / 1_000;
    return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")}k`;
  }
  const value = safe / 1_000_000;
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")}M`;
}

function modelExtension(pathOrUrl: string): string {
  const clean = pathOrUrl.split(/[?#]/, 1)[0] ?? pathOrUrl;
  const dot = clean.lastIndexOf(".");
  return dot >= 0 ? clean.slice(dot + 1).toUpperCase() : "";
}

function formatModelMeta(pathOrUrl: string, stats?: ModelStats): string {
  const ext = modelExtension(pathOrUrl);
  if (!stats) return ext;
  const parts: string[] = [];
  if (ext) parts.push(ext);
  if (stats.triangles > 0) parts.push(t("modelView.triangles", { count: formatCompactCount(stats.triangles) }));
  if (stats.clips.length === 1) parts.push(t("modelView.oneAnimation"));
  else if (stats.clips.length > 1) parts.push(t("modelView.animations", { count: stats.clips.length }));
  return parts.join(" · ");
}

/** The file at `url` (`fileUrl`), the folder it is in and how its own files (a .gltf's) are found. */
class MissingModelError extends Error {
  constructor(status: number) {
    super(String(status));
    this.name = "MissingModelError";
  }
}

async function source(url: string, signal?: AbortSignal): Promise<ModelPayload> {
  const response = await fetch(url, { signal });
  if (response.status === 404 || response.status === 410) throw new MissingModelError(response.status);
  if (!response.ok) throw new Error(`${response.status}`);
  const query = new URL(url, location.href).searchParams;
  const root = query.get("root") ?? "";
  const path = query.get("path") ?? "";
  return { bytes: await response.arrayBuffer(), folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", resolve: (relative: string) => fileUrl(root, relative) };
}

/** Stills persisted in CacheStorage across reloads; theme-independent because stills render on alpha with RoomEnvironment. */
const STILL_CACHE = "omg-3d-stills-v3";
const LEGACY_STILL_CACHES = ["omg-3d-stills-v1", "omg-3d-stills-v2"];
const MAX_STILL_CACHE_ENTRIES = 600;
const MAX_FAILED_STILLS = 256;
const TRANSIENT_STILL_BACKOFF_MS = 30_000;
let legacyStillCachePruned = false;
const failedStills = new Map<string, { until: number }>();

/** Records a failed 3D still attempt: permanent for 404/410 on this version, bounded cooldown for transient failures. */
export function recordStillFailure(key: string, permanent: boolean, now = Date.now()): void {
  failedStills.delete(key);
  failedStills.set(key, { until: permanent ? Number.POSITIVE_INFINITY : now + TRANSIENT_STILL_BACKOFF_MS });
  if (failedStills.size > MAX_FAILED_STILLS) {
    const oldest = failedStills.keys().next().value;
    if (oldest !== undefined) failedStills.delete(oldest);
  }
}

/** Returns whether `key` is currently suppressed by a recent still failure; expires elapsed transient backoffs. */
export function isStillFailureSuppressed(key: string, now = Date.now()): boolean {
  const entry = failedStills.get(key);
  if (!entry) return false;
  if (now >= entry.until) {
    failedStills.delete(key);
    return false;
  }
  return true;
}

/** Clears a recorded failure once a still renders successfully (or between tests). */
export function clearStillFailure(key?: string): void {
  if (key === undefined) failedStills.clear();
  else failedStills.delete(key);
}

function pruneLegacyStillCache(): void {
  if (legacyStillCachePruned || typeof caches === "undefined") return;
  legacyStillCachePruned = true;
  for (const name of LEGACY_STILL_CACHES) void caches.delete(name).catch(() => {});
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
export const ModelStill = memo(function ModelStill({
  url,
  version,
  deferCold = false,
  scrollRoot,
}: {
  url: string;
  version: string;
  /** When true, resolves warm memory/CacheStorage stills immediately and keeps already-displayed stills, while deferring cold GLB fetches/WebGL renders. */
  deferCold?: boolean;
  /** Optional scroll container passed to `IntersectionObserver` for real lookahead inside nested scrollers. */
  scrollRoot?: RefObject<Element | null>;
}) {
  const holder = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(holder, { root: scrollRoot, rootMargin: "160px", trackExit: true });
  const key = stillCacheKey(url, version);
  const memKey = `model:${key}`;
  const [loaded, setLoaded] = useState<{ memKey: string; src: string }>();
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const held = useHeldMemKey();

  useLayoutEffect(() => {
    if (!near) {
      held.release();
      setLoaded(undefined);
      return;
    }
    if (held.current === memKey && loadedRef.current?.memKey === memKey) return;

    const swapHeld = (nextKey: string, objectUrl: string) => {
      held.hold(nextKey);
      setLoaded({ memKey: nextKey, src: objectUrl });
    };

    const existing = acquireExistingMem(memKey);
    if (existing) {
      swapHeld(memKey, existing.objectUrl);
      return;
    }

    held.release();
    setLoaded(undefined);

    let cancelled = false;
    if (deferCold) {
      pruneLegacyStillCache();
      void readCachedBlob(STILL_CACHE, key).then((stored) => {
        if (cancelled || !stored) return;
        const acquired = acquireMem(memKey, stored);
        swapHeld(memKey, acquired.objectUrl);
      });
      return () => {
        cancelled = true;
      };
    }

    if (isStillFailureSuppressed(key)) return;

    const { promise, cancel } = requestStill(key, url);
    promise.then(
      (blob) => {
        if (cancelled) return;
        clearStillFailure(key);
        const acquired = acquireMem(memKey, blob);
        swapHeld(memKey, acquired.objectUrl);
      },
      (cause: unknown) => {
        if (cancelled || (cause instanceof DOMException && cause.name === "AbortError")) return;
        recordStillFailure(key, cause instanceof MissingModelError);
        console.error("3D still failed", cause);
      },
    );
    return () => {
      cancelled = true;
      cancel();
    };
  }, [url, key, memKey, near, deferCold, held]);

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

interface ModelFooterState {
  stats?: ModelStats;
  grid: boolean;
  wireframe: boolean;
  toggleGrid: () => void;
  toggleWireframe: () => void;
  resetCamera: () => void;
}

function isTopmostDialogTarget(element: HTMLElement | null): boolean {
  if (!element) return false;
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  if (dialogs.length === 0) return true;
  return dialogs[dialogs.length - 1]!.contains(element);
}

/**
 * Interactive 3D model stage (`url` from `fileUrl`; a .gltf's companion files resolve next to it).
 * Opens cleanly in rest pose across all surfaces, reuses its WebGLRenderer + PMREM environment across `url`
 * switches, and pauses rAF when hidden or offscreen.
 */
export function ModelView({
  url,
  label,
  visible: panelVisible = true,
  eager = false,
  globalShortcuts = false,
  posterVersion,
  footer,
}: {
  url: string;
  label: string;
  /** Whether the enclosing panel/tab is visible; false pauses rAF even when `eager` is true. */
  visible?: boolean;
  /** Start loading immediately without waiting for IntersectionObserver (for dialogs and open file views). */
  eager?: boolean;
  /** Listen on window for shortcuts while this viewer sits in the topmost modal dialog. */
  globalShortcuts?: boolean;
  /** Optional version token to keep the cached 3D still visible underneath while the live WebGL model loads. */
  posterVersion?: string;
  /** Optional footer rendered right beside `.model-view` using its live stats and inspection toggles. */
  footer?: (state: ModelFooterState) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const shown = useRef<ModelScene | undefined>(undefined);
  const scenePromise = useRef<Promise<ModelScene> | undefined>(undefined);
  const scrubInput = useRef<HTMLInputElement>(null);
  const timeOutput = useRef<HTMLOutputElement>(null);

  const near = useNearViewport(stage, { rootMargin: "100px", trackExit: true, enabled: !eager });
  const activeVisible = panelVisible && (eager || near);
  const [seen, setSeen] = useState(activeVisible);
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  const paused = !activeVisible || hidden;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const [state, setState] = useState<"waiting" | "loading" | "ready" | "failed">(() => (activeVisible ? "loading" : "waiting"));
  const [stats, setStats] = useState<ModelStats>();
  const [clips, setClips] = useState<ModelClipInfo[]>([]);
  const [clipIndex, setClipIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [grid, setGrid] = useState(false);
  const [wireframe, setWireframe] = useState(false);
  const gridRef = useRef(grid);
  gridRef.current = grid;
  const wireframeRef = useRef(wireframe);
  wireframeRef.current = wireframe;

  const toggleGrid = useCallback(() => setGrid((value) => !value), []);
  const toggleWireframe = useCallback(() => setWireframe((value) => !value), []);
  const resetCamera = useCallback(() => shown.current?.resetCamera(), []);

  const syncScrubberDom = useCallback((time: number, duration: number) => {
    const clamped = duration > 0 ? Math.max(0, Math.min(time, duration)) : 0;
    const percent = duration > 0 ? (clamped / duration) * 100 : 0;
    const input = scrubInput.current;
    if (input) {
      input.value = String(clamped);
      input.style.setProperty("--ui-slider-fill", `${percent}%`);
    }
    const output = timeOutput.current;
    if (output) {
      output.textContent = `${formatDuration(clamped)} / ${formatDuration(duration)}`;
    }
  }, []);

  const syncScrubberDomRef = useRef(syncScrubberDom);
  syncScrubberDomRef.current = syncScrubberDom;

  useEffect(() => {
    if (activeVisible && !seen) setSeen(true);
  }, [activeVisible, seen]);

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

  // Loads once visible; switching `url` replaces the mesh in place without tearing down the WebGL context.
  useEffect(() => {
    const element = canvas.current;
    if (!element || !seen) return;
    const controller = new AbortController();
    let active = true;
    setState("loading");
    setStats(undefined);
    setClips([]);
    setClipIndex(0);
    setPlaying(false);
    void (async () => {
      try {
        // Fetch bytes first when no WebGL context exists yet so a 404 never allocates a wasted renderer + PMREM.
        const ensureScene = async (): Promise<ModelScene> => {
          if (shown.current) return shown.current;
          if (!scenePromise.current) {
            const pending = import("./model-scene.ts")
              .then(({ createModelScene }) => {
                if (scenePromise.current !== pending) throw new DOMException("Aborted", "AbortError");
                const created = createModelScene(element, {
                  onTime: (time, duration) => syncScrubberDomRef.current(time, duration),
                });
                created.setGrid(gridRef.current);
                created.setWireframe(wireframeRef.current);
                created.setPaused(pausedRef.current);
                shown.current = created;
                return created;
              })
              .catch((cause) => {
                if (scenePromise.current === pending) scenePromise.current = undefined;
                throw cause;
              });
            scenePromise.current = pending;
          }
          return scenePromise.current;
        };
        const payload = await source(url, controller.signal);
        if (!active || controller.signal.aborted) return;
        const scene = await ensureScene();
        if (!active || controller.signal.aborted) return;
        const loaded = await scene.load(payload, controller.signal);
        if (!active || controller.signal.aborted) return;
        setStats(loaded);
        setClips(loaded.clips);
        setState("ready");
      } catch (cause) {
        if (!active || controller.signal.aborted || (cause instanceof DOMException && cause.name === "AbortError")) return;
        console.error("3D preview failed", cause);
        shown.current?.clear();
        setStats(undefined);
        setState("failed");
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [url, seen]);

  useEffect(() => shown.current?.setPaused(paused), [paused, state]);
  useEffect(() => shown.current?.setGrid(grid), [grid, state]);
  useEffect(() => shown.current?.setWireframe(wireframe), [wireframe, state]);
  useEffect(() => {
    if (state !== "ready") return;
    if (clips.length === 0) {
      shown.current?.setAnimation(-1, false);
      return;
    }
    shown.current?.setAnimation(clipIndex, playing);
  }, [playing, clipIndex, clips.length, state]);

  const activeClip = clips[clipIndex] ?? clips[0];
  const activeDuration = activeClip?.duration ?? 0;

  // Paint initial scrubber track + time readout imperatively so React re-renders never reset `--ui-slider-fill`.
  useLayoutEffect(() => {
    if (state === "ready" && activeClip) {
      syncScrubberDom(0, activeClip.duration);
    }
  }, [state, url, clipIndex, activeClip, syncScrubberDom]);

  const runShortcut = useCallback(
    (event: ModelShortcutEventLike, prevent: () => void) => {
      if (state !== "ready") return;
      const popoverOpen = typeof document !== "undefined" && Boolean(document.querySelector(FLOATING_OVERLAY_SELECTOR));
      const action = classifyModelShortcut(event, { hasClips: clips.length > 0, popoverOpen });
      if (!action) return;
      prevent();
      if (action === "togglePlay") setPlaying((value) => !value);
      else if (action === "reset") shown.current?.resetCamera();
      else if (action === "toggleGrid") setGrid((value) => !value);
      else if (action === "toggleWireframe") setWireframe((value) => !value);
      else if (action === "zoomIn") shown.current?.zoom("in");
      else if (action === "zoomOut") shown.current?.zoom("out");
    },
    [state, clips.length],
  );

  useEffect(() => {
    if (!globalShortcuts || state !== "ready") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostDialogTarget(root.current)) return;
      runShortcut(event, () => {
        event.preventDefault();
        event.stopPropagation();
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [globalShortcuts, state, runShortcut]);

  const handleLocalKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (globalShortcuts) return;
    runShortcut(event, () => {
      event.preventDefault();
      event.stopPropagation();
    });
  };

  return (
    <>
      <div ref={root} className="model-view nodrag nowheel" role="group" aria-label={label} onKeyDown={handleLocalKeyDown}>
        <div ref={stage} className="model-view-stage">
          {posterVersion && state !== "ready" && state !== "failed" && (
            <span className="model-view-poster" aria-hidden="true">
              <ModelStill url={url} version={posterVersion} />
            </span>
          )}
          <canvas
            ref={canvas}
            role="img"
            aria-label={label}
            tabIndex={0}
            onDoubleClick={state === "ready" ? resetCamera : undefined}
          />
          {state !== "ready" && (
            <span className={`model-view-state${state === "failed" ? " is-failed" : ""}`} role={state === "failed" ? "alert" : undefined}>
              {state === "failed" ? <TriangleAlert size="md" aria-hidden="true" /> : state === "loading" ? <Spinner size={20} /> : <Box size="lg" aria-hidden="true" />}
              {state === "failed" ? t("modelView.failed") : null}
            </span>
          )}
        </div>
        {state === "ready" && clips.length > 0 && (
          // A model with nothing to play is a still: it gets no animation controls.
          <div className="model-view-controls nodrag">
            <Button
              size="sm"
              icon={playing ? <Pause size="sm" /> : <Play size="sm" />}
              aria-pressed={playing}
              title={playing ? t("modelView.pauseShortcut") : t("modelView.playShortcut")}
              onClick={() => setPlaying((value) => !value)}
            >
              {playing ? t("modelView.pause") : t("modelView.play")}
            </Button>
            {activeDuration > 0 && (
              <span className="ui-slider model-view-scrub">
                <input
                  ref={scrubInput}
                  type="range"
                  aria-label={t("modelView.timeline")}
                  min={0}
                  max={activeDuration}
                  step={Math.max(activeDuration / 200, 0.01)}
                  defaultValue={0}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    syncScrubberDom(next, activeDuration);
                    shown.current?.seek(clipIndex, next);
                  }}
                />
                <output ref={timeOutput} className="ui-slider-value model-view-time" />
              </span>
            )}
            {clips.length > 1 && (
              <Select
                size="sm"
                label={t("modelView.clip")}
                value={String(clipIndex)}
                options={clips.map((entry) => ({
                  value: String(entry.index),
                  label: entry.name.trim() ? entry.name.replace(/_/g, " ") : t("modelView.clipNumber", { index: entry.index + 1 }),
                }))}
                onChange={(value) => {
                  const next = Number(value);
                  if (!Number.isInteger(next) || next < 0 || next >= clips.length) return;
                  setClipIndex(next);
                  setPlaying(true);
                }}
              />
            )}
          </div>
        )}
      </div>
      {footer?.({ stats, grid, wireframe, toggleGrid, toggleWireframe, resetCamera })}
    </>
  );
}

/** Shared camera & display inspection icons for ModelDialog and Code panel's ModelFileView. */
function ModelInspectActions({ stats, grid, wireframe, toggleGrid, toggleWireframe, resetCamera }: ModelFooterState) {
  const disabled = !stats;
  return (
    <>
      <IconButton label={t("modelView.gridShortcut")} active={grid} disabled={disabled} onClick={toggleGrid}>
        <GridLines size="md" />
      </IconButton>
      <IconButton label={t("modelView.wireframeShortcut")} active={wireframe} disabled={disabled} onClick={toggleWireframe}>
        <Wireframe size="md" />
      </IconButton>
      <IconButton label={t("modelView.resetShortcut")} disabled={disabled} onClick={resetCamera}>
        <RotateCcw size="md" />
      </IconButton>
    </>
  );
}

/** Code-panel 3D file viewer: matches VideoFileView with stage + metadata & inspection footer. */
export function ModelFileView({ url, label, path, visible = true }: { url: string; label: string; path: string; visible?: boolean }) {
  return (
    <div className="model-file-viewer">
      <ModelView
        url={url}
        label={label}
        visible={visible}
        eager
        footer={(bar) => (
          <div className="image-viewer-footer">
            <span className="image-viewer-size">{formatModelMeta(path, bar.stats)}</span>
            <ModelInspectActions {...bar} />
          </div>
        )}
      />
    </div>
  );
}

/** A model opened from the assets, files, or canvas: full inspection viewer with metadata, tools, and `details` under it. */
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
    <Dialog open onClose={() => !busy && onClose()} size="lg" title={name} nav={!busy ? nav : undefined} className="image-viewer-dialog model-dialog" backdropClassName="ui-backdrop-viewer">
      <div className="image-viewer">
        <ModelView
          url={url}
          label={name}
          eager
          globalShortcuts
          footer={(bar) => (
            <>
              {error && (
                <p className="image-viewer-error" role="alert">
                  {error}
                </p>
              )}
              <div className="image-viewer-footer">
                <span className="image-viewer-size">{formatModelMeta(path ?? name, bar.stats)}</span>
                <ModelInspectActions {...bar} />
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
            </>
          )}
        />
        {details}
      </div>
    </Dialog>
  );
}
