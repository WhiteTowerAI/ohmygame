# A Phaser game with a Tiled map

The level is `maps/level.tmj`, a map in Tiled's JSON format: Tiled opens and saves it as it is, and Phaser loads it
(`game.js`). Change the level there, in Tiled (`omg tiled open maps/level.tmj` opens it for the person) or by
editing the JSON; `game.js` reads whatever the map holds.

- **Layers**: `ground` is the tile layer the player stands on; tiles whose tileset entry has the property
  `solid: true` collide. `objects` is an object layer: one object named `player` (where the player starts) and
  objects named `coin`. Keep these names, or change them in `game.js` too.
- **Tiles**: `maps/tiles.png`, 32×32 tiles, named `tiles` in the map (the name `addTilesetImage` uses). Keep the
  tileset embedded in the map: Phaser can't load a separate `.tsx`.
- **Maps saved as `.tmx`** (Tiled's XML) need `omg tiled export <file>.tmx` to become JSON Phaser loads; it embeds
  tilesets and checks the result. Run it again after each change to the `.tmx`.
- Tile layer `data` is row by row, `width × height` numbers: 0 is empty, otherwise the tile's number in the
  tileset plus the tileset's `firstgid` (1 here).

Check changes with `omg play` (it reports `score`, `coins`, `onGround` and the player's position).
