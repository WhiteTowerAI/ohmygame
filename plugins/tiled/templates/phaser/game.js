// A platformer on a map made in Tiled (maps/level.tmj, Tiled's JSON map, which Tiled opens and saves as it is):
// the "ground" layer's tiles with the property solid=true stop the player, and the "objects" layer places the
// player (name "player") and the coins (name "coin"). Change the level in Tiled, or in the JSON; this file reads
// whatever is there. Phaser's tilemap docs: https://docs.phaser.io/phaser/concepts/tilemaps
import Phaser from "phaser";

const SIZE = 32;
const state = { score: 0, coins: 0, player: null, onGround: false, won: false };

class Play extends Phaser.Scene {
  constructor() {
    super("play");
  }

  preload() {
    this.load.tilemapTiledJSON("level", "maps/level.tmj");
    // The tileset twice: as the map's tiles, and cut into frames for the coins placed as objects.
    this.load.image("tiles", "maps/tiles.png");
    this.load.spritesheet("tile-frames", "maps/tiles.png", { frameWidth: SIZE, frameHeight: SIZE });
  }

  create() {
    const map = this.make.tilemap({ key: "level" });
    // "tiles" is the tileset's name in the map, then the image's key.
    const tiles = map.addTilesetImage("tiles", "tiles");
    const ground = map.createLayer("ground", tiles);
    ground.setCollisionByProperty({ solid: true });
    this.physics.world.setBounds(0, 0, map.widthInPixels, map.heightInPixels + 200);
    this.cameras.main.setBounds(0, 0, map.widthInPixels, map.heightInPixels);
    // The level fills the window's height, whatever its size.
    const fit = () => this.cameras.main.setZoom(this.scale.height / map.heightInPixels);
    fit();
    this.scale.on("resize", fit);

    const graphics = this.make.graphics({ x: 0, y: 0 }, false);
    graphics.fillStyle(0xf25f5c).fillRoundedRect(0, 0, 24, 32, 6).fillStyle(0xffffff).fillRect(14, 8, 6, 6);
    graphics.generateTexture("player", 24, 32);
    graphics.destroy();

    const objects = map.getObjectLayer("objects")?.objects ?? [];
    const spawn = objects.find((object) => object.name === "player") ?? { x: SIZE, y: SIZE };
    this.spawn = { x: spawn.x + 12, y: spawn.y + 16 };
    this.player = this.physics.add.sprite(this.spawn.x, this.spawn.y, "player").setCollideWorldBounds(true);
    this.physics.add.collider(this.player, ground);
    this.cameras.main.startFollow(this.player, true, 0.15, 0.15);

    // Tile objects sit on their bottom edge in Tiled.
    const coins = this.physics.add.staticGroup();
    for (const object of objects.filter((each) => each.name === "coin")) coins.create(object.x + SIZE / 2, object.y - SIZE / 2, "tile-frames", (object.gid ?? 4) - 1);
    state.coins = coins.countActive();
    this.physics.add.overlap(this.player, coins, (_player, coin) => {
      coin.destroy();
      state.score += 1;
      if (state.score === state.coins) state.won = true;
      this.events.emit("score");
    });
    // Score and hints in their own scene: the level's camera zooms, they don't.
    this.scene.launch("hud");
    this.keys = this.input.keyboard.addKeys("LEFT,RIGHT,UP,A,D,W,SPACE");
    this.input.on("pointerdown", (pointer) => {
      const third = this.scale.width / 3;
      if (pointer.x > third && pointer.x < third * 2) this.jump();
    });
  }

  jump() {
    if (this.player.body.blocked.down) this.player.setVelocityY(-560);
  }

  update() {
    const { keys, player } = this;
    const pointer = this.input.activePointer;
    const third = this.scale.width / 3;
    const left = keys.LEFT.isDown || keys.A.isDown || (pointer.isDown && pointer.x < third);
    const right = keys.RIGHT.isDown || keys.D.isDown || (pointer.isDown && pointer.x > third * 2);
    player.setVelocityX((right - left) * 220);
    if (Phaser.Input.Keyboard.JustDown(keys.SPACE) || Phaser.Input.Keyboard.JustDown(keys.UP) || Phaser.Input.Keyboard.JustDown(keys.W)) this.jump();
    if (left || right) this.events.emit("moved");
    // Fell into a gap: back to the start.
    if (player.y > this.physics.world.bounds.height - 60) player.setPosition(this.spawn.x, this.spawn.y).setVelocity(0, 0);
    state.onGround = player.body.blocked.down;
    state.player = { x: Math.round(player.x), y: Math.round(player.y) };
  }
}

class Hud extends Phaser.Scene {
  constructor() {
    super("hud");
  }

  create() {
    const play = this.scene.get("play");
    const style = { fontFamily: "system-ui, sans-serif", color: "#ffffff", stroke: "#1b3a4b" };
    const score = this.add.text(16, 14, `0 / ${state.coins}`, { ...style, fontSize: "22px", strokeThickness: 5 });
    const touch = this.sys.game.device.input.touch;
    const hint = this.add.text(16, 46, touch ? "Hold the left or right edge to run, tap the middle to jump" : "Arrow keys or A/D to run, Space or Up to jump", { ...style, fontSize: "15px", strokeThickness: 4 });
    play.events.on("moved", () => hint.setVisible(false));
    play.events.on("score", () => {
      score.setText(`${state.score} / ${state.coins}`);
      if (state.won) this.add.text(this.scale.width / 2, this.scale.height / 2, "All coins!", { ...style, fontSize: "40px", strokeThickness: 6 }).setOrigin(0.5);
    });
  }
}

new Phaser.Game({
  type: Phaser.AUTO,
  backgroundColor: "#8fd3ff",
  pixelArt: true,
  scale: { mode: Phaser.Scale.RESIZE, width: innerWidth, height: innerHeight },
  physics: { default: "arcade", arcade: { gravity: { x: 0, y: 1400 } } },
  scene: [Play, Hud],
});

// What `omg play` reports as the game's state.
window.__OHMYGAME_PLAYTEST__ = () => ({ ...state });
