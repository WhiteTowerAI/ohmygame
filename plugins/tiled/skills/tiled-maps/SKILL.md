---
name: tiled-maps
description: Make or edit Tiled maps (.tmx) and tilesets, with collision and gameplay object layers, and export them to the JSON a game loads. Use when a game's levels are, or should be, made in Tiled.
---

# Tiled maps

The Tiled plugin runs Tiled for you; `omg tiled status` says which one it found. Its Phaser template (`omg new <folder> --template tiled/phaser`) already plays a map.

- Keep the editable `.tmx` in the project and treat the exported JSON as build output: `omg tiled export <map.tmx> [--to <folder>] [--name <name>]` embeds the tilesets, resolves types and properties, and checks the map is finite with its tileset images present.
- Match the loader: orthogonal or isometric as the game draws it, the tile size of the tileset images, finite maps.
- When editing a map's XML, keep layer and object ids, custom properties, tile animations and relative paths; a new object takes the map's `nextobjectid`, which then goes up by one.
- Put what the game reads in named object layers (`spawns`, `triggers`, `collision`) with typed custom properties, not in tile art, and read them by layer and property name in code.
- Tile ids in layer data are global (`firstgid` of each tileset); mask off the top three flip bits before looking one up, and `0` means empty.
- Check in the running game: tiles draw the right way round, collisions line up, and every spawn and trigger is where the map has it.
- When the person should paint by hand, `omg tiled open <map.tmx>` opens it for them; export again after they save.
