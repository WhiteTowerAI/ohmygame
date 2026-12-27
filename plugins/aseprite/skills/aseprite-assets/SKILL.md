---
name: aseprite-assets
description: Create or edit pixel art in Aseprite (.aseprite/.ase) and export PNG sprite sheets with frame timing, animation tags, and JSON metadata for the game.
metadata:
  ohmygame-title: Aseprite Assets
  ohmygame-title-zh-CN: Aseprite 像素美术
  ohmygame-description-zh-CN: 使用 Aseprite 制作或修改像素美术，导出带帧时长和动画标签的 PNG 精灵图集与 JSON 数据。
---

# Aseprite assets

Run `omg aseprite status` to check which Aseprite installation is available.

- Keep editable `.aseprite`/`.ase` sources in the project (for example under `art/` beside `assets/`) and treat exported PNG + JSON as build output: edit the source, then re-export both files together.
- Author or modify sprites with Lua: `omg aseprite script <file.lua> [--file <sprite.aseprite>] [--param key=value]` (repeat `--param` as needed). Name layers and tags explicitly, address frames by index, preserve unrelated slices and frame durations, and save at the end (`sprite:saveAs(...)`).
- Export with `omg aseprite export <sprite.aseprite> [--to <folder>] [--name <name>] [--grid] [--scale <1-16>] [--trim]` (`--to` defaults to `assets`). Packed layout is the default (for Phaser's `this.load.aseprite` + `this.anims.createFromAseprite`); use `--grid` only for fixed-cell loaders and never combine `--grid` with `--trim`.
- Use one named tag per animation (`idle`, `run`, `jump`) with frame durations authored in Aseprite rather than hardcoded in game code.
- Verify in the running game that every animation plays at the right speed, nothing clips, and the pivot aligns where the game expects.
- For manual drawing, open the file with `omg aseprite open <sprite.aseprite>` and re-export after saving.
