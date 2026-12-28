# Live & Native Playtest Reference

Use live playtesting whenever the player wants to watch you explore, reason, and
test a game in real time, and apply the structured playtest protocol below so
every run validates real playability—not just whether the page loaded.

## Commands

- `omg playtest start [--goal "..."] [--path /] [--window <id>] [--width 960] [--height 640] [--record] [--think-pause]`
  Opens a persistent live session streamed to the Playtest panel. `--think-pause`
  is off by default; enable it only for fast action games that kill the player
  between turns.
- `omg playtest act --thought "<1 sentence>" --step "<step>" [--step ...] [--until '{...}']`
  Runs a burst of actions, narrates `thought` live, and returns the updated
  frame (inline image in MCP), incremental element diff (`+@id`, `~@id`, `-@id`),
  delta errors, game state, and any live `Player nudges`.
- `omg playtest observe [--full-elements]`
  Reads the latest frame, state, and nudges without sending input.
- `omg playtest control --action pause|resume|takeover|handback|nudge|mark|think_pause`
  Controls an active session. When the player pauses or takes over, all held
  keys are released automatically.
- `omg playtest stop [--note "..."]`
  Releases all held inputs, saves `.ohmygame/playtest/<run>/report.json`, and
  closes the session.
- `omg playtest windows` / `omg playtest consent`
  Lists open native game/engine windows (Godot, Unity, TapTap Maker, standalone
  builds) and manages per-app (Bundle ID / executable path) consent.

## Step Syntax

- `click @<id>` — click a numbered element from the latest observation (with post-glide drift check; throws `TARGET_DRIFTED` if it moves away).
- `click <x> <y>` / `click <css selector>`
- `move <x> <y>` — move pointer to viewport coordinates.
- `move_rel <dx> <dy> [steps]` — relative mouse movement for 3D Pointer Lock cameras and native 3D viewports.
- `drag <x1> <y1> <x2> <y2>` — press, glide, and release.
- `press <key>[+<key>]`, `hold <key>[+<key>] <ms>`, `key_down <key>`, `key_up <key>`, `type <text>`
- `wait <ms>` / `wait <selector>`, `expect visible|focused|text ...`, `shot`

## Structured Playtest Protocol

Do not stop after clicking "Start" once. Walk through four stages when the game
supports them:

1. **Boot & Entry Gate**: Verify clean load with 0 page errors, 0 failed asset
   loads, visible title/start UI, and working entry into gameplay.
2. **Active Core Loop (Controls, 3C & Progression)**: Exercise every primary
   control (movement, aim/camera, jump/fire/interact, pause/menu), confirm
   responsive feedback (visual/HUD/score/state changes), and push toward a real
   progression milestone (wave clear, level transition, or win state).
3. **Idle / Loss & Restart Gate**: Let hazards hit the player (or stay idle) to
   verify the game reaches a clean game-over/failure state instead of stalling
   or throwing exceptions, then verify that Restart/Retry cleanly resets score,
   entities, timers, and input focus.
4. **Layout & Device Gate** (when mobile/portrait or responsive UI matters):
   Run a quick check at mobile dimensions (`--width 390 --height 844`) to catch
   overflow, clipped HUDs, overlapping buttons, or unreachable controls.

## Three-Dimension Verdict Rubric

End every playtest with a concise report covering three dimensions:

1. **Runtime & Build Health**: Page errors, console errors, failed asset loads,
   frozen loops, stuck keys/focus, or broken restarts.
2. **Visual & 3C Usability**: Rendering clarity, HUD readability, viewport fit,
   collision/hitbox fairness, camera/control responsiveness, and feedback juice.
3. **Gameplay & Intent Alignment**: Whether rules, mechanics, pacing, win/loss
   conditions, and difficulty match what the creator asked for.

For each defect found, give **reproduction steps**, **observed vs expected
behavior**, and the **root cause** (never patch symptoms blindly; after fixing
code when asked, re-run the exact playtest scenario that failed to prove the
fix).

## Recommended State Hook (`window.__OHMYGAME_PLAYTEST__`)

When building or instrumenting single-player web games, expose a lightweight,
read-only snapshot function so both live and headless playtests can verify
invariants accurately:

```js
window.__OHMYGAME_PLAYTEST__ = () => ({
  phase: state.phase, // "title" | "playing" | "paused" | "gameover" | "victory"
  score: state.score,
  lives: state.lives,
  level: state.level,
  over: state.over,
  won: state.won,
  entities: state.enemies.length,
});
```

Keep it pure (no side effects on read) and compact. In OhMyGame SDK multiplayer
games, never overwrite `window.__OHMYGAME_PLAYTEST__.snapshot()`.

## Fast Gameplay Habits

1. Batch **3–6 cohesive actions per turn** rather than one keypress per turn.
2. Use `--until '{"stateChanged":true,"maxMs":3000}'` or `selectorVisible` to loop movement/actions at full frame rate inside the game until something actually happens.
3. Rely on incremental element diffs (`+@id` / `~@id` / `-@id`) and inline MCP frames instead of extra `Read` calls.
4. Always prioritize any returned `Player nudges`, and if `TARGET_DRIFTED` or `WINDOW_CHANGED` occurs, re-observe before clicking again.
5. During a pure playtest request, do not edit game source files unless the player asks you to fix issues afterwards.
