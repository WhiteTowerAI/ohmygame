// three.js for ModelView and ModelStill, in a chunk of its own so pages without a model don't load it.
// Interactive viewers reuse one WebGLRenderer + PMREM environment across model switches, guard against
// re-entrant OrbitControls "change" rAF storms, and adapt DPR under load; tile stills share one offscreen
// WebGLRenderer serialized through an abortable queue that yields between models.
import {
  AnimationMixer,
  Box3,
  GridHelper,
  LoadingManager,
  NeutralToneMapping,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Sphere,
  Vector3,
  WebGLRenderer,
  type AnimationAction,
  type AnimationClip,
  type Material,
  type Object3D,
  type Texture,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { createSemaphore, encodeCanvasBlob, imageBitmapResizeOptions, inspectImageHeader } from "../media-thumbnails.ts";

/** How a .gltf's own files (buffers, textures) are fetched: `relative` is a path like "textures/wood.png". */
export type Resolve = (relative: string) => string;

export interface ModelPayload {
  bytes: ArrayBuffer;
  folder: string;
  resolve: Resolve;
}

export interface ModelClipInfo {
  index: number;
  name: string;
  duration: number;
}

export interface ModelStats {
  triangles: number;
  vertices: number;
  meshes: number;
  clips: ModelClipInfo[];
}

export interface ModelFraming {
  fov: number;
  near: number;
  far: number;
  target: Vector3;
  radius: number;
  distance: number;
  position: Vector3;
}

export interface ModelSceneOptions {
  /** Called during animation playback, seek, and clip switches with current time and clip duration in seconds. */
  onTime?: (time: number, duration: number) => void;
}

export interface ModelScene {
  load(payload: ModelPayload, signal?: AbortSignal): Promise<ModelStats>;
  clear(): void;
  setAnimation(clipIndex: number, playing: boolean): void;
  seek(clipIndex: number, seconds: number): void;
  resetCamera(): void;
  zoom(direction: "in" | "out"): void;
  setGrid(on: boolean): void;
  setWireframe(on: boolean): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}

export interface FrameScheduler {
  wake(): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}

export interface FrameSchedulerOptions {
  /** Renders one frame; returns true to keep scheduling the next animation frame. */
  onFrame(deltaSeconds: number): boolean;
  requestFrame?: (cb: (now: number) => void) => number;
  cancelFrame?: (id: number) => void;
  now?: () => number;
}

/**
 * Single-flight animation frame scheduler: guarantees at most one pending rAF callback even when `onFrame`
 * triggers synchronous re-entrant `wake()` calls (such as OrbitControls dispatching `"change"` inside `update()`).
 */
export function createFrameScheduler({
  onFrame,
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
  now = () => performance.now(),
}: FrameSchedulerOptions): FrameScheduler {
  let frame = 0;
  let paused = false;
  let disposed = false;
  let drawing = false;
  let lastTime = 0;

  const schedule = (fromIdle: boolean) => {
    if (disposed || paused || frame) return;
    if (fromIdle) lastTime = now();
    frame = requestFrame(draw);
  };

  const draw = (timestamp: number) => {
    frame = 0;
    if (disposed || paused) return;
    drawing = true;
    let keepGoing = false;
    try {
      const current = Number.isFinite(timestamp) ? timestamp : now();
      const delta = lastTime ? Math.max(0, Math.min((current - lastTime) / 1000, 0.1)) : 0;
      lastTime = current;
      keepGoing = onFrame(delta);
    } finally {
      drawing = false;
    }
    if (keepGoing && !paused && !disposed) {
      schedule(false);
    } else {
      lastTime = 0;
    }
  };

  return {
    wake() {
      if (drawing || disposed || paused) return;
      schedule(true);
    },
    setPaused(next) {
      if (disposed || paused === next) return;
      paused = next;
      if (paused) {
        if (frame) {
          cancelFrame(frame);
          frame = 0;
        }
        lastTime = 0;
      } else {
        schedule(true);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      paused = true;
      if (frame) {
        cancelFrame(frame);
        frame = 0;
      }
      lastTime = 0;
    },
  };
}

const BASE = "omg-model:/";
const STILL_IDLE_DISPOSE_MS = 30_000;
const STILL_MAX_TEXTURE_SIZE = 512;
const DPR_SETTLE_MS = 120;
const SLOW_FRAME_MS = 12;
const SPIKE_FRAME_MS = 20;
const DEFAULT_FOV = 35;
const CAMERA_DIRECTION = new Vector3(0.45, 0.3, 1).normalize();
const parseSemaphore = createSemaphore(2);
const stillSemaphore = createSemaphore(1);

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

/** Yields one paint + macrotask turn so batch thumbnailing never freezes scrolling or clicks. */
function yieldToFrame(): Promise<void> {
  if (typeof document !== "undefined" && document.hidden) {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** `a/b/../c` → `a/c`; undefined when it leaves the project. */
function clean(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

export interface ParseModelOptions {
  /** Caps decoded texture dimensions during offscreen still rendering so 2K/4K PBR maps aren't uploaded full-size for 320px thumbnails. */
  maxTextureSize?: number;
}

/** Parses a GLB/GLTF payload under the 2-concurrent parse semaphore. */
export async function parseModel(
  bytes: ArrayBuffer,
  folder: string,
  resolve: Resolve,
  signal?: AbortSignal,
  options?: ParseModelOptions,
) {
  return parseSemaphore.run(() => {
    if (signal?.aborted) throw abortError();
    const manager = new LoadingManager();
    manager.setURLModifier((url) => {
      if (!url.startsWith(BASE)) return url;
      const path = clean(decodeURIComponent(url.slice(BASE.length)));
      return path === undefined ? "about:blank" : resolve(path);
    });
    const loader = new GLTFLoader(manager);
    loader.setMeshoptDecoder(MeshoptDecoder);
    const maxTextureSize = options?.maxTextureSize;
    if (maxTextureSize && maxTextureSize > 0 && typeof createImageBitmap === "function") {
      loader.register((parser) => {
        const textureLoader = parser.textureLoader as {
          isImageBitmapLoader?: boolean;
          path?: string;
          load?: (
            url: string,
            onLoad?: (bitmap: ImageBitmap) => void,
            onProgress?: (event: ProgressEvent) => void,
            onError?: (err: unknown) => void,
          ) => unknown;
        };
        if (textureLoader?.isImageBitmapLoader && typeof textureLoader.load === "function") {
          const originalLoad = textureLoader.load.bind(textureLoader);
          textureLoader.load = (url, onLoad, onProgress, onError) => {
            const fullUrl = textureLoader.path ? `${textureLoader.path}${url}` : url;
            const resolvedUrl = manager.resolveURL(fullUrl);
            // GLTFLoader creates `blob:` object URLs for embedded bufferViews and only revokes them on success.
            const isEmbeddedBlobUrl = resolvedUrl.startsWith("blob:");
            const fail = (cause: unknown) => {
              if (isEmbeddedBlobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
                URL.revokeObjectURL(resolvedUrl);
              }
              onError?.(cause);
            };
            manager.itemStart(resolvedUrl);
            void (async () => {
              try {
                const response = await fetch(resolvedUrl, { signal });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const blob = await response.blob();
                const header = await inspectImageHeader(blob);
                const resizeOptions = imageBitmapResizeOptions(header, maxTextureSize);
                const bitmap = await createImageBitmap(blob, {
                  premultiplyAlpha: "none",
                  colorSpaceConversion: "none",
                  ...resizeOptions,
                });
                if (signal?.aborted) {
                  bitmap.close();
                  throw abortError();
                }
                onLoad?.(bitmap);
              } catch (cause) {
                if (signal?.aborted) {
                  fail(cause);
                } else {
                  // Fall back to Three.js's built-in loader if header/resize decoding fails on an unusual image format.
                  originalLoad(url, onLoad, onProgress, fail);
                }
              } finally {
                manager.itemEnd(resolvedUrl);
              }
            })();
            return undefined;
          };
        }
        return { name: "OMG_still_texture_downscale" };
      });
    }
    return loader.parseAsync(bytes, `${BASE}${folder ? `${folder}/` : ""}`);
  }, signal);
}

/** Computes mesh/triangle/vertex totals and indexed animation clip metadata for a parsed glTF scene. */
export function computeModelStats(model: Object3D, clips: readonly AnimationClip[]): ModelStats {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  model.traverse((thing) => {
    const mesh = thing as {
      isMesh?: boolean;
      geometry?: {
        attributes?: { position?: { count?: number } };
        index?: { count?: number } | null;
      };
    };
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes += 1;
    const posCount = mesh.geometry.attributes?.position?.count ?? 0;
    vertices += posCount;
    const indexCount = mesh.geometry.index?.count ?? 0;
    triangles += indexCount > 0 ? Math.floor(indexCount / 3) : Math.floor(posCount / 3);
  });
  return {
    triangles,
    vertices,
    meshes,
    clips: clips.map((clip, index) => ({
      index,
      name: clip.name,
      duration: Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration : 0,
    })),
  };
}

/** Computes camera distance fitting a sphere of `radius` inside both vertical and horizontal FOV. */
function distanceForAspect(radius: number, fov: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const vFov = (fov * Math.PI) / 180;
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * safeAspect);
  const halfAngle = Math.max(Math.min(vFov, hFov) / 2, 0.05);
  return (radius / Math.sin(halfAngle)) * 1.15;
}

/**
 * Centers `model` on the floor (`y = 0`) and returns framing parameters slightly above and to the side.
 * Updates world matrices before computing bounds so `SkinnedMesh` sibling bones resolve accurately,
 * falls back safely on empty scenes, and accounts for narrow viewports via horizontal FOV.
 */
export function frameModel(model: Object3D, aspect = 1): ModelFraming {
  model.updateMatrixWorld(true);
  const box = new Box3().setFromObject(model);
  let radius = 1;
  let target = new Vector3(0, 0, 0);
  if (box.isEmpty()) {
    model.position.set(0, 0, 0);
  } else {
    const middle = box.getCenter(new Vector3());
    model.position.set(-middle.x, -box.min.y, -middle.z);
    model.updateMatrixWorld(true);
    const sphereRadius = box.getBoundingSphere(new Sphere()).radius;
    radius = Number.isFinite(sphereRadius) && sphereRadius > 0 ? sphereRadius : 1;
    target = new Vector3(0, (box.max.y - box.min.y) / 2, 0);
  }
  const fov = DEFAULT_FOV;
  const distance = distanceForAspect(radius, fov, aspect);
  const near = Math.max(radius / 200, 1e-5);
  const far = Math.max(radius * 100, near * 1000);
  const position = target.clone().addScaledVector(CAMERA_DIRECTION, distance);
  return { fov, near, far, target, radius, distance, position };
}

/** Prevents animated skinned meshes from being frustum-culled against their bind-pose bounding sphere. */
function prepareModel(model: Object3D): void {
  model.traverse((thing) => {
    if ((thing as { isSkinnedMesh?: boolean }).isSkinnedMesh) {
      thing.frustumCulled = false;
    }
  });
}

/** Releases all geometries, materials, textures, ImageBitmaps, and skinned-mesh skeletons owned by `model`. */
export function disposeModel(model: Object3D): void {
  const textures = new Set<{ dispose(): void; image?: unknown; source?: { data?: unknown } }>();
  const bitmaps = new Set<{ close(): void }>();
  const collectBitmap = (candidate: unknown) => {
    if (candidate && typeof candidate === "object" && "close" in candidate && typeof (candidate as { close?: unknown }).close === "function") {
      bitmaps.add(candidate as { close(): void });
    }
  };
  model.traverse((thing) => {
    const mesh = thing as {
      geometry?: { dispose(): void };
      material?: unknown;
      skeleton?: { dispose?: () => void };
    };
    mesh.skeleton?.dispose?.();
    mesh.geometry?.dispose();
    for (const material of [mesh.material].flat() as ({ dispose(): void; [key: string]: unknown } | undefined)[]) {
      if (!material) continue;
      for (const value of Object.values(material)) {
        if (value && typeof value === "object" && "isTexture" in value) {
          const tex = value as unknown as { dispose(): void; image?: unknown; source?: { data?: unknown } };
          textures.add(tex);
          collectBitmap(tex.image);
          collectBitmap(tex.source?.data);
        }
      }
      material.dispose();
    }
  });
  for (const texture of textures) texture.dispose();
  // Three.js `Texture.dispose()` frees GPU handles only and does not close GLTFLoader's ImageBitmaps.
  for (const bitmap of bitmaps) {
    try {
      bitmap.close();
    } catch {
      // Already closed.
    }
  }
}

function buildEnvironment(renderer: WebGLRenderer): Texture {
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const texture = pmrem.fromScene(room, 0.04).texture;
  room.dispose();
  pmrem.dispose();
  return texture;
}

function createFloorGrid(radius: number): GridHelper {
  const size = Math.max(Math.ceil(radius * 3.5), 2);
  const grid = new GridHelper(size, 14, 0x8a8f98, 0x6b7280);
  for (const material of [grid.material].flat()) {
    material.transparent = true;
    material.opacity = 0.28;
    material.depthWrite = false;
  }
  grid.position.y = 0;
  return grid;
}

// --- Shared offscreen WebGLRenderer + PMREM environment for 3D stills ---

interface StillHost {
  canvas: HTMLCanvasElement;
  copyCanvas: HTMLCanvasElement;
  copyCtx: CanvasRenderingContext2D;
  renderer: WebGLRenderer;
  envTexture: Texture;
  scene: Scene;
  camera: PerspectiveCamera;
  size: number;
  onContextLost: (event: Event) => void;
}

let stillHost: StillHost | undefined;
let stillIdleTimer: ReturnType<typeof setTimeout> | undefined;

function disposeStillHost(): void {
  if (stillIdleTimer !== undefined) {
    clearTimeout(stillIdleTimer);
    stillIdleTimer = undefined;
  }
  const host = stillHost;
  if (!host) return;
  stillHost = undefined;
  host.canvas.removeEventListener("webglcontextlost", host.onContextLost);
  host.scene.environment = null;
  host.envTexture.dispose();
  host.renderer.dispose();
  host.renderer.forceContextLoss();
  host.canvas.width = 0;
  host.canvas.height = 0;
  host.copyCanvas.width = 0;
  host.copyCanvas.height = 0;
}

function scheduleStillIdleDispose(): void {
  if (stillIdleTimer !== undefined) clearTimeout(stillIdleTimer);
  stillIdleTimer = setTimeout(() => {
    stillIdleTimer = undefined;
    disposeStillHost();
  }, STILL_IDLE_DISPOSE_MS);
}

function ensureStillHost(size: number): StillHost {
  if (stillIdleTimer !== undefined) {
    clearTimeout(stillIdleTimer);
    stillIdleTimer = undefined;
  }
  if (!stillHost) {
    const canvas = document.createElement("canvas");
    const copyCanvas = document.createElement("canvas");
    const copyCtx = copyCanvas.getContext("2d");
    if (!copyCtx) throw new Error("2D canvas unavailable");
    const onContextLost = (event: Event) => {
      event.preventDefault();
      if (stillHost?.canvas === canvas) disposeStillHost();
    };
    canvas.addEventListener("webglcontextlost", onContextLost);
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false, powerPreference: "low-power" });
    renderer.setPixelRatio(1);
    renderer.toneMapping = NeutralToneMapping;
    renderer.toneMappingExposure = 1;
    const envTexture = buildEnvironment(renderer);
    const scene = new Scene();
    scene.environment = envTexture;
    const camera = new PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 100);
    stillHost = { canvas, copyCanvas, copyCtx, renderer, envTexture, scene, camera, size: 0, onContextLost };
  }
  if (stillHost.size !== size) {
    stillHost.renderer.setSize(size, size, false);
    stillHost.copyCanvas.width = size;
    stillHost.copyCanvas.height = size;
    stillHost.size = size;
  }
  return stillHost;
}

/**
 * Fetches, parses, and renders one 3D still (`size` px square WebP or PNG fallback) inside a single-slot
 * abortable queue so at most one `.glb` payload sits in memory at a time, yielding a frame between models.
 */
export function renderModelStill(fetchSource: (signal: AbortSignal) => Promise<ModelPayload>, size: number, signal: AbortSignal): Promise<Blob> {
  return stillSemaphore.run(async () => {
    if (signal.aborted) throw abortError();
    const { bytes, folder, resolve } = await fetchSource(signal);
    if (signal.aborted) throw abortError();
    const gltf = await parseModel(bytes, folder, resolve, signal, { maxTextureSize: STILL_MAX_TEXTURE_SIZE });
    const model: Object3D = gltf.scene;
    let host: StillHost | undefined;
    try {
      if (signal.aborted) throw abortError();
      prepareModel(model);
      host = ensureStillHost(size);
      const framing = frameModel(model, 1);
      host.camera.fov = framing.fov;
      host.camera.aspect = 1;
      host.camera.near = framing.near;
      host.camera.far = framing.far;
      host.camera.position.copy(framing.position);
      host.camera.lookAt(framing.target);
      host.camera.updateProjectionMatrix();
      host.scene.add(model);
      host.renderer.clear();
      host.renderer.render(host.scene, host.camera);
      // Copy synchronously into 2D canvas so WebGL doesn't need preserveDrawingBuffer: true.
      host.copyCtx.clearRect(0, 0, size, size);
      host.copyCtx.drawImage(host.canvas, 0, 0, size, size);
    } finally {
      host?.scene.remove(model);
      disposeModel(model);
      if (host) {
        host.renderer.renderLists.dispose();
        scheduleStillIdleDispose();
      }
    }
    if (signal.aborted) throw abortError();
    try {
      return await encodeCanvasBlob(host.copyCanvas, true, 0.85);
    } finally {
      await yieldToFrame();
    }
  }, signal);
}

/**
 * Creates a reusable interactive WebGL viewer bound to `canvas` (one WebGLRenderer + precomputed RoomEnvironment
 * PMREM shared across `load()` calls), with single-flight rAF scheduling, pan/zoom/reset controls, and adaptive DPR.
 */
export function createModelScene(canvas: HTMLCanvasElement, options: ModelSceneOptions = {}): ModelScene {
  const maxDpr = () => Math.min(typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1, 2);
  let currentDpr = maxDpr();
  let viewWidth = 0;
  let viewHeight = 0;

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false });
  renderer.setPixelRatio(currentDpr);
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  const scene = new Scene();
  let envTexture = buildEnvironment(renderer);
  scene.environment = envTexture;

  const camera = new PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.enablePan = true;
  controls.screenSpacePanning = true;
  controls.zoomToCursor = true;
  controls.cursorStyle = "grab";

  let currentModel: Object3D | undefined;
  let currentFraming: ModelFraming | undefined;
  let gridHelper: GridHelper | undefined;
  let gridEnabled = false;
  let wireframeEnabled = false;
  const originalWireframes = new WeakMap<Material, boolean>();
  let animations: AnimationClip[] = [];
  let mixer: AnimationMixer | undefined;
  let action: AnimationAction | undefined;
  let activeClipIndex = -1;
  let moving = false;
  let externalPaused = false;
  let contextLost = false;
  let disposed = false;
  let loadToken = 0;
  let slowFrames = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelSettle = () => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
  };

  const applySize = (dpr: number) => {
    if (!viewWidth || !viewHeight) return;
    renderer.setPixelRatio(dpr);
    renderer.setSize(viewWidth, viewHeight, false);
  };

  const currentAspect = () => (viewWidth > 0 && viewHeight > 0 ? viewWidth / viewHeight : 1);

  const notifyTime = (explicitTime?: number, explicitDuration?: number) => {
    if (!options.onTime) return;
    const clip = activeClipIndex >= 0 ? animations[activeClipIndex] : undefined;
    const duration = explicitDuration ?? (clip && Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration : 0);
    const time = explicitTime ?? (action ? (duration > 0 ? ((action.time % duration) + duration) % duration : 0) : 0);
    options.onTime(time, duration);
  };

  const applyWireframe = (model: Object3D, enabled: boolean) => {
    model.traverse((thing) => {
      const mesh = thing as { material?: Material | Material[] };
      if (!mesh.material) return;
      for (const material of [mesh.material].flat()) {
        if (!material || !("wireframe" in material)) continue;
        const wireMat = material as Material & { wireframe: boolean };
        if (!originalWireframes.has(material)) originalWireframes.set(material, Boolean(wireMat.wireframe));
        wireMat.wireframe = enabled ? true : (originalWireframes.get(material) ?? false);
      }
    });
  };

  const disposeGrid = () => {
    if (!gridHelper) return;
    scene.remove(gridHelper);
    gridHelper.geometry.dispose();
    for (const material of [gridHelper.material].flat()) material.dispose();
    gridHelper = undefined;
  };

  const syncGrid = () => {
    disposeGrid();
    if (!gridEnabled || !currentFraming) return;
    gridHelper = createFloorGrid(currentFraming.radius);
    scene.add(gridHelper);
  };

  const applyCameraFraming = (framing: ModelFraming) => {
    const aspect = currentAspect();
    const distance = distanceForAspect(framing.radius, framing.fov, aspect);
    const position = framing.target.clone().addScaledVector(CAMERA_DIRECTION, distance);
    camera.fov = framing.fov;
    camera.near = framing.near;
    camera.far = framing.far;
    camera.aspect = aspect;
    camera.position.copy(position);
    camera.updateProjectionMatrix();
    controls.target.copy(framing.target);
    controls.cursor.copy(framing.target);
    controls.maxTargetRadius = Math.max(framing.radius * 3, 1);
    controls.minDistance = distance / 12;
    controls.maxDistance = distance * 6;
    // Clear residual damping momentum cleanly so model switches and camera resets land dead still.
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    controls.saveState();
  };

  const scheduler = createFrameScheduler({
    onFrame(delta) {
      if (contextLost) return false;
      if (!currentModel) {
        renderer.clear();
        return false;
      }
      const playing = Boolean(action && !action.paused);
      if (playing && mixer) {
        mixer.update(delta);
        notifyTime();
      }
      const settling = controls.update();
      const active = Boolean(playing || moving || settling);
      const renderStart = performance.now();
      renderer.render(scene, camera);
      const renderMs = performance.now() - renderStart;

      if (active) {
        cancelSettle();
        if (renderMs > SLOW_FRAME_MS) slowFrames += 1;
        else slowFrames = 0;
        if ((slowFrames >= 2 || renderMs > SPIKE_FRAME_MS) && currentDpr > 1) {
          currentDpr = 1;
          slowFrames = 0;
          applySize(currentDpr);
        }
      } else {
        slowFrames = 0;
        const targetDpr = maxDpr();
        if (currentDpr < targetDpr && settleTimer === undefined) {
          settleTimer = setTimeout(() => {
            settleTimer = undefined;
            if (disposed || contextLost) return;
            currentDpr = maxDpr();
            applySize(currentDpr);
            scheduler.wake();
          }, DPR_SETTLE_MS);
        }
      }
      return active;
    },
  });

  const syncSchedulerPause = () => {
    scheduler.setPaused(externalPaused || contextLost);
  };

  const wake = () => {
    if (contextLost) return;
    cancelSettle();
    scheduler.wake();
  };

  const onContextLost = (event: Event) => {
    event.preventDefault();
    contextLost = true;
    moving = false;
    cancelSettle();
    syncSchedulerPause();
  };

  const onContextRestored = () => {
    if (disposed) return;
    scene.environment = null;
    envTexture.dispose();
    envTexture = buildEnvironment(renderer);
    scene.environment = envTexture;
    contextLost = false;
    currentDpr = maxDpr();
    applySize(currentDpr);
    syncSchedulerPause();
    wake();
  };

  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);

  controls.addEventListener("start", () => {
    moving = true;
    wake();
  });
  controls.addEventListener("end", () => {
    moving = false;
  });
  controls.addEventListener("change", wake);

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    viewWidth = width;
    viewHeight = height;
    currentDpr = Math.min(currentDpr, maxDpr());
    applySize(currentDpr);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    wake();
  };
  const watcher = new ResizeObserver(resize);
  watcher.observe(canvas);
  resize();

  const clearModel = (clearFrame = true) => {
    cancelSettle();
    moving = false;
    action = undefined;
    activeClipIndex = -1;
    animations = [];
    currentFraming = undefined;
    disposeGrid();
    if (mixer) {
      mixer.stopAllAction();
      mixer = undefined;
    }
    if (currentModel) {
      scene.remove(currentModel);
      disposeModel(currentModel);
      currentModel = undefined;
      renderer.renderLists.dispose();
    }
    if (clearFrame && !contextLost) renderer.clear();
  };

  return {
    async load(payload, signal) {
      const token = ++loadToken;
      const gltf = await parseModel(payload.bytes, payload.folder, payload.resolve, signal);
      const model: Object3D = gltf.scene;
      if (disposed || signal?.aborted || token !== loadToken) {
        disposeModel(model);
        throw abortError();
      }
      clearModel(false);
      prepareModel(model);
      const framing = frameModel(model, currentAspect());
      const stats = computeModelStats(model, gltf.animations);
      currentModel = model;
      currentFraming = framing;
      animations = gltf.animations;
      mixer = new AnimationMixer(model);
      if (wireframeEnabled) applyWireframe(model, true);
      scene.add(model);
      syncGrid();
      applyCameraFraming(framing);

      currentDpr = maxDpr();
      slowFrames = 0;
      applySize(currentDpr);
      notifyTime(0, stats.clips[0]?.duration ?? 0);
      wake();
      return stats;
    },
    clear() {
      loadToken += 1;
      clearModel();
    },
    setAnimation(clipIndex, playing) {
      if (!mixer) return;
      if (clipIndex < 0 || clipIndex >= animations.length) {
        mixer.stopAllAction();
        action = undefined;
        activeClipIndex = -1;
        notifyTime(0, 0);
        wake();
        return;
      }
      const clip = animations[clipIndex]!;
      if (activeClipIndex !== clipIndex || !action) {
        // Stay on the model's natural bind/rest pose on initial load until the user plays or scrubs.
        if (!playing && activeClipIndex === -1) {
          notifyTime(0, clip.duration || 0);
          return;
        }
        mixer.stopAllAction();
        activeClipIndex = clipIndex;
        action = mixer.clipAction(clip);
        action.reset().play();
        action.paused = !playing;
        mixer.update(0);
      } else {
        // True pause/resume: freeze or continue at the exact current frame without snapping to bind pose.
        action.paused = !playing;
      }
      notifyTime();
      wake();
    },
    seek(clipIndex, seconds) {
      if (!mixer || clipIndex < 0 || clipIndex >= animations.length) return;
      const clip = animations[clipIndex]!;
      const wasPlaying = Boolean(action && !action.paused);
      if (activeClipIndex !== clipIndex || !action) {
        mixer.stopAllAction();
        activeClipIndex = clipIndex;
        action = mixer.clipAction(clip);
        action.reset().play();
        action.paused = !wasPlaying;
      }
      const duration = Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration : 0;
      const targetTime = duration > 0 ? Math.max(0, Math.min(seconds, duration)) : 0;
      // Keep an exact end-of-clip seek just inside LoopRepeat so mixer.update(0) renders the final pose instead of wrapping to 0.
      action.time = duration > 0 && targetTime >= duration ? Math.max(0, duration - 1e-4) : targetTime;
      mixer.update(0);
      notifyTime(targetTime, duration);
      wake();
    },
    resetCamera() {
      if (!currentFraming) return;
      applyCameraFraming(currentFraming);
      wake();
    },
    zoom(direction) {
      if (!currentModel) return;
      if (direction === "in") controls.dollyIn(0.82);
      else controls.dollyOut(0.82);
      wake();
    },
    setGrid(on) {
      if (gridEnabled === on) return;
      gridEnabled = on;
      syncGrid();
      wake();
    },
    setWireframe(on) {
      if (wireframeEnabled === on) return;
      wireframeEnabled = on;
      if (currentModel) applyWireframe(currentModel, on);
      wake();
    },
    setPaused(next) {
      externalPaused = next;
      if (next) cancelSettle();
      syncSchedulerPause();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loadToken += 1;
      cancelSettle();
      scheduler.dispose();
      watcher.disconnect();
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      controls.dispose();
      clearModel(false);
      scene.environment = null;
      envTexture.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
