---
name: tiled-maps
description: Create and edit Tiled maps (.tmx/.tmj) and tilesets with collision and gameplay object layers, and export TMX or validate TMJ maps for the game loader.
metadata:
  ohmygame-title: Tiled Maps
  ohmygame-title-zh-CN: Tiled 地图制作
  ohmygame-description-zh-CN: 使用 Tiled 编辑地图（.tmx/.tmj）、图块集、碰撞属性与游戏对象层，并导出或校验地图文件。
---

# Tiled maps

Run `omg tiled status` to check the available Tiled installation. For a new Phaser + Tiled project, `omg new <folder> --template tiled/phaser` creates a starter that loads a `.tmj` map.

- Keep the project's existing map format:
  - For `.tmx` (XML) sources, treat exported JSON as build output: `omg tiled export <map.tmx> [--to <folder>] [--name <name>]` writes JSON with embedded tilesets, resolves types/properties, and checks that the map is finite with all tileset images present.
  - For `.tmj` / `.json` maps loaded directly by the game, `omg tiled export <map.tmj>` validates the map in place without converting it.
- Match the game loader's supported orientation, tile dimensions, and finite map bounds.
- Preserve existing layer/object IDs, custom properties, tile animations, and relative paths when editing `.tmx` or `.tmj`; assign new objects the map's `nextobjectid` and increment it.
- Preserve existing layer and property contracts (for example `ground`/`objects`/`solid` in the starter); keep gameplay markers in named object layers with typed custom properties rather than hardcoding them in tile art.
- Global tile IDs in layer data carry flag bits in the top four bits: mask with `rawGid & 0x0fffffff` before resolving the tileset (`0` means empty), and keep the flag bits for flip/rotation rendering.
- Verify in the running game that tiles orient correctly, collisions align, and every spawn and trigger matches the map.
- For manual painting, open with `omg tiled open <map.tmx|map.tmj>`, then re-export `.tmx` or validate `.tmj` after saving.
