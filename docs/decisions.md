# Decisions

Why OhMyGame is built the way it is. Grouped by area: each heading states the decision itself, followed by the date it was made or last updated in parentheses, the rationale, and what we intentionally do not do.

- Keep only decisions that hold today. When a decision changes, update the entry in place with the new date; when overturned, delete it—Git history keeps the record.
- One decision per entry; detailed usage belongs in the corresponding guide, linked from here.
- Plans, retrospectives, research, and experiments from the Next rewrite live in merge commit [`5aaea739`](https://github.com/WhiteTowerAI/ohmygame/tree/5aaea739). "Legacy" refers to the earlier Electron app.

Contents: [Overall](#overall) · [Engine core](#engine-core) · [Chat and agents](#chat-and-agents) · [Generation and models](#generation-and-models) · [Projects and sharing](#projects-and-sharing) · [Canvas](#canvas) · [Plugins and Skills](#plugins-and-skills) · [Web UI](#web-ui) · [Desktop and mobile](#desktop-and-mobile) · [Releasing and updating](#releasing-and-updating) · [Documentation and tests](#documentation-and-tests)

## Overall

### The engine is the product; CLI, web UI, desktop shell, and MCP are equal frontends of one command catalog (2026-12-04)

The engine exposes a single public command catalog, and every frontend goes through it on equal terms. A frontend-private route is a bug, except for shell-only OS capabilities (windows, native dialogs, opening a terminal) and the web UI's own display state (`/v1/ui`). Adding a capability to the engine makes it available on the CLI without writing CLI code.

### Replace the legacy app in place: same name and bundle ID, continuous versioning, data in `~/.ohmygame` (2026-12-07)

Decided by the maintainers. The Next rewrite merged into `WhiteTowerAI/ohmygame:dev`, keeping commit history from both sides. The app keeps the name `OhMyGame` and identifier `ai.ohmygame.desktop` so the OS treats it as the same application (Dock, Start menu, granted permissions). Versioning continues from the legacy `0.0.0-beta.5.14` to `0.0.0-beta.6` under standard semver prerelease ordering. Data is not shared with the legacy Electron directory (whose schemas differ); the legacy app's final release migrates data over (see "Migration from the legacy app is performed by the legacy app"). Linux has no desktop shell—`omg open` opens the web UI in the user's browser.

### Ongoing maintenance delegated to Claude (2026-12-03)

The maintainers delegated day-to-day technical decisions and long-term maintenance to Claude; large architectural choices are reviewed with the maintainers on a board or plan first, and settled decisions are recorded here.

### Rust for the CLI; TypeScript for the engine, SDK, and web UI (2026-12-04)

Measured cold-start medians and binary sizes: Rust CLI 1.6 ms / 0.8 MB; Go 3 ms / 5.7 MB; `bun build --compile` 11 ms / 62 MB; bundled Node 20–37 ms. Because the CLI generates commands dynamically from the catalog, new capabilities require no Rust changes, and using two languages keeps the wire protocol genuinely language-agnostic for third-party clients. The two meet in `test/cli.test.ts` end-to-end tests, which catch protocol drift. Plugins, Pi, vendor SDKs, Vite, and the game SDK are all JavaScript/TypeScript, so the engine is written in TypeScript.

### Plain HTTP and JSON for the protocol, not MCP or JSON-RPC (2026-12-04)

`curl`, browsers, and mobile devices can speak plain HTTP + JSON directly; MCP is provided by the `omg mcp` adapter (needed for agents like Codex whose sandbox blocks loopback HTTP and Unix sockets). The protocol is strictly additive—see [compatibility](compatibility.md).

### Binary named `omg` with alias `ohmygame`; `noun + verb` subcommands (2026-12-07)

`omg` is quick to type while `ohmygame` always works alongside it. Related operations group under one noun following `gh` and `docker`: `account login|logout|status|usage`, `share publish|list|rename|remove`, `device pair|list|remove`, `chat list|agents|usage`, `project list`, `provider list`. No command path may be a prefix of another (which would make positional arguments ambiguous). Grouping collapses `omg help` from ~130 lines to ~40 lines, saving agent tokens too. Underlying catalog entry names (`share`, `shares`, `whoami`) remain unchanged for existing callers.

## Engine core

### Every call is a job; non-waiting calls return a job ID (2026-12-04)

Jobs outlive individual HTTP requests (providers may already be billing), and only explicit cancellation stops them. `--wait 0` exits `0` once started; timing out while still running exits `5`. Both `omg job wait|get|cancel` and MCP's `job_wait` (`job_ids`) accept multiple IDs in a single wait so waiting on three generated images takes one agent tool call. Entries receive their own job ID so `status`, `stop`, and `update` count only *other* active jobs.

### Chat generation results follow their jobs (2026-12-16)

A shell pipeline can exit successfully after a generation failed, and a queued job can outlive the agent turn. In-chat generation failures carry the job ID just as pending calls do. The engine checks the originating chat, project and entry before using that job's state for the tool row. A wait can cover several jobs. The web UI folds it into the generation details only when it can account for every ID and the command has no other work to show. No extra generation or retry is started.

### `OMG_WAIT` lets in-chat calls finish in a single round-trip (2026-12-05)

Returning a running job ID forces the agent to spend another full LLM turn polling `job wait` (measured: one extra poll turn while generating an image costs 20k+ tokens). Default wait is 45 s (below Codex's default 60 s tool timeout); `OMG_WAIT` (seconds, up to 3,600) overrides the default while explicit `--wait` wins. When spawning chat agents, the engine tunes `OMG_WAIT` to each agent's ceiling: Codex gets a 600 s tool timeout with `OMG_WAIT=540`, and Claude Code (2-minute per-command cap) gets `OMG_WAIT=110` without raising Claude Code's global command timeout (which would stall genuinely hung shell commands).

### Flags first; `--json` controls output only, `--input` passes JSON input (2026-12-04)

Full JSON input payloads cost 4–11× more and fail more often on smaller models (Microsoft experiment, July 2026). Commands output concise human/agent text by default and emit JSON only when `--json` is passed (matching `gh`); `--input` accepts a JSON object, file, or `-`. Entry flags must not collide with global CLI flags.

### Engine modules register entries and manage processes; entry groups can be replaced at runtime (2026-12-08)

`replaceGroup` swaps a module's catalog entries atomically, rewrites `catalog.json`, and emits `catalog.changed`; `GET /v1/catalog?settle=ms` awaits in-flight module initialization so the very first CLI call sees the full catalog. Background work started internally by modules (such as scheduled due messages) runs through `ModuleContext.job` so it is listable, cancellable, prevents idle shutdown, and blocks self-update until finished.

### Settings accept only registered keys; package defaults live in `defaults.json` (2026-12-04)

`omg config` accepts only known keys (overridable via environment variables, resolving paths relative to the caller's working directory). `bun run package` writes build-time `OMG_DEFAULT_*` values (`auth.url`, `auth.key`, `cloud.url`, `games.url`) into `defaults.json` beside the engine so anyone can inspect what a build carries, and `config list` marks them `(default)`.

### Secrets live in the OS keychain or an owner-only file, never in output (2026-12-07)

macOS uses `security` and Linux uses `secret-tool`, passing secret values over `stdin` rather than argv (which `ps` exposes), with zero native Node addons. Keychain items are namespaced per engine home so test directories never touch real credentials. Windows uses an owner-ACL file in the user profile until Credential Manager integration is needed. Secrets never appear in CLI output, logs, or `--json`.

### One proxy setting shared by engine requests and spawned child processes (2026-12-10, updated 12-19)

`network.proxy` (HTTP/HTTPS proxy URL with optional credentials; no SOCKS) and `network.bypass` (comma- or newline-separated host/domain bypass list). Outbound engine requests go through `netFetch`; updating the setting updates `HTTP(S)_PROXY` and `NO_PROXY` in the engine process, closes the shared browser, restarts idle or post-turn chat agents, and recycles pooled plugin MCP servers so agents, plugin binaries, and game builds pick up the new proxy without stale sessions. Loopback addresses and `network.bypass` hosts bypass the proxy, and proxy passwords are redacted in UI/output. The engine does not auto-follow live OS proxy changes; instead, `omg network check` tests connectivity and latency while detecting the current OS proxy (`scutil --proxy` on macOS, Internet Settings on Windows, excluding password-bearing proxies) for one-click adoption in Settings.

### Engine error messages are in English; the UI localizes from error `code` (2026-12-06)

Agents read the same nearly 300 engine error messages, and maintaining server-side i18n catalogs adds unnecessary weight. `omg doctor` checks emit structured `code` and `values` so the web UI renders localized text and falls back to English for unknown codes. Common low-level failures (unwritable paths, unreachable configured proxy) are translated into plain English centrally in `errorBody`. Reading an unset config key returns an ordinary empty result, not a 404.

### Account sign-in via browser PKCE (loopback) or email OTP, one session per engine home (2026-12-04, updated 12-11)

The legacy app already allowlisted random loopback OAuth redirect ports. Paired mobile devices share the host computer's session or sign in via email verification code (with a 60-second resend countdown, since phones cannot receive loopback redirects on the desktop). Sessions persist the HTTPS `avatarUrl`, sync profile updates on engine boot and `account_whoami --refresh`, and emit `account.changed` on the SSE event stream whenever sign-in, sign-out, account switch, or rename changes the session—switching accounts clears cached gateway credentials and models before the new identity is used. Changing display name goes through `omg account rename` (`account_rename`, calling `PATCH /api/profile` on the cloud and updating the stored session) so frontends never hold raw tokens or call the cloud directly. Token refreshes are decoupled from caller `AbortSignal`s and retried once on upstream `401` across cloud and relay calls; when the system keychain is unavailable and the owner-only fallback file takes over, reads prefer the fallback file so a temporarily locked keychain cannot regress a rotated refresh token. Signing out ends only that engine home's session. Auth service URL and public key are settings (`auth.url`, `auth.key`), not hardcoded constants.

### GitHub sign-in lives in the engine via device flow and the legacy OAuth App (2026-12-05)

Publishing Skills and plugins requires GitHub. Reusing the legacy "OhMyGame Plugin Publisher" OAuth App with GitHub's device flow requires no client secret and requests only `public_repo`; the token is stored as a per-home secret and cleared automatically if rejected by GitHub. Exposed as `omg github login|status|logout` and tested against `test/fixtures/fake-github.ts`.

## Chat and agents

### Chat is an engine module with one agent child process per active chat; the engine only relays (2026-12-04)

Browsers and paired phones cannot spawn local binaries, whereas the engine is already running, streaming SSE events, and serving paired devices. Drivers strictly translate and relay without running their own LLM/tool loop, and agents call back into the engine via `omg`. Transcripts live in `.ohmygame/chats/`, while each agent resumes its own native session context. Idle agent processes close after 10 minutes.

### Native drivers for Claude Code, Codex, and Pi; generic ACP for all other agents via plugin manifests (2026-12-17)

Claude Code (`claude -p` stream-json), Codex (`codex app-server`), and Pi (`pi --mode rpc`) all support multi-turn persistence in one process, sub-10 ms cancellation, and delegated tool approvals. We avoid the Claude Agent SDK because it pins a specific CLI version and bundles 410 MB. Official ACP wrappers around those three sit on top of the same mechanisms while losing native extras (quota windows, per-turn branching, per-turn cost). Antigravity CLI, OpenCode, and others run through a single generic ACP driver. Only those two ship bundled (Gemini CLI was removed on 2026-12-08). CodeBuddy Code and Command Code moved to the plugin market before Beta 6 on 2026-12-17 (maintainer decision): the app bundles only the agents it recommends, and the others install from Discover. Plugin manifests declare ACP agents via `agents`, driving Settings, model pickers, and onboarding from one source; recommended agent manifests ship bundled so installing the binary makes them immediately available.

### Agents ordered Pi, Claude Code, Codex; new chats pick Pi last by default (2026-12-08)

Order set by the maintainers: Pi ships with the engine and sits first, with Antigravity CLI next among ACP agents. New chats with no recent model to start on prefer another installed and signed-in agent ahead of Pi because Pi requires a provider key or OhMyGame subscription whereas a user-installed agent CLI is usually ready immediately.

Settings › Agents separates built-in OhMyGame (Pi) at the top from local CLI agents installed on this machine, with a link to Plugins at the bottom (on 12-09 the maintainers cut the wall of uninstalled CLI commands). Install instructions still appear in chat when no agent is ready and in `omg chat agents`. Clicking an agent opens its own page: sign-in, usage windows, picker visibility (`chat.hidden`), and custom binary path (`omg chat program`). Auto-answering `(Recommended)` choices after a delay (`chat.answerAfter`, default 5 min) and auto-continuing after usage-limit resets (`chat.autoContinue`, default on) live here rather than under General; permission mode is switched directly in the chat composer. Legacy permission-mode matrices, multi-account switchers, and built-in prompt viewers were intentionally dropped (2026-12-09).

### Every agent implements `AgentDriver`: required core plus optional capabilities (2026-12-04)

Core contract: spawn/resume native session, send turn, stop, close, stream text/steps/confirmations/usage/turn-end, list models, report installation status/instructions/version, and run a toolless single-shot `answer` (used by plugins' `ai_answer`). Capabilities supported only by a subset of agents—slash commands, mid-turn `steer`, context compaction, and model speed tiers (`ChatModel.speeds`, mapped from Codex `serviceTiers` via per-turn `serviceTierForTurn` and Claude Code `supportsFastMode` via live `apply_flag_settings` `fastMode` without restarting sessions)—are optional fields/methods added together with their first real driver and caller (never empty stubs); the UI hides controls for capabilities a driver lacks.

### Pi ships bundled with an isolated `<home>/pi` directory and OhMyGame's Skill (2026-12-05)

Bundling Pi's CLI (+14 MB unpacked, +3.3 MB compressed) lets users chat immediately after entering an API key. Pi's config, `models.json`, and sessions live under `<home>/pi`, never touching `~/.pi`, with API keys passed strictly via environment variables and `--skill` loading `skills/ohmygame`. Because Pi has no built-in approval prompts, OhMyGame's Pi extension mirrors Codex's approval boundary: reads/writes inside the project and single `omg` invocations run directly, while everything else prompts. Sessions resume only when the project directory matches.

On OpenRouter, Pi's chats and one-shot answers credit OhMyGame (`https://ohmygame.ai/`, title OhMyGame, categories `game,native-app-builder`) through a second extension's `before_provider_headers` hook (2026-12-16). Pi has no setting for its client identity, and its own `pi.dev` attribution would count OhMyGame's traffic as Pi's. Headers the person configured for the provider or model win, and other providers keep Pi's attribution.

### Providers: full Pi language catalog with OAuth/cloud sign-in, shared vendor keys, and multi-usage custom providers (2026-12-10, updated 12-18)

`packages/engine/src/providers/module.ts` defines OhMyGame's built-in vendors and merges Pi's built-in language catalog dynamically from the bundled `ModelRuntime` (omitting only internal/0-model entries `typesafe` and `radius`). Single API keys live in the engine secret store, handed to Pi via environment variables rather than plaintext config files, and bundled media plugins read the shared vendor key so `omg plugin config openai apiKey` and `omg provider key openai` mutate the exact same secret. Updating a key restarts active Pi processes so their environment refreshes. Where sibling Pi providers share a single default environment variable (`moonshotai` / `moonshotai-cn`, `opencode` / `opencode-go`), OhMyGame isolates each via its own `$OMG_PROVIDER_KEY_*` reference in Pi's `models.json` so configuring or disabling one never leaks into or breaks its sibling.

Pi's OAuth subscriptions (OpenAI ChatGPT, OpenAI Codex, Anthropic Claude Pro/Max, Google AI Ultra, GitHub Copilot, OpenRouter, Kimi Code, xAI, Meta) and multi-step cloud logins (Amazon Bedrock, Google Vertex AI, Cloudflare AI Gateway / Workers AI) run through `provider_login`, `provider_auth_respond`, `provider_auth_cancel`, and `provider_logout` with `provider.auth` SSE events, storing rotating OAuth and multi-field credentials in `<home>/pi/auth.json` (`0o600`, isolated from `~/.pi`). OAuth connections never apply a custom proxy Base URL (any saved API-key override is omitted from `models.json` while OAuth is active), and switching back to an API key via `provider_key` clears the shadowed `auth.json` entry.

`<home>/providers.json` stores custom providers (with per-model `usages` so a single relay or local service can mix language, image, video, and unassigned models under one URL and key), custom base URLs (`provider url`, written only to Pi's `models.json` without redirecting bundled media plugins' host-bound secrets) and extra model IDs (`provider update` / `provider model`) for built-in language providers, disabled providers (`provider enable`, including `ohmygame` to hide cloud language and media models without signing out), hidden models (`provider models`), and the home's stable `deviceId` for OAuth flows that identify the host. Default media settings (`gen.<media>` globally and `gen.<media>` in `ohmygame.json`) also accept `off` to turn off implicit `omg gen <media>` generation while still allowing explicit `--model` runs. Custom language models sync into Pi's `models.json` (`$OMG_PROVIDER_KEY_<ID>`, with optional per-model wire `api` and `baseUrl` overrides so one relay can mix OpenAI, Anthropic, and Google language endpoints; extra models merge onto built-in providers without overriding Pi's catalog), while custom image (`openai-images` with `/images/edits`, `gemini-generate-content`, `openrouter-images`, `openai-chat-images`) and video (`openrouter-videos`, `seedance`) models register dynamic catalog entries. Model discovery (`provider fetch-models`) normalizes pasted endpoint suffixes, probes `/v1` or `/v1beta` when omitted, paginates Anthropic and Google model lists, filters explicit non-generation types, classifies models by endpoint metadata, `models.dev`, and name heuristics, and previews diffs in the web UI's interactive refresh picker rather than auto-adding every newly discovered model. Local presets (Ollama, LM Studio) prefill keyless (`auth: "none"`) endpoints into the same two-step custom provider wizard, which is also reachable from first-run onboarding. Pi refreshes its own remote model catalog (`pi.dev` → `<home>/pi/models-store.json`) in the background every 4 hours and on demand via `provider fetch-models --refresh`. Settings › Providers groups unconfigured providers into Gateways, Popular (language-aware), Local (Ollama, LM Studio), and a collapsible More section (auto-expanded when searching), while the web UI maps Pi's provider ids to their maker's mark and name (`vendorOf`).
### Bundled plugins count as installed; Settings lists only providers from installed plugins, each with its own page (2026-12-09)

Decided by the maintainers (#1526): the Plugins page lists all plugins, while Settings › Providers and Settings › Agents reflect what installed plugins contribute. Bundled agent and model-provider plugins ship as part of OhMyGame (`builtIn` in `omg plugin list --all`, not copied into `<home>`, non-removable, versioned with the app), though model-provider entries load only once their key is configured so unconfigured models never clutter pickers. Any other installed plugin whose entries declare `provides` (`image`, `video`, `audio`, `3d`) appears automatically in Providers using its own plugin secret; uninstalled third-party plugins stay out of Settings, and non-provider plugin secrets live in each plugin's own Settings drawer. Plugins › Discover groups by the legacy taxonomy (Engines & Platforms, Agents, AI Models, Creative Tools, …) with sub-filters (gateways and the four media types under AI Models). Each provider page mirrors the legacy layout—key, models grouped by kind with default toggles for media, and contributing plugins—and clicking Settings on a model-provider plugin opens that same page.

### Subscription routes through the engine's loopback gateway to the cloud relay; agents never see the relay key (2026-12-06, updated 12-11)

The cloud relay (`api.ohmygame.ai`) exchanges the user's account token for a subscription-only relay key (`POST /api/credential`), along with the matching `dashboard_url` for billing links so no separate account-dashboard URL setting is needed. The engine exposes `/gateway/v1/*` on loopback, authenticates the engine's per-boot token, and injects the relay key upstream; Pi, Claude Code, and Codex point at the loopback gateway only while using subscription quota without altering user config files (`omg claude` and `omg codex` wrap terminal runs because the loopback port can change across engine boots). Relay models are cached in `<home>/relay-models.json` (decoupled from Pi's `models.json`) and classified by the relay's `supported_endpoint_types` (`anthropic`, `openai-response`, `image-generation`) rather than model-ID prefixes alone. Catalog entries `account_subscription`, `account_plans`, `account_checkout`, and `account_billing` proxy the cloud's `/api/billing/*` routes so Settings › Account and the CLI can inspect monthly plan quota, open Stripe Checkout or the Stripe Billing Portal directly without a second sign-in, and refresh relay models automatically once a subscription activates. For Claude Code, all model-tier defaults map to the selected model since the relay may not serve Claude Code's implicit sub-agent default models. Subscription `403` denials (`subscription_required`, `subscription_model_unavailable`, `insufficient_user_quota`) are rewritten by the gateway into distinct, actionable messages pointing at the current dashboard URL and surfaced verbatim by all three agents.

### One confirmation mechanism: `confirm` on the event stream, answered via `chat_answer`, first answer wins (2026-12-04, updated 12-18)

Carries both native agent permission prompts and approvals for paid, public, and previewed catalog calls made inside a chat (`OMG_CHAT` forwarded as a request header by `omg`). Preview intent is decoupled from chat approval: calling any previewable entry without `--yes` (or with `yes: false` in MCP) always returns a read-only preview (`428`, or a direct result when nothing would change) without starting a job, showing a confirmation card, or mutating—even in `auto` or `bypass` mode. Inside a chat, `--yes` / `yes: true` requests execution and still passes through the chat's approval rules (`ask`, `accept-edits`, `auto`, `bypass`, and read-only `plan` turns) rather than letting an agent bypass human consent. This is a UX safeguard rather than a sandbox boundary.

### "Always allow" applies per chat, keyed by exact request payload in the engine (2026-12-07)

Stored in `ChatMeta.allowed`: paid catalog calls key on the entry name; agent tool prompts key on the exact request (full Bash command—plus working directory for Codex; target file path for file edits; full input payload for other tools) rather than truncated card labels. Prompts without an exact deterministic key omit the "Always" button. Survives agent switches, process restarts, engine restarts, and branched chats without writing to any agent's own config files. `public` operations (sharing, publishing) never offer "Always" because public releases cannot be undone.

### Auto mode approves centrally in the engine without toggling agent-specific modes (2026-12-07)

Per-chat toggle (`omg chat auto on|off`, seeded from `chat.auto` on new chats): automatically approves agent shell commands, file edits, and paid or confirmation-gated catalog entries while still prompting for `public` actions. Centralizing approval at the chat relay preserves Codex's OS sandbox, works identically for newly added ACP agents, and takes effect or reverts immediately when toggled.

### Undo snapshots file manifests before and after each turn rather than embedding a VCS (2026-12-09)

Hashes project files (excluding `.git`, `node_modules`, `dist`, `.vite`, `.ohmygame` — except `.ohmygame/canvas`, `.ohmygame/media`, `.ohmygame/assets.json`, and chat attachments `.ohmygame/chats/<id>/files` — and untracked `.gitignore` entries in Git repositories via `git ls-files --others --ignored --exclude-standard --directory`) by SHA-256 into content-addressed blobs under `.ohmygame/checkpoints/`. Tracking media, `assets.json`, and chat attachments ensures undoing an agent deletion restores both the media files and their canvas/asset registry records (missing media files keep their registry record marked missing so undo reconnects cleanly). Undo touches only files untouched since that turn, listing any subsequently edited files for explicit user selection first. Line diffs are computed in the engine (`line-diff.ts`), reporting byte sizes only for binaries and files over 1 MB—~200 lines replacing ~4,000 lines of git-like storage in the legacy app. History persists until cleared manually or pruned via `files.historyDays`.

### Project display titles live in `ohmygame.json`, decoupled from folder names (2026-12-12)

Previously, `--auto-name` wrote `.ohmygame/unnamed`, spawned a separate agent CLI process (`driver.answer`) on the first chat message, waited until all turns finished, and `mv`-renamed the project folder on disk—breaking ACP agents without `answer()`, leaving `my-game-N` forever when the first prompt was vague, interrupting previews/sessions, and risking Windows locks or non-ASCII paths. Display titles now live in `ohmygame.json` (`"title"`), while folder names (`my-game`, `my-game-2`, …) and `/p/<name>` routes stay stable. Auto-named projects seed `{"title": "Untitled Project"}` (localized in the UI) so any agent naturally updates `"title"` in place as it builds the game—no extra subprocess, no injected naming prompt, and no folder `mv`. `ProjectWatch` (for mid-turn and external edits) and chat turn checkpoints/undo emit `project.changed` on `ohmygame.json` edits to refresh the UI live; `omg project title` (`project_title`) backs the UI's Rename dialog (working even mid-turn), while `omg project rename` remains for explicit folder renames.

### Edit, retry, and branch resume the agent from that turn, or hand off a summary to a fresh session (2026-12-06)

Each turn records the agent's native cursor (Pi entry ID, Claude Code message UUID, Codex turn ID). Later turns fold into prior branch versions while files roll back newest-to-oldest. Switching agents mid-chat keeps one native session per agent: the first switch hands off conversation history, and switching back resumes that agent's native session plus a summary of turns since it left.

### Chat controls map to each agent's native mechanisms and transmit only on change (2026-12-10)

Structured question cards, plan mode, reasoning effort, and quota windows wire to each agent's native protocol (Claude Code `AskUserQuestion` and `set_permission_mode`; Codex `requestUserInput` and `collaborationMode`; Pi `set_thinking_level`; ACP `thought_level`). Mode and effort persist on the chat and are sent only when changed from the agent's actual starting default—read from Codex's `config.toml` `model_reasoning_effort` (`config/read`), Pi's `settings.json` `defaultThinkingLevel` (default `medium`), or ACP's `thought_level.currentValue`—so picking a level never silently no-ops against a mismatched UI default. Sign-in status queries each agent's own CLI (`claude auth status`, `codex login status`) rather than parsing credential files. Attachments live in the chat's own folder and pass file paths to the agent. A folder is not copied: agents read folders natively, so the agent is told its path, relative inside the project and absolute outside it (where each agent's own permission prompt, relayed as a confirm, decides whether it may read it). In the desktop shell, OS file and folder drops (`WebviewEvent::DragDrop` → `omg-file-drop` CustomEvent) and clipboard file/folder pastes (`read_clipboard_files`) both deliver real disk paths on macOS and Windows alike (so folders never zip and videos or local files skip base64 IPC and upload), while in-page drags (dock panel tabs, sidebar order, Assets tiles) use Pointer Events so they never conflict with the OS drop target; a browser or phone without the desktop shell keeps standard DOM `onDrop`/`onPaste` and sends folders as a ZIP. Claude Code per-turn cost is computed as the delta of cumulative session cost when baseline is known.

### Chat timeline mirrors the legacy app for thinking, media outputs, errors, and stops; output files are detected centrally by the engine (2026-12-10)

Matching the legacy timeline: an idle in-flight turn shows "Thinking" (without streaming raw chain-of-thought); images, 3D models, audio, and videos produced by steps render as media tiles beneath the turn even when collapsed; steps expand by kind (command + output, edited file, web page, search query, catalog entry + output); failed turns render an actionable error card with Retry (and reset time + Continue when reset for rate limits, matching `/later limit`, keeping raw agent output under Details); turns stopped before work begins show a single concise line. Transient model retries inside an agent (Codex `error` with `willRetry`, Pi `auto_retry_start`) update a single in-place notice row so long backoff pauses never look frozen.

Agent task lists (Claude Code `TodoWrite`, Codex `turn/plan/updated`, ACP `plan`) coalesce into a single `todos` bar above the composer rather than cluttering the timeline. Context window compaction (**Compact**) lives in the composer `+` menu with context fullness shown in its description when reported and a subtle indicator dot on `+` once usage reaches 80% (2026-12-14).

Rather than relying on individual agents or entries to report media outputs, when a step completes the engine scans its target and full output text for existing media files inside the project (absolute, `~/`, or project-relative paths, attaching up to 8 `files` on the step) before centrally truncating stored step output to 2,000 characters (replacing inconsistent per-driver 300–4,000 character truncations that previously clipped trailing file paths). Engine `note` items carry structured `about` tags (`stopped`, `error`, `limit`, `signedOut`) so the UI renders localized messages without regex-matching English prose, falling back to raw text on older transcripts.

### `/` menu lists only commands that work in chat; "Send now" steers mid-turn when supported (2026-12-05, updated 12-19)

Queried from the agent CLI without spending an LLM call: Claude Code exposes project commands, Skills, and `/compact`, `/context`, `/usage`; Codex sends `/<skill>` as Skill input; Pi queries `get_commands` filtering out terminal-dialog commands, receiving project `.agents/skills` via `--skill` (without trusting arbitrary project `.pi` extensions). Clicking **Send now** on a queued message—or sending directly with `chat_send --now` (`⌥+Enter` / `Alt+Enter` in the composer, which works both while drafting and when empty with queued items)—steers the active turn in place when the driver implements `steer` (Pi and Codex `turn/steer`, added 2026-12-09) and otherwise cuts to the front and stops the turn before sending (Claude Code). The composer keeps a single circular primary action slot (typing replaces Stop with the queue-send icon without shifting the model picker), while pressing `Esc` inside the chat pane stops the active turn (yielding to IME composition, open menus/dialogs/quote popups, and unfocused tool-approval cards).

The `@` menu lists command-bearing plugins and active Skills in the project, inserting `@name`; `chat_send` resolves `@name` in the engine (so CLI chats behave identically), injecting that plugin's commands or instructing the agent to apply that Skill while leaving unrecognized `@words` untouched (2026-12-09).

### Web search gives Pi public Exa and Parallel MCP servers; user MCP credentials pass strictly via environment variables (2026-12-10)

Works without keys while storing optional keys as secrets; Claude Code and Codex use their built-in web search. User-configured MCP servers live in `<home>` with credentials in the secret store, injected per child process via environment variables (`${VAR}` in Claude Code `--mcp-config`, `env_vars` in Codex) without editing user config files. `omg mcp-server test` runs `initialize` and `tools/list` against HTTP or stdio servers to verify connectivity and tool counts; when a remote HTTP MCP server returns `401`, `omg mcp-server auth` / `auth-complete` performs OAuth 2.1 with PKCE (RFC 9728 / 8414, loopback callback plus manual callback URL paste fallback) and stores the resulting Bearer token in the server's secret headers.

### Filter MCP tools exposed to agents down to what agents actually use (2026-12-07)

Exposing all 129 catalog entries as MCP tools cost ~24k tokens on every Codex turn. Filtering out human-only entries (`agents: false`), secret-configuration entries, and raw `provides` model entries (invoked through `gen_*`) cuts the toolset to ~64 entries. `provides` entries are likewise omitted from top-level CLI subcommands and `omg help` while remaining callable via `omg call`. External MCP clients wanting the full catalog can pass `omg mcp --all`. `omg mcp` runs inside the Rust CLI and returns job IDs after 45 s for `job_wait` (staying under Codex's 60 s tool timeout).

### Migration from the legacy app is performed by the legacy app (2026-12-15)

Decided by the maintainers. Legacy `0.0.0-beta.5.15` migrates into the new engine with its own code, through public CLI commands for settings (`omg init`, `provider`, `config`, `plugin`, `skill`, `mcp-server`, `search-key`) and by writing the new stored formats for what has no command: canvas files into `.ohmygame/canvas` with design documents in `docs/`, `share.json`, `ui.json`, and chats as version 1 chat files whose `handoff` carries the earlier conversation to the next agent. This codebase keeps no one-time legacy parsers (`omg import`, `legacy/`, Home migration banners, and legacy canvas converters were deleted); what it owes the legacy app is in [compatibility](compatibility.md). Plugin projects and plugins the new format can't run are archived in `OhMyGame-v5-archive` in the projects folder. Chats were first left behind (2026-12-08); the maintainers chose to bring them over (2026-12-14) because they matter most to users.

### Browser panel: one headless Chrome managed by the engine, shared by the user and all agents (2026-12-09)

Because Claude Code, Codex CLI, and Pi differ in browser capabilities (and Pi has none), the engine hosts a shared headless Chrome (reusing playtest browser discovery) with persistent profile data in `<home>/browser` (so signing into an asset site once works across projects) and one tab per project. The Browser panel streams 2x Retina JPEG frames (~20 fps) only while viewed, sizing the tab to the panel on open and resize (pushing a fresh frame for static pages), and forwards clicks, scroll, and keystrokes (routing text entry through a hidden input so IME composition and paste work identically across web, desktop shell, and mobile—avoiding a separate native WebView that would diverge from what the agent sees). Agents get just three snapshot-indexed tools (`browser_open`, `browser_look`, `browser_act`—no pixel-coordinate computer use). Concurrent human and agent interaction requires no "takeover" lock because the agent re-reads the snapshot on its next step; tool descriptions instruct agents to pause and ask the user to handle sign-in, payment, or password forms directly in the panel. Downloads land in the OS Downloads folder with the saved path reported in click results. Hidden from the default workspace layout until added via `+` or auto-opened beside the Game panel the first time a project tab opens.

## Generation and models

### Generation uses entries declaring `provides`; model capabilities live in the entry's input JSON Schema (2026-12-05, updated 12-18)

`omg gen <media>` and `omg models <media>` are engine entries that aggregate all `provides` entries as `<plugin>/<model>`, dispatch runs, and centralize `--save-as`, job tracking, and paid confirmations—giving CLI, MCP, agents, and Canvas one schema-driven model contract instead of dozens of custom manifest capability fields. Codex Image and Antigravity Image (Nano Banana via `agy -p`) live as built-in engine entries so they appear dynamically when their CLI is installed, isolate runs in an empty temp folder, execute at zero extra marginal cost without billing prompts, and expose per-CLI switches on Settings › Providers. Codex Image sets `model_reasoning_effort: "low"` in its sealed thread so one-shot generation does not inherit high/xhigh coding effort; Antigravity Image runs with `--effort low --sandbox --disable-slash-commands` without bypassing tool approvals and cleans up its ephemeral conversation via `agy conversations clean --yes`.

### Default model resolution: project override, machine default, then first listed model (2026-12-07, updated 12-18)

`omg models` sorts deterministically (zero-marginal-cost CLI models first — Codex Image, then Antigravity Image — followed by OhMyGame account models, then user-key plugins) so the top listed model is a predictable default when neither project (`ohmygame.json` `gen`, `omg project models`) nor machine default (`gen.<media>`) is set. Codex Image and Antigravity Image each appear as toggleable rows on the Providers page when their CLI is installed.

### Paid entries report what they run on: free tiers run directly, paid confirmation cards name only the model (2026-12-07, updated 12-18)

`cost` reports the target model and whether it is free for the current user: free runs (Codex Image and Antigravity Image) execute without prompting, while paid confirmation cards name only the model (omitting noisy billing-source prose since per-vendor pricing varies externally).

### Prompts pass through unaltered; no built-in background removal (2026-12-14)

Rewriting prompts inside the engine risks degrading quality, and native transparency flags vary inconsistently across vendors and models, so generators pass prompts straight through. The earlier built-in local flat-color flood-fill (`omg image cutout`) was removed because solid-color edge keying rarely holds up on real generated art; background removal belongs in dedicated models or plugins rather than engine heuristics.

### `--save-as` copies generated output into the project with the actual file extension (2026-12-04)

Uses the real output format's extension (noting if it differed from the requested extension) and rejects paths outside the project, saving agents a manual copy step.

### Audio generation uses a single default rather than separate speech, SFX, and music defaults (2026-12-10)

Vendors do not split audio uniformly (ElevenLabs separates SFX and music entries while fal Stable Audio and Seed Audio handle both in one entry, and TTS already uses `speak` outside `gen audio`). Qualified model IDs (`elevenlabs/eleven_text_to_sound_v3`, `elevenlabs/music_v2_5`) already state what they produce; the unused `--kind` flag was removed.

## Projects and sharing

### Projects are managed by the engine; `ohmygame.json` starts as `{}` with `plugin` set only for plugin projects (2026-12-07)

`omg new` copies a minimal playable template wired for playtesting. Projects store no fixed engine/genre enum—the UI inspects what files exist in the folder, avoiding hardcoded app-wide project types and schema migrations whenever templates evolve.

### New-project flow: Home starting points plus installed plugin templates; project kind matters only at creation (2026-12-10)

Home presents three starting cards (Web Game, General Game, Asset Canvas) alongside templates from installed plugins (`omg templates`), opening the creation dialog pre-selected on that starting point (supporting image drag-and-drop, `@` plugin/Skill mentions, and `ai_answer` inspiration prompts with offline preset fallback) and creating the project upon sending the first message or clicking **Blank project**. Kind governs only starter files, scaffolded `AGENTS.md`, and initial open panels. **Import from folder/ZIP** uses the native desktop folder picker to open in place (`omg init`) by default, or copies to a new folder / unpacks a ZIP. The Projects page supports multi-select batch export/removal and live "Working" badges while `chat_send` jobs run.

The `taptap-maker/game` template opens the Maker panel on creation (2026-12-16). Maker checks out its own game files and agent instructions after sign-in, so the template leaves the folder empty apart from the standard project metadata and ignore rules. Choosing the template never creates a remote project or connects an account.

### Example games reuse the legacy published catalog with instant static preview before remixing; Vite projects auto-build (2026-12-10)

The example catalog and cover images ship pinned to a commit; game archives download on first use, verify size and SHA-256 into `<home>/examples/<commit>/`, and reject absolute paths, `..`, symlinks, and zip64 on extraction. `omg example play <id>` serves a read-only local static port (without preview bridge injection or SDK wiring) so clicking an example on Home lets users play immediately before remixing. Projects with a build script serve `dist/`, `build/`, or `out/` across preview, `omg play`, and sharing, auto-installing dependencies (matching the lockfile's package manager) and rebuilding whenever source files changed; pre-built examples are marked fresh on creation.

### Sharing always publishes publicly to Community; published games are managed under "My Games" (2026-12-09, updated 12-14)

Decided by the maintainers: unlisted links turn cloud storage into free general hosting. `omg share publish` is a `public` entry (previewing files, total size, and account without `--yes`). The first publish creates the listing and subsequent publishes update the same URL (re-listing games previously unpublished on the web); title and description persist in `.ohmygame/share.json`. Passing `--game <id>` to `share publish` updates an existing owned cloud game from any local project and links `.ohmygame/share.json` to it (unlinking any previous local project on the same machine), so moving machines or losing `.ohmygame/share.json` never strands a published game. Slug changes use `share rename` (`public`, checking availability in preview, also supporting `--game`); `share edit` updates title/description without re-uploading; `share list` and `share remove` (`--game` works from any machine) manage cloud listings.

Matching the legacy web UI, there is no separate shares table under Settings › Account; cards and game pages under **Community › My Games** provide a `…` menu for **Edit game** (including picking a local project to publish an update when the original folder is missing), **Open project** (when the source project exists locally), and **Unpublish**, plus a **Copy link** button for everyone. Unlinked projects' Publish dialogs also offer updating an existing cloud game alongside publishing a new one.

### Sharing and exports stream through OhMyGame's deterministic built-in ZIP writer and recover temp archives under `<home>/cache/archives/` (2026-12-04, updated 12-18)

Static games pack the project root; projects with a `package.json` build script run the build and pack the build output folder (preview, web export, and `omg share publish` share `ensurePlayable`'s per-project build lock so concurrent requests never race-write `dist/`). Excluded everywhere: dotfiles/dotfolders (`.ohmygame/`, `.git`, `.env`), `node_modules`, symlinks, and root `ohmygame.json`, root `*.md` files (`AGENTS.md`, `CLAUDE.md`, `README.md`, `DESIGN.md`, etc.), root `docs/`, and the project's configured `design` file. Missing dependencies fail with the exact install command rather than auto-mutating during share. Project exports omit chat transcripts by default; shares enforce a 100 MB cap.

`writeZip` uses fixed timestamps (identical files produce identical archives), streams each file directly into the output `FileHandle` through `createDeflateRaw` (or raw passthrough for already-compressed extensions), computes incremental `crc32`, patches the 12-byte local header fields in place for deterministic cross-tool compatibility without data descriptors, honors `AbortSignal`, and stream-hashes the finalized archive instead of buffering whole files in RAM. File-backed unpackers (`unzipFile` for project imports, example downloads, canvas folder imports, and local Skill archives) read only the EOCD tail and Central Directory before streaming each entry through `createInflateRaw` + CRC verification; in-memory `unzip` uses async `inflateRaw` rather than blocking the event loop. Temporary export, share, import, example, and diagnostic archives stage under `<home>/cache/archives/` and leftover entries from crashed runs are snapshotted before listening and swept asynchronously on engine startup. Batch export in the web UI calls the catalog entry `project_export` to pack one combined archive and redeems its short-lived one-time `GET /v1/project-export?ticket=` download link natively without buffering gigabytes via `response.blob()`.

### Game SDK ships on npm; sharing rewrites endpoints only inside the uploaded copy (2026-12-05)

`omg sdk setup` copies `@ohmygame/game-sdk`'s browser client and agent guide into the project with an empty `{}` `manifest.json`. Local preview points at the engine's local game service (started lazily on first use for saves, leaderboards, and guest-name sign-in), while `share publish` rewrites only the in-memory upload archive to point at the production cloud service and registers multiplayer rooms—leaving local project files untouched. `omg multiplayer setup|test` executes TypeScript room rules natively on Node without bundling `esbuild`.

### `omg play` runs system Chromium with Metal WebGL on macOS; UI "AI Playtest" delegates to the active chat agent (2026-12-07, updated 12-19)

Browser resolution order: `OMG_BROWSER`, downloaded Playwright headless shell, then installed Chrome, Chromium, Edge, or Brave (advising Chrome/Edge installation if none exist). Spawns fresh per run, closes afterward, and retains screenshots from the 10 most recent runs. Passes `--use-angle=metal` on macOS (63 fps vs 2.6 fps software rendering on a Three.js scene) and parses action steps up front before launching the browser. Live human play recording runs in the preview bridge (largest canvas + Web Audio and same-origin/CORS `<audio>`/`<video>` via the shared `audio-tap.ts` hook), whereas full DOM+canvas capture uses `omg play --record` (capturing game audio by default via an injected `AudioWorklet` tap streamed into the recorder page's `MediaRecorder` while keeping headless `--mute-audio` silent on speakers, with `--no-audio` to opt out and audio activity diagnostics in `PlayReport`). Clicking **AI Playtest** in the Game toolbar or Playtest panel sends a prompt asking the active chat agent to playtest like a player with `omg play` (including `--record`) and report findings; the panel keeps agent-independent **Quick check**, drops the non-interactive 2-second clip button, refreshes live on `play` job completion, and lists all retained playtest runs and screenshots.

### Preview surfaces uncaught game errors inline, sizes viewports at true CSS pixels, and skips redundant import trust gates (2026-12-09)

The injected preview bridge forwards uncaught `error` and `unhandledrejection` events (up to 5 per page load) below the game viewport with one-click Copy and **Ask Agent to fix** (prefilling the chat composer rather than sending immediately; also offered when a build/server fails to start). Tablet and mobile presets in the Game **More** menu size the frame at true 1:1 CSS pixels (shrinking only if the panel is smaller) without CSS transform scaling so games see accurate viewport dimensions and the desktop shell's native game WebView tracks the exact rectangle. Imported folders/ZIPs no longer show a second runtime trust gate since the user already chose to import them.

### Design documents live as project Markdown files; `ohmygame.json`'s `design` sets the main document (2026-12-13)

Documents are real project Markdown files (defaulting to `docs/` when created or imported from outside the project) rather than private UUID copies under `.ohmygame/canvas/documents/`. Canvas `document` nodes store only a project-relative `path` (following `file_rename` automatically alongside media assets), edits write through `omg file write` with `--base` conflict protection, and the Design panel, Code panel Markdown view, and Canvas document cards share the same files and Markdown reader/editor. The primary design document is stored as `design` in `ohmygame.json` (`omg project design <path>`); agents receive only its path on the next turn when newly assigned, switched, or edited—never the full document inline unless the user clicks **Reference in chat**. Saving a visual style as a Skill instructs the agent to inspect reference images directly rather than running image-color heuristics in the engine.

## Canvas

### Canvas lives under `.ohmygame/canvas/`, not at the project root (2026-12-07)

The legacy app stored canvas data in `<project>/canvas/`, leaking boards and design docs into static game uploads and colliding with games that had their own `canvas/` folder. Keeping it under `.ohmygame/canvas/` alongside media and chats excludes it from game shares and file trees while including it in project exports and per-turn chat undo checkpoints. Wire schemas match the legacy canvas format (boards, documents, tables, asset registry, generation records).

### Web canvas uses React Flow (2026-12-04)

Carried over from the legacy editor; pan, zoom, edge routing, and multi-selection are not worth reimplementing from scratch.

### Nodes never mark downstream "stale"; "Run from here" cascades on demand, node settings render from model JSON Schemas, and file tools use `tool` entries (2026-12-10)

Marking every downstream node stale on upstream edits nagged users who only wanted to iterate on an earlier node; instead, right-clicking **Run from here** executes that node and its dependents breadth-first in the same topological order as **Run selected**.

Node parameter controls (aspect ratio, duration, model-specific options) render straight from each model's `omg models` input JSON Schema into `params`, omitting parameters unsupported when switching models, and enforcing model-conditional limits via standard JSON Schema `allOf` + `if`/`then`.

Single-file transforms declare `tool: { media, title }` on an ordinary catalog entry (decided 2026-12-09), surfacing in both canvas node context menus and the image viewer's bottom bar and placing outputs beside the source node—letting plugins add file actions without allowing custom plugin canvas node types.

## Plugins and Skills

### Plugins are another frontend of the command catalog: entries, pages, and `uses` (2026-12-05)

A folder with `omg-plugin.json`: catalog entries (ES module written just like built-in engine entries), optional Skills, HTML pages (`sidebar`, `settings`, `project`, `home`), starter templates, and ACP agent declarations. `uses` lets pages and `host.call` invoke other entries under the same paid/public confirmation rules as agents. Capabilities grow by expanding the catalog rather than adding per-feature plugin APIs. See [plugins](plugins.md).

### Plugin code never sees engine keys, host files, or environment variables; secrets bind to hosts rather than plugins (2026-12-05)

Plugins run in isolated Node child processes under `--permission` scoped to the plugin folder, `host.data`, and (for project calls) `host.project`, with an empty environment. Because Node does not block outbound sockets, secret substitution is the boundary: plugins write `{{secret:name}}`, and the engine injects the value strictly on requests matching that secret's `hosts` (re-checking every redirect hop), while unauthenticated requests may reach any HTTPS URL. Pages run in originless sandboxed iframes, and install previews require `--yes` after listing hosts, secrets, programs, and highest-risk entries.

### Local binaries used by plugins must be declared in `programs` and spawned by the engine (2026-12-05, updated 12-12)

`programs` declares binary names and lookup paths (`@node` for OhMyGame's bundled Node, `@data/<path>` for binaries downloaded into `host.data`; on Windows, bare names also check local-drive Registry `App Paths` and `C:/` templates expand across mounted local fixed drives via the existing `refreshUserPath` probe so plugins never hardcode drive letters or vendor registries), and the engine exposes three orthogonal process channels over it without adding new manifest permission fields or injecting secrets into child processes:

- `host.run`: bounded one-shot CLI calls (array args, no shell, `OMG_*` stripped, timeouts, cancellation) or detached user-owned GUI launches (`background: true`).
- `host.mcp`: idle-managed stdio MCP servers (reused per project and command line, stopped after 10 idle minutes).
- `host.process` (added 2026-12-12, proven by SSH tunnel / local worker / multiplayer server workflows): engine-owned long-lived background processes (`start`, `stop`, `get`, `list`, up to 4 running per plugin) with optional startup readiness probing (`ready: { pattern | port | url, timeoutMs }`), 200-line redacted log tails, plugin-private `process.changed` page events, and cross-platform process-tree cleanup (POSIX process groups with `detached: true` + `-pid` kill; Windows hidden window + `taskkill /T /F`). Scope follows the calling entry's `scope` (`project` vs `global`), survives `plugin dev` page/code edits while stopping when `programs` change, projects release, plugins disable/uninstall, or the engine stops, stays visible and stoppable through `omg plugin processes` / `omg plugin process stop`, `omg status`, and the Plugins / Plugin Builder UI, and keeps the engine alive during idle timeouts without blocking `omg update`. Port allocation stays in standard plugin Node code (`node:net` works inside `--permission`) rather than adding engine-side port template DSLs.

`web` declares which marker file triggers a plugin's web build entry (such as Godot or Unity).

### Plugins declare `minAppVersion` so older OhMyGame builds refuse to list or install incompatible releases (2026-12-09)

Because unknown manifest fields are ignored for forward compatibility, `minAppVersion` shipped in the very first public release (#1505) so older builds never install a plugin that relies on newer `host` options (such as `host.run` `cwd`) and silently misbehave. Checked against `lib/omg/VERSION` in packaged installs while bypassed when running from source on `dev`. The v3 index stays app-version-agnostic: each client picks the latest signed version meeting its own `minAppVersion` and keys its local index cache by app version. Version numbers beat a granular capability-flag registry (`"needs": ["run.cwd"]`) because "update OhMyGame first" is immediately clear to users.

### Providers and agents ship bundled; engines and tools live in the market; v3 index runs alongside legacy v2 (2026-12-08)

Split by whether core settings depend on them: the model providers under Settings › Providers and recommended ACP agents under Settings › Agents ship bundled (usable offline, versioned with the app); game engines, authoring tools, mini-game bridges, and asset libraries publish to the v3 market under `ohmygame/<name>` starting at `0.1.0` with `<name>@<version>` release tags (separate from legacy `<name>-v<version>` tags). Market plugin sources remain in `plugins/` (listed in `plugins/market.json`) for automated testing and publishing by `ohmygame-plugins`, sharing topics, mirror, and signing keys alongside `v2/` and verifying byte size, SHA-256, and signature before install. See [bundled and market plugins](plugins.md#bundled-and-market). Official market plugins stay lean (decided 2026-12-08): only real CLI/engine integrations ship officially, pure workflow guides go to the Skills marketplace, and custom panel tools publish under their authors' own GitHub accounts.

### Image providers declare mask support in their input schema (2026-12-12)

Some models accept reference pictures but cannot use a mask. The OpenAI plugin declares an optional project-relative `mask` path so clients can discover support through the catalog. It checks the first picture and mask for matching PNG dimensions and requires an alpha channel on the mask before making a paid request. The mask travels as a separate multipart field on `/images/edits`, with transparent pixels marking where to redraw. The provider decides how closely to follow the boundary.

### Human-facing plugin text lives inline in the manifest by locale; CLI and agents always see English (2026-12-09)

Manifest names, descriptions, optional long `about` overviews, secret/program `about` strings, page titles, template metadata, and `try` prompts accept `{"en": …, "zh-CN": …}` (`en` required)—keeping translations light and copied directly into the marketplace index for pre-install display without separate locale files, alongside an optional `https://` `homepage` link instead of embedding a full `README.md` viewer. The web UI switches live with UI language, while engine output and agent tools use `en` (`--json` preserves the full map). Official plugins include `zh-CN`. See [omg-plugin.json](plugins.md#omg-pluginjson).

### Project panels can read project files without an extra manifest permission (2026-12-09)

A plugin's project entries already read `host.project`, so letting `place: "project"` panels read project files adds no privilege (dropping the legacy `project.files` flag). Scoped strictly inside the project, excluding `.ohmygame/chats`, read-only, capped at 20 MB, transferring raw bytes into the originless iframe to construct local `Blob` URLs (powering `<omg-image file>`).

### Plugins grow as a creative-tools platform under five rules (2026-12-09)

Set with the maintainers ([#1537](https://github.com/WhiteTowerAI/ohmygame/issues/1537)) for a fast, approachable, long-lived plugin platform:

1. **One concept**: plugins contribute catalog entries—pages, agents, CLI, and other plugins all share the same catalog.
2. **Data before code**: anything expressible in `omg-plugin.json` (page placements, required binaries) stays declarative.
3. **Notify, never intercept**: plugins subscribe to events after the fact and cannot block or mutate in-flight engine operations, so a broken plugin never breaks OhMyGame.
4. **UX first, near-zero-friction safety**: bind secrets to declared hosts and sandbox pages in iframes, without nag dialogs or manual store review bottlenecks.
5. **Additive only, proven by a real plugin first**: every new capability ships alongside a real plugin using it (validated by rebuilding Pixel FX); unused speculative hooks are not built.

Under those rules, pages gained relative static asset loading (`<base>` pointing at the plugin folder via `GET /plugin-files/<boot-secret>/<plugin>/<path>`, outside `/v1` because originless sandboxed iframes carry no cookies or bearer tokens, serving only non-dotfile static assets without mutating state), a shared JSON key-value store (`plugin_store` in `<host.data>/store.json`), live `panel_state` readable by agents via `omg panels` without screenshots, and `job.finished` / `chat.finished` event subscriptions. Explicitly out of scope: custom canvas node types, game-runtime monkey-patching, custom app themes, ratings/leaderboards, and intercepting hooks.

Plugin AI calls reuse the user's configured coding agent (`ai_answer` for single-turn answers and `panel`-scoped chats for panel assistants) under a one-time remembered `ai` consent toggle per plugin, and custom binary overrides share `<home>/programs.json` (`<plugin>/<program>`). Rebuilding Pixel FX added only `agents: false` for page-only helper entries, automatic panel/command context on panel-chat turns, and fresh iframe mounting on every `plugin dev` reload.

A pre-release audit (2026-12-10) applied rule 5 to remove two unused mechanisms until a real plugin needs them (background manifest `on` event triggers and manifest-level raw `mcp` passthrough), and unified page entry authorization (`x-omg-page` checked centrally in the engine's `mayCall` rather than duplicated in frontend JS) and `plugin.event` SSE filtering in the engine.

### Plugins publish to the author's own GitHub repository, not npm (2026-12-05)

`omg plugin publish` creates/updates the GitHub repository, adds the `ohmygame-plugin` topic, and publishes Release `v<version>` with `<name>-<version>.tar.gz` (immutable per version). Authoring tools are catalog entries (`omg plugin new|check|dev|publish`). `sdk/plugin-ui` is bundled directly into the app so shipped UI matches tested code, while `@ohmygame/plugin-ui` on npm (`0.1.0+`, independent of app version; `2.x` deprecated with the legacy app on 2026-12-09) ships TypeScript types for plugin authors' editors.

### Plugin projects stay separate from game projects; plugins support disabling, redacted logs, and `--keep-data` uninstall (2026-12-10, updated 12-11)

Plugin projects reuse the project engine (chats, files, checkpoints, Git) while staying separate from games: new plugin projects without an explicit path default to `<home>/plugin-projects/` rather than `~/Games` and auto-link their engine-generated scaffold via `plugin dev` out of the box (imported folders retain explicit `plugin dev` confirmation); `omg project list` shows only game projects by default (`--all` for everything, `--plugins` for plugin projects, exposing cached `pluginInfo` with manifest name, title, description, and icon even while unlinked); dev-linked symlinks relocate automatically on `project.renamed` and re-key live when `manifest.name` changes; and `omg plugin check` stages published files without `node_modules/` whenever `node_modules/` exists locally so dev-only type packages pass while unbundled runtime imports fail before publish. Opening a plugin project mounts the plugin's own declared pages as first-class Dock tabs (`page:<id>`, surviving manifest renames, with `Fluid` / `480px` / `360px` width presets and `place`-accurate project vs global client/file/attach wiring) alongside the **Plugin** inspector, keeps **Design**, **Canvas**, **Assets**, **Code**, **Browser**, companion plugins, and project **Models** available via `+` and Project Settings (still omitting Game, Playtest, and web Share), navigates back to **Plugins › Mine**, switches among plugin projects via `<PluginTile>` icons in the left rail (matching all 7 UI plugin icon surfaces), and does not overwrite the last-opened game project.

Installed non-built-in plugins support `omg plugin enable <name> --enabled/--no-enabled` (`disabled: true` in `plugins.json`), `omg plugin remove --keep-data`, `omg plugin logs <name> [--clear]` (`localOnly`, 200-entry ring buffer redacting plugin secrets, shared provider keys, and Bearer/`sk-` tokens), and `omg plugin open <name>` (`localOnly`), while plugin Skill previews reuse `skill_show --scope plugin --plugin <name>`.

### Plugins install globally while projects star used plugins rather than locking per-project enablement (2026-12-11)

Per-project opt-in switches create friction on every new project, per-project opt-out blacklists scale poorly once dozens of panel/tool plugins are installed, and file-marker auto-hiding breaks blank-project initialization. Instead, plugins stay globally installed and callable everywhere, while a project can star its commonly used tool/panel/engine plugins in `ohmygame.json` (`"plugins": [...]`, `omg plugin star <name> [--no-starred]`, **Project menu › Plugins**, inline `☆` in the `+` panel picker, and auto-starring from plugin templates; global AI model services and coding agents stay out of project plugin lists):

- **Panel picker & layout isolation**: `+` keeps built-in views fixed at the top, shows starred plugin panels directly, and folds remaining plugin panels under **More plugins** (with search when > 4). Cloning the last project's layout into a new project strips `plugin:*` panels so unrelated plugin tabs never bleed across projects, and closing a plugin panel tab unmounts its iframe and clears its `panel_state`.
- **Workbench-scoped Skills & chat context**: plugin-bundled Skills and expanded command summaries activate only for plugins active in the project (starred in `ohmygame.json` or currently open as a panel, plus per-Skill `ohmygame.json` overrides), while unstarred plugins list by bare name only and remain `@`-mentionable (resolving bundled Skills via `omg skill show <skill> --plugin <name>`) and MCP-callable from blank projects.
- **Portability**: opening a project whose `ohmygame.json` stars a plugin missing or globally disabled on this machine surfaces a dismissible notice and one-click install/enable in **Project menu › Plugins**.

### Skill descriptions cost tokens on every step; bodies load on demand (2026-12-05, updated 12-18)

Measured: agents carry every active Skill's `name` and `description` on every step (~50 tokens for a concise description vs ~300 tokens at 1,000 characters), while reading `SKILL.md` bodies only when invoked. Keep descriptions to one or two sentences under 300 characters, move details to companion files, scope game-specific Skills to that project (`.agents/skills`), or mark infrequently used global Skills `on-demand` (`omg skill mode <name> on-demand`, costing 0 tokens until enabled in a project's `ohmygame.json` or `@`-mentioned in chat). The bundled `ohmygame` Skill stays under 150 tokens. `omg skill enable` toggles shared Skills in `ohmygame.json` (and with `--global`, pauses global Skills across all projects in `<home>/skills.json` while keeping their files); `omg skill update` warns on locally modified marketplace Skills before overwriting; `omg skill open` (`localOnly`) opens the folder; `skill_show --file` returns inline base64 previews for images up to 5 MB without a private route; name collisions prompt to replace rather than auto-renaming folders out of sync with `SKILL.md`'s `name`. See [Skills](skills.md).

### Unified 3-layer Skill & Plugin architecture: Studios, Global Library, and Game Projects (2026-12-18)

Authoring and polishing a Skill inside a game project pollutes the game's files and tests the Skill inside the same contaminated chat that wrote it. Mirroring Plugin Studio, OhMyGame adopts one unified 3-layer model for both Skills and Plugins:

1. **Standalone Studios (`<home>/skill-projects/` & `<home>/plugin-projects/`)**: `ProjectRegistry` classifies workspaces cleanly by `kind: "game" | "plugin" | "skill"` (`omg project list --skills` / `--plugins`), keeping Studios out of game lists, "Last project", and `skill_list --everywhere` project scans. Neither Studio pollutes global state on creation: `omg new --kind skill` starts as an unlinked draft (`Use` in the Skill panel defaults to zero-token `on-demand` mode), and `omg new --kind plugin` (plus safe `plugin_studio --action fork`) links in **Studio-only** mode (`omg plugin dev --studio`, recording `studio: <studioRoot>` in `plugins.json`). Studio-only plugins run previews (`page:<id>`, `plugin_ui`, `plugin_shot`) and commands inside their Studio while staying invisible to `plugin_list`, Sidebar/Home/Settings, game projects (`installedPlugins`, templates, Skills, web builds, agent prompts), `omg doctor`, and engine boot autoload (waking lazily only when their Studio is opened) until explicitly promoted to global use (`omg plugin dev <folder> --yes` / **Use globally**).
2. **Clean-room Sandbox Lab (`ohmygame/skill-lab` & `ohmygame/skill-lab-baseline`)**: Skill Studios pair a **Skill** panel (live token budget, `omg skill check`, inline `SKILL.md` editing, collection authoring, global `skill dev` hot-link + `always`/`on-demand` mode, vendoring to a game project, and GitHub publishing) with a **Lab** panel running isolated panel chats in `<studio>/sandbox` (`sandbox/ohmygame.json: { "sandbox": true }`, ignored by `ProjectRegistry`). Candidate runs stage strictly `ohmygame` + the Studio's `skills/*`; Baseline runs exclude Studio Skills for true A/B comparison; authoring chats exclude the Studio's own dev-linked Skills to prevent self-contamination; and `preview`/`play` serve `sandbox/` when `sandbox/index.html` exists.
3. **Clean transfer between layers (`omg skill studio`, `omg skill move --to agents`, `omg plugin studio`)**: game projects keep `.agents/skills/` for Git/export portability and `ohmygame.json` for shared bindings, while one-click promotion/adoption/forking moves or copies project Skills, `.claude/skills`, global Skills, and installed/external plugins into OhMyGame-managed Studios without duplicating concepts or breaking existing projects.

## Web UI

### Text is selectable by default; only interactive controls disable selection (2026-12-08)

Across browsers and the desktop shell alike, buttons, tabs, menus, options, draggable handles, and app navigation cards disable text selection so double-clicking never highlights labels, while all readable content (chat messages, errors, file paths, descriptions, code, message links) remains selectable and copyable by default without per-element opt-in lists.

### Web UI carries over the legacy design tokens, components, and flat surface aesthetic (2026-12-07)

`apps/web/src/ui/`, icons, fonts, and shared page classes (`apps/web/src/ohmygame.css`) carry over from the legacy app (dropping dead indirection), with web-specific rules in `apps/web/src/app.css` and localized copy through `t()`. Flat surfaces without soft drop shadows, outlined inputs, and motion used only where it clarifies state transitions.

### Empty states use a single clear heading, keeping legacy illustrations where established (2026-12-09)

Eliminates redundant instructional sub-captions beneath empty-state headings when the primary action button already states what to do—keeping secondary text strictly for error explanations or required prerequisites (such as an unsigned-in agent), and retaining the gamepad and book illustrations on Projects, Game, and Design Doc empty states.

### One-time code exchange sets an HttpOnly session cookie; open pages reconnect across engine restarts (2026-12-04, updated 12-18)

`omg open` launches `/login#<code>`, which exchanges the one-time code for a 30-day `HttpOnly`, `SameSite=Strict` cookie (only its SHA-256 hash and preferred port are stored in `<home>/web.json`). Because browser cookies are host-scoped rather than port-scoped, non-default `OMG_HOME` directories suffix an 8-character hash of their canonical path onto both `omg_session` and `omg_device` (keeping the unsuffixed names for `~/.ohmygame`, and omitting `Max-Age` for non-default homes under `os.tmpdir()`) so `~/.ohmygame`, `~/.ohmygame-dev`, and temporary test homes coexist on `127.0.0.1` without overwriting each other's sessions. `~/.ohmygame` defaults to port `4399` on first boot (picking and remembering any free port if busy, and falling back ephemerally without overwriting `web.json` if busy on a later boot; dev/test homes always pick an ephemeral port). The SSE stream flushes headers immediately on connect (even when `since >= latest`), bounds both the initial handshake and mid-stream reads with `stallMs`, ignores `navigator.onLine` for loopback pages, and reconnects automatically from the last seen event ID or performs a full state refresh if the engine rebooted, evicted old events, or recovered after a disconnect; after consecutive reconnect failures while visible, the page surfaces a floating status banner with recovery actions (suppressed during in-place updates). Project media loads through read-only `GET /v1/files` restricted to registered projects.

### Four-zone project workspace without a floating chat overlay; per-project panel layouts (2026-12-05, updated 12-10)

Left, center, right, and bottom panel zones stored as plain layout data (falling back cleanly to defaults if unreadable) and moved across zones via `moveBefore` without reloading the running game. The legacy floating chat bar over maximized panels was removed (2026-12-10) so maximizing Game or Canvas gives an unobstructed view; when the Chat panel is hidden while an agent is working or waiting for input, a compact status pill appears in the top bar to jump straight back to Chat. New game projects clone the most recent game layout once on first open into their own independent record (2026-12-09) so rearranging one project never mutates others.

### UI preferences persist in `<home>/ui.json` via `/v1/ui` across local windows and browsers (2026-12-09)

Appearance (system/light/dark), accent color, language, chat font, Settings › General toggles, sidebar width/collapse/quick-access, project sort/view mode, per-project panel layouts and active design docs, recent models, and last new-project kind persist in `<home>/ui.json` via `GET`/`PUT /v1/ui` on the loopback listener only, broadcasting `ui.changed` so every open local window stays in sync (preventing preference loss across port changes, browser cache clears, or switching between browser and desktop shell). `localStorage` remains a synchronous first-paint cache before the engine responds; the first connecting browser seeds `ui.json` once (`omg.choicesMoved`), while paired phones keep independent device-local preferences and volatile caches (such as agent model lists) stay in `localStorage`. Sidebar item ordering/visibility remains in `ui.sidebar`. Interface scaling uses zoom only (no separate font-size slider), suppressing CSS transitions for one frame during theme switches.

### External asset sources use standard entries and project panels rather than a special `sources` manifest field (2026-12-10)

Following "one concept", manifest `sources`, `omg assets sources|search|add`, and external source tabs inside the Assets panel were removed: the Assets panel manages the project's own assets exclusively, while external libraries (`pixel-sprites`, `sketchfab`) provide standard catalog entries and `place: "project"` panels like any other tool. Attribution consolidated into the optional `credit` option on `host.save` / `host.write` (recording `.ohmygame/assets.json` and appending `CREDITS.md` for non-CC0 licenses). Importing external files from the media picker copies them into `.ohmygame/media/imported/`. Video trimming runs client-side via `mediabunny` (WebCodecs) without bundling `ffmpeg`, producing a new file. Token/cost usage aggregates directly from chat records without a separate database.

Agent plugin discovery was completed alongside this: `omg plugin list` includes each plugin's one-line summary, the `ohmygame` Skill documents `omg plugin list` / `omg <plugin>` / `omg panels`, standard chats inject a one-line summary when external command plugins are installed, and `omg mcp` emits `notifications/tools/list_changed` whenever plugins change.

### Assets panel refreshes live via `project.changed`, supports drag-and-drop import, and reads canvas metadata directly (2026-12-10, updated 12-11)

`project_assets` enriches each asset from existing canvas generation records and job metadata (source, prompt, model) for details and prompt search without duplicating storage. `ProjectWatch` watches project files, `.ohmygame/media/`, `.ohmygame/assets.json`, and `.ohmygame/jobs/` to emit `project.changed` independently of `preview.changed` (so media imports, recordings, plugin saves, and external edits refresh Assets live without reloading the game preview or waiting for agent turns to finish). Dropping or uploading supported media into the Assets panel copies files into `.ohmygame/media/imported/` via `PUT /v1/uploads` and `file_new --free` (recording `origin: "uploaded"` in `.ohmygame/assets.json`). Files under `.ohmygame/media` can be renamed (updating `assets.json` references so canvas nodes stay linked), deleted, and restored, while the rest of `.ohmygame/` stays protected. `MediaTile` stretches preview and text explicitly (avoiding WebKit's `<button>` `align-items: flex-start` collapse), frames images and 3D stills on a theme-aware transparency grid with `object-fit: contain`, and shares the `PIXEL_ART` (`<= 256 px`) crisp-pixel rule with the image viewer.

### Community games play in-app; cards show views and likes with zero-noise reduction (2026-12-08, updated 12-18)

Clicking a community card opens `/community/<id>` (`omg community <id>`) to play directly inside the app, supporting `F` fullscreen or popping out into a dedicated domain-locked window (or browser tab, pausing the inline instance first). Cards show both views and interactive likes (`omg like`, prompting sign-in when needed) so popularity and the **Most viewed** / **Most liked** sort orders read directly on the grid; non-active zero counts stay quiet (hiding `0` views and omitting the `0` numeral beside unliked hearts) so 4-column rows stay uncluttered without a wall of zeros, while the active sort metric always shows and subtly emphasizes itself. View counts also appear on game and creator pages (refreshing silently after play load). Full listings render incrementally to stay smooth and refresh silently on window refocus after staleness.

Comments (`omg comment list|add|remove`), share dialogs (short link, copy, QR code, OS share sheet), related games, and creator profiles (`omg creator <id>`, marking your own profile and linking straight to **Publish update** when the local source project exists) all run in-app; the publish dialog shows a 100 MB capacity bar with per-file/folder size breakdowns and a **View in Community** jump after publish. Previously visited lists, profiles, game pages, Skills, Plugins, and Home templates render instantaneously from per-account in-memory SWR cache (`kept.ts`) while refreshing in the background, using card-shaped skeletons rather than spinners on first load.

### Diagnostics fold into Settings › About; Home banners warn only when chat agents are blocked (2026-12-08, updated 12-10)

`omg doctor` checks and diagnostic bundle export live under Settings › About below the version header (collapsed to a one-line summary when healthy, auto-expanded with failures sorted first otherwise, with **Download bundle** and **Open logs** always accessible). Home and Project top banners surface calm onboarding guidance strictly when no chat agent is usable (missing binary, unsigned in, or missing key)—plugin load errors stay scoped to **Plugins › Installed**, and a missing headless playtest browser reports as `warn` rather than alarming the user on Home.

### New chats start on the model chosen last, of any agent, using browser-cached model lists (2026-12-09, updated 12-15)

New chats (both inside projects and in the new-game dialog) start on the model chosen last in the picker, of whichever agent: people switch agents and models often, and a fixed default agent sent them back to it every time. The latest recent whose agent is ready (installed, shown, signed in) and whose model its list still has wins, at the effort and speed it still offers; a delisted model falls through to the next one rather than reaching the agent. With none, the engine's default applies: the first installed and signed-in agent, Pi last, on its own model. The `chat.agent` setting and Settings' "Make default" were removed (12-15) as a second notion of "default" to keep in mind; the CLI names one with `--agent`. Because listing models spawns the agent CLI, model lists cache in `localStorage` so the picker displays the model name immediately on open, refreshes asynchronously when the menu opens, and queries on page load only if never cached before.

### Tooltips appear on controls only, or when text truncates (2026-12-09)

The tooltip layer renders `title` tooltips strictly for interactive controls (buttons, links, tabs), showing `title` on static text only when ellipsized (`data-tooltip` opts in explicitly, as on usage heatmap cells). Panel tab tooltips render above the bar so the desktop shell's native game WebView below never occludes them.

### Two-step first-run onboarding (`/welcome`), keeping the interactive pixel shiba on Welcome and About (2026-12-10)

First local launch opens `/welcome`: Step 1 picks language, theme (preview tiles) and palette (one segmented row); Step 2 connects AI (detected local agent CLI, or provider API key for bundled Pi), and says any one is enough. The OhMyGame account sign-in stays off this step until its plans are on sale (2026-12-16), though an account already signed in with a plan counts as ready. API keys stay folded when an agent or account is already ready, list the providers most used in the page's language first, and link to where each key is made. One button ends the step (Start creating once something is ready, Set up later otherwise), persisted as `omg.onboarding: "done"` in `/v1/ui` (`ui.json`) without fragile returning-user heuristics; the step's data loads on the first paint so nothing shifts in. Replayable from Settings › About (`/welcome?replay=1`), preserving the interactive pixel shiba atop both the Welcome and About cards.

### Dialog initial focus targets inputs or the panel container, and focus rings follow keyboard modality (2026-12-06, updated 12-17)

`useModal` focuses an explicit `[data-modal-initial-focus]` / `[autofocus]` target or the first enabled text/select field, falling back to the modal container (`tabIndex={-1}`) rather than an arbitrary button, and restores focus to the trigger on close. Because WebKit and Chromium heuristics still mark `:focus-visible` on cold page/window load, window reactivation, and programmatic `.focus()` after a text input, `apps/web/src/ui/focus-modality.ts` (matching `sdk/plugin-ui/ui/1/base.js`) tracks `data-focus-modality="keyboard"` on `:root`—off until Tab or non-editing arrow/paging navigation, cleared on `pointerdown`—gating `--focus-ring`, menu focus highlights, and keyboard tooltips in `TooltipLayer`.

### Sidebar project navigation keeps stable spatial order instead of MRU reshuffling (2026-12-17)

The left project rail and Quick access sidebar (`project-order.ts`, `project-list.tsx`) order projects by pinned slots first, then unpinned projects sorted by creation/registration time (`addedAt` descending) and user drag order—never reshuffling on `lastUsedAt` when switching, inspecting, or editing projects—so icon-only rail muscle memory stays intact and dragging never silently flips between dynamic and static modes. Recency (`lastUsedAt`) remains on retrieval surfaces: Home's Recent projects, `/projects`, and the `⌘K` command menu. Navigating to a project further down a scrollable rail scrolls it into view once (`block: "nearest"`), and Quick access keeps out-of-limit projects with active `working`, `waiting`, or `unread` badges visible at the bottom without shifting earlier slots.

## Desktop and mobile

### Custom-drawn UI controls on macOS WebKit; game DOM stays untouched (2026-12-09, updated 12-10)

macOS WebKit styles unstyled form controls with native Aqua widgets (select menus, search clear buttons, number steppers) unlike Chromium/Electron. Both `apps/web/src/ui/` and `sdk/plugin-ui/` draw custom controls (`<omg-select>` uses a button + custom `popover` listbox matching `<omg-combobox>` / `<omg-menu>` without relying on Chromium-only `appearance: base-select`; search inputs hide native clear icons; number inputs hide native steppers while keeping arrow-key stepping; focus rings follow `:focus-visible` keyboard navigation only). Controls inside games belong to the game itself—matching what Safari/iOS players see—so the shell injects no CSS into games.

### Desktop shell talks to the engine strictly via `omg` and holds only OS-native capabilities (2026-12-04, updated 12-18)

The Tauri shell runs `omg open --no-browser` to obtain an authenticated loopback URL and displays it in a few hundred lines of Rust containing zero engine logic. The main Windows window hides the menu bar. There is no system tray icon: closing the window hides to the Dock on macOS and closes the shell on Windows/Linux, while quitting or closing leaves the engine running for active agents or paired phones until idle shutdown. Because the engine can still exit for idle timeout overnight while a window stays hidden or the computer sleeps, showing an existing window, refocusing it after a short cooldown, reloading (`⌘R`/`Ctrl+R`), or an on-demand `ensure_engine` request from the page probes loopback `/v1/health` and transparently restarts the engine via `omg open --no-browser`—keeping the current page in place and waking its SSE stream (`omg-engine-ready`) when the port matches, or migrating open page windows while preserving their route (`?then=...`) when the port changes. On macOS, `webViewWebContentProcessDidTerminate:` also recovers WebViews terminated under memory pressure by checking the engine and reloading (rate-limited to avoid loops). Outbound links open in the default browser. Out of 98 legacy Electron preload methods, only true desktop-only OS primitives remain in the shell: window management, native menus, folder pickers, opening a terminal, notifications/badges/window activation, zoom, clipboard file reads, and `ensure_engine` (verified same-origin with the engine via `require_page`). Initial window bounds center on the primary work area and persist in `<home>/desktop-window.json` (validated on-screen before restore), setting window background color from saved appearance before creation to prevent white flashes.

Run notifications use native OS delivery through `notify_run`—WinRT toasts on Windows (`ToastNotificationManager`) and `UNUserNotificationCenter` on macOS (`mac_notify.rs`, using existing `objc2`/`block2` with no extra crate or JS dependencies). Because `WKWebView` exposes `window.Notification` on loopback origins without a public permission delegate (and `wry` does not implement `PermissionKind::Notifications` on macOS), the macOS shell presents banners even when another project is in the foreground, activates and navigates on click via `omg-navigate`, queries/requests permission through `notification_permission`, deep-links to System Settings › Notifications via `open_notification_settings` when denied, and returns `"unsupported"` outside a `.app` bundle so unbundled dev builds never raise an Objective-C exception.

Tauri's native file-drop interceptor is disabled (`disable_drag_drop_handler`, 2026-12-09) because it swallowed all DOM drag events on macOS (breaking sidebar reorder, panel dragging, and Finder file drops into the web page).

### Tauri with system WebViews and a dedicated native child WebView for games; evaluate Tauri 3 CEF later, never Electron (2026-12-06)

Agreed with the maintainers. Because WebKit throttles un-interacted cross-origin iframes to 30 fps, desktop games render in a dedicated child WebView (`game_view.rs`) positioned over the panel (browsers continue using an `<iframe>`), matching Electron's startup and memory footprint while saving ~125 MB in download size. Upstream WebView quirks get targeted patches and upstream bug reports rather than forks, keeping the `game_view` boundary ready if Tauri 3's CEF backend matures for macOS/Linux later.

### Community games also render in the dedicated native game WebView; Tauri 3 CEF tested and deferred (2026-12-09)

Rendering community games in `game_view.rs` lifts macOS frame rates from 20–30 fps (throttled iframe) to a locked 60 fps even while the host page is busy. The child view stays transparent (rather than hidden, since WebKit pauses rendering on hidden views and causes a black flash after game loaders finish) until load completes (`omg-game-loaded`). Fullscreen uses window-level fullscreen filling the viewport (`game_fullscreen`, exiting via `Esc`, window button, or menu) because WebKit element fullscreen moves the DOM into a separate window that leaves child WebViews behind. Community views omit the local preview bridge.

Prototyping Tauri 3 CEF (#1532) fixed iframe throttling but forced Alloy window mode on macOS (breaking pointer lock entirely), raised memory from ~225 MB to ~575 MB, added 138 MB to the download, and remains alpha—deferred until Chrome-style macOS windows or Alloy pointer lock land upstream.

### macOS shell implements WebKit pointer lock, `alert`/`confirm`/`prompt`, and coalesced mouse movement (2026-12-09)

`WKWebView` delegates pointer lock and JS dialogs to `WKUIDelegate`, which `wry` leaves unimplemented (silently denying pointer lock, dropping `alert`, returning `false` from `confirm`, and `null` from `prompt`). `webkit.rs` implements these on every view's `UIDelegate` (honoring user-gesture pointer lock with `Esc` exit and native `NSAlert` dialogs). In addition, because WebKit coalesces per-frame `mousemove` events without summing coalesced deltas onto outer `movementX`/`movementY` (dropping most camera rotation under pointer lock), `webkit.rs` injects `webkit-movement.js` across macOS frames to reconstruct total delta from `pointermove.getCoalescedEvents()` until fixed upstream in `wry`/WebKit.

### Per-view capability scoping: game views get `game_tell` only, lock main-frame origin, and allow iframes and sized OAuth popups (2026-12-09)

Authorizing Tauri commands per WebView rather than per window restricts `game-*` views strictly to `game_tell` on `127.0.0.1` (`capabilities/game.json`) while `main` / `page-*` retain shell commands. Game main frames stay locked to the game's origin (opening external main-frame links in the system browser, distinguishing main frame vs subframes in `webkit.rs` just like WebView2 and legacy Electron), while embedded iframes may load any `http(s)` URL and sized `window.open` popups (used by OAuth sign-in flows) open inside the shell with `opener` preserved and `webViewDidClose:` wired so `window.close()` closes only popup windows. Standalone game windows (`game_window`, used for both community games and local project previews launched from the top-bar Play button) follow the exact same policy, sizing to the selected preview viewport and pausing the inline preview until closed.

### macOS game WebViews enable WebGPU and `requestIdleCallback`, keeping `CanvasFiltersEnabled` off (2026-12-10)

Benchmarking all 342 community games across macOS WebKit and Chromium confirmed staying on WebKit as a first-class compatibility target (matching iOS/Safari players). Embedded `WKWebView` disables `WebGPUEnabled` and `RequestIdleCallbackEnabled` by default, so both are enabled explicitly on project and community game views; `CanvasFiltersEnabled` remains Preview-stage in WebKit and caused sprite alpha bleed, 60 → 40 fps drops, and ~1 s stalls in 2D games, so it stays off.

### `omg play` defaults to Chromium with opt-in `--engine webkit` for Safari/macOS diagnostics (2026-12-10)

Defaulting `omg play` to system Chromium covers ~80% of players with zero extra download or agent token overhead; passing `--engine webkit` runs Playwright WebKit on demand when diagnosing Safari, iPhone, or macOS desktop issues and enriches the report with FPS, frame stalls, missing WebGL extensions, unsupported media types, and 2D canvas hotspots (`--record` relies on Chromium screencast CDP and is mutually exclusive with `--engine webkit`).

### Windows: `.tar.gz` archives, `/` relative paths, custom frameless title bar, and Start menu shortcut (2026-12-08)

Windows 10+ ships `System32\tar.exe`, which `install.ps1` and `omg update` invoke explicitly (Git's bundled `tar` misinterprets `C:` as a remote host). Project-relative paths always use `/` across platforms. Matching the legacy app, Windows uses a frameless window whose top bar provides drag region and custom minimize/maximize/close controls with hidden menu bar and active accelerators. Child CLI processes spawned on Windows set `windowsHide: true` unless `detached`. `install.ps1` creates the `OhMyGame` Start menu shortcut taking over the legacy app's identity, verified continuously on Windows GitHub Actions runners.

When WebView2 has focus, its keys bypass the shell's menu message loop (#1818, 2026-12-16). Each controller forwards only menu shortcuts to the same actions as a menu click. Window commands keep the originating window even if focus changes before dispatch. Game windows retain their menu bar and need no additional page permissions.

### Windows refreshes registry `PATH` asynchronously off the hot path (2026-12-10)

Because Windows processes inherit a static launch-time `PATH`, the engine warms up user/machine registry `PATH` entries asynchronously at startup and refreshes on demand (coalescing concurrent reads with a 15-second TTL, awaiting only during agent/doctor discovery or binary lookup misses so normal execution paths pay zero cost, and retaining the last good snapshot on failure). Newly installed agent CLIs or plugin tools become available without restarting the engine.

### macOS Edit › Undo/Redo asks the active page before falling back to text inputs (2026-12-09)

Custom shell menu items for Edit › Undo / Redo (`⌘Z` / `⇧⌘Z`) dispatch `omg-edit` to the page first so Canvas undoes board edits (native OS undo items would swallow `⌘Z` before the page sees it), falling back to focused text-input undo when unhandled and forwarding into focused sandboxed plugin iframes.

### Canvas undo/redo payloads are computed atomically by the engine (2026-12-09)

`canvas edit` diffs the board before and after mutation under the same lock and returns an exact inverse `restore` operation (`data.undo`: full prior nodes, added node IDs to remove, node ordering, edges, and affected tables by ID) applied verbatim without re-running `add`/`update` defaults or side effects; executing that undo returns the corresponding redo payload, shared identically across Web UI, CLI, and agents per board.

### Windows file watchers filter read-only NTFS metadata notifications (2026-12-09)

Because NTFS emits `change` events on access-time updates, preview, plugins, and canvas share a metadata check comparing file identity, byte size, and timestamps (handling clock rollbacks while preserving rename events; non-Windows platforms use native events directly).

### Windows: paths compare by its rules, agents get no session markers, Node `.cmd` shims run without cmd.exe (2026-12-16)

A Windows path from a shell may differ in case or slashes from the real one the engine keeps (`c:\…` against `C:\…`), so every "is it inside, is it the same" check goes through `core/relative.ts` (`samePath`, `isWithinPath`, `isInsidePath`), and `~` (also `~\`) through its `expandTilde`. Agents the engine starts don't inherit the markers of a Claude Code or Codex desktop session it was started from (`CLAUDECODE`, `CODEX_WINDOWS_REGISTERED_CORE`), which make them refuse to start or to run commands (#1806); `omg claude` keeps Claude Code's own refusal to nest. cmd.exe can't take an argument with a line break, so when one has one, an npm, pnpm or Yarn `.cmd` shim's script runs with Node directly; other programs still go through cross-spawn.

Names Windows can't hold (device names such as `aux.js` and `CON`, a dot or space at the end, `<>:"|?*`) are refused for files, folders and projects made through OhMyGame on every computer, because projects go to Windows through ZIPs, Git and sharing (`nameProblem`, #1820). A ZIP whose names Windows can't hold is refused only on Windows, where it would be unpacked wrongly. Person-edited JSON may start with a byte-order mark, which Windows PowerShell 5.1 writes (`parseJson`; the CLI's `--input` too). Hints print one command after another (`cd x, then omg play`), with paths quoted for the shell, because Windows PowerShell 5.1 can't read `&&`.

### Mobile devices pair over trusted LAN only; mobile authoring UI receives no further investment (2026-12-08)

`omg device pair` opens a private-LAN listener with a QR code and 5-minute 8-digit one-time code, issuing a long-lived `HttpOnly` device cookie (SHA-256 stored in the engine, rejecting bearer tokens and foreign `Host` headers against DNS rebinding, and suppressing idle engine shutdown while paired). QR game playtesting stays; future mobile experience will be a dedicated native player app rather than a phone authoring UI.

For pairing and `omg doctor`, `OMG_LAN_ADDRESS` wins. Otherwise prefer private IPv4 addresses on Wi-Fi and Ethernet, followed by unknown adapters and finally virtual adapters (#1818, 2026-12-16). Windows exposes localized adapter names and can list VMware or Hyper-V first. A VPN can own the default route, so choosing by route alone can still send a phone to a tunnel. Keep OS order within a group.

## Releasing and updating

### Ship bundled Node plus packaged JS rather than a single-file executable (2026-12-04)

All three packaging options cold-started under 0.2 s at 29–41 MB compressed. Node SEA added CommonJS bundling, `postject`, and re-signing complexity; `bun build --compile` ran production on Bun while the entire test suite runs on Node. Resolving `bin/omg` → `lib/omg/` via `realpath` lets `~/.local/bin/omg` symlinks find the bundled Node and engine directly with zero external Node dependency.

### Per-user installation that never mutates files it did not create (2026-12-04)

POSIX `install.sh` installs into `~/.local/share/omg` and symlinks `~/.local/bin` without `sudo`, prints `PATH` instructions instead of editing shell dotfiles, refuses to overwrite a foreign `omg` binary, verifies SHA-256 before unpacking, and preserves `~/.ohmygame` on `--uninstall` (user settings and sign-ins belong to the user, not the binary). `install.ps1` mirrors the exact same contract on Windows.

### Windows installer uses Tauri v2's built-in NSIS bundler with minimal hooks (2026-12-11)

Windows releases also ship `OhMyGame-<version>-win-x64-setup.exe`, produced by `scripts/setup.ts` via Tauri v2's built-in NSIS bundler and `apps/desktop/nsis/hooks.nsh` instead of a custom GUI or PE-appended installer. It installs per user into `%LOCALAPPDATA%\OhMyGame` (no UAC, compatible with silent self-updates and Authenticode signing), bundles `ohmygame-desktop.exe` alongside `bin\omg.exe`, `bin\ohmygame.cmd`, and `lib\omg\`, and uses `hooks.nsh` to stop running processes (`omg stop --no-start`), update the user `PATH` without truncating or expanding `%VAR%`, clean up any `install.ps1` copy at `%LOCALAPPDATA%\omg` (while legacy Electron migration and uninstall remain in `0.0.0-beta.5.15`), and restart either the desktop app or the engine after silent updates. `install.ps1` remains alongside it for PowerShell and CLI installs.

### Release pipeline: organization signing secrets, R2 primary mirror, GitHub Releases fallback (2026-12-07)

Reuses the organization's Apple Developer ID and `notarytool` credentials (`OMG_NOTARY_PROFILE`). Pushing a `v<version>` tag uploads artifacts to R2 `desktop/omg/v<version>/` and creates a draft GitHub Release; publishing the Release promotes that version to `latest/` on R2 (uploading archives before `.version`). `install.sh`, `install.ps1`, and `omg update` try the R2 mirror first and fall back to GitHub Releases for reliable access in mainland China (`0.0.0-beta.6` is marked `latest` on GitHub because GitHub's `latest` endpoint skips prereleases). Full runbook in [maintaining](maintaining.md).

### macOS bundles the desktop app and engine together and updates in place through the engine (2026-12-10, updated 12-17)

macOS users drag a self-contained `OhMyGame.app` (containing `Contents/MacOS/{ohmygame-desktop,omg}` and `Contents/Resources/omg/` with its Node: a Node in `Contents/MacOS` would count as the app and show in the Dock whenever a tool sets its process title, and would be the `node` of agents, whose PATH starts with `omg`'s folder) from the DMG to Applications or a writable APFS external drive, or use `install.sh` to install into `~/Applications/OhMyGame.app` (also supporting `--uninstall` and migration from `~/.local/share/omg`). The desktop shell respects `OMG_BIN` first, then the bundled `omg`, comparing the canonicalized running engine path and version on startup to avoid attaching to a different instance: because `tauri_plugin_single_instance` ensures no other `OhMyGame.app` shell is active on the same `OMG_HOME`, an idle mismatched `.app` engine is stopped automatically, while busy or non-bundle (CLI/dev) engines prompt with a one-click stop-and-launch action instead of failing silently or requiring terminal commands. On launch from a permanent location (excluding AppTranslocation and mounted DMGs), the app quietly keeps `~/.local/bin/{omg,ohmygame}` linked and repoints any existing writable OhMyGame symlinks in `/usr/local/bin` without editing shell dotfiles or prompting; when explicitly asked via **OhMyGame → Install omg Command…** or **Settings › External agents**, it links `omg` and `ohmygame` into `/usr/local/bin` (on macOS's default `/etc/paths` so terminals work immediately without touching `~/.zshrc`, requesting macOS administrator authorization only if `/usr/local/bin` is not directly writable) while leaving foreign tools untouched. **Settings › External agents** also reports live CLI `PATH` status from `mcp_clients` and provides a one-sentence copyable prompt (`omg setup` / `omg mcp`) so any outside agent (Claude Code, Codex, Cursor, Antigravity, OpenCode, etc.) can install the Skill and connect itself. Updates still go exclusively through the engine's `update` entry (R2 mirror first, GitHub Releases fallback; verifying Ed25519 minisign signature and signed version when `OMG_MAC_UPDATE_PUBKEY` is configured, plus `codesign --verify --deep --strict` before swapping), sharing one flow across the sidebar pill, **Settings › About**, Auto-update, `omg update`, and the macOS **Check for Updates…** menu item. After the engine swaps the bundle on its own volume and restarts, the macOS shell relaunches the updated `.app` from its original path.

### Self-update swaps the install directory atomically and surfaces the sidebar update pill (2026-12-10)

`omg update` downloads only when newer than `lib/omg/VERSION`, verifies SHA-256, extracts beside the install directory, and swaps via two atomic renames (leaving the existing install untouched on failure and leaving `~/.ohmygame` and projects untouched; source checkouts only report availability). Installed engines check daily (`update.changed`), optionally staging updates in the background for apply-on-exit when `update.auto` is enabled (off by default). Local web UIs show an accent dot beside Account: clicking downloads in the background (`--download` with live percentage) and turns into **Restart**, which waits for active chats, generations, and due scheduled jobs to finish, stops accepting new work, spawns the new `omg serve` with the same home, port, and idle settings, and auto-reloads open pages when the new version comes up. Staged downloads survive engine restarts for offline installation. No delta patches or built-in rollback—packages are only a few dozen MB.

### Final legacy release (`0.0.0-beta.5.15`) replaces the legacy install (2026-12-15)

Ships from `chore/beta-5-15-move-over` (tagged there, never merged into `main`) only after the new release is the latest on the mirror and GitHub, because it reads `desktop/omg/latest/` and the legacy feed has no draft step. On launch it takes the whole window, downloads and verifies the newest release, migrates, and opens it. On macOS it swaps the new `OhMyGame.app` into the legacy one's place (same bundle id, so no twin apps). On Windows it installs the NSIS package silently and, once it has exited, runs the legacy per-user uninstaller with `--keep-shortcuts` (the new installer wrote the same shortcut names); an all-users install is left in place rather than asking for admin rights. The legacy data folder is never deleted. On Linux it links to the website. The legacy update feed (`desktop/latest*.yml`) stays at this version, so every older legacy install passes through it.

### New projects go to a fixed Games folder in the home folder (2026-12-17)

Decided by the maintainers. `projects.folder` falls back to `Games` in the home folder (`~/Games` on macOS and Linux, `%USERPROFILE%\Games` on Windows), computed by the engine and given as `fallback` beside an unset value (not as the value: beta.5.15's move-over takes a missing value to mean it may bring its own folder over), so every frontend and Settings › General name the same place (the legacy move-over also falls back to it). It used to follow the newest project's parent folder, which moved with whatever a person last imported and gave no answer to "where do my games go". Settings › General still sets another folder; a package can't ship one.

### A release letter is one dialog, shown once, and deleted two releases later (2026-12-17)

Decided by the maintainers. A letter to people updating (the first one thanks beta.5 users and apologises to plugin makers) lives in one file, `apps/web/src/update-letter.tsx`, with its text in the locales. Reading it keeps `omg.letterSeen = <version>` in the engine's `ui.json`, so every window and browser on that computer counts it as read; finishing first-run setup marks it read too, so new users don't get a letter about a version they never had. It shows only on the computer's own pages, after the engine's choices are in. Release notes stay in the changelog; no remote announcement service. The beta.6 letter goes at beta.8.

## Documentation and tests

### Dev launcher manages only its own child processes (2026-12-09)

Reuses per-home engine process locks so duplicate launches keep the existing engine; the engine and Vite report bound addresses over IPC channels before the browser opens (reusing Vite's prior port so browser-cached state stays stable) and shut down cleanly when the launcher channel closes. See [the engine](engine.md#running-it).

### Rust build profiles: strip dependency debuginfo in dev, optimize size in release, fast `check-desktop`, stock `cargo` only (2026-12-08)

Keeping line tables only for workspace crates while stripping debuginfo from ~400 dependencies cuts desktop dev builds from 1.4 GB to 0.95 GB; release desktop builds use `opt-level = "s"` and `panic = "abort"` (11.3 MB → 8.8 MB); `check:desktop` uses an unoptimized debuginfo-free profile matching Windows release subsystem behavior (36 s cold build+lint, 2 s incremental vs 6 min uncached release builds on Windows CI). Build artifacts stay inside each worktree so `git worktree remove` cleans them up without cross-worktree lock contention from a shared `CARGO_TARGET_DIR`. Third-party `cargo` forks stay personal choices outside the repo.

### Keep only live, authoritative documentation (2026-12-07)

Historical plans, retrospectives, and experiments from the Next rewrite were pruned upon merge (archived at [`5aaea739`](https://github.com/WhiteTowerAI/ohmygame/tree/5aaea739)), keeping active helper scripts under `scripts/`. Keep each rule in a single document and link to it from elsewhere; put one-off run counts and benchmark logs in pull requests rather than guides.

### Test each behavior once at the layer that proves it best; engine capability changes require a CLI end-to-end test (2026-12-04)

The Rust CLI and TypeScript engine meet only in `test/cli.test.ts`. Startup latency is enforced in CI by `bun run bench`. Diagnose flaky or slow tests at the root cause rather than deleting them or adding retries.

`scripts/web-flows.ts`, a ~4,000-line Playwright click-through of the whole web UI against fakes, was removed on 2026-12-16. It never ran in CI, so it fell behind every UI change (stale at its 7th step after two weeks), and bringing 15 stale steps up to date found no product bug. Engine behavior stays covered by the test suite and `test/cli.test.ts`; how pages look is checked with `scripts/web-shots.ts`. What goes is the page-level walk through every flow; if one is wanted again, it is a short smoke set that runs in CI.

### Never author a Skill without a failing baseline first; evaluate with `claude plugin eval` (2026-12-04)

Following Superpowers, `skill-creator`, and Anthropic's Skill engineering guidance: measure a failing baseline before adding Skill instructions, since coding agents have no built-in self-improvement loop across sessions.

### Delegate permissions to each agent's native permission/sandbox mode through a unified 4-mode selector (2026-12-11, updated 12-19)

OhMyGame does not build a custom permission-rule engine on top of coding agents. Instead, every chat exposes one unified permission mode (`ask`, `accept-edits`, `auto`, `bypass`; defaulting to `auto` for new chats) via `chat_mode` / `chat.permission` that maps directly onto each agent's native approval and sandbox system (`Claude Code`: `manual` / `acceptEdits` / `auto` / `bypassPermissions`; `Codex`: `untrusted` in `ask`, `on-request` in `accept-edits` and `auto` inside `workspace-write`, and `never` with `danger-full-access` in `bypass`; `ACP`: native `modes`/`configOptions[mode]`; `Pi`: live `confirmExtension` gating). Keeping Codex on `on-request` in `auto` (rather than `never` inside `workspace-write`) lets sandboxed commands that need network/local-proxy or outside-workspace access request escalation (`item/commandExecution/requestApproval` and `item/permissions/requestApproval`, replied with turn-scoped grants in `auto` so approvals never stick) and be auto-approved centrally by `Chats.ask`; `turn/start` sends `sandboxPolicy` only when crossing `workspace-write` ↔ `danger-full-access` so user `config.toml` `[sandbox_workspace_write]` settings stay intact. Answering "always" delegates to the agent's own protocol (`updatedPermissions`, `acceptForSession`, session-scoped permission grants, `allow_always`) with a project-scoped fallback in engine-owned `<home>/permissions.json` (`chat_permissions`) so workspace files cannot self-grant approvals. OhMyGame's own MCP tools auto-bypass agent prompts because `Chats.ask` already gates `paid` and `public` catalog entries (`auto` approves `paid` while still prompting `public`; `bypass` skips all confirmations including `public`, while Plan turns never auto-approve), and MCP-based drivers (`codex`, `acp`) receive MCP tool names in plugin instructions and `@` mentions rather than `omg` CLI commands.

### Browser file uploads stream raw chunks through `/v1/uploads` sessions instead of buffering whole payloads (2026-12-18)

Desktop drags and pastes hand real disk paths directly to the engine without HTTP uploads; when browsers or phones upload files (including large videos or zipped folders up to 200 MB), `apps/web/src/engine.ts` streams fixed-size raw-byte chunks through `/v1/uploads` (`POST /v1/uploads` to open a bounded session, `PUT /v1/uploads/:id?offset=...` for sequential chunks, `POST /v1/uploads/:id/complete` to finalize into a temp file, `DELETE /v1/uploads/:id` on abort) rather than base64 JSON or single buffered POSTs. Sessions enforce per-session and aggregate byte caps and expire automatically on idle or engine shutdown.

### Native desktop menu language follows the web UI's `omg.lang` choice (2026-12-18)

The desktop shell reads the OS locale at startup for the initial native menu bar, and whenever the user switches language in the web UI (`apps/web/src/i18n.ts`), it notifies the shell (`set_menu_language`) to rebuild native macOS menu labels to match the active language (`en` / `zh-CN`).
