// three.js for ModelView, in a chunk of its own so pages without a model don't load it. One scene a viewer: the
// model on a soft room light, a camera that fits it, dragging to turn and the wheel to zoom, and one clip playing.
// It draws only while something moves (a clip, the camera settling), so a still model costs nothing. A tile's still
// is drawn the same way, once.
import { AnimationMixer, Box3, Clock, LoadingManager, PerspectiveCamera, PMREMGenerator, Scene, Sphere, Vector3, WebGLRenderer, type AnimationAction, type Object3D } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

/** How a .gltf's own files (buffers, textures) are fetched: `relative` is a path like "textures/wood.png". */
export type Resolve = (relative: string) => string;

export interface ModelScene {
  clips: string[];
  play(clip: string | undefined): void;
  setInteractive(on: boolean): void;
  dispose(): void;
}

const BASE = "omg-model:/";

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

/** The model on a soft room light, standing on the floor in the middle, with a camera far enough back for all of it. */
async function stage(canvas: HTMLCanvasElement, bytes: ArrayBuffer, folder: string, resolve: Resolve, keep = false) {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (!url.startsWith(BASE)) return url;
    const path = clean(decodeURIComponent(url.slice(BASE.length)));
    return path === undefined ? "about:blank" : resolve(path);
  });
  const gltf = await new GLTFLoader(manager).parseAsync(bytes, `${BASE}${folder ? `${folder}/` : ""}`);
  const model: Object3D = gltf.scene;

  // `keep`: the picture stays to be read back (a still).
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: keep });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new Scene();
  const environment = new PMREMGenerator(renderer);
  scene.environment = environment.fromScene(new RoomEnvironment(), 0.04).texture;
  environment.dispose();
  scene.add(model);

  // A little above and to the side.
  const box = new Box3().setFromObject(model);
  const middle = box.getCenter(new Vector3());
  model.position.set(-middle.x, -box.min.y, -middle.z);
  const radius = box.getBoundingSphere(new Sphere()).radius || 1;
  const camera = new PerspectiveCamera(35, 1, radius / 100, radius * 100);
  const target = new Vector3(0, (box.max.y - box.min.y) / 2, 0);
  const distance = radius / Math.sin((camera.fov * Math.PI) / 360) * 1.15;
  camera.position.copy(target).add(new Vector3(0.45, 0.3, 1).normalize().multiplyScalar(distance));
  camera.lookAt(target);
  const dispose = () => {
    scene.environment?.dispose();
    model.traverse((thing) => {
      const mesh = thing as { geometry?: { dispose(): void }; material?: unknown };
      mesh.geometry?.dispose();
      for (const material of [mesh.material].flat() as ({ dispose(): void; [key: string]: unknown } | undefined)[]) {
        if (!material) continue;
        for (const value of Object.values(material)) if (value && typeof value === "object" && "isTexture" in value) (value as unknown as { dispose(): void }).dispose();
        material.dispose();
      }
    });
    renderer.dispose();
    renderer.forceContextLoss();
  };
  return { gltf, model, renderer, scene, camera, target, distance, dispose };
}

/** The model as a square PNG `size` pixels across, as the viewer first shows it: for a tile. */
export async function modelStill(bytes: ArrayBuffer, folder: string, resolve: Resolve, size: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  const { renderer, scene, camera, dispose } = await stage(canvas, bytes, folder, resolve, true);
  try {
    renderer.setPixelRatio(1);
    renderer.setSize(size, size, false);
    renderer.render(scene, camera);
    return await new Promise((done, fail) => canvas.toBlob((png) => (png ? done(png) : fail(new Error("no PNG"))), "image/png"));
  } finally {
    dispose();
  }
}

export async function showModel(canvas: HTMLCanvasElement, bytes: ArrayBuffer, folder: string, resolve: Resolve, interactive: boolean): Promise<ModelScene> {
  const { gltf, model, renderer, scene, camera, target, distance, dispose } = await stage(canvas, bytes, folder, resolve);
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
  let frame = 0;
  const draw = () => {
    frame = 0;
    const delta = clock.getDelta();
    if (action) mixer.update(delta);
    const settling = controls.update();
    renderer.render(scene, camera);
    if (action || moving || settling) frame = requestAnimationFrame(draw);
  };
  const wake = () => {
    if (!frame) {
      clock.getDelta();
      frame = requestAnimationFrame(draw);
    }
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
    dispose() {
      cancelAnimationFrame(frame);
      watcher.disconnect();
      controls.dispose();
      mixer.stopAllAction();
      dispose();
    },
  };
}
