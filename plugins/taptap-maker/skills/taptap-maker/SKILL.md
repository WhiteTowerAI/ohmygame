---
name: taptap-maker
description: Build TapTap Maker games (UrhoX and Lua) with Maker tools, preview in Maker Runtime, and submit approved Spark builds. Use in projects with .maker-mcp/config.json or when building for TapTap Maker.
metadata:
  ohmygame-title: TapTap Maker
  ohmygame-title-zh-CN: TapTap Maker 游戏开发
  ohmygame-description-zh-CN: 使用 UrhoX 和 Lua 开发 TapTap Maker 游戏，调用 Maker 工具、在 Maker Runtime 试玩并按需提交构建。
---

# TapTap Maker

TapTap Maker games use UrhoX and Lua. Once the project is connected, read Maker's `AGENTS.md` and only the relevant `.agents/skills/*/SKILL.md` files for the current task.

- **Status & setup**: run `omg taptap-maker status` first. If Maker is not prepared, signed in, or connected, guide the person in the TapTap Maker panel (or run `omg taptap-maker prepare [--upgrade]`, `sign-in`, `projects`, `connect <id>`, or `create <name> --yes` only when asked). Never ask for tokens, run Maker's installers/upgrades directly, run destructive Git resets, or edit dev kit files.
- **Preview**: `omg taptap-maker preview status|start|refresh|stop|logs|install`. The game runs in Maker Runtime's own window, not OhMyGame's Game tab. `refresh` reloads with latest files and resets state. Don't start a preview the person stopped, stop previews you started for checks, read `logs` for Lua errors, and report any inputs you couldn't exercise.
- **Maker tools & resources**: run `omg taptap-maker tools` to inspect available tools and their input schemas, then `omg taptap-maker tool <name> --arguments '<valid-json>'` (audited tools only). When a tool references a `maker://` guide, list guides with `omg taptap-maker resources` and read them with `omg taptap-maker resource <uri>`.
- **Spark builds & sync**: `omg taptap-maker publish maker_build_current_directory --yes` is a **public** action that commits and pushes `main` to build a Spark package—run it only when the person explicitly asks to submit a build (it does not submit to the TapTap Store). If `syncPending` is reported (for example after a first build adds `.project/project.json`), run `omg taptap-maker sync` (never generic `git push` or destructive resets).
- **TapTap Store release & review**: use the standalone `taptap` plugin (`omg taptap status` / `omg taptap readiness` / `omg taptap precheck` / `omg taptap submit-review`; if not installed, guide the person to run `omg plugin add taptap` or install **TapTap Developer** from **Plugins › Discover**).
