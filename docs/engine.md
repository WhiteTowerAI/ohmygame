# The engine

How OhMyGame's engine is built, run, packaged and spoken to. The overview is in the [README](../README.md); why things are this way, in [decisions](decisions.md).

## Running it

The engine keeps its state in `~/.ohmygame` (or `OMG_HOME`) and stops
after 30 idle minutes; `omg stop` stops it now. `omg open` opens the signed-in
web UI in your default browser; pass `omg open --app` to launch it in a
standalone Chromium-based app window (Chrome, Chromium, Brave, or Edge—respecting
`OMG_BROWSER` on the running engine when set to a GUI browser, and falling back
to the default browser when none is found). `omg doctor` checks that this
computer has what OhMyGame needs (an agent, a browser for playtests, the programs
plugins start, a local network address) and says how to fix what it lacks;
`omg doctor --bundle report.zip` adds the engine's log and settings, tokens and
keys taken out, to send with a problem report.

From a checkout, `bun run dev` starts the engine on the source in a home of
its own (`~/.ohmygame-dev`, or `OMG_HOME`) and the web UI's
dev server against it (`OMG_ENGINE_URL`), and opens the page signed in, with
hot reload (`--no-browser` or `OMG_NO_BROWSER=1`, or non-interactive stdin,
prints the address instead of opening a browser; `OMG_NO_BROWSER=1` also
suppresses browser launches in `omg` calls against an already-running engine);
`--desktop` opens it in the desktop shell, which shows the dev
server (`OMG_DESKTOP_DEV_URL`) instead of the engine's page. Ctrl-C stops the
services started by that launcher. If the home already has an engine, stop it
or choose another `OMG_HOME` before starting a new dev session. Without the dev
server, the engine serves `apps/web/dist`. Run `bun run build:web` after
changing the page.

## Packaging and installing

On macOS, `bun run package` builds a self-contained `OhMyGame.app` (with `omg`,
Node, the bundled engine, web UI, and Pi inside the bundle), a drag-install
`.dmg`, an `.app.tar.gz` update archive (plus `.sha256` and optional `.sig`),
and `macos-update.json` in `dist/`. Open the DMG and drag `OhMyGame.app` to
Applications or a writable APFS external drive; on launch it quietly links `omg`
and `ohmygame` in `~/.local/bin`, and choosing **OhMyGame → Install omg
Command…** (or the button in **Settings › External agents**) links them in
`/usr/local/bin` so they are immediately available in any terminal.

On Linux and Windows, `bun run package` builds one folder and a `.tar.gz` of it,
in `dist/`: `bin/omg`, a copy of Node, the bundled engine and Pi, which need
nothing else installed. On Linux, `bin/omg` links statically with musl so it runs
across older glibc distributions; install the host target once before packaging
locally (`rustup target add x86_64-unknown-linux-musl` or
`aarch64-unknown-linux-musl`). Pass `--desktop` on Windows to add `bin\omg-desktop.exe`
(a release includes the desktop shell on both macOS and Windows). Set
`OMG_DEFAULT_AUTH_URL`, `OMG_DEFAULT_AUTH_KEY`, `OMG_DEFAULT_CLOUD_URL` and
`OMG_DEFAULT_GAMES_URL` while building to give the package defaults for the
settings below. `bun run check:desktop` lints and builds the desktop shell and
tries it in a temp home (not part of `bun run check`: Tauri's first build takes
minutes).

The desktop shell (`apps/desktop`, Tauri) runs `omg open` and shows the web UI
in a window; closing the window hides it to the Dock on macOS (stopping hidden
pages and games from rendering) and exits the shell on Windows and Linux, while
the engine keeps running for agents and phones until idle. Opening the app again
brings back the window already running on `~/.ohmygame` rather than a second one.

`install.sh` installs for the current user (macOS and Linux) without admin
rights: on macOS it installs the self-contained `OhMyGame.app` into
`~/Applications` (migrating any older `~/.local/share/omg` install) and links
`omg` and `ohmygame` in `~/.local/bin`; on Linux it installs into
`~/.local/share/omg` and links `omg` and `ohmygame` in `~/.local/bin`. It checks
SHA-256 first, and `--uninstall` removes the install while keeping `~/.ohmygame`.
To try a local build without replacing your own install, give it folders of its
own: `OMG_DOWNLOAD_URL=dist OMG_INSTALL_DIR=<temp>/omg OMG_BIN_DIR=<temp>/bin
OMG_APPS_DIR=<temp>/Applications sh install.sh`.

On Windows, releases also ship a Tauri v2 NSIS installer
(`OhMyGame-<version>-win-x64-setup.exe`, built by `node scripts/setup.ts` using
Tauri's built-in NSIS bundler and `apps/desktop/nsis/hooks.nsh`). It installs
per user (`%LOCALAPPDATA%\OhMyGame`, no administrator), bundles
`ohmygame-desktop.exe` with `bin\omg.exe`, `bin\ohmygame.cmd`, and `lib\omg\`,
adds `bin` to the user PATH, creates the `OhMyGame` Start menu shortcut (and
optional desktop shortcut), registers in Settings > Apps with a standard
`uninstall.exe`, and supports silent updates (`/S /UPDATE /NS /D=<dir>`).
`install.ps1` remains alongside it for PowerShell and `#1472` migration
(`%LOCALAPPDATA%\omg`, `-Uninstall` removes it). Both first stop the engine
(`omg stop --no-start`) and anything else running from the install; try a local
`install.ps1` build with `OMG_DOWNLOAD_URL` set to `dist`, and `OMG_INSTALL_DIR`,
`OMG_START_MENU` and `OMG_KEEP_PATH=1` to keep it apart from your own install.

`omg update`, the sidebar update pill, **Settings › About**, **Settings ›
General › Auto-update** (`update.auto`, on by default), and **OhMyGame → Check
for Updates…** on macOS all use the same engine `update` command (reading the
`update.url` setting, or the mirror first and GitHub Releases as a fallback).
It checks every two hours while running (and asynchronously on startup after a
30-minute cooldown), downloads new releases silently in the background when
`update.auto` is on, installs them on clean engine exit (including when the
desktop shell closes while the engine is idle, via `omg stop --no-start
--if-update-ready`), exposes check, activity, and failure states through `omg
status`, pins target versions with `--expected-version`, swaps in the new
package once no chat or generation is running, and starts the engine again
(`--download` only fetches it). Packaged builds also bundle `release-notes.json` (built from `CHANGELOG.md` and
`CHANGELOG.zh-CN.md`, and published alongside release artifacts), served offline
to every frontend via `omg release notes` (`--since`, `--limit`, `--details`,
and opt-in `--include-available` to read staged or update-source notes for a
known newer update) and surfaced once per upgrade in the local web UI's What's
New dialog. On macOS, updates stage and swap
`OhMyGame.app` on its own volume (including APFS external drives), verify
SHA-256, optional minisign signature with signed version binding, and
`codesign --verify --deep --strict`, then relaunch the app from its original
path. On Windows installer-managed copies, `omg update` downloads and verifies
the new setup `.exe` and runs it silently to replace the package and restart the
desktop app (if it was running) or the engine (for CLI/browser users).

## Releasing

Versions, the changelog, tags and signing: [the maintainer guide](maintaining.md#release-preparation).

## The code

`packages/engine/src/` has three files at its root and a folder for each area:

- `main.ts` starts the engine and lists the modules; `engine.ts` puts it
  together; `index.ts` is what tests and scripts import.
- `core/` is the machinery every frontend shares, and knows nothing about
  games: the catalog and entries, the server, jobs, events, consent, errors,
  stores, settings, secrets, and the engine's own entries (`status`, `doctor`).
- Every other folder is one area, with its entry point in `module.ts`. Most are
  modules (`EngineModule`) listed in `main.ts`. The few that the core or other
  modules use (the account, the local network, the model gateway, updates, MCP
  clients) are made in `engine.ts` and handed on, to modules in `ModuleContext`.

A new area gets its own folder and a module; code that more than one area needs
goes in `core/` only when it has nothing to do with games.

## The protocol

Plain HTTP and JSON on 127.0.0.1, with a bearer token from
`<home>/run/endpoint.json` (readable only by you).

| Request | Answer |
| --- | --- |
| `GET /v1/health` | No token needed |
| `GET /v1/catalog` | Every entry: command, risk, input schema |
| `POST /v1/call/<entry>?wait=<ms>&yes=1` | A result, a running job, a preview to confirm, or an error |
| `GET /v1/jobs` | Running and recent jobs |
| `GET /v1/jobs/<id>?wait=<ms>` | The result or error once finished, or the running job when the wait ends |
| `POST /v1/jobs/<id>/cancel` | Cancels it |
| `GET /v1/events?since=<id>` | Server-sent events; `x-omg-boot` names this run of the engine (ids start at 1 again in the next) and `x-omg-oldest` the oldest event still kept. While one is open the engine doesn't stop for being idle |
| `GET /v1/files?root=&path=` | A file of a known project, for `<img>` |
| `GET /v1/skill-cover?name=&scope=` | A Skill's local `cover.{webp,png,jpg,jpeg}` (with optional `plugin=`, registered project `root=`, and `?v=` revision token), for `<img>` |
| `GET /v1/example-cover?id=` | An example game's cover, for the new-project dialog |
| `PUT /v1/uploads` | Keeps a file the page sends (a game's ZIP) for `omg new --from`, which removes it |
| `GET /v1/project-export?root=<path>` | Stream a ZIP as `omg export` packs it. Repeat `root` for multiple known projects. |
| `POST /v1/call/project_export` | To stage a batch export, send `{"roots":["/path/to/a","/path/to/b"],"ticket":true}`. When the job finishes, read `result.data.ticket`. |
| `GET /v1/project-export?ticket=<id>` | Stream the staged ZIP using the one-time ticket. |
| `GET /v1/doctor-bundle` | What `omg doctor --bundle` packs, for Settings to download |
| `GET /v1/ui`, `PUT /v1/ui` | The pages' choices (language, appearance, sidebar, layouts), kept in `<home>/ui.json`; a PUT sets `{ values }` (null removes one) and sends `ui.changed`. Not on the network listener |
| `POST /v1/login` | Trades `omg open`'s one-time code for the web UI's cookie |
| `POST /v1/pair` | Trades `omg device pair`'s code for a paired device's cookie (network listener only) |
| `GET /auth/callback/<id>` | Where the browser comes back after `omg account login github` (this computer only) |
| `/gateway/v1/…` | OhMyGame's model relay for agents: takes the engine's token (bearer or `x-api-key`) and sends the request on with the account's relay key (this computer only) |

To show sign-in prompts as they arrive, send
`Accept: text/event-stream, application/json` on a call or job lookup with a
positive `wait` in milliseconds. Check the response's `Content-Type`. A zero
wait or a wait without a prompt returns JSON.

The first prompt starts an HTTP 200 `text/event-stream` response. Each
`progress` event carries JSON such as `{"message":"Enter the code"}`. Read the
final `done` event's JSON for the actual `status` and `body`. If `status` is
`202`, the job is still running. Use `body.job.id` to wait again.

Signing in and sharing need three settings, the public values OhMyGame's
builds use: `omg config set auth.url …`, `auth.key …` and `cloud.url …`;
`games.url` names the game service for cloud saves and leaderboards when
`cloud.url` isn't OhMyGame's own. A
package built with defaults has them already; `omg config set` still wins,
and `omg config unset` goes back to the default.

The sign-in is kept in the system's keychain (macOS Keychain, or the Secret
Service through `secret-tool` on Linux), one item per engine home, else in
`<home>/account.json` readable only by you (always the file on Windows).
`OMG_KEYCHAIN=file` keeps it in
the file; `OMG_KEYCHAIN=<path>` uses that macOS keychain file.

## Chats and agents

When a generation tool returns a job ID, its chat item can include `generation` with the job ID, entry and any error. The tool stays in progress until that job settles, even if a shell pipeline already exited successfully. Immediate failures of in-chat `omg gen` calls include `error.jobId`, printed as `[job <id>]` in text. Standalone waits expose `step.waitForJobs` for grouping. A failed image relay request can include `error.provider` with the model, HTTP status and available error code, type and request ID. Expand the step to inspect or copy details, including associated waits. Older records without job IDs keep their recorded status.

Chats with coding agents: `omg chat send "<message>"` talks
to the project's latest chat; `omg chat list`, `omg chat show`, `omg chat export`,
`stop` and `answer` do the rest. Within an active chat turn, `omg chat delegate`
(and MCP `chat_delegate`) dispatches a worker chat in a distinct registered
project after explicit human confirmation, returning its chat and job IDs
immediately for parallel waiting with `job_wait`; `omg chat delegates` lists
outgoing workers and optional compact ready-agent/model discovery. The engine runs the agent and puts what it says and
does on the event stream (`chat.status`, `chat.item`, `chat.delta`, `chat.helper`, `chat.changed`, `projects.changed`); when it
needs a yes, a `confirm` item waits for whichever frontend answers first
(`chat_answer`). Chats are kept in the project's `.ohmygame/chats/`, left out
of git, previews and shares. `omg chat models` lists an agent's models (asked
from its own program, without a model request); `--model` on `chat start` or
`chat send` picks one for the chat from then on, and `--chat <id> --agent
<name>` moves the chat to another agent (the model menu does it when you pick
another agent's model): each agent keeps its own session in the chat, and one
the chat comes back to is told only what happened since it left and which
files changed. `omg chat commands` lists the
`/` commands the agent runs in this project (its Skills, your own commands and
the built-in ones that work outside its terminal); a message starting with
`/<name>` runs one, and `@<plugin>` or `@<Skill>` in a message tells the agent
about that plugin's commands or to use that Skill. `--images <file>` (or a
`data:` URL from a browser, up to 4, 5 MB each) sends pictures; they are kept
in the chat's folder and the agent is told where. `--files` sends any other
file the same way; a folder among them is not copied, and the agent is told
where it is. A turn that changes files
ends with a changes item: `omg chat diff [item] [file]` shows what it did, line
by line, and `omg chat undo` / `redo` take it back or put it again.

While the agent is busy, `omg chat send "check the logs"` queues the message
by default. To try to add it to the running turn without stopping that turn,
use `omg chat send "check the logs" --delivery steer`. For a message already
in the queue, find its ID with `omg chat show` and use
`omg chat send-now q1 --delivery steer`. If the agent can't accept a message
mid-turn, the message stays queued. Use `--delivery interrupt` to stop the turn and
send the message next. The older forms `omg chat send "check the logs" --now`
and `omg chat send-now q1` can stop the turn if steering fails, even with Pi.

Claude Code (`--agent claude`, found on the PATH, in `~/.local/bin` or at
`OMG_CLAUDE`) runs with your own settings and sign-in, in the chat's permission
mode (`auto` by default) with `omg` allowed, while publishing still asks in the
chat whatever flags it passes. Codex (`--agent codex`, or at
`OMG_CODEX`) runs as `codex app-server` with your own settings, in the
`workspace-write` sandbox (`on-request` approvals in `auto` and `accept-edits`, or
`untrusted` in `ask`, and `never` in `bypass`); its sandbox can't reach
the engine, so it gets `omg mcp` for this chat, and the same questions come
to the chat. An agent can't answer a chat's questions. Answering `always`
holds for the rest of the chat, kept with it, whichever agent asks again: the
same command or edit, or the same command spending. The chat answers those
from then on, and agents are only told yes once, so nothing is written into
their own settings. Publishing asks every time unless in `bypass`. New chats
start in `auto` by default (configurable via `chat.permission` or `chat.auto`,
and switchable per chat with `omg chat mode` or the composer mode selector):
`auto` answers the agent's questions and spending yes without asking, whichever
agent it is; publishing still asks.

On Windows, the engine warms and refreshes the registry PATH in the
background (on discovery/diagnostics or lookup misses) so newly installed
agents and plugin tools are found without restarting the engine. Child
processes using the inherited PATH also receive the new directories,
including when a command wrapper launches a second program.

Pi (`--agent pi`) comes with OhMyGame and runs as `pi --mode rpc` with its
settings, models and sessions in the engine's `pi/` folder, not your own
`~/.pi`; keys reach it only through its environment. OhMyGame's Pi extension
asks in the chat what Codex would ask: reads, edits inside the project and one
`omg` command on its own go ahead, other commands and edits elsewhere wait for
a yes. Pi already has OhMyGame's Skill and needs a key for a model provider.
`OMG_PI` points at another `pi`.

Other agents come from plugins that declare them and speak ACP (the Agent
Client Protocol): Antigravity (`--agent antigravity`) and OpenCode (`--agent opencode`)
come with OhMyGame, and CodeBuddy Code (`--agent codebuddy`) and Command Code
(`--agent command-code`) install from Plugins › Discover. Each runs once its
program is installed and signed in; `omg chat agents` says how. Each runs with your
own settings and sign-in, gets `omg mcp` and your MCP servers for the chat, and
asks in the chat before steps that change things. Their models, thinking
levels and `/` commands are what the agent lists; plan mode uses the agent's
own when it has one. `OMG_<ID>` (such as `OMG_OPENCODE`) points at another copy
of the program.

## Providers

Providers are the companies whose keys give OhMyGame its models: `omg
providers` lists them, `omg provider key <provider> <key>` sets one (Settings →
Providers does the same). A language model's key goes to Pi through its
environment; a media one's installs its plugin. A company with both keeps one
key: OpenAI's is for Pi's chats and GPT Image alike. Chats with Pi that are
waiting start over when a key changes. `omg provider add <name> <url> [models...]
--api <api> --key <key>` adds a service the list doesn't have: a language model
one (`openai-completions`, `openai-responses`, `anthropic-messages`) goes into
Pi's models, taking the models it lists when none are named; an image one
(`openai-images`) becomes `omg <id> image` and a model `omg gen image` can use.
`omg provider remove <id>` takes it out again.

## Web search

`omg search "<query>"` queries a web search service and returns third-party
page excerpts as data (`search.enabled off` disables it). By default
(`search.provider auto`), each chat is pinned to Exa or Parallel and falls back
to the other on retryable errors (`search.fallback off` disables fallback);
optional keys (`omg search-key <service> <key>`, or `omg search-key --input -` /
Settings → Web search to avoid shell arguments) raise rate limits. Setting
`search.provider custom` queries a Streamable HTTP MCP server at
`search.customUrl` using `search.customTool` (`web_search` by default; the
tool's schema must accept a string `query` and have no other required
parameters) with optional display name `search.customName` and bearer token
(`omg search-key custom`). Custom mode does not fall back to Exa or Parallel on
failure, and changing `search.customUrl` to a different origin or unsetting it
automatically clears the stored custom key.

## Canvas

The canvas keeps the old app's files in `.ohmygame/canvas/`, apart from the
game's own. `omg canvas read` summarizes the canvas, `omg canvas edit` changes
boards, `omg canvas boards` adds, renames, moves and removes them, `omg canvas
import` turns files into typed nodes, `omg canvas gen` runs media nodes in
dependency order, `omg project design` sets the main Markdown design document
agents follow (referenced directly by canvas `document` nodes), and `omg gen`
puts what it makes on a board. `omg canvas board` gives a frontend one board
whole (nodes, lines, the files they made, each node's latest run), and from
then on `canvas.changed` says when the project's canvas files change, whoever
changed them.

## Exit codes

`omg` exits 0 ok, 1 failed, 2 usage, 3 unavailable, 4 sign-in needed,
5 still running (prints the job), 6 outcome unknown, 7 needs `--yes`.
