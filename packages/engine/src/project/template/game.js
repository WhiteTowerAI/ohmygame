// A starting point: move with the arrow keys or WASD and collect the dots.
// Replace it with the real game.
const canvas = document.getElementById("game");
const context = canvas.getContext("2d");
const keys = new Set();
const player = { x: 0, y: 0, size: 24, speed: 240 };
let dot = { x: 0, y: 0 };
let score = 0;

function resize() {
  canvas.width = innerWidth;
  canvas.height = innerHeight;
}

function placeDot() {
  dot = { x: 40 + Math.random() * (canvas.width - 80), y: 40 + Math.random() * (canvas.height - 80) };
}

function update(seconds) {
  const dx = (keys.has("ArrowRight") || keys.has("KeyD")) - (keys.has("ArrowLeft") || keys.has("KeyA"));
  const dy = (keys.has("ArrowDown") || keys.has("KeyS")) - (keys.has("ArrowUp") || keys.has("KeyW"));
  player.x = Math.min(Math.max(player.x + dx * player.speed * seconds, 0), canvas.width - player.size);
  player.y = Math.min(Math.max(player.y + dy * player.speed * seconds, 0), canvas.height - player.size);
  if (Math.hypot(player.x + player.size / 2 - dot.x, player.y + player.size / 2 - dot.y) < player.size) {
    score += 1;
    placeDot();
  }
}

function draw() {
  context.fillStyle = "#111";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#f5c542";
  context.beginPath();
  context.arc(dot.x, dot.y, 8, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = "#4fc3f7";
  context.fillRect(player.x, player.y, player.size, player.size);
  context.fillStyle = "#eee";
  context.font = "20px system-ui, sans-serif";
  context.fillText(`Score ${score}`, 16, 32);
}

let last = performance.now();
function frame(now) {
  update(Math.min((now - last) / 1000, 0.1));
  last = now;
  draw();
  requestAnimationFrame(frame);
}

addEventListener("keydown", (event) => keys.add(event.code));
addEventListener("keyup", (event) => keys.delete(event.code));
addEventListener("resize", resize);
resize();
player.x = canvas.width / 2 - player.size / 2;
player.y = canvas.height / 2 - player.size / 2;
placeDot();
requestAnimationFrame(frame);

// What `omg play` reports as the game's state.
window.__OHMYGAME_PLAYTEST__ = () => ({ score, player: { x: Math.round(player.x), y: Math.round(player.y) } });
