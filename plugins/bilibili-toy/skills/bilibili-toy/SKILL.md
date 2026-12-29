---
name: bilibili-toy
description: Adapt a web game for Bilibili Toy (window.toy SDK and packaging rules), pack, preview, and publish approved updates with the bilibili-toy plugin.
metadata:
  ohmygame-title: Bilibili Toy
  ohmygame-title-zh-CN: B 站 Toy 适配与发布
  ohmygame-description-zh-CN: 为网页游戏适配 B 站 Toy 的路径与 window.toy SDK，检查打包、生成预览，并在确认后提交审核或绑定视频。
  ohmygame-categories: publishing
---

# Bilibili Toy

Use the `bilibili-toy` plugin commands (`omg bilibili-toy …`, or MCP `bilibili_toy_*`) rather than running `toy` directly so builds run through OhMyGame's web export and work in sandboxed agents.

## 1. Make the web build Toy-compatible

- **Relative paths only**: Toys are served under `/toy/<slug>/`. Never use root-absolute paths (`/assets/…`) for local assets in HTML, CSS, or JS; in Vite set `base: "./"`.
- **Size & image caps**: keep uncompressed `index.html` at or under **1 MiB** (split inline JS/CSS/data URLs into files) and every image side **under 10,000 px**.
- **Skipped file types**: Bilibili Toy only packages allowed web/media extensions—formats like `.tmj`, `.glb`, `.gal`, and `.livliv` are skipped by `pack`. Inspect every skipped file reported by `omg bilibili-toy pack`; if a skipped file is required at runtime, convert/bundle it into a supported format before uploading.

## 2. Integrate the Toy JS SDK with local fallback

Read [references/sdk.md](references/sdk.md) when integrating `window.toy` (container/viewport, user profile, cloud/shared storage, leaderboards, share, or input safety).

- Wrap `window.toy` behind a thin project adapter (for example `src/platform/toy.js`) that feature-detects each method (`typeof window.toy?.<method> === "function"`).
- Keep local play working outside the Bilibili container (`localStorage` for saves, clear offline/guest state for leaderboards and identity) without fabricating successful cloud sync or authenticated profiles.
- Cloud/shared storage and leaderboards share a per-Toy QPS cap (error `307044`): cache locally, batch checkpoint writes, and back off on `307044`.

## 3. Safe publish workflow

1. **Check environment**: run `omg bilibili-toy status`. If `toy` is missing or signed out, tell the person how to install it and run `toy login` in their terminal (`omg bilibili-toy pack` still works offline).
2. **Pack & precheck**: run `omg bilibili-toy pack`, fix every error, and review warnings and skipped files.
3. **Preview first**: run `omg bilibili-toy preview` (with `--title`, `--category`, `--slug` for a new Toy, or `--id <id>` for an existing Toy). Share the preview URL and wait for explicit approval.
4. **Confirm & submit (public — requires `--yes` after approval)**:
   - New Toy: `omg bilibili-toy publish --title … --category … --slug … --yes` (slugs cannot be changed after publish; add `--watermark` if players can draw freeform).
   - Existing Toy: `omg bilibili-toy update [--id <id>] --yes` (pass `--id` if not linked in `.ohmygame/bilibili-toy.json`, or `--metadata-only` for metadata-only edits).
   - If packaged files or cover/icon assets change after preview, re-run `preview` before `publish`/`update` (mismatched package fingerprints are rejected).
5. **Post-publish**: `omg bilibili-toy review` checks review status, `omg bilibili-toy stats` reads PV/UV/retention, and `omg bilibili-toy videos --mine` + `omg bilibili-toy bind <BV> --yes` (public, requires approval) binds a video.
