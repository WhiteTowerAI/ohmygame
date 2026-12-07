// A starting point with three.js (vendor/three.module.js, no network needed): move the cube with the arrow keys or
// WASD, or hold and drag on a touch screen, and collect the spheres. Replace it with the real game; three.js docs:
// https://threejs.org/docs. For models (.glb), GLTFLoader is in vendor/addons:
// import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import * as THREE from "three";

const ARENA = 12;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
document.body.append(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x111111);
scene.fog = new THREE.Fog(0x111111, 20, 45);
const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 100);

scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(6, 12, 4);
sun.castShadow = true;
Object.assign(sun.shadow.camera, { left: -ARENA, right: ARENA, top: ARENA, bottom: -ARENA });
scene.add(sun);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(ARENA * 2, ARENA * 2), new THREE.MeshStandardMaterial({ color: 0x2a2f3a }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground, new THREE.GridHelper(ARENA * 2, ARENA * 2, 0x3d4454, 0x3d4454));

const player = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x4fc3f7 }));
player.position.y = 0.5;
player.castShadow = true;
const dot = new THREE.Mesh(new THREE.SphereGeometry(0.35, 24, 16), new THREE.MeshStandardMaterial({ color: 0xf5c542, emissive: 0x553300 }));
dot.castShadow = true;
scene.add(player, dot);

let score = 0;
const keys = new Set();
/** Where a finger (or the mouse button) is held down, on the ground; the player heads there. */
let pointer = null;
const raycaster = new THREE.Raycaster();
const scoreText = document.getElementById("score");
const hint = document.getElementById("hint");
hint.textContent = matchMedia("(pointer: coarse)").matches ? "Hold and drag to move" : "Arrow keys or WASD to move";

function placeDot() {
  dot.position.set((Math.random() * 2 - 1) * (ARENA - 2), 0.5, (Math.random() * 2 - 1) * (ARENA - 2));
}

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}

function aim(event) {
  const ndc = new THREE.Vector2((event.clientX / innerWidth) * 2 - 1, -(event.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  pointer = raycaster.intersectObject(ground)[0]?.point ?? pointer;
}

function update(seconds) {
  const direction = new THREE.Vector3((keys.has("ArrowRight") || keys.has("KeyD")) - (keys.has("ArrowLeft") || keys.has("KeyA")), 0, (keys.has("ArrowDown") || keys.has("KeyS")) - (keys.has("ArrowUp") || keys.has("KeyW")));
  if (pointer) {
    const toward = new THREE.Vector3(pointer.x - player.position.x, 0, pointer.z - player.position.z);
    // Stop under the finger instead of shaking around it.
    if (toward.length() > 0.15) direction.copy(toward);
  }
  if (direction.lengthSq()) {
    hint.style.display = "none";
    direction.normalize().multiplyScalar(8 * seconds);
    player.position.add(direction);
    player.position.clamp(new THREE.Vector3(-ARENA + 0.5, 0.5, -ARENA + 0.5), new THREE.Vector3(ARENA - 0.5, 0.5, ARENA - 0.5));
    player.rotation.y = Math.atan2(direction.x, direction.z);
  }
  dot.position.y = 0.5 + Math.sin(performance.now() / 300) * 0.15;
  if (player.position.distanceTo(dot.position) < 0.9) {
    score += 1;
    scoreText.textContent = `Score ${score}`;
    placeDot();
  }
  camera.position.set(player.position.x, 10, player.position.z + 9);
  camera.lookAt(player.position);
}

const timer = new THREE.Timer();
renderer.setAnimationLoop((now) => {
  timer.update(now);
  update(Math.min(timer.getDelta(), 0.1));
  renderer.render(scene, camera);
});

addEventListener("keydown", (event) => keys.add(event.code));
addEventListener("keyup", (event) => keys.delete(event.code));
renderer.domElement.addEventListener("pointerdown", (event) => {
  renderer.domElement.setPointerCapture(event.pointerId);
  aim(event);
});
renderer.domElement.addEventListener("pointermove", (event) => pointer && aim(event));
for (const type of ["pointerup", "pointercancel"]) renderer.domElement.addEventListener(type, () => (pointer = null));
addEventListener("resize", resize);
resize();
placeDot();

// What `omg play` reports as the game's state.
window.__OHMYGAME_PLAYTEST__ = () => ({ score, player: { x: +player.position.x.toFixed(2), z: +player.position.z.toFixed(2) } });
