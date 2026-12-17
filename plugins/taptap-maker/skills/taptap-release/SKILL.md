---
name: taptap-release
description: Prepare and submit a connected TapTap Maker game's TapTap store page with taptap-cli: icon, banners, screenshots, listing text, agreements, Spark version, precheck, review and release time. Use when asked to release a Maker game on TapTap.
---

# TapTap release

Maker builds Spark packages; `taptap-cli` (`@taptap/cli`) manages the TapTap store page and the review.

- **CLI and its Skills:** check `taptap-cli version` and `taptap-cli auth status` (ask before installing it; sign in with `taptap-cli auth login --no-wait --json` and give the person the address, never asking for credentials). Read `taptap-cli skills list`, then `taptap-cli skills read <name>`, `--help` and `taptap-cli schema` for the current field rules.
- **Maker:** find the app that holds this project's Maker packages (duplicate empty drafts can only be deleted in the web console) and bind the Spark version. If there is none, make one with `omg taptap-maker publish generate_test_qrcode` only when the person agrees, check it in the CLI's package list, and `git pull` any commit Maker added before changing files. Use real captures of the game for screenshots and video; keep watermarks and forbidden text out of generated icons and banners; give uploads ASCII file names (others fail with HTTP 500 `ambiguous_outcome`; read the state back before retrying).
- **Ask first:** show every change before making it. Sign agreements, fill in qualifications (including the AI disclosure), bind versions, pass `--yes` or submit for review only when the person says so, after the CLI's precheck and with any release time set.
