# Contributing to OhMyGame

OhMyGame is in beta. Bug reports, documentation improvements, small fixes,
plugins, Skills, and feedback from making real games are welcome.

This guide covers the path from choosing work to getting a PR reviewed. The
[中文快速指引](docs/contributing.zh-CN.md) is a short introduction in Chinese.
How the engine runs, packages, and talks to its frontends is in
[the engine](docs/engine.md); why things are as they are, in
[decisions](docs/decisions.md).

## Choose something to work on

- Search [existing issues](https://github.com/WhiteTowerAI/ohmygame/issues)
  before reporting a bug. Use the bug report form and include reproduction
  steps, version, platform, and the report `omg doctor --bundle report.zip`
  makes (keys and tokens are taken out).
- Discuss new features and large changes in an issue before implementation.
  Small fixes and documentation corrections can go straight to a PR.
- Look for [`good first issue`](https://github.com/WhiteTowerAI/ohmygame/labels/good%20first%20issue)
  or [`help wanted`](https://github.com/WhiteTowerAI/ohmygame/labels/help%20wanted).
  If none fit, describe the contribution you have in mind in an issue.
- Ask questions and discuss ideas on [Discord](https://discord.gg/TkrgvGQ2Zc).
  Keep decisions and reproduction details in the related issue or PR so others
  can follow them.

Maintainers manage type, area, and progress labels using
[the label workflow](.github/LABELS.md). Accepting a feature request does not
by itself mean it is scheduled.

## Fork and create a branch

`dev` is the development branch. Start contribution branches from `dev` and
open PRs against `dev`. `main` is the release branch; maintainers merge
release PRs from `dev` into `main`.

Fork [the repository](https://github.com/WhiteTowerAI/ohmygame/fork), then
replace `YOUR_USERNAME` below with your GitHub username:

```bash
git clone https://github.com/YOUR_USERNAME/ohmygame.git
cd ohmygame
git remote add upstream https://github.com/WhiteTowerAI/ohmygame.git
git fetch upstream
git switch --no-track -c fix/short-description upstream/dev
```

Use `feat/<short-name>`, `fix/<short-name>`, `docs/<short-name>`,
`chore/<short-name>`, or `refactor/<short-name>` for your branch.

## Start local development

Install Git, [Bun](https://bun.sh) 1.4.5 or newer, Node.js 22.18 or newer, and
[Rust](https://rustup.rs).

```bash
bun install --frozen-lockfile
bun run omg open       # builds the CLI, starts the engine, opens the app in the browser
bun run omg --help     # every command the engine has
```

`bun run omg` builds and runs the `omg` CLI from `crates/omg`; the first build
takes a minute. The engine it starts keeps its state in `~/.ohmygame`. To keep
your own projects and sign-in out of the way, give every trial its own home:

```bash
export OMG_HOME="$(mktemp -d)" OMG_KEYCHAIN=file
bun run omg open
bun run omg stop       # when done, then delete the folder
```

No account, cloud access, or model keys are needed to work on the interface
or run the checks: tests use fake agents, a fake cloud (`test/fakes.ts`), and
test-only entries. To try real agents, have Claude Code, Codex, or another
agent installed and signed in, or set a provider's key in Settings →
Providers for the built-in Pi.

To work on the web UI with hot reload, run its dev server against a running
engine (`OMG_ENGINE_URL=<engine> bun run --cwd apps/web dev`) and open the
`/login#…` path that `omg open --no-browser` prints. The desktop shell
(`apps/desktop`, Tauri) builds with `bun run package --desktop`; see
[packaging and installing](docs/engine.md#packaging-and-installing).

The packages games and plugin pages import (`@ohmygame/game-sdk`,
`@ohmygame/plugin-ui`) and the multiplayer room service are in
[`sdk/`](sdk/README.md), a workspace of their own.

## Make and check your change

Keep each PR focused on one feature, bug fix, documentation change, chore, or
refactor. Everything a frontend does goes through the engine's command
catalog: a new capability is an entry in `packages/engine`, and the CLI, web
UI, MCP server, and agents all get it from there. A change to stored data or a
public contract follows the [compatibility rules](docs/compatibility.zh-CN.md).

Maintainers update [CHANGELOG.md](CHANGELOG.md) during release preparation.
Ordinary PRs do not need a changelog entry; explain user-visible changes in
the PR description so they can be summarized for the next release.

| Change | Local verification |
| --- | --- |
| Documentation only | Check links and examples; run `git diff --check`. |
| Engine, CLI, dependencies, or CI | Run `bun run check`. Add or extend tests for new behavior and bug fixes; a new or changed capability needs a case in `test/cli.test.ts`, where the Rust CLI and the engine meet. `bun run bench` when the CLI, engine startup, or the protocol changes. |
| Web UI | Run `bun run check`, then `bun run build:web && node scripts/web-shots.ts <out>` and look at the pages in light and dark. `node scripts/web-flows.ts <out>` clicks through the main flows. Include screenshots in the PR. |
| Desktop shell | `bun run check:desktop` lints, builds, and tries it in a temp home. |
| `sdk/` | `cd sdk && bun install && bun run check`. |
| Plugins and Skills | `omg plugin check <folder>` runs a plugin's examples; try the workflow in a project. See [plugins](docs/plugins.zh-CN.md) and [Skills](docs/skills.zh-CN.md). |

`bun run check` runs the type checks, oxlint (warnings fail), the
compatibility markers check, Clippy, the CLI's Rust tests, and the Vitest
suite. Run one test file with `bunx vitest run test/preview.test.ts`.
`cargo test` does not rebuild `target/debug/omg`; run `cargo build` before
trying the binary by hand.

UI work uses the tokens and components in `apps/web/src/ui/` and the page
classes in `apps/web/src/ohmygame.css`; text goes through `t()` with English
and Chinese. The look is flat (no shadows, outlined fields) with no motion by
default.

The [CI workflow](.github/workflows/ci.yml) runs `bun run check` on Ubuntu
and Windows for every PR, plus the SDK's checks. macOS runners often queue for
long, so a PR runs macOS only when it touches what differs there (the CLI, the
desktop shell, packaging, or a line naming `darwin` or `process.platform`);
every push to `dev` runs macOS. The Windows package, the desktop shell, and the
speed targets run when a PR changes what they cover. Docs-only changes skip CI.
A new push to a PR cancels its older run. Pushes to `dev` also run Ubuntu and
the Windows package; pushes to `main` run everything. Actions are pinned to commit SHAs, which Dependabot raises.

### Keep tests and documentation focused

The rules are in [AGENTS.md](AGENTS.md#tests-and-documentation), the same for
people and agents: extend before adding, test a behavior once at the layer
that proves it best, name the test that still guards a behavior before
removing one, and keep each rule in one document.

### Trying things safely

Never point a trial at your real data: use `OMG_HOME` as above, and never
share test games to the real cloud, since sharing lists them in the
community. Try real agents in a folder under the system temp directory, not
inside a git repository, and delete it afterwards: it may hold copied
credentials. Secrets never appear in output, logs, or `--json`.

## Open a pull request

Commit your change and push your branch to your fork:

```bash
git push --set-upstream origin fix/short-description
```

Open a PR against **`WhiteTowerAI/ohmygame:dev`**. Use a Conventional Commit
title, such as `fix(chat): keep the queue after a stop` or
`docs(contributing): clarify local setup`. Code, comments, and commit messages
are in English.

Fill in the PR template with what changed, why it changed, and how it was
checked. Link related issues; use `Closes #123` only when the PR fully resolves
the issue. Record the commands, results, skipped checks, and any manual
verification still needed.

Draft PRs are welcome for early feedback. Respond to review comments and push
follow-up changes to the same branch. To catch up with development:

```bash
git fetch upstream
git merge upstream/dev
```

Maintainers review scope, behavior, and verification before merging; see
[the maintainer guide](docs/maintaining.md).

## Security and license

Report security issues privately using [SECURITY.md](SECURITY.md).
By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
