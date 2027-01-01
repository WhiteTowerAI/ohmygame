---
name: unity-game
description: "Build, edit, compile-check, test, and WebGL-playtest Unity projects (ProjectSettings/ProjectVersion.txt, Assets/, C#, scenes, prefabs, Test Framework) with the unity plugin. Use on Unity games; skip Godot, Unreal, Cocos, or plain HTML5 projects."
metadata:
  ohmygame-title: Unity Game
  ohmygame-title-zh-CN: Unity 游戏开发
  ohmygame-description: "Workflow and guardrails for editing, compile-checking, testing, and WebGL playtesting Unity projects with the unity plugin."
  ohmygame-description-zh-CN: "使用 unity 插件开发、编译检查、运行测试并 WebGL 试玩 Unity 项目的规范与工作流。"
  ohmygame-categories: engines testing
---

# Unity Game

Use the `unity` plugin catalog commands (`omg unity <cmd>`, or MCP `unity_<cmd>` when `ohmygame` MCP tools are available) instead of invoking the Unity binary directly in the shell so exact Editor version matching, lock/license diagnostics, and sandboxed execution work reliably.

## Commands

| CLI | MCP | Purpose |
| --- | --- | --- |
| `omg unity status` | `unity_status` | Match `ProjectSettings/ProjectVersion.txt` against installed Unity Editors (or return the Unity Hub install URL) |
| `omg unity check` | `unity_check` | Headless (`-batchmode -nographics -quit`) asset import and C# compile check |
| `omg unity test [--platform …] [--filter …]` | `unity_test` | Headless (`-nographics`) Unity Test Framework run (`EditMode` default, or `PlayMode`) |
| `omg unity export` | `unity_export` | Build uncompressed WebGL into `.ohmygame/build/web/` (direct use only to isolate build failures) |
| `omg unity open` | `unity_open` | Open the project in its matched Unity Editor GUI (detached) |
| `omg play` / `omg preview` | `play` / `preview` | Auto-build WebGL when stale and run automated browser playtests or live preview |
| `omg job wait <id>` | `job_wait` | Wait on a pending job ID returned after the 45 s wait window |
| `omg share publish` | `share` | Package and publish a WebGL build (preview first; pass `--yes` only after explicit approval) |

## Environment & Editor Lock

1. **Verify the pinned Editor first**: Run `omg unity status`. If the exact `m_EditorVersion` in `ProjectSettings/ProjectVersion.txt` is not installed, surface the returned install URL (`unityhub://…` or Unity's release archive link) and stop. **Never** edit `ProjectSettings/ProjectVersion.txt` to fake a version match—opening a project in another Unity version upgrades and re-serializes assets.
2. **Custom Unity install paths (`omg plugin program` is human-only)**: Agents cannot call `omg plugin program` (`agents: false`). If Unity is installed outside standard Unity Hub locations, ask the user to set the binary in **Plugins › Unity › Settings** or run `omg plugin program unity unity <path>` in their terminal.
3. **Single-instance lock & serialization**: `check`, `test`, `export`, and stale `omg play` / `omg preview` run Unity in `-batchmode` and fail if the Unity Editor GUI or another batch run already holds the project lock.
   - Never run Unity commands in parallel.
   - Cold asset imports, test runs, and first WebGL builds routinely exceed 45 s and return a pending job ID (exit 5 in CLI). Wait with `omg job wait <id>` (MCP: `job_wait`) until it finishes—never launch a second Unity command while one is still running.
   - Only call `omg unity open` after headless checks complete or when the user asks to open the Editor. If the Editor is already open, ask the user to save and close it before running headless checks.

## Project Editing Invariants

- **`.meta` GUID preservation**: Unity binds scenes, prefabs, scripts, and assets by the `guid` in each paired `.meta` file. Never delete, move, or rename an asset or `.cs` file without deleting, moving, or renaming its paired `.meta` file alongside it, and never copy, duplicate, or invent GUIDs. Creating a brand-new `.cs` file (or asset) without a `.meta` is safe—Unity generates one on the next `omg unity check`.
- **YAML safety (`.unity`, `.prefab`, `.asset`, `.mat`, `ProjectSettings/*.asset`)**: Make only minimal, surgical edits that preserve `fileID`, `guid`, class IDs, `!u!` tags, and indentation. Avoid hand-authoring complex scenes or prefab hierarchies from scratch—prefer C# runtime setup, an Editor script under `Editor/`, or asking the user to inspect visually via `omg unity open`.
- **Assembly Definitions (`.asmdef`) & `UnityEditor` guards**: Check `.asmdef` `references` before moving scripts across assemblies or referencing Unity packages (such as Input System, TextMeshPro, or URP). Keep all `UnityEditor` APIs strictly inside Editor-only assemblies (`"includePlatforms": ["Editor"]`, or an `Editor/` folder not nested under a parent `.asmdef`) or `#if UNITY_EDITOR` guards—otherwise `omg unity check` can pass while WebGL player builds fail.
- **Managed & generated folders**: Never edit `Packages/ai.ohmygame.webbuild/` (auto-managed by `unity_export`) or generated cache folders (`Library/`, `Temp/`, `Logs/`, `obj/`, `UserSettings/`, `MemoryCaptures/`, `.ohmygame/build/`).
- **Render pipeline hygiene (Built-in / URP / HDRP)**: Inspect `Packages/manifest.json` and `ProjectSettings/GraphicsSettings.asset` before creating shaders, materials, lights, or camera/post-processing components so you do not mix Built-in (`Standard`) assets with URP (`Universal Render Pipeline/Lit`, `UniversalAdditionalCameraData`, Volume profiles) or HDRP (HDRP does not support WebGL).

## Verification Loop (Fast → Thorough)

Run checks in order so fast failures surface before multi-minute WebGL builds:

1. **Compile check (`omg unity check`)**: Run after a coherent batch of C# or `.asmdef` edits.
   - `unity_check` resolves normally even when compilation fails. Always confirm `data.exitCode === 0`—an empty `data.errors` array is not sufficient because `.asmdef`, package, or Editor errors may not match the C# error regex. On non-zero `exitCode`, inspect `data.output`.
2. **Automated tests (`omg unity test`)**: Run `omg unity test --platform EditMode` (and `--platform PlayMode` when applicable; pass `--filter <expr>` for tight iteration).
   - Always confirm `exitCode === 0`, `failed === 0`, `total > 0`, **and** `passed > 0` (report any `skipped` tests explicitly)—a mistyped `--filter`, wrong platform, or missing test `.asmdef` silently runs 0 tests.
   - `unity_test` always passes `-nographics`, so keep automated tests headless-safe (gameplay logic, state machines, math, physics, serialization) rather than GPU readback or rendering assertions.
3. **Playable WebGL check (`omg play` / `omg preview`)**:
   - Prefer **`omg play`** (automated input, screenshots, and console/page/load error checks) or **`omg preview`** directly instead of running `omg unity export` beforehand: OhMyGame builds WebGL automatically when stale and snapshots post-build timestamps cleanly, whereas a manual `omg unity export` restores `PlayerSettings.WebGL.compressionFormat` in `Builder.cs`'s `finally` block after writing `index.html`, which can leave `ProjectSettings/ProjectSettings.asset` newer and trigger a redundant second WebGL build on the next `omg play`/`omg preview`. Reserve direct `omg unity export` for isolating build failures without launching a browser.
   - Ensure at least one valid scene is enabled in `ProjectSettings/EditorBuildSettings.asset` (otherwise `Builder.cs` falls back to the first `t:Scene` under `Assets`, or exits `2` if none exist).

## WebGL & Playtest Constraints

- **WebGL-safe runtime code**: Avoid `System.Threading` background threads, direct desktop `System.IO.File` disk paths, native desktop `.dll`/`.so`/`.dylib` plugins, and raw `System.Net.Sockets` (use `UnityWebRequest` or WebSockets; store small saves via `PlayerPrefs`). Browser audio unlocks only after a user gesture.
- **Driving Unity WebGL with `omg play`**:
  - Give WASM compilation and Unity startup enough settle time (for example `--settle 8000` or an initial `wait` step) so screenshots and inputs do not fire on the loading screen.
  - Plugin web builds omit OhMyGame's injected web bridge (`bridge: false`), and Unity renders to a `<canvas>`. Click canvas coordinates to focus keyboard input when needed, and drive playtests with keyboard/mouse steps (`press`, `hold`, `click <x> <y>`).
  - To return structured game state in `omg play`, add an `Assets/Plugins/WebGL/*.jslib` plugin defining a `window.__OHMYGAME_PLAYTEST__` function (returning a small plain JSON object) updated from C# via `[DllImport("__Internal")]` under `#if UNITY_WEBGL && !UNITY_EDITOR`.
- **Sharing (`omg share publish`)**: Keep textures and audio compressed in Unity import settings so the packaged WebGL build stays within OhMyGame's **100 MiB** share zip limit. Preview without `--yes` first, and never pass `--yes` without explicit user confirmation.
