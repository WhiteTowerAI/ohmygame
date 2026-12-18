# Foundation

Agreed with the maintainers on 2026-12-05: how the major subsystems are structured.

## Agents

- **Three native agents behind one driver interface**: Claude Code (`claude -p` stream-json), Codex (`codex app-server`), and Pi (`pi --mode rpc`). The engine only translates and forwards—it holds no agent loop of its own (confirming the H9 experiment).
- **Pi ships bundled in the package**: people without a Claude or ChatGPT subscription can start immediately, keeping the barrier low for open-source users. The legacy app embedded Pi as a library inside the daemon; now the engine spawns Pi's CLI as a child process just like the other agents.
- **Approvals**: Pi does not prompt per tool call on its own, so OhMyGame ships a Pi extension that turns gated calls into confirmation cards in the chat (forwarded over Pi's RPC).
- **Native commands and capabilities**:
  - Pi's RPC exposes `get_commands` (extension commands, prompt templates, Skills) along with model switching, context compaction, branching, and mid-turn steering—all wired up directly.
  - Claude Code custom commands and Skills work by sending `/name`; interactive built-ins such as `/model` and `/login` are unavailable under `-p`, so the UI provides them directly.
  - Codex `/` commands belong to its terminal UI; methods exposed by `app-server` (model listing, compaction, steering, etc.) are wired individually in the UI.
  - Every driver is tested capability by capability before wiring, and the `/` menu lists only commands that genuinely work in chat.
- **How agents call OhMyGame**: Claude Code runs `omg` in Bash (guided by the bundled Skill); Codex and Pi call `omg mcp` or Bash. Calls inside a chat carry the chat id so paid and public operations route back to the chat for user confirmation.

## Subscription

- The cloud runs a model relay (like OpenRouter or Zed) so users can call models from multiple providers using their OhMyGame account and subscription quota.
- The relay exposes both OpenAI (Chat Completions, Responses) and Anthropic (Messages) wire formats: Codex speaks only the former, Claude Code only the latter, and Pi speaks both.
- The local engine runs a lightweight gateway that attaches account credentials before forwarding to the relay, so tokens never appear in agent configs or environment files. Shipped in M29 as `/gateway/v1/*` on the engine's loopback listener only: it accepts the engine's own per-boot token (`Authorization: Bearer` or `x-api-key`, already held by `omg` and agents spawned by the engine) and swaps in the relay key exchanged via `POST /api/credential` on the cloud, stored as an engine secret, refreshed once if rejected, and deleted on sign-out. `omg gateway` prints the gateway URL and available models for the signed-in account. See the [subscription research](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/subscription.zh-CN.md).
- Pi gets an "OhMyGame" provider pointing at this gateway; Codex and Claude Code point their custom base URLs at it; `omg gen` adds a quota-backed "OhMyGame" provider; `omg claude` and `omg codex` launch them from a terminal with per-run environment variables and `-c` flags without touching the user's own config files.

## Providers

- **Plugins are the package; providers are a role**: plugins handle distribution, installation, and removal; any plugin that takes an API key and exposes models appears as a provider in the UI.
- **Language-model providers are configuration, not plugins**: a base URL and a key handed to Pi's provider registry and `models.json`. Image, video, 3D, and audio APIs differ across vendors and require code, so those are plugins.
- **One "Providers" page in Settings**: matching the legacy app, a single list combining language-model providers, bundled media providers, and installed media-producing plugins. Selecting one opens its page: API key, models grouped by kind, and media plugins; if a plugin is not installed yet, entering a key installs it.
- **Custom providers**: one entry per relay or local service (name, base URL, optional key, default protocol, and local presets such as Ollama and LM Studio) with per-model usages (`language`, `image`, `video`, or unassigned) and per-model protocol overrides. Language models sync into Pi's `models.json`; image and video models register dynamic catalog entries supporting OpenAI Images, Gemini `generateContent`, OpenRouter Images/Videos, OpenAI Chat image relays, and Seedance.
- **One stored key per vendor**: entering an OpenAI key once powers both Pi chats and GPT Image generation.

## Plugins

**Plugins are another frontend of the command catalog**, on equal footing with the web UI, CLI, and agents. Plugin authors only need three concepts:

1. **Entries**: capabilities the plugin contributes to the catalog.
2. **Pages and placements**: plugin HTML files declared uniformly for a full sidebar page, a Settings section, a project panel, or a Home card. Pages appear on install, disappear on removal, and participate in sidebar customization (show, hide, reorder) alongside built-in items. Plugins that only need API keys or a few toggles need no custom Settings page—one is generated from the manifest.
3. **Used entries (`uses`)**: catalog entries (including built-in engine entries) that plugin code (`host.call`) or plugin pages call, declared in the manifest and previewed before install. Read-only entries run directly; write entries are scoped to the current project; paid and public entries prompt through the same confirmation flow as agents.

Richness comes from growing the command catalog rather than inventing bespoke plugin extension APIs: every new engine entry becomes available to both plugins and agents at once (unlike the legacy app, which had dozens of special-purpose contribution points across thirty documentation sections). For example, a usage dashboard is a Settings page calling read-only usage entries; a multi-provider router is a `provides: "image"` entry calling other generators via `host.call`; an alternative project view is a project page calling project, preview, and chat entries. Plugin pages match OhMyGame out of the box using injected theme variables plus the shared component stylesheet and custom elements.

**Security—what stays gated and what opens up**:

- **Kept**: plugins never see raw secrets (the engine substitutes `{{secret:...}}` only on requests to hosts declared for that secret); pages run in originless sandboxed iframes; spawning local binaries must be declared in `programs`; install and update previews list hosts, secrets, programs, and used entries.
- **Opened up**: pages can call any declared `uses` entry rather than only the plugin's own entries; gated entries prompt via confirmation dialogs instead of failing; project-scoped entries can read and write the active project folder directly via `node:fs` (matching `host.write` so file-path libraries work naturally).
- Process isolation (separate Node child process, read-only plugin folder, empty environment) is standard hygiene; what previously held plugins back was restricting them to touching only themselves.
- **Host allowlists bind to secrets, not general networking**: Node's permission model does not block outbound sockets anyway, so the manifest's host rules govern secret substitution. Unauthenticated requests (`host.fetch` without secrets and page assets) may reach any HTTPS URL (with install preview noting network access), while each secret declares its allowed `hosts` (`"secrets": { "apiKey": { "about": "…", "hosts": ["api.elevenlabs.io"] } }`) and is injected only on requests to those hosts. Figma and Chrome extensions work the same way; VS Code imposes no host limit.

Compared with the legacy app: a manifest of roughly a dozen fields instead of dozens of contribution points; isolated child processes that never hold secrets; sandboxed iframe panels; entries that automatically become `omg` subcommands and MCP tools across CLI, agents, and UI (model providers route through `omg gen`, and human-only actions stay hidden from agents); no hooks, custom themes, custom coding-agent loops, or custom canvas node types.

Key additions built on this foundation:

- **Icons**: `icon` in the manifest (SVG/PNG/WebP) used across panel tabs, the `+` panel menu, and the Plugins page, falling back to an initial monogram.
- **Bundled Skills**: Skills shipped inside a plugin become active for project chats while installed. Because Claude Code, Codex, and Pi all consume Skills as `/` commands, Skills are the portable way to extend agent workflows—whereas hooks and subagents differ incompatibly across vendors and are hard to sandbox.
- **Templates**: example games live in the examples repository rather than inside plugins; only engine plugins (such as Godot or Blender) bundle starter templates; there is no separate template marketplace, and the new-project dialog lists built-in and plugin templates together.
- **Distribution**: a signed GitHub-backed index with Release tarballs and a mirror for mainland China; Discover reads the index rather than listing only bundled plugins.
- **Plugin builder**: built on engine entries (`omg plugin new`, `check`, `dev`, `publish`) usable from both CLI and agents, paired with a plugin-project workspace (chat on the left, live entry runner generated from input schemas, panel preview, and publishing on the right).

## Skills

- **Top-level "Skills" item in the sidebar**, alongside Home, Projects, Community, and Plugins, matching the legacy app:
  - **Installed**: global Skills, per-project Skills, plugin-bundled Skills, and built-in Skills;
  - **Discover**: curated Skills and collections from `skills.ohmygame.ai` plus community Skills on GitHub (`publisher/name`);
  - Install globally or into a single project, delivered to each agent's expected location;
  - Save a workflow from an active chat as a Skill, and publish Skills to Discover.
- Backed purely by engine entries (`omg skill list`, `add`, `remove`, `publish`, etc.), which the UI calls exclusively.
- Every Skill's name and description cost tokens on every agent step, so descriptions stay brief while full instructions load only on demand.

## Project panels

- Matching the legacy four-zone workspace: panels can be dragged across left, center, right, and bottom zones, maximized cleanly, and receive element picks from the running game.
- Built-in panels and plugin panels share one registry on equal terms, with plugin panels displaying their plugin's icon.
- Mobile keeps a single active panel at a time.
