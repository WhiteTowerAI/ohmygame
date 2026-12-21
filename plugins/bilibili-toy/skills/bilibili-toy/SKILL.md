---
name: bilibili-toy
description: Prepare, integrate the Toy JS SDK (window.toy), pack, preview, and publish a web game to Bilibili Toy using the bilibili-toy plugin. Use when targeting Bilibili Toy (bilibili.com/toy).
metadata:
  ohmygame-title: Bilibili Toy
  ohmygame-title-zh-CN: B 站 Toy 发布与 SDK 适配
  ohmygame-description-zh-CN: 为 B 站 Toy 适配相对路径与 window.toy SDK（含本地降级），并通过预览确认流程安全打包、发布与绑定视频。
  ohmygame-categories: publishing
---

# Bilibili Toy

Use the `bilibili-toy` plugin commands (`omg bilibili-toy …`) rather than invoking `toy` directly in the shell so builds run through OhMyGame's web export and work in sandboxed agents.

## 1. Make the web build Toy-compatible

- **Relative paths only**: Toys are served under `/toy/<slug>/`. Never use root-absolute URLs (`/assets/…`) in HTML, CSS, or JS; in Vite set `base: "./"`.
- **Entry size & image caps**: keep uncompressed `index.html` at or under **1 MB** (split inline JS/CSS/data URLs into files) and keep every image side **under 10,000 px**.
- **Allowed file types**: stick to standard web/media assets (`.html`, `.css`, `.js`, `.json`, `.wasm`, `.data`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.webp`, `.ico`, `.woff2`, `.woff`, `.ttf`, `.mp3`, `.wav`, `.ogg`, `.m4a`, `.mp4`, `.webm`).

## 2. Integrate the Toy JS SDK with local fallback

Read [references/sdk.md](references/sdk.md) whenever adding Bilibili Toy capabilities (container orientation/immersive mode, user profile, cloud storage, shared storage, leaderboards, share, or input safety).

- Always wrap `window.toy` behind a thin project adapter (for example `src/platform/toy.js`) that checks `typeof window.toy !== "undefined" && window.toy.available?.()`.
- Fall back cleanly to `localStorage` and local mock data outside the Bilibili container so OhMyGame's live preview and `omg play` keep working with zero runtime errors.
- Cloud storage and leaderboards share a per-Toy QPS limit (error `307044`): cache locally and batch writes instead of calling on every frame or input.

## 3. Safe publish workflow

1. **Check environment**: run `omg bilibili-toy status`. If `toy` is missing or unsigned in, tell the person how to install it and run `toy login` in their terminal (`omg bilibili-toy pack` still works offline without `toy`).
2. **Pack & precheck**: run `omg bilibili-toy pack` and fix every reported error in the game's source before uploading.
3. **Preview first**: run `omg bilibili-toy preview` (passing `--title`, `--category`, `--slug` for a new Toy, or `--id` for an existing one). Share the preview URL with the person and wait for explicit approval.
4. **Confirm & submit**:
   - New Toy: `omg bilibili-toy publish` with the same options (slugs cannot be changed after publish; pass `--watermark` if the Toy allows freeform drawing).
   - Existing Toy: `omg bilibili-toy update` (reuses the linked Toy ID from `.ohmygame/bilibili-toy.json`, or `--metadata-only` for metadata-only edits).
   - Never edit project files between `preview` and `publish`/`update`; the plugin rejects mismatched package fingerprints.
5. **Post-publish**: use `omg bilibili-toy review` for review status/rejection feedback, `omg bilibili-toy videos --mine` + `omg bilibili-toy bind <BV>` to attach a video, and `omg bilibili-toy stats` for PV/UV and retention.
