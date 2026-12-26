# A Galgame / visual novel project

This project runs data files and `.gal` scripts on `engine/game.js` — edit the story, cast, theme, and assets rather than `engine/` unless asked to customize the runtime:

- **Config & vars (`game.json`)**: Title screen (`titleBackground`, `titleLight`, `titleWeather`, `titleMusic`), ordered `"story"` files, `"start"` scene, `"credits"`, and initial values for every variable in `"vars"` (`gift` in the starter).
- **Characters (`characters.json`)**: Cast definitions (`name`, `color`, `persona`, `characters/*_live2d.html`, `.livliv`, or static `sprites`, plus framing/voice options). Keep `"角色：LivLiv（livliv.ai）"` in `game.json` `"credits"` whenever LivLiv Featured Characters are used.
- **Story & translations (`story/main.gal`, `story/i18n.json`)**: Follow the `galgame` Skill (`references/script.md`) for `.gal` syntax. Whenever dialogue, choices, or titles change in `story/*.gal`, keep `story/i18n.json` synchronized.
- **Visual look (`theme.css`)**: CSS custom properties (`--gal-*`) for the dialogue box, name plate, choices, HUD, and menus.
- **Media (`assets/`)**: `assets/bg/*.webp`, `assets/cg/*.webp`, `assets/bgm/*.mp3`, `assets/bgs/*.mp3`, `assets/se/*.wav|*.mp3`, `assets/voice/*.mp3` (write explicit extensions for non-default formats). If `.ohmygame/canvas/` has a board, inspect it with `omg canvas read`.

## Checking & playtesting

- Validate scripts, expressions, variable initialization, and asset references strictly after edits:
  ```bash
  omg galgame check --strict
  ```
- Playtest routes in `omg play` (captures `window.__OHMYGAME_PLAYTEST__`). Exercise each choice path from the start to confirm endings; use `omg play --path "/?scene=night_bell"` only for quick single-scene visual checks.
