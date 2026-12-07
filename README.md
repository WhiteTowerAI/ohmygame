# OhMyGame

OhMyGame, rebuilt around its engine (it began as "OhMyGame Next"; the Electron
app it replaces is in this repository's history up to `2e054723`). The engine holds
projects, models, generation, plugins, playtesting, the account and
publishing behind one self-describing command catalog. The `omg` CLI, a web
UI served by the engine, a thin desktop shell, an MCP adapter and anyone's own
client are equal frontends of it, and agents such as Claude Code and Codex use
it the same way people do.

It is in beta. See [the plan](docs/plan.zh-CN.md) (Chinese) and
[decisions](docs/decisions.md). The packages games and plugin pages use
(`@ohmygame/game-sdk`, `@ohmygame/plugin-ui`) and the multiplayer room service
are in [sdk/](sdk/README.md).

## Try it

Needs Node 22.18+, Bun and Rust.

```sh
bun install
bun run omg status            # builds the CLI, starts the engine, shows it
OMG_TEST_ENTRIES=1 bun run omg test echo hi --times 2
bun run omg --help
bun run check                 # typecheck, lint, Rust and TS tests
bun run bench                 # H3 speed targets
```

Projects, generating and moving games around:

```sh
cd some/game && bun run omg init && bun run omg gen image "a pixel spaceship"
bun run omg import            # the OhMyGame app's projects, chats and settings; shows what it would do first
bun run omg export game.zip   # in a project: the files that move with it, without node_modules, .git or .env
bun run omg new copy --from game.zip   # or a game's folder; the new-project dialog takes a drop
bun run omg project rename space-game   # in a project: renames its folder; chats and canvas go with it
bun run omg project forget some/old-game   # off the projects list; the folder stays
bun run omg project cover art/title.png   # the card shows this picture; --auto goes back to the latest playtest
```

The engine keeps its state in `~/.ohmygame` (or `OMG_HOME`) and stops
after 30 idle minutes; `omg stop` stops it now. `omg doctor` checks that this
computer has what OhMyGame needs (an agent, a browser for playtests, the programs
plugins start, a local network address) and says how to fix what it lacks;
`omg doctor --bundle report.zip` adds the engine's log and settings, tokens and
keys taken out, to send with a problem report.

`bun run package` builds one folder for this platform, and a `.tar.gz` of it,
in `dist/`: `bin/omg`, a copy of Node, the bundled engine and Pi, which need
nothing else installed. It then tries the result in a temp home. Set
`OMG_DEFAULT_AUTH_URL`, `OMG_DEFAULT_AUTH_KEY` and `OMG_DEFAULT_CLOUD_URL`
while building to give the package defaults for the three settings below.

`bun run package --desktop` adds the desktop shell (`apps/desktop`, Tauri):
`OhMyGame.app` on macOS, `bin\omg-desktop.exe` on Windows (a release
has it on both). It runs `omg open` and shows the web UI in a window, with a
menu bar or tray icon; closing the window keeps the icon, and the engine keeps
running for agents and phones. `bun run check:desktop` lints and
builds it and tries it in a temp home (not part of `bun run check`: Tauri's
first build takes minutes).

To work on the page with hot reload, run the web UI's dev server
(`OMG_ENGINE_URL=<engine> bun run --cwd apps/web dev`); in a browser, open the
`/login#…` path `omg open --no-browser` prints on its address. In the desktop
window, start the shell with `OMG_DESKTOP_DEV_URL=http://127.0.0.1:5173` and it
opens the dev server instead of the engine's page.

`install.sh` installs a package for the current user (macOS, Linux) into
`~/.local/share/omg`, links `omg` and `ohmygame` in `~/.local/bin` (and the
app in `~/Applications`), and
checks the download's SHA-256; `--uninstall` removes it and keeps
`~/.ohmygame`. Until there are releases, point it at a local build:
`OMG_DOWNLOAD_URL=dist sh install.sh`. `omg update` later fetches a newer package from
the same place (the `update.url` setting), checks it and swaps it in; an
installed engine looks once a day and `omg status` says when there is one.
On Windows, `install.ps1` does the same in PowerShell: the package goes to
`%LOCALAPPDATA%\omg` and its `bin` onto your PATH (`-Uninstall` removes it);
try a local build with `$env:OMG_DOWNLOAD_URL = "dist"; .\install.ps1`.

Releasing: set the version in `packages/engine/src/version.ts` and
`crates/omg/Cargo.toml`, commit, and push a tag `v<version>`. The Release
workflow packages macOS (arm64, x64, with the app), Linux (arm64, x64) and
Windows (x64) and puts them, `install.sh`, `install.ps1` and `SHA256SUMS` on a draft Release; publish it, and
install.sh and `omg update` read it. The macOS packages are signed with the
team's Developer ID and notarized when the repository has the secrets listed
at the top of `.github/workflows/release.yml` (`scripts/sign.ts` does it, from
`OMG_CODESIGN_IDENTITY` and `OMG_NOTARY_*`); without them they are signed ad
hoc, which install.sh is fine with but a browser download of the app isn't. `scripts/release.ts` is what the workflow runs; to
try it here, `bun run release package --tag v<version> --out <folder>`, then
`bun run release collect <folder> --tag v<version> --platforms darwin-arm64`
and `OMG_DOWNLOAD_URL=<folder> sh install.sh`.

## Layout

| Path | What |
| --- | --- |
| `packages/protocol` | Types and constants shared by every frontend |
| `packages/engine` | The engine: catalog, jobs, events, HTTP server |
| `packages/client` | TypeScript client for web UI, MCP adapter and scripts |
| `crates/omg` | The `omg` CLI, generated from the catalog |
| `apps/web` | The web UI, served by the engine |
| `apps/desktop` | The desktop shell (Tauri): a window on the web UI and a menu bar icon |
| `scripts/` | `package.ts`: the folder people install; `release.ts`: what a release tag runs; `desktop.ts`: checks the shell |
| `experiments/` | One folder per hypothesis, with its result |
| `docs/` | Plan, decisions, research |

## The protocol

Plain HTTP and JSON on 127.0.0.1, with a bearer token from
`<home>/run/endpoint.json` (readable only by you).

| Request | Answer |
| --- | --- |
| `GET /v1/health` | No token needed |
| `GET /v1/catalog` | Every entry: command, risk, input schema |
| `POST /v1/call/<entry>?wait=<ms>&yes=1` | A result, a running job, a preview to confirm, or an error |
| `GET /v1/jobs/<id>?wait=<ms>` | The job, once done or when the wait ends |
| `POST /v1/jobs/<id>/cancel` | Cancels it |
| `GET /v1/events?since=<id>` | Server-sent events; `x-omg-boot` names this run of the engine (ids start at 1 again in the next) and `x-omg-oldest` the oldest event still kept. While one is open the engine doesn't stop for being idle |
| `GET /v1/files?root=&path=` | A file of a known project, for `<img>` |
| `PUT /v1/uploads` | Keeps a file the page sends (a game's ZIP) for `omg new --from`, which removes it |
| `GET /v1/project-export?root=` | A known project as `omg export` packs it, for the page to download |
| `POST /v1/login` | Trades `omg open`'s one-time code for the web UI's cookie |
| `POST /v1/pair` | Trades `omg pair`'s code for a paired device's cookie (network listener only) |
| `GET /auth/callback/<id>` | Where the browser comes back after `omg login github` (this computer only) |

Signing in and sharing need three settings, the public values OhMyGame's
builds use: `omg config set auth.url …`, `auth.key …` and `cloud.url …`. A
package built with defaults has them already; `omg config set` still wins,
and `omg config unset` goes back to the default.

The sign-in is kept in the system's keychain (macOS Keychain, or the Secret
Service through `secret-tool` on Linux), one item per engine home, else in
`<home>/account.json` readable only by you. `OMG_KEYCHAIN=file` keeps it in
the file; `OMG_KEYCHAIN=<path>` uses that macOS keychain file.

Chats with coding agents (experimental): `omg chat send "<message>"` talks
to the project's latest chat; `omg chats`, `omg chat show`, `stop` and
`answer` do the rest. The engine runs the agent and puts what it says and
does on the event stream (`chat.status`, `chat.item`, `chat.delta`); when it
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
`/<name>` runs one. `--images <file>` (or a
`data:` URL from a browser, up to 4, 5 MB each) sends pictures; they are kept
in the chat's folder and the agent is told where. A turn that changes files
ends with a changes item: `omg chat diff [item] [file]` shows what it did, line
by line, and `omg chat undo` / `redo` take it back or put it again.

Claude Code (`--agent claude`, found on the PATH, in `~/.local/bin` or at
`OMG_CLAUDE`) runs with your own settings and sign-in, in `acceptEdits` mode
with `omg` allowed: it asks in the chat before other commands, and the engine
asks there before anything an agent does from a chat spends credits or
publishes, whatever flags it passes. Codex (`--agent codex`, or at
`OMG_CODEX`) runs as `codex app-server` with your own settings, in the
`workspace-write` sandbox with `on-request` approvals; its sandbox can't reach
the engine, so it gets `omg mcp` for this chat, and the same questions come
to the chat. An agent can't answer a chat's questions. Answering `always` to
a spending question lets that command spend for the rest of the chat (until
the engine restarts); publishing asks every time.

Pi (`--agent pi`) comes with OhMyGame and runs as `pi --mode rpc` with its
settings, models and sessions in the engine's `pi/` folder, not your own
`~/.pi`; keys reach it only through its environment. OhMyGame's Pi extension
asks in the chat what Codex would ask: reads, edits inside the project and one
`omg` command on its own go ahead, other commands and edits elsewhere wait for
a yes. Sending a queued message now puts it into Pi's running turn instead of
stopping it. Pi already has OhMyGame's Skill; it needs a key for a model
provider. `OMG_PI` points at another `pi`.

Other agents come from plugins that declare them and speak ACP (the Agent
Client Protocol): Gemini CLI (`--agent gemini`), OpenCode (`--agent opencode`)
and Antigravity (`--agent antigravity`) come with OhMyGame and run once their
program is installed and signed in; `omg agents` says how. Each runs with your
own settings and sign-in, gets `omg mcp` and your MCP servers for the chat, and
asks in the chat before steps that change things. Their models, thinking
levels and `/` commands are what the agent lists; plan mode uses the agent's
own when it has one. `OMG_<ID>` (such as `OMG_GEMINI`) points at another copy
of the program.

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

The canvas (experimental) is OhMyGame's own: the same `canvas/` files, so a
project opens in both. While generation comes from the OhMyGame app's daemon,
that daemon writes them: `omg canvas read` summarizes the canvas, `omg canvas
edit` changes boards, `omg canvas boards` adds, renames, moves and removes
them, `omg canvas gen` runs nodes, `omg canvas documents` and `omg canvas
document` read and change its documents and the main design document agents
follow, and `omg gen image` puts what it makes on a board. `omg canvas board` gives a frontend one board whole
(nodes, lines, the files they made, each node's latest run), and from then on
`canvas.changed` says when the project's canvas files change, whoever changed
them.

`omg` exits 0 ok, 1 failed, 2 usage, 3 unavailable, 4 sign-in needed,
5 still running (prints the job), 6 outcome unknown, 7 needs `--yes`.
