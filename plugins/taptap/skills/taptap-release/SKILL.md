---
name: taptap-release
description: Check TapTap store readiness, bind Spark builds, run precheck, and submit approved games for TapTap review through the taptap plugin.
metadata:
  ohmygame-title: TapTap Store Release
  ohmygame-title-zh-CN: TapTap 商店上架与提审
  ohmygame-description-zh-CN: 通过 taptap 插件检查商店就绪度、绑定 Spark 版本、运行预检并在明确确认后提交审核。
  ohmygame-categories: publishing
---

# TapTap Store Release

Use the `taptap` plugin catalog commands (`omg taptap …`, or MCP `taptap_*`) rather than running raw `taptap-cli` in the shell so review actions run cleanly in sandboxed agents and respect OhMyGame's `public` confirmation gate.

## 1. Environment & sign-in

1. Run `omg taptap status` first.
2. If `@taptap/cli` is missing or too old, run `omg taptap prepare` (or `omg taptap prepare --upgrade`). Never ask the person for access tokens or print credentials.
3. If signed out, run `omg taptap login`, present the returned `verificationUrl` clearly to the person (without Markdown link wrapping), wait for them to approve in the browser, and finish with `omg taptap login-finish`.

## 2. Link developer & game (never guess IDs)

1. If the project is not linked in `.taptap/project.json`, run `omg taptap apps` to list developer accounts, then `omg taptap apps --dev-id <devId>` to list candidate games.
2. Present candidate names, IDs, and review statuses and let the person choose explicitly—even when only one candidate or a Maker `.project/project.json` hint exists—then link with `omg taptap connect --dev-id <devId> --app-id <appId>`.

## 3. Readiness & Maker Spark builds

1. Run `omg taptap readiness` to inspect draft blockers, warnings, qualification status, and bound packages.
2. For TapTap Maker projects, keep **Maker project ID**, **TapTap store app ID**, and **Spark `version_code`** distinct:
   - If a new Spark build is needed, use `omg taptap-maker publish maker_build_current_directory --yes` (and `omg taptap-maker sync` if Maker pushed a follow-up commit).
   - Binding a Maker project (`omg taptap bind-spark-project`) is **irreversible** and `public`-gated; binding a ready Spark version (`omg taptap bind-spark-version`) is also `public`-gated. Only run after explicit user confirmation.
   - If `SCE_AGREEMENT_REQUIRED` is reported, show the agreement name and official URL (`https://www.taptap.cn/doc/ugcgame-agreement`) and guide the person to accept it in TapTap Developer Center before re-checking readiness.
3. Store screenshots and gameplay video must be real game captures with no watermarks or prohibited copy.

## 4. Precheck & review submission (explicit approval required)

- Generic requests ("check readiness", "prepare store listing", "update build") do **not** authorize review submission. Wait for explicit intent to submit for review.
- Run `omg taptap precheck --schedule immediate|manual|scheduled_exact [--release-time <unixSec>]` (for `scheduled_exact`, `releaseTime` must be at least 6 hours ahead).
- Report `blockers`, `warnings`, and `preauditStatus` separately:
  - `passed` + no blockers → ready for confirmation.
  - `rejected` → advisory content warning (may be rejected during human review); ask explicitly before passing `--allow-warnings`.
  - `unavailable` → machine pre-audit service did not produce a verdict (**not** a content rejection; do not ask the person to rewrite materials—offer retrying precheck or passing `--allow-warnings` to submit directly).
- Only after explicit approval, call `omg taptap submit-review` with the exact fields from the precheck plan (`--plan`, `--dev-id`, `--app-id`, `--app-name`, `--version-id`, `--revision`, `--schedule`, `--yes`).
- If submission ends with an uncertain/timeout outcome, **never** resubmit blindly—run `omg taptap review-status` first to reconcile remote version state. Remember `schedule_cancelled` is a cancelled schedule, not a review rejection.
