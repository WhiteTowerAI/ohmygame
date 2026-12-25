# Galgame

Make galgames and visual novels in OhMyGame: single-file HTML Live2D and `.livliv` live characters that breathe, blink, react to day/dusk/night lighting and lip-sync (plus multi-expression static sprites), branching `.gal` scripts, save slots, a backlog, and one-click web publishing.

## Included

- **Lightweight starter template (`galgame/galgame`)**: `omg new my-vn --template galgame/galgame` scaffolds a compact, ready-to-edit visual novel starter (~2.7 MB) with 2 HTML Live2D characters (`狐狸巫女` & `小春`), 3 day/dusk/night backgrounds, 1 looping BGM track, 4 scenes, and 2 endings (`story/main.gal`). The full 21-scene, 5-character, 12-background demo (*Under One Roof, Sound of Bells* / `ひとつ屋根の下、鈴の音`) is available in `ohmygame-examples/web-game/suzu-no-ne`.
- **Characters panel (`characters`)**: browse and add all 15 built-in preset characters (5 HTML Live2D + 10 LivLiv `.livliv` models), personal library characters, or static expression sprites; preview expressions, moves, day/dusk/night lighting, gaze, dozing, and lip-sync TTS/voice clips; adjust framing and motion feel; and customize the dialogue box theme (`theme.css`).
- **Story panel (`story`)**: interactive route and ending graph parsed directly from `story/*.gal`, with reachability checks, inline dialogue/choice editing, and per-scene source editing.
- **Story checker & character library CLI / MCP (`omg galgame check`, `omg galgame characters library`, `omg galgame characters add`)**: validates `game.json`, `characters.json`, and `story/*.gal`, and lets agents or developers list and add/replace characters directly from the built-in preset library or the user's personal character library.
- **Bundled Skills (`galgame`, `visual-novel`)**: teaches coding agents the `.gal` script format, camera/light staging, route architecture, and playtesting API (`window.galgame`).

## Local development

```bash
omg plugin check ./plugins/galgame
omg plugin dev ./plugins/galgame --yes
```
