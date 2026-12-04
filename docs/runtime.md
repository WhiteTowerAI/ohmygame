# Runtime

```text
┌──────────── Desktop app / web renderer ─────────────┐
│  Conversation            │  Live preview / watch    │
└──────────────┬──────────────────────────────────────┘
               │ local HTTP + SSE (127.0.0.1)
┌──────────────┴──────── Local daemon ────────────────┐
│  Pi agent · playtest · Asset Canvas · plugins · MCP │
│  project workspaces · preview dev server            │
└──────────────┬──────────────────────────────────────┘
               │ Publish (static build only)
┌──────────────┴──────── OhMyGame Cloud ──────────────┐
│  immutable deployments · Community                  │
└─────────────────────────────────────────────────────┘
```

Everything except publishing runs locally. The code is the source of truth for
the HTTP API and event names; this document covers the parts that are not
obvious from it.

## Processes

`bun run dev` starts the React renderer on `http://127.0.0.1:43120` and the
Fastify daemon on `http://127.0.0.1:43110`. Vite proxies the renderer's `/api`
requests to the daemon.

`bun run dev:desktop` starts Vite and Electron. Electron starts the compiled
daemon itself on an available loopback port, waits for `/health`, and passes
the daemon address plus a random process-scoped token through the isolated
preload bridge. The preload asks the main process for them when the page
loads, and the main process answers only the renderer page in the window's
main frame, not an embedded frame or another page. The renderer has no
Node.js access.

The main desktop window starts at 1200 × 780 logical pixels, centered on the
display containing the pointer. It fits within 90% of that display's available
width and 88% of its available height, excluding system panels and the Dock.
Its usual minimum is 960 × 640; smaller displays lower the minimum to fit the
initial window. First-run setup shares this window with the home screen, so
finishing setup does not resize it. Playtest and capture windows keep their
explicit content dimensions.

On Windows and Linux, zoom accepts both forms of the key next to Backspace,
shifted or not: **Ctrl+=** and **Ctrl++** zoom in, **Ctrl+-** and **Ctrl+_** out.
The shortcut acts on the focused page, including an embedded Browser tab or the
game view in Preview and Play. **Ctrl+0** resets, and macOS keeps its native
menu shortcuts.

Bun 1.4.5 installs dependencies and executes builds, tests, and most preparation
scripts. Pinned Plugin archives are prepared with Node and store their entries
uncompressed, so their locked ZIP checksums do not depend on the zlib build;
desktop runtime preparation uses Node and its built-in environment-file loader.
Standalone daemon development and `bun run start` use Node.js 22.19+
explicitly; desktop development and packaged apps run the daemon with
Electron's embedded Node.js. Desktop packages retain the checksum-pinned
Node.js 22.19.0/npm distribution for workspace commands and MCP servers.
New workspaces still default to npm, and existing package-manager choices remain
authoritative. Remixed examples retain their npm lockfiles.

Build and test commands select Bun explicitly. `bunfig.toml` disables automatic
dotenv loading, automatic peer installation, and global Node-to-Bun substitution,
so a daemon's `node` command runs the real Node executable. Runtime preparation
loads `.env.local` while preserving values supplied by the parent process.
`bun run test:node-runtime` builds the daemon and checks startup and its
authenticated API with Node. `PI_CODING_AGENT_DIR` can isolate the desktop
agent's configuration during verification.

Electron main owns only desktop lifecycle. Projects, conversations, previews,
and events live in the daemon. Closing the last window quits the application
and gives the daemon time to stop active Pi and preview processes.

The renderer receives a small runtime event stream over SSE rather than Pi's
internal event objects. Reconnects replay recent events, and conversations are
restored from Pi's session files, so a reload does not lose or duplicate turns.
The UI reader collects incomplete JSONL records as byte chunks and decodes
each complete line once. Large inline images therefore do not cause repeated
copying and scanning of the growing record; the authoritative session stays
unchanged, including when the final record is still being appended.
When the file has grown, the reader parses only the new records. It compares
the first and last 64 KiB of what it read before to tell an append from a
rewrite, which it reads again in full. Pi only appends to a session in its
current version, so a long session no longer costs a full read for every
message sent while a turn runs.

Images in the chat, both those a person attached and those a tool returned,
show as thumbnails. Choosing one shows it whole, fitted to the window, until Esc
or a click closes it. Right-clicking a thumbnail or the larger image copies or
saves it.

The UI reader keeps only what the chat shows of each tool's output, 6,000
characters from its start and from its end, so a long session's text does not
stay in memory twice. An agent's session holds its whole transcript in memory,
images included. A Pi session nothing has used for 15 minutes is let go, and the
next message loads it from its file again, as after a restart. A coding agent's
session stays, because that would only stop its process.

Preview failures stay with their project. The desktop supervises unexpected
daemon exits and reconnects the existing renderer to a fresh service generation.
See [preview isolation and service recovery](runtime-recovery.md) for behavior,
recovery limits, and validation scenarios.
See [preview configuration and lifecycle](preview-runtime.md) for startup modes,
automatic policy, idle collection, logs, and browser storage.

## First-run setup

The home route reads the daemon's `/settings/onboarding` preference before
opening the studio. Meanwhile the window shows the sidebar and an empty main
area, which shimmers without text if the wait passes 400 ms. The daemon stores
version 1 state in `onboarding.json` under its data directory: `status` is
`pending`, `completed`, or `skipped`, and `step` is `welcome` or `connect`.
Existing version 1 records remain valid, and saved `media` or `start` steps from
earlier three-step versions migrate to `connect` on load. Atomic, serialized
writes retain the current step across restarts.

Setup has two focused screens before opening Home directly:

1. **Preferences (`welcome`)**: Offers live interface language (`简体中文` /
   `English`), theme previews (**System**, **Light**, **Dark**) and palette
   (**Neutral**, **Warm**, **High contrast**), with a quiet pixel pup on the
   card rim. The previews are the ones Settings → Appearance shows
   (`src/renderer/theme-preview.tsx`). **Continue** saves `connect` and opens
   AI setup.
2. **Connect AI (`connect`)**: Organizes AI connections as grouped lists.
   Coding agent CLIs detected on the machine sit in **Detected on this device**
   at the top, with a status line only when one is signed out, needs a check
   or is ready; **Model providers** follows, searchable at the top of its card, with connected services, popular
   cloud providers, local **Ollama** and **LM Studio** presets, expandable
   **More**, and **Custom**; uninstalled CLIs stay tucked inside a collapsed
   **Use a local coding agent** disclosure below so they remain reachable
   (**Installation guide** and **Check again**) without cluttering first run.

CLI discovery stays independent of provider loading and never enables a CLI
automatically. Selecting an installed CLI enables it and starts sign-in when
needed (via browser URL or terminal command, with in-place retry and recheck).
Rechecking installation enables the explicitly selected CLI once available;
finishing sign-in refreshes its models without requiring another selection.
When discovery fails, an alert row offers **Rescan** while keeping model
providers interactive. Advanced CLI configuration stays in **Settings → Agents**.

Connected providers show a green check; disabled connections offer **Enable**
without reopening or replacing their credentials, and clicking a connected
provider row switches back from a CLI to built-in model providers. Local
**Ollama** and **LM Studio** rows pre-fill the inline custom-provider form, and
**Custom** opens a blank inline form without stacking a modal dialog.

The step scrolls as one area. Once a model is ready, the footer shows the
**Default model** choice above **Enter studio**; it previews or switches the
conversation model for the active source (`/models?runtimes=1`, polling catalogs
that report `loadingRuntimes` while keeping ready models usable). Native CLI
defaults save `nativeReasoningLevel`; provider defaults save `reasoningLevel`.
**Enter studio** saves the chosen default, records `completed` (requiring an
enabled, visible provider language model or an enabled coding agent model,
without sending inference), and opens Home directly. Until a model is ready,
the footer holds only **Skip for now**, which records `skipped` and enters
Home so users can explore first.
Image, video, 3D, and audio providers are connected later in **Settings →
Providers**. Reopening setup from **Settings → About** shows a **Close** button
that dismisses the replay without overwriting saved state.

Settings → Providers and the setup list share one grouping. Settings doesn't
say whether a provider is built in or comes from a plugin, and lists each
provider once, in its group: **Free cloud**, **Popular providers** (OpenAI,
Anthropic, Google, DeepSeek, Meshy, Tripo), **Model gateways** (OpenRouter,
Vercel AI Gateway, Cloudflare AI Gateway, OpenCode Zen and Go, then plugins with
the `gateway` category; `isGatewayProvider` in `provider-groups.ts`), **Local
providers**, and the collapsed **More providers**. What the person has added
(every working connection, including free cloud and local services, and every
installed plugin's provider) comes first in its group, with its switch and
settings, and closed More still shows it. A plugin's provider says how it
connects (**API key**, or **No key needed**), as a built-in one does. A gateway
outside Model gateways, in More or a filtered list, has a **Gateway** label
before what it makes. The setup list keeps OpenRouter among the popular ones.
Right-clicking a connection offers **Manage**, **Enabled** and, except for
OhMyGame's free models, Codex and plugins' providers, **Delete**, which asks
what its page's delete asks and removes it from the list.

Settings → Providers also lists the coding agent CLIs, under **Agents**
ahead of every provider group, because the model picker shows them beside
providers and many people work through one. They appear under All, Language,
a matching search and, when on and not signed out, Added, which counts them.
A row has a provider's switch, the same one Agents shows, and its settings
button opens the agent's page under Agents, where the rest is set up, since
agents bring their own accounts. An agent that isn't installed has
**Installation guide** instead.

Settings → Providers leads with **Default models** once something is
connected: the chat model (chosen in Agents; the row opens them), which also
writes Canvas text, ideas, project names and plugins' answers, and one compact
row per media use that has a model to pick. Uses with no supporting provider
share one quiet line instead of their own rows. **All providers** follows with
a search box, filters (**All**, **Added** with how many, then each
capability) that turn the groups into one list, and a **Custom** button for a
custom provider. With nothing connected, that list is the whole page, headed
**Connect a provider to start**, without Added.

Each media use can also be **Off**, globally there or per project under
Canvas's **Default models**. Off is for the agent: its generation tools,
`generate_canvas_media` and `inspect_media_models` refuse that kind and tell it
to use project files, asset sources or placeholders made in code. The person's
own canvas nodes still generate. A project's own model or Off wins over the
global setting; choosing a model or automatic turns a kind back on. It is stored
as `mediaGenerationOff`, a list of uses, in the provider preferences and in a
project's settings (`isMediaGenerationOff` in `src/shared/contracts.ts`).

Vendors that now come as official plugins (Meshy, Tripo, MiniMax, Seedream and
Seedance, Doubao Speech, ElevenLabs; `src/shared/vendor-plugins.ts`) are
offered in the catalogue as that plugin: one row per plugin, with its market
name and kinds. The app ships these plugins off; **Connect** turns the plugin
on and opens its page in Plugins, where its settings take the key (or, if it
was removed, where it can be installed again). Once it is on, its provider is
listed as an added provider and the built-in row goes. A built-in connection
that is already set up stays where it is until its settings move to the
plugin, and the built-in row stays when the market can't be read or doesn't
list the plugin. Hyper3D stays built in, since its entry
holds OhMyGame's free daily allowance, so its plugin isn't offered. Every other
model service the market lists that isn't on is offered the same way, with its
market description; **Connect** opens its page to get it.

The connection step lists language providers only. Without a search, connected and
popular providers come first, and the rest, including local services, stay
under **More providers**. Clicking it reveals the remaining providers and removes
the button; the list stays expanded while searching and clearing the search.
The legacy OpenAI Codex entry is hidden unless it is
already connected, because OpenAI sign-in covers ChatGPT subscriptions.
Searching lists every match. Saved
built-in and custom connections show a check instead of offering setup again.
Disabled connections offer an enable icon without changing credentials.
Before starting or retrying setup, the renderer refreshes the provider's saved
state to avoid reopening a connection that changed since the list loaded.
Existing provider credentials and models can be edited from Settings.

Connecting, adding, or enabling a provider during setup selects its recommended
language model within the form. The recommendation mirrors Pi's per-provider
defaults for popular providers and falls back to the provider's first visible
model. The ready line names the selected model and its provider; its menu lists
only the current agent's models. Switching agents retains each model choice
without saving or reloading catalogs. **Next**, or navigating to the start step,
saves the selected model once. Navigation stays disabled during that save;
**Retry** retries a failed save without repeating authorization or enabling the
agent again. Provider listing and conversation models load independently, so a
failed or slow provider list does not block an available CLI model.

An installation with no preference but existing projects or a configured
language provider is marked completed once. Media credentials alone do not
count as language setup. A saved completion or skip remains valid if providers
are later removed. Damaged preferences are logged and reinitialized rather
than blocking project access. Project links, playtest windows, and thumbnail
renderers do not pass through the home gate.

**Settings → About → View getting started** reopens the welcome. Moving to the
connection step with **Next** saves a pending preference again. The three bottom
step indicators switch between the welcome, choosing the AI, and where to
start. Selecting the AI step also returns from its inline forms to the agent
list. Step navigation is disabled while saving. The welcome is a short launch
animation (the app mark and a dot grid) with **Get started**; it asks
nothing. Language and appearance follow the
system until changed in Settings, and reduced motion shows it still. The AI
step shows OhMyGame and the Claude Code, Codex, and OpenCode CLIs in one row,
with the chosen one's setup (OhMyGame's model providers by default) below it;
**Next** stays in view while the setup scrolls. The connection screen reuses
the daemon's provider authentication flow and custom-provider form; it does
not require an OhMyGame cloud account. The add button beside provider search
opens that form inline. Settings uses the same form in its existing dialog.
Saving or cancelling returns to the provider list without adding a persisted
setup step. Image, video, 3D, and audio connections are configured in Settings
and never change the language-model completion requirement.

After the completion or skip preference is saved, a 1.9-second localized
**Welcome, Gamer!** greeting appears on one centered line in the app's system font
and fades in and out over the studio. Its size adapts to the window. The studio loads behind
it and remains inert until the greeting ends. Failed saves stay in setup with a
retry action; ordinary launches do not replay the greeting. Reduced-motion
preferences bypass the animation, including when changed during the greeting.

## Web search

**Settings → Web Search** selects Auto, Exa, Parallel, or Custom MCP. Auto assigns
each session to Exa or Parallel and can retry with the other public provider.
An explicitly selected provider never falls back to another service.
The page shows only what applies: with search off, just the switch; the
fallback switch only for Auto; and only the keys the chosen service uses
(keys for the other service stay saved). **Save** is enabled once something
changed.

Custom MCP supports HTTP endpoints that accept `tools/list` and `tools/call`
without an MCP initialization handshake. The selected tool must declare a string
`query` property in its input schema. Search sends that query and, only when
declared as a number or integer, `numResults` or `max_results` (in that order).
The result count defaults to 8 and is clamped to the declared minimum/maximum.
Other optional properties use the server's defaults; additional required
parameters produce a compatibility error before the search is sent.

Tool discovery supports JSON and SSE responses and paginated tool lists. Its
schema is cached for five minutes for the current endpoint, tool, and bearer
token. Discovery and search share a 25-second timeout and the caller's
cancellation signal. A failed discovery is reported rather than sending guessed
arguments. The optional bearer token is used for both discovery and search.

## Agent instructions

OhMyGame adds its own instructions to the agent's in every conversation, by
kind of project (`src/daemon/agent-prompts.ts`). **Settings → Agents → Agent
instructions** shows them as a new project of each kind gets them, and keeps
the person's own instructions, which come after OhMyGame's in every project,
for OhMyGame's agent and the coding agents alike. They are told to give way
to the current request. A project's `AGENTS.md` still adds its own.

The plugin authoring contract lives in `src/daemon/project-guides.ts`. The
base prompt routes relevant requests to the read-only `project_guide` tool
(`plugins`), available in normal
and planning mode, coding-agent tool bridges and external MCP. Browser service
instructions and setup tools remain available when Web preview is disabled,
but are omitted for known native plugin project types. Other General projects
must choose the integration for their actual target.

The person's instructions are in `agent-instructions.json` in the data
directory, `{ "version": 1, "text": "…" }`, at most 8,000 characters after
trimming; blank text clears them. A file this version can't read is left as
it is: no instructions are used from it and saving new ones is refused until
it is fixed or removed. Saving restarts idle sessions, so a conversation uses
the new instructions from its next message.

**This conversation's instructions**, in the conversation menu, shows the
system prompt and tool names and descriptions recorded for OhMyGame's agent, section by
section, read from the conversation's transcript, and the workspace restore
notice each request adds while there is one. A coding agent keeps its own
instructions to itself. For a coding agent, the view assembles OhMyGame's
additional instructions from the current project, plugin and user configuration;
it is not a snapshot of its last turn. Copy includes prompt text only, not tool
schemas or every model input. Claude Code, Codex and
OpenCode get these each time their process starts; a plugin's ACP agent gets
them with a new session's first prompt and again, as a replacement, with the
first prompt of a process that continues the session.

| Route | Purpose |
| --- | --- |
| `GET /settings/agent-instructions` | The person's instructions, why they can't be used if they can't, and OhMyGame's for each kind of project |
| `PUT /settings/agent-instructions` | Save `{ custom }`; 400 over the limit, 409 while the saved file can't be read |
| `GET /projects/:p/conversations/:c/instructions` | What the conversation's agent is told |

## Network proxy

**Settings → Network** configures the application's network connection. Pi's
agent sessions and model requests run in the local daemon, so proxying only the
renderer would not cover the agent.

![Network settings with Manual selected and a saved proxy URL](assets/network-settings.webp)

- **Direct** is the default for new installations. It clears inherited
  application proxy variables. System TUN and VPN routing still apply. An
  installation that already has projects, agent settings or a setup record but
  never saved network settings keeps **Automatic**, its earlier behavior. The
  first start records the chosen mode in `network-settings.json`.
- **Manual proxy** uses one HTTP/HTTPS proxy URL for both request schemes. For
  Clash, enter its HTTP or Mixed port, such as `http://127.0.0.1:7890`.
- **Automatic** uses `HTTP_PROXY` / `HTTPS_PROXY` (including lowercase variants)
  first, then a system HTTP/HTTPS proxy detected by Electron, then a direct
  connection. Desktop development and packaged apps detect the system proxy
  only when Automatic needs it. Browser-only development uses environment
  variables.

Existing saved modes are retained. Users who previously used the default
Automatic mode without saving settings now start with Direct; select and save
Automatic to keep inheriting proxy settings.

Settings are stored in `network-settings.json` under the daemon data directory.
The panel opens with the saved proxy mode selected, or Direct when no settings
have been saved. Unsaved edits are marked. Switching to Automatic refreshes
system detection when there is no environment proxy; later bypass-list edits
reuse the detected route.
Saving or detecting a new proxy does not change active connections. When the
effective proxy URLs or bypass list change, restart the desktop app (or the
standalone daemon) to apply them. Changing an inactive proxy draft or selecting
another mode with the same effective route does not require a restart.
The desktop panel offers
**Restart now**, which stops the daemon and relaunches the app. A full restart
also refreshes existing MCP child-process environments and long-lived network
connections; changing only the fetch dispatcher would not cover them. Environment
files load before proxy initialization, with parent variables taking precedence.

The daemon fetch dispatcher, Electron sessions (including account requests and
the updater), and new tool/MCP child-process environments share the startup
policy. Tools such as Python and npm must still support the proxy variables
they inherit. `localhost`, `.localhost`, `127.0.0.1`, and IPv6 `::1` always bypass
the proxy; advanced settings add more hosts. Automatic mode also preserves
inherited `NO_PROXY` exclusions. Proxy credentials supplied through environment
variables stay in the host processes and are removed from settings/diagnostics
returned to the renderer.

**Test connection** tests the current form, including unsaved settings, through
an isolated connection. It makes a bounded HTTPS HEAD request to
`https://api.openai.com/v1/models` without model credentials or redirects. An
HTTP response, including 401 or 403, confirms transport reachability, not model
access or successful inference. Results show elapsed time, with the tested
connection and HTTP status in a tooltip. The test neither saves the draft nor
changes the global dispatcher or the next-startup configuration. Automatic tests
refresh system detection only for the test when no environment proxy is set.
**Detect system proxy** is available for saved Automatic settings without an
environment proxy. It asks Electron over private child-process IPC and leaves
the active connection unchanged.

This first version accepts HTTP/HTTPS proxies. Manual SOCKS proxies, proxy
authentication fields, and `ALL_PROXY` are not supported. System detection
selects the first supported route for `https://api.openai.com` at startup; it
does not reproduce PAC rules for each destination or retry a PAC fallback list.
Use a fixed HTTP/Mixed proxy or TUN when destination-specific PAC rules are
required. Model **Base URL** fields describe API service/relay endpoints and
must not contain a Clash forward-proxy address.

## Trust boundary

Pi runs in trusted-local mode. The workspace is Pi's working directory, but
`cwd` is not an operating-system security boundary, and enabled Pi tools run
without an OhMyGame approval prompt. Provider credentials stay in the daemon
and are never written to workspaces or returned to the renderer.

The desktop app writes the daemon's access token to the daemon's stdin, not
to its environment, which other processes of the same user can read. For the
same reason the desktop app never puts the token on a command line: the
renderer receives it over IPC rather than as a process argument. A daemon
started on its own may be given the token in `OHMYGAME_DAEMON_TOKEN`; it
removes the variable at startup, though the original environment may still
be visible in process listings. Either way no process the daemon starts
inherits the token: preview servers, dependency installs, publish builds, the
Agent's shell, stdio MCP servers, and Git. Project processes also run without
the daemon's other settings (`OHMYGAME_*`, `DAEMON_HOST`, `DAEMON_PORT`).

## Agent game use

General Game projects open on Canvas with the conversation pane expanded, as
engine-independent workspaces with Code, Design, Canvas, Assets and Web preview.
The conversation pane can still be collapsed manually; see the
[workspace example](assets/general-game-conversation.png).
The bundled Game Studio plugin provides game production,
architecture, and verification Skills for General Game and Godot projects. Web Game keeps its independent Web Game Studio plugin and
existing creation instructions. Plugins are enabled by default; a saved disabled
setting is respected when creating a project or agent session. Compatible
Skills are listed for the agent, which reads the relevant ones for its task.

General Game's **Web preview** switch in **Project settings** is on for newly
created projects. Existing projects retain their saved switch; projects without
the setting remain off. Adding a dev script does not override an explicit opt-out.
The switch is available from Canvas, Code and Preview, and exposes Preview,
Play, and the available Web `game_use` tool. It can be enabled before browser
output exists; automatic preview starts when its
configured script, static HTML, or custom command becomes runnable. Disabling it stops the preview server and returns
the workspace to Code if Preview was selected. The switch survives reload and
duplication. Native Electron, Tauri and Godot scripts are not treated as Web
servers. Web Game keeps its existing preview behavior.

With the switch off, a General Game project opens without the Game panel, and
the **+** menu and the command menu still list it. Added there, it stays for that project
until the project is opened again, and says the preview is off, with a button
to **Project settings**. A plugin type whose game runs outside OhMyGame
(`preview: "native"`) has no Game panel to add.

Web publishing is independent of the switch: it validates a static `index.html`
or the configured build's static output. Native engines use their own tools or
Connections; General Game does not install an engine or initialize a Web wrapper.

The desktop **Play** button opens one human-controlled game window per project.
Repeated clicks focus it without reloading. Preview and Play move the same
WebContentsView between the editor and the native player window, preserving the
document, route, in-memory state, localStorage, and IndexedDB. Closing Play
returns the view to Preview. The editor shows the last project cover with a
**Return to game** action while the player is open. Opening or returning to the
player does not restart a ready or in-flight development server.

The game view receives no editor preload or daemon credentials. Browser-only
development uses a Preview iframe and a separate named popup; switching between
them reloads the game, and saved progress depends on the game's storage. Reload
targets the active human game. A restarted server reloads it at the current
route. The preview origin is retained across restarts when its saved port is
available. Human play and agent tests share the development server and source,
so code changes can hot-update both. See [preview lifecycle](preview-runtime.md)
for storage, diagnostics, and window details.

The desktop runtime exposes game interaction and verification as the Pi custom
tool `game_use`. This is an OhMyGame core capability rather than a Plugin:

1. The current Web adapter starts or reuses the project's local Preview and
   accepts only a path, query, or hash on that Preview origin.
2. A private child-process IPC channel forwards typed requests from the daemon
   to Electron main. It is not part of the renderer API.
3. Electron main owns hidden, per-playtest `BrowserWindow` sessions using the
   bundled Chromium runtime.
4. The custom tool returns bounded DOM, canvas, console, failed-request, and
   optional game-state data. Captures are scaled from device pixels to the
   page's CSS pixels, keeping their aspect ratio so image pixels match input
   coordinates, and returned to the model as JPEG image content. Every later
   request resends them, so they stay small.

The tool supports `open`, `inspect`, `act`, `capture`, and `close`. Runtime
adapters receive a typed open target; the Web adapter uses a Preview URL while
other adapters can use their project or process identity. Actions
cover semantic or coordinate clicks, text input, instant or held key presses,
touch, bounded waits, viewport resizing, and the optional game bridge below.
Calls are sequential, abort with the Agent turn, and time out after 30 seconds.
Sessions are destroyed when explicitly closed, when the daemon or Electron app
shuts down, or after an open failure. At most four sessions may remain open at
once, which bounds hidden-window resource use if an Agent misses cleanup.

`actTogether` plays several open sessions as players of one multiplayer game.
It takes two to four `players`, each a session and its 1 to 20 actions, and
starts every player's actions at once, so held keys overlap; one call is still
one sequential tool call. `samples`, up to five increasing times from 0 to
10,000 ms after the start, read every session's game state from the bridge's
`snapshot` at the same moment while the players act, and are refused when no
session has a `snapshot`. The first player whose action fails stops the
others, releasing any key they hold, and the error names that player and
says when each player ended. The result has every player's state in the
request's order and `timing`: the milliseconds each player's actions took and
the whole run, so overlapping players show they acted at once. Plugin runtimes and
plugins playing a project's game do not offer it.

The Preview toolbar can reveal the same isolated windows in a watch mode. These
are independent, movable, resizable native windows with the normal macOS title
bar and traffic-light controls. Showing them initially does not take focus, but
they accept normal window interaction after the user clicks them. They do not
stay above unrelated applications. This does not reuse the user Preview or
mirror screenshots: the user sees the exact Chromium surface receiving Agent
input. Closing the watch surface hides it without terminating the playtest
session.

Playtest windows use an isolated partition with sandboxing, context isolation,
and Node integration disabled. Main-frame navigation stays on the original
Preview origin, popups and downloads are blocked, and permissions are denied
except pointer and keyboard lock for game input. Only loopback HTTP Preview
URLs are accepted. This capability is available only when the daemon is owned
by the Electron process; browser-only daemon development does not register the
tool.

`game_use` can also [record a session](preview-runtime.md#recording-a-game) to
the project's media when the person asks for a video of the game.

This is deliberately a game-use runtime, not unrestricted Browser Use or
desktop Computer Use. It provides the smallest stable surface needed for
repeatable gameplay and visual checks without adding Playwright, Puppeteer, or
a system Chrome dependency to generated games.

### Runtime adapter boundary

`game_use` is backed by a typed runtime adapter. The adapter advertises its
runtime, supported project types, input methods, observations, deterministic
operations, the operations it supports, and whether it can be shown in watch
mode. The daemon registers the tool only when the current project's type is
included in those capabilities and, for General Game, its Web preview switch
is enabled, or when the project's plugin type brings a runtime of its own
(below).

The shipped adapter is `web` for `web-game` (a static game, such as a
story from an earlier version, opens its own page through the preview) and configured Web previews in `general` projects
and uses Electron's bundled Chromium. Godot and Unity projects do not receive this tool yet. Their
runtime bridges can come as [plugin game runtimes](#plugin-game-runtimes),
for launch or attach, input, screenshots, state and shutdown. An editor MCP connection alone is not a runtime adapter and
must not be presented as gameplay verification.

### Plugin game runtimes

A plugin's `native` project type that declares
[`gameUse`](plugins.md#routes) gets `game_use` through its plugin
(`src/daemon/plugin-game-runtime.ts`). The daemon makes one runtime per
project, shared by its conversations, from the type the version pinned in
`ohmygame.json` declares, while the plugin is on and allowed there. It makes
the runtime again, closing its sessions, when the project moves to another
version or that declaration changes. The tool then offers only
the operations and input the type declares, with clicks at a point, no
bridge and no `path`; each call checks again that the project's version
still declares it. `captureFrame` runs the game again from its start and
captures frame N. The result says `source: "fresh-run"` and the frame the
plugin kept, which may be later than asked while the game loads. Two runs
are not promised to match.

- **Sessions.** The agent sees ids the daemon gives, never the plugin's own.
  Each is tied to the host process that opened it: once that host stops, the
  session ends without asking the new host about it. While one is open, the
  host doesn't stop for being idle. A session unused for 10 minutes closes,
  at most four are open per project, and one's requests run in order. An
  open given up on still waits for the plugin, then closes what it opened;
  closing a session that already ended succeeds.
  As with the web runtime, a conversation reaches only the sessions it opened
  and closes them when its run ends.
- **Images.** For each capture the daemon makes a temporary folder and names
  the file the plugin writes. It reads that file without following a link:
  a regular file of at most 32 MiB, PNG or JPEG of at most 8192² pixels. It
  scales the image to fit 1568 pixels and sends it on as JPEG, with the
  source size when it was scaled down and the web runtime's blank check. The
  folder is removed whatever happens. Native code is trusted, so these checks
  catch mistakes, not a plugin set on harm.

Plugins with the `game` capability play the same game from their native code
(`context.game`, see [native code](plugins.md#native-code)).

### Optional game bridge

Games with random, timed, or deeply nested states may expose a serializable,
test-only bridge while the `ohmygamePlaytest` query parameter is present:

```ts
declare global {
  interface Window {
    __OHMYGAME_PLAYTEST__?: {
      snapshot?: () => unknown | Promise<unknown>;
      reset?: () => void | Promise<void>;
      setSeed?: (seed: number) => void | Promise<void>;
      step?: (milliseconds: number) => void | Promise<void>;
    };
  }
}

export {};
```

`snapshot()` should return compact JSON-serializable simulation state, not
renderer objects or credentials. The other methods should perform one named,
deterministic operation and may be asynchronous. The driver advertises only
methods that exist. Games must remain fully playable without this bridge, and
playtests should still use real input and screenshots to verify what a player
sees. Capture analysis reports opacity and luminance variance as a blank-frame
warning; it is a heuristic rather than a semantic visual assertion.

## Persistence

Each project lives under the daemon data directory:

```text
projects/<project-id>/
├── project.json   this computer's record: id, folder, latest publication, when
│                  it changed, the type as the app last read it, and for a
│                  project from elsewhere its origin and first run
├── preview-origin.json stable local preview port
├── checkpoints/   snapshots of the workspace, one bare Git repository
├── workspace/     the project files (or an existing folder in the desktop app)
└── session/       Pi session files, one per conversation
```

OhMyGame's own files in the workspace are in `.ohmygame/`:

```text
.ohmygame/
├── .gitignore        leaves local/ and build/ out of the project's repository
├── assets.json       one record per asset under the ID the canvas uses: name,
│                     path, prompt, preview, origin, source and 3D model facts
├── asset-previews/   preview images of generated assets
├── jobs/             generation history, one file per job: every success and
│                     the newest 80 failures; not in snapshots or archives
├── media/            media OhMyGame generated (generated/) or copied in from
│                     elsewhere (imported/) for the game to use
├── cover.webp        uploaded cover, retained while automatic mode is enabled
├── cover-frozen.webp frozen automatic cover
├── cover-state.json  explicit cover mode, including when no cover exists
├── logo.webp         uploaded logo, shown in the sidebar instead of the icon
├── settings.json     the name, run and preview settings, appearance and media
│                     model defaults: the project's record of them
├── build/            what plugins build, such as a Godot web build
└── local/            this computer's files: the last automatic cover
                      (cover-auto.webp), agent attachments, images sent in
                      conversations (references/)
```

No build takes `.ohmygame/`, so nothing in `media/` ships until the game takes
a copy into its own files, as the agent's instructions ask. Generated media is
named after its prompt, such as `red-dragon-sprite.png`.

The project's type is in `ohmygame.json` at the folder's root, beside
`.ohmygame/`; see [plugins](plugins.md#files). It names a plugin's type, or
`general` for the app's General projects, Web games and
Asset Canvases, which `settings.json` tells apart with `kind` (`web-game` or
`asset-canvas`). `kind` also names the types the file can't: a plugin's
workspace (`plugin`) and a Godot project from before Godot was a plugin
(`godot-game`). A new project of the app's own types gets the file when it
is created, a plugin's type when its plugin starts the folder, and an older
project when it loads. The app reads the type from the folder when a project
loads: an edit there is what the next start shows, and `project.json` keeps
the type only for a folder without the file, or one that isn't there. A
plugin's type previews as `project.json` last recorded it until the app reads
the version the file pins. Opening a folder whose file names a type as
another type is refused, and the new-project dialog starts on the folder's
type (`POST /projects/folder-type`).

OhMyGame no longer has an Interactive Story type: a story is a web game. A
folder whose `ohmygame.json` names `interactive-story` loads as one: the file
is rewritten to name `general` and `settings.json` gets `kind: "web-game"`
(left alone when it can't be read), and `project.json` follows. An archive
naming the type imports as a web game. Opening an old local Story copies media
its graph still names by Library ID from the old `<data>/library/` into
`assets/library/` and updates the graph.
If a referenced asset is missing, restore it or correct the graph and reopen
the project. A Story without its own page still needs a web entry point.
A web story keeps its own page and
`story/` runtime, so it plays and publishes as any static web game. Publishing a static folder includes unused media and
editor drafts under the ordinary web build rules. Review the publishing
contents and keep private files outside the publish folder.

The old project's `AGENTS.md` and `README.md` described the Story editor and its tools: in a web
story (`graph.json`, `index.html` and `story/`), each one OhMyGame wrote and
no one changed is replaced with the Interactive Story template's, and an
`AGENTS.md` changed since gains a note that the editor is gone
(`src/daemon/story-guides.ts`).

Everything but `local/` and `build/` goes with the project into snapshots,
exports and its repository, except that snapshots leave out the settings,
cover and logo, so undoing a turn keeps them. `settings.json` is where the
project's name and settings are: a start reads them from it, so an edit there,
such as from Git, is what the next start shows. `project.json` holds them
(`settings`) only while the folder can't take them: a new folder that is
still empty, until its type or example fills it or something changes, or one
that isn't there. A folder that isn't there shows by its folder name, and a
`settings.json` that can't be read is never written over; until either is
back, the project's settings can't change. A folder opened as a project
again gets back its name and settings from it; a name typed when opening it
wins. A `project.json` from before (`version: 1`) held
them and the type itself; they move to the folder when it loads. A project from an older OhMyGame keeps asset
records, previews and attachments in `.data/`, its caches straight in
`.ohmygame/`, and its covers and logo beside `project.json`; they move when
the project loads, is imported, or a snapshot from before comes back. What is
already in place is never replaced.

Settings → General → **Project location** sets the folder new projects are
made in when the dialog doesn't choose one: each gets a new subfolder named
after it (`Name`, then `Name 2`, …), used as an existing folder is. Unset, new
projects live in `projects/<project-id>/workspace/`. The choice is in
`project-location.json` in the data directory; `GET`/`PUT
/settings/project-location` read and change it, and a folder that isn't an
absolute, existing directory, is the filesystem root, or overlaps the projects
storage is refused.

Removing a project never deletes an existing folder used as its workspace.
Choosing a folder that is already a project's workspace when creating a project
opens that project instead; a folder inside another workspace can hold a
project of its own.

New projects created without an explicit name can be named once from their first
meaningful chat request, using the conversation's selected language model and
the request's language. A coding agent's model names it in a
[sealed turn](coding-agents.md#sealed-turns); one whose agent can't run sealed
(a plugin's without a `sealed` launch) names with the
[default language model](custom-models.md#global-and-project-defaults)
instead; with none, the project keeps its name. A
name the model wraps in a Markdown code fence still counts. This separate background request has a 45-second limit
and never blocks the agent turn. Greetings, attachment-only messages and failed
naming requests leave the project eligible for a later message. Manual names,
duplicates and legacy projects are preserved; a delayed AI result cannot replace
a manual rename. The optional `nameSource` field in `project.json` records
`default`, `ai` or `manual`; an absent field is treated as legacy data.
Project lists receive names from the project activity stream, even after a
short turn finishes. `/projects/activity` returns `{ activity, names }`, and
`/projects/activity/events` streams the same snapshot as an `activity` SSE event
whenever it changes; `names` contains only each project's `id`, `name` and
optional `nameSource`. New connections receive the current snapshot. Changes to
agent activity or the project list prompt one shared snapshot for all listening
windows, including when a turn starts cancelling. Stopping the daemon ends this and the other SSE streams
first, so an open Projects page does not hold shutdown open.

## Project navigation

Inside a project the sidebar becomes a rail: the logo (Home), the person's
projects as covers, the list's options, **New project** (the new game dialog), Search, the
desktop update and the account. The open project is marked; hovering a project
lists its conversations, newest first, and the open project's list ends with
**New conversation**. Right-clicking another project opens its card's menu;
right-clicking the open one opens its title bar menu. The title bar's toggle
beside the window controls, or ⌘B / Ctrl+B outside a text field, hides the
rail; the choice is kept. There are
no Back and Forward buttons: ⌘[ and ⌘] (Ctrl+[ and Ctrl+] elsewhere) go back
and forward outside a text field. On
Windows the app draws the window's controls itself (`desktop-window-frame.tsx`):
Minimize, Maximize or Restore, and Close in the app's colours over the page's
top right corner. The controls remain available when Community asks to unpublish
a game or the application shows its error page.

The title bar is a 42px row of its own (`project-frame.tsx`): the rail's
toggle and the project's name at its start, the project's actions at its end.
Above the rail it holds the macOS window controls, centred on its middle;
elsewhere the rail's logo sits there, and on Windows the window's buttons are
as tall as it. Under it each area of panels is a card on the window's canvas
(`panel-layout.tsx`), 8px apart, raised by a ring and a soft shadow, with its
own strip of tabs; the chat's tab reads its conversation's title. With the rail
hidden the cards keep the same gap from the window's left edge.
The title bar holds the project's name as its menu (**Project settings**,
**Plugins**, **Open folder** in the desktop app, **Export project**, the
plugins' own commands, and **Remove from OhMyGame**, which asks first, then
goes Home once the daemon has removed it), a recording under way, which
stops it, **Play** (an icon, named in its tooltip, so the row leaves room
for the Windows window buttons) while the Game panel isn't on screen, which shows it, and the
**Publish** menu, which an asset
canvas does not have and Godot and plugin projects show disabled. Publish sends the game to the
OhMyGame community or exports the web build: the publish artifact as a ZIP
without the upload size limit, to host elsewhere. Leaving through the rail or
the project's menu, and either export, saves the open design first.

Actions for the whole project stay in the title bar and its menu; a panel's
toolbar holds only what acts on that panel, and no action repeats across panels.
The Game panel's toolbar keeps element picking and reload in view;
tuning, recording, opening in the browser, restarting the preview service,
the logs and device sizes wait in its more menu.

An area's tabs keep their labels and stay as wide whether open or not, so
opening one moves none; a tab's close button shows over its end on hover. They
take up to 60% of the strip and scroll past it, fading at the edges they scroll
past, with ▾ listing them all; a tab dragged near an edge scrolls them. A
panel's toolbar takes the rest and keeps to one row (`panel-tools.tsx`): its
tools fold into its more menu one at a time, lowest priority first: Design's
read, edit and split choices; Game's element picking, **AI playtest** and then
reload; a plugin panel's buttons from the last. A segmented
control folds as choices to pick from, and a panel without a more menu of its
own gets one. Each tool comes back once the area has the room it lacked.

**Project settings** (`src/renderer/project-settings.tsx`) has a **General** tab
for every project's name and appearance. Web games and General projects add
**Preview**. The tabs stay mounted, so an unsaved Preview form survives moving
between them, and the dialog stays open while a tab saves. The Plugin Builder
has its own top bar and no project settings.

The rail's Back, and the return button of a project's error page, go back to the
page the project was opened from. The
destination survives conversation/view changes and refreshes in the same tab; a
project link opened without an entry page returns to Projects. The Projects URL
preserves its type filter, search (`q`), and name sorting (`sort=name`) when
returning or refreshing.

Pages outside a project share one sidebar: the brand with a Search icon at
its end, Home, Projects, Community, Skills, Plugins, **Quick access**, and the
account. Collapsed, Search heads the icons. Skills lists the
Skills installed for every project and for each project, and those plugins
bring ([skills.md](skills.md#the-skills-page)). A link to the Library
page, which was removed, opens Home.

### Assets and their sources

A project's **Assets** panel lists its media: what it generated, what was
uploaded or recorded, and what was added from elsewhere. Each
[asset source](plugins.md#asset-sources) of a plugin on in the project gets a tab
beside **This project** (`src/renderer/asset-source-browser.tsx`), searched
with the panel's search box. Nothing from a source is downloaded until the
person adds it; then it is copied into the project's
`.ohmygame/media/imported/`, with a line for its author, license and link in
the workspace's `CREDITS.md`, made when missing. Adding it to the same project
again finds the file it added, recorded in `.ohmygame/assets.json`, while
it is there.
Browsing a source by kind, without search words, is kept while the app runs
(the twenty used last, with the pages loaded and where the panel was
scrolled), for the `cacheSeconds` its manifest gives or ten minutes, so coming
back to its tab doesn't ask the plugin again. A search with words always asks;
**Refresh** asks anew, and a source whose plugin goes off is forgotten. A
picture of at most 128 × 128 pixels shows whole with each pixel kept square,
as pixel art is meant to look.

A video in the panel opens with a [trimmer](video-trimming.md); the kept part
is saved as a new video beside it. A game recording goes to the media of the
project it was recorded in. The canvas's **From assets** and the other media
pickers list the project's media; their project filter reaches other
projects', and picking one copies it in.

Agents read sources with `asset_search` (`src/daemon/asset-search.ts`),
in OhMyGame's conversations, planning included, and through
[external MCP](external-agents.md), offered only while a turned-on plugin has
a source. Without `source` it lists the sources with their collections; with
`source` it runs that source's `search`.
A source's results reach the agent without carried pictures or sounds, marked
as third-party text to treat as data, with a reminder to check licenses and
credit authors. An answer is reused for the source's `cacheSeconds` or ten
minutes, and one conversation may ask a source ten times a minute, so an agent
can't spend a site's request limit.

`asset_use` adds one to the project's `.ohmygame/media/imported/`, as the
panel does: a result asset_search showed in the same conversation, only after
the person allows it there. An agent outside OhMyGame has no conversation to
ask in, so it doesn't get `asset_use`. A file whose result carries an author
or license gets its line in `CREDITS.md`. Game agents' instructions ask them to look here before
generating media, and to generate what no source has.

An image sent in a conversation, pasted or attached, is a reference, not part
of the game: it is kept on this computer in `.ohmygame/local/references/`,
which no build, export or repository takes. The asset panel lists it as a
reference, and Code shows that folder, alone of `local/`, to rename or delete
it. Sending the same image again keeps one copy. The agent copies one into the
game's own files when asked to use it; `asset_use` and the canvas take a
copy of their own in the project's media. Images sent before this stay where
they were copied.

Media live in their projects. Earlier versions also kept every file in a
shared Library, `<data>/library/`; nothing reads it now except opening an old
Story, above, and it is left on disk as it was.

Quick access and the rail show the same list (`src/renderer/sidebar-projects.ts`,
saved in browser storage). Its order is the person's: editing a project doesn't
move it, a new project starts at the top, and dragging a project, or Alt with
the up and down arrows, reorders it. The list's options set how many show (5,
8, 12 or all; 8 by default), and the list scrolls when it outgrows the column.
A project opened from past that count shows after the others until it is
closed, or dragged into place. Right-clicking a project there opens its card's
menu; Home and Projects read the list again after a change made from it
(`PROJECTS_CHANGED_EVENT`). Home's **Recent projects** stays sorted by last
edit.

The account's menu opens Settings (also **⌘,** or **Ctrl+,**), Account and About;
signed out, it leads with **Sign in**.

Search, in the sidebar and the project rail, opens the command menu (also
**⌘K** or **Ctrl+K** anywhere; `src/renderer/command-menu.tsx`). Typing filters
it; the arrows move and Enter runs. It lists, under headings: what the page in
view adds (a project's panels and layout presets), the app's pages and **New
project** (also **⌘N** or **Ctrl+N**, which opens the new game dialog), every
project, most recently edited first, the Settings sections, and switching
between dark and light. Leaving an open project from the menu or a shortcut
saves its design first, as the rail does. While a dialog is open, the menu and
these shortcuts wait for it to close. A desktop update that needs you is a
blue pill at the account's end: a dot that opens to **Update** or **Restart** on
hover, filling with the download's progress in between, and a warning that
leads to About when the update failed. Collapsed, it sits above the account.
The sidebar collapses to icons, each naming itself in a
tooltip on hover or focus. As everywhere in the app, the first tooltip waits a
moment and the next ones show at once while the pointer moves along the icons.
Its edge drags between
200 and 360px (double-click restores 232px); both stay across pages and
restarts. Settings is a page of its own, without the sidebar: one sheet over
the window, **Back to app** (to the page it was opened from) above its sections,
and the sections beside the content in four groups: General, Appearance, and desktop Notifications; AI (Agents, Providers, Web
Search); Connections (MCP Server, Network); and Account and About. Billing is
hidden until it ships; `#/settings/billing` still opens it.
`#/settings` opens General. General's choices stay on this computer
(`src/renderer/general-preferences.ts`): where the app opens (Home, or the
project open when it last closed), whether Enter or ⌘/Ctrl+Enter sends, a
browser notification and an optional sound when an agent finishes while the
window is in the background, and, in the desktop app, keeping the computer awake while an agent
works and updating by itself (off by default: a found release then downloads
in the background and installs on quit), with the project location. Each agent, OhMyGame's own included, has its own
page at `#/settings/agents/<id>`, and Back returns to the list. Appearance
also sets the grey palette (Neutral, Warm, High contrast) and a serif chat
font; both are stored in the renderer and applied as `data-palette` and
`data-chat-font` on the root before the first render. The palette reaches every
screen: the older colour variables at the top of `styles.css` point at the
design tokens in `ui/tokens.css`. In the desktop app, Appearance also sets the
window's zoom. It is the same zoom as View › Zoom In and Zoom Out,
so a zoom set either way is kept and set again at launch.

Home leads with **New project**; **Recent projects** follows for people with
projects: one row of project cards, latest first, on the same grid as
**Start from a Template** below (four across, five on a wide page, three and
two as it narrows), with each card's type shown only when the row holds more
than one type, so a single project sits at the row's start; with two or more, **All
projects** sits beside the heading. **New project** shows a card per
project type, plugin types included: the type's icon, name and line on the
left, and its picture filling the right, cut off by the card's edges and
dissolving in from its left edge in fine grain, so the words stay on the
card's own surface in light and dark. The app's types have their
own pictures (`src/renderer/project-type-images.ts`); a plugin's type shows
its `cover` ([plugins](plugins.md)), or the picture for plugin types. The
icon is the plugin's own, or the plug when it has none. Beside its heading, a
help mark says plugins can add more types, without leaving Home, and
**+** (or **⌘N**) skips the choice.
With no projects yet, Home opens on a heading over the type cards instead,
which holds those two actions.
**Start from a Template** follows with playable examples. The app ships their catalog and covers.
Play downloads a static build when the example has one. Remix downloads the
editable project. An example that plays from its own files shares a download
between the two actions. The daemon verifies and caches each download by
example revision under its data directory, so downloaded examples can be played
or remixed offline. When the bundled catalog switches revisions, the daemon
removes older revision caches in the background at startup. Remixed projects
keep their own workspace copies.
**Popular in Community** ends Home, as a feed ends: two rows of Community's
cards, the week's most played first and then the most played ever, with **Go
to Community** beside the heading. It reads Community's list (and its cache),
and shows nothing while offline or when there are no games. A list read in the
last minute, on Home or Community, shows without being read again. A game
opened here returns to Home: its back button says **Home**, and the sidebar
keeps Home selected.

![New project dialog showing Web Game and the available project types](assets/new-project-dialog.webp)

Every project starts from the new game dialog (`src/renderer/new-game.tsx`),
which a type card, the rail's **New project**, the command menu and **⌘N** all
open. It grows out of the card it was opened from (it only fades with reduced
motion), shows the type's picture, name and description, and switches type in
place without losing the text typed. The dialog remembers the last type selected in its switcher. When opened over a project,
it saves the current design when the person confirms creation or opens an existing project.
If saving fails, the person stays in the current project.
Sending its prompt creates the project at
once, with the prompt as its first message: the type comes from the dialog,
the plugins from the prompt box, the name from the prompt, and the folder from
Settings → General → Project location. With no model connected, a row in the
box leads to Settings → Providers and sending waits. The new-project dialog (name, type and folder) opens only when
something needs the person: a chosen type that is no longer available, plugins
that fail to load, or creating failing or being cancelled. The dialog waits
while it is made. **Blank project** creates an empty project of the selected
type right away, with the default name and folder, and opens it (any error
stays in the dialog without opening a second one; the name can change later). **Choose project** (desktop app) picks an existing folder,
opening its project if it already has one; both sit at the dialog's foot. The
dialog offers every project type, narrowed to those the prompt's plugins
support. The type switcher adds the enabled plugins that set up their own
projects, such as TapTap Maker. In
the prompt box, a plugin menu chooses any number of plugins to
start with, from the enabled plugins that start projects (Web Game Studio,
Game Studio, Godot and the engine and mini-game plugins); their
mentions lead the first message in the order chosen. Beside the box's **+**,
**Random idea** fills it with one short idea for the type, which can be edited
before sending: the daemon's `POST /ideas/game` asks the chosen model, or the
default language model when it can't answer outside a conversation, in the app's language
and away from the idea showing; with no such model, or when the call fails, it
picks one of the type's own ideas. The former studio pages are gone; their
links (`#/web-game`, `#/interactive-story`, `#/godot`, `#/asset-canvas`,
`#/general`) open Home.

Projects lists every project as covers or as a list (name, type and when it
was edited); the layout choice stays in that browser. Search, the type filter
and sorting share the page's first row (the sidebar names the page), and **New project** opens a menu: **New
project** (the new-project dialog: name, type and folder), **Import folder** (desktop app) and
**Import ZIP**; a folder or ZIP file dragged onto the page does the same as
**Import folder** or **Import ZIP**. Cards and rows share one menu, from **…** or a
right-click: open, rename, duplicate, open in folder (desktop app), export and
delete, which asks first in a dialog.

In the desktop app, the project card menu's **Open folder** action opens the
project's workspace in the system file manager, including projects using an
existing folder. It is available in recent projects and the Projects list.
See the [project menu example](assets/project-card-menu.png).
The desktop file opener resolves `.` through `/projects/:projectId/files/location`
to open the workspace root; file reads and writes still require a file path.

## Browser panel

In the desktop app, every project offers **Browser** in a panel area's **+**
menu. It starts closed. The panel has its own tabs, back/forward and reload
controls, an address/search box, and an action to open the current page in the
system browser. Bare host names open over HTTPS; localhost opens over HTTP;
other text searches with the selected engine (Bing initially). A page that
doesn't load says why in plain words (offline, site not found, refused, too
slow, insecure), keeps the error name beside it, and offers **Try again** and
opening it in the system browser. In agent
conversations, hover or focus a web link to reveal the action that opens it in
a new Browser tab. Clicking the link itself opens the system browser.

![Browser panel showing a web page](assets/browser-panel.png)

New tabs show editable shared shortcuts, shortcuts from active plugins and
this project's most visited pages. Edit mode lets you reorder personal
shortcuts, and you can remove a most-visited page individually. The search
engine and up to 24 personal shortcuts are shared across projects. You can
hide shortcuts contributed by plugins and restore them from the hidden list
on the new-tab page. Each project keeps up to 20 tabs and the 200 most
recently visited addresses. Closing or moving the panel keeps tabs
alive; leaving the project closes their views, and reopening restores their
addresses and selected tab. Navigation back/forward stacks are not persisted.
A page-driven address longer than 4,000 characters returns as a blank tab on
reopen; other tabs and visits continue to save.

![New tab with shortcuts and this project's visited pages](assets/browser-new-tab.png)

`src/desktop/browser-views.ts` owns sandboxed `WebContentsView` instances.
They share `persist:ohmygame-browser`, separate from the app and game preview,
so website sign-ins persist across projects and restarts. Hidden tabs stay
muted. Pages have no Node access or app preload; camera, microphone, location
and other permissions outside clipboard writes, fullscreen and pointer lock
are refused. HTTP(S) links open in tabs, with sized sign-in popups retaining
their opener. The panel is unavailable in the web app.

`src/daemon/browser-store.ts` keeps version-1 `browser-settings.json` in app
data and version-1 `browser.json` beside each project's records, never inside
the game workspace. Unreadable or newer files are left untouched and writes
are refused. The renderer is `src/renderer/browser-panel.tsx`; plugin
[shortcuts and opening requests](plugins.md#browser) use the same panel.

Use **Clear browsing data** on a new tab to remove cookies, website data and
cache for all projects, and optionally clear the current project's browsing
history. Clearing shared website data signs you out and reloads loaded tabs.
Clearing history keeps the project's open tabs.

### Agent browsing and page text

`browser_use` operates the same Browser tabs as the person. It reveals the
panel for the project currently open in the desktop app and waits for tab
restoration before starting. `tabs` lists existing tabs; `open` creates a tab;
`navigate`, `read`, `act`, `capture` and `close` take a `tabId`. Actions use the
same CDP input and target helpers as game playtesting. Reads return up to 100
interactive elements and 4,000 characters of visible text; captures use JPEG
at the page's logical pixel size. Semantic targets address the main document;
use screenshot coordinates for embedded content. The tool accepts no page
scripts. Password values are excluded from element labels.

Only one browser request runs per project at a time. Closing or switching the
active tab stops a batch before its next action, and cancellation releases
held keys. A conversation ending does not close the person's tabs. The tool's
instructions hand login, payment and CAPTCHA steps to the person and treat
page content as untrusted material. Browser use is unavailable in planning
mode; `web_fetch` remains available for research.

`web_fetch` reads HTTP(S) HTML or text without JavaScript or browser cookies.
It returns the final URL, title, text and a truncation flag. HTML extraction
prefers `main` or `article`, removes scripts and navigation, and resolves links.
Requests have a 20-second deadline, at most five redirects and a 2 MiB download
limit; returned text defaults to 20,000 characters and can be set to 1,000–50,000.
Binary files are rejected. Both tools are also available to coding agents and
the [external MCP server](external-agents.md); browser use still requires the
selected project to be open in the desktop app.

## Workspace panels

A project is a set of panels in four areas: left, middle, right and bottom,
divided by hairlines. Each panel is a tab; its controls sit beside the tabs. A tab
drags to another area or to an empty edge, and its right-click menu moves it,
maximizes its area, restores the default layout, or closes it or the area's
other tabs. A tab shows its close button on hover, a middle click closes any
tab, the arrow keys, Home and End move between an area's tabs, and a
crowded strip scrolls sideways with the wheel and keeps the selected tab in
view. An area's **+** reopens a closed panel there; it shows only while a panel
is closed. An area's **Maximize**, or a double click on one of its tabs, lets it
fill the project, chat included, until **Restore** or another double click; it
isn't saved, and dragging a tab restores the layout first. A chat wider than
its column, maximized or in the middle area, reads in one centered column of
696px, its composer 12px wider on each side. Read back far enough that the
latest message is out of sight, **Jump to latest** shows above the composer. The
conversation lists (the rail's and the chat's history) keep their order while
open, so a conversation that changes doesn't move under the pointer. Area edges drag to
resize. A moved or closed panel keeps its state, such as the open file, the
design canvas or a running game, until the project closes: a closed panel's
view waits hidden in the page, and views move with `moveBefore`, which keeps an
iframe from reloading. When the window is too narrow for the side areas beside
the middle one, the areas stack in one scrolling column. Every tab is named for
screen readers, also when a narrow area shows only its icon.

Each project keeps its own layout. Its type determines which panels it offers
(`src/renderer/workspace-layout.ts`):

| Project types | Panels |
|---|---|
| Web games, General projects, Godot | Chat, Game, Design, Canvas, Code, Assets |
| Asset canvas | Chat, Canvas, Code, Assets |

New games open with Chat on the left and Game and Canvas in the middle, and
**Restore default layout** brings back the same. Canvas leads when the project
has no web preview, such as Godot without a web build. Design, Code and Assets
wait in **+** on the tab strip, like Browser in every project, until the person
or the agent opens them; Code also opens with a file. Eligible plugin panels
open in their configured areas, and on-request panels are available from **+**.
Existing projects keep their layouts. A chat moved to the middle reads
in one centered column.

Long conversations open at the most recent 40 turns. Scroll toward the top
or choose **Show earlier messages** to read the preceding turns.

To show a project image in an assistant reply, use Markdown such as
`![Test QR code](.tmp/test-qr.png)`. Chat resolves the image path from the
project root, or takes an absolute path inside the project, and reads the file from the workspace each time it loads the image.
Keep the file in the project so earlier replies can still display it.

File links and images in replies also accept Windows drive paths inside the
project, such as `[Source](E:/my-game/src/main.ts)`.

When an agent runs several tool calls one at a time, the calls waiting behind
the running one are labelled **Queued**, and the group is named for the call
that is running.

Generated images, videos and 3D models appear as small thumbnails under the
tool calls that made them, without opening those calls. A call still running
holds its place with a loading tile. Choosing an image shows it larger, with
the same copy and save actions as other chat images; choosing a video or a 3D
model opens it in a dialog, where the model can be turned and played. Results
are not repeated under the response; open a finished turn's work to see them.
The files remain in the project's media (`.ohmygame/media/generated/`), and
the conversation keeps their references.

Project asset tiles and the media picker load previews within 160 pixels of the
viewport. The daemon fits large still JPEG, PNG and WebP files into a 320-pixel
WebP thumbnail. Still images already within that size are also compressed when
their files exceed 32 KiB and a new encoding saves bytes. MP4, MOV and WebM
tiles request a JPEG of the first frame. When the bounded decoder cannot
provide one, the tile shows a video icon.
Animated images and other image formats keep their original preview.
Opening a tile reads the original file. Each gallery reuses up to 96 recent
image previews (4 MiB total) and releases their display URLs when they leave
view. The gallery drops its cache when it closes or changes project.

In chat and project assets, a model tile shows a small cube
until its rendered frame is ready. You can open the model at any time. On
first view, up to two tiles at a time load their models and capture a frame.
Later visits use the saved image. The app keeps up to 256 frames of up to
1 MiB each in its local cache and regenerates them when a model changes.
Image-to-3D input references stay in the project.

![The same four project model tiles while loading and after their rendered thumbnails appear](assets/model-thumbnail-loading.webp)

Chat's controls beside its tab name the open conversation; it opens the
conversation list, to search, switch and rename, and **+** starts a new one.

With Chat closed, its composer floats over the middle area instead
(`src/renderer/floating-chat.tsx`), with the approval and question cards
when they wait on an answer. Turns sent while it is open stack above it, the
latest three at most; the chat panel keeps the whole conversation. The bar
drags by its top edge (double-click puts it back), folds to a pill at the
bottom, which unfolds when something waits on an answer, and opens into the
chat panel. The composer's draft carries between the bar and the panel.

The composer's and Home's prompt field (`src/renderer/prompt-editor.tsx`, a
plain-text Lexical editor) shows each plugin (`@Name`) and Skill (`$name`) the
prompt names as a chip, which the caret steps over and Backspace removes
whole. Picking one from `@`, `$`, `/` or the **+** menu puts it where it is
typed, any number of each; the field's text is the prompt as sent. A name
typed by hand stays text until the prompt is shown again, as from history.
Drafts saved when a Skill or plugin sat in a slot before the text come back
with it in the text.

Design is the game design document, the Markdown the agent reads as the game's
design (`src/renderer/design-document-panel.tsx`). Its toolbar picks one of the
canvas documents, the main one first, and switches between reading it beside its
outline, editing its Markdown, or both side by side. **Document options → Reference in chat**
references the document in the next message, as the composer's design reference
does, and text picked in it can be added to the chat as a quote. Canvas shows the
same documents as nodes, so the two share one copy: an edit in either shows in the
other and saves once. Neither loads the documents, which creates the project's
`canvas/` folder, until one of them has opened.

The command menu applies the presets: Default, and Art and Code, which bring
Canvas or Code forward where a project has them. Each project's arrangement is
kept in local storage (`ohmygame-workspace-layout:<project id>`), and the
latest one any project kept is also kept as `ohmygame-workspace-layout`, which
every project once shared. A project without its own starts from that latest
one, fitted to its panels, with its own default tab in front, so a new project
opens the way the person last arranged things. A panel the layout never knew
opens where the default puts it, and closed ones stay closed. The chat side used to be a setting; a
saved **Right** still decides where the chat first opens. The route's
`design` view brings the Canvas panel forward and follows it, and a file link
in the chat opens the file in Code, reopening its panel if it was closed. Code loads
its file list again when a turn ends. That refresh runs out of sight: the tree
keeps its open folders and scroll position, and the open file stays on screen,
also when the refresh fails. Only choosing or opening a file, or coming back from
Changes, which builds the tree anew, scrolls the tree.

## Desktop background running

**Settings → General → Keep running after closing the window** is off by
default. With it on, closing the main window hides it without unmounting the
workspace: agents, pending approvals, scheduled messages and plugin connections
keep their existing owners. Reopening restores the same window, selections and
view position. The option does not start the app at login or keep connections
online through computer sleep.

On Windows, a system tray icon offers **Open OhMyGame** and **Exit**; clicking
its icon also restores the window. The tray must be created successfully before
close-to-background is enabled. On macOS, the Dock restores the window and
**Quit OhMyGame** exits. With the option off, Windows retains close-to-quit and
macOS retains its existing close-window behavior (the app stays in the Dock).
Launching the app again restores the existing instance for that user-data
profile instead of starting another daemon.

Quit, restart and update installation still wait for workspace saving before
stopping services. A failed Quit shows the window again so its save error can
be resolved. Hiding does not enter the renderer's closing state or cancel work.

The main process owns `background-running.json` in the app's data directory
(`version: 1`, boolean `enabled`). It loads before the first window; writes are
serialized and atomic, preserve unknown fields, and refuse malformed or newer
files. A failed setting change keeps the previous effective value and shows an
error in Settings. Native handlers accept only the main window's main frame.
See `src/desktop/background-running.ts` and `test/desktop-close.test.ts`.
Bot-plugin enablement prompts belong to the later sessions/plugin stage.

## Agent notifications

The desktop app shows a system notification when an agent needs the user or
has finished, in any project, including while the main window is closed.

Recent Projects, the Projects grid and list, and the sidebar show when a
project has a new result or needs input. The editor's project rail shows which
conversation needs attention and, when none does, a spinner on each project
with a running agent. Opening the corresponding conversation at the
end of its timeline in a focused window clears a new result. An approval or
question stays marked until it is resolved. These indicators work
independently of desktop notification preferences. Unread results are kept
across navigation for the current app session and reset on app reload or
service restart.

- The daemon's `AgentNoticeLog` (`src/daemon/agent-notices.ts`) reads runtime
  events from every project. It records an approval request, a question,
  a finished turn, or a failed turn; a stopped turn records nothing. A turn
  that proposed a plan finishes with a `plan` notice instead, shown like a
  finished turn but worded as a plan to review. It also lists what still
  waits for the user.
- `GET /agent-notices?after=<seq>` returns the notices after `seq` and the
  waiting list. Notices hold IDs, the kind and the project name, never prompt
  or reply text. The log is in memory with a per-process `epoch`, so a daemon
  restart never replays old notices.
- The main process (`src/desktop/agent-notifications.ts`) polls the log every
  two seconds. Requests and questions are shown unless the window is in
  front showing that conversation; finished and failed turns only while the
  window is not in front. Each conversation keeps one notification, replaced
  by its newer one and withdrawn once its request is answered or the
  conversation comes to the front. Clicking it opens the conversation, opening
  the main window first if it was closed.
- While the window is in the background, a request also bounces the Dock icon
  once on macOS or flashes the taskbar button on Windows. The Dock badge
  counts waiting conversations and unread results received while the window
  was in the background. Windows shows a dot on the taskbar and tray icons,
  with counts in the overlay description and tray tooltip. The same visible
  timeline that clears the in-app result clears the corresponding native
  unread result; focusing the app or switching conversations alone does not.
  Native unread results reset when notifications are turned off or the daemon
  restarts, and still count when the OS blocks notification banners.
- On Windows, closing the main window quits the app unless desktop background
  running is enabled. With it enabled, notifications also arrive while hidden
  in the system tray.
- **Settings → General → Notifications** has the switch that turns them off,
  beside the completion sound. In the desktop app it replaces the browser's
  run-finished switch, and it starts from that switch's earlier choice when
  upgrading. Desktop completion notices use this main-process path; browser
  notifications and the optional completion sound keep their existing behavior.
  Sound follows the system's notification settings. The renderer stores the
  choice and sends it to the main process with the notification wording in
  the UI language.

### System permission

macOS asks the user once whether an app may show notifications. Electron asks
by itself on the first notification it shows, when the user is often away and
that notification is lost, and it cannot read the answer. So
`src/desktop/notification-permission.ts` calls `UNUserNotificationCenter`
through [objc-js](https://github.com/iamEvanYT/objc-js), an optional macOS-only
dependency pinned to an exact version. No other module uses it.

- The first prompt the user sends in each launch asks for permission while it
  is undecided, so a prompt the user closed without choosing comes back on the
  next launch. Once the user allows or blocks notifications, macOS never asks
  again.
- The main process reads the permission before showing new notices and shows
  nothing while macOS blocks them. Electron reports a blocked notification as
  shown, so the main log says `accepted by the system`, not shown.
- Turning the switch on asks for permission while it is undecided. While
  macOS blocks notifications, the settings page says so under the switch and
  opens the app's page in System Settings; it reads the permission again when
  the window comes back to the front.
- Windows has no permission to ask for, and the app cannot tell when the user
  turns off its notifications in Windows settings. The main process sets the
  app user model ID to the installer's `appId`, which Windows needs to show
  notifications; the NSIS installer writes the same ID to the Start menu
  shortcut.

Development builds run as Electron's own `com.github.Electron` bundle, which
every Electron project on the machine shares, so the app does not read it. macOS also shows notifications only from a
code-signed app: the Electron used by `bun run dev:desktop` is not, so its
notifications fail with `UNErrorDomain error 1` in the main log. To try them
in development, sign a copy of `node_modules/electron/dist/Electron.app` with
your own identity (`codesign --force --deep --sign "<identity>"
<copy>/Electron.app`), start with `ELECTRON_OVERRIDE_DIST_PATH=<copy> bun run
dev:desktop`, and allow notifications for Electron in System Settings →
Notifications if it was blocked before.

To try them on Windows, install the NSIS build: Windows shows a notification
only for an app ID that a Start menu shortcut carries, which a development run
has none of. Keep Focus assist off, start a prompt, and switch to another app
before the turn ends. `main.log` in `%APPDATA%\OhMyGame\logs` (see
[diagnostics](diagnostics.md#log-files)) has one line per notice, such as
`Agent notice 3 (completed, project …) sent to the system`, followed by
`Notification accepted by the system` once Windows took it, or the reason it
was not shown.

## Checkpoints

All project types record private workspace snapshots before each consumed user
message and when its run ends. Finished, failed and cancelled turns show their
net file changes in Chat. The project does not need Git; snapshot storage stays
beside the workspace without changing its `.git`, branches or index. Snapshots
leave out what the workspace's `.gitignore` files ignore, apart from OhMyGame's
own `.ohmygame/` and `canvas/`, and snapshots that nothing names are pruned at most
once a day.

**Undo** takes back one turn's files while preserving the conversation, and
**Reapply** restores their exact pre-undo contents. Editing a message preserves
files. These operations coordinate project writes, check later edits for
conflicts, and retain recovery data if interrupted.

See [turn file changes and recovery](checkpoints.md) for the UI, file scope,
workspace versions, model notices, storage limits, and API routes, and
[Git changes in Code](workspace-git.md) for the read-only repository view.

## Project covers

Projects without an image use a small Solar outline icon on a moderately saturated
background. The project ID selects a stable combination, so sorting, filtering,
refreshing or renaming never changes the placeholder. The same renderer is used
on Home and Projects. These placeholders are not
saved as images or used for publishing. Both themes share the palette centralized
in the `--project-cover-*` variables in `src/renderer/styles.css`.

![Stable default project covers](assets/project-placeholders.webp)

**General** in the project settings renames the project, saved as the settings
close, and changes how it looks. Appearance changes apply at once and are kept in
`appearance` in `.ohmygame/settings.json`:

- `icon` and `tone` replace the icon and background the ID picks. The icons are
  the 24 in `PROJECT_ICONS` (`src/shared/project-appearance.ts`), whose order
  must stay stable, and the tones are `--project-cover-bg-0` to `-3`.
- `cover: "template"` shows the icon on its background instead of the cover.
  The captured and uploaded covers are kept, so choosing **Captured** or
  **Image** again brings them back; `GET /projects/:id/cover` answers 404 and an
  export packs no cover while the template is chosen.
- `logo: true` marks an uploaded logo, a square WebP of up to 256 pixels in
  `logo.webp`. `PUT`/`DELETE /projects/:id/logo` set and remove it;
  `PUT /projects/:id/appearance` replaces the rest and keeps the logo.

The sidebar shows the logo, else the chosen icon, else the cover, else the
template, with the icon centred at the sidebar's size. Cards show the cover or
the template. Duplicating, exporting and importing keep the appearance and the
logo.

Project covers are saved independently of publishing. Selecting an image in the
publish dialog previews it; **Apply cover** saves it and stops automatic cover
replacement. The **Automatic** switch beside **Cover** can also stop replacement
without uploading an image: it freezes the current cover, or keeps the cover
empty if none exists. Turning it back on returns to the last automatic cover. Uploaded covers are retained: turning
**Automatic** off again restores the uploaded image. Without an uploaded image,
turning it off freezes the current automatic cover. Automatic captures
cannot overwrite a custom cover, including captures already in flight. Existing
covers from older app versions are protected as custom covers until the user
enables **Automatic**. Enabling it removes only the frozen snapshot and saves
automatic mode; uploaded and automatic covers are retained separately.
Unreadable JSON or invalid mode values fall back to custom mode when an uploaded
cover exists, or automatic mode otherwise. The preference survives restarts.
Duplicating a project preserves the covers and the selected mode.
The Community cover is a snapshot in the published Deployment and changes only
when an update is published; publication details show that snapshot.

## Publishing

In web game and General chats, type `/publish` and select
the command or send it to open the existing publish dialog. The command is
handled locally and is not sent to the agent. It is available while the agent
and publishing are idle; Godot projects do not offer it. Confirm the title,
description, and cover in the dialog to publish and get the share link.

Published ZIPs may be up to 100 MiB. The matching Cloud API accepts up to
200 MiB per file, 1 GiB after extraction, and 2,000 entries. Deploy the Cloud
limit update before releasing the client; older services still reject larger
uploads. Deployment uploads have a ten-minute timeout per attempt. The daemon
writes the ZIP to the profile's `cache/game-archives/` directory and computes its
size and SHA-256 during that write. Retries read the same file. Publishing
releases it when the request finishes. A build download releases it when the
stream closes, including when the client disconnects. After a crash, the next
daemon that acquires this profile's lock removes leftover game ZIPs before
accepting requests.

The dialog shows what publishes before it does
(`GET /projects/:projectId/publish/contents`, `publishContents` in
`src/daemon/publish/archive.ts`): its size and file count against the 100 MiB
limit, the largest files and top-level folders, and what publishing optimizes.
It reads files without building: a game with a build script shows its last
`dist`, `build` or `out`, or nothing until it has one. Sizes are before packing
and optimization, so the ZIP is usually smaller.

Publishing optimizes temporary copies of media; workspace
originals and project exports are unchanged. For every game, PNG scanlines are
recompressed losslessly, preserving transparency and metadata, and JPEGs lose
their Exif, XMP and IPTC blocks (where a camera records place, device and
author) but keep their image data, colour profile and orientation. PNG recompression applies to files from 256 KiB to 64 MiB.
Other media formats keep their original encoding. ZIP compression alone offers
little reduction for already compressed images, audio, or video.

A workspace is publishable when it has a non-empty `scripts.build` that
produces a static `index.html` under `dist`, `build`, or `out`, or has a root
`index.html`. Only that static output is uploaded; hidden files, dependencies,
and symbolic links are skipped, and a game served from the project's root
leaves out OhMyGame's `ohmygame.json`, `AGENTS.md` and the files Design keeps
in `canvas/` (other files there are the game's and ship). Binary assets retain their original bytes except
for the publish-copy optimizations described above.
For a nested package, preview and publishing both select the package manager and
install dependencies at the owning workspace root. The build script runs in the
configured startup directory.
The workspace, Pi sessions, conversations, and credentials are never sent.
`POST /projects/:projectId/build` returns the same static output as a ZIP for
web games and General projects, without the upload size
limit or the publish-copy optimizations.

Each publish creates an immutable Deployment of the same Game, so the play link
stays the same. The project stores only the publication identity: Game ID,
Deployment ID, play URL, publish time, the published title and description, and
the game's page name and address.

The address people share is the game's page, `pageUrl`
(`https://www.ohmygame.ai/g/<name>`, shown as `ohmygame.ai/g/<name>`): the
website plays the game there with its loading screen and dock. `playUrl` is the
bare game, which the desktop embeds. Every game starts with a generated
six-character name; once published, its owner can change it from the
publication details (`PUT /community/games/:gameId/name`, with
`GET /community/game-names/:name?gameId=` to check a name while typing). The
name before stays with the game and redirects to the new one until the next
rename frees it. A Cloud without pages leaves `name` and `pageUrl` out, and the
app shares `playUrl` instead. A publication saved without a page (published
before the Cloud named games) gets it from the owner's games when the
publication details open, and loading the owner's games
(`GET /community/me/games`) brings every publication up to date. The name can
only be changed once `pageUrl` is a `/g/<name>` page. The Cloud's rules are in its `docs/publish-v1.md`.

### Account name

The name and picture an account shows in Community, on its games and in games
it signs in to come from the Cloud's account profile, not from the sign-in's
own metadata (see `docs/accounts.md` in ohmygame-cloud). The daemon forwards
`GET /account/profile` and `PATCH /account/profile` `{ displayName }` to the
Cloud's `/api/profile` with the token in `x-publish-access-token`; the local
debug account keeps its name in the daemon while it runs. Settings › Account
shows the profile and has **Change name**, which checks the name with
`src/shared/account-names.ts`, a copy of the Cloud's rules (1–24 characters,
nothing invisible, nothing that reads as OhMyGame, 5 changes a day). Until the
profile loads, or with a Cloud that predates profiles, the app shows the
GitHub or Google name, else "OhMyGame Creator"; it never shows the email
address as a name.

**Sign-in methods › Manage** opens the account site's list of sign-in methods
(`https://account.ohmygame.ai/?open=sign-in-methods`), where GitHub or Google
is linked to the account. The app doesn't link sign-ins itself.

### Community and creator profiles

![Creator profile with published game covers](assets/community-profile.webp)

Community displays games in a grid of up to four columns, three and two as it
narrows, with 16:10 covers, titles, creator
links, and view and like counts visible below each cover. Search across title,
description, and author, sorting by first listing, views, or likes, the
first-listed time filter stay in one row above the grid (the time filter,
search and, on the list, **My games** at its end, with no reset: each choice is one click back), start the page, and stick to the top while the list
scrolls. With no games listed yet, the list offers **Publish from Projects**;
when the filters leave none, **Clear filters** resets them and keeps the sort. Clicking or tapping a card opens the game's page, including on the
owner's profile, where the game starts. Creator links and likes stay
independently clickable. On
the creator's own profile each card shows its publish date instead of their
name, and a menu with the game's actions (edit, open the project, unpublish). Covers are requested only when cards approach
the visible area; hosted covers are lazy images the browser keeps cached.
Creator profiles and related games use the same cards, with
colors following the app's light or dark theme. See the
[dark](assets/community-gallery-dark.webp) and
[light](assets/community-gallery-light.webp) examples (sample games).

While a page's first read is in flight, the grid and profile show placeholder
card shapes instead of a message. `src/renderer/community-cache.ts` keeps what
the Community pages have read in the window: going back to the list or a
profile shows it at once, with its filters and scroll position, and reloads it
in the background, keeping it if that fails. A game opened from a card shows
its title, creator, actions and related games before its own read returns; a
game opened by link shows placeholder details until then.

A game page starts its game as it opens, in the page and nowhere else: the
player is black with the controller's halftone loading animation (the website's
player loader) until the game's page loads, and stays at least long enough not
to flash. Beside the game's views and likes, under the player, are share, a
new window (desktop app only) and fullscreen (also with F); reloading the app
starts the game again. The new
window is a sandboxed window of the game's own, one per game, without the app's
preload; it shows the published address (HTTPS, or loopback from local
publishing) and nothing else: other sites open in the browser and only the
account service's sign-in may open a popup, as in the app. It shares the
player's session, so a game's saves carry over, and can go fullscreen itself.
While it is open the page stops its copy and shows **Play here** and **Go to
window**, including after navigating back or reloading. Closing the window brings the game back to the page. Likes and edits made on one page update the kept
copies. A different account, or signing out, clears them, so likes and an
owner's hidden works never carry over; a game that is no longer found leaves
them too.

A listed game's page shows its comments under the description, newest first,
20 at a time (`GET /community/games/:gameId/comments[?cursor=]`). Anyone can read
them; writing one needs an account (`POST` with `accessToken` and `body`, plain
text up to 500 characters), and signed-out viewers see a sign-in button instead.
The commenter can delete their own comment, and the game's creator any comment on
their game (`DELETE /community/comments/:commentId`). Reads go to the Cloud
without an account. Hidden games show no comments. Local
debug publishing keeps comments in memory for the daemon session. The website's
game page shows the same comments read-only.

Author links open their public profile with listed works. **My games**, next to
the search and in the account menu, opens your own profile; it requires sign-in
and includes deployed works. While the gallery is open, the window coming back
after a minute or more reloads the list in the background, keeping the grid if
that fails. Profile cards open the game detail; they
have no editing or unpublish controls. The game detail header shows **Edit game**
and a **More game actions → Unpublish** menu only for the signed-in author,
using the existing user and game author IDs without an extra ownership request.
These controls are available as soon as game metadata loads, independently of
related games and the game iframe. Owners can edit published titles and
descriptions without reuploading files. A matching local project also provides
**Open project** and **Publish update**; replacing game files or the cover requires
that project.
The current editor draft carries into **Publish update** without first saving
metadata. Related games request at most ten other listed works from the service.

![Publish update preserves the title and description from the editor](assets/community-publish-update.webp)

Metadata edits update the local publication record when it exists.
Local project matching starts only when the owner opens the editor, so
unavailable local projects do not block viewing or editing published metadata.
Successful metadata edits update the detail directly without restarting the game;
a published file update reloads the player with its new deployment. Late reads
preserve completed edits and cannot restore an unpublished game.

**Unpublish** removes the uploaded game, its deployment files, and engagement
records from the cloud. Community and profile entries disappear, and old play
and cover URLs stop working. Local project files are kept; the daemon clears
only their saved publication state. Publishing again creates a new cloud game
with a new play URL and fresh engagement counts. The game detail asks for
confirmation before unpublishing and returns to the owner's profile on success.
The legacy Cloud listing endpoint remains part of the initial publish protocol;
the desktop has no hide/relist control.
Legacy hidden works remain accessible to their signed-in author through the
same detail page, with read-only engagement counts. Other visitors cannot read
their Community details or covers.

View counts measure deduplicated successful game entries, including creator visits.
The Cloud play server considers GET requests for
`/` and `/index.html`, covering desktop iframes, direct shared links, and future
web Community players with the same `playUrl`. Lists, covers, assets, other HTML
pages, HEAD requests, missing files, and explicit preloads do not add views.
The client reads the latest metrics after the game iframe loads; it does not
send a view mutation. Cloud uses a
separate signed play cookie for a 10-minute per-browser/game cooldown, a 60-second
IP/User-Agent fallback for new or unavailable cookies, and a generous shared IP
quota. Repeated or excessive entries still open normally without adding counts.

Entry HTML is served with `Cache-Control: no-store`; versioned assets retain
immutable caching. Counts are best effort: a failed counter does not block play,
and they do not establish that the game finished loading or a human played it.
Browser history restoration without a new request and offline play are not
counted. Counts start at zero with the play-count migration, survive publishing
updates, and reset when a work is unpublished and published as a new game.
Local debug snapshots count raw entry requests in memory and do not simulate
Cloud's browser/IP abuse controls. Hosted thresholds and rollout are documented
in the Cloud Publish contract.

![Game details display cumulative opens from embedded and shared play](assets/community-view-count.png)

Likes need an account, like comments: a signed-out player who presses a like
on a card or a game opens sign-in instead. Likes support undo and are unique per
account and work. A completed like updates the card, sort order, and profile
total together, even when an earlier refresh is still in flight. Cloud applies
shared network and account rate limits.

Releases before 2026-12 liked anonymously with a visitor credential saved in
`community-visitor.json` under the daemon's data directory. Cloud no longer
counts those likes, and the daemon deletes the file at start; that cleanup goes
in 2027-06.

Community reads opt in to metrics with `?metrics=true`; older service responses
without metrics show unavailable counts. Cloud access tokens are forwarded
transiently and never stored in project files. Local development provides the
same flows through temporary debug snapshots.

Hosted use requires the Cloud play-count migration and matching API/client rollout.
The old unique-viewer endpoint and schema are removed. See the Cloud contract
for deployment and cache-purge instructions.

The Publish v1 contract is in the
[`ohmygame-cloud` repository](https://github.com/WhiteTowerAI/ohmygame-cloud/blob/main/docs/publish-v1.md).
