# Galgame

Make galgames and visual novels in OhMyGame: single-file HTML Live2D and `.livliv` live characters that breathe, blink, react to day/dusk/night lighting and lip-sync (plus multi-expression static sprites), branching `.gal` scripts, save slots, a backlog, and one-click web publishing.

## Included

- **Starter template (`galgame/galgame`)**: `omg new my-vn --template galgame/galgame` creates a playable visual novel preloaded with *Under One Roof, Sound of Bells* (`ひとつ屋根の下、鈴の音` / `同一屋檐下，铃铛声响`), featuring 5 HTML Live2D characters, 12 backgrounds with interactive day/dusk/night lighting, 21 scenes, and 3 endings.
- **Characters panel (`characters`)**: browse and add HTML Live2D players, LivLiv `.livliv` models, or static expression sprites, preview expressions, moves, day/dusk/night lighting, gaze, dozing, and lip-sync TTS/voice clips, adjust framing and motion feel, and customize the dialogue box theme (`theme.css`).
- **Story panel (`story`)**: interactive route and ending graph parsed directly from `story/*.gal`, with reachability checks, inline dialogue/choice editing, and per-scene source editing.
- **Story checker (`omg galgame check`)**: validates `game.json`, `characters.json`, and `story/*.gal` for missing scenes, uninitialized variables, unknown expressions, long lines, and missing assets.
- **Bundled Skills (`galgame`, `visual-novel`)**: teaches coding agents the `.gal` script format, camera/light staging, route architecture, and playtesting API (`window.galgame`).

## Local development

```bash
omg plugin check ./plugins/galgame
omg plugin dev ./plugins/galgame --yes
```
