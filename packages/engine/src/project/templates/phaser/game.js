// A starting point with Phaser (vendor/phaser.js, no network needed): move with the arrow keys or WASD, or hold
// and drag on a touch screen, and collect the dots. Replace it with the real game; Phaser's docs:
// https://docs.phaser.io
import Phaser from "phaser";

let score = 0;
let moved = false;
let player;

class Play extends Phaser.Scene {
  create() {
    // Shapes drawn into textures, so the start needs no files; load real art with this.load.image in preload().
    const graphics = this.make.graphics({ x: 0, y: 0 }, false);
    graphics.fillStyle(0x4fc3f7).fillRect(0, 0, 24, 24).generateTexture("player", 24, 24);
    graphics.clear().fillStyle(0xf5c542).fillCircle(8, 8, 8).generateTexture("dot", 16, 16);
    graphics.destroy();

    player = this.physics.add.image(this.scale.width / 2, this.scale.height / 2, "player").setCollideWorldBounds(true);
    this.dot = this.physics.add.image(0, 0, "dot");
    this.placeDot();
    this.physics.add.overlap(player, this.dot, () => {
      score += 1;
      this.scoreText.setText(`Score ${score}`);
      this.tweens.add({ targets: player, scale: 1.3, duration: 80, yoyo: true });
      this.placeDot();
    });

    this.scoreText = this.add.text(16, 14, "Score 0", { fontFamily: "system-ui, sans-serif", fontSize: "20px", color: "#eeeeee" });
    const touch = this.sys.game.device.input.touch;
    this.hint = this.add.text(16, 44, touch ? "Hold and drag to move" : "Arrow keys or WASD to move", { fontFamily: "system-ui, sans-serif", fontSize: "15px", color: "#888888" });
    this.keys = this.input.keyboard.addKeys("UP,DOWN,LEFT,RIGHT,W,A,S,D");
    this.scale.on("resize", (size) => this.physics.world.setBounds(0, 0, size.width, size.height));
  }

  placeDot() {
    const { width, height } = this.scale;
    this.dot.setPosition(40 + Math.random() * (width - 80), 40 + Math.random() * (height - 80));
  }

  update() {
    const keys = this.keys;
    let dx = (keys.RIGHT.isDown || keys.D.isDown) - (keys.LEFT.isDown || keys.A.isDown);
    let dy = (keys.DOWN.isDown || keys.S.isDown) - (keys.UP.isDown || keys.W.isDown);
    const pointer = this.input.activePointer;
    if (pointer.isDown) {
      const distance = Phaser.Math.Distance.Between(player.x, player.y, pointer.worldX, pointer.worldY);
      // Stop under the finger instead of shaking around it.
      if (distance > 4) [dx, dy] = [(pointer.worldX - player.x) / distance, (pointer.worldY - player.y) / distance];
    }
    const length = Math.hypot(dx, dy) || 1;
    player.setVelocity((dx / length) * 240, (dy / length) * 240);
    if ((dx || dy) && !moved) {
      moved = true;
      this.hint.setVisible(false);
    }
  }
}

new Phaser.Game({
  type: Phaser.AUTO,
  backgroundColor: "#111111",
  scale: { mode: Phaser.Scale.RESIZE, width: innerWidth, height: innerHeight },
  physics: { default: "arcade" },
  scene: Play,
});

// What `omg play` reports as the game's state.
window.__OHMYGAME_PLAYTEST__ = () => ({ score, player: player ? { x: Math.round(player.x), y: Math.round(player.y) } : null });
