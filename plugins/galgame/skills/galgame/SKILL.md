---
name: galgame
description: Write and direct a Galgame / visual novel in an OhMyGame Galgame project - story scripts in .gal files, the characters in characters.json, backgrounds, CG, music and voices in assets/, then check and playtest every route. Use in a project with characters.json and engine/game.js, or when the person asks for a visual novel, galgame or dating sim.
---

# Galgame

A Galgame project is a web game the engine in `engine/` plays. You write the story and make its pictures and sounds; you don't write game code.

```
game.json          title, start scene, starting variables, story files, title screen, credits
characters.json    the characters: name, model (.livliv) or sprites, name colour, persona
story/*.gal        the script: scenes of lines, stage directions, evidence clues and choices
theme.css          the look: text box, choices, menus, HUD, title (CSS variables)
docs/              art direction, style-reference mapping and voice replacement notes
.ohmygame/canvas/  OhMyGame Canvas boards linking reference backgrounds, CGs and voice prompts
assets/bg/         backgrounds (.webp)   assets/cg/     event & evidence pictures (.webp)
assets/bgm/        music (loops)         assets/bgs/    ambient loops (rain, clock ticking)
assets/se/         sound effects         assets/voice/  voiced lines (.mp3)
characters/        .livliv live characters (breathe, blink, lip-sync, expressions) or sprites/
engine/            the engine: don't edit it
```

The script format is in [references/script.md](references/script.md). Read it before writing a scene. You can also use the bundled `visual-novel` skill for route maps, affection thresholds, pacing and ending reachability, but always author scripts in `.gal` and run on this project's `engine/` (never write Ren'Py, Ink or Yarn Spinner code).

## How to work

1. **Story first.** For a new story, agree on the premise, the characters and the route plan (which choices branch, which endings) with the person before writing many scenes. Keep the plan short: a list of scenes and where each choice leads.
2. **Characters.** Characters live in `characters.json` (and users can also browse or import `.livliv` models, layered `.psd`/`.k2d`/`.mbtk`/`.zip` characters, or static PNG/WebP sprites in the Characters panel; `omg panels` inspects open panel state). You can list and add characters from the built-in preset library and the user's personal character library directly:
   - List available preset & personal library characters (with their IDs, types, expressions and toggle slots): `omg galgame characters library` (MCP tool `galgame_characters_library`, optional `--source preset|personal|all`).
   - Add a preset or personal library character (or swap an existing character's model in place): `omg galgame characters add <id-or-name>` (MCP tool `galgame_character_add`, supporting `--source auto|preset|personal`, `--as-name <scriptName>`, `--replace <existingName>`, `--color <#hex>`, `--persona "<bio>"`). Open Galgame panels hot-reload and focus the added character automatically.
   - Read each character's `persona` and write their lines in that voice. A character goes by one name, the one the player reads, and the script uses that same name (`濑名: …`, `@show 濑名`); there is no separate id. A name has no spaces and none of `: [ ] @ # ? " = , ; { } ( )`. A character with no `model` or `sprites` (the narrator "我", a voice off screen) can speak but not appear. Never hand-edit binary `.livliv` packages yourself; edit `color` and `persona` in `characters.json` when asked, and when renaming someone directly in files, change `name` and every line and command that uses it in the same edit.
3. **Write scenes.** One `.gal` file per chapter or route is easy to follow; list every file in `game.json` `"story"`. Give every variable a starting value in `game.json` `"vars"`.
4. **Direct.** Galgames feel alive through direction, not only text: change expressions as feelings change (`濑名[shy]: …`, or `@expr 濑名 smile blink=true`), pick from LivLiv 0.7.3's 31 emotion moves on key beats (`@act 濑名 perk`, `@act 濑名 fidget`, `@act 濑名 startle`, `@act 濑名 sigh`, `@act 濑名 glare`, `@act 濑名 approach`), toggle accessories when a model declares toggle slots (`@toggle 濑名 glasses off`), turn eyes away when someone hesitates (`@look 濑名 away`), let someone nod off in a dull lesson (`@doze 濑名`), push the camera in for a confession (`@camera zoom=1.15 target=濑名`), set the light and weather (`@bg rooftop light=sunset`, `@weather petals|rain|snow|embers`), and let pauses breathe (`[wait=400]`, `@wait 600`). For mystery or trial scenes, use `@hud`, `@inspect`, `@clue`, `@banner` and `@hotspot` (documented in `references/script.md`). Don't direct every line; a few beats per scene.
5. **Pictures and sounds.** Inspect `.ohmygame/canvas/` (`omg canvas read`) and generate or iterate media with OhMyGame's tools (`omg gen image|audio --save-as ...` or `omg canvas gen <nodeId>`), saving game-ready files under `assets/`:
   - Backgrounds: 16:9 (9:16 for a portrait game), no people in them, camera at eye level, consistent art style across scenes. Generate a style-anchor background first and pass it via `--image` (or connect nodes on the Canvas board) so subsequent rooms and times of day match. Save as `assets/bg/<id>.webp` (or `.png`/`.jpg` and write the extension in the script).
   - CG & evidence close-ups: full-screen (`@cg <id>`) or picture-in-picture evidence cards (`@inspect <id>`), saved as `assets/cg/<id>.webp`. The LivLiv characters' licence doesn't cover making new pictures from them, so ask the person before making CG of a LivLiv character.
   - Music & sound: loops for `@bgm` (`assets/bgm/<id>.mp3`), ambience for `@bgs` (`assets/bgs/<id>.mp3`), short sounds for `@se` (`assets/se/<id>.mp3`).
   - Voices: generate speech for a line (`omg gen audio "<line>" --speech --save-as assets/voice/<id>.mp3`) and add `voice=<id>` to the line: `濑名[smile, voice=sena_012]: …`. With LivLiv Player 0.7.3, Chinese voiced lines automatically align rounded (`o`/`u`), spread (`i`/`e`) and bilabial (`b`/`p`/`m`/`f`) mouth visemes to the script text and audio. Give each character one consistent voice.
6. **Check.** Run `omg galgame check` (or `node engine/check.mjs`) after every change to the story or characters and fix every error. Treat warnings as things to look at: a long line, a scene nothing leads to, a scene that runs on into the next.
7. **Playtest.** Run `omg play` (and test routes interactively in the preview). Walk each route to its ending and check screens for character framing, text box fit, choice/hotspot placement, and background lighting. See "Playtesting" below.

## The look

`theme.css` holds the colours, fonts, sizes and shapes of the text box, name plate, choices, menus and title screen. Change the variables there to restyle the game; keep the class names. `game.json` sets the title screen's `titleBackground`, `titleLight`, `titleWeather` and `titleMusic`, and `"orientation": "portrait"` makes a phone-shaped game.

Character placement: `pos=left|center|right|farleft|farright` or a number from -1 to 1. A character's default size and height are `"scale"` (0.9) and `"y"` (-0.04, shares of the screen, up is positive) in `characters.json`; full-body characters show from the head to the knees (`"fit": "knee"`, or `"whole"`, `"frame"`), and `@show <name> fit=whole` changes it for a scene.

## Playtesting

The runtime exposes both `window.__OHMYGAME_PLAYTEST__` (captured automatically in `omg play` `report.state`) and `window.galgame` for scripted route walkthroughs:

- `omg play` reports `title`, `mode` (`title`, `play`, `menu`, `ending`), `scene`, `file`, `line`, `speaker`, `text`, `typing`, `choices`, `stage` (`bg`, `cg`, `inspect`, `light`, `weather`, `bgm`, `characters`), `clues`, `vars`, and `problems`.
- `galgame.start("scene")` starts a new game at a scene (or the start scene without one).
- `galgame.where()` returns `{ mode, scene, file, line, text, choices }`.
- `galgame.next()` advances to the next line (or finishes typing the current line); `galgame.choose(i)` picks the `i`-th visible choice.
- `galgame.problems` lists lines the engine couldn't parse.

Opening the game with `?scene=name` starts that scene directly, with the variables `game.json` starts with. Use it (`omg play --path "/?scene=prologue"`) to inspect or screenshot a scene without clicking from the title screen.

## Credits

The LivLiv characters are free to use in a game with credit. Keep `"角色：LivLiv（livliv.ai）"` (or an English `"Characters: LivLiv (livliv.ai)"`) in `game.json` `"credits"` while any LivLiv character is in `characters.json`, and leave the LivLiv mark the player draws in the corner. They may not be used in sexual, violent, discriminatory, fraudulent or political-propaganda content.
