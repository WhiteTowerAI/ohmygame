# The .gal script format

A story is one or more `.gal` files loaded in the order listed in `game.json` `"story"`. Each file holds scenes executed top to bottom. Lines starting with `#` or `//` are comments; blank lines are ignored.

```
=== scene: shrine_choice ===
@bg shrine_dusk light=dusk fade=800 wait=true
@weather petals
@show 小春 pos=center expr=smile
小春: 满月的夜晚，总想送你一份小小的心意。
@camera zoom=1.12 target=小春 duration=700
@act 小春 perk strength=0.8
小春[shy]: 选哪一件好呢……[wait=300]你觉得呢？
? 祈福红绳小铜铃 -> night_bell { gift = "bell" }
? 春樱煎茶 -> night_tea { gift = "tea" }
```

## Scenes

`=== scene: name ===` (or `=== name ===`) starts a scene. Names start with an ASCII letter/digit or `_`, followed by ASCII letters/digits, `_`, `.`, or `-`. End every scene with a jump, choice, or `@end`; otherwise execution falls through to the next scene (even across story files).

## Lines

- `name: text` — a character in `characters.json` speaks (displayed in their `color`; display name may be translated via `story/i18n.json`). A leading word with a colon that matches no character parses as narration (the checker warns if it looks like a mistyped name).
- `name[expr]: text` — speaks with that expression (persists until changed; supported expressions depend on the actor's model or sprite map).
- `name[expr, voice=file]: text` — plays `assets/voice/file.mp3` (write an explicit extension for other formats).
- `: text` or a line with no speaker — narration.
- `[wait=300]` inside a line pauses typewriter reveal by that many milliseconds (skipped on fast-forward or when translated text replaces the source line).

Keep lines concise enough for the dialogue box (checker defaults: ~90 chars landscape, ~70 portrait). Split long speeches into multiple lines.

## Choices and scene hotspots

Consecutive `?` lines form one choice menu:

```
? 祈福红绳小铜铃 -> night_bell { gift = "bell" }
? 春樱煎茶 -> night_tea { gift = "tea" }
? 再聊一会儿 -> extra_scene if gift == "bell"
```

Format: `? text -> target`, optional `{ assignments separated by ; }`, optional `if condition`. Ensure every reachable menu has at least one visible option.

To pin choices as spatial hotspots over the stage, place `@hotspot <optionIndex> x=<0-100> y=<0-100> [label="…"]` right before the `?` block (`optionIndex` is 0-based into the raw `?` lines before `if` filtering; pinned options replace their menu button):

```
@hotspot 0 x=52 y=64 label="调查沙漏"
@hotspot 1 x=24 y=42 label="检查天窗"
? 调查碎裂的沙漏 -> check_hourglass { found_hourglass = true }
? 检查破损的天窗 -> check_skylight
```

## Flow and variables

| Line | Does |
| --- | --- |
| `-> scene` or `@jump scene` | jump to a scene |
| `@if condition -> scene` | jump when condition holds, else continue |
| `@set name = value`, `+=`, `-=` | update a variable |
| `@end id title="…"` | record the ending and show the ending overlay (player clicks to return to title) |

Variables hold numbers, `true`/`false`, or `"strings"`; names start with a letter or `_` and may contain dots as flat keys (`affinity.sena`). Initialize every variable in `game.json` `"vars"`. Conditions support `== != < <= > >= && || !`, `+ - * / %`, and parentheses.

## Stage directions

Options use `key=value` (quote values with spaces). Times are milliseconds. Asset IDs without folder/extension resolve in their default folder and extension (`shrine_dusk` → `assets/bg/shrine_dusk.webp`, `ending_bell.wav` → `assets/se/ending_bell.wav`).

| Command | Does |
| --- | --- |
| `@bg id [fade=600] [light=…] [wait=true]` | change background (`off` for black); pass `wait=true` to hold until the fade completes (bare `wait` does not wait) |
| `@light day\|sunset\|dusk\|night\|indoor\|rain\|none` | tint stage lighting for time/place |
| `@weather petals\|rain\|snow\|embers\|off [amount=1]` | falling petals, rain, snow, or embers |
| `@show name [pos=center] [expr=…] [fade=350] [zoom=…] [y=…] [fit=…]` | bring a character on stage (waits for actor load); `fit=frame\|knee\|whole` adjusts framing where supported |
| `@hide name [fade=300]` | hide a character |
| `@expr name expr [weight=1] [speed=1] [blink=true]` | change expression without speaking (`speed`: 0.25–4, `0` immediate) |
| `@act name <move> [strength=1]` | play one of the 31 character moves below |
| `@toggle name slot [on\|off]` | switch a model's declared toggle slot (LivLiv models with toggle slots) |
| `@look name player\|away\|left\|right\|free\|<other name>` | direct gaze (LivLiv models) |
| `@doze name` / `@doze name off` | doze off or wake up (LivLiv models) |
| `@move name pos=… [duration=500]` | slide character to a new horizontal position |
| `@camera zoom=1.15 target=name [duration=600] [x=…] [y=…]` / `@camera reset` | push in on a character/point or reset |
| `@shake [strength=1] [duration=400]` | shake the screen |
| `@flash [color=#fff] [duration=400]` | screen flash |
| `@cg id [fade=600]` / `@cg off` | full-screen event CG (`assets/cg/<id>.webp`) |
| `@inspect id [x=50] [y=50] [zoom=1] [label="…"] [detail="…"]` / `@inspect off` | show/dismiss a zoomable evidence card (`assets/cg/<id>.webp`) |
| `@clue id [title="…"] [desc="…"] [img=…] [x=50] [y=50] [zoom=1]` | add/update an entry in the player's Clues drawer (separate from story vars) |
| `@banner "title" [sub="…"] [color=#df6c96] [duration=1300]` | flash a phase/rebuttal banner |
| `@hud [place="…"] [time="…"]` / `@hud clear` | show, update, or clear the top-left location/time text pill and Clues counter |
| `@hotspot index [x=50] [y=50] [label="…"]` | pin the 0-based unfiltered `index`-th option of the upcoming `?` menu onto `(x%, y%)` |
| `@bgm id [fade=800] [volume=1]` / `@bgm stop` | looped background music |
| `@bgs id [fade=800] [volume=1]` / `@bgs stop` | looped ambient sound |
| `@se id [volume=1]` | one-shot sound effect |
| `@wait 500` | pause execution |

### Character moves (`@act name <move>`)

- **Core**: `nod`, `shake`, `tilt`, `hop`, `shy`
- **Happy / warm**: `perk`, `lean`, `wink`, `bounce`, `laugh`
- **Shy / hesitant**: `fidget`, `turnAway`, `lookAway`
- **Surprised / impact**: `startle`, `gasp`, `blinks`, `flinch`, `tremble`
- **Sad / quiet**: `droop`, `downcast`, `sigh`, `closeEyes`
- **Angry / proud / thinking**: `huff`, `glare`, `smug`, `ponder`, `skeptical`, `squint`
- **Staging / distance**: `bow`, `approach`, `stepBack`

Directions execute in order and most animations overlap (e.g. `@camera` and `@act` on the same beat). Dialogue lines, choices, `@wait`, `@bg … wait=true`, and actor loading in `@show` pause progression until ready.
