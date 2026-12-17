---
name: taptap-maker
description: Work on a TapTap Maker game (UrhoX and Lua) with Maker's own tools, run it in Maker Runtime's window, and submit a Maker build when asked. Use in a project with .maker-mcp/config.json, or when asked to make a TapTap Maker game.
---

# TapTap Maker

Maker games are UrhoX and Lua. The TapTap Maker plugin runs Maker's own CLI for you; read the project's AGENTS.md (Maker writes its rules there) and its `.agents/skills/*/SKILL.md` first.

- **Ready?** `omg taptap-maker status`. When Maker isn't prepared, signed in or connected, tell the person to do it in the TapTap Maker panel (or `prepare`, `sign-in`, `create <name>`, `connect <id>`). Never ask for tokens, run Maker's installers, `init` or upgrades yourself, or change a connection, the Git history or the dev kit's files.
- **Preview:** `omg taptap-maker preview start|refresh|stop|status|logs`. The game runs in its own window, not in Next's Game tab. `refresh` starts it again with the latest files (its state starts over). Don't start a preview the person stopped; stop the ones you start for a check. Read `logs` for Lua errors, and run the project's Lua checks as its Skills say. Say which inputs you couldn't try.
- **Maker's tools & guides:** `omg taptap-maker tools` lists tools (images, sounds, music, voices, 3D, video…) with their inputs; `omg taptap-maker tool <name> --arguments '{...}'` runs one in this project. When a Maker tool references a `maker://` guide (such as `maker://ads-integration-guide`), list guides with `omg taptap-maker resources` and read them with `omg taptap-maker resource <uri>`.
- **Builds & sync:** only when asked to submit or build: `omg taptap-maker publish maker_build_current_directory`. It commits and pushes `main` first, then checks if Maker added a follow-up commit (such as `.project/project.json` on the first build). When a follow-up commit is pending, run `omg taptap-maker sync` to pull it cleanly (never run generic `git push` or destructive resets). If the outcome is unclear, check before trying again; give the person the build's page it answers. For the TapTap store page and review, use the `taptap-release` Skill.
