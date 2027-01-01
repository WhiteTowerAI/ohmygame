# Changelog

User-visible changes are collected here when maintainers prepare a release.
Older versions are documented in
[GitHub Releases](https://github.com/WhiteTowerAI/ohmygame/releases).

## [0.0.0-beta.6.6] - 2027-01-01

### Highlights

- **Multi-window desktop workspace**: Open projects and pages side by side in peer windows (`⇧⌘N` / `Ctrl+Shift+N`) with smart reuse and cleaner menus.
- **Dynamic plugin models & endpoints**: Refresh live model catalogs from plugins like OpenRouter, connect custom plugin endpoints, and pin plugin apps in the sidebar and Home.
- **HTML previews, launch posters & project usage**: Preview standalone HTML pages in Files, export shareable launch posters when publishing, and view token usage per project.
- **Multi-payment plans & update previews**: Pick prepaid or recurring payment methods in a unified plans dialog, and preview release notes before installing available updates.
- **Skill Studio, Unity Skill & plugin polish**: Preview localized Skill READMEs, publish dated Skill releases, use the bundled Unity workflow Skill, and browse unified plugin categories.

### Added

- Added peer multi-window support to the desktop app (`⇧⌘N` / `Ctrl+Shift+N`, cascading bounds, dynamic OS window titles, and automatic project-window reuse) alongside streamlined navigation menus.
  ([#2215](https://github.com/WhiteTowerAI/ohmygame/pull/2215) by @dogxii)
- Added schema-backed dynamic model discovery (`modelSource`, `omg plugin refresh-models`), plugin page sync (`omg.openPage`, `omg.openSettings`, `secret.changed`), optional plugin secrets, and user-bound plugin endpoints (`omg plugin endpoint`).
  ([#2227](https://github.com/WhiteTowerAI/ohmygame/pull/2227) by @dogxii)
- Separated plugin apps in the sidebar with drag-to-reorder and move-to-top actions, refined Home app cards, and separated Studios from linked folders in Mine with live run status indicators.
  ([#2222](https://github.com/WhiteTowerAI/ohmygame/pull/2222), [#2221](https://github.com/WhiteTowerAI/ohmygame/pull/2221) by @dogxii)
- Added multi-payment prepaid and recurring checkout flows in the unified Plans dialog, plus a shareable Launch Poster tab in the Publish dialog with PNG export.
  ([#2220](https://github.com/WhiteTowerAI/ohmygame/pull/2220), [#2198](https://github.com/WhiteTowerAI/ohmygame/pull/2198) by @dogxii)
- Added standalone HTML preview in the Files panel with chat file context menus, project-scoped usage stats (`omg chat usage --project`) with a Project Settings tab, and a bundled `unity-game` workflow Skill inside the Unity plugin.
  ([#2208](https://github.com/WhiteTowerAI/ohmygame/pull/2208), [#2206](https://github.com/WhiteTowerAI/ohmygame/pull/2206), [#2231](https://github.com/WhiteTowerAI/ohmygame/pull/2231) by @dogxii)
- Loaded release notes for available updates before installing (`omg release notes --include-available` and Settings › About).
  ([#2186](https://github.com/WhiteTowerAI/ohmygame/pull/2186) by @xinyang6879)
- Added dated GitHub Releases (`YYYY.MM.DD`) and optional `displayVersion` for Skills, localized README preview switching in Skill Studio, a project header plugin pill with automatic example-plugin starring, and a quiet GitHub star prompt above the chat composer.
  ([#2204](https://github.com/WhiteTowerAI/ohmygame/pull/2204), [#2203](https://github.com/WhiteTowerAI/ohmygame/pull/2203), [#2188](https://github.com/WhiteTowerAI/ohmygame/pull/2188), [#2193](https://github.com/WhiteTowerAI/ohmygame/pull/2193), [#2197](https://github.com/WhiteTowerAI/ohmygame/pull/2197) by @dogxii)

### Changed

- Unified the 15-category plugin taxonomy across protocol, Discover, authoring, checks, and publishing, kept model gateways out of Discover media sub-filters, and refined What's New highlight copy guidelines.
  ([#2196](https://github.com/WhiteTowerAI/ohmygame/pull/2196), [#2207](https://github.com/WhiteTowerAI/ohmygame/pull/2207), [#2200](https://github.com/WhiteTowerAI/ohmygame/pull/2200) by @dogxii)

### Fixed

- Separated source from destination in the Import Project dialog, hardened native path pickers, allowed `kind=web` alongside `--template` in `omg new`, and stripped ANSI escapes and secrets across build and terminal streams.
  ([#2243](https://github.com/WhiteTowerAI/ohmygame/pull/2243), [#2229](https://github.com/WhiteTowerAI/ohmygame/pull/2229), [#2230](https://github.com/WhiteTowerAI/ohmygame/pull/2230) by @dogxii)
- Recovered delayed chat sends via job-scoped admission with empty-SSE flushes, supported Unicode and CJK-adjacent `@` mentions, kept thinking effort flicker-free across sends and queues, emitted `canvas.changed` across run lifecycles while preventing duplicate clicks, and gave media downloads a dedicated 5-minute timeout budget with structured stream error classification.
  ([#2235](https://github.com/WhiteTowerAI/ohmygame/pull/2235), [#2218](https://github.com/WhiteTowerAI/ohmygame/pull/2218), [#2190](https://github.com/WhiteTowerAI/ohmygame/pull/2190), [#2234](https://github.com/WhiteTowerAI/ohmygame/pull/2234), [#2233](https://github.com/WhiteTowerAI/ohmygame/pull/2233) by @dogxii)
- Classified NewAPI/Relay endpoint types accurately in custom provider discovery, served local Skill covers via `/v1/skill-cover` with unified `SkillTile` cards, fixed Plans dialog status/copy and WebKit hover chevron paint glitches, and hardened the GitHub star prompt lifecycle.
  ([#2217](https://github.com/WhiteTowerAI/ohmygame/pull/2217), [#2213](https://github.com/WhiteTowerAI/ohmygame/pull/2213), [#2199](https://github.com/WhiteTowerAI/ohmygame/pull/2199), [#2228](https://github.com/WhiteTowerAI/ohmygame/pull/2228), [#2226](https://github.com/WhiteTowerAI/ohmygame/pull/2226) by @dogxii)
- Spawned the Windows background engine with `CREATE_NO_WINDOW` instead of `DETACHED_PROCESS` and guarded packaged engine startup during Windows NSIS updates.
  ([#2192](https://github.com/WhiteTowerAI/ohmygame/pull/2192) by @ShiYioo, [#2194](https://github.com/WhiteTowerAI/ohmygame/pull/2194) by @dogxii)
- Hardened origin-bound plugin endpoint secrets, dynamic model defaults, bundled plugin upgrade versions, non-destructive import rollback, concurrent share-binding imports, multi-window cascade/notification/restart handling, Skill Studio conflict i18n, and non-ASCII `X-OMG-Cwd` headers.
  ([#2244](https://github.com/WhiteTowerAI/ohmygame/pull/2244) by @dogxii)

## [0.0.0-beta.6.5] - 2026-12-30

### Highlights

- **Collapsible conversations sidebar**: Switch, search, rename, export, and archive chats from a collapsible sidebar inside any project.
- **Waveform audio & media previews**: Scrub audio waveforms on Canvas and Assets, preview images in Code and Markdown, and inspect 3D models more easily.
- **New TapTap Developer plugin**: Check store readiness, run prechecks, and submit games for review in OhMyGame, alongside a refreshed TapTap Maker plugin.
- **Smoother Canvas, chat & desktop**: Faster asset loading, smoother chat switching, and lighter background capture keep large projects responsive.
- **Inline plugin settings & GitHub sign-in**: Open plugin settings inside detail views, and sign in to GitHub in place when hitting marketplace rate limits.

### Added

- Added the standalone **TapTap** Developer plugin (`@taptap/cli` readiness checks, prechecks, and store review submission) and modernized **TapTap Maker** (`@taptap/maker-mcp`) with direct store handoff.
  ([#2180](https://github.com/WhiteTowerAI/ohmygame/pull/2180) by @dogxii)
- Added a collapsible project conversations sidebar for switching, searching, renaming, exporting, and archiving chats in place.
  ([#2178](https://github.com/WhiteTowerAI/ohmygame/pull/2178) by @dogxii)
- Surfaced plugin Settings pages inside plugin detail views, added guarded external link opening (`omg.openUrl`), and linked plugin star counts to their GitHub repositories.
  ([#2177](https://github.com/WhiteTowerAI/ohmygame/pull/2177), [#2172](https://github.com/WhiteTowerAI/ohmygame/pull/2172) by @dogxii)
- Redesigned the Canvas and workspace audio player with interactive waveforms, Space playback shortcuts, and polished AudioDialog and Canvas video controls.
  ([#2160](https://github.com/WhiteTowerAI/ohmygame/pull/2160), [#2163](https://github.com/WhiteTowerAI/ohmygame/pull/2163) by @dogxii)
- Added a Code-panel image viewer with a shared image context menu, Canvas model icons and reference media previews, and 3D model preview pan, shortcuts, true pause, and inspection controls.
  ([#2158](https://github.com/WhiteTowerAI/ohmygame/pull/2158), [#2135](https://github.com/WhiteTowerAI/ohmygame/pull/2135), [#2133](https://github.com/WhiteTowerAI/ohmygame/pull/2133) by @dogxii)
- Unified Skill visual identity, Studio icon ownership, and the built-in Skill authoring guide.
  ([#2162](https://github.com/WhiteTowerAI/ohmygame/pull/2162) by @dogxii)
- Detected GitHub API rate limits across Plugins and Skills with inline GitHub sign-in recovery.
  ([#2057](https://github.com/WhiteTowerAI/ohmygame/pull/2057) by @ShiYioo)

### Changed

- Reduced overhead across the engine, desktop shell, web UI, and Canvas with leaner hot-path I/O and serialization, off-thread JPEG capture and native theme lookup, isolated high-frequency UI and Canvas node state, coalesced SSE reloads, and lazy studio/video bundle splits.
  ([#2168](https://github.com/WhiteTowerAI/ohmygame/pull/2168), [#2167](https://github.com/WhiteTowerAI/ohmygame/pull/2167), [#2169](https://github.com/WhiteTowerAI/ohmygame/pull/2169) by @dogxii, [#2142](https://github.com/WhiteTowerAI/ohmygame/pull/2142) by @felinae-john)
- Refined subscription plan cards, quota meters, and provider model listings, and documented live CLI prompt streams during calls and job waits.
  ([#2143](https://github.com/WhiteTowerAI/ohmygame/pull/2143) by @dogxii, [#2099](https://github.com/WhiteTowerAI/ohmygame/pull/2099) by @jsdhwfmax)

### Fixed

- Eliminated Canvas asset and board loading jank and 3D bitmap leaks, guarded required Canvas settings, classified audio-capable chat models, renamed underlying document files when Canvas document nodes are renamed, and hardened audio player focus rings, scrubbing, and decoding.
  ([#2179](https://github.com/WhiteTowerAI/ohmygame/pull/2179), [#2174](https://github.com/WhiteTowerAI/ohmygame/pull/2174), [#2164](https://github.com/WhiteTowerAI/ohmygame/pull/2164) by @dogxii, [#2097](https://github.com/WhiteTowerAI/ohmygame/pull/2097) by @JayChauhan2)
- Eliminated chat-switching loading flashes with a shared SWR cache, deduplicated branch usage while hardening turn accounting and duration, fixed IME corruption in sent-message editing and sibling input guards, and opened Markdown images in the lightbox from Code and Design panels.
  ([#2159](https://github.com/WhiteTowerAI/ohmygame/pull/2159), [#2170](https://github.com/WhiteTowerAI/ohmygame/pull/2170), [#2161](https://github.com/WhiteTowerAI/ohmygame/pull/2161), [#2165](https://github.com/WhiteTowerAI/ohmygame/pull/2165) by @dogxii)
- Derived host-management access from the engine header instead of `location.hostname`, hid disabled agents from the model picker, unwrapped OpenCode CodeMode tool calls in ACP, preserved long OAuth URLs and prompt flags in plugin progress, and recovered resumed Antigravity sessions with retired model keys.
  ([#2157](https://github.com/WhiteTowerAI/ohmygame/pull/2157), [#2156](https://github.com/WhiteTowerAI/ohmygame/pull/2156), [#2155](https://github.com/WhiteTowerAI/ohmygame/pull/2155), [#2153](https://github.com/WhiteTowerAI/ohmygame/pull/2153) by @ShiYioo, [#2146](https://github.com/WhiteTowerAI/ohmygame/pull/2146) by @felinae-john)
- Hardened Antigravity Image isolation and effort fallback, bounded cancelled plugin runs and reconciled orphaned Canvas jobs, prevented self-triggering preview build/reload loops, enforced valid Skill Discover categories, honored community cache on focus with throttled quota refreshes, and hardened Godot sandbox export, TapTap auth/plans, and pre-release edge cases.
  ([#2136](https://github.com/WhiteTowerAI/ohmygame/pull/2136), [#2144](https://github.com/WhiteTowerAI/ohmygame/pull/2144), [#2141](https://github.com/WhiteTowerAI/ohmygame/pull/2141), [#2176](https://github.com/WhiteTowerAI/ohmygame/pull/2176), [#2175](https://github.com/WhiteTowerAI/ohmygame/pull/2175), [#2181](https://github.com/WhiteTowerAI/ohmygame/pull/2181) by @dogxii)
- Auto-downloaded Godot web templates on headless configuration errors, and improved Unity WebGL missing-scene handling, NUnit failure message parsing, and non-zero test run summaries.
  ([#2166](https://github.com/WhiteTowerAI/ohmygame/pull/2166) by @xinyang6879, [#2139](https://github.com/WhiteTowerAI/ohmygame/pull/2139), [#2138](https://github.com/WhiteTowerAI/ohmygame/pull/2138), [#2137](https://github.com/WhiteTowerAI/ohmygame/pull/2137) by @sangcodex)

## [0.0.0-beta.6.4] - 2026-12-27

### Highlights

- **Redesigned Home, Skills & Plugins**: Start projects straight from Home, browse Skills with localized READMEs, and manage Plugins in a cleaner workspace.
- **Cross-project agent delegation**: Let an agent hand off sub-chats to other projects after your confirmation and track progress live.
- **Export conversations**: Save any chat as redacted Markdown or JSON from the chat menu for easier sharing.
- **Galgame, Voxa3D & refreshed examples**: Make visual novels with the official Galgame plugin, generate 3D models with Voxa3D, and try 8 refreshed playable example games.
- **Automatic background updates**: New versions now download quietly in the background and install on exit.

### Added

- Redesigned **Home** with a direct quick-create dock, curated shelves, and an Updates drawer; redesigned **Skills** with discipline groups, localized market READMEs, and a resizable split reader; and redesigned the **Plugins** workspace, detail modal, and install flow.
  ([#2069](https://github.com/WhiteTowerAI/ohmygame/pull/2069), [#2065](https://github.com/WhiteTowerAI/ohmygame/pull/2065), [#2072](https://github.com/WhiteTowerAI/ohmygame/pull/2072), [#2042](https://github.com/WhiteTowerAI/ohmygame/pull/2042) by @dogxii)
- Added cross-project agent delegation (`omg chat delegate` / `omg chat delegates`) with confirmation, worker chat visibility, and live progress.
  ([#2104](https://github.com/WhiteTowerAI/ohmygame/pull/2104) by @dogxii)
- Export conversations as redacted Markdown or JSON from Chat or `omg chat export`.
  ([#2032](https://github.com/WhiteTowerAI/ohmygame/pull/2032) by @dogxii)
- Preview project HTML pages directly in the Preview panel and open local development URLs from chat replies.
  ([#2106](https://github.com/WhiteTowerAI/ohmygame/pull/2106) by @dogxii)
- Launch OhMyGame in a standalone Chromium app window via `omg open --app`.
  ([#2073](https://github.com/WhiteTowerAI/ohmygame/pull/2073) by @dogxii)
- Added the official **Galgame** plugin, built-in **Voxa3D** 3D provider plugin, `web.match` plugin routing (scoping Cocos Creator to 3.x), and 8 refreshed playable web example games.
  ([#1998](https://github.com/WhiteTowerAI/ohmygame/pull/1998), [#1970](https://github.com/WhiteTowerAI/ohmygame/pull/1970), [#2041](https://github.com/WhiteTowerAI/ohmygame/pull/2041), [#1794](https://github.com/WhiteTowerAI/ohmygame/pull/1794) by @xinyang6879)
- Surfaced degraded deployment notices in **My Games** with one-click unpublish confirmation for faulty shared games.
  ([#2026](https://github.com/WhiteTowerAI/ohmygame/pull/2026) by @xinyang6879, [#2053](https://github.com/WhiteTowerAI/ohmygame/pull/2053), [#2063](https://github.com/WhiteTowerAI/ohmygame/pull/2063) by @dogxii)

### Changed

- Enabled automatic background updates (`update.auto`) by default with clean exit installation and unified bilingual What's New release notes.
  ([#2050](https://github.com/WhiteTowerAI/ohmygame/pull/2050), [#2025](https://github.com/WhiteTowerAI/ohmygame/pull/2025) by @dogxii)
- Unified the subscription model relay catalog, structured billing errors, and bounded catalog refreshes with cleaner 304 and clear-path recovery.
  ([#1958](https://github.com/WhiteTowerAI/ohmygame/pull/1958), [#2092](https://github.com/WhiteTowerAI/ohmygame/pull/2092) by @dogxii)
- Hardened plugin inventory, verified offline seed packaging, and streamlined plugin security and client flows.
  ([#2095](https://github.com/WhiteTowerAI/ohmygame/pull/2095) by @dogxii)
- Removed the built-in Browser panel and `browser_*` entries in favor of the Preview panel and external browsers.
  ([#2054](https://github.com/WhiteTowerAI/ohmygame/pull/2054) by @dogxii)
- Audited and streamlined built-in game-making prompts, bundled skills, and UI translations.
  ([#2126](https://github.com/WhiteTowerAI/ohmygame/pull/2126) by @dogxii)

### Fixed

- Hardened cross-project delegation reservations, subagent completion checkmarks, project-scoped background chat alerts, concurrent Plan checkpoints, and SSE prompt isolation.
  ([#2123](https://github.com/WhiteTowerAI/ohmygame/pull/2123), [#2110](https://github.com/WhiteTowerAI/ohmygame/pull/2110), [#2107](https://github.com/WhiteTowerAI/ohmygame/pull/2107), [#2108](https://github.com/WhiteTowerAI/ohmygame/pull/2108) by @dogxii)
- Isolated panel chat drafts against async submit races, kept streaming overlays and scroll steady, constrained proposed-plan and questionnaire cards, and preserved leading ACP slash commands on the first turn.
  ([#2105](https://github.com/WhiteTowerAI/ohmygame/pull/2105), [#2089](https://github.com/WhiteTowerAI/ohmygame/pull/2089), [#2045](https://github.com/WhiteTowerAI/ohmygame/pull/2045), [#2030](https://github.com/WhiteTowerAI/ohmygame/pull/2030) by @dogxii, [#2078](https://github.com/WhiteTowerAI/ohmygame/pull/2078) by @ShiYioo)
- Recovered desktop and web game views cleanly after hiding, process crashes, or WebGL context loss, synced desktop appearance without load races, suppressed blank-chrome WebView context menus, ignored non-game docs in preview reloads, and transferred iframe focus on `pointerdown`.
  ([#2124](https://github.com/WhiteTowerAI/ohmygame/pull/2124), [#2074](https://github.com/WhiteTowerAI/ohmygame/pull/2074), [#2035](https://github.com/WhiteTowerAI/ohmygame/pull/2035), [#2031](https://github.com/WhiteTowerAI/ohmygame/pull/2031) by @dogxii, [#2083](https://github.com/WhiteTowerAI/ohmygame/pull/2083) by @ShiYioo)
- Refined dark-mode contrast, CJK typography, scrollbars, single-tab dock headers, composer model/effort layout, persistent sidebar caching, empty Assets/Code controls, and StrictMode loader coalescing.
  ([#2103](https://github.com/WhiteTowerAI/ohmygame/pull/2103), [#2101](https://github.com/WhiteTowerAI/ohmygame/pull/2101), [#2094](https://github.com/WhiteTowerAI/ohmygame/pull/2094), [#2076](https://github.com/WhiteTowerAI/ohmygame/pull/2076), [#2064](https://github.com/WhiteTowerAI/ohmygame/pull/2064), [#2056](https://github.com/WhiteTowerAI/ohmygame/pull/2056), [#2038](https://github.com/WhiteTowerAI/ohmygame/pull/2038), [#2034](https://github.com/WhiteTowerAI/ohmygame/pull/2034), [#2029](https://github.com/WhiteTowerAI/ohmygame/pull/2029) by @dogxii)
- Polished Skills and Plugins split layouts and 3:2 market cover transitions, enabled `MeshoptDecoder` for compressed GLB 3D previews, kept the Plugins discover grid intact on empty states, and preserved typed document names in the Canvas picker.
  ([#2084](https://github.com/WhiteTowerAI/ohmygame/pull/2084), [#2071](https://github.com/WhiteTowerAI/ohmygame/pull/2071), [#2068](https://github.com/WhiteTowerAI/ohmygame/pull/2068) by @dogxii, [#2066](https://github.com/WhiteTowerAI/ohmygame/pull/2066) by @xinyang6879, [#2061](https://github.com/WhiteTowerAI/ohmygame/pull/2061), [#2051](https://github.com/WhiteTowerAI/ohmygame/pull/2051) by @ShiYioo, [#2060](https://github.com/WhiteTowerAI/ohmygame/pull/2060) by @FrancescoPazz)
- Hardened game SDK auth, cloud saves, netcode, game server, and Postgres store, preserved concurrent local saves across in-flight requests, preserved `share.json` on external import, and validated service URLs and auth keys.
  ([#2122](https://github.com/WhiteTowerAI/ohmygame/pull/2122), [#2059](https://github.com/WhiteTowerAI/ohmygame/pull/2059), [#2048](https://github.com/WhiteTowerAI/ohmygame/pull/2048) by @dogxii, [#2022](https://github.com/WhiteTowerAI/ohmygame/pull/2022) by @lvhaojie456, [#2043](https://github.com/WhiteTowerAI/ohmygame/pull/2043) by @xinyang6879)
- Displayed CLI login prompts while waiting for sign-in, extended web login-code TTL to 15 minutes, rotated custom search keys on endpoint origin change, improved Windows installer process cleanup, ZIP workspace unwrapping, and local/official plugin discovery, and fixed recording and upload test races.
  ([#2086](https://github.com/WhiteTowerAI/ohmygame/pull/2086), [#2023](https://github.com/WhiteTowerAI/ohmygame/pull/2023), [#2021](https://github.com/WhiteTowerAI/ohmygame/pull/2021), [#2024](https://github.com/WhiteTowerAI/ohmygame/pull/2024), [#2039](https://github.com/WhiteTowerAI/ohmygame/pull/2039), [#2020](https://github.com/WhiteTowerAI/ohmygame/pull/2020) by @jsdhwfmax, [#2075](https://github.com/WhiteTowerAI/ohmygame/pull/2075), [#2062](https://github.com/WhiteTowerAI/ohmygame/pull/2062) by @dogxii, [#2019](https://github.com/WhiteTowerAI/ohmygame/pull/2019), [#2017](https://github.com/WhiteTowerAI/ohmygame/pull/2017), [#2016](https://github.com/WhiteTowerAI/ohmygame/pull/2016) by @Aden-Q)

## [0.0.0-beta.6.3] - 2026-12-22

### Highlights

- **Trim videos on Canvas**: Double-click any video node on the canvas to preview and trim clips right in place.
- **Record game audio**: Preview recordings and agent playtests now capture game audio alongside video.
- **Live subagent progress**: When an agent delegates work to helper tasks, Chat shows each step live as it runs.
- **Search inside projects**: Press `⌘K` (or `Ctrl+K`) to jump straight to files, chats, and panels in your project.
- **New image, video, and audio models**: Generate with Doubao Seedream 5.5, Seedance 2.5 Flash, Seed Audio 1.5, GPT Image 2.5 Sunburst, and Gemini Nano Banana 3.

### Added

- Double-click Canvas video nodes to preview or trim clips, with cleaner board naming, atomic edits, and more reliable runs.
  ([#1948](https://github.com/WhiteTowerAI/ohmygame/pull/1948), [#1938](https://github.com/WhiteTowerAI/ohmygame/pull/1938) by @dogxii)
- Preview recordings and agent playtests capture game audio alongside video.
  ([#1926](https://github.com/WhiteTowerAI/ohmygame/pull/1926) by @dogxii)
- Chat shows parallel subagent helper steps live as they run.
  ([#1988](https://github.com/WhiteTowerAI/ohmygame/pull/1988), [#1969](https://github.com/WhiteTowerAI/ohmygame/pull/1969) by @dogxii)
- Codex supports `/goal` to keep working toward a target, plus MCP prompt requests and browser-complete actions.
  ([#1963](https://github.com/WhiteTowerAI/ohmygame/pull/1963) by @ShiYioo, [#1977](https://github.com/WhiteTowerAI/ohmygame/pull/1977) by @dogxii)
- Global search (`⌘K` / `Ctrl+K`) ranks closer and recent matches first and searches project files, chats, and panels.
  ([#1964](https://github.com/WhiteTowerAI/ohmygame/pull/1964) by @ShiYioo)
- Pair and manage LAN phones directly from the **Play on phone** dialog.
  ([#1972](https://github.com/WhiteTowerAI/ohmygame/pull/1972) by @dogxii)
- Upload files and folders inside the Browser panel, and use play assertions with inline observation images.
  ([#1976](https://github.com/WhiteTowerAI/ohmygame/pull/1976), [#1936](https://github.com/WhiteTowerAI/ohmygame/pull/1936) by @dogxii)
- Open a project folder in the system terminal from the desktop app, copy any project's folder path from the sidebar menu, show hidden or ignored files on demand in the Code panel, and reveal media files from preview dialogs.
  ([#1962](https://github.com/WhiteTowerAI/ohmygame/pull/1962), [#1932](https://github.com/WhiteTowerAI/ohmygame/pull/1932), [#1949](https://github.com/WhiteTowerAI/ohmygame/pull/1949), [#1945](https://github.com/WhiteTowerAI/ohmygame/pull/1945) by @dogxii)
- Added Doubao Seedream 5.5, Seedance 2.5 Flash, Seed Audio 1.5, GPT Image 2.5 Sunburst, and Gemini Nano Banana 3, added the **Bilibili Toy** plugin and SDK skill, and decoupled provider plugin updates from app builds.
  ([#1943](https://github.com/WhiteTowerAI/ohmygame/pull/1943), [#1980](https://github.com/WhiteTowerAI/ohmygame/pull/1980), [#1942](https://github.com/WhiteTowerAI/ohmygame/pull/1942) by @dogxii)
- Guided first-run setup now walks through local agents and an optional game assets step, with a dismissible setup banner and in-app What's New release notes (`omg release notes`).
  ([#1983](https://github.com/WhiteTowerAI/ohmygame/pull/1983), [#1979](https://github.com/WhiteTowerAI/ohmygame/pull/1979), [#1982](https://github.com/WhiteTowerAI/ohmygame/pull/1982) by @dogxii)
- Added a Korean README (`README.ko.md`).
  ([#1992](https://github.com/WhiteTowerAI/ohmygame/pull/1992) by @bonjin-app)
- Added a seasonal Christmas hat and pixel Shiba on Home and Welcome for December 22–25, 2026.
  ([#2008](https://github.com/WhiteTowerAI/ohmygame/pull/2008) by @dogxii)

### Changed

- Lower baseline engine and web memory, smoother 4K video playback, lower GPU usage in 3D model previews, faster multiplayer sync, and simpler Preview actions in favor of **Open in browser**.
  ([#1954](https://github.com/WhiteTowerAI/ohmygame/pull/1954), [#1981](https://github.com/WhiteTowerAI/ohmygame/pull/1981), [#1946](https://github.com/WhiteTowerAI/ohmygame/pull/1946), [#1968](https://github.com/WhiteTowerAI/ohmygame/pull/1968) by @dogxii, [#1944](https://github.com/WhiteTowerAI/ohmygame/pull/1944) by @ShiYioo)
- The chat composer combines stop and send-now into one action slot, turn errors use calmer neutral styling, and usage share cards include your account identity by default.
  ([#1933](https://github.com/WhiteTowerAI/ohmygame/pull/1933), [#2007](https://github.com/WhiteTowerAI/ohmygame/pull/2007), [#1987](https://github.com/WhiteTowerAI/ohmygame/pull/1987) by @dogxii)
- Linux `omg` builds now link statically with musl to avoid system library mismatches, and the Windows titlebar drops redundant history arrows to match macOS.
  ([#1996](https://github.com/WhiteTowerAI/ohmygame/pull/1996), [#2000](https://github.com/WhiteTowerAI/ohmygame/pull/2000) by @ShiYioo)

### Fixed

- Resolved generic tool step labels across all chat drivers, improved local ACP startup diagnostics and session recovery, and fixed Codex sandbox approvals, async questions, and inline read-image previews.
  ([#2001](https://github.com/WhiteTowerAI/ohmygame/pull/2001) by @ShiYioo, [#1990](https://github.com/WhiteTowerAI/ohmygame/pull/1990), [#1927](https://github.com/WhiteTowerAI/ohmygame/pull/1927), [#1935](https://github.com/WhiteTowerAI/ohmygame/pull/1935), [#1937](https://github.com/WhiteTowerAI/ohmygame/pull/1937) by @dogxii)
- Sniffed pasted image formats, switched agents cleanly when editing messages, skipped invalid media paths in tool output, kept message hover actions clickable, and fixed Markdown angle-bracket and bare URL links.
  ([#1940](https://github.com/WhiteTowerAI/ohmygame/pull/1940), [#1961](https://github.com/WhiteTowerAI/ohmygame/pull/1961), [#1951](https://github.com/WhiteTowerAI/ohmygame/pull/1951) by @dogxii, [#1984](https://github.com/WhiteTowerAI/ohmygame/pull/1984) by @jsdhwfmax)
- Recovered automatically from stale web asset chunks and browser-translate DOM wrappers, generated IDs safely without `crypto.randomUUID`, kept the project rail steady and eliminated card hover jitter, deferred preview reloads during agent turns, and cleared stuck desktop notification badges once viewed.
  ([#1986](https://github.com/WhiteTowerAI/ohmygame/pull/1986) by @ShiYioo, [#1985](https://github.com/WhiteTowerAI/ohmygame/pull/1985) by @jsdhwfmax, [#1978](https://github.com/WhiteTowerAI/ohmygame/pull/1978), [#1939](https://github.com/WhiteTowerAI/ohmygame/pull/1939), [#1975](https://github.com/WhiteTowerAI/ohmygame/pull/1975) by @dogxii, [#1967](https://github.com/WhiteTowerAI/ohmygame/pull/1967) by @xinyang6879)
- Kept the Canvas floating toolbar above scrolling nodes, preserved concurrent parameter edits across undo/redo, refreshed directly opened hidden files in Code, and fixed video poster thumbnails and Community avatar fallbacks.
  ([#1965](https://github.com/WhiteTowerAI/ohmygame/pull/1965), [#2005](https://github.com/WhiteTowerAI/ohmygame/pull/2005), [#1925](https://github.com/WhiteTowerAI/ohmygame/pull/1925), [#1955](https://github.com/WhiteTowerAI/ohmygame/pull/1955) by @dogxii, [#1953](https://github.com/WhiteTowerAI/ohmygame/pull/1953) by @jsdhwfmax)
- Prevented sign-in modal overflow and OAuth cancel races, surfaced relay errors and removed models when refreshing OhMyGame models, reconciled Stripe subscriptions and incomplete checkout notices, and kept Publish dialog drafts across focus changes.
  ([#2004](https://github.com/WhiteTowerAI/ohmygame/pull/2004), [#1934](https://github.com/WhiteTowerAI/ohmygame/pull/1934), [#1971](https://github.com/WhiteTowerAI/ohmygame/pull/1971) by @dogxii, [#2003](https://github.com/WhiteTowerAI/ohmygame/pull/2003) by @ShiYioo, [#1957](https://github.com/WhiteTowerAI/ohmygame/pull/1957) by @xinyang6879)
- Fixed Windows file locks, HTTP disconnects, temporary cleanup, IPv4/IPv6 preview binding, audio recording wake-up, plugin archive portability, generation approvals, and `OMG_NO_BROWSER` on running engines.
  ([#1974](https://github.com/WhiteTowerAI/ohmygame/pull/1974), [#1996](https://github.com/WhiteTowerAI/ohmygame/pull/1996) by @ShiYioo, [#1952](https://github.com/WhiteTowerAI/ohmygame/pull/1952) by @jsdhwfmax, [#1947](https://github.com/WhiteTowerAI/ohmygame/pull/1947), [#1941](https://github.com/WhiteTowerAI/ohmygame/pull/1941), [#1993](https://github.com/WhiteTowerAI/ohmygame/pull/1993), [#1950](https://github.com/WhiteTowerAI/ohmygame/pull/1950), [#1989](https://github.com/WhiteTowerAI/ohmygame/pull/1989) by @dogxii)
- Fixed Godot per-run environment overrides, Web export preset detection, failing asset imports, and failed run summaries.
  ([#1931](https://github.com/WhiteTowerAI/ohmygame/pull/1931) by @felinae-john, [#1930](https://github.com/WhiteTowerAI/ohmygame/pull/1930), [#1929](https://github.com/WhiteTowerAI/ohmygame/pull/1929), [#1928](https://github.com/WhiteTowerAI/ohmygame/pull/1928) by @sangcodex)

## [0.0.0-beta.6.2] - 2026-12-19

### Highlights

- **Skill Studio & Sandbox Lab**: Author and test Skills in a standalone studio with live token counts and A/B sandbox runs.
- **Antigravity Image & full Pi catalog**: Generate images with Antigravity CLI and configure the full Pi catalog or custom relays in Settings.
- **3D model post-processing**: Retexture models in Hyper3D, and retexture, remesh, rig, and animate models in Meshy and Tripo.
- **Canvas alignment & shortcuts**: Snap nodes with alignment guides, Option/Alt-drag to duplicate, and drop ports to add nodes.
- **Automatic engine recovery**: Desktop and browser windows reconnect automatically after sleep or a crash, with a clear recovery prompt if needed.

### Added

- Create and test Skills in standalone Skill Studios (`omg new --kind skill`, **Skills › Mine › Make with AI**) with inline `SKILL.md` editing, live token budgets, on-demand global mode, `.claude/skills` adoption, and an isolated Sandbox Lab; Plugin Studios now start in Studio-only dev scope (`omg plugin dev --studio`).
  ([#1906](https://github.com/WhiteTowerAI/ohmygame/pull/1906), [#1903](https://github.com/WhiteTowerAI/ohmygame/pull/1903) by @dogxii)
- Generate images through Antigravity CLI (`antigravity/antigravity-image`), with faster low-effort runs and improved reliability for Codex Image and Antigravity Image.
  ([#1907](https://github.com/WhiteTowerAI/ohmygame/pull/1907), [#1915](https://github.com/WhiteTowerAI/ohmygame/pull/1915) by @dogxii)
- Access the full Pi language provider catalog (including OAuth and cloud sign-in providers) and set up multi-usage custom relays for chat, image, and video through a guided wizard.
  ([#1901](https://github.com/WhiteTowerAI/ohmygame/pull/1901), [#1899](https://github.com/WhiteTowerAI/ohmygame/pull/1899) by @dogxii)
- Retexture 3D models in Hyper3D, and retexture, remesh, rig, and animate models in Meshy and Tripo.
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905) by @dogxii)
- Canvas adds alignment guides, port-drop menus, SVG support, agent attribution badges, Option/Alt-drag duplication, an expanded Text node modal, per-kind parameter memory, debounced auto-save, and confirmation for large folder drops; Assets adds source and time filters.
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905), [#1914](https://github.com/WhiteTowerAI/ohmygame/pull/1914) by @dogxii)
- Optional anonymous usage telemetry and redacted crash reporting configurable in Settings (`telemetry.enabled`).
  ([#1900](https://github.com/WhiteTowerAI/ohmygame/pull/1900) by @dogxii)

### Changed

- New chats default to `auto` permission mode so file edits, project commands, and paid generations run without extra prompts while public actions still ask.
  ([#1895](https://github.com/WhiteTowerAI/ohmygame/pull/1895) by @dogxii)
- Community cards show compact view counts alongside likes and emphasize the active sort metric (**Most viewed** / **Most liked**).
  ([#1920](https://github.com/WhiteTowerAI/ohmygame/pull/1920) by @dogxii)
- Faster startup, lower memory, and smoother large projects via streaming ZIP handling, lazy web bundles, virtualized trees and tables, lighter Canvas rendering, and atomic paid-task receipts across async media plugins.
  ([#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905), [#1917](https://github.com/WhiteTowerAI/ohmygame/pull/1917) by @dogxii)

### Fixed

- Desktop and web clients automatically recover after idle sleep or a macOS/Windows WebView crash, and show an actionable banner if reconnection fails.
  ([#1898](https://github.com/WhiteTowerAI/ohmygame/pull/1898), [#1905](https://github.com/WhiteTowerAI/ohmygame/pull/1905) by @dogxii)
- Pasting files and folders copied from Finder or Explorer attaches their real disk paths across Chat, Canvas, and New Game dialogs, and copying PNG images uses one consistent clipboard path.
  ([#1911](https://github.com/WhiteTowerAI/ohmygame/pull/1911) by @ShiYioo, [#1919](https://github.com/WhiteTowerAI/ohmygame/pull/1919) by @dogxii)
- Sending messages no longer blocks on live model checks, project Working badges track live chats accurately, the jump-to-latest button stays steady while scrolling, preview calls inside chats stay read-only, command discovery runs asynchronously, and legacy ACP models and per-turn costs report accurately.
  ([#1909](https://github.com/WhiteTowerAI/ohmygame/pull/1909), [#1910](https://github.com/WhiteTowerAI/ohmygame/pull/1910) by @ShiYioo, [#1902](https://github.com/WhiteTowerAI/ohmygame/pull/1902), [#1916](https://github.com/WhiteTowerAI/ohmygame/pull/1916), [#1918](https://github.com/WhiteTowerAI/ohmygame/pull/1918), [#1892](https://github.com/WhiteTowerAI/ohmygame/pull/1892) by @dogxii)
- Fixed Windows program discovery, catalog JSON schemas, scalar CLI enum parsing, `tar` output bounds, `omg play` navigation-cancelled network errors, engine downloads, locks, file watches, and plugin lifecycles.
  ([#1897](https://github.com/WhiteTowerAI/ohmygame/pull/1897) by @ShiYioo, [#1890](https://github.com/WhiteTowerAI/ohmygame/pull/1890) by @senq1337, [#1891](https://github.com/WhiteTowerAI/ohmygame/pull/1891), [#1893](https://github.com/WhiteTowerAI/ohmygame/pull/1893), [#1894](https://github.com/WhiteTowerAI/ohmygame/pull/1894), [#1896](https://github.com/WhiteTowerAI/ohmygame/pull/1896), [#1908](https://github.com/WhiteTowerAI/ohmygame/pull/1908), [#1913](https://github.com/WhiteTowerAI/ohmygame/pull/1913), [#1914](https://github.com/WhiteTowerAI/ohmygame/pull/1914), [#1919](https://github.com/WhiteTowerAI/ohmygame/pull/1919), [#1921](https://github.com/WhiteTowerAI/ohmygame/pull/1921) by @dogxii)

## [0.0.0-beta.6.1] - 2026-12-17

### Highlights

- **Canvas groups & video references**: Group and rename nodes on Canvas, pass audio or video references to supported models, and preview `.mov` clips.
- **Native system notifications**: Run completion and pending question alerts now deliver natively on macOS and Windows.
- **Automatic `omg` CLI setup on macOS**: Launching OhMyGame links the `omg` command automatically, with one-click system PATH install in the menu.
- **Scheduled GitHub plugin update checks**: Plugins installed from GitHub now check for new releases automatically on a schedule.

### Added

- Canvas video generation supports audio and video references on models that accept them (MiniMax, OpenRouter, Seedance), and `.mov` videos play and preview cleanly.
  ([#1865](https://github.com/WhiteTowerAI/ohmygame/pull/1865) by @xinyang6879, [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)
- Canvas groups gain full group, ungroup, and rename actions, and expand automatically as you drag nodes inside or across their edges.
  ([#1869](https://github.com/WhiteTowerAI/ohmygame/pull/1869) by @xinyang6879)
- Plugins installed from GitHub check for new releases on a configurable refresh interval (`plugins.refresh`), and **Plugins › Add** separates GitHub, local folder, and ZIP dialogs.
  ([#1872](https://github.com/WhiteTowerAI/ohmygame/pull/1872), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- Skills support localized display titles and descriptions, publishing categories, and single-skill cover images.
  ([#1870](https://github.com/WhiteTowerAI/ohmygame/pull/1870), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- TapTap Maker exposes MCP resources (`omg taptap-maker resources` and `resource`) and post-build Git sync (`omg taptap-maker sync`).
  ([#1879](https://github.com/WhiteTowerAI/ohmygame/pull/1879), [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)

### Changed

- On macOS, launching `OhMyGame.app` automatically links `omg` and `ohmygame` in `~/.local/bin` (with one-click `/usr/local/bin` install from the menu or **Settings › External agents**) and offers a copyable setup prompt for external agents.
  ([#1874](https://github.com/WhiteTowerAI/ohmygame/pull/1874) by @dogxii)
- Sidebar project navigation keeps a stable spatial order as you switch between projects.
  ([#1868](https://github.com/WhiteTowerAI/ohmygame/pull/1868) by @dogxii)
- Chat and media model pickers strip redundant vendor prefixes from model names.
  ([#1864](https://github.com/WhiteTowerAI/ohmygame/pull/1864) by @dogxii)
- Meshy moves to API v2, generating and painting each 3D model in one task with Meshy 7.
  ([#1664](https://github.com/WhiteTowerAI/ohmygame/pull/1664) by @ChenZiHong-Gavin, [#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)

### Fixed

- Run completion and question alerts now deliver natively on macOS (`UNUserNotificationCenter`, with click-to-open and a System Settings link) and Windows (native Toast notifications as OhMyGame), and the Windows taskbar unread badge is smoother and smaller.
  ([#1881](https://github.com/WhiteTowerAI/ohmygame/pull/1881), [#1878](https://github.com/WhiteTowerAI/ohmygame/pull/1878), [#1877](https://github.com/WhiteTowerAI/ohmygame/pull/1877) by @dogxii)
- Polished the Windows frameless window layout, scrollbars, and system typography, eliminated page layout shifts with unified scrollbar gutters, and restricted focus rings to keyboard navigation.
  ([#1873](https://github.com/WhiteTowerAI/ohmygame/pull/1873), [#1884](https://github.com/WhiteTowerAI/ohmygame/pull/1884), [#1871](https://github.com/WhiteTowerAI/ohmygame/pull/1871) by @dogxii)
- Event streams abort cleanly on stall or exit so closed views and clients no longer leak connections.
  ([#1866](https://github.com/WhiteTowerAI/ohmygame/pull/1866) by @ShiYioo)
- Web and paired-device session cookies are scoped per `OMG_HOME` so dev and test instances never collide with your main session.
  ([#1883](https://github.com/WhiteTowerAI/ohmygame/pull/1883) by @dogxii)
- Unreferenced checkpoint snapshot objects are reclaimed after failed or read-only chat turns.
  ([#1876](https://github.com/WhiteTowerAI/ohmygame/pull/1876) by @dogxii)
- Cross-platform Windows file-name checks apply consistently across all project file and folder creation paths.
  ([#1875](https://github.com/WhiteTowerAI/ohmygame/pull/1875), [#1886](https://github.com/WhiteTowerAI/ohmygame/pull/1886) by @dogxii)
- OpenRouter image generation downloads external CDN URLs without sending the OpenRouter API key header.
  ([#1885](https://github.com/WhiteTowerAI/ohmygame/pull/1885) by @dogxii)
- The Windows installer removes leftover legacy `electron-updater` cache folders on install.
  ([#1882](https://github.com/WhiteTowerAI/ohmygame/pull/1882) by @dogxii)

## [0.0.0-beta.6] - 2026-12-17

### Highlights

- **One local engine everywhere**: The desktop app, browser, `omg` CLI, paired LAN phones, and external agents now share the same local engine and projects.
- **Projects are ordinary folders**: Canvas boards, design docs, and chats live right inside each project folder so any tool can read or back them up.
- **Lighter plugins & Skills market**: Star the plugins each project uses, and install, share, or toggle Skills across projects.
- **Multi-agent chats & Browser panel**: Switch between the built-in agent, Claude Code, Codex, Antigravity, and OpenCode mid-chat, and watch agents test in the built-in Browser panel.

### Changed

- OhMyGame is rebuilt around one engine on your computer. The desktop app (macOS on Apple silicon and Intel, Windows), the browser, the `omg` command line, a phone on the same Wi-Fi and your own agents all reach the same projects, and Linux opens it in the browser with `omg open`. A new version shows in the app and installs with one restart.
  ([#1427](https://github.com/WhiteTowerAI/ohmygame/pull/1427), [#1710](https://github.com/WhiteTowerAI/ohmygame/pull/1710) by @dogxii)
- A project is an ordinary folder: its canvas is in `.ohmygame/canvas`, design documents are Markdown files in `docs/`, and chats are in `.ohmygame/chats`.
  ([#1427](https://github.com/WhiteTowerAI/ohmygame/pull/1427), [#1711](https://github.com/WhiteTowerAI/ohmygame/pull/1711) by @dogxii)
- Coming from beta.5: its last update, beta.5.15, installs this version and brings your projects, canvas, chats, shared games, keys, providers, MCP servers, Skills and settings over.
  ([#1472](https://github.com/WhiteTowerAI/ohmygame/pull/1472) by @dogxii)
- New projects go to Games in your home folder unless Settings › General names another folder; a folder set in beta.5 comes along.
  ([#1837](https://github.com/WhiteTowerAI/ohmygame/pull/1837), [#1844](https://github.com/WhiteTowerAI/ohmygame/pull/1844) by @dogxii)
- People coming from beta.5 get a letter from the team once.
  ([#1847](https://github.com/WhiteTowerAI/ohmygame/pull/1847) by @dogxii)

### Added

- Chats run on the built-in agent or on Claude Code, Codex, Antigravity, OpenCode and other agent CLIs, with permission modes and Fast speed tiers, and can switch agent mid-chat.
  ([#1619](https://github.com/WhiteTowerAI/ohmygame/pull/1619), [#1680](https://github.com/WhiteTowerAI/ohmygame/pull/1680), [#1722](https://github.com/WhiteTowerAI/ohmygame/pull/1722) by @dogxii)
- Plugins for Godot, Unity, Unreal Engine, Blender, Aseprite, Tiled and TapTap Maker from Discover; star them per project, and make your own in a plugin project.
  ([#1574](https://github.com/WhiteTowerAI/ohmygame/pull/1574), [#1611](https://github.com/WhiteTowerAI/ohmygame/pull/1611), [#1661](https://github.com/WhiteTowerAI/ohmygame/pull/1661) by @dogxii)
- Skills from Discover, GitHub, a folder or a ZIP, with updates, a switch per project and moving between every project and one.
  ([#1577](https://github.com/WhiteTowerAI/ohmygame/pull/1577) by @dogxii)
- A Browser panel the agent can use and you can watch.
  ([#1550](https://github.com/WhiteTowerAI/ohmygame/pull/1550) by @dogxii)
- Projects can be pinned and reordered, imported in batches from folders and ZIPs, and moved to the Trash when removed.
  ([#1604](https://github.com/WhiteTowerAI/ohmygame/pull/1604), [#1683](https://github.com/WhiteTowerAI/ohmygame/pull/1683), [#1735](https://github.com/WhiteTowerAI/ohmygame/pull/1735) by @dogxii)
- Publishing can update or rename a game already in the Community.
  ([#1733](https://github.com/WhiteTowerAI/ohmygame/pull/1733) by @dogxii)
- Monthly subscriptions, usage filters, and a choice of app icon.
  ([#1609](https://github.com/WhiteTowerAI/ohmygame/pull/1609), [#1728](https://github.com/WhiteTowerAI/ohmygame/pull/1728), [#1636](https://github.com/WhiteTowerAI/ohmygame/pull/1636) by @dogxii)
- MiniMax (China), Zhipu GLM Coding Plan and Z.ai GLM Coding Plan as built-in providers.
  ([#1807](https://github.com/WhiteTowerAI/ohmygame/pull/1807) by @dogxii)

### Fixed

- Many fixes to chats, updates, saving project files, previews, playtests and recordings found in the beta.6 review.
  ([#1708](https://github.com/WhiteTowerAI/ohmygame/pull/1708), [#1713](https://github.com/WhiteTowerAI/ohmygame/pull/1713), [#1715](https://github.com/WhiteTowerAI/ohmygame/pull/1715) by @dogxii)
- A failed generation shows its error in the chat step that started it.
  ([#1801](https://github.com/WhiteTowerAI/ohmygame/pull/1801) by @ShiYioo)
- Files and folders dropped from Finder or Explorer arrive with their paths on macOS and Windows, and the desktop app takes over an idle engine left by another copy of the app.
  ([#1802](https://github.com/WhiteTowerAI/ohmygame/pull/1802), [#1797](https://github.com/WhiteTowerAI/ohmygame/pull/1797) by @dogxii)
- Long names, broken images and fast clicks no longer break pages, menus and dialogs.
  ([#1796](https://github.com/WhiteTowerAI/ohmygame/pull/1796), [#1798](https://github.com/WhiteTowerAI/ohmygame/pull/1798), [#1799](https://github.com/WhiteTowerAI/ohmygame/pull/1799) by @dogxii)
- In the desktop app, chats no longer stay loading after the Browser panel was opened a few times: a closed panel frees its connection.
  ([#1783](https://github.com/WhiteTowerAI/ohmygame/pull/1783) by @ShiYioo)
- While Claude Code waits to try a request again, the chat says so instead of showing Thinking.
  ([#1790](https://github.com/WhiteTowerAI/ohmygame/pull/1790) by @ShiYioo)
- Refreshing or replacing a custom provider keeps its model list and hidden models right.
  ([#1777](https://github.com/WhiteTowerAI/ohmygame/pull/1777), [#1778](https://github.com/WhiteTowerAI/ohmygame/pull/1778) by @sangcodex)
- On Windows, Codex chats and Codex Image work when OhMyGame was started from a Codex terminal, and folders and Skills with non-ASCII names, files saved with a BOM, Show in Explorer, cancelled builds, menu shortcuts and the address phones pair with all work.
  ([#1811](https://github.com/WhiteTowerAI/ohmygame/pull/1811), [#1819](https://github.com/WhiteTowerAI/ohmygame/pull/1819), [#1826](https://github.com/WhiteTowerAI/ohmygame/pull/1826), [#1830](https://github.com/WhiteTowerAI/ohmygame/pull/1830), [#1831](https://github.com/WhiteTowerAI/ohmygame/pull/1831) by @dogxii)
- Switching back to a project shows its last chat at once, and lists no longer wait on slow program checks.
  ([#1813](https://github.com/WhiteTowerAI/ohmygame/pull/1813), [#1814](https://github.com/WhiteTowerAI/ohmygame/pull/1814) by @dogxii)
- Messages sent quickly one after another are answered in the order they were sent.
  ([#1829](https://github.com/WhiteTowerAI/ohmygame/pull/1829) by @dogxii)
- A playtest says how long its waits may take in all, and a stopped run says where it stopped first.
  ([#1812](https://github.com/WhiteTowerAI/ohmygame/pull/1812) by @dogxii)
- On macOS, tools an agent starts no longer show a node icon in the Dock.
  ([#1834](https://github.com/WhiteTowerAI/ohmygame/pull/1834) by @dogxii)
- Chats brought over from beta.5 show commands, reads and edits with their own icons.
  ([#1849](https://github.com/WhiteTowerAI/ohmygame/pull/1849) by @dogxii)
- On Windows, ZIPs made with Explorer keep their Chinese, Japanese or Korean file names, ZIPs made with PowerShell import, and a file open in another program says so when it can't be saved, renamed or deleted.
  ([#1848](https://github.com/WhiteTowerAI/ohmygame/pull/1848), [#1850](https://github.com/WhiteTowerAI/ohmygame/pull/1850) by @dogxii)
- The model picker shows OpenCode's provider beside the model name.
  ([#1828](https://github.com/WhiteTowerAI/ohmygame/pull/1828) by @dogxii)
- Home offers TapTap Maker again, and the Godot starter says it needs Godot 4.3 or later.
  ([#1821](https://github.com/WhiteTowerAI/ohmygame/pull/1821) by @dogxii)

## [0.0.0-beta.5.14] - 2026-12-04

### Added

- First-run setup is two steps: pick the language, theme and palette with a live preview, then connect the coding agents found on this computer or a model provider, including Ollama, LM Studio and custom providers.
  ([#1322](https://github.com/WhiteTowerAI/ohmygame/pull/1322) by @dogxii)
- The agent reads the Canvas in brief and edits it in one step with `canvas_read` and `canvas_edit`: adding, updating, grouping, connecting and removing nodes. External agents get the same tools over OhMyGame's MCP server.
  ([#1353](https://github.com/WhiteTowerAI/ohmygame/pull/1353) by @dogxii, [#1355](https://github.com/WhiteTowerAI/ohmygame/pull/1355) by @dogxii, [#1358](https://github.com/WhiteTowerAI/ohmygame/pull/1358) by @dogxii)
- Codex subagents and commands still running after a turn show as Codex tasks, with their output and approvals, and can be stopped.
  ([#1273](https://github.com/WhiteTowerAI/ohmygame/pull/1273) by @ShiYioo)
- Switching a conversation from a coding agent CLI to the built-in agent hands over the request, plan, choices and recorded work, and the agent can look up earlier turns with `recall_history`.
  ([#1256](https://github.com/WhiteTowerAI/ohmygame/pull/1256) by @ShiYioo)
- Settings → Providers lists Claude Code, Codex and OpenCode in an Agent group, and Settings → Account links to the account site to add GitHub or Google sign-in.
  ([#1316](https://github.com/WhiteTowerAI/ohmygame/pull/1316) by @dogxii, [#1332](https://github.com/WhiteTowerAI/ohmygame/pull/1332) by @dogxii)
- Doubao Voice 0.2.0 adds Speech Synthesis 3.0 with 69 voices, and Seedance 0.2.0 adds Seed Audio 1.5 speech on the Ark key.
  ([#1315](https://github.com/WhiteTowerAI/ohmygame/pull/1315) by @dogxii, [#1319](https://github.com/WhiteTowerAI/ohmygame/pull/1319) by @dogxii, [#1327](https://github.com/WhiteTowerAI/ohmygame/pull/1327) by @dogxii)
- Two new templates come first: Operation Ironhold and Voxel Vanguard. The Community games among the examples follow, with their Community covers.
  ([#1373](https://github.com/WhiteTowerAI/ohmygame/pull/1373) by @xinyang6879, [#1333](https://github.com/WhiteTowerAI/ohmygame/pull/1333) by @xinyang6879)

### Changed

- Home, Projects, Community and Plugins use wider pages on big screens, with up to five cards a row, and start with one row of tabs, filters and actions instead of a page title.
  ([#1326](https://github.com/WhiteTowerAI/ohmygame/pull/1326) by @dogxii)
- The interface draws a focus ring for the keyboard, ends animations at once when reduced motion is on, shows the app's own tooltips sooner and on keyboard focus, and asks in its own dialog before deleting files, folders or connections.
  ([#1337](https://github.com/WhiteTowerAI/ohmygame/pull/1337) by @dogxii, [#1336](https://github.com/WhiteTowerAI/ohmygame/pull/1336) by @dogxii, [#1338](https://github.com/WhiteTowerAI/ohmygame/pull/1338) by @dogxii)
- Settings, plugin pages and the project workspace are quieter: one header per provider page, one way to connect each provider, single-line plugin rows, and code blocks named by their language.
  ([#1343](https://github.com/WhiteTowerAI/ohmygame/pull/1343) by @dogxii, [#1346](https://github.com/WhiteTowerAI/ohmygame/pull/1346) by @dogxii, [#1347](https://github.com/WhiteTowerAI/ohmygame/pull/1347) by @dogxii, [#1349](https://github.com/WhiteTowerAI/ohmygame/pull/1349) by @dogxii, [#1372](https://github.com/WhiteTowerAI/ohmygame/pull/1372) by @dogxii)
- A Canvas document changed in two places at once keeps both edits when they touch different lines; only edits to the same lines are a conflict.
  ([#1376](https://github.com/WhiteTowerAI/ohmygame/pull/1376) by @dogxii)
- Opening a plugin in Plugins → Discover shows it in a dialog over the cards; ← and → step to the next one, and Esc closes it.
  ([#1371](https://github.com/WhiteTowerAI/ohmygame/pull/1371) by @dogxii)
- A Community game's page shows views and likes the way its card does.
  ([#1348](https://github.com/WhiteTowerAI/ohmygame/pull/1348) by @dogxii)
- Checkpoints of large projects are faster and hold up the app less.
  ([#1280](https://github.com/WhiteTowerAI/ohmygame/pull/1280) by @xuhongbo)

### Removed

- Canvas Asset presets, the built-in pixel and effects packs and plugin canvas presets. Boards that used them open with their uploads, group names and guide text kept.
  ([#1310](https://github.com/WhiteTowerAI/ohmygame/pull/1310) by @dihuangdh)
- Fix pixel art, Check pixel art and AI image cutout from Image tools. Remove background stays, and is turned off with a hint when no connected provider can remove backgrounds.
  ([#1328](https://github.com/WhiteTowerAI/ohmygame/pull/1328) by @dihuangdh, [#1330](https://github.com/WhiteTowerAI/ohmygame/pull/1330) by @dihuangdh)

### Fixed

- Claude Code lists its models when it is signed in only through the `env` of `~/.claude/settings.json`, such as an API key or gateway.
  ([#1365](https://github.com/WhiteTowerAI/ohmygame/pull/1365) by @xinyang6879)
- Force-stopping Codex no longer leaves its background terminals running on macOS and Linux.
  ([#1360](https://github.com/WhiteTowerAI/ohmygame/pull/1360) by @ShiYioo)
- The plugin market offers only versions this OhMyGame can run, instead of an update that asks to update an app that is already up to date.
  ([#1362](https://github.com/WhiteTowerAI/ohmygame/pull/1362) by @dogxii)
- A plugin turned off for every project no longer turns its Skills on in projects that only followed that switch.
  ([#1339](https://github.com/WhiteTowerAI/ohmygame/pull/1339) by @dogxii)
- Setup previews light themes correctly in a dark window, leaving it in a new language switches every screen, and replaying it from Settings no longer brings it back.
  ([#1322](https://github.com/WhiteTowerAI/ohmygame/pull/1322) by @dogxii)
- Boards copied from an example or imported fit the view when first opened, default board names follow the app's language, and an empty template upload slot no longer fails its group.
  ([#1336](https://github.com/WhiteTowerAI/ohmygame/pull/1336) by @dogxii, [#1310](https://github.com/WhiteTowerAI/ohmygame/pull/1310) by @dihuangdh)
- The Canvas grid picker's cells stay square.
  ([#1331](https://github.com/WhiteTowerAI/ohmygame/pull/1331) by @dihuangdh)
- The main window is named OhMyGame in the taskbar and window switcher.
  ([#1341](https://github.com/WhiteTowerAI/ohmygame/pull/1341) by @mutabalShawandar)

## [0.0.0-beta.5.13] - 2026-12-03

### Added

- Media the agent generates (images, background removal, 3D models, animations, video and audio) is placed on the project's Canvas as nodes, linked to the nodes it was made from. Generating again adds a version to the same node. Agents can also look up 3D model options and animation moves before generating.
  ([#1290](https://github.com/WhiteTowerAI/ohmygame/pull/1290) by @dogxii, [#1291](https://github.com/WhiteTowerAI/ohmygame/pull/1291) by @dogxii, [#1307](https://github.com/WhiteTowerAI/ohmygame/pull/1307) by @dogxii)
- Turn off image, video, 3D, speech, sound effect or music generation for the agent, in Settings → Providers → Default models or for one project in Canvas.
  ([#1303](https://github.com/WhiteTowerAI/ohmygame/pull/1303) by @dogxii)
- Drop any folder or ZIP file onto Projects to import it, not only archives exported from OhMyGame.
  ([#1264](https://github.com/WhiteTowerAI/ohmygame/pull/1264) by @dogxii)
- Two games made by Community creators join the examples in Explore: Cloud Step Farm and Toy Lanes.
  ([#1321](https://github.com/WhiteTowerAI/ohmygame/pull/1321) by @xinyang6879)

### Changed

- Settings → Providers lists each provider once in its group, with the ones you've added first and a new Added filter.
  ([#1261](https://github.com/WhiteTowerAI/ohmygame/pull/1261) by @dogxii)
- Plugin Discover is grouped by what plugins do and has a Mine tab. In a project, `@` lists only the engines and tools that are on there; turn plugins on from the project's Plugins sheet.
  ([#1259](https://github.com/WhiteTowerAI/ohmygame/pull/1259) by @dogxii, [#1260](https://github.com/WhiteTowerAI/ohmygame/pull/1260) by @dogxii)
- Canvas boards keep their layout in the board file, and pan and zoom stay on this computer. Projects move their canvas layout, asset records and generation history to the new format when opened.
  ([#1287](https://github.com/WhiteTowerAI/ohmygame/pull/1287) by @dogxii, [#1288](https://github.com/WhiteTowerAI/ohmygame/pull/1288) by @dogxii, [#1292](https://github.com/WhiteTowerAI/ohmygame/pull/1292) by @dogxii, [#1294](https://github.com/WhiteTowerAI/ohmygame/pull/1294) by @dogxii, [#1298](https://github.com/WhiteTowerAI/ohmygame/pull/1298) by @dogxii)
- Rename a Canvas node or group in place instead of in a details dialog, and copy a node's ID from its menu.
  ([#1262](https://github.com/WhiteTowerAI/ohmygame/pull/1262) by @dihuangdh)
- Liking a Community game needs an account; signed-out likes open sign-in.
  ([#1272](https://github.com/WhiteTowerAI/ohmygame/pull/1272) by @dogxii)
- Godot is offered as a plugin project type, after Web Game, General Game and Asset Canvas.
  ([#1238](https://github.com/WhiteTowerAI/ohmygame/pull/1238) by @dihuangdh)
- Search moves to an icon beside the logo in the sidebar; ⌘K / Ctrl+K still opens it.
  ([#1312](https://github.com/WhiteTowerAI/ohmygame/pull/1312) by @dogxii)
- ElevenLabs 0.2.0 adds Eleven v4 Turbo, Music v2 and Scribe v3 and drops the models ElevenLabs retired.
  ([#1308](https://github.com/WhiteTowerAI/ohmygame/pull/1308) by @dogxii)
- Smaller desktop download, faster startup, smoother dragging on large canvases, lighter project galleries, lower memory while publishing, and fewer canvas rereads by the agent.
  ([#1265](https://github.com/WhiteTowerAI/ohmygame/pull/1265) by @dogxii, [#1266](https://github.com/WhiteTowerAI/ohmygame/pull/1266) by @dogxii, [#1267](https://github.com/WhiteTowerAI/ohmygame/pull/1267) by @dogxii, [#1270](https://github.com/WhiteTowerAI/ohmygame/pull/1270) by @dogxii, [#1269](https://github.com/WhiteTowerAI/ohmygame/pull/1269) by @dogxii, [#1284](https://github.com/WhiteTowerAI/ohmygame/pull/1284) by @dogxii)

### Fixed

- Accounts signed in with email no longer show the email address as their name.
  ([#1314](https://github.com/WhiteTowerAI/ohmygame/pull/1314) by @dogxii)
- A project's Assets lists the asset sources of the plugins on in that project.
  ([#1247](https://github.com/WhiteTowerAI/ohmygame/pull/1247) by @dogxii)
- OpenRouter videos survive a brief failure while their status is checked.
  ([#1237](https://github.com/WhiteTowerAI/ohmygame/pull/1237) by @Aden-Q)
- Canvas edits are saved before opening provider settings, and creating a blank project keeps any error in its own dialog.
  ([#1230](https://github.com/WhiteTowerAI/ohmygame/pull/1230) by @dogxii, [#1229](https://github.com/WhiteTowerAI/ohmygame/pull/1229) by @dogxii)
- The renderer releases panels, canvases and images it no longer shows, and the main window reloads after a crash.
  ([#1274](https://github.com/WhiteTowerAI/ohmygame/pull/1274) by @ShiYioo)
- The background service stops when the app that started it goes away.
  ([#1309](https://github.com/WhiteTowerAI/ohmygame/pull/1309) by @dogxii)
- Windows tray badges keep their size at display scaling above 100%, and notifications keep arriving after one fails.
  ([#1255](https://github.com/WhiteTowerAI/ohmygame/pull/1255) by @ShiYioo)
- Closing a game while its recording starts no longer leaves a hidden window behind.
  ([#1257](https://github.com/WhiteTowerAI/ohmygame/pull/1257) by @ShiYioo)
- Settings uses the whole window, and long model names no longer crowd the prompt toolbar.
  ([#1263](https://github.com/WhiteTowerAI/ohmygame/pull/1263) by @xinyang6879)
## [0.0.0-beta.5.12] - 2026-12-01

### Added

- Sign in with a code sent to your email address.
  ([#1105](https://github.com/WhiteTowerAI/ohmygame/pull/1105) by @xinyang6879)
- Use coding agent models for short tasks outside chat, including game ideas, project names, and Canvas text. Plugin panels can also offer those models in their assistants.
  ([#1208](https://github.com/WhiteTowerAI/ohmygame/pull/1208) by @dogxii, [#1210](https://github.com/WhiteTowerAI/ohmygame/pull/1210) by @dogxii, [#1214](https://github.com/WhiteTowerAI/ohmygame/pull/1214) by @dogxii)
- Pick a recent model, change its thinking level, and use Fast mode on supported Codex and Claude Code models. Coding agents can also show the skills available in a project.
  ([#1196](https://github.com/WhiteTowerAI/ohmygame/pull/1196) by @dogxii, [#1197](https://github.com/WhiteTowerAI/ohmygame/pull/1197) by @dogxii, [#1188](https://github.com/WhiteTowerAI/ohmygame/pull/1188) by @dihuangdh)
- Zoom the desktop interface from Settings → Appearance and see local token usage on its own page.
  ([#1251](https://github.com/WhiteTowerAI/ohmygame/pull/1251) by @dogxii, [#1218](https://github.com/WhiteTowerAI/ohmygame/pull/1218) by @dogxii)
- Save a workspace layout for each project, maximize a panel area, and scroll crowded panel tabs. Reload the game directly from its toolbar.
  ([#1160](https://github.com/WhiteTowerAI/ohmygame/pull/1160) by @dogxii, [#1192](https://github.com/WhiteTowerAI/ohmygame/pull/1192) by @dogxii, [#1224](https://github.com/WhiteTowerAI/ohmygame/pull/1224) by @dogxii)
- Clear older project file history on demand or set it to expire automatically.
  ([#1138](https://github.com/WhiteTowerAI/ohmygame/pull/1138) by @ShiYioo)
- Plugin pages can generate images and audio through configured models. Panel assistants can show previous turns and offer a model picker. Image plugins can expose their own model settings.
  ([#1111](https://github.com/WhiteTowerAI/ohmygame/pull/1111) by @dogxii, [#1124](https://github.com/WhiteTowerAI/ohmygame/pull/1124) by @dihuangdh, [#1193](https://github.com/WhiteTowerAI/ohmygame/pull/1193) by @dogxii)

### Changed

- Home uses a shared new project dialog and shows recent projects. New games open with a simpler layout, and restoring the default layout brings those same tabs back.
  ([#1219](https://github.com/WhiteTowerAI/ohmygame/pull/1219) by @dogxii, [#1222](https://github.com/WhiteTowerAI/ohmygame/pull/1222) by @dogxii, [#1240](https://github.com/WhiteTowerAI/ohmygame/pull/1240) by @dihuangdh, [#1252](https://github.com/WhiteTowerAI/ohmygame/pull/1252) by @dogxii)
- The Home template shelf downloads the files it needs the first time you play or remix a template. Community games open in the page and can be moved into their own desktop window.
  ([#1157](https://github.com/WhiteTowerAI/ohmygame/pull/1157) by @dogxii, [#1222](https://github.com/WhiteTowerAI/ohmygame/pull/1222) by @dogxii)
- Browse plugins by category in Discover and find your own plugins and drafts in Installed. The plugin's details open beside the list.
  ([#1191](https://github.com/WhiteTowerAI/ohmygame/pull/1191) by @dogxii)
- Connect a custom provider and choose its models during setup. The Agent settings page holds the chat default, the media defaults can take you to provider setup, and missing model, sign-in, and quota messages give more specific guidance.
  ([#1211](https://github.com/WhiteTowerAI/ohmygame/pull/1211) by @dogxii, [#1215](https://github.com/WhiteTowerAI/ohmygame/pull/1215) by @dogxii, [#1216](https://github.com/WhiteTowerAI/ohmygame/pull/1216) by @dogxii, [#1234](https://github.com/WhiteTowerAI/ohmygame/pull/1234) by @dogxii)
- Verified image, video, audio, and 3D vendor plugins come with the app. Existing supported connections move to those plugins.
  ([#1127](https://github.com/WhiteTowerAI/ohmygame/pull/1127) by @dogxii, [#1134](https://github.com/WhiteTowerAI/ohmygame/pull/1134) by @dogxii, [#1136](https://github.com/WhiteTowerAI/ohmygame/pull/1136) by @dogxii, [#1220](https://github.com/WhiteTowerAI/ohmygame/pull/1220) by @dogxii, [#1221](https://github.com/WhiteTowerAI/ohmygame/pull/1221) by @dogxii)
- Assets now live in each project. Open Assets alongside the Asset Canvas to find project files and available plugin sources. Rendered 3D thumbnails are cached.
  ([#1166](https://github.com/WhiteTowerAI/ohmygame/pull/1166) by @dogxii, [#1167](https://github.com/WhiteTowerAI/ohmygame/pull/1167) by @dogxii, [#1178](https://github.com/WhiteTowerAI/ohmygame/pull/1178) by @dogxii, [#1190](https://github.com/WhiteTowerAI/ohmygame/pull/1190) by @dogxii, [#1140](https://github.com/WhiteTowerAI/ohmygame/pull/1140) by @dogxii)
- Desktop installers can also be offered through the mainland China download mirror.
  ([#1133](https://github.com/WhiteTowerAI/ohmygame/pull/1133) by @xinyang6879)

### Removed

- Interactive Story is no longer a new project type. Existing stories open as Web Games using the runtime in their own project files. Plugins no longer supply project templates.
  ([#1147](https://github.com/WhiteTowerAI/ohmygame/pull/1147) by @dihuangdh, [#1171](https://github.com/WhiteTowerAI/ohmygame/pull/1171) by @dihuangdh)
- Canvas no longer offers Retry for a stopped generation. Start a new generation when needed.
  ([#1153](https://github.com/WhiteTowerAI/ohmygame/pull/1153) by @dihuangdh)

### Fixed

- Multiple Asset Canvas boards open again. In-progress media generation no longer holds up a file checkpoint, and image previews stay steady during updates.
  ([#1235](https://github.com/WhiteTowerAI/ohmygame/pull/1235) by @dihuangdh, [#1150](https://github.com/WhiteTowerAI/ohmygame/pull/1150) by @xinyang6879, [#1072](https://github.com/WhiteTowerAI/ohmygame/pull/1072) by @dogxii)
- Plugins keep their panels open across workspace restores and file writes. Tools with colliding names or long server names remain discoverable and reach the correct MCP server.
  ([#1212](https://github.com/WhiteTowerAI/ohmygame/pull/1212) by @dogxii, [#1141](https://github.com/WhiteTowerAI/ohmygame/pull/1141) by @dihuangdh, [#1227](https://github.com/WhiteTowerAI/ohmygame/pull/1227) by @dogxii, [#1228](https://github.com/WhiteTowerAI/ohmygame/pull/1228) by @dogxii)
- Plan mode shows the plan for review and stays consistent when editing and retrying. Codex questions stay in chat, and generated images can arrive before the turn ends.
  ([#1135](https://github.com/WhiteTowerAI/ohmygame/pull/1135) by @dihuangdh, [#1156](https://github.com/WhiteTowerAI/ohmygame/pull/1156) by @ShiYioo, [#1076](https://github.com/WhiteTowerAI/ohmygame/pull/1076) by @dogxii, [#1144](https://github.com/WhiteTowerAI/ohmygame/pull/1144) by @xinyang6879)
- Find the CLI bundled with the Windows Codex app, wait for OpenCode's model list, and recognize Antigravity's reported tool calls and thinking levels. A CLI that exits during a control reply no longer stops the local service.
  ([#1152](https://github.com/WhiteTowerAI/ohmygame/pull/1152) by @ShiYioo, [#1186](https://github.com/WhiteTowerAI/ohmygame/pull/1186) by @dihuangdh, [#1249](https://github.com/WhiteTowerAI/ohmygame/pull/1249) by @dogxii, [#1213](https://github.com/WhiteTowerAI/ohmygame/pull/1213) by @dogxii)
- Save project exports straight to disk and allow project removal after restoring workspace files. Close the new project dialog when navigating away.
  ([#1159](https://github.com/WhiteTowerAI/ohmygame/pull/1159) by @xinyang6879, [#1126](https://github.com/WhiteTowerAI/ohmygame/pull/1126) by @dogxii, [#1250](https://github.com/WhiteTowerAI/ohmygame/pull/1250) by @dogxii)
- Keep hosted multiplayer rooms running when a command is sent twice. Navigating during a playtest no longer counts canceled requests as failures.
  ([#1179](https://github.com/WhiteTowerAI/ohmygame/pull/1179) by @Aden-Q, [#1146](https://github.com/WhiteTowerAI/ohmygame/pull/1146) by @xinyang6879)
- Explain when sign-in cannot reach the service. The local service continues closing after a cleanup step fails and revokes external agent sessions even if it cannot remove the endpoint file.
  ([#1083](https://github.com/WhiteTowerAI/ohmygame/pull/1083) by @LeeX852, [#1198](https://github.com/WhiteTowerAI/ohmygame/pull/1198) by @Aden-Q, [#1199](https://github.com/WhiteTowerAI/ohmygame/pull/1199) by @Aden-Q)

### Security

- Update dependencies to versions with fixes for reported advisories.
  ([#1243](https://github.com/WhiteTowerAI/ohmygame/pull/1243) by @Aden-Q)

## [0.0.0-beta.5.11] - 2026-11-24

### Added

- A project can carry its own copy of a plugin, which it uses in place of the installed one. Copy an installed plugin into a project from its Plugins sheet, or ask the agent to.
  ([#1068](https://github.com/WhiteTowerAI/ohmygame/pull/1068) by @dogxii, [#1078](https://github.com/WhiteTowerAI/ohmygame/pull/1078) by @dogxii)
- Publish a Plugin Builder plugin to GitHub in one step after signing in with GitHub, so the plugin market lists it.
  ([#1089](https://github.com/WhiteTowerAI/ohmygame/pull/1089) by @dogxii, [#1094](https://github.com/WhiteTowerAI/ohmygame/pull/1094) by @dogxii)
- The publish dialog shows what a game publishes: its size against the 100 MB limit, its largest files and its top-level folders.
  ([#1077](https://github.com/WhiteTowerAI/ohmygame/pull/1077) by @dogxii)
- Plugins that test a game can play several players at once, reload the page, take a player off line and back, and open a path within the preview.
  ([#1015](https://github.com/WhiteTowerAI/ohmygame/pull/1015) by @xinyang6879)

### Changed

- A project opened from an existing folder or imported from an archive doesn't install its dependencies or run until you start it or send a message.
  ([#1066](https://github.com/WhiteTowerAI/ohmygame/pull/1066) by @dogxii)
- Images sent in a conversation, and media and files OhMyGame generates or imports, stay in the project's `.ohmygame/` folder and no longer go into published games, commits or exports. The agent copies a file into the game when the game uses it. Generated files are named after their prompt.
  ([#1070](https://github.com/WhiteTowerAI/ohmygame/pull/1070) by @dogxii, [#1071](https://github.com/WhiteTowerAI/ohmygame/pull/1071) by @dogxii, [#1081](https://github.com/WhiteTowerAI/ohmygame/pull/1081) by @dogxii)
- Publishing any game recompresses its PNGs without loss and removes camera, location and author metadata from its JPEGs.
  ([#1077](https://github.com/WhiteTowerAI/ohmygame/pull/1077) by @dogxii)
- Market plugins install from GitHub releases the market has signed. Choose in Plugin sources whether downloads come from GitHub or the OhMyGame mirror. Plugins can no longer be added from npm.
  ([#1085](https://github.com/WhiteTowerAI/ohmygame/pull/1085) by @dogxii, [#1095](https://github.com/WhiteTowerAI/ohmygame/pull/1095) by @dogxii)
- A plugin you allow is allowed in every project, without a second approval for each folder.
  ([#1080](https://github.com/WhiteTowerAI/ohmygame/pull/1080) by @dogxii)
- The external MCP server is marked Legacy; new workflows start from Agents settings.
  ([#1038](https://github.com/WhiteTowerAI/ohmygame/pull/1038) by @dogxii)
- The Plugins page's Add menu no longer offers to restart with plugins off. The notice shown when the plugin service stops still does.
  ([#1047](https://github.com/WhiteTowerAI/ohmygame/pull/1047) by @dihuangdh)
- Community game cards no longer show comment counts; a game's page still does.
  ([#1067](https://github.com/WhiteTowerAI/ohmygame/pull/1067) by @dogxii)
- Text in the plugin screens, chat, settings, the Game panel and publishing is shorter and plainer, and the Chinese UI says Agent throughout.
  ([#1098](https://github.com/WhiteTowerAI/ohmygame/pull/1098) by @dogxii, [#1100](https://github.com/WhiteTowerAI/ohmygame/pull/1100) by @dogxii, [#1101](https://github.com/WhiteTowerAI/ohmygame/pull/1101) by @dogxii)

### Removed

- Project panels in `.ohmygame/panels/` no longer load. Their files stay where they are; ask the agent to rewrite a panel as a plugin the project carries.
  ([#1079](https://github.com/WhiteTowerAI/ohmygame/pull/1079) by @dogxii)

### Fixed

- Desktop updates download through the current system proxy, including one turned on after OhMyGame started.
  ([#1036](https://github.com/WhiteTowerAI/ohmygame/pull/1036) by @ShiYioo)
- On macOS, updating says that OhMyGame closes and reopens by itself, and a copy macOS runs read-only says to move it into Applications with Finder. The sidebar shows the update installing.
  ([#1048](https://github.com/WhiteTowerAI/ohmygame/pull/1048) by @xinyang6879)
- Links to Windows paths such as `E:\project\file.ts` in replies open the file in the project instead of the browser.
  ([#1049](https://github.com/WhiteTowerAI/ohmygame/pull/1049) by @ShiYioo)
- Project images in replies show instead of their alt text.
  ([#1064](https://github.com/WhiteTowerAI/ohmygame/pull/1064) by @dogxii)
- On Windows, Claude Code installed with npm is found, and its models no longer disappear from the model picker.
  ([#1087](https://github.com/WhiteTowerAI/ohmygame/pull/1087) by @Clubhouse1661, [#1090](https://github.com/WhiteTowerAI/ohmygame/pull/1090) by @ShiYioo)
- Plugins that share a GitHub repository no longer show or rank by that repository's stars.
  ([#1096](https://github.com/WhiteTowerAI/ohmygame/pull/1096) by @dogxii)

## [0.0.0-beta.5.10] - 2026-11-23

### Added

- See which projects and conversations have agent results you haven't read, with a dot on Home, in Projects and on the editor rail, and an amber icon when an agent waits for an approval, an answer or a plan.
  ([#1046](https://github.com/WhiteTowerAI/ohmygame/pull/1046) by @dogxii)
- The Dock on macOS, and the taskbar and tray on Windows, show finished agent tasks you haven't read until you see them in their conversation.
  ([#1039](https://github.com/WhiteTowerAI/ohmygame/pull/1039) by @ShiYioo)
- Plugins can give project templates to start a new project from.
  ([#1040](https://github.com/WhiteTowerAI/ohmygame/pull/1040) by @dihuangdh)

### Changed

- Installed plugins show their list beside the selected plugin's details, with filters for plugins on in every project and plugins with updates.
  ([#1041](https://github.com/WhiteTowerAI/ohmygame/pull/1041) by @dogxii)
- The conversation no longer shows the agent's thinking text. It shows Thinking, the agent's progress messages and its tool activity, as before beta.5.9.
  ([#1060](https://github.com/WhiteTowerAI/ohmygame/pull/1060) by @dogxii)

### Fixed

- A plugin that needs a newer OhMyGame asks you to update the app instead of failing with a validation error.
  ([#1029](https://github.com/WhiteTowerAI/ohmygame/pull/1029) by @dogxii)
- A plugin request that fails on the network says why, such as a connection timeout, instead of only "fetch failed".
  ([#1050](https://github.com/WhiteTowerAI/ohmygame/pull/1050) by @xinyang6879)
- Image generation with Codex on macOS starts Codex from its installed program instead of a link to it, which kept its sandbox from starting on some installs.
  ([#1033](https://github.com/WhiteTowerAI/ohmygame/pull/1033) by @dogxii)

## [0.0.0-beta.5.9] - 2026-11-20

### Added

- Play engine projects from the Game panel: when a folder has no web build, it offers the engine plugin's start commands, such as running the game in Unity, and allows a detected engine plugin from there.
  ([#983](https://github.com/WhiteTowerAI/ohmygame/pull/983) by @dogxii, [#987](https://github.com/WhiteTowerAI/ohmygame/pull/987) by @dogxii)
- See the agent's thinking in the conversation as it streams, then folded with how long it took.
  ([#1022](https://github.com/WhiteTowerAI/ohmygame/pull/1022) by @ShiYioo)
- See where links in replies go before following them, preview project files from a link, and copy or open links from their menu. The desktop window also has a basic right-click menu for text.
  ([#1025](https://github.com/WhiteTowerAI/ohmygame/pull/1025) by @dihuangdh)
- Comment on published games and see comment counts on game cards.
  ([#1023](https://github.com/WhiteTowerAI/ohmygame/pull/1023) by @dihuangdh)
- Let agents search the Library and its plugin sources and add an asset to the project once you allow it, crediting its author in CREDITS.md where the license asks.
  ([#1019](https://github.com/WhiteTowerAI/ohmygame/pull/1019) by @xinyang6879)
- Browse plugin Library sources by their own collections, keep recent browses until you refresh, listen to sounds before adding them, and load a source's interactive preview, such as a 3D viewer, on request.
  ([#982](https://github.com/WhiteTowerAI/ohmygame/pull/982) by @xinyang6879, [#1024](https://github.com/WhiteTowerAI/ohmygame/pull/1024) by @xinyang6879)
- Let plugin panels answer agent tools and share what you're looking at, save their files while an agent works, use your AI models, import the project's modules, open each other with a state, add what they make to the Library, read their own files and run an assistant with their tools.
  ([#1003](https://github.com/WhiteTowerAI/ohmygame/pull/1003) by @dogxii, [#1004](https://github.com/WhiteTowerAI/ohmygame/pull/1004) by @dogxii, [#1005](https://github.com/WhiteTowerAI/ohmygame/pull/1005) by @dogxii, [#1006](https://github.com/WhiteTowerAI/ohmygame/pull/1006) by @dogxii, [#1008](https://github.com/WhiteTowerAI/ohmygame/pull/1008) by @dogxii, [#1009](https://github.com/WhiteTowerAI/ohmygame/pull/1009) by @dogxii, [#1010](https://github.com/WhiteTowerAI/ohmygame/pull/1010) by @dogxii, [#1012](https://github.com/WhiteTowerAI/ohmygame/pull/1012) by @dogxii)
- Let agents take a screenshot of any plugin panel the project shows.
  ([#1011](https://github.com/WhiteTowerAI/ohmygame/pull/1011) by @dogxii)
- Update every plugin at once or one from its card, and update plugins from npm automatically when the new version asks for nothing new.
  ([#985](https://github.com/WhiteTowerAI/ohmygame/pull/985) by @dogxii, [#996](https://github.com/WhiteTowerAI/ohmygame/pull/996) by @dogxii, [#1014](https://github.com/WhiteTowerAI/ohmygame/pull/1014) by @Games55k)
- Tell agents which generation options the selected model didn't apply, which arguments they misspelled, and which image sizes a model supports.
  ([#998](https://github.com/WhiteTowerAI/ohmygame/pull/998) by @dogxii, [#999](https://github.com/WhiteTowerAI/ohmygame/pull/999) by @dogxii)
- Choose whether OpenAI Images connections send an image format, for endpoints that reject it.
  ([#997](https://github.com/WhiteTowerAI/ohmygame/pull/997) by @dogxii)

### Changed

- The preinstalled Unity, Cocos Creator, Godot and Unreal Engine plugins turn on in folders they recognize and add a start command to the Game panel. Blender, Aseprite, Tiled, WeChat and Douyin Mini Games and TapTap Maker start off, and you turn them on per project.
  ([#988](https://github.com/WhiteTowerAI/ohmygame/pull/988) by @dogxii)
- Menu items that open a dialog no longer end with an ellipsis.
  ([#1026](https://github.com/WhiteTowerAI/ohmygame/pull/1026) by @dihuangdh)

### Fixed

- Turning off a plugin that a project's files turned on now sticks, and a General project starts with the web preview off only in a recognized engine folder.
  ([#984](https://github.com/WhiteTowerAI/ohmygame/pull/984) by @dogxii)
- Add from Library on the Asset Canvas now shows the Library's own assets, with the project's media on a separate tab.
  ([#986](https://github.com/WhiteTowerAI/ohmygame/pull/986) by @xinyang6879)
- Hosted turn-based multiplayer games wait for a player to return before timing out a turn.
  ([#995](https://github.com/WhiteTowerAI/ohmygame/pull/995) by @xinyang6879)
- Windows upgrades close leftover background processes from the old installation, ask before forcing the app to close, and give a diagnostic log when a file stays locked.
  ([#1028](https://github.com/WhiteTowerAI/ohmygame/pull/1028) by @ShiYioo)
- The image preview covers the Windows window controls, so closing the preview no longer closes the app.
  ([#1032](https://github.com/WhiteTowerAI/ohmygame/pull/1032) by @ShiYioo)
## [0.0.0-beta.5.8] - 2026-11-18

### Added

- Browse websites in an app panel, use plugin shortcuts, and let agents read pages and interact with the shared browser.
  ([#813](https://github.com/WhiteTowerAI/ohmygame/pull/813) by @dogxii, [#814](https://github.com/WhiteTowerAI/ohmygame/pull/814) by @dogxii)
- Inspect the instructions given to an agent, add your own, and answer structured questions in the conversation.
  ([#810](https://github.com/WhiteTowerAI/ohmygame/pull/810) by @dogxii, [#821](https://github.com/WhiteTowerAI/ohmygame/pull/821) by @dogxii)
- Keep desktop plugin connections running after closing the window, with an explicit background-running setting. Quit still stops them.
  ([#816](https://github.com/WhiteTowerAI/ohmygame/pull/816) by @dogxii)
- Support optional Feishu bot controls, model and thinking settings, and Computer Use with remembered, revocable app consent on macOS. These plugins are installed separately.
  ([#820](https://github.com/WhiteTowerAI/ohmygame/pull/820) by @dogxii, [#822](https://github.com/WhiteTowerAI/ohmygame/pull/822) by @dogxii)
- Choose optional plugin providers for images, video, audio and 3D; discover vendor models and configure them alongside built-in providers.
  ([#787](https://github.com/WhiteTowerAI/ohmygame/pull/787) by @dogxii, [#794](https://github.com/WhiteTowerAI/ohmygame/pull/794) by @dogxii, [#803](https://github.com/WhiteTowerAI/ohmygame/pull/803) by @dogxii, [#807](https://github.com/WhiteTowerAI/ohmygame/pull/807) by @dogxii)
- Use resumable image background removal and saved ComfyUI image workflows, and configure local reference-voice speech for GPT-SoVITS.
  ([#911](https://github.com/WhiteTowerAI/ohmygame/pull/911) by @dogxii, [#919](https://github.com/WhiteTowerAI/ohmygame/pull/919) by @dogxii, [#920](https://github.com/WhiteTowerAI/ohmygame/pull/920) by @dogxii, [#921](https://github.com/WhiteTowerAI/ohmygame/pull/921) by @dogxii)
- Use plugin voices, transcription, speech options and 3D processing, including remeshing and animation, when the chosen provider supports them.
  ([#861](https://github.com/WhiteTowerAI/ohmygame/pull/861) by @dogxii, [#863](https://github.com/WhiteTowerAI/ohmygame/pull/863) by @dogxii, [#881](https://github.com/WhiteTowerAI/ohmygame/pull/881) by @dogxii, [#883](https://github.com/WhiteTowerAI/ohmygame/pull/883) by @dogxii, [#891](https://github.com/WhiteTowerAI/ohmygame/pull/891) by @dogxii)
- Sign out of a game, react to account changes across browser tabs, and keep a guest's saves and scores after signing in through the game SDK.
  ([#922](https://github.com/WhiteTowerAI/ohmygame/pull/922) by @xinyang6879, [#923](https://github.com/WhiteTowerAI/ohmygame/pull/923) by @xinyang6879)
- Build plugins in the Plugin Builder: preview a draft's panels, run its native code once allowed, try it in a project, bring its errors back to the workspace, see what an update changes, let the agent see the panel, and turn a project panel into a plugin.
  ([#959](https://github.com/WhiteTowerAI/ohmygame/pull/959) by @dogxii, [#960](https://github.com/WhiteTowerAI/ohmygame/pull/960) by @dogxii, [#961](https://github.com/WhiteTowerAI/ohmygame/pull/961) by @dogxii, [#962](https://github.com/WhiteTowerAI/ohmygame/pull/962) by @dogxii, [#963](https://github.com/WhiteTowerAI/ohmygame/pull/963) by @dogxii, [#964](https://github.com/WhiteTowerAI/ohmygame/pull/964) by @dogxii, [#966](https://github.com/WhiteTowerAI/ohmygame/pull/966) by @dogxii, [#970](https://github.com/WhiteTowerAI/ohmygame/pull/970) by @dogxii, [#976](https://github.com/WhiteTowerAI/ohmygame/pull/976) by @dogxii)
- Open conversation links in the Browser panel, remove visited sites, reorder or hide shortcuts, and clear browsing data. Plugins can open pages there too.
  ([#946](https://github.com/WhiteTowerAI/ohmygame/pull/946) by @dogxii, [#947](https://github.com/WhiteTowerAI/ohmygame/pull/947) by @dogxii, [#948](https://github.com/WhiteTowerAI/ohmygame/pull/948) by @dogxii, [#950](https://github.com/WhiteTowerAI/ohmygame/pull/950) by @dogxii, [#951](https://github.com/WhiteTowerAI/ohmygame/pull/951) by @dogxii)
- Show a Status section for any plugin with native code, test a plugin's MCP servers from its Settings with setup guidance, and turn plugins on by themselves in engine projects they recognize, such as Unity or Unreal.
  ([#973](https://github.com/WhiteTowerAI/ohmygame/pull/973) by @dogxii, [#974](https://github.com/WhiteTowerAI/ohmygame/pull/974) by @dogxii, [#975](https://github.com/WhiteTowerAI/ohmygame/pull/975) by @dogxii)
- Generate images with the PixelLab plugin, including reference-only requests and animation frames.
  ([#935](https://github.com/WhiteTowerAI/ohmygame/pull/935) by @idontcarethishahaha, [#949](https://github.com/WhiteTowerAI/ohmygame/pull/949) by @idontcarethishahaha)
- Let agents test a multiplayer game's own rules in memory and drive several players at once in a playtest, reading each page's room.
  ([#931](https://github.com/WhiteTowerAI/ohmygame/pull/931) by @xinyang6879, [#932](https://github.com/WhiteTowerAI/ohmygame/pull/932) by @xinyang6879, [#936](https://github.com/WhiteTowerAI/ohmygame/pull/936) by @xinyang6879)
- Let agents look up the project's image, video and audio models and their supported options before generating.
  ([#957](https://github.com/WhiteTowerAI/ohmygame/pull/957) by @dogxii)

### Changed

- Load the twelve preinstalled plugins from verified, pinned npm packages while preserving settings, enablement and existing project choices.
  ([#823](https://github.com/WhiteTowerAI/ohmygame/pull/823) by @dogxii, [#824](https://github.com/WhiteTowerAI/ohmygame/pull/824) by @dogxii, [#834](https://github.com/WhiteTowerAI/ohmygame/pull/834) by @dogxii)
- Move MiniMax video and Seedream / Seedance settings and model references to their Beta plugins, preserving keys, switches and recoverable jobs. Other provider migrations remain gated on acceptance.
  ([#844](https://github.com/WhiteTowerAI/ohmygame/pull/844) by @dogxii, [#851](https://github.com/WhiteTowerAI/ohmygame/pull/851) by @dogxii, [#858](https://github.com/WhiteTowerAI/ohmygame/pull/858) by @dogxii)
- Keep Library focused on assets you add, support plugin Library sources, and let Discover choose its plugin indexes and filter providers by media kind.
  ([#775](https://github.com/WhiteTowerAI/ohmygame/pull/775) by @dogxii, [#795](https://github.com/WhiteTowerAI/ohmygame/pull/795) by @dogxii, [#794](https://github.com/WhiteTowerAI/ohmygame/pull/794) by @dogxii)
- Share a published game by its game page and let its owner rename that page. Games can save, open in the browser and show logs from their panels.
  ([#796](https://github.com/WhiteTowerAI/ohmygame/pull/796) by @dogxii, [#806](https://github.com/WhiteTowerAI/ohmygame/pull/806) by @dogxii)
- Keep audio defaults separate for speech, music and sound effects, and capture plugin audio settings when generation starts.
  ([#907](https://github.com/WhiteTowerAI/ohmygame/pull/907) by @dogxii, [#920](https://github.com/WhiteTowerAI/ohmygame/pull/920) by @dogxii)
- Update preinstalled plugins to the version a newer app pins when the update asks for nothing new.
  ([#971](https://github.com/WhiteTowerAI/ohmygame/pull/971) by @dogxii)
- Show the saved model right away while coding agents' models load in the background, and show each model's provider beside its name.
  ([#940](https://github.com/WhiteTowerAI/ohmygame/pull/940) by @ShiYioo, [#978](https://github.com/WhiteTowerAI/ohmygame/pull/978) by @dogxii)
- Keep plugin providers under From plugins in Settings, and fit the provider dialog to the new layout.
  ([#941](https://github.com/WhiteTowerAI/ohmygame/pull/941) by @xinyang6879, [#955](https://github.com/WhiteTowerAI/ohmygame/pull/955) by @dogxii)

### Fixed

- Resume paid plugin media tasks instead of submitting them again after a retry or restart, and stop generation when its history cannot be saved.
  ([#799](https://github.com/WhiteTowerAI/ohmygame/pull/799) by @dogxii, [#848](https://github.com/WhiteTowerAI/ohmygame/pull/848) by @dogxii, [#914](https://github.com/WhiteTowerAI/ohmygame/pull/914) by @dogxii, [#830](https://github.com/WhiteTowerAI/ohmygame/pull/830) by @dihuangdh)
- Coordinate profile ownership and settings writes, recover interrupted migration transactions, and preserve unknown or unreadable stored data.
  ([#827](https://github.com/WhiteTowerAI/ohmygame/pull/827) by @dogxii, [#836](https://github.com/WhiteTowerAI/ohmygame/pull/836) by @dogxii, [#837](https://github.com/WhiteTowerAI/ohmygame/pull/837) by @dogxii, [#838](https://github.com/WhiteTowerAI/ohmygame/pull/838) by @dogxii)
- Measure Codex status-line speed over the whole turn, including waits, and show the turn-wide cache share. Hide misleading speeds in older history.
  ([#917](https://github.com/WhiteTowerAI/ohmygame/pull/917) by @ShiYioo)
- Copy Canvas images into other apps as pictures, and apply each image model's reference count and size requirements.
  ([#804](https://github.com/WhiteTowerAI/ohmygame/pull/804) by @dogxii, [#918](https://github.com/WhiteTowerAI/ohmygame/pull/918) by @dihuangdh)
- Honor telemetry opt-out and update desktop networking dependencies.
  ([#789](https://github.com/WhiteTowerAI/ohmygame/pull/789) by @dogxii, [#788](https://github.com/WhiteTowerAI/ohmygame/pull/788) by @dogxii)
- Restart with software rendering when the GPU process keeps crashing, and zoom with Ctrl+= and Ctrl+- on Windows and Linux.
  ([#928](https://github.com/WhiteTowerAI/ohmygame/pull/928) by @ShiYioo, [#930](https://github.com/WhiteTowerAI/ohmygame/pull/930) by @ShiYioo, [#939](https://github.com/WhiteTowerAI/ohmygame/pull/939) by @ShiYioo)
- Show coding agent retries and errors as they happen, without leaving failed messages in the conversation history, and find OpenCode installed with npm on Windows.
  ([#952](https://github.com/WhiteTowerAI/ohmygame/pull/952) by @ShiYioo, [#977](https://github.com/WhiteTowerAI/ohmygame/pull/977) by @dogxii, [#925](https://github.com/WhiteTowerAI/ohmygame/pull/925) by @ShiYioo)
- Retry paid task receipts that Windows refuses to replace, and keep a plugin's voice or animation list when one preview is on an undeclared host.
  ([#938](https://github.com/WhiteTowerAI/ohmygame/pull/938) by @xinyang6879, [#967](https://github.com/WhiteTowerAI/ohmygame/pull/967) by @dogxii)
- Use the system instruction role for plugin chat connections, and report unavailable models clearly.
  ([#953](https://github.com/WhiteTowerAI/ohmygame/pull/953) by @dogxii)
- Stop telling agents that multiplayer games with custom rules need their own server, and center the Game panel's status and errors.
  ([#942](https://github.com/WhiteTowerAI/ohmygame/pull/942) by @xinyang6879, [#969](https://github.com/WhiteTowerAI/ohmygame/pull/969) by @dogxii)

## [0.0.0-beta.5.7] - 2026-11-12

### Added

- Play Web Games online with friends: the agent sets up turn-based or realtime
  rooms, and players' sign-in, cloud saves and leaderboards, on OhMyGame's game
  service, so publishing needs no server of your own.
  ([#759](https://github.com/WhiteTowerAI/ohmygame/pull/759) by @xinyang6879)
- Browse plugins as in an app store: Discover with categories, recommended
  order, and a page for each plugin with screenshots and details; Installed
  with updates first; and Mine for the plugins you make with AI.
  ([#769](https://github.com/WhiteTowerAI/ohmygame/pull/769) by @dogxii)
- Check pixel art in Image tools: logical size, colours, stray pixels, outline
  and feet row, and whether several sprites match.
  ([#774](https://github.com/WhiteTowerAI/ohmygame/pull/774) by @xinyang6879)
- Add a Japanese README.
  ([#753](https://github.com/WhiteTowerAI/ohmygame/pull/753) by @eltociear)

### Changed

- Give each plugin one switch: adding a plugin or turning it on allows what it
  asks for, with no second approval, and projects can still turn it off for
  themselves. Plugins that use newer manifest fields still install, and a new
  version removes older ones no project uses.
  ([#769](https://github.com/WhiteTowerAI/ohmygame/pull/769) by @dogxii)
- Fix pixel art finds the real pixel grid, even when its cells are uneven, so
  generated pixel art no longer comes out as a mosaic.
  ([#774](https://github.com/WhiteTowerAI/ohmygame/pull/774) by @xinyang6879)
- Shorten the README to a landing page that links to the website's docs.
  ([#757](https://github.com/WhiteTowerAI/ohmygame/pull/757) by @dogxii)

### Fixed

- Find coding agents that npm installed, such as Gemini CLI, on Windows.
  ([#769](https://github.com/WhiteTowerAI/ohmygame/pull/769) by @dogxii)
- Title successful Canvas actions, such as Created and Downloaded, as results
  rather than failures.
  ([#774](https://github.com/WhiteTowerAI/ohmygame/pull/774) by @xinyang6879)
- Say when a copy button could not copy to the clipboard.
  ([#738](https://github.com/WhiteTowerAI/ohmygame/pull/738) by @jay23606)

## [0.0.0-beta.5.6] - 2026-11-11

### Added

- Add ElevenLabs for speech, sound effects, music and transcription, with your
  account's voices, Transcribe to text on an audio node, and the newer Sound
  Effects v3 and Music v2.5 models.
  ([#748](https://github.com/WhiteTowerAI/ohmygame/pull/748) by @dihuangdh,
  [#768](https://github.com/WhiteTowerAI/ohmygame/pull/768) by @idontcarethishahaha)
- Set default models for speech, sound effects and music, for every project or
  for one.
  ([#756](https://github.com/WhiteTowerAI/ohmygame/pull/756) by @dihuangdh)
- Add a pixel art fixer to Canvas images, which makes a clean pixel-art copy
  and leaves the source untouched.
  ([#743](https://github.com/WhiteTowerAI/ohmygame/pull/743) by @idontcarethishahaha)
- Sort Library and project assets by date, size or name, and filter them by
  when they were added or changed.
  ([#742](https://github.com/WhiteTowerAI/ohmygame/pull/742) by @dogxii)
- Keep the sidebar's projects in an order you choose: drag them, or use Alt
  with the arrow keys, and pick how many show. The section is now Quick access.
  ([#745](https://github.com/WhiteTowerAI/ohmygame/pull/745) by @dogxii)
- Let a General project without a web preview add the Game panel, and show a
  project's own panels in Code.
  ([#733](https://github.com/WhiteTowerAI/ohmygame/pull/733) by @dogxii)
- Add OhMyGame's own plugins from its `@ohmygame` npm scope.
  ([#766](https://github.com/WhiteTowerAI/ohmygame/pull/766) by @dogxii)

### Changed

- Make audio one Canvas node and one agent tool for speech, sound effects and
  music, choose from compact controls under the node, and give the node the
  16:9 media shape. Existing boards open in the new form.
  ([#748](https://github.com/WhiteTowerAI/ohmygame/pull/748) by @dihuangdh,
  [#752](https://github.com/WhiteTowerAI/ohmygame/pull/752) by @dihuangdh,
  [#749](https://github.com/WhiteTowerAI/ohmygame/pull/749) by @dihuangdh,
  [#768](https://github.com/WhiteTowerAI/ohmygame/pull/768) by @idontcarethishahaha,
  [#770](https://github.com/WhiteTowerAI/ohmygame/pull/770) by @xinyang6879)
- Set up Doubao Speech as one provider for TTS 2.0 and Seed Audio, with one API
  key, switch and voice.
  ([#751](https://github.com/WhiteTowerAI/ohmygame/pull/751) by @dihuangdh,
  [#755](https://github.com/WhiteTowerAI/ohmygame/pull/755) by @dihuangdh)
- Show generated images, videos and 3D models as small thumbnails beside the
  tool calls that made them, instead of large previews after the reply.
  ([#763](https://github.com/WhiteTowerAI/ohmygame/pull/763) by @dihuangdh)
- Run Claude Code's media generation calls side by side, and label calls
  waiting behind a running one as queued.
  ([#765](https://github.com/WhiteTowerAI/ohmygame/pull/765) by @dihuangdh)
- Give each project action one home: one Project settings dialog for every
  project type, and Play in the top bar for interactive stories too.
  ([#741](https://github.com/WhiteTowerAI/ohmygame/pull/741) by @dogxii,
  [#739](https://github.com/WhiteTowerAI/ohmygame/pull/739) by @dihuangdh,
  [#740](https://github.com/WhiteTowerAI/ohmygame/pull/740) by @dihuangdh)
- Show Community pages you've seen at once while they refresh, with card
  skeletons and a loading screen while a game starts.
  ([#746](https://github.com/WhiteTowerAI/ohmygame/pull/746) by @dogxii)
- Show 3D preview controls only for models with animations, and play the clip
  without turning the model.
  ([#762](https://github.com/WhiteTowerAI/ohmygame/pull/762) by @dihuangdh)
- Point plugin and project `$schema` links at ohmygame.ai.
  ([#729](https://github.com/WhiteTowerAI/ohmygame/pull/729) by @dogxii)

### Removed

- Remove the Three.js World and Image to Three.js plugins. The copy OhMyGame
  installed is uninstalled once.
  ([#734](https://github.com/WhiteTowerAI/ohmygame/pull/734) by @dogxii)

### Fixed

- Offer a link to copy when the system can't open it, such as on Windows
  without a default browser, and ignore copies that fail because the window
  lost focus.
  ([#758](https://github.com/WhiteTowerAI/ohmygame/pull/758) by @dihuangdh)
- Start a conversation without a model on the one its picker shows.
  ([#724](https://github.com/WhiteTowerAI/ohmygame/pull/724) by @dogxii)
- Open a project's Canvas even when the project has its own `design/` folder
  or `canvas.json`.
  ([#761](https://github.com/WhiteTowerAI/ohmygame/pull/761) by @dogxii)
- Ready the plugin author packages for npm, and list every part of a plugin
  when you review it before adding.
  ([#731](https://github.com/WhiteTowerAI/ohmygame/pull/731) by @dogxii)
- Fix spacing and colors in the AI workspace Overview, plugin lists, the audio
  panel in light mode and the media submenu.
  ([#754](https://github.com/WhiteTowerAI/ohmygame/pull/754) by @dogxii,
  [#750](https://github.com/WhiteTowerAI/ohmygame/pull/750) by @dihuangdh,
  [#747](https://github.com/WhiteTowerAI/ohmygame/pull/747) by @xinyang6879)

## [0.0.0-beta.5.5] - 2026-11-06

### Added

- Open the plugin market, read from its published index, and offer only
  updates the market allows.
  ([#710](https://github.com/WhiteTowerAI/ohmygame/pull/710) by @dogxii)
- Let plugins do much more: run, capture and play the game and extend its
  preview; react to hooks such as a finished turn or an image about to be
  generated; publish projects and add themes; add canvas nodes, presets and
  chains; and bring their own model providers and agents.
  ([#688](https://github.com/WhiteTowerAI/ohmygame/pull/688) by @dogxii,
  [#701](https://github.com/WhiteTowerAI/ohmygame/pull/701) by @dogxii,
  [#702](https://github.com/WhiteTowerAI/ohmygame/pull/702) by @dogxii,
  [#703](https://github.com/WhiteTowerAI/ohmygame/pull/703) by @dogxii,
  [#704](https://github.com/WhiteTowerAI/ohmygame/pull/704) by @dogxii)
- Add tools for plugin authors: the `ohmygame-plugin` CLI, a
  `create-ohmygame-plugin` template, a development mode and export.
  ([#707](https://github.com/WhiteTowerAI/ohmygame/pull/707) by @dogxii)
- Let a project hold panels of its own in `.ohmygame/panels/`, which its agent
  can write, shown beside the chat once you allow what each asks for.
  ([#722](https://github.com/WhiteTowerAI/ohmygame/pull/722) by @dogxii)
- Rename, reorder and repoint coding agent accounts from a menu on each
  account.
  ([#709](https://github.com/WhiteTowerAI/ohmygame/pull/709) by @dogxii)

### Changed

- Record each project's type in its root `ohmygame.json` and use it when
  opening folders and importing archives, preserving the project's settings
  and refusing to reopen it as a different type.
  ([#726](https://github.com/WhiteTowerAI/ohmygame/pull/726) by @dogxii)
- Run the Plugin Builder as a project with the full project chat, let it make
  every kind of plugin, and split the Plugins page by what you want to do.
  ([#713](https://github.com/WhiteTowerAI/ohmygame/pull/713) by @dogxii,
  [#725](https://github.com/WhiteTowerAI/ohmygame/pull/725) by @dogxii)
- Make plugin uninstalls, updates, errors and safe mode clearer and safer, and
  describe what a plugin asks for in plain, grouped lines.
  ([#695](https://github.com/WhiteTowerAI/ohmygame/pull/695) by @dogxii,
  [#714](https://github.com/WhiteTowerAI/ohmygame/pull/714) by @dogxii)
- Keep everything OhMyGame stores for a project in its folder's `.ohmygame/`,
  so the folder is the whole project. Existing projects move over when opened.
  ([#721](https://github.com/WhiteTowerAI/ohmygame/pull/721) by @dogxii)
- Show generated images as thumbnails in the tool details instead of a large
  gallery after the reply.
  ([#699](https://github.com/WhiteTowerAI/ohmygame/pull/699) by @dogxii)
- Keep 3D previews still until you press Play, and load large 3D files and
  canvas media only when needed.
  ([#684](https://github.com/WhiteTowerAI/ohmygame/pull/684) by @82228,
  [#712](https://github.com/WhiteTowerAI/ohmygame/pull/712) by @dogxii)
- Report OhMyGame as Claude Code's client, with a switch to turn it off.
  ([#708](https://github.com/WhiteTowerAI/ohmygame/pull/708) by @dogxii)

### Fixed

- Make streaming chat replies much lighter on the app, and stop game stills
  from stalling tab switches.
  ([#711](https://github.com/WhiteTowerAI/ohmygame/pull/711) by @dogxii,
  [#712](https://github.com/WhiteTowerAI/ohmygame/pull/712) by @dogxii,
  [#718](https://github.com/WhiteTowerAI/ohmygame/pull/718) by @dogxii)
- Load the Code file tree one folder at a time, so large projects open fast,
  and add a Refresh files button.
  ([#698](https://github.com/WhiteTowerAI/ohmygame/pull/698) by @82228)
- Continue the same Codex conversation after a stop or a failed request.
  ([#700](https://github.com/WhiteTowerAI/ohmygame/pull/700) by @dogxii)
- Restore drag-to-select on an empty canvas.
  ([#697](https://github.com/WhiteTowerAI/ohmygame/pull/697) by @dogxii)
- Keep the Windows Back and Forward buttons visible and clickable.
  ([#694](https://github.com/WhiteTowerAI/ohmygame/pull/694) by @idontcarethishahaha)
- Find Godot on Windows by its release file names, WinGet, Scoop and every
  Steam library.
  ([#705](https://github.com/WhiteTowerAI/ohmygame/pull/705) by @xinyang6879)
- Use the plain refresh icon for Restart to update.
  ([#696](https://github.com/WhiteTowerAI/ohmygame/pull/696) by @xinyang6879)
- Leave stored data that can't be read as it is instead of overwriting it.
  ([#719](https://github.com/WhiteTowerAI/ohmygame/pull/719) by @dogxii)

## [0.0.0-beta.5.4] - 2026-11-04

### Changed

- Rename the home page's creative templates to asset templates, move them
  below Explore, and give each card a short description of what it makes.
  ([#685](https://github.com/WhiteTowerAI/ohmygame/pull/685) by @dihuangdh)
- Rewrite the pixel-art and effect template guides to start with how to begin,
  with shorter step lists and where each result fits in a game.
  ([#686](https://github.com/WhiteTowerAI/ohmygame/pull/686) by @dihuangdh)

### Fixed

- Stop showing "The background service is unavailable" when macOS reopens the
  app, such as after an update, before its background service has started.
  ([#690](https://github.com/WhiteTowerAI/ohmygame/pull/690) by @xinyang6879)

## [0.0.0-beta.5.3] - 2026-11-04

### Added

- Add pixel-art canvas templates and reusable asset workflows for characters,
  effects, objects, scenes, skins and terrain.
- Add bundled media tools for image processing and FFmpeg-backed audio/video
  workflows in the desktop app.

### Improved

- Improve project switching, canvas performance, interactive workspace
  rendering, preview reliability and desktop window controls.
- Improve the updater, startup loading experience, external MCP paths and
  agent runtime recovery across platforms.

### Fixed

- Package the media dependencies required by installed desktop builds and
  validate the bundled FFmpeg license on Windows.

## [0.0.0-beta.5.2] - 2026-11-03

### Fixed

- Show plugin panels, such as TapTap Maker, in the installed app, where they
  were blank in 0.0.0-beta.5.1.
  ([#663](https://github.com/WhiteTowerAI/ohmygame/pull/663) by @dogxii)

## [0.0.0-beta.5.1] - 2026-11-03

### Added

- A new look across the app: a sidebar with Home, Projects, Library, Community
  and Plugins, redesigned pages, and a launch screen that picks the AI from
  cards. Every screen follows the appearance and the Neutral, Warm and High
  contrast palettes.
  ([#457](https://github.com/WhiteTowerAI/ohmygame/pull/457) by @dogxii,
  [#458](https://github.com/WhiteTowerAI/ohmygame/pull/458) by @dogxii,
  [#471](https://github.com/WhiteTowerAI/ohmygame/pull/471) by @dogxii,
  [#472](https://github.com/WhiteTowerAI/ohmygame/pull/472) by @dogxii,
  [#474](https://github.com/WhiteTowerAI/ohmygame/pull/474) by @dogxii,
  [#476](https://github.com/WhiteTowerAI/ohmygame/pull/476) by @dogxii,
  [#478](https://github.com/WhiteTowerAI/ohmygame/pull/478) by @dogxii,
  [#506](https://github.com/WhiteTowerAI/ohmygame/pull/506) by @dogxii,
  [#508](https://github.com/WhiteTowerAI/ohmygame/pull/508) by @dogxii,
  [#509](https://github.com/WhiteTowerAI/ohmygame/pull/509) by @dogxii,
  [#511](https://github.com/WhiteTowerAI/ohmygame/pull/511) by @dogxii,
  [#514](https://github.com/WhiteTowerAI/ohmygame/pull/514) by @dogxii,
  [#522](https://github.com/WhiteTowerAI/ohmygame/pull/522) by @dogxii,
  [#530](https://github.com/WhiteTowerAI/ohmygame/pull/530) by @dogxii)
- Projects open in a workspace of panels (Chat, Game, Design, Canvas, Code,
  Assets) that can be arranged in four areas, with a project rail, a top bar
  with Play and Publish, and layout presets. The interactive story editor uses
  the same panels, and the game design document opens as its own Design panel.
  ([#486](https://github.com/WhiteTowerAI/ohmygame/pull/486) by @dogxii,
  [#488](https://github.com/WhiteTowerAI/ohmygame/pull/488) by @dogxii,
  [#490](https://github.com/WhiteTowerAI/ohmygame/pull/490) by @dogxii,
  [#491](https://github.com/WhiteTowerAI/ohmygame/pull/491) by @dogxii,
  [#494](https://github.com/WhiteTowerAI/ohmygame/pull/494) by @dogxii,
  [#499](https://github.com/WhiteTowerAI/ohmygame/pull/499) by @dogxii,
  [#561](https://github.com/WhiteTowerAI/ohmygame/pull/561) by @dihuangdh)
- Start every project from Home: send a prompt to create the project at once,
  with its type and plugins chosen in the prompt box. The new-project dialog
  opens only when something needs an answer.
  ([#477](https://github.com/WhiteTowerAI/ohmygame/pull/477) by @dogxii,
  [#525](https://github.com/WhiteTowerAI/ohmygame/pull/525) by @dogxii,
  [#535](https://github.com/WhiteTowerAI/ohmygame/pull/535) by @dogxii,
  [#538](https://github.com/WhiteTowerAI/ohmygame/pull/538) by @dogxii,
  [#551](https://github.com/WhiteTowerAI/ohmygame/pull/551) by @dihuangdh,
  [#552](https://github.com/WhiteTowerAI/ohmygame/pull/552) by @dihuangdh,
  [#553](https://github.com/WhiteTowerAI/ohmygame/pull/553) by @dihuangdh)
- A command menu (⌘K / Ctrl+K) lists pages, panels, layouts and projects, with
  ⌘N for a new project and ⌘, for Settings.
  ([#500](https://github.com/WhiteTowerAI/ohmygame/pull/500) by @dogxii)
- While the Chat panel is closed, the composer floats over the middle of the
  project.
  ([#501](https://github.com/WhiteTowerAI/ohmygame/pull/501) by @dogxii)
- Mention any number of plugins and Skills in a message; they show as chips in
  the prompt, and every agent receives each Skill named.
  ([#548](https://github.com/WhiteTowerAI/ohmygame/pull/548) by @dihuangdh,
  [#549](https://github.com/WhiteTowerAI/ohmygame/pull/549) by @dihuangdh)
- Schedule a message for later with `/later`.
  ([#652](https://github.com/WhiteTowerAI/ohmygame/pull/652) by @dogxii)
- Archive conversations, and see a status line under the composer.
  Conversation history opens from an icon in the chat header.
  ([#522](https://github.com/WhiteTowerAI/ohmygame/pull/522) by @dogxii,
  [#634](https://github.com/WhiteTowerAI/ohmygame/pull/634) by @dogxii)
- Click chat images to view them larger, and copy or save them with a
  right-click.
  ([#639](https://github.com/WhiteTowerAI/ohmygame/pull/639) by @dogxii)
- Desktop notifications for approvals, questions, plans and finished or failed
  turns, with a Dock badge on macOS and a taskbar overlay on Windows.
  ([#481](https://github.com/WhiteTowerAI/ohmygame/pull/481) by @dihuangdh)
- Tune a running game's values from a **Tune** panel without reloading it.
  ([#614](https://github.com/WhiteTowerAI/ohmygame/pull/614) by @dogxii)
- Record a running game to a video in the Library from the top bar, or with
  Cmd/Ctrl+Shift+R.
  ([#619](https://github.com/WhiteTowerAI/ohmygame/pull/619) by @dogxii)
- Export the web build from the Publish menu, to host the game elsewhere.
  ([#503](https://github.com/WhiteTowerAI/ohmygame/pull/503) by @dogxii)
- Connect canvas nodes from ports and pick references on the board, and let
  the agent generate up to eight canvas nodes in one call.
  ([#638](https://github.com/WhiteTowerAI/ohmygame/pull/638) by @dogxii,
  [#628](https://github.com/WhiteTowerAI/ohmygame/pull/628) by @dogxii)
- Settings → Account shows token usage over 7 days, 30 days or all time, by
  model and by project, with a shareable image.
  ([#621](https://github.com/WhiteTowerAI/ohmygame/pull/621) by @dogxii)
- Choose in Settings → About whether usage data is sent; when signed in, it is
  linked to the account id only.
  ([#466](https://github.com/WhiteTowerAI/ohmygame/pull/466) by @dihuangdh)
- Plugin format 2: plugins can add project types, Skills, tools, MCP servers
  (local or HTTP), panels and commands, and are turned on per project. Add
  plugins from npm, GitHub or a local package, or browse and install them from
  the plugin market. The Plugin Builder creates format 2 plugins.
  ([#456](https://github.com/WhiteTowerAI/ohmygame/pull/456) by @dogxii,
  [#539](https://github.com/WhiteTowerAI/ohmygame/pull/539) by @dogxii,
  [#545](https://github.com/WhiteTowerAI/ohmygame/pull/545) by @dogxii,
  [#577](https://github.com/WhiteTowerAI/ohmygame/pull/577) by @dogxii,
  [#584](https://github.com/WhiteTowerAI/ohmygame/pull/584) by @dogxii,
  [#592](https://github.com/WhiteTowerAI/ohmygame/pull/592) by @dogxii,
  [#594](https://github.com/WhiteTowerAI/ohmygame/pull/594) by @dogxii,
  [#610](https://github.com/WhiteTowerAI/ohmygame/pull/610) by @dogxii)
- Plugin panels look like part of the app and can use page components, a brand
  colour, a toolbar, toasts and questions, and the project's files.
  ([#602](https://github.com/WhiteTowerAI/ohmygame/pull/602) by @dogxii,
  [#606](https://github.com/WhiteTowerAI/ohmygame/pull/606) by @dogxii,
  [#616](https://github.com/WhiteTowerAI/ohmygame/pull/616) by @dogxii,
  [#618](https://github.com/WhiteTowerAI/ohmygame/pull/618) by @dogxii,
  [#626](https://github.com/WhiteTowerAI/ohmygame/pull/626) by @dogxii,
  [#627](https://github.com/WhiteTowerAI/ohmygame/pull/627) by @dogxii,
  [#629](https://github.com/WhiteTowerAI/ohmygame/pull/629) by @dogxii,
  [#630](https://github.com/WhiteTowerAI/ohmygame/pull/630) by @dogxii,
  [#633](https://github.com/WhiteTowerAI/ohmygame/pull/633) by @dogxii,
  [#637](https://github.com/WhiteTowerAI/ohmygame/pull/637) by @dogxii,
  [#642](https://github.com/WhiteTowerAI/ohmygame/pull/642) by @dogxii)
- MCP servers you add yourself now live in Settings → MCP Connections.
  ([#580](https://github.com/WhiteTowerAI/ohmygame/pull/580) by @dogxii)
- TapTap Maker shows its setup as steps until it is ready, connects from a
  folder that already has files, reports Maker's own preview errors and
  retries failed downloads.
  ([#568](https://github.com/WhiteTowerAI/ohmygame/pull/568) by @dogxii,
  [#603](https://github.com/WhiteTowerAI/ohmygame/pull/603) by @dogxii,
  [#609](https://github.com/WhiteTowerAI/ohmygame/pull/609) by @dogxii,
  [#632](https://github.com/WhiteTowerAI/ohmygame/pull/632) by @dogxii,
  [#540](https://github.com/WhiteTowerAI/ohmygame/pull/540) by @dogxii,
  [#576](https://github.com/WhiteTowerAI/ohmygame/pull/576) by @dogxii)
- Windows and Linux get Back and Forward in the title bar, and the Windows
  title bar menus follow the UI language.
  ([#502](https://github.com/WhiteTowerAI/ohmygame/pull/502) by @dogxii,
  [#643](https://github.com/WhiteTowerAI/ohmygame/pull/643) by @dogxii,
  [#646](https://github.com/WhiteTowerAI/ohmygame/pull/646) by @dogxii)

### Changed

- The bundled plugins (Godot, Unreal Engine, img2threejs, TapTap Maker and the
  Skills-only plugins) are now format 2 plugins, and Godot is one plugin.
  ([#572](https://github.com/WhiteTowerAI/ohmygame/pull/572) by @dogxii,
  [#575](https://github.com/WhiteTowerAI/ohmygame/pull/575) by @dogxii,
  [#577](https://github.com/WhiteTowerAI/ohmygame/pull/577) by @dogxii,
  [#581](https://github.com/WhiteTowerAI/ohmygame/pull/581) by @dogxii,
  [#568](https://github.com/WhiteTowerAI/ohmygame/pull/568) by @dogxii)
- A plugin runs only in the project types it names.
  ([#578](https://github.com/WhiteTowerAI/ohmygame/pull/578) by @dogxii)
- After a usage limit resets, an agent continues the turn on its own while
  OhMyGame is open, and the error card shows when it will.
  ([#648](https://github.com/WhiteTowerAI/ohmygame/pull/648) by @dogxii,
  [#651](https://github.com/WhiteTowerAI/ohmygame/pull/651) by @dogxii)
- An unused game preview stops after a minute, and at most one keeps running
  after leaving a project.
  ([#641](https://github.com/WhiteTowerAI/ohmygame/pull/641) by @dogxii)
- Settings → Providers shows and hides models with a checkbox on every
  provider's rows, and Settings → MCP Server shows other MCP clients the
  launcher's command, arguments and environment as separate fields.
  ([#529](https://github.com/WhiteTowerAI/ohmygame/pull/529) by @dogxii,
  [#533](https://github.com/WhiteTowerAI/ohmygame/pull/533) by @dogxii,
  [#524](https://github.com/WhiteTowerAI/ohmygame/pull/524) by @dogxii)
- Community leads with search and **My games**, and reloads when the window
  returns.
  ([#562](https://github.com/WhiteTowerAI/ohmygame/pull/562) by @dihuangdh)
- Agents that join a conversation get a shorter handoff, with only what they
  cannot find themselves.
  ([#597](https://github.com/WhiteTowerAI/ohmygame/pull/597) by @dogxii,
  [#607](https://github.com/WhiteTowerAI/ohmygame/pull/607) by @dogxii)

### Removed

- Plugin format 1. Installed format 1 plugins are not converted; their data
  stays on disk unused. Projects made with format 1 TapTap Maker, Godot or
  Unreal Engine plugins are not migrated.
  ([#583](https://github.com/WhiteTowerAI/ohmygame/pull/583) by @dogxii,
  [#605](https://github.com/WhiteTowerAI/ohmygame/pull/605) by @dogxii)

### Fixed

- Keep Claude Code's session after **Stop**, and keep the chosen account,
  model and thinking level when a message is edited.
  ([#596](https://github.com/WhiteTowerAI/ohmygame/pull/596) by @dogxii,
  [#650](https://github.com/WhiteTowerAI/ohmygame/pull/650) by @dogxii,
  [#653](https://github.com/WhiteTowerAI/ohmygame/pull/653) by @dogxii)
- Keep the file tree and the open file in place when files refresh, and keep
  recent projects from reordering on open.
  ([#625](https://github.com/WhiteTowerAI/ohmygame/pull/625) by @dogxii,
  [#528](https://github.com/WhiteTowerAI/ohmygame/pull/528) by @dogxii)
- Don't reload the game for design canvas changes, and don't show a missing
  dev script error on a new empty project.
  ([#489](https://github.com/WhiteTowerAI/ohmygame/pull/489) by @dogxii,
  [#585](https://github.com/WhiteTowerAI/ohmygame/pull/585) by @dihuangdh)
- Show images that file tools return in their details, and say that the retry
  count covers the whole turn.
  ([#624](https://github.com/WhiteTowerAI/ohmygame/pull/624) by @dogxii,
  [#623](https://github.com/WhiteTowerAI/ohmygame/pull/623) by @dogxii)
- Back and Forward in a project's title bar take clicks on macOS.
  ([#558](https://github.com/WhiteTowerAI/ohmygame/pull/558) by @dihuangdh)
- Note a plugin's change before it runs, so a failure can't lose its Undo.
  ([#644](https://github.com/WhiteTowerAI/ohmygame/pull/644) by @dogxii)
- Use the CLI's default config directory for the System default agent account.
  ([#512](https://github.com/WhiteTowerAI/ohmygame/pull/512) by @dogxii)
- Long sessions use less memory, and sending a message reads only what the
  session gained.
  ([#631](https://github.com/WhiteTowerAI/ohmygame/pull/631) by @dogxii,
  [#636](https://github.com/WhiteTowerAI/ohmygame/pull/636) by @dogxii)
- Make the publish cover preview crop match project and Community cards.
  ([#485](https://github.com/WhiteTowerAI/ohmygame/pull/485) by @dihuangdh)
- Fix layout and styling issues in the composer, menus, sheets, sidebar,
  canvas and Settings.
  ([#505](https://github.com/WhiteTowerAI/ohmygame/pull/505) by @dogxii,
  [#534](https://github.com/WhiteTowerAI/ohmygame/pull/534) by @dogxii,
  [#536](https://github.com/WhiteTowerAI/ohmygame/pull/536) by @dogxii,
  [#537](https://github.com/WhiteTowerAI/ohmygame/pull/537) by @dogxii,
  [#550](https://github.com/WhiteTowerAI/ohmygame/pull/550) by @dihuangdh,
  [#556](https://github.com/WhiteTowerAI/ohmygame/pull/556) by @dihuangdh,
  [#557](https://github.com/WhiteTowerAI/ohmygame/pull/557) by @dihuangdh,
  [#559](https://github.com/WhiteTowerAI/ohmygame/pull/559) by @dihuangdh,
  [#560](https://github.com/WhiteTowerAI/ohmygame/pull/560) by @dihuangdh,
  [#563](https://github.com/WhiteTowerAI/ohmygame/pull/563) by @dihuangdh,
  [#564](https://github.com/WhiteTowerAI/ohmygame/pull/564) by @dihuangdh,
  [#586](https://github.com/WhiteTowerAI/ohmygame/pull/586) by @dihuangdh,
  [#620](https://github.com/WhiteTowerAI/ohmygame/pull/620) by @dogxii,
  [#645](https://github.com/WhiteTowerAI/ohmygame/pull/645) by @dogxii,
  [#647](https://github.com/WhiteTowerAI/ohmygame/pull/647) by @dogxii)

## [0.0.0-beta.5.0] - 2026-10-29

### Added

- Browse every image, video, and audio file of an Interactive Story in a new
  **Assets** tab, with type and collection filters, search, preview, and
  **Show in Code**.
  ([#445](https://github.com/WhiteTowerAI/ohmygame/pull/445) by @dihuangdh)
- Play a Scene's background video through instead of cutting it short on a
  click, and offer **Skip** when the player has seen the Scene before. A Scene
  opened with Allow Back can return when its video ends.
  ([#429](https://github.com/WhiteTowerAI/ohmygame/pull/429) by @dihuangdh,
  [#448](https://github.com/WhiteTowerAI/ohmygame/pull/448) by @dihuangdh)
- Start from **Last Bus (末班)**, a 39-Scene interactive film example that
  includes its design canvas, planning documents, generation history, and
  drafts. Home's Explore section now shows two rows of examples.
  ([#449](https://github.com/WhiteTowerAI/ohmygame/pull/449) by @dihuangdh,
  [#451](https://github.com/WhiteTowerAI/ohmygame/pull/451) by @dihuangdh,
  [#450](https://github.com/WhiteTowerAI/ohmygame/pull/450) by @dihuangdh)
- Choose from the full Doubao TTS 2.0 preset voice catalog, grouped by
  language with official samples that use no synthesis quota, and tune pitch,
  volume, speed, dialect, pronunciation, SSML, trailing silence, and bit rate.
  ([#406](https://github.com/WhiteTowerAI/ohmygame/pull/406) by @dogxii)
- Open a Music canvas from the Asset Canvas home's quick start row, which no
  longer offers Seedance 2.0.
  ([#444](https://github.com/WhiteTowerAI/ohmygame/pull/444) by @dihuangdh,
  [#469](https://github.com/WhiteTowerAI/ohmygame/pull/469) by @xinyang6879)

### Changed

- Coding agents now use their own permission modes, named as in each CLI, and
  approval cards offer the agent's own Always allow and session options. The
  default lets agents work without asking; existing settings move to that
  default, and another mode can be chosen in **Settings → Agents**.
  ([#460](https://github.com/WhiteTowerAI/ohmygame/pull/460) by @dihuangdh)
- Every Interactive Story now plays as a web story. A story made before web
  stories is upgraded when it is opened in the editor, without an undo, and
  Scene sources are checked as the browser loads them, so package imports and
  non-module files imported as modules are reported with a fix.
  ([#436](https://github.com/WhiteTowerAI/ohmygame/pull/436) by @dihuangdh,
  [#438](https://github.com/WhiteTowerAI/ohmygame/pull/438) by @dihuangdh)
- The Story map Scene now lays out the story in its own code. A Story map Scene
  made from the earlier Template no longer draws; ask the Agent to rewrite it
  from the current Template. The story itself still opens and plays.
  ([#439](https://github.com/WhiteTowerAI/ohmygame/pull/439) by @dihuangdh)
- Asset Canvas always offers Sound effect and Music, and the Agent always has
  its audio tools, even before an audio provider is connected; the node then
  says no audio model is available. Music and Audio creation nodes no longer
  show audio settings.
  ([#443](https://github.com/WhiteTowerAI/ohmygame/pull/443) by @dihuangdh,
  [#469](https://github.com/WhiteTowerAI/ohmygame/pull/469) by @xinyang6879,
  [#470](https://github.com/WhiteTowerAI/ohmygame/pull/470) by @xinyang6879)

### Removed

- **Restore to before this message** in Chat. **Edit** changes only the
  conversation, and **Undo** on a turn's change summary takes its files back.
  ([#463](https://github.com/WhiteTowerAI/ohmygame/pull/463) by @dihuangdh)
- Audio reference uploads, subtitles, and SRT/WebVTT downloads. Existing
  canvases and audio stay readable.
  ([#469](https://github.com/WhiteTowerAI/ohmygame/pull/469) by @xinyang6879)
- The Variables list in Story settings and the "No exits yet" note on Scene
  cards. Playtest still shows Variable values.
  ([#441](https://github.com/WhiteTowerAI/ohmygame/pull/441) by @dihuangdh,
  [#434](https://github.com/WhiteTowerAI/ohmygame/pull/434) by @dihuangdh)

### Fixed

- Keep an unsent Home prompt after visiting a project and returning.
  ([#461](https://github.com/WhiteTowerAI/ohmygame/pull/461) by @dihuangdh)
- Open the earliest Interactive Stories, whose `graph.json` could not be read,
  by upgrading them on open.
  ([#437](https://github.com/WhiteTowerAI/ohmygame/pull/437) by @dihuangdh)
- Start the macOS app when an agent in a sandbox calls `ohmygame-mcp` while
  OhMyGame is closed, and stop a closing window from crashing the app.
  ([#453](https://github.com/WhiteTowerAI/ohmygame/pull/453) by @dihuangdh,
  [#452](https://github.com/WhiteTowerAI/ohmygame/pull/452) by @dihuangdh)
- Stop Scene thumbnail captures from logging `Invalid thumbnail request`
  errors.
  ([#440](https://github.com/WhiteTowerAI/ohmygame/pull/440) by @dihuangdh)

## [0.0.0-beta.4.15] - 2026-10-27

### Added

- Manage separate Claude Code and Codex account configurations, choose the
  default for new chats, and switch accounts in a chat while keeping sign-ins,
  models, usage limits, and native sessions separate.
  ([#403](https://github.com/WhiteTowerAI/ohmygame/pull/403) by @dogxii)
- Opt in to continue a chat once a reported usage limit resets. OhMyGame sends
  one continuation 30 seconds after the last exhausted window resets while the
  conversation stays open; sending a message or cancelling clears the schedule.
  ([#424](https://github.com/WhiteTowerAI/ohmygame/pull/424) by @dogxii)
- Preview horizontal phone games with a Mobile landscape preset, including a
  saved project default and a 667 × 375 Play window.
  ([#399](https://github.com/WhiteTowerAI/ohmygame/pull/399) by @grootbro)
- Prepare a TapTap Maker game's store page, Spark version binding, precheck,
  and review with the new TapTap Release Skill and the official TapTap CLI.
  ([#422](https://github.com/WhiteTowerAI/ohmygame/pull/422) by @dogxii)

### Changed

- Follow project activity and automatic naming over an event stream, and pause
  Canvas polling while the window is hidden until it becomes visible again.
  ([#425](https://github.com/WhiteTowerAI/ohmygame/pull/425) by @dogxii)
- Reuse running Canvas generations and current output from unchanged settings
  when an agent requests media, avoiding another paid run unless a new variation
  is explicitly requested. The Canvas Generate button still starts a new run.
  ([#423](https://github.com/WhiteTowerAI/ohmygame/pull/423) by @dogxii)

### Fixed

- Keep a user-started Canvas generation running when an agent following that
  job is stopped; stopping a generation the agent started still cancels it.
  ([#426](https://github.com/WhiteTowerAI/ohmygame/pull/426) by @dogxii)
- Capture Scene thumbnails after restoring a workspace, show capture failures
  without repeatedly retrying the same version, and use a video's opening frame
  as the fallback cover for video-only Scenes.
  ([#428](https://github.com/WhiteTowerAI/ohmygame/pull/428) by @dihuangdh)
- Discover custom MCP search tool schemas before sending supported arguments,
  and parse multiline event-stream search results and errors correctly.
  ([#419](https://github.com/WhiteTowerAI/ohmygame/pull/419) by @dogxii,
  [#401](https://github.com/WhiteTowerAI/ohmygame/pull/401) by @grootbro)
- Load hosted Community covers directly from their HTTPS URLs while keeping
  local debug covers available through the daemon.
  ([#408](https://github.com/WhiteTowerAI/ohmygame/pull/408) by @dihuangdh)
- Serve static preview scripts, stylesheets, and WebAssembly with the correct
  media types when filename extensions use uppercase or mixed case.
  ([#400](https://github.com/WhiteTowerAI/ohmygame/pull/400) by @grootbro)
- Open General Game workspaces with the conversation pane expanded, and
  recalculate the input's height when the pane is expanded or resized.
  ([#421](https://github.com/WhiteTowerAI/ohmygame/pull/421) by @dogxii)
- Check native process identities asynchronously so CLI and image startup do
  not block on PowerShell, while preserving identity checks during recovery.
  ([#420](https://github.com/WhiteTowerAI/ohmygame/pull/420) by @dogxii)

## [0.0.0-beta.4.14] - 2026-10-26

### Added

- Create a new chat from a completed agent response, carrying the conversation
  through that response into an independent chat.
  ([#404](https://github.com/WhiteTowerAI/ohmygame/pull/404) by @dogxii)
- Drop a project ZIP onto the Projects page to import it as a new project.
  ([#389](https://github.com/WhiteTowerAI/ohmygame/pull/389) by @dogxii)
- Like Community games directly from their cards without signing in.
  ([#397](https://github.com/WhiteTowerAI/ohmygame/pull/397) by @dogxii)
- Export a diagnostics ZIP with redacted desktop logs and system information
  from Settings → About.
  ([#354](https://github.com/WhiteTowerAI/ohmygame/pull/354) by @xuhongbo)
- Add refreshed, localized Story scene templates with bundled Last Bus artwork
  copied into each project that uses it.
  ([#379](https://github.com/WhiteTowerAI/ohmygame/pull/379) by @82228,
  [#411](https://github.com/WhiteTowerAI/ohmygame/pull/411) by @xinyang6879)

### Changed

- Refresh configured Pi model catalogs in the background and offer a manual
  refresh in provider settings.
  ([#392](https://github.com/WhiteTowerAI/ohmygame/pull/392) by @dogxii)
- Update bundled 3D model versions and provider operation limits, including
  Meshy T2.5 and Tripo v3.
  ([#391](https://github.com/WhiteTowerAI/ohmygame/pull/391) by @dogxii)
- Load non-home screens on demand to reduce the initial renderer payload.
  ([#394](https://github.com/WhiteTowerAI/ohmygame/pull/394) by @dogxii,
  [#393](https://github.com/WhiteTowerAI/ohmygame/pull/393) by @dogxii)

### Fixed

- Keep Meshy animation selections and previews stable while the 3D catalog
  refreshes, and use Canvas node titles for downloaded media filenames.
  ([#395](https://github.com/WhiteTowerAI/ohmygame/pull/395) by @dogxii,
  [#398](https://github.com/WhiteTowerAI/ohmygame/pull/398) by @dogxii)
- Explain why a Story cannot start and provide a path back to its editor.
  ([#367](https://github.com/WhiteTowerAI/ohmygame/pull/367) by @xuhongbo)
- Improve Windows Codex discovery and sandbox diagnostics, protect Pi credential
  folders from coding agents, and keep the daemon access token off the renderer
  command line.
  ([#409](https://github.com/WhiteTowerAI/ohmygame/pull/409) by @82228,
  [#359](https://github.com/WhiteTowerAI/ohmygame/pull/359) by @xuhongbo,
  [#363](https://github.com/WhiteTowerAI/ohmygame/pull/363) by @xuhongbo)

## [0.0.0-beta.4.13] - 2026-10-23

### Added

- Export any project as a ZIP with its settings, cover, and workspace, and import
  it as a new project on another computer. Interactive Story exports include
  referenced Library assets, and older Story project ZIPs remain importable.
  ([#355](https://github.com/WhiteTowerAI/ohmygame/pull/355) by @xuhongbo)
- Drop, paste, or upload text documents, CSV/TSV tables, and more image, audio,
  video, and 3D formats into the canvas. Keep other files, including source,
  fonts, and ZIPs, as project file nodes with a desktop file-location action.
  ([#380](https://github.com/WhiteTowerAI/ohmygame/pull/380) by @dogxii,
  [#381](https://github.com/WhiteTowerAI/ohmygame/pull/381) by @dogxii)
- Confirm folder imports before copying files, with choices to preserve the
  directory structure as one folder node, import files separately, or cancel.
  Repeated file and folder names are kept without overwriting existing imports.
  ([#382](https://github.com/WhiteTowerAI/ohmygame/pull/382) by @dogxii)

### Changed

- Claude Code, Codex, and OpenCode now load your existing CLI settings, Hooks,
  MCP servers, Skills, and instructions while retaining OhMyGame's selected
  permissions. OpenCode requires version 2.1.0 or newer in the 2.x series;
  upgrade v1 before using it. If OpenCode reports saved project grants, remove
  those grants in OpenCode and check again.
  ([#376](https://github.com/WhiteTowerAI/ohmygame/pull/376) by @dogxii)
- Community view counts now measure successful game-entry requests, including
  repeat visits, refreshes, and direct shared links, rather than unique visitors.
  Counts start at zero with the matching Cloud migration and survive updates to
  the same published game. Hosted deployments need the matching Cloud API and
  play-count migration.
  ([#353](https://github.com/WhiteTowerAI/ohmygame/pull/353) by @dogxii)

### Fixed

- Keep Library and Community controls, plugin cards, and external-agent actions
  usable in narrow windows, including long plugin names and translated labels.
  ([#372](https://github.com/WhiteTowerAI/ohmygame/pull/372) by @dogxii)

## [0.0.0-beta.4.12] - 2026-10-22

### Added

- Connect external Claude Code, Codex, and other MCP clients to OhMyGame's
  media, canvas, project, and playtesting tools through Settings → MCP Server.
  ([#325](https://github.com/WhiteTowerAI/ohmygame/pull/325) by @dogxii)
- Explore optional Beta plugins for Blender, Godot, TapTap Maker, Cocos Creator,
  Unity, Unreal Engine, Aseprite, Tiled, WeChat Mini Games, and Douyin Mini Games.
  Enable them from the sidebar's Plugins library; these workflows remain experimental.
  ([#278](https://github.com/WhiteTowerAI/ohmygame/pull/278) by @dogxii)

### Changed

- Set up a model provider or installed coding agent during first-run onboarding,
  choose a default model, and optionally connect creative tools before starting.
  ([#331](https://github.com/WhiteTowerAI/ohmygame/pull/331) by @dogxii)
- Browse Community in a responsive cover grid with visible titles, creators,
  engagement counts, search, sorting, and matching cards on creator profiles.
  ([#357](https://github.com/WhiteTowerAI/ohmygame/pull/357) by @dogxii)
- Publish Interactive Stories up to 100 MiB, with a longer upload timeout and
  media optimization in a temporary copy that preserves the original assets.
  ([#333](https://github.com/WhiteTowerAI/ohmygame/pull/333) by @82228)
- Connect Codex Image using its saved sign-in without an extra capability check,
  and simplify provider detail controls. Availability and quota errors are reported
  when generating an image.
  ([#356](https://github.com/WhiteTowerAI/ohmygame/pull/356) by @dogxii)
- The Windows installer is shown in English or Simplified Chinese, matching the
  app's languages; other system languages get English.
  ([#377](https://github.com/WhiteTowerAI/ohmygame/pull/377) by @dihuangdh)

### Fixed

- Preserve recoverable canvas drafts when concurrent changes would merge into
  invalid node references, and offer conflict choices instead of losing edits.
  ([#342](https://github.com/WhiteTowerAI/ohmygame/pull/342) by @jsdhwfmax)
- Avoid a Windows checkpoint write failure when multiple files have the same
  contents and are saved at the same time.
  ([#373](https://github.com/WhiteTowerAI/ohmygame/pull/373) by @xinyang6879)
- Keep the previous story picture visible while the next node's media loads,
  reducing black flashes between story nodes.
  ([#343](https://github.com/WhiteTowerAI/ohmygame/pull/343) by @82228)
- Improve Windows title bar and sidebar appearance, keep installer progress
  moving forward, allow more time for first-start plugin preparation, and
  prevent a failed process check from incorrectly blocking installation.
  ([#352](https://github.com/WhiteTowerAI/ohmygame/pull/352) by @82228,
  [#369](https://github.com/WhiteTowerAI/ohmygame/pull/369) by @82228,
  [#377](https://github.com/WhiteTowerAI/ohmygame/pull/377) by @dihuangdh)
- Keep composer attachment and context menus usable near window edges and in
  short viewports, with scrolling when the full menu does not fit.
  ([#352](https://github.com/WhiteTowerAI/ohmygame/pull/352) by @82228,
  [#361](https://github.com/WhiteTowerAI/ohmygame/pull/361) by @xinyang6879)
- Make plugin Skills available to installed coding agents and prevent Codex
  startup failures caused by reserved tool names.
  ([#278](https://github.com/WhiteTowerAI/ohmygame/pull/278) by @dogxii)
- Remove the confusing Off map badge from scene cards while keeping visibility
  controls available.
  ([#346](https://github.com/WhiteTowerAI/ohmygame/pull/346) by @82228)

## [0.0.0-beta.4.11] - 2026-10-20

### Added

- Generate images with Codex CLI using its saved sign-in, independently of the
  conversation agent, from canvas image nodes or any agent's `generate_image` tool.
  ([#332](https://github.com/WhiteTowerAI/ohmygame/pull/332) by @dogxii)
- Use Gemini 4 Argon with Google Gemini and Vertex AI, including Low, Medium,
  and High reasoning, through the bundled Pi 1.3 upgrade.
  ([#316](https://github.com/WhiteTowerAI/ohmygame/pull/316) by @dihuangdh)
- Preview Markdown files with project-relative links and images in Code, and
  start publishing with the `/publish` command.
  ([#309](https://github.com/WhiteTowerAI/ohmygame/pull/309) by @dogxii)

### Changed

- Load long conversation histories, generate Scene thumbnails, and export
  media-heavy projects more efficiently.
  ([#329](https://github.com/WhiteTowerAI/ohmygame/pull/329) by @82228)
- Label coding-agent quota percentages as used, keep slash-menu usage compact,
  and show agent brand icons in model selection.
  ([#326](https://github.com/WhiteTowerAI/ohmygame/pull/326) by @dogxii)
- Kimi Coding now uses OpenAI Chat Completions through Pi 1.3; existing custom
  Base URL overrides for `kimi-coding` must include `/v1`.
  ([#316](https://github.com/WhiteTowerAI/ohmygame/pull/316) by @dihuangdh)

### Fixed

- Merge uncontested canvas node conversions without reporting a board conflict,
  while preserving conflict choices for incompatible concurrent edits.
  ([#336](https://github.com/WhiteTowerAI/ohmygame/pull/336) by @dihuangdh)
- Keep canvas connections available after importing images and saving. Generation
  prompts support Enter to generate and Shift+Enter for a new line, with input-method
  composition and video reference selection protected from accidental submission.
  ([#334](https://github.com/WhiteTowerAI/ohmygame/pull/334) by @dogxii)
- Include prebuilt Interactive Story runtime resources in desktop packages so
  story creation, legacy upgrades, and previews work inside the packaged app.
  ([#328](https://github.com/WhiteTowerAI/ohmygame/pull/328) by @ElenaYU-77)
- Discover Codex CLIs bundled with the macOS Codex and ChatGPT apps, refresh
  discovery on rescan, and explain unavailable manually selected executables.
  ([#327](https://github.com/WhiteTowerAI/ohmygame/pull/327) by @ElenaYU-77)
- Keep differential update downloads within bounded multipart Range batches to
  reduce CDN-triggered full-download fallbacks. This takes effect after installing
  this version; older installed versions keep their existing downloader.
  ([#323](https://github.com/WhiteTowerAI/ohmygame/pull/323) by @dihuangdh)
- Prevent the Design canvas viewport from flashing when opened, and correct
  project settings typography and copy.
  ([#335](https://github.com/WhiteTowerAI/ohmygame/pull/335) by @dihuangdh,
  [#324](https://github.com/WhiteTowerAI/ohmygame/pull/324) by @82228)

## [0.0.0-beta.4.10] - 2026-10-19

### Added

- Use installed Claude Code, Codex, and OpenCode CLIs in conversations, with
  their own accounts and models, native reasoning controls, and OhMyGame's
  tools, checkpoints, and Undo.
  ([#299](https://github.com/WhiteTowerAI/ohmygame/pull/299) by @dogxii)
- Manage coding agents in Settings → Agents, choose Standard or Full access
  permissions, and view reported Claude Code and Codex account usage limits.
  ([#302](https://github.com/WhiteTowerAI/ohmygame/pull/302) by @dogxii,
  [#304](https://github.com/WhiteTowerAI/ohmygame/pull/304) by @dogxii,
  [#305](https://github.com/WhiteTowerAI/ohmygame/pull/305) by @dogxii)
- A Visual Novel template with editable scripts, choices, save slots, Auto,
  Skip, Log, and Settings, plus cross-Scene music and richer Main menu controls.
  ([#284](https://github.com/WhiteTowerAI/ohmygame/pull/284) by @dihuangdh)
- Trim videos in the Library and on Asset Canvas, preview the selected range,
  and save it as a new video while keeping the original.
  ([#265](https://github.com/WhiteTowerAI/ohmygame/pull/265) by @dihuangdh)
- Trim a Scene's background video without changing the original asset or other
  Scenes, with precise time controls and Undo/Redo.
  ([#312](https://github.com/WhiteTowerAI/ohmygame/pull/312) by @82228)
- Generate sound effects and instrumental music with Volcengine Seed Audio.
  A compatible connected provider is required.
  ([#288](https://github.com/WhiteTowerAI/ohmygame/pull/288) by @82228)
- Open a project's workspace folder from recent-project and Projects menus
  in the desktop app, replacing the obsolete Game design shortcut.
  ([#315](https://github.com/WhiteTowerAI/ohmygame/pull/315) by @dogxii)

### Changed

- New Interactive Stories run as independent web pages, with a project-owned
  runtime, persistent saves, and static publishing and HTML export. Existing
  stories keep working and can upgrade with an option to undo the upgrade.
  ([#284](https://github.com/WhiteTowerAI/ohmygame/pull/284) by @dihuangdh)
- New projects can be named automatically from the first meaningful request;
  stable icon and color placeholders make projects easier to recognize.
  ([#291](https://github.com/WhiteTowerAI/ohmygame/pull/291) by @dogxii)
- Checkpoints respect workspace `.gitignore` rules and prune unreferenced
  snapshots without removing recorded turn history.
  ([#280](https://github.com/WhiteTowerAI/ohmygame/pull/280) by @xuhongbo)
- The Windows setup wizard lets users choose the installation directory and
  current-user or all-users installation, preserving existing upgrade settings.
  ([#306](https://github.com/WhiteTowerAI/ohmygame/pull/306) by @82228)
- Seedance video generation includes audio.
  ([#271](https://github.com/WhiteTowerAI/ohmygame/pull/271) by @82228)
- Release notes credit the authors of linked contributions.
  ([#283](https://github.com/WhiteTowerAI/ohmygame/pull/283) by @xuhongbo)

### Fixed

- Codex's macOS command sandbox can read the system OpenSSL configuration
  required by Node/npm when installing project dependencies.
  ([#321](https://github.com/WhiteTowerAI/ohmygame/pull/321) by @dihuangdh)
- Compatible coding-agent CLIs are checked for required capabilities instead
  of rejected solely by version; local compatibility and startup failures have
  clearer diagnostics.
  ([#317](https://github.com/WhiteTowerAI/ohmygame/pull/317) by @dogxii)
- Codex-generated images appear in the conversation and are available to the
  project.
  ([#318](https://github.com/WhiteTowerAI/ohmygame/pull/318) by @dihuangdh)
- Preview servers keep running during checkpoint snapshots, and file reads
  remain available while writes wait for a consistent snapshot.
  ([#268](https://github.com/WhiteTowerAI/ohmygame/pull/268) by @dihuangdh,
  [#273](https://github.com/WhiteTowerAI/ohmygame/pull/273) by @dihuangdh)
- Static video previews support seeking, and HEAD requests ignore byte ranges.
  ([#272](https://github.com/WhiteTowerAI/ohmygame/pull/272) by @dihuangdh,
  [#300](https://github.com/WhiteTowerAI/ohmygame/pull/300) by @jsdhwfmax)
- AI plugin authoring validates required Skill metadata and supports configuring
  and testing drafts before installation.
  ([#277](https://github.com/WhiteTowerAI/ohmygame/pull/277) by @dogxii)
- Git Changes compares files removed from the index against HEAD, and project
  exports avoid asset-name collisions on case-insensitive file systems.
  ([#281](https://github.com/WhiteTowerAI/ohmygame/pull/281) by @jsdhwfmax,
  [#269](https://github.com/WhiteTowerAI/ohmygame/pull/269) by @jsdhwfmax)
- Pages keep their horizontal alignment when scrollbars appear, and the plan
  mode label no longer wraps in narrow composer toolbars.
  ([#303](https://github.com/WhiteTowerAI/ohmygame/pull/303) by @dogxii,
  [#308](https://github.com/WhiteTowerAI/ohmygame/pull/308) by @dogxii)
- The extra-high reasoning level is translated in the Simplified Chinese UI.
  ([#282](https://github.com/WhiteTowerAI/ohmygame/pull/282) by @dogxii)

**Full Changelog**: https://github.com/WhiteTowerAI/ohmygame/compare/v0.0.0-beta.4.9...v0.0.0-beta.4.10

## [0.0.0-beta.4.9] - 2026-10-16

### Added

- Per-turn file diffs with Undo and Reapply, plus a read-only Git Changes view
  in Code.
  ([#246](https://github.com/WhiteTowerAI/ohmygame/pull/246) by @dogxii)
- Export Interactive Stories as editable projects.
  ([#253](https://github.com/WhiteTowerAI/ohmygame/pull/253) by @dihuangdh)
- A background video timeline in the Scene workbench, with playback, scrubbing,
  and Mark to attach a specific moment to an agent message.
  ([#264](https://github.com/WhiteTowerAI/ohmygame/pull/264) by @dihuangdh)
- Doubao speech generation with voice selection and preview, plus speech,
  sound-effect, and music nodes on Asset Canvas. Audio generation requires a
  compatible connected provider.
  ([#259](https://github.com/WhiteTowerAI/ohmygame/pull/259) by @82228)
- Skills in the composer's slash menu.
  ([#257](https://github.com/WhiteTowerAI/ohmygame/pull/257) by @dogxii)

### Changed

- Plugins have Public and Personal collections, separate AI setup sessions,
  enable/disable controls, Personal plugin editing, and ZIP import/export.
  ([#250](https://github.com/WhiteTowerAI/ohmygame/pull/250) by @dogxii)
- Model selection and reasoning controls share a compact composer control.
  ([#252](https://github.com/WhiteTowerAI/ohmygame/pull/252) by @dogxii)
- The Asset Canvas Library picker starts with the current project selected.
  ([#261](https://github.com/WhiteTowerAI/ohmygame/pull/261) by @dogxii)
- OpenAI and Anthropic browser sign-in options explain subscription limits.
  ([#267](https://github.com/WhiteTowerAI/ohmygame/pull/267) by @dihuangdh)

### Fixed

- Desktop apps check for updates periodically and on return to the window,
  with retries after failed checks.
  ([#260](https://github.com/WhiteTowerAI/ohmygame/pull/260) by @82228)
- Provider settings open without waiting for cloud verification.
  ([#262](https://github.com/WhiteTowerAI/ohmygame/pull/262) by @dogxii)
- Leaked thinking tags no longer appear in agent conversations or Canvas text.
  ([#263](https://github.com/WhiteTowerAI/ohmygame/pull/263) by @dogxii)
- The mouse wheel pans the canvas over node content.
  ([#255](https://github.com/WhiteTowerAI/ohmygame/pull/255) by @dihuangdh)
- New project can open an existing workspace folder.
  ([#251](https://github.com/WhiteTowerAI/ohmygame/pull/251) by @dihuangdh)
- Removed the empty-state prompt overlay from the Story canvas.
  ([#254](https://github.com/WhiteTowerAI/ohmygame/pull/254) by @dogxii)

**Full Changelog**: https://github.com/WhiteTowerAI/ohmygame/compare/v0.0.0-beta.4.8...v0.0.0-beta.4.9

## [0.0.0-beta.4.8] - 2026-10-14

### Added

- Community search, sorting, and time filters, creator profiles, and owner
  controls to edit or unpublish a game.
  ([#242](https://github.com/WhiteTowerAI/ohmygame/pull/242) by @dogxii)
- MiniMax H3 and H3-Max video generation with your own MiniMax China or Global
  API key. ([#240](https://github.com/WhiteTowerAI/ohmygame/pull/240) by @82228)
- Release notes in Settings → About, available offline and shown with
  available updates.
  ([#239](https://github.com/WhiteTowerAI/ohmygame/pull/239) by @dogxii)
- Option-drag (Alt-drag on Windows and Linux) duplicates canvas nodes.
  ([#230](https://github.com/WhiteTowerAI/ohmygame/pull/230) by @LZWcc)
- Image generation accepts a resolution and aspect ratio.
  ([#244](https://github.com/WhiteTowerAI/ohmygame/pull/244) by @82228)

### Changed

- New installations connect directly by default, and network settings are
  simpler, with clear mode hints and unsaved-change feedback.
  ([#238](https://github.com/WhiteTowerAI/ohmygame/pull/238) by @dogxii)
- Provider detail pages are reorganized, with a breadcrumb, a single connection
  row, a compact model list, and an Advanced section.
  ([#231](https://github.com/WhiteTowerAI/ohmygame/pull/231) by @dihuangdh)
- First-run setup selects the connected provider's recommended model, and
  Settings and setup list providers in the same order.
  ([#228](https://github.com/WhiteTowerAI/ohmygame/pull/228) by @dihuangdh,
  [#229](https://github.com/WhiteTowerAI/ohmygame/pull/229) by @dihuangdh)
- Back from a project returns to the page it was opened from.
  ([#241](https://github.com/WhiteTowerAI/ohmygame/pull/241) by @dogxii)
- The agent runtime is updated to Pi 1.2.0, and Azure provider settings are
  migrated automatically.
  ([#237](https://github.com/WhiteTowerAI/ohmygame/pull/237) by @dihuangdh)

### Fixed

- New projects show the empty preview instead of an error.
  ([#232](https://github.com/WhiteTowerAI/ohmygame/pull/232) by @dihuangdh)
- A preview stopped while restarting no longer stays marked as ready.
  ([#243](https://github.com/WhiteTowerAI/ohmygame/pull/243) by @dogxii)
- The light canvas background outside onboarding is restored.
  ([#245](https://github.com/WhiteTowerAI/ohmygame/pull/245) by @dogxii)

**Full Changelog**: https://github.com/WhiteTowerAI/ohmygame/compare/v0.0.0-beta.4.7...v0.0.0-beta.4.8

## [0.0.0-beta.4.7] - 2026-10-13

### Added

- A first-run welcome and model connection flow, with an option to reopen setup
  from About.
  ([#227](https://github.com/WhiteTowerAI/ohmygame/pull/227) by @dogxii)
- A Simplified Chinese interface and README.
  ([#223](https://github.com/WhiteTowerAI/ohmygame/pull/223) by @dihuangdh,
  [#215](https://github.com/WhiteTowerAI/ohmygame/pull/215) by @dihuangdh)
- Preset and custom plugin icons.
  ([#216](https://github.com/WhiteTowerAI/ohmygame/pull/216) by @dogxii)
- Independent OpenAI image connections alongside chat sign-in.
  ([#226](https://github.com/WhiteTowerAI/ohmygame/pull/226) by @dogxii)
- A switch for automatic publishing covers.
  ([#214](https://github.com/WhiteTowerAI/ohmygame/pull/214) by @dogxii)

### Changed

- Model and reasoning controls are separate in the composer.
  ([#225](https://github.com/WhiteTowerAI/ohmygame/pull/225) by @dogxii)
- Playtest controls stay outside the game's input surface.
  ([#222](https://github.com/WhiteTowerAI/ohmygame/pull/222) by @dogxii)

### Fixed

- Interrupted Responses WebSocket streams can recover.
  ([#212](https://github.com/WhiteTowerAI/ohmygame/pull/212) by @dogxii)
- Closing playtest windows, broken Windows output pipes, and interrupted update
  downloads no longer crash the desktop app.
  ([#218](https://github.com/WhiteTowerAI/ohmygame/pull/218) by @dihuangdh,
  [#219](https://github.com/WhiteTowerAI/ohmygame/pull/219) by @dihuangdh,
  [#220](https://github.com/WhiteTowerAI/ohmygame/pull/220) by @dihuangdh)
- Windows title bars use the bundled application icon.
  ([#217](https://github.com/WhiteTowerAI/ohmygame/pull/217) by @82228)
- Static preview directories redirect to trailing-slash URLs.
  ([#210](https://github.com/WhiteTowerAI/ohmygame/pull/210) by @jsdhwfmax)
- Deleted canvas images with parentheses in their names are removed from embeds.
  ([#167](https://github.com/WhiteTowerAI/ohmygame/pull/167) by @xuhongbo)
- File operations preserve truncated UTF-8 text and allow case-only renames.
  ([#162](https://github.com/WhiteTowerAI/ohmygame/pull/162) by @xuhongbo,
  [#166](https://github.com/WhiteTowerAI/ohmygame/pull/166) by @xuhongbo)
- Scene backgrounds preserve quoted attributes, and Scenes without saved
  positions are placed clear of other cards.
  ([#160](https://github.com/WhiteTowerAI/ohmygame/pull/160) by @xuhongbo,
  [#169](https://github.com/WhiteTowerAI/ohmygame/pull/169) by @xuhongbo)

**Full Changelog**: https://github.com/WhiteTowerAI/ohmygame/compare/v0.0.0-beta.4.6...v0.0.0-beta.4.7

## [0.0.0-beta.4.6] - 2026-10-12

### Added

- An AI plugin builder workspace with persistent configuration, installation,
  deletion, and uninstall controls.
  ([#205](https://github.com/WhiteTowerAI/ohmygame/pull/205) by @dogxii)
- Canvas media nodes use recorded image and video dimensions for their initial
  size.
  ([#198](https://github.com/WhiteTowerAI/ohmygame/pull/198) by @dihuangdh)

### Changed

- Image history is bounded to reduce request size, with optimized OpenAI image
  requests.
  ([#203](https://github.com/WhiteTowerAI/ohmygame/pull/203) by @dogxii)
- Image reference limits use model-specific defaults.
  ([#204](https://github.com/WhiteTowerAI/ohmygame/pull/204) by @dogxii)

### Fixed

- Windows updates avoid installer conflicts and provide recovery actions when
  an update fails.
  ([#200](https://github.com/WhiteTowerAI/ohmygame/pull/200) by @82228)
- Canvas boards keep opening when older content nodes have saved sizes.
  ([#197](https://github.com/WhiteTowerAI/ohmygame/pull/197) by @dihuangdh)
- Generated images use file extensions matching their actual format.
  ([#201](https://github.com/WhiteTowerAI/ohmygame/pull/201) by @dihuangdh)
- Repeated attachment names are numbered instead of rejected.
  ([#199](https://github.com/WhiteTowerAI/ohmygame/pull/199) by @dihuangdh)
- Recent project cards show project activity.
  ([#207](https://github.com/WhiteTowerAI/ohmygame/pull/207) by @dogxii)
- Canvas reference removal icons are centered.
  ([#206](https://github.com/WhiteTowerAI/ohmygame/pull/206) by @dogxii)

**Full Changelog**: https://github.com/WhiteTowerAI/ohmygame/compare/v0.0.0-beta.4.5...v0.0.0-beta.4.6
