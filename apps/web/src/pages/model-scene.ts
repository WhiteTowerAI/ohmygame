// three.js for ModelView and ModelStill, in a chunk of its own so pages without a model don't load it.
// Interactive viewers reuse one WebGLRenderer + PMREM environment across model switches, guard against
// re-entrant OrbitControls "change" rAF storms, and adapt DPR under load; tile stills share one offscreen
// WebGLRenderer serialized through an abortable queue that yields between models.
import { AnimationMixer, Box3, LoadingManager, PerspectiveCamera, PMREMGenerator, Scene, Sphere, type AnimationAction, type AnimationClip, type Object3D, type Texture, Vector3, WebGLRenderer } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { createSemaphore, encodeCanvasBlob } from "../media-thumbnails.ts";

/** How a .gltf's own files (buffers, textures) are fetched: `relative` is a path like "textures/wood.png". */
export type Resolve = (relative: string) => string;

export interface ModelPayload {
  bytes: ArrayBuffer;
  folder: string;
  resolve: Resolve;
}

export interface ModelScene {
  load(payload: ModelPayload, signal?: AbortSignal): Promise<{ clips: string[] }>;
  clear(): void;
  play(clip: string | undefined): void;
  setInteractive(on: boolean): void;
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
const DPR_SETTLE_MS = 120;
const SLOW_FRAME_MS = 12;
const SPIKE_FRAME_MS = 20;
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

/** Parses a GLB/GLTF payload under the 2-concurrent parse semaphore. */
export async function parseModel(bytes: ArrayBuffer, folder: string, resolve: Resolve, signal?: AbortSignal) {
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
    return loader.parseAsync(bytes, `${BASE}${folder ? `${folder}/` : ""}`);
  }, signal);
}

/** Centers `model` on the floor and returns framing parameters slightly above and to the side. */
function frameModel(model: Object3D) {
  const box = new Box3().setFromObject(model);
  const middle = box.getCenter(new Vector3());
  model.position.set(-middle.x, -box.min.y, -middle.z);
  const radius = box.getBoundingSphere(new Sphere()).radius || 1;
  const fov = 35;
  const target = new Vector3(0, (box.max.y - box.min.y) / 2, 0);
  const distance = (radius / Math.sin((fov * Math.PI) / 360)) * 1.15;
  const position = target.clone().add(new Vector3(0.45, 0.3, 1).normalize().multiplyScalar(distance));
  return { fov, near: radius / 100, far: radius * 100, target, distance, position };
}

/** Releases all geometries, materials, and material textures owned by `model`. */
function disposeModel(model: Object3D): void {
  model.traverse((thing) => {
    const mesh = thing as { geometry?: { dispose(): void }; material?: unknown };
    mesh.geometry?.dispose();
    for (const material of [mesh.material].flat() as ({ dispose(): void; [key: string]: unknown } | undefined)[]) {
      if (!material) continue;
      for (const value of Object.values(material)) {
        if (value && typeof value === "object" && "isTexture" in value) (value as unknown as { dispose(): void }).dispose();
      }
      material.dispose();
    }
  });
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
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    const envTexture = pmrem.fromScene(room, 0.04).texture;
    room.dispose();
    pmrem.dispose();
    const scene = new Scene();
    scene.environment = envTexture;
    const camera = new PerspectiveCamera(35, 1, 0.01, 100);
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
    const gltf = await parseModel(bytes, folder, resolve, signal);
    const model: Object3D = gltf.scene;
    if (signal.aborted) {
      disposeModel(model);
      throw abortError();
    }
    const host = ensureStillHost(size);
    const framing = frameModel(model);
    host.camera.fov = framing.fov;
    host.camera.aspect = 1;
    host.camera.near = framing.near;
    host.camera.far = framing.far;
    host.camera.position.copy(framing.position);
    host.camera.lookAt(framing.target);
    host.camera.updateProjectionMatrix();
    host.scene.add(model);
    try {
      host.renderer.clear();
      host.renderer.render(host.scene, host.camera);
      // Copy synchronously into 2D canvas so WebGL doesn't need preserveDrawingBuffer: true.
      host.copyCtx.clearRect(0, 0, size, size);
      host.copyCtx.drawImage(host.canvas, 0, 0, size, size);
    } finally {
      host.scene.remove(model);
      disposeModel(model);
      host.renderer.renderLists.dispose();
      scheduleStillIdleDispose();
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
 * PMREM shared across `load()` calls), with single-flight rAF scheduling and adaptive DPR under load.
 */
export function createModelScene(canvas: HTMLCanvasElement, interactive: boolean): ModelScene {
  const maxDpr = () => Math.min(typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1, 2);
  let currentDpr = maxDpr();
  let viewWidth = 0;
  let viewHeight = 0;

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false });
  renderer.setPixelRatio(currentDpr);
  const scene = new Scene();
  const environment = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const envTexture = environment.fromScene(room, 0.04).texture;
  room.dispose();
  environment.dispose();
  scene.environment = envTexture;

  const camera = new PerspectiveCamera(35, 1, 0.01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.enabled = interactive;

  let currentModel: Object3D | undefined;
  let animations: AnimationClip[] = [];
  let mixer: AnimationMixer | undefined;
  let action: AnimationAction | undefined;
  let moving = false;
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

  const onContextLost = (event: Event) => {
    event.preventDefault();
  };
  canvas.addEventListener("webglcontextlost", onContextLost);

  const scheduler = createFrameScheduler({
    onFrame(delta) {
      if (!currentModel) {
        renderer.clear();
        return false;
      }
      if (action && mixer) mixer.update(delta);
      const settling = controls.update();
      const active = Boolean(action || moving || settling);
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
            if (disposed) return;
            currentDpr = maxDpr();
            applySize(currentDpr);
            scheduler.wake();
          }, DPR_SETTLE_MS);
        }
      }
      return active;
    },
  });

  const wake = () => {
    cancelSettle();
    scheduler.wake();
  };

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
    action = undefined;
    animations = [];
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
    if (clearFrame) renderer.clear();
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
      const framing = frameModel(model);
      currentModel = model;
      animations = gltf.animations;
      mixer = new AnimationMixer(model);
      scene.add(model);
      camera.fov = framing.fov;
      camera.near = framing.near;
      camera.far = framing.far;
      camera.position.copy(framing.position);
      camera.aspect = viewWidth && viewHeight ? viewWidth / viewHeight : 1;
      camera.updateProjectionMatrix();
      controls.target.copy(framing.target);
      controls.minDistance = framing.distance / 6;
      controls.maxDistance = framing.distance * 4;
      controls.update();

      currentDpr = maxDpr();
      slowFrames = 0;
      applySize(currentDpr);
      wake();
      return { clips: animations.map((clip) => clip.name) };
    },
    clear() {
      loadToken += 1;
      clearModel();
    },
    play(name) {
      if (!mixer) return;
      mixer.stopAllAction();
      const clip = name === undefined ? undefined : animations.find((each) => each.name === name);
      action = clip ? mixer.clipAction(clip).play() : undefined;
      wake();
    },
    setInteractive(on) {
      controls.enabled = on;
    },
    setPaused(next) {
      if (next) cancelSettle();
      scheduler.setPaused(next);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loadToken += 1;
      cancelSettle();
      scheduler.dispose();
      watcher.disconnect();
      canvas.removeEventListener("webglcontextlost", onContextLost);
      controls.dispose();
      clearModel(false);
      scene.environment = null;
      envTexture.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
