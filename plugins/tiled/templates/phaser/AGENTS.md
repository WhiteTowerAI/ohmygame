# A Phaser game with a Tiled map

The level is `maps/level.tmj` (Tiled JSON format), editable directly or in Tiled (`omg tiled open maps/level.tmj`) and loaded by `game.js`. Validate map changes with `omg tiled export maps/level.tmj`.

- **Layers**: `ground` is the tile layer the player stands on; tiles whose tileset entry has `solid: true` collide. `objects` is an object layer containing one `player` spawn and `coin` pickups. Keep these names or update `game.js` to match.
- **Tiles**: `maps/tiles.png`, 32×32 tiles, tileset named `tiles` (matching `addTilesetImage`). Keep the tileset embedded in the map because Phaser cannot load an external `.tsx`.
- **`.tmx` maps**: if you author in `.tmx`, run `omg tiled export <file>.tmx` after edits (it outputs `.json` with embedded tilesets) and update the preload path in `game.js` if needed.
- Tile layer `data` is row-major (`width × height`): `0` is empty; for unflagged tiles, value is tile index plus `firstgid` (`1` here). Mask the top four flag bits (`rawGid & 0x0fffffff`) if flipped/rotated tiles are used.

Check changes with `omg play` (exercise movement and pickups; reports `score`, `coins`, `won`, `onGround`, and player position).
