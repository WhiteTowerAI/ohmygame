// A three.js game whose hero is a Blender model: models/hero.glb, exported from models/hero.blend with
// `omg blender export models/hero.blend`. Move with the arrow keys or WASD, or hold and drag on a touch screen, and
// collect the spheres; the hero plays its Walk clip while moving and Idle otherwise. three.js docs:
// https://threejs.org/docs
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const ARENA = 12;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
document.body.append(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fd8ea);
scene.fog = new THREE.Fog(0x9fd8ea, 20, 45);
const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 100);

scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(6, 12, 4);
sun.castShadow = true;
Object.assign(sun.shadow.camera, { left: -ARENA, right: ARENA, top: ARENA, bottom: -ARENA });
scene.add(sun);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(ARENA * 2, ARENA * 2), new THREE.MeshStandardMaterial({ color: 0x86b86b }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground, new THREE.GridHelper(ARENA * 2, ARENA * 2, 0x75a75c, 0x75a75c));

// The hero goes in this group when it has loaded; the group moves and turns.
const player = new THREE.Group();
const clips = {};
let mixer = null;
let playing = null;
let moving = false;
new GLTFLoader().load("models/hero.glb", (gltf) => {
  gltf.scene.traverse((part) => (part.castShadow = !!part.isMesh));
  player.add(gltf.scene);
  mixer = new THREE.AnimationMixer(gltf.scene);
  for (const clip of gltf.animations) clips[clip.name] = mixer.clipAction(clip);
  play("Idle");
});

/** Fades to the clip by that name, if the model has it. */
function play(name) {
  const next = clips[name];
  if (!next || next === playing) return;
  next.reset().fadeIn(0.2).play();
  playing?.fadeOut(0.2);
  playing = next;
}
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

/** The next sphere: 3 to 7 away from the hero, so it is on screen, and inside the arena. */
function placeDot() {
  const angle = Math.random() * Math.PI * 2;
  const away = 3 + Math.random() * 4;
  const limit = ARENA - 1.5;
  dot.position.set(THREE.MathUtils.clamp(player.position.x + Math.cos(angle) * away, -limit, limit), 0.5, THREE.MathUtils.clamp(player.position.z + Math.sin(angle) * away, -limit, limit));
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
  moving = direction.lengthSq() > 0;
  play(moving ? "Walk" : "Idle");
  mixer?.update(seconds);
  if (moving) {
    hint.style.display = "none";
    direction.normalize().multiplyScalar(8 * seconds);
    player.position.add(direction);
    player.position.clamp(new THREE.Vector3(-ARENA + 0.5, 0, -ARENA + 0.5), new THREE.Vector3(ARENA - 0.5, 0, ARENA - 0.5));
    player.rotation.y = Math.atan2(direction.x, direction.z);
  }
  dot.position.y = 0.5 + Math.sin(performance.now() / 300) * 0.15;
  if (Math.hypot(player.position.x - dot.position.x, player.position.z - dot.position.z) < 0.8) {
    score += 1;
    scoreText.textContent = `Score ${score}`;
    placeDot();
  }
  camera.position.set(player.position.x, 5.5, player.position.z + 6.5);
  camera.lookAt(player.position.x, 0.8, player.position.z);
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
window.__OHMYGAME_PLAYTEST__ = () => ({ score, loaded: !!mixer, animations: Object.keys(clips), moving, player: { x: +player.position.x.toFixed(2), z: +player.position.z.toFixed(2) } });
