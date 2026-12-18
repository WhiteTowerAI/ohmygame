// three.js for ModelView and ModelStill, in a chunk of its own so pages without a model don't load it.
// Interactive viewers pause rAF when offscreen or hidden; tile stills share one offscreen WebGLRenderer + PMREM
// environment serialized through a queue and auto-disposed after idle.
import { AnimationMixer, Box3, Clock, LoadingManager, PerspectiveCamera, PMREMGenerator, Scene, Sphere, type Texture, Vector3, WebGLRenderer, type AnimationAction, type Object3D } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createSemaphore } from "../media-thumbnails.ts";

/** How a .gltf's own files (buffers, textures) are fetched: `relative` is a path like "textures/wood.png". */
export type Resolve = (relative: string) => string;

export interface ModelScene {
  clips: string[];
  play(clip: string | undefined): void;
  setInteractive(on: boolean): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}

const BASE = "omg-model:/";
const STILL_IDLE_DISPOSE_MS = 30_000;
const parseSemaphore = createSemaphore(2);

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
async function parseModel(bytes: ArrayBuffer, folder: string, resolve: Resolve) {
  return parseSemaphore.run(() => {
    const manager = new LoadingManager();
    manager.setURLModifier((url) => {
      if (!url.startsWith(BASE)) return url;
      const path = clean(decodeURIComponent(url.slice(BASE.length)));
      return path === undefined ? "about:blank" : resolve(path);
    });
    return new GLTFLoader(manager).parseAsync(bytes, `${BASE}${folder ? `${folder}/` : ""}`);
  });
}

/** Centers `model` on the floor and returns a camera framed slightly above and to the side. */
function frameModel(model: Object3D) {
  const box = new Box3().setFromObject(model);
  const middle = box.getCenter(new Vector3());
  model.position.set(-middle.x, -box.min.y, -middle.z);
  const radius = box.getBoundingSphere(new Sphere()).radius || 1;
  const camera = new PerspectiveCamera(35, 1, radius / 100, radius * 100);
  const target = new Vector3(0, (box.max.y - box.min.y) / 2, 0);
  const distance = (radius / Math.sin((camera.fov * Math.PI) / 360)) * 1.15;
  camera.position.copy(target).add(new Vector3(0.45, 0.3, 1).normalize().multiplyScalar(distance));
  camera.lookAt(target);
  return { camera, target, distance };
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
  renderer: WebGLRenderer;
  pmrem: PMREMGenerator;
  envTexture: Texture;
  scene: Scene;
  size: number;
  onContextLost: (event: Event) => void;
}

let stillHost: StillHost | undefined;
let stillIdleTimer: ReturnType<typeof setTimeout> | undefined;
let stillQueue: Promise<unknown> = Promise.resolve();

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
  host.pmrem.dispose();
  host.renderer.dispose();
  host.renderer.forceContextLoss();
  host.canvas.width = 0;
  host.canvas.height = 0;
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
    const onContextLost = (event: Event) => {
      event.preventDefault();
      if (stillHost?.canvas === canvas) disposeStillHost();
    };
    canvas.addEventListener("webglcontextlost", onContextLost);
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    const envTexture = pmrem.fromScene(room, 0.04).texture;
    room.dispose();
    const scene = new Scene();
    scene.environment = envTexture;
    stillHost = { canvas, renderer, pmrem, envTexture, scene, size: 0, onContextLost };
  }
  if (stillHost.size !== size) {
    stillHost.renderer.setSize(size, size, false);
    stillHost.size = size;
  }
  return stillHost;
}

async function readStillBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const webp = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/webp", 0.85));
  if (webp) return webp;
  const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (png) return png;
  throw new Error("3D still encoding failed");
}

/**
 * Renders the model as a square WebP (or PNG fallback) `size` pixels across using one shared offscreen
 * WebGLRenderer + PMREM environment, serialized 1-at-a-time and auto-disposed after 30s idle.
 */
export function modelStill(bytes: ArrayBuffer, folder: string, resolve: Resolve, size: number): Promise<Blob> {
  const job = stillQueue.then(async () => {
    const gltf = await parseModel(bytes, folder, resolve);
    const model: Object3D = gltf.scene;
    const host = ensureStillHost(size);
    const { camera } = frameModel(model);
    host.scene.add(model);
    try {
      host.renderer.clear();
      host.renderer.render(host.scene, camera);
      return await readStillBlob(host.canvas);
    } finally {
      host.scene.remove(model);
      disposeModel(model);
      host.renderer.renderLists.dispose();
      scheduleStillIdleDispose();
    }
  });
  stillQueue = job.catch(() => undefined);
  return job;
}

export async function showModel(canvas: HTMLCanvasElement, bytes: ArrayBuffer, folder: string, resolve: Resolve, interactive: boolean): Promise<ModelScene> {
  const gltf = await parseModel(bytes, folder, resolve);
  const model: Object3D = gltf.scene;

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: false });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new Scene();
  const environment = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const envTexture = environment.fromScene(room, 0.04).texture;
  room.dispose();
  environment.dispose();
  scene.environment = envTexture;
  scene.add(model);

  const { camera, target, distance } = frameModel(model);
  const controls = new OrbitControls(camera, canvas);
  controls.target.copy(target);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.minDistance = distance / 6;
  controls.maxDistance = distance * 4;
  controls.enabled = interactive;
  controls.update();

  const mixer = new AnimationMixer(model);
  let action: AnimationAction | undefined;
  const clock = new Clock();
  let moving = false;
  let paused = false;
  let frame = 0;

  const draw = () => {
    frame = 0;
    if (paused) return;
    const delta = clock.getDelta();
    if (action) mixer.update(delta);
    const settling = controls.update();
    renderer.render(scene, camera);
    if (!paused && (action || moving || settling)) frame = requestAnimationFrame(draw);
  };
  const wake = () => {
    if (paused || frame) return;
    clock.getDelta();
    frame = requestAnimationFrame(draw);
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
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    wake();
  };
  const watcher = new ResizeObserver(resize);
  watcher.observe(canvas);
  resize();

  return {
    clips: gltf.animations.map((clip) => clip.name),
    play(name) {
      mixer.stopAllAction();
      const clip = name === undefined ? undefined : gltf.animations.find((each) => each.name === name);
      action = clip ? mixer.clipAction(clip).play() : undefined;
      wake();
    },
    setInteractive(on) {
      controls.enabled = on;
    },
    setPaused(next) {
      if (paused === next) return;
      paused = next;
      if (paused) {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
      } else {
        clock.getDelta();
        wake();
      }
    },
    dispose() {
      paused = true;
      cancelAnimationFrame(frame);
      watcher.disconnect();
      controls.dispose();
      mixer.stopAllAction();
      scene.environment = null;
      envTexture.dispose();
      disposeModel(model);
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
