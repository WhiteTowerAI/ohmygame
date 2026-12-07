# Decisions

Newest first. Each entry: the decision, why, and what it replaces.

## 2026-12-05

- **The big pieces are set in [foundation.zh-CN.md](foundation.zh-CN.md):**
  Pi ships by default as the third agent, driven like the other two over
  RPC; language-model providers are configuration handed to Pi, media
  providers are plugins, one Providers page shows both; plugins get icons,
  Skills and a GitHub index, and the builder is a plugin project in the web
  UI; a Skills section in the sidebar; panels as flexible as OhMyGame's; a
  subscription goes through a cloud relay speaking OpenAI and Anthropic
  formats, reached by a local gateway that adds the account's token. Why:
  the maintainer wants the foundations in place before small polish, and
  people without a Claude or ChatGPT subscription to be able to use Next.
  Replaces "no agent of our own" only in that Pi is shipped; the engine still
  holds no agent code.

- **A plugin is one more frontend of the catalog: entries, pages in places,
  and the entries it uses.** Pages go in the sidebar, Settings, the project
  or Home; the sidebar can be customised; `uses` (shown at install) lets a
  page or `host.call` reach other entries, paid and public ones through the
  same confirm card as an agent's; project calls may use the project folder
  directly. Keys never reach a plugin, pages stay sandboxed. Why: "only your
  own entries" was what kept plugins from usage dashboards, model routing or
  a better project page; richness should come from the catalog growing, not
  from a plugin API per feature. Replaces "its panel can only call its own
  entries" above.

- **Hosts bind to keys, not to the plugin.** Requests without a key, from
  `host.fetch` or a page, may go to any https address; each secret names the
  hosts it may be sent to. Why: Node can't keep a plugin off the network, so
  the `network` list only ever guarded where keys go; Figma and Chrome allow
  any host when it is said, VS Code doesn't limit it.

- **Generation goes through entries with `provides`; a model's abilities are
  its entry's input schema.** `omg gen <media>` and `omg models <media>` become
  the engine's own entries: they list every `provides` entry's `model` enum
  (as `<plugin>/<model>`) plus the old daemon's models while it is connected,
  route a run to the right entry, and do `--save-as`, jobs and
  the spending question in one place. Codex Image is the engine's own entry
  (`codex/codex-image`), reusing the chat's Codex app-server driver, and the
  default image model when Codex is installed. The first providers to port are
  fal (image, video and 3D behind one key) and OpenAI images. Why: one way to
  describe a model for the CLI, MCP, agents and the canvas, instead of the old
  manifest's dozens of capability fields; the old daemon becomes only the bridge
  for old plugins. Replaces "Model abilities come from a `models` entry" in the
  plugin entry below.

- **A plugin's code can't read the engine's keys, files or environment; its
  panel can only call its own entries.** The child Node process runs with
  `--permission`, reading its own folder and reading and writing its
  `host.data` folder, with an empty environment; it writes to the project only
  through `host.save` and `host.write`. Node can't keep it off the network, so
  keys are the line: the plugin writes `{{secret:name}}` and the engine fills it
  in only on requests to hosts the manifest lists (redirects checked hop by
  hop). The panel is one HTML file in a sandboxed `srcdoc` frame
  (`allow-scripts allow-forms`, no origin) that calls the plugin's own entries
  by `postMessage`; the page passes its colour tokens in. Why: installing a
  plugin is trusting code, so what it can take must be small and visible at
  install. Replaces "the project; saving media" in the entry below with
  `host.save`, `host.write`, `host.read` and `host.data`. A `models` entry and
  `provides` reaching `gen` and the canvas are still to do.

- **A plugin is a folder with `omg-plugin.json`: catalog entries, and optionally
  Skills, a web panel and templates.** Entries are an ES module exporting entry
  definitions like the engine's own, run in a child Node process per plugin with
  a small `host` (fetch limited to the declared hosts, with the key added by the
  engine; progress; the project; saving media). A provider is an entry with
  `provides: "image" | …`, an asset source one with `provides: "assets"`; an MCP
  server can stand in for the module. Secrets live in the keychain; installing
  shows the hosts, secrets and riskiest entry and needs `--yes`. Why: the 39
  plugins in the plugin repository use 13 of the old system's contribution
  points, four of them for two thirds of the uses, and all of those fit
  (experiments/H10/RESULT.md). Model abilities come from a `models` entry, not
  the manifest. Coding agents, hooks, themes and the unused preview and canvas
  points are left out. Replaces nothing yet; old plugins still work through the
  bridge.

## 2026-12-04

- **The web UI copies OhMyGame's: its tokens, components and layout.**
  The maintainer saw Next's pages (PawKit components with our own look) and
  found them too far from what they pictured. Next may replace the app, so
  it should look and work the same: `src/renderer/ui/` is ported from the
  main repo and the pages follow the app's shell, project panels, timeline
  and composer. Replaces "PawKit's React components for the web UI" below.
  `scripts/ohmygame-ui.ts` does the copying from the main repo's `origin/dev`
  with `git show`: `ui/`, the icons, the logo and fonts as they are, and of the
  page styles only the rules whose classes the web UI names (`ohmygame.css`,
  about a tenth of them). Copied files are never edited, so running it again
  takes the app's newer look; Next's own rules go in `next.css` (now `app.css`). Text goes
  through `t()` with the app's keys, English only for now.

- **The canvas uses OhMyGame's own canvas files unchanged, and the legacy
  daemon is their only writer while Next generates through it.** Boards,
  documents, tables, the asset registry and generation records stay as the
  main repo's canvas rebuild defines them, so a project opens in both. The
  legacy daemon already puts what it generates on a board (seen in every H9
  game), so Next writing the same files would race its canvas lock. Agents and
  the web edit through the bridged `canvas_edit` and run nodes with
  `generate_canvas_media`; Next adds only `canvas_board` (a structured read of
  the files for the UI) and a `canvas.changed` event from watching the
  folder, which catches every writer. Next takes over writing, with the
  ported `canvas-core`, when it has its own generation (`docs/canvas.zh-CN.md`).
  Since done; the files have moved into `.ohmygame/canvas/` (2026-12-07, below).
- **The web canvas uses React Flow (`@xyflow/react`).** The old editor does;
  panning, zooming, edges and selection aren't worth writing again.

- **Chat drives the installed CLIs: Claude Code through `claude -p`
  stream-json, Codex through `codex app-server`; not the Claude Agent SDK.**
  The SDK (0.3.336) is tied to one CLI release and carries its own copy of
  Claude Code, 410 MB unpacked on darwin-arm64, against Next's 41 MB package;
  it speaks the same stream-json underneath. `codex exec --json` can't take a
  second message or hand approvals over. Both chosen ways continue in one
  process, stop within 10 ms and pass their approval requests to us (H9).
- **Every agent is an `AgentDriver` (`chat/driver.ts`): a required core and
  optional abilities (M25 task 2).** The core is what Claude Code and Codex
  both do today and Pi must do too: `start` a process for a chat (resuming
  the agent's own session), `send` a turn, `stop` it, `close`; report text,
  tool steps with a `ChatStep`, confirmations, usage and the end of a turn
  through a `DriverSink`; list `models`; say whether it's `installed`, how to
  `install` it and its `version`; give one tool-less `answer` for naming.
  What only some agents can do is an optional method, added with the first
  driver that really has it and the code that uses it, never as a stub: the
  `/` commands that work (`commands`), a message into a running turn
  (`steer`), compacting the context (`compact`). The chat module and the page
  offer a feature only when the chat's driver has it, so a missing ability
  is an absent button, not an error. A driver translates; it never runs a
  model or a tool loop of its own.
- **Pi is the third driver: the `pi --mode rpc` in the engine's
  dependencies, run by the engine's Node, its folder `<home>/pi` (M25 task
  4).** Settings, `models.json` and sessions stay there, never in the
  person's own `~/.pi`; keys reach it only through the environment
  (`models.json` names a `$VARIABLE`). A session resumes from its file only
  when that file is for the same project folder (Pi runs a session where it
  started); otherwise the chat starts Pi over, as Codex does with a lost
  thread. Pi's extensions aren't turned off (`-ne`): its folder is Next's,
  so only Next's own are there. `OMG_PI` points at another `pi`.
- **Providers are a list in the engine, one key per company (M25 task 8).**
  `providers.ts` lists the companies Settings offers: a language model part is
  Pi's provider and the variable it reads (`OPENAI_API_KEY`), a media part is
  the bundled plugin and which of its secrets is that key. Keys are kept like
  the sign-in (`provider-keys.json` or the keychain); Pi gets them through its
  environment when it starts, never in its files (not `auth.json`, which
  would put them on disk), and the plugins module reads the provider's key in
  place of the plugin's own secret, so `omg plugin config openai apiKey` and
  `omg provider key openai` change the same key. A key a plugin had before is
  moved to its provider when the engine starts. A changed key drops Pi's
  model list and starts its waiting processes over (a working one after its
  turn), since a process keeps the environment it started with. A media
  provider's first key installs its plugin. Pi alone with no key fails the
  doctor's Agents check (`agents.noKey`), which sends the page to Providers.
  The list is short on purpose (16 companies Pi or a bundled plugin already
  speaks); task 9 adds the rest as custom providers.
- **Custom providers: Pi's models.json for language, an engine entry for
  pictures (M25 task 9).** `omg provider add` keeps the service in
  `<home>/providers.json` (name, address, API, models) and its key with the
  others. A language model one is written into Pi's `models.json` with its key
  as `$OMG_PROVIDER_KEY_<ID>`, which Pi's environment carries (a stand-in when
  it needs none, as Pi offers models only with a key); the rest of that file is
  left as it is, and one that can't be read stops the change instead of being
  overwritten. Its models are the ones named, else what `<url>/models` lists
  (100 at most). An image one is an entry of the engine's own, `<id> image`,
  that calls the OpenAI-compatible `/images/generations` (b64 or a URL back),
  so `omg gen image` and the canvas list it like a plugin's model; image
  models must be named, as `/models` lists chat models too. Ids come from the
  name and never take one of Pi's own providers or another entry's command.
  OhMyGame's custom provider dialog fetches and picks models, sets limits and
  thinking per model; Next asks for names and leaves the rest to Pi's
  defaults until someone needs more.
- **Pi ships in the package with OhMyGame's Skill (M25 task 7).** The
  package carries Pi's bundled CLI with `jiti` (its extension loader) and
  photon-node (images), +14 MB unpacked, +3.3 MB compressed, so a chat works
  with nothing else installed once a key is in. Pi gets `skills/ohmygame`
  with `--skill` on every start instead of a setup step; `omg setup` with no
  agent named picks Claude Code, then Codex, then Pi.
- **Pi asks what Codex would ask, through OhMyGame's extension (M25 task
  5).** Pi has no approvals of its own. `confirmExtension` (`chat/pi.ts`)
  lets reads, edits inside the project and one `omg` command on its own go
  ahead, and asks about every other command, edits elsewhere and other tools
  unless their annotations say they only read. The question goes out as
  `ctx.ui.confirm` with the tool and its target as JSON; the driver words it
  as a card like Claude Code's ("Run rm -rf build") and keeps "always" for
  the same tool and target while the process runs. The extension is the
  function's own source, written into Pi's folder on start, so the bundled
  engine carries no extra file.
- **The `/` menu lists only commands that run in a chat (M25 task 6),
  asked from each agent's program without a model request.** Tried for
  real: Claude Code 2.1.336 runs a project command, a Skill and `/compact`,
  `/context`, `/usage` in `claude -p`; its other built-ins are for its
  terminal (`/color` answers but does nothing here), so only those three are
  offered, with its Skills and commands (`initialize`'s `commands`). Codex
  0.172.0's app-server runs no `/` commands, but takes a Skill as a turn
  input: `/<skill>` goes as `$<skill>` with the Skill attached (`skills/list`,
  enabled ones), as its own app does. Pi's `get_commands` (templates, Skills
  as `skill:<name>`, extensions' commands) without the built-in extensions'
  `/mcp`, `/llama`, which need its terminal's dialogs. Pi loads a project's
  `.agents/skills` only once the project is trusted, which RPC can't ask and
  would also run the project's `.pi` extensions, so Next passes that folder
  with `--skill`. The engine keeps a list 30 seconds; the page asks once per
  agent while open.
- **"Send now" steers when the agent can (`steer`, `steers`).** A queued
  message sent now goes into the running turn, read after the agent's
  current step, instead of stopping it; both sends end with that turn.
  When the agent no longer takes it (the turn just ended), it stays first in
  the queue and goes as the next turn. Other agents still stop and send.

- **The chat driver is an engine module, one CLI process per chat.** Web and
  phone can't start local processes; the engine already runs, streams events
  and pairs phones. It translates and forwards, with no model calls and no
  tool loop, so agents still use the engine through `omg`. Our record lives
  in `.ohmygame/chats/`; the agent keeps its own context and resumes it.
- **One way to confirm: a `confirm` item on the event stream (`chat.item`),
  answered by `chat_answer`, first answer wins.** It carries the agent's own permission requests and,
  for calls made from a chat (`OMG_CHAT`, forwarded by `omg` as a header),
  the `paid`/`public` entries' previews: there `--yes` doesn't count and the
  person decides. A UX rule, not a security boundary.
- **`--wait 0` exits 0 when the work started; exit 5 stays "waited and it's
  still running".** Asking not to wait and getting a job is success; in a
  chat a non-zero exit shows as a failed step (H9 comparison). `omg job
  wait|get|cancel` take several ids with one shared wait, so waiting for
  three images is one `omg` command an agent's allow rule covers.
- **A paid entry may say what it runs on (`cost`): the model, and whether it
  is free for the person.** A free one (Codex Image, OhMyGame's daily 3D
  quota) runs without asking; a paid one's card names the model and nothing
  more. A sentence on who pays (2026-12-07 review) was noise: no agent app
  says it, and we don't know other providers' prices.
- **Paid asks in a chat can be answered "Always"; public ones can't.**
  "Always" allows that entry for the rest of the chat (kept in memory while
  the engine runs) and answers the chat's other open asks for it, so three
  images generated in parallel take one click (H9 comparison: 5 asks down to
  3). Publishing stays one yes per call: it can't be taken back.

- **The desktop shell reaches the engine only through `omg`.** It runs `omg
  open --no-browser` for a signed-in address (which starts the engine) and
  shows it; no engine code in the shell, so it stays a few hundred lines and
  the CLI's way of finding and starting the engine is the only one. Closing
  the window hides it; Quit leaves the engine running for agents and phones
  until it stops itself when idle. The engine's own pages open in more
  windows sharing the session; anything else (a game's preview, a shared
  link) goes to the default browser.
- **The desktop shell is Tauri 2, and holds only what the OS gives.** Of the
  old preload's 98 methods, 23 stay in a shell (starting the engine, window,
  menus, menu-bar icon, folder picker, notifications, its own updates); the
  rest are engine entries, plain web or dropped (H8). A minimal Tauri shell is
  5 MB and 163 MB of memory against Electron's 289 MB and 345 MB, opens a
  page as fast, and is Rust like `omg`. The cost: games in the shell run in
  WebKit while `omg play` uses Chromium. The web UI must work in WebKit for
  iPhones anyway, the shell keeps "Open in browser", and being thin it can
  switch to a Chrome `--app` window if the difference starts to matter.
- **The sign-in goes in the system keychain through its command-line tools,
  else the private file.** `security` on macOS and `secret-tool` on Linux,
  with the session passed on stdin, never as an argument others could see
  in `ps`; no native module to ship (H6). One item per engine home (the
  home's path is the account), so test homes never meet the real one. A
  session that made it into the keychain is removed from the file; when the
  keychain can't be used (no keyring, locked, no desktop session) the file
  stays, as before. Read on first use, so the engine's start doesn't wait.
- **`install.sh` installs per user and edits nothing it didn't make.** The
  package goes to `~/.local/share/omg` with links in `~/.local/bin`, so no
  admin rights; it prints the line to add to the PATH instead of editing
  shell files, leaves an `omg` that isn't its own link alone, and checks the
  download's SHA-256 before changing anything. Uninstalling keeps
  `~/.ohmygame-next`: settings and sign-in are the person's, not the
  program's. Plain POSIX sh, tested under macOS's sh and dash.
- **A package's defaults live in `defaults.json` beside the bundled engine,
  under the stored setting and the environment.** Written by `bun run
  package` from `OMG_DEFAULT_*` variables, so the values stay out of the
  repository as in the old app's builds; only `auth.url`, `auth.key` and
  `cloud.url` may have one. A file instead of values compiled into the
  bundle: anyone can see what a package ships with, and the CLI's `config
  list` marks them `(default)`.
- **`omg` finds the engine and Node from its own real path** (`bin/omg` →
  `lib/omg/...`), after `OMG_ENGINE` and `OMG_NODE`, so a symlink in
  `~/.local/bin` works and no Node needs to be installed.
- **Ship the engine as a bundle plus a copy of Node, not as a single
  executable.** H6 built it three ways: all start cold in under 0.2 s and
  download as 29–41 MB. A Node single executable gains nothing over this and
  costs CommonJS-only bundling, postject and re-signing. `bun build
  --compile` is smallest (29 MB, 40 MB less memory), but runs the engine on
  Bun while every test runs on Node: under Bun, one of 95 tests failed
  because `os.homedir()` ignores a changed `HOME`. Revisit if size starts to
  matter. playwright-core ships as files next to the bundle: bundled, it
  loads its own `package.json` from the build machine's path.
- **Sharing is publishing: `omg share` uploads the version and lists the
  game in the community; there are no unlisted shares (M24 task 13).** The
  maintainer's call, as OhMyGame's Publish does it: an unlisted link would
  make the cloud free hosting. Every share puts the listing back (`PUT
  /v1/games/<id>/listing`, after the upload, since the cloud won't list a
  game with no version), so a game taken out on the website returns with its
  next version. A game made for a share the cloud won't list is deleted
  again. `omg publish` and `omg unpublish` are gone; `omg unshare` deletes.
  This replaces the M4 decision that `omg publish` lists and `omg unpublish`
  unlists. The CLI and MCP print a result's links and files after its text
  only when the text doesn't already give them, so the link shows once.

- **Pages word `omg doctor` themselves, by each check's `code` (M24 task
  14).** A check keeps its English `detail` and `fix` for the terminal and
  agents, and adds `code` (`lan.ok`, `plugin.missing`, …) and `values` (the
  address, version, programs) so a page can say it in the person's language;
  a page falls back to `detail` for a code it doesn't know. A plugin's own
  words (a program's `about`) stay as written. Engine error messages stay
  English: there are close to three hundred, agents read the same ones, and
  translating them would need a message catalog; the web says the frequent
  structured ones itself (sign-in, page names, confirmations).

- **A share's title and description go up with it, and its page name is
  `omg share-name` (M24 task 22).** As OhMyGame's publish dialog: `omg share
  --title --description` sets them on the first share (`POST /v1/games`) and,
  for a game already in the cloud, with `PUT /v1/games/:id`, always both,
  since a description left out is cleared there. `.ohmygame/share.json`
  keeps them for the next share's form. The page name is its own `public`
  entry: the preview asks `GET /v1/game-names/:name` and says whether the
  name is taken, reserved or against the rules; `--yes` sets it (`PUT
  /v1/games/:id/name`), and the old address keeps leading to the game until
  the next rename. It is `share-name` rather than `share name` because a
  command can't be both an entry and the start of another.

- **`omg share` is a `public` entry: without `--yes` it previews, and the
  preview replaces `--dry-run`.** A shared game is on the internet for
  anyone, which is what `public` means ("visible to other
  people; previews unless --yes"). The preview lists files and sizes and the
  account it shares as, without building or the network. The first share
  makes the game (`POST /v1/games`, named after the page's `<title>`, which
  `omg new` now sets to the folder's name) and uploads a version; the game
  id, account and link go in `.ohmygame/share.json`, so sharing again is a
  new version behind the same link. A game shared from another account, or
  deleted in the cloud, is made anew. `omg unshare` deletes it (also
  `public`). The cloud's address is the `cloud.url` setting
  (`OMG_CLOUD_URL`), like the sign-in service's. Renaming a shared game is
  left for when someone asks. `omg shares` (M15) lists the account's games
  from the cloud (`GET /v1/me/games`, which OhMyGame's account page uses),
  matched to projects here by their `share.json`; `omg unshare --game <id>`
  takes one down from anywhere, so a game shared from another computer can go
  too. Settings show both.

- **Sharing packs games by OhMyGame's rules, in a zip the engine writes
  itself.** A static game shares its folder; a game with package.json runs
  its build script (npm, or bun, pnpm or yarn by lockfile) and shares dist/,
  build/ or out/. Left out: every dotfile and dot folder (so `.ohmygame/`,
  `.git`, `.env`), node_modules, symlinks, and at the root ohmygame.json,
  AGENTS.md and CLAUDE.md. Unlike OhMyGame, the engine doesn't install
  dependencies itself (that is the network and the agent's job; the error
  says which command), and doesn't yet shrink media or rewrite manifest.json
  (cloud saves, multiplayer): none of Next's games use the SDK yet. The zip
  is ~100 lines on `zlib.crc32` instead of a dependency, with fixed
  timestamps so the same files give the same zip; up to 100 MB, as the cloud
  takes.

- **The sign-in service's address and public key are settings
  (`auth.url`, `auth.key`, or `OMG_AUTH_URL`, `OMG_AUTH_KEY`), not in the
  source.** OhMyGame keeps them out of its repository too (GitHub variables,
  set at build time); M5's build gives Next its defaults the same way. Until
  then `omg login` says what to set. Signing out ends only this engine's
  session (`scope=local`), not the person's other devices. The web UI loads
  the account control a second after the page: earlier, its popover code and
  request cost a phone's first screen about 40 ms (H3).

- **The engine holds one account session, signed in by browser (PKCE to
  `127.0.0.1`) or by emailed code; no device code.** Production Supabase has
  email, GitHub and Google on; the old desktop app already returns OAuth to a
  random loopback port, so the allow list takes it. Paired devices use the
  computer's session, and sign in by emailed code when there is none: a
  phone can't take a callback to the computer's loopback address. The
  session lives in `<home>/account.json` (owner only) until M5 moves it to
  the system keychain. See [H7](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/experiments/H7/RESULT.md).

- **Phones pair per device and reach the engine on the local network only
  while one is paired.** `omg pair` starts a listener on this computer's
  private IPv4 address and shows a QR code and an 8-character code (5
  minutes, once; 5 wrong codes in a row drop all open codes). A paired
  device gets its own long-lived HttpOnly cookie; the engine keeps only its
  SHA-256 in `<home>/devices.json`, along with the port, so phones find the
  engine again after a restart. The listener refuses the engine token, any
  Host but its own address (DNS rebinding), and applies the web UI's
  origin and header rules. Previews get a second address there, for paired
  devices only. The engine doesn't stop for being idle while a device is
  paired; `omg unpair` of the last one stops listening. Plain HTTP on the
  network is a known gap: pair on networks you trust; HTTPS needs a
  certificate story (later, with M5's installer).

- **The web UI signs in with a one-time code turned into a cookie, and gets
  images from a documented read-only route.** `omg open` opens
  `/login#<code>`; the page trades the code for an HttpOnly, SameSite=Strict
  cookie and drops it from the address. `GET /v1/files?root=&path=` serves
  files of registered projects only, with the preview server's rules, for
  `<img>` tags that can't send headers. Both are protocol, open to every
  client. Sketches and the rest of the UI's choices: [design](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/design.zh-CN.md).
  Since M36 a page left open survives the engine: the cookie lasts 30 days,
  and the engine keeps only its SHA-256, with the port it listened on, in
  `<home>/web.json` (owner only), as it does for paired devices, and takes
  that port again when free. An open event stream keeps the engine from
  stopping for being idle. The page's stream comes back by itself and
  catches up from the last event it saw; when the engine started again or
  no longer has every missed event, the page reads its state again.
- **Transparent sprites are made on this computer: `omg image cutout` and
  `omg gen image --transparent`** (`--transparent` was removed on 2026-12-07; see
  that day's entry on generation not changing prompts). Image models don't give alpha, a fresh
  setup has no background-removal model, and in H1 every agent keyed colors
  out by hand. `--transparent` asks for a flat magenta background and removes
  it: flood fill from the edges (the sprite's own magenta stays), edge alpha
  from the nearby solid color, background tint taken out. Pure-JS codecs
  (pngjs, jpeg-js) rather than sharp, so packaging (H6) has no native module
  to carry for this. A failed cutout never fails the paid generation.
- **`omg play` renders WebGL on the GPU on macOS (`--use-angle=metal`).** The
  headless shell otherwise falls back to SwiftShader: 2.6 fps against 63 for
  a three.js scene, and 17–28 s against 8–13 s per heavy 3D playtest (H5).
  Other systems keep software rendering until measured; CI has no GPU. A step
  that can't be done now ends the steps and keeps the report instead of
  failing the whole playtest.
- **The engine owns projects; the old app learns of one when a bridged
  command first needs it.** `omg init` writes `ohmygame.json` as
  `{"type": "general"}`, the old app's own format for a web game, so the old
  app accepts the folder; Next will define its own fields when it needs them.
  (Since 2026-12-07 it writes `{}`: the old app is replaced, and nothing reads
  `type`; a project page follows what is in the folder.)
  `omg new <folder>` copies a small playable template with the playtest hook.
  A bridged call that answers "no project" while the folder has the file
  registers it (`POST /projects`) and runs again; nothing ran the first time,
  so the retry is safe even for paid calls. Replaces the bridge's own `init`.
- **`--save-as` on media commands copies the result into the project.** The
  old tools name the saved file in their text ("… saved to <path>",
  "Saved <path>"); the bridge copies it, keeps the real extension and says
  when it differs, and refuses targets outside the project. In H1 every agent
  copied files by hand.
- **`omg play` drives the system's Chromium through playwright-core; no
  browser ships yet.** Order: `OMG_BROWSER`, a Playwright headless shell
  already downloaded, then installed Chrome, Chromium, Edge or Brave. Without
  one, the error says to install Chrome or Edge (it said `npx playwright
  install chromium-headless-shell` until 2026-12-07: people don't have npx);
  CI installs the headless shell. Bundling a browser is an H6
  question. Each call launches its own browser (about 5 s for a short run)
  and closes it; screenshots go to `.ohmygame/playtest/` (last 10 runs).
  Steps are one ordered list (`--step "hold Space+ArrowLeft 1500"`), parsed
  before the browser starts.

- **H1 round one holds; M2 starts with headless playtest.** All three arms
  made a playable game in 3.5–4.5 minutes with exactly the three generations
  needed. Every arm wanted to playtest and couldn't, so the bridge hides the
  desktop-only tools (`game_use`, `panel_screenshot`, `browser_use`) and M2's
  first task is Next's own headless playtest.

- **`omg mcp` is part of the Rust CLI**, not a separate TS adapter: one
  binary to install, and it starts the engine like any other command. Tool
  names are command paths (`gen_image`); slow calls return a job id for
  `job_wait` (45 s waits, under Codex's 60 s timeout); public tools take
  `yes`; an error's `next` command is translated to a tool name when one
  exists. Read-only tools carry `readOnlyHint`. Codex needs
  `default_tools_approval_mode = "approve"` on the server in `exec` mode
  (measured with codex-cli 0.172.0); `omg setup codex` writes it. Public
  actions still only preview without `yes`, which Next enforces itself.

- **The legacy bridge goes through the old daemon's `/external-mcp`, not its
  233 app routes.** That surface is already shaped for agents: 18 tools with
  schemas, jobs that outlive a request, and project choice by folder (roots).
  Next runs the old daemon as a child (own data folder, port, token, IPC
  channel so it dies with the engine), keeps one MCP session per working
  folder, and turns each tool into an entry with a Next command name
  (`gen image`, `models`, `canvas init`...). Unknown new tools appear under
  `omg legacy`. Old jobs are followed inside a Next job; cancelling the Next
  job sends `cancel_job`. Paid calls are never aborted mid-request, because
  the old daemon would keep generating without telling us the job id. Only
  `init` uses an app route (`POST /projects`).
- **Engine modules and replaceable catalog groups.** A module (the bridge
  now) adds entries and owns processes; `replaceGroup` swaps its entries at
  runtime and the engine rewrites `catalog.json` and sends
  `catalog.changed`. `GET /v1/catalog?settle=ms` waits for modules still
  loading, so the very first `omg gen image` works.
- **`omg config` with known keys only** (`legacy.root` for now, overridable by
  env). Path settings resolve against the caller's folder.

- **`--json` is output only; `--input` takes JSON input.** Global `--json`
  (print the engine's answer) and an entry's `--json <object>` (give input)
  collided. Following gh, `--json` means output. `--input` takes an inline
  object (starts with `{`), a file, or `-` for stdin. The engine refuses
  entries whose properties would turn into a global flag (`json`, `yes`,
  `wait`, `no-start`/`start`, `help`, `version`, `input`) or into the same flag
  as another property.
- **Entries get their job id** (`CallContext.jobId`), so `status` and `stop`
  count other running jobs, not themselves.
- **The engine re-exports `Type` from typebox.** Entry authors import from the
  engine only; it also keeps typebox out of every other package's
  dependencies.
- **`@omg/client` is browser-safe; `@omg/client/node` finds the local
  engine.** Starting the engine stays the CLI's job, so the SDK never spawns
  processes. `client.run()` follows jobs to the end; previews and errors
  become `ConfirmRequired` and `EngineCallError`.
- **M0 speed (H3):** warm reads p50 2 ms, cold autostart 184 ms. Both targets
  are met with room; CI runs the benchmark and fails on a miss.

- **Claude owns the project.** The maintainer handed every decision and
  long-term upkeep to Claude. Plan questions are now settled here, not asked.
- **The CLI is Rust; engine, SDK and web stay TypeScript.** Measured in
  `experiments/cli-runtime`: Rust p50 1.6 ms at 0.8 MB, Go 3 ms at 5.7 MB, a
  Bun-compiled binary 11 ms at 62 MB, bundled Node 20–37 ms. The CLI is
  catalog-driven, so new capabilities need no CLI code. A second language also
  keeps the protocol language-agnostic, which third-party frontends need.
  Contract drift is caught by end-to-end tests of the Rust CLI against the TS
  engine. Replaces the earlier "TypeScript for the engine and clients".
- **Command `omg`, alias `ohmygame`.** Short to type; the npm packages that
  also use `omg` are niche, and the alias always works.
- **PawKit's React components for the web UI**, with tokens overridden for
  flat surfaces and outlined fields.

- **Start an experiment instead of evolving OhMyGame in place.** The
  maintainer wants an engine-first, AI-native rebuild without compatibility
  costs; it replaces OhMyGame once mature. Replaces the main repo's
  `docs/cli-plan.zh-CN.md` draft, which stays there only as reference.
- **TypeScript for the engine and clients.** Plugins, Pi, provider SDKs, Vite
  and the game SDK are all JavaScript; the binary carries a JS runtime anyway.
  Startup time is not the bottleneck: agent turns take seconds.
- **Plain HTTP and JSON, not MCP or JSON-RPC, as the protocol.** Any client
  (curl, browser, phone) can use it; MCP becomes an adapter. Codex's sandbox
  blocks 127.0.0.1 and Unix sockets (codex-cli 0.172.0, measured), so Codex
  keeps an MCP adapter.
- **Arguments first, JSON input only for objects.** Microsoft's July 2026
  experiment found whole-JSON input 4–11× more expensive and less reliable for
  smaller models.
- **Default output is short text, `--json` on request.** clig and the CLI
  Agent Spec disagree; H1 will measure both.
- **No compatibility with OhMyGame's plugin format.** The maintainer considers
  it immature and oversized. The legacy bridge keeps old plugins usable
  meanwhile; H10 designs a smaller extension model.
- **No Skill without a failing baseline; evaluate Skills with `claude plugin
  eval`.** Superpowers, skill-creator and Anthropic's docs agree on
  test-first Skills; Claude Code has no built-in self-improvement loop
  (anthropics/claude-code#57830 closed as not planned).
- **PawKit's rules for UI, with the maintainer's overrides.** Flat surfaces
  without soft shadows, outlined fields.

## 2026-12-05 对话撤销：两份文件清单，不做版本库

旧版为每轮的撤销写了一个类 git 的存储（`checkpoints*.ts`，约 4,000 行：提交、树、逐行差异、中断恢复）。Next 只留人用到的：每轮开始前、结束后各记一次项目文件（和 `omg project files` 一样排除 .git、node_modules、dist、.vite、.ohmygame）的 SHA-256，内容按哈希存一份在 `.ohmygame/checkpoints/objects/`，保留最近 30 轮。撤销只动「还是这轮留下的样子」的文件；之后又改过的先列出来，人选保留或覆盖，不选就什么都不动。起初没有逐行差异；M14 加上了（2026-12-05）：前后两份内容本来就存着，比较用旧版的 `line-diff.ts`（Myers，带上限），由引擎算好给网页和 `omg chat diff`，二进制和超过 1 MB 的只说大小。代码在 `packages/engine/src/chat/checkpoints.ts`（约 200 行）。

## 2026-12-05 游戏 SDK：用 npm 上的包，分享时只改上传的那份

游戏 SDK 不在 Next 里重写：引擎依赖 npm 上的 `@ohmygame/game-sdk`（0.0.1），`omg sdk setup` 把它的浏览器客户端（`dist/browser/client.js`，一个文件、不要构建）和给 Agent 的指南复制进游戏，再放一个 `{}` 的 `manifest.json`。分享时，引擎先建游戏拿到 id，再在**上传的副本**里写 `cloud`（游戏服务，OhMyGame 自己的云对应 `https://games.ohmygame.ai/`，或者设置 `games.url`）和 `account`（登录，云地址是 HTTPS 时），指向本机的条目去掉；项目里的文件不动（旧版改的是构建出来的文件夹）。没做：多人房间（要把规则登记到游戏服务）。

2026-12-05（M23 任务 2）：分享前走本机的游戏服务。预览发 `manifest.json` 时在 `cloud`、`account` 里写本机服务（引擎第一次需要时起，跟着引擎停，内存里的存档、排行榜、按名字登录，代码是从旧版复制的 `packages/game-server`），文件不动；游戏写 `init({ allowLocalhost: true })`，分享的副本换成云端的，所以同一份代码两边都能跑。SDK 只认 localhost 的 http，所以手机经局域网打开预览时存档只在浏览器里。

2026-12-05（M23 任务 3）：`omg multiplayer setup <rules>` 照旧版的 `multiplayer_setup`（内置 gomoku、stones、arena、roam，`custom` 游戏自己的规则，`owner` 没规则；人数 2–8、部署名的写法、`drop-in`、`lockstep` 和 `host` 的选法都照旧），包含 `omg sdk setup`，再加房间客户端和规则要 import 的 SDK 文件，在 `manifest.json` 里写 `multiplayer`。和旧版不同的：不写 `multiplayer.json`（旧版因为发布会改 `manifest.json` 才留第二份，Next 只改上传的副本）；文件里的端口不用对，预览发出去时写现在的地址并登记部署；规则用 Node 自己读 TypeScript，在 worker 里 import（`./x.js`、`./x` 找 `./x.ts`，SDK 的入口指到引擎带的那份），不带 esbuild；没有构建的游戏，浏览器直接读规则文件，所以规则要写成 `server/rules.js`。规则测试是 `omg multiplayer test`（旧版的 `multiplayer_rules_test`），有失败就退出 1。

2026-12-05（M23 任务 5）：`omg share`、`publish` 时，上传的 `manifest.json` 里本机的 `multiplayer` 照旧版向游戏服务登记（`POST /v1/games/:gameId/deployments`，发布者的令牌，同样的设置得到同一个部署），换成返回的部署；回答对不上、被拒或连不上都停下不传。这个云没有游戏服务（不是 OhMyGame 的云，也没设 `games.url`）时说清楚、不传。项目里的文件不动，`omg export` 不登记。

## 2026-12-05 自己更新：和 install.sh 同一个地方，整个目录换掉

`omg update` 从 `install.sh` 下载的地方（设置 `update.url`，默认 GitHub Releases 的 latest）拿 `omg-<系统>-<架构>.version`，比当前的 `lib/omg/VERSION` 新才下 `.tar.gz` 和 `.sha256`；校验通过后解到安装目录旁边，两次改名换上，失败就原样不动。换完引擎自己停，再用新的 `omg` 起来（2026-12-08 起）。只换安装目录：游戏和 `~/.ohmygame-next` 不动。从源码跑的引擎只报告，不更新（用 git）。装好的引擎每天看一次，结果放进 `omg status` 和设置页；不弹窗，不自己装。

2026-12-08（架构评审第 9 块）：网页照旧版做更新按钮：侧栏账户旁边一个强调色圆点，点了在后台下载（`omg update --download`，显示百分比，颜色比旧版浅一点），下好变成「重启」；重启等正在跑的对话、生成和到点的定时消息停下再换（定时消息也作为任务跑），换的那一刻起不接新活；引擎照原来的家目录、端口和空闲时间用新的 `omg` 起来，网页看到新版本号自己刷新。下好的包留在安装目录旁边，引擎空闲退出后再起也认得，没网也能换上。引擎找到新版或下好时发 `update.changed`，开着的页面不用刷新就能看到按钮。只有本机的网页有这个按钮：更新的是这台电脑。不做增量包和回滚版本：包只有几十 MB，坏了重装。签名要维护者的证书，没做。下载只走 HTTPS，本机和局域网可以 http（真机测试用）。

## 2026-12-05 插件起程序：在 manifest 里列出来，由引擎起

引擎类插件（Godot）要起这台电脑上的程序，而插件的进程在 Node 权限模型里起不了子进程。不放开权限，而是加 `programs`：插件写出程序的名字和去哪找，`host.run` 让引擎在项目文件夹里起它（参数是数组，不经 shell；环境去掉 `OMG_*`；有超时、能取消、输出截断）。装的时候预览写明会起什么。程序本身不受限制，这一点和旧版一样，靠的是人看过预览再装。同时加 `web`：插件说明哪种项目（根上有某个文件）从哪个文件夹玩、哪个条目构建，预览、试玩、分享在项目改过后先构建；判断「改过」只看非点开头的文件比构建的 `index.html` 新，Godot 的 `.godot/` 缓存不算。Godot 的网页导出模板放在插件自己的文件夹，导出时把 Godot 的 HOME 和 XDG 目录指过去，不碰这个人的 Godot 文件夹。

## 2026-12-05 示例游戏：用旧版发布的那份，Vite 游戏由引擎构建

`omg new --example` 和新建对话框的「示例」用 OhMyGame 已经发布的示例（`updates.ohmygame.ai/desktop/examples-v1/<提交>/`：清单给出每个包的 SHA-256 和大小，包按 SHA-256 命名），不另起一套发布：目录和封面跟着引擎走，固定在一个提交；游戏文件第一次用时下载，校验大小和 SHA-256，解到 `<home>/examples/<提交>/` 留着下次用，换了提交就删旧的。解压只认存储和 deflate，逐个校验 CRC，拒绝绝对路径、`..`、链接和 zip64，有文件数和总大小上限。下载失败什么都不留，也不建文件夹。设置 `examples.url` 可以换地方（测试用假的）。

四个示例用 Vite 构建。不要求先装依赖才能看：它们的「play」包就是构建好的游戏，放进项目的 `dist/` 并标成和最新的文件一样新，所以一建好就能玩。为此预览和 `omg play` 认带构建脚本的 `package.json`：玩 `dist/`、`build/` 或 `out/` 里的构建，项目改过就先跑构建（没装依赖时先 install，按锁文件选 npm、pnpm、yarn、bun），和分享一直以来的做法一样；以前预览对这类项目直接给源码，打不开。比较新旧用整毫秒：`utimes` 设的时间读回来可能少 0.001 毫秒，文件系统的时钟也可能比 `Date.now()` 快一毫秒。

## 2026-12-05 网络代理：一个设置，引擎自己的请求和它起的程序都走

`omg config set network.proxy http://主机:端口`（可带 `用户:密码@`；只认 http/https 代理，不做 SOCKS）。引擎往外的请求（插件的 `host.fetch`、云端、登录、更新、示例和插件下载）都经 `netFetch`（network.ts）：Node 上用 undici 的 `ProxyAgent`（http 直接转发，https 走 CONNECT），开发时引擎跑在 Bun 上就用 Bun fetch 的 `proxy`。本机地址（localhost、127.0.0.1、::1）不走代理。设置一变就写进引擎进程的 `HTTP(S)_PROXY`、`NO_PROXY`（本机地址加上原来的），所以之后起的 Agent、插件程序、游戏构建都继承；清掉就恢复引擎启动时的值。插件的 Node 子进程环境是空的，它的请求本来就走 `host.fetch`。密码不出现在输出、设置页和诊断包里（`config` 的 `show`）。不读系统代理设置：要读就得按平台分别实现，先看有没有人需要。

## 2026-12-05 外观：记在浏览器里，桌面壳的标题栏跟着

设置页「外观」三选一：跟随系统、浅色、深色，存在这个浏览器的 localStorage（`omg.appearance`），不进引擎设置：手机和电脑可以各用各的。index.html 第一段脚本在画第一帧前读它，所以打开页面不会先闪另一种；切换时那一帧关掉过渡，颜色不渐变。桌面壳加载完页面给它标上 `data-shell`，页面就用一次被取消的导航（`omg-appearance:<选择>`）告诉壳，壳用 `set_theme` 让窗口标题栏一致；`bun run check:desktop` 查页面确实告诉了壳。不做旧版的配色（中性、暖调、高对比）和插件主题。（2026-12-05 M24 任务 3 照旧版补上了三种配色，存 `omg.palette`，同样只在这个浏览器里；插件主题仍不做。）

## 2026-12-05 新建项目：首页三种起点，项目不记类型，模板不当入口

维护者验收后定的（M24）。首页照旧版放三张带插图的卡：网页游戏、通用游戏、素材画布；点一下就在最近项目旁边（默认 `~/Games`）建一个这种项目并打开，光标停在对话框里，提示语按种类（旧版的卡先弹出描述框，Next 少这一步；首页顶部的对话框比过，没做：两个入口、要在首页就定 Agent 和模型）。种类只在新建时起作用（`omg new --kind web|general|assets`），做三件看得见的事：起点文件（网页游戏是默认的小游戏，另外两种只有 `ohmygame.json`），给 Agent 的说明写进 `AGENTS.md`（`CLAUDE.md` 用 `@AGENTS.md` 引它；Claude Code、Codex 每次对话都读，人也看得到、能改），先开的面板（素材画布先开画布）。项目不记种类，之后界面看文件夹里有什么。旧版把类型写死在应用里、存进项目，加一种改一次应用、删一种写一次迁移；插件以后照这个办法给「起点」（文件、说明、面板），不加类型。

模板和示例不当新建的入口：新建对话框只留 ZIP 或文件夹；`omg new --template`、`--example` 先留给 Agent。插件里的模板之后移除，模板以后做成 Remix 的市场。设置照旧版是独立整页，左边分栏；「游戏」标签照旧版一直在。

## 2026-12-05 等待：`OMG_WAIT` 让对话里的调用一次等完

调用超过等待时间就给任务号，Agent 再问一次 `job wait`，每问一次都是一整轮请求（M24 任务 15 量的：生成一张图多一次就多 2 万多 token）。命令行默认等 45 秒，`omg mcp` 也是 45 秒（Codex 默认 60 秒工具超时）。环境变量 `OMG_WAIT`（秒，最多 3600）改这个默认，命令行和 MCP 都认，`--wait` 仍然优先。对话起 Agent 时按它能等多久设：Codex 的工具超时设 600 秒，`OMG_WAIT=540`；Claude Code 一条命令默认最多两分钟，`OMG_WAIT=110`。不去改 Claude Code 的命令超时：别的命令卡住也会跟着等更久。

## 2026-12-05 面板和插件页面：照旧版的四个区，插件用 `pages` 说放在哪

项目页照旧版的四个区（左、中、右、下），布局是数据，按项目存在浏览器里（`ohmygame:layout:<根目录>`，还有一份「最近的」），读不懂就用默认，不迁移。面板挪区搬节点（`moveBefore`），游戏不重新加载；没有 `moveBefore` 的 WebView 退回 `append`，游戏会重新加载，可以接受。对话面板看不见时对话浮在前面的区上，只在电脑上：手机上对话本来就是一个标签。旧版对话标题旁的「+」是添加面板的菜单，不另做多开对话。

插件清单的 `pages: [{ id, place, file, title?, area? }]` 取代 `ui`：`place` 是 `sidebar`（一整页）、`settings`（设置里一节）、`project`（项目页「+」里的面板）、`home`（首页卡片）。旧的 `ui` 装时报错并给出新写法，不兼容（实验规则）。页面都在同一个沙箱 iframe 里，只能调本插件的条目；项目外的页面只能用 `scope: "global"` 的条目。只有密钥的插件不写设置页，密钥在「设置 › 服务商 › 插件密钥」里。

侧边栏的入口（首页、项目、社区、技能、插件、插件的侧边栏页）能隐藏、排序，记在引擎设置 `ui.sidebar` 里（不是浏览器里），桌面壳和浏览器共用；外观、语言仍记在浏览器里，因为首屏要在引擎回答前画出来。

## 2026-12-05 Skill 的 token：说明每一步都算，正文用到才算

M27 任务 9 量的（`node experiments/skill-tokens.ts`：真 Claude Code 2.1.337 和 Codex 0.172.0 各答一句话，读它们报的输入 token；Skill 照 Next 的给法，Claude Code 用对话自己的插件，Codex 用项目的 `.agents/skills`）：

| 这一步的输入 | Claude Code | Codex |
| --- | --- | --- |
| 没有 Skill | 22,213–22,253 | 17,491 |
| 自带的 `ohmygame` | +85（说明约 330 字符） | +142 |
| 再加 10 个短说明（110 字符） | 每个 +55 | 每个 +44 |
| 再加 10 个长说明（1,000 字符） | 每个 +317 | 每个 +241 |

两次「没有」差 40 以内。Agent 每一步（不是每一轮，一轮往往十几步）都带着所有 Skill 的名字和说明；`SKILL.md` 的正文、别的文件只在用到时读（`ohmygame` 的正文 5.9 KB，约 1,500 token），读了就留在这个对话里。Pi 没量（要模型的 key），它也是把名字和说明放进系统提示。

于是：

- **说明写一两句、300 字符内**：做什么、什么时候用。市场允许 1,024 字符，但写满的一个每步约 300 token，十个就是基线的一成多。对话里「存成技能」给 Agent 的说明里写了这个上限。
- **正文写步骤和规则，细节放旁边的文件**，`SKILL.md` 里用相对路径指过去，用到才读。
- **只对一个游戏有用的装到项目**（`.agents/skills`，随项目走），多数项目都用得上的才给所有项目：给所有项目的每个都跟着每个项目的每一步。二十个短说明大约 1,000 token，是基线的 5%，可以接受；长说明的或很少用的放进项目，或者在项目的 `ohmygame.json` 里关掉。
- 自带的 `ohmygame` 一直带着（不到 150 token）。

## 2026-12-05 GitHub 登录：引擎自己的，设备码，用旧版的 OAuth App

发布 Skill（M27 任务 8）要 GitHub 账号，Next 原来没有。照旧版插件构建器的做法：GitHub 的设备码登录，用同一个 OAuth App（WhiteTowerAI 的「OhMyGame Plugin Publisher」，设备码不要密钥），只要 `public_repo`；令牌和账号名是引擎目录的一份机密（钥匙串或只有自己能读的文件），条目的输出里没有它；GitHub 不认这个令牌时自动退出。`omg github login|status|logout` 是条目，网页、命令行、Agent 同一套；`login` 默认等人输完码（`--wait` 是 CLI 自己的参数），`--background` 立刻给码，网页用这个再轮询 `status`。M28 的插件发布也用它。测试和截图用本机端口上的假 GitHub（`test/fixtures/fake-github.ts`，`OMG_GITHUB_API`、`OMG_GITHUB_LOGIN`）。

## 2026-12-05 插件生态：自己的索引，GitHub 发布，插件项目，插件能起程序和 MCP 服务器

M28 定的（研究见 [plugin-ecosystem](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/plugin-ecosystem.zh-CN.md)，写法见[插件](plugins.zh-CN.md)）：

- **索引照旧版 v2 的形状，但是 Next 自己的**：topic `ohmygame-next-plugin`、单独的公钥，`plugins.url` 默认关着，等维护者在 `ohmygame-plugins` 起 Next 的索引任务。下载照旧版先镜像或先 GitHub，大小和 sha256 对上签名才装。不做多索引、打分、锁文件。
- **发布到作者自己的 GitHub 仓库**：`v<版本>` 的 Release 带 `<名>-<版本>.tar.gz`，同一个版本再发拒绝；不发 npm。
- **密钥绑主机，插件不绑**：`secrets: { 名: { about, hosts } }`，密钥只进发往这些主机的请求；不带密钥能去任意 https。
- **`uses` 和 `host.call`**：插件代码和页面同一套规则，只能调自己的和声明过的；只读直接跑，写的只在这次调用的项目里，比插件自己的条目说的更多的（花钱、对外、要确认的）问人。
- **项目文件夹**：在项目里跑时插件进程能读写这个项目（每个项目一个进程，Node 的权限模型）。
- **页面组件用旧版发到 npm 的 `@ohmygame/plugin-ui`**，页面写法和旧版一样两行，桥换成 Next 的。
- **作者工具是条目**：`omg plugin new|check|dev|publish`；插件项目是一种项目（`ohmygame.json` 的 `plugin`），打开是「对话 + 插件」面板，清单不做表单，Agent 改文件。
- **插件能起自己的程序**：`programs` 的 `@node`（跑 Next 的 Node）和 `@data/<路径>`（插件下载到自己数据目录的），`host.run` 分开给 `stdout`、`stderr`、能不报进度；`host.mcp` 让插件和 stdio 的 MCP 服务器说 `tools/list`、`tools/call`，引擎管起停（闲 10 分钟停），服务器的 stderr 不出引擎。插件条目能是 `public`，确认文字引擎替它写。TapTap Maker 就这样包着 Maker 自己的命令行。

## 2026-12-06 订阅：引擎上的网关接云端已有的中转

M29 任务 2 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/subscription.zh-CN.md)）。云端已经有中转（New API，`api.ohmygame.ai`），`POST /api/credential` 用账号令牌换出这个账号的 key。Next 不把这个 key 交给任何 Agent：引擎在自己的本机端口上开 `/gateway/v1/*`，认引擎发的本机 key，转发时换上中转的 key。Pi、Claude Code、Codex 都指向网关（Pi 的 `models.json`、`ANTHROPIC_BASE_URL`、Codex 的 `-c model_providers`），只在用额度时给，不改人自己的配置。引擎端口每次启动不同，所以终端里的 Agent 用 `omg` 的启动器，不写进它们的配置文件。

M29 做完时补的：网关认的就是引擎的令牌，没另发 `omg-gw-` key（令牌已经只在本机、每次启动换，多一个 key 只多一处要管）。启动器叫 `omg claude` 和 `omg codex`（Pi 在对话里已经用上，不要启动器）。Claude Code 走网关时所有档位的默认模型都设成选的那个：它会自己挑 Opus、Sonnet、Haiku 去做子任务，中转未必有。额度用完的 403 由网关改写成一句「去 account.ohmygame.ai 充值」，三个 Agent 都原样说出来，不用各自认错误码。

## 2026-12-06 对话和代码：从某轮接着，删除能撤销，Git 只读，MCP 的值只走环境变量

M30 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/chat-code.zh-CN.md)）。改已发的消息、从某条重来、分支，都让 Agent 在自己的会话里从那一轮接着（每轮记下它自己的位置：Pi 的 entry、Claude Code 的消息 uuid、Codex 的 turn id）；记不到的开新会话，把之前的对话交给它。之后的轮次不删，收成「之前的版本」；文件用每轮的撤销从新到旧撤回。代码面板的删除进项目的 `.ohmygame/trash/`，7 天内能恢复（导出不带）。Git 只读：不暂存、不提交，git 不加可选的锁、不带人的 `GIT_*`；项目在别的仓库里面不算仓库。MCP 连接存在引擎目录，值在机密里，只在这次进程里经环境变量交给 Agent（Claude Code 的 `--mcp-config` 写 `${变量}`，Codex 的 `env_vars`、`env_http_headers`，Pi 引擎自己的 `pi/mcp.json`），不改人自己的配置；Codex 的 MCP 工具不经它再问（它的问法 Next 还接不住，服务器是人自己加的），Claude Code 和 Pi 照旧在对话里问。


## 2026-12-06 设置和素材：小设置记在浏览器，文件历史一直留，素材来源由插件声明，选来的文件复制进项目

M31 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/settings-assets.zh-CN.md)）。照旧版，打开时去哪、发送键、通知和提示音、对话字体记在这台浏览器；要引擎做的才进引擎设置（`projects.folder`、`power.keepAwake`、`files.historyDays`、`search.*`、`chat.instructions`）。文件历史就是每轮的快照，不再只留 30 轮，照旧版一直留，人看了大小自己清，或设成自动清；清的时候不删别的轮次还用着的内容。联网搜索照旧版走 Exa、Parallel 的公开 MCP 端点，不带 key 也能用，key 放机密；只交给 Pi（写在它的说明里），Claude Code、Codex 用自己的搜索。素材来源全由插件的 `sources` 声明，引擎统一管缓存、每分钟次数、下载进 `.ohmygame/media/sources/<插件>/` 和 `CREDITS.md`；Agent 加素材也要人点头。视频剪辑在页面里用 mediabunny（WebCodecs）做，引擎不带 ffmpeg；剪好的是旁边的新文件，原文件不动。媒体选择器里从别的项目或电脑来的，复制进 `.ohmygame/media/imported/`，重名加序号，本项目的原地用。用量不另存：从对话记录里每轮的用量算，按浏览器的时区分天；用量那一条从此记下当时选的模型。

## 2026-12-06 对话的细节：照各 Agent 自己的机制，只在变了时说

M32 任务 4 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/replacement.zh-CN.md)）。提问卡、计划模式、思考强度、额度都不在引擎里模拟，用每个 Agent 自己的：Claude Code 的 `AskUserQuestion` 和 `ExitPlanMode` 经 `can_use_tool` 回答或拒掉，`set_permission_mode`、`apply_flag_settings`、`get_usage` 是控制请求；Codex 的 `requestUserInput`、`collaborationMode`、`turn/start.effort`、`account/rateLimits/read`；Pi 没有提问和计划，用 RPC 的 `set_thinking_level`。模式和档位记在对话上，驱动只在变了时发给 Agent，回到默认就交还 Agent 自己的设置。附件进对话自己的文件夹 `.ohmygame/chats/<id>/files/`，告诉 Agent 路径，不塞进消息；那里的文件引擎只当图片给网页看，别的类型不在引擎的地址上打开（会执行）。额度引擎一分钟最多问一次，此外用 Agent 自己报的；用 API key 的没有额度，不显示。

## 2026-12-06 旧版的对话照当前那条枝搬，交给新会话；Windows 等；Claude Code 的费用按每轮多出来的算

M33 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/chat-import.zh-CN.md)）。`omg import` 把旧版每个项目的对话搬成 Next 的对话，只搬旧版显示的那条枝；思考、文件改动和撤销、别的枝不搬，模型不带（旧版的名字 Next 未必认），OpenCode 的换成 Pi。不接旧版的 Claude Code 会话和 Codex 线程：它们是旧应用的进程、旧版的系统提示建的；照 M30 把之前的对话交给新会话，三个 Agent 一样走。搬过的不再搬，旧版里后来又聊的留在旧版。Windows 等有 Windows 用户要换、有一台能长期用的 Windows 电脑再排（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/windows.zh-CN.md)：约两个里程碑，大多只能真机验）。Claude Code 的 `total_cost_usd` 是会话的累计（`--resume` 也接着算），一轮的费用是累计长了多少；不知道之前是多少时（引擎重启后接回的会话的第一轮）不写，不乱写。

## 2026-12-06 主设计文档用旧版的字段，只在变了时说路径；录屏在预览的桥里；`try` 只放进输入框

M34 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/gaps.zh-CN.md)）。主设计文档是画布 `index.json` 的 `mainDocumentId`，和旧版读写同一个字段；没有或指向没了的文档时第一份算主的。Agent 只在主设计文档新给这个对话、换了或改了（标题和内容的哈希）时，在下一条消息里收到路径和 `omg canvas documents --main`，不带全文；要带全文的是人点「引用到对话」。存成风格技能是给 Agent 的说明，色值和画风由 Agent 自己看图定，引擎不分析图片。人玩时的录屏在预览注入的桥里做（最大的画布和 Web Audio 的声音，`MediaRecorder`，先 MP4 后 WebM），canvas 上面的 HTML 不录，要带的用 `omg play --record`。插件清单的 `try` 最多 3 句，「试一试」把一句放进所选项目新对话的输入框，不替人发。新项目沿用最近的布局，但不沿用插件项目的。

## 2026-12-06 登录问 Agent 自己；出错在一处翻译；打断的回复在关的时候补；对话框不用 autoFocus

M35 定的（[研究](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/first-run.zh-CN.md)）。Claude Code、Codex 登录了没有，照旧版问它们自己（`claude auth status`、`codex login status`），不读凭据文件；答「登录了」记一分钟，「没登录」记 5 秒，一轮里说没登录时马上记下。写不进文件（`EACCES`、`EPERM`、`EROFS`、`ENOSPC`）和设了代理时连不上，在 `errorBody` 一处说成人话，命令行和网页一样；对话的一轮出任何错都结束，不让对话一直算在忙。回复到一半引擎关了，在关的时候（取消 job 之前）给对话补说明并列出没发的消息，而不是下次启动时补：排队只在内存里；被强杀时不补。读没设过的设置是正常的回答，不是 404。对话框里的输入框不用 `autoFocus`，由对话框聚焦第一个，关的时候焦点才回得去。

## 2026-12-06 桌面先用系统 WebView，游戏在壳的独立视图里；以后切 Tauri 3 的 CEF，不走 Electron

M37 和维护者一起定的（[实验](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/experiments/webview-vs-chromium/RESULT.md)）。WebKit 把没交互过的跨源 iframe 压到 30 帧，iframe 又和页面共用主线程（Chromium 的 iframe 也共用），所以桌面版的游戏是壳放在面板上的独立 WebView（`game_view.rs`），和旧版的 WebContentsView 一样；浏览器里照旧是 iframe。和 Electron 比，启动和内存差不多，Electron 多下载约 125 MB，好处是三个系统同一个 Chromium。维护者想把 OhMyGame 做成找游戏、玩游戏的平台，但 Linux 不急，Mac 上 WebKit 的毛病已经补上，Windows 的 WebView2 本来就是 Chromium，所以先不换。等 Tauri 3 的 CEF 运行时出正式版，或者「Chrome 里正常、Next 里不正常」反复出现又补不了，或者要做 Linux，Mac 和 Linux 换成 CEF，留着 Rust 壳和游戏视图的接口（放置、消息、截图）。不 fork 框架，遇到上游的问题用小补丁并报给上游。手机上的 OhMyGame 界面不再投入，手机扫码玩游戏留着；以后的手机端是玩游戏的原生应用，另做。替代 H8 里「壳里的游戏跑在 WebKit 上」的代价说明：现在它有自己的视图，不再在页面的 iframe 里。

## 2026-12-06 Agent：主流三个用原生驱动，其他的走 ACP，都由插件清单声明

M38 前和维护者定的（[调研](https://github.com/WhiteTowerAI/ohmygame/blob/5aaea739/docs/research/agents.zh-CN.md)）。Claude Code、Codex、Pi 保持原生驱动：官方的 ACP 转接程序底下也是 Agent SDK、App Server，换过去只少东西（订阅额度、按轮分叉、每轮费用）、多一层进程、多带一份 CLI，跟着第三方转接程序和还在 Preview 的 ACP v2 走。Gemini CLI、Antigravity（agy）、OpenCode 和更多的 Agent 走引擎里一个通用的 ACP 驱动：Gemini CLI、agy 的 ACP 就是它们最完整的接口，OpenCode 少的（撤回）不关键；以后哪家用的人多、ACP 缺的东西碰得到、原生接口又稳，再给它加原生驱动。解耦在引擎内部的 Agent 接口上，不在「全部讲 ACP」上：插件清单的 `agents` 声明一个 Agent 用哪种驱动（`claude`、`codex`、`pi` 或带命令的 `acp`），设置、模型菜单、启动引导只看清单；换 Agent、交接这类跨 Agent 的事对接口写一遍。推荐列表按用的人定，不按驱动定：Claude Code、Codex、Gemini CLI、OpenCode、agy 加上自带的 Pi；六个的清单都预装，本机装了 CLI 就能用，没装的在启动引导和「添加 Agent」里给装法，Pi 照旧随包带。对话中能换到别的 Agent：同一个对话里每个 Agent 一个会话，第一次换过去带上交接，换回来接着它自己的会话，补上离开后说的和改了的文件；回到某条消息、分支跨过换 Agent 的地方时，走新会话加交接。替代「Agent 写死在引擎里、一个对话只有一个 Agent」。


## 2026-12-06 换过来：先放 `next` 分支；插件直接换掉旧的；导入到期删；去背景不留；Windows 要做

和维护者定的。仓库先推到公开的 `WhiteTowerAI/ohmygame` 的 `next` 分支，`main`、`dev` 不动，替换的方案定了再说；名字还是 OhMyGame。插件少，替换时 Next 的直接换掉 `ohmygame-plugins` 里旧的，不留旧格式的兼容。从旧版搬数据本来就是兼容代码，照旧版的规则写成 [兼容](compatibility.zh-CN.md)：替换的那一版起往后两个系列、并且 90 天后删（比旧版的 30 天长，因为旧版最后一次更新带人过来，很久不开的人也要能搬）。旧版的「去除背景」是服务商的付费抠图，Next 只是桥接，旧版一停就没了；本机的 `cutout` 够做游戏素材，不再单独做。Windows 版要做，在 GitHub Actions 的 Windows 机器上测（不装虚拟机，CrossOver 是 Wine 不算）。见计划的 M39、M40。

## 2026-12-07 Windows：包还是 `.tar.gz`；路径用 `/`；系统的标题栏；钥匙串用文件

M40 定的。Windows 的包和别的系统一样是 `.tar.gz`：Windows 10 起自带 tar，`install.ps1` 和 `omg update` 用 System32 的那个（Git 带的 tar 把 `C:` 当远程主机），不另做 zip。项目里的相对路径不管在哪个系统都用 `/` 写、存、显示（`relative.ts`，网页的 `paths.ts`），Windows 的绝对路径照它自己的写法。桌面壳在 Windows 上用系统的标题栏，窗口里一个只有「文件」「显示」的菜单；旧版把窗口按钮画进页面，要的时候再做。Windows 上秘密存在用户目录下的文件里（Windows 默认只有本人能读），不接凭据管理器，等有人要。测试都在 GitHub Actions 的 Windows 机器上跑，真机走一遍等维护者有 Windows 电脑。

## 2026-12-07 转正：用 Next 替换旧版；名字、id 和旧版一样；版本接着旧版；数据在 `~/.ohmygame`

维护者定的：OhMyGame 就用 Next 的方案，合进 `WhiteTowerAI/ohmygame` 的 `dev`，两边的提交都留着（合并提交，不压成一个）。应用名 `OhMyGame`、id `ai.ohmygame.desktop` 和旧版一样，系统把它当同一个应用（程序坞、开始菜单、给过的权限）。版本接着旧版的 `0.0.0-beta.5.14` 往上，这一版是 `0.0.0-beta.6`；预发布号照 semver 比（`beta.10` 在 `beta.6` 后面）。数据目录不和旧版共用：旧版在 Electron 的目录里、格式也不一样，Next 只从那里读着搬；Next 自己的从 `~/.ohmygame-next` 改成 `~/.ohmygame`，钥匙串的服务名从「OhMyGame Next」改成「OhMyGame」（旧版不用钥匙串，不会撞）。改名前只有维护者和同事在试，不写迁移：试过的人重新登录、重新搬一次。下载地址换成 `WhiteTowerAI/ohmygame` 的 Release。插件市场的 topic `ohmygame-next-plugin` 这次不动，跟插件换仓库一起定。Linux 不做桌面壳，用 `omg open` 在浏览器里开。

## 2026-12-07 文档：换过来以后删掉实验期的计划、回顾、调研和实验

Next 换成 OhMyGame 以后，实验期的东西不再往下写：计划（里程碑和任务）、回顾、对照表、真机记录、调研（`docs/research/`）、M3 的界面设计和草图、`experiments/` 都删掉，要查的在合并提交 [`5aaea739`](https://github.com/WhiteTowerAI/ohmygame/tree/5aaea739) 里。还在用的脚本（量速度、长跑、大项目、网页截图和点一遍）挪进 `scripts/`。留下的是还在管事的：这份决策记录、[插件](plugins.zh-CN.md)、[Skill](skills.zh-CN.md)、[兼容](compatibility.zh-CN.md)、[大块的设计](foundation.zh-CN.md)。这里之前的条目里说的 Next 就是现在的 OhMyGame，「旧版」是 Electron 的那个应用。

## 2026-12-07 发布：用组织仓库现有的签名密钥；包放 R2 镜像，GitHub 作后备；beta.6 标成正式的 latest

维护者定的。签名和公证用旧版发布用的那几个密钥（`CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`），不再要 App Store Connect 的 API key：工作流把 Apple ID 存成 notarytool 的钥匙串配置，`scripts/sign.ts` 只认 `OMG_NOTARY_PROFILE`，维护者在自己电脑上也这样用。包在打 tag 时传到 R2 的 `desktop/omg/v<版本>/`（和示例游戏同一个桶、同一个前缀），GitHub 上是草稿；维护者发布了不是预发布的版本，才复制到 `latest/`，先包后 `.version`，所以没人会先看到新版本号、后拿到包。`install.sh`、`install.ps1`、`omg update` 先读镜像，连不上再读 GitHub 的最新 Release：国内访问 GitHub 不稳，旧版也是靠 R2 发更新。旧版的发布都是预发布，GitHub 的 `/releases/latest` 跳过预发布，所以 beta.6 标成正式的 latest，版本号不变。旧版给国内另做的 CNB 镜像先不做，要的时候再加。

## 2026-12-07 Agent 拿到的 MCP 工具只留它用得上的；模型不单独成命令

架构评审第 1 块定的。`omg mcp` 原来把除停止引擎外的全部条目都给 Agent，量下来 129 个工具约 87 KB（约 2.4 万 token），Codex 对话每轮都带着。现在三类不给：只有人做的（条目写 `agents: false`：管对话、配对手机、登录、设置、打开 Finder、文件面板的操作，Agent 用自己的工具改文件），要填密钥的（`secret`），模型和素材来源（带 `provides` 的条目，经 `gen_*`、`assets_*` 用到）。剩 64 个左右，少四成。带 `provides` 的条目也不再是命令、不进帮助和补全，`omg call` 照样能调，所以 `omg codex` 永远是启动 Codex，Codex Image 只是 `omg gen image` 的一个模型。外面的 MCP 客户端要全部的，用 `omg mcp --all`。Agent 的错误提示指向这些条目时，说「让这个人去跑 `omg …`」。Claude Code 和 Pi 走命令行，不受影响。


## 2026-12-07 命令改成「名词 + 动词」，发版前一次改完

架构评审第 1 块定的。顶层 53 个词里，同一件事拆在几个词上（`share`、`shares`、`share-name`、`unshare`），单复数各一个（`chat`、`chats`）。照 gh、docker 的做法改成一个名词下放动词：`account login|logout|status|usage`、`share publish|list|rename|remove`、`device pair|list|remove`、`chat list|agents|usage`、`project list`、`provider list`。目录本来就不许一个命令是另一个命令的开头（参数会有歧义），所以发布也进了组，是 `omg share publish`。还没发版，不留旧名。条目的名字（`share`、`shares`、`whoami`）不变，页面照旧用它们；MCP 工具名跟着命令走。`omg help` 一组只占一行，组里的命令用 `omg <组>` 看，从 130 行变成约 40 行，Agent 读帮助也省。没动的：`jobs`、`search-key`、`mcp-clients`、`templates`、`examples`、`playtests`，要改就和内置的 `omg job`、`omg mcp` 或带参数的 `omg search`、`omg new`、`omg play` 抢名字。

## 2026-12-07 对话的「自动」：引擎在一处答应，不去切各家 Agent 的模式

架构评审第 1 块定的。想放手让 Agent 干的人原来得一张张点卡片；「总是」只管一个条目，引擎重启就忘。现在每个对话有「自动」开关（`omg chat auto on|off`、输入框的 + 菜单，新对话按 `chat.auto` 设置）：Agent 要跑命令、改文件，和它调用 OhMyGame 时花钱、要确认的条目，都直接答应；分享、发布这些公开的操作照样问，因为发出去收不回。打开时已经在等的问题一起答应，发布的除外。Claude Code、Codex、Pi 和走 ACP 的 Agent 的提问本来都经过对话的同一个地方，所以在这里答应，不去改它们自己的权限模式：Codex 的沙箱照样在，新加的 Agent 也自动适用，关掉立刻恢复询问。替代评审时说的「切到各家的全自动模式」。

## 2026-12-07 「总是」在整个对话里有效，由引擎记，不交给各家 Agent

架构评审第 2 块定的。原来同一个「总是」各家意思不同：花钱的条目记在引擎内存里，重启就忘；Claude Code 把它建议的规则交回去，可能写进项目的 `.claude/settings.local.json`，以后所有对话都不问；Codex 的 `acceptForSession`、Pi 和 ACP 进程里的集合只管这个进程，对话闲 10 分钟进程关掉就失效。现在「总是」记在对话里（`ChatMeta.allowed`），按问题的键：花钱条目是条目名，Agent 的提问是它请求里的原样内容：Bash 的完整命令（Codex 连同运行的目录）、内置编辑工具的文件，其余工具用它的完整输入；不用卡片上显示的那行字（会截断、合并空白，编辑和删除也显示成一样）。给不出精确键的提问（Codex 改文件却没说哪些、只要网络不带命令）不提供「总是」。之后同样的事再问，对话直接答应，不出卡片；换 Agent、进程重开、引擎重启都还在，分出去的对话也带着。各家 Agent 只被告知「这次允许」，不往它们自己的设置里写东西。想处处不问的用「自动」。
- **默认模型：项目的、这台电脑的、列表第一个；Codex Image 不再特殊。** 2026-12-07 架构评审第 3 块：没设默认时，`omg gen` 以前是「装了 Codex 就用 Codex Image，否则目录里第一个」，第一个取决于插件加载顺序，等于没定。现在 `omg models` 的列表按固定顺序排（不额外花钱的、OhMyGame 账号、自己的 key），第一个就是默认，人看得见。Codex Image 和别的模型一样是服务商页上的一行，带开关（`gen.codex-image`）。项目可以有自己的默认（ohmygame.json 的 `gen`，`omg project models`），跟着项目走；放在项目菜单而不在画布上，因为画布节点本来就各自选模型，项目默认是给 Agent 和没选模型的节点用的。旧版的「这一类不生成」没做：没人要过。
- **画布在 `.ohmygame/canvas/`，不在项目根目录。** 2026-12-07 架构评审第 3 块：旧版把画布放在项目自己的 `canvas/`，和游戏文件混在一起。分享静态游戏时只跳过点开头的文件，画板和设计文档会一起传到社区；游戏自己叫 `canvas` 的文件夹也会撞上。现在画布和媒体、对话一样在 `.ohmygame/` 里：分享、文件列表不带它，导出照样带；检查点单独记它（第 5 块定的：Agent 一轮里改的画布跟着这一轮撤销，搬之前也是这样）。旧项目第一次读画布时整个搬进去（`legacy/old-canvas.ts`，只搬带旧版 index 的，`.ohmygame/canvas` 已有时不动）。代价是旧版应用不再认得搬过的项目；这一版发出后旧版就不再用了。
- **生成不改提示词：去掉 `omg gen image --transparent`，只留本机的 `omg image cutout`。** 2026-12-07 架构评审第 3 块：`--transparent` 往提示词后面加一句「画在纯品红底上」再抠掉。引擎替人改提示词不对，可能拉低画质；模型自己出透明图要按家按模型查参数（中转也没有），不值得。用 Codex Image 试了 5 张：硬边的像素角色、卡通、宝石抠得干净，毛发和光晕留一圈底色。所以生成只管调模型；要透明图时，Agent 自己决定提示词怎么写，画在纯色底上的用 `omg image cutout` 抠，Skill 里只写这个工具能做什么。
- **插件市场：模型商和 Agent 随包，其余的放市场；索引 v3 和旧版的 v2 并排跑。** 2026-12-07 架构评审第 6 块：换过来以后插件市场一直关着，「发现」只有随包的，`omg plugin publish` 发出去没人列；`ohmygame-plugins` 还在收新版用不上的旧格式 PR。每个插件只放一处，按应用离不开它来分：设置 › 服务商、设置 › Agent 列的 13 个随包（离线能用，跟应用发版），引擎、工具、素材来源放市场（改了不等应用发版），新版的从 2.0.0 起免得和旧标签撞。新索引在 `v3/`，`schemaVersion: 3`，topic、镜像、钥匙和 v2 共用，两边各收自己应用读得懂的，所以现在就能做，旧版用户不受影响；上线那天 v2 停在最后一版。索引任务不跑第三方的代码，只做 `plugins/check.ts` 的检查。市场里的官方插件源码仍放这个仓库的 `plugins/`，`plugins/market.json` 列出它们（2026-12-08）：拷到插件仓库要两边同步，放这里测试、截图、点一遍照旧用得上；引擎不当它们随包，安装包不带，`ohmygame-plugins` 从这里打包发版。见[插件](plugins.zh-CN.md#随包的和市场里的)。
