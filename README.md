<div align="center">

<a href="https://ohmygame.ai"><img src="docs/assets/banner.webp" alt="OhMyGame — the open-source studio for making games with AI" width="100%" /></a>

<p><b>The open-source studio for making games with AI.</b></p>

<p>
  <a href="https://github.com/WhiteTowerAI/ohmygame/releases"><img alt="Release" src="https://img.shields.io/github/v/release/WhiteTowerAI/ohmygame?include_prereleases&style=flat-square&label=release" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" /></a>
  <a href="https://discord.gg/TkrgvGQ2Zc"><img alt="Discord" src="https://img.shields.io/badge/discord-join-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
</p>

<p><a href="https://trendshift.io/repositories/291307?utm_source=repository-badge&amp;utm_medium=badge&amp;utm_campaign=badge-repository-291307" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/repositories/291307" alt="WhiteTowerAI%2Fohmygame | Trendshift" width="250" height="55"/></a></p>

<p><b>English</b> | <a href="README.zh-CN.md">简体中文</a> | <a href="README.ja.md">日本語</a> | <a href="README.ko.md">한국어</a></p>

<p>
  <a href="https://ohmygame.ai">Website</a> ·
  <a href="https://ohmygame.ai/docs/">Docs</a> ·
  <a href="https://ohmygame.ai/community/">Community games</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p><a href="https://ohmygame.ai"><img src="docs/assets/screenshot.webp" alt="OhMyGame: chat with the agent on the left, the game it built running on the right" width="100%" /></a></p>

</div>

Describe a game, and the agent designs it, makes the art, writes the code,
plays it to check it works, and publishes it to a link anyone can open.
Design docs, images, video, 3D, and audio live on one canvas next to the code,
instead of across five different apps.

> [!NOTE]
> OhMyGame is in beta. Expect rough edges, and tell us what breaks.

## Download

| Platform                         | Download                                                   |
| -------------------------------- | ---------------------------------------------------------- |
| macOS (Apple silicon and Intel)  | [OhMyGame for Mac](https://ohmygame.ai/download/mac)       |
| Windows (x64)                    | [OhMyGame for Windows](https://ohmygame.ai/download/windows) |

Older builds and release notes are on [Releases](https://github.com/WhiteTowerAI/ohmygame/releases).
The Windows build isn't code-signed yet, so SmartScreen may warn on first install.

On macOS, open the DMG and drag OhMyGame to Applications or a writable APFS
external drive (choose **OhMyGame → Install omg Command…** to link `omg` and
`ohmygame` for your terminal). On Linux—or from a terminal on macOS—you can also
install with the script below (on macOS this puts the app in `~/Applications`;
Linux opens OhMyGame in the browser with `omg open`):

```bash
curl -fsSL https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:
`irm https://github.com/WhiteTowerAI/ohmygame/releases/latest/download/install.ps1 | iex`.
Coming from an earlier OhMyGame? Its last update installs this one and brings
your projects, canvas, chats, shared games, keys and settings over; on Windows
it then uninstalls itself. Its own data folder stays as it was.

OhMyGame ships without a model. On first launch, connect a provider or a
coding agent you already use: [first run](https://ohmygame.ai/docs/first-run/).

## Features

- **Let the agent build the game.** The agent drafts the design doc, writes the
  code, runs the game in a live preview, then plays it and tries a fix when something breaks.
- **One canvas for every asset.** Generate images, video, 3D models, animation,
  voices, sound effects, and music with AI, and keep them organized on one
  canvas, ready to use in your game.
- **Publish to a link.** Anyone can play it in the browser, and it shows up in
  the [Community](https://ohmygame.ai/community/). A multiplayer game's rooms,
  and its players' sign-in, saves, and leaderboards, come with it.
- **Extend it with plugins.** A plugin can teach the agent new skills, give it
  new tools, and add panels, agents, and model providers to the app. Official
  plugins cover Godot, Unity, Unreal Engine, Blender, Aseprite, Tiled, and TapTap Maker:
  add one from **Discover** in **Plugins**, or with `omg plugin add godot`. Or
  [make your own](https://ohmygame.ai/docs/plugins/make/).
- **Add Skills.** A Skill teaches the agent one kind of work, like a pixel
  style or hit feel. Install one from **Discover** in **Skills**, or from
  GitHub, a folder, or a ZIP, for every project or for one project. Save one
  from a conversation that went well, and
  [publish your own](https://ohmygame.ai/docs/skills/publish/).
- **Bring your own agent.** Run OhMyGame on the built-in Pi agent with
  your own model providers' keys, or on Claude Code, Codex, Antigravity or
  OpenCode. No per-run credits. It works the other way too: use the
  canvas, media generation, and playtesting from your own agent, with
  `omg setup` for Claude Code and Codex or `omg mcp` for any other.
  [Models](https://ohmygame.ai/docs/models/) ·
  [Agents](docs/engine.md#chats-and-agents)
- **Use it from anywhere.** One local engine runs everything, and the desktop
  app, the browser, the `omg` command line, and a phone on the same Wi-Fi are
  equal ways into it. Whatever you can do, an agent can do too.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/engine-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/engine-light.svg" />
    <img alt="OhMyGame's architecture: one engine on your computer, which the desktop app, the browser, the omg command line, a phone and your own agent all reach, running coding agents, plugins, Skills and the game SDK" src="docs/assets/engine-light.svg" width="100%" />
  </picture>
</p>

## What you can make

Three games our team made with OhMyGame:

<table>
  <tr>
    <td width="33%"><img src="docs/assets/showcase/interactive-film.webp" alt="An interactive film made with OhMyGame" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/island-builder.webp" alt="An island builder made with OhMyGame" width="100%" /></td>
    <td width="33%"><img src="docs/assets/showcase/deckbuilding-roguelike.webp" alt="A deckbuilding roguelike made with OhMyGame" width="100%" /></td>
  </tr>
  <tr>
    <td align="center">Interactive film</td>
    <td align="center">Island builder</td>
    <td align="center">Deckbuilding roguelike</td>
  </tr>
</table>

**Web games** (Phaser, Three.js, React Three Fiber) are the best place to
start. **General games** work with any engine or stack.
Web games can be **multiplayer**, from board and card games to realtime arenas,
played online with friends with no server of your own. See
[Multiplayer](sdk/multiplayer.md).
[Play what others made](https://ohmygame.ai/community/).

## Documentation

Guides for using OhMyGame are at **[ohmygame.ai/docs](https://ohmygame.ai/docs/)**:
[install](https://ohmygame.ai/docs/install/),
[first run](https://ohmygame.ai/docs/first-run/),
[models](https://ohmygame.ai/docs/models/),
[Skills](https://ohmygame.ai/docs/skills/), and
[plugins](https://ohmygame.ai/docs/plugins/).

Technical references live in this repo under [`docs/`](docs/), such as
[the engine](docs/engine.md) (running, packaging, agents, the protocol),
[decisions](docs/decisions.md), the [game SDK](sdk/README.md), the
[plugin contract](docs/plugins.md), and [Skills](docs/skills.md).

## Build from source

Requires [Bun](https://bun.sh) 1.4.5+, Node.js 22.18+, and Rust.

```bash
git clone https://github.com/WhiteTowerAI/ohmygame.git
cd ohmygame
bun install --frozen-lockfile
bun run dev            # builds the CLI, starts the engine, opens the app with hot reload
bun run check          # typecheck, lint, and tests
```

Packaging, the desktop app, and releasing are in [the engine](docs/engine.md);
how to work in this repo is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Privacy

Your projects and API keys stay on your machine, and prompts go straight to the
providers you choose. You only need an account to publish. OhMyGame sends no usage data or crash
reports; `omg doctor --bundle report.zip` packs a log for a problem report,
with tokens and keys taken out.

## Contributing

Issues and pull requests are welcome. Branch from `dev` and open PRs against
`dev`; `main` holds releases. Read [CONTRIBUTING.md](CONTRIBUTING.md), pick
up a [`good first issue`](https://github.com/WhiteTowerAI/ohmygame/labels/good%20first%20issue)
or [`help wanted`](https://github.com/WhiteTowerAI/ohmygame/labels/help%20wanted)
issue, and report security problems privately through [SECURITY.md](SECURITY.md).

## Community

[Discord](https://discord.gg/TkrgvGQ2Zc) ·
[QQ group 460706923](https://qun.qq.com/universal-share/share?ac=1&authKey=65LzSf96ttluVSAPzPKJvrsoQ0NSQHPJnhgJImnnqIik9uK64ljVd%2FzkRWb8Xanz&busi_data=eyJncm91cENvZGUiOiI0NjA3MDY5MjMiLCJ0b2tlbiI6InNUNWR3U05OeVlMZEVCK0YxNUNKckplazliYklGRnV6ZUZGM1NlV29vYVdKNGkrR2g2c28zNG1kdDFFcHllczMiLCJ1aW4iOiIyNDUxMjQwODEifQ%3D%3D&data=CQ5T4W2Ac1NWWg56dH_HQwixT7faVMm5Xq5kZsLgx9TDBGxeqs3mwXNLVUpO83oOUobc1qXBosRKYmWnziWboA&svctype=4&tempid=h5_group_info) ·
[Issues](https://github.com/WhiteTowerAI/ohmygame/issues)

## Star History

<a href="https://www.star-history.com/?repos=whitetowerai%2Fohmygame&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=whitetowerai/ohmygame&type=date&legend=top-left" />
  </picture>
</a>

## License

[Apache-2.0](LICENSE). The OhMyGame name and logo are not covered by the license.
