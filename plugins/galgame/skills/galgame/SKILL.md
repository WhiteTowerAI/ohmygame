---
name: galgame
description: Write and direct .gal scripts in OhMyGame Galgame projects, manage characters, routes, translations, and media, and verify every route. Use in projects with characters.json and engine/game.js, or when building an OhMyGame Galgame.
metadata:
  ohmygame-title: Galgame Authoring
  ohmygame-title-zh-CN: Galgame 剧本与演出
  ohmygame-description-zh-CN: 编写 .gal 视觉小说剧本，管理角色、路线分支、双语翻译与视听素材，并校验与试玩每条剧情路线。
---

# Galgame

An OhMyGame Galgame project runs data files and `.gal` scripts on `engine/game.js`. Author stories, cast, theme, and assets in the data files—avoid editing `engine/` unless the person asks to customize runtime code.

```
game.json          title, start scene, starting vars, ordered story files, title screen, credits
characters.json    cast: name, model (characters/*_live2d.html or .livliv) or sprites, color, persona
story/*.gal        scenes of lines, stage directions, clues, hotspots, and choices
story/i18n.json    optional translation dictionary (keep synchronized with story/*.gal edits)
theme.css          visual look: dialogue box, name plate, choices, HUD, title (CSS variables)
assets/bg/         backgrounds (.webp)   assets/cg/     CG & evidence images (.webp)
assets/bgm/        music loops (.mp3)    assets/bgs/    ambient loops (.mp3)
assets/se/         sound effects         assets/voice/  voiced lines (.mp3)
characters/        single-file HTML Live2D (*_live2d.html), .livliv models, or static sprites
engine/            the runtime engine
```

Read [references/script.md](references/script.md) before writing scenes. Always author scripts in `.gal` for this engine.

## How to work

1. **Story & routes first.** For a new story, map the premise, cast, key choices, variables, and endings before writing many scenes (skip extra confirmation if the person already gave a clear plan).
   - Initialize every story variable in `game.json` `"vars"`.
   - Verify ending thresholds against choices achievable along the same route, and ensure every reachable `?` menu has at least one visible choice.
   - Make important choices pay off in later lines, staging, or outcomes; use branch-and-merge where full separate routes aren't needed.
   - Keep `story/i18n.json` synchronized whenever dialogue, choices, or titles change.
2. **Characters.** Cast definitions live in `characters.json` (the Characters panel also imports/previews models; `omg panels` reads its state):
   - List preset & personal library characters (IDs, types, expressions, toggle slots): `omg galgame characters library [--source preset|personal|all]` (MCP: `galgame_characters_library`).
   - Add or replace a character: `omg galgame characters add <id-or-name> [--source auto|preset|personal] [--as-name <scriptName>] [--replace <existingName>] [--color '#hex'] [--persona "<bio>"]` (MCP: `galgame_characters_add`).
   - Write lines in each character's `persona`. Character names are the script keys (`小春: …`, `@show 小春`): 1–24 chars, unique, no spaces or punctuation (`: [ ] @ # ? " = , ; { } ( )` and full-width equivalents), and not reserved look targets (`player`, `away`, `left`, `right`, `free`). Speaker-only characters (e.g. narrator) omit `model`/`sprites`. Never hand-edit binary `.livliv` files; when renaming a character in files, update `characters.json`, every `.gal` reference, and `story/i18n.json` together.
3. **Write & direct scenes.** Use one `.gal` file per chapter/route and list every file in `game.json` `"story"`. Direct key beats sparingly—don't decorate every line—with expressions (`小春[smile]: …`), moves (`@act 小春 perk`), camera (`@camera zoom=1.15 target=小春`), lighting/weather (`@bg shrine_dusk light=dusk`, `@weather petals`), pauses (`[wait=400]`, `@wait 600`), and investigation directives (`@hud`, `@inspect`, `@clue`, `@banner`, `@hotspot`). Note that `@toggle`, `@look`, and `@doze` depend on actor capabilities (HTML Live2D and static sprites do not implement every LivLiv-only feature).
4. **Pictures & sounds.** Inspect `omg canvas read` if the project has a board, and generate media with OhMyGame tools saved into `assets/`:
   - **Backgrounds**: 16:9 (9:16 for portrait). Generate a style-anchor background first and pass it via `--images <path>` when the model accepts reference images (`omg models image`). Because `--save-as` keeps the generator's real extension, check the printed path and write the matching filename in `.gal` if it is not `.webp`.
   - **CG & evidence**: `@cg <id>` or `@inspect <id>` (`assets/cg/`). Check character license terms before generating derivative images from bundled characters.
   - **Music, ambience, SFX**: `assets/bgm/`, `assets/bgs/`, `assets/se/` (write explicit extension for non-`.mp3` files, e.g. `@se ending_bell.wav`).
   - **Voices**: check `omg models audio` (or an installed TTS plugin's `speak` command such as ElevenLabs/Fish Audio/Volcengine) to generate speech, save to `assets/voice/<id>.mp3`, and reference via `小春[smile, voice=koharu_001]: …`. Keep one consistent voice per character.
5. **Check.** Run `omg galgame check --strict` (or `node engine/check.mjs`) after story or cast edits. Fix every error and inspect warnings. Note that `check` verifies graph structure, not whether branch conditions are actually satisfiable.
6. **Playtest every route.** Play each intended route from the start in `omg play`, recording choices, variable values, and the reached ending—don't rely on scene shortcuts alone to prove route reachability. Also verify saving/loading at a choice, default skip stopping at unread lines, and both display languages if `story/i18n.json` is used.

## Look & framing

`theme.css` controls colours, fonts, and dialogue/choice/HUD styling via CSS variables (keep class names). `game.json` sets `titleBackground`, `titleLight`, `titleWeather`, `titleMusic`, and `"orientation": "portrait"`.

Placement uses `pos=left|center|right|farleft|farright` or `-1`..`1`; `characters.json` sets default `scale`, `y`, and `fit` (`frame`, `knee`, `whole`; defaults vary by actor type).

## Playtesting

The runtime exposes `window.__OHMYGAME_PLAYTEST__` (captured automatically in `omg play`) and `window.galgame` inside the browser:

- `omg play` reports `title`, `mode` (`title`, `play`, `menu`, `ending`), `scene`, `file`, `line`, `speaker`, `text`, `typing`, `choices`, `stage`, `clues`, `vars`, and `problems` (count).
- In-page API: `galgame.start(scene?)`, `galgame.where()`, `galgame.next()` (finishes typing, then advances), `galgame.choose(i)` (0-based index into visible choices), and `galgame.problems`.
- Scene shortcut for visual spot-checks: `omg play --path "/?scene=night_bell"` (unknown scene IDs fall back to the start scene, so verify the reported `scene`).

## Credits & character licenses

Bundled LivLiv Featured Characters are free for personal/non-commercial use and individual commercial games **with credit**—keep `"角色：LivLiv（livliv.ai）"` (or `"Characters: LivLiv (livliv.ai)"`) in `game.json` `"credits"` and leave the LivLiv player mark intact. Company/organization commercial use requires permission; Featured Characters may not be redistributed standalone, used to train AI or generate other characters, or used in sexual/violent/discriminatory/fraudulent/political-propaganda content; Nana (`d03`/`d03ft`) has additional mascot restrictions. Check `CREDITS.md` / `LICENSE.md` for Kujira, Pen, and user-imported characters.
