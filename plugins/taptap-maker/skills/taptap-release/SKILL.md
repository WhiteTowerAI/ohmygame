---
name: taptap-release
description: Prepare a connected TapTap Maker game's TapTap store listing (icon, banners, screenshots, copy, qualifications, Spark version, precheck) and guide review submission with taptap-cli.
metadata:
  ohmygame-title: TapTap Store Release
  ohmygame-title-zh-CN: TapTap 商店上架
  ohmygame-description-zh-CN: 为已关联的 TapTap Maker 游戏准备商店素材与资料、核对 Spark 版本并配合 taptap-cli 完成提审前检查。
---

# TapTap release

TapTap Maker builds Spark packages; `taptap-cli` (`@taptap/cli`) manages the TapTap store page and review workflow (note: `taptap-cli` runs outside OhMyGame's plugin catalog, so ask before installing or running networked commands).

- **Environment & auth**: check `taptap-cli version` and `taptap-cli auth status`. If signed out, run device login (`taptap-cli auth login --no-wait --json` and complete with `--device-code`), share only the login URL/user code with the person, and never print or ask for credentials. Read only the relevant `taptap-cli skills read <name>`, `--help`, or `taptap-cli schema` for current field rules.
- **Package & assets**: identify the TapTap app holding this project's Spark builds and verify the target Spark version before editing store fields. If Maker added a follow-up commit after a build, sync with `omg taptap-maker sync` (not raw `git pull`). Use real game captures for screenshots/video, keep watermarks and prohibited text out of store art, and read back remote state before retrying any ambiguous upload.
- **Explicit approval**: present proposed store changes together before mutating. Treat legal agreements, qualifications (including AI disclosure), version binding, `--yes` writes, release scheduling, and review submission as separate explicitly authorized actions—only submit after precheck passes and the person explicitly approves.
