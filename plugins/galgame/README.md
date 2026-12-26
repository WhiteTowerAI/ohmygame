# Galgame

Make galgames and visual novels in OhMyGame: single-file HTML Live2D and `.livliv` live characters (plus multi-expression static sprites), branching `.gal` scripts, save slots, a backlog, and web publishing.

## Included

- **Starter template (`galgame/galgame`)**: `omg new my-vn --template galgame/galgame` scaffolds a ready-to-edit bilingual visual novel starter with 2 HTML Live2D characters (`狐狸巫女` & `小春`), 3 day/dusk/night backgrounds, looping BGM and bell SFX, 4 scenes, and 2 endings (`story/main.gal` + `story/i18n.json`).
- **Characters panel (`characters`)**: browse and add preset characters (5 HTML Live2D + 10 LivLiv `.livliv` models), personal library characters, or static expression sprites; preview expressions, moves, lighting, and lip-sync voice clips; adjust framing and dialogue box styling (`theme.css`).
- **Story panel (`story`)**: interactive route and ending graph parsed directly from `story/*.gal`, with reachability checks and inline scene/choice editing.
- **Story checker & character library CLI / MCP (`omg galgame check --strict`, `omg galgame characters library`, `omg galgame characters add <id-or-name>`)**: validates `game.json`, `characters.json`, and `story/*.gal`, and lists or adds/replaces characters from preset or personal libraries.
- **Bundled Skill (`galgame`)**: teaches coding agents `.gal` script syntax, route continuity, camera/light staging, and playtesting (`window.galgame`).

## Local development

```bash
omg plugin check ./plugins/galgame
omg plugin dev ./plugins/galgame --yes
```
