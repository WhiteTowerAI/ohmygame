---
name: aseprite-assets
description: Make or edit pixel art in Aseprite and export it as sprite sheets (PNG + JSON with frames, tags and timing) a game loads. Use when a game's sprites or animations live in .aseprite files, or the person wants pixel art they can keep editing.
---

# Aseprite assets

The Aseprite plugin runs Aseprite for you; `omg aseprite status` says which one it found.

- Keep the editable `.aseprite` file in the project (`art/` beside `assets/`) and treat the exported PNG and JSON as build output: change the source, then export again.
- Make or change sprites with a Lua script: `omg aseprite script <file.lua> [--file <sprite.aseprite>] [--param key=value]`. Name layers, tags and frames explicitly, leave the slices and frame timings you weren't asked to change, and save the sprite at the end (`sprite:saveAs(...)`).
- Export: `omg aseprite export <sprite.aseprite> [--to assets] [--name <name>] [--grid] [--scale <n>] [--trim]`. Packed is the default and what Phaser's `this.load.aseprite` reads; use `--grid` only for a loader that cuts a sheet by frame size, and never `--trim` with it.
- Tags are the animations: one tag per animation (`idle`, `run`, `jump`), with the frame durations set in Aseprite rather than in game code.
- Check the result in the running game: every animation plays at the right speed, nothing is cut off, and the pivot (feet, centre) sits where the game expects.
- When the person should draw by hand, `omg aseprite open <sprite.aseprite>` opens it for them; export again after they save.
