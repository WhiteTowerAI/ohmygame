# Contributing to OhMyGame

OhMyGame is in beta. Bug reports, documentation improvements, small fixes,
plugins, and feedback from making real games are welcome.

This guide covers the path from choosing work to getting a PR reviewed.
See the [documentation index](docs/README.md) for module guides and the
[中文快速指引](docs/contributing.zh-CN.md) for a short introduction in Chinese.

## Choose something to work on

- Search [existing issues](https://github.com/WhiteTowerAI/ohmygame/issues)
  before reporting a bug. Use the bug report form and include reproduction
  steps, version, platform, and logs with credentials removed.
- Discuss new features and large changes in an issue before implementation.
  Small fixes and documentation corrections can go straight to a PR; an issue
  is useful when the intended behavior needs discussion.
- Look for [`good first issue`](https://github.com/WhiteTowerAI/ohmygame/labels/good%20first%20issue)
  or [`help wanted`](https://github.com/WhiteTowerAI/ohmygame/labels/help%20wanted).
  If none fit, describe the contribution you have in mind in an issue.
- Ask questions and discuss ideas on [Discord](https://discord.gg/TkrgvGQ2Zc).
  Keep decisions and reproduction details in the related issue or PR so others
  can follow them.

Maintainers manage type, area, and progress labels using
[the label workflow](.github/LABELS.md). Acceptance of a feature request does
not by itself mean implementation has been scheduled.

## Fork and create a branch

`dev` is the development integration branch. Start contribution branches from
`dev` and open ordinary PRs against `dev`. `main` is the release branch;
maintainers merge release PRs from `dev` into `main`.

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
`chore/<short-name>`, or `refactor/<short-name>` for your branch. The long-lived
`dev` and `main` branches are maintained separately. Contributors with write
access can use the same branch conventions in the upstream repository.

Choose the PR's base branch explicitly; GitHub may still suggest `main` during
this transition. The [maintainer guide](docs/maintaining.md) covers migration
and releases.

## Start local development

Install Git, Bun 1.4.5 or newer, and Node.js 22.19 or newer, including npm.
CI pins Bun 1.4.5 and Node.js 22.19.0. Use those versions when investigating a
difference between local checks and CI.

```bash
bun install --frozen-lockfile
bun run dev            # web renderer + local daemon
# or
bun run dev:desktop    # Electron app + local daemon
```

For browser development, open <http://127.0.0.1:43120>. Vite forwards API
requests to the daemon at `127.0.0.1:43110`.

No `.env.local`, Supabase setup, cloud repository access, or model credentials
are needed to start the app and work on its interface or run the public checks.
Development on localhost uses a local debug account when either Supabase value
is missing. Click **Sign in** to use it. Local publishing builds the game and
serves a temporary snapshot in Community while the daemon runs.

New installations show a two-step setup before opening Home directly:
preferences (live language, theme, and palette) and AI connection. Installed
coding agent CLIs appear at the top for one-click activation, followed by model
providers (cloud services, local Ollama and LM Studio presets, and custom
OpenAI-compatible endpoints) and a collapsed disclosure for uninstalled CLIs.
Choose the default model on the connection screen and click **Enter studio**, or
click **Skip for now** when no model is connected yet to explore first.
Providers and media models can also be set up in **Settings → Providers**, and
coding agent CLIs in **Settings → Agents**. Public tests use fixtures and
simulated providers.

Bun installs dependencies and runs the build/test toolchain. The standalone
daemon and pinned plugin preparation use Node; desktop development runs the
daemon with Electron's Node. Game workspaces retain their own package-manager
choices. See [runtime.md](docs/runtime.md) for these boundaries.

### First-start preparation and common problems

- The development commands prepare pinned plugins under `.runtime/`.
  First plugin preparation needs network access; prepared archives are reused
  on later starts.
- Plugin preparation is required, including before running tests. It also extracts
  the locked npm packages to `.runtime/preinstalled-plugin-sources/` for integration
  tests; edit plugins in `ohmygame-plugins`, not in this generated directory.
  If its download or checksum check fails,
  check the connection and run `bun run prepare:preinstalled-plugins` again.
- **Start from a Template** uses the catalog and covers in `resources/examples/`.
  The first Play or Remix downloads the files it needs. To preview a new example pin
  before the downloads have been published, run `bun run prepare:examples`
  to build the pinned example repository locally. Both dev modes can use
  those prepared files.
- Browser development uses fixed ports. Stop another local instance if either
  port is occupied. Desktop development chooses a free daemon port.
- Browser development does not provide Electron's `game_use` playtest tool.
  Use `bun run dev:desktop` for desktop windows and agent playtesting.

For local multiplayer games, the agent can call `multiplayer_setup` to start a
daemon-owned Colyseus backend and write its SDK/configuration into the game.
Local validation needs no cloud deployment. See [multiplayer integration](docs/multiplayer.md)
for two-player testing, supported game rules, and the separate public publishing requirements.

Browser development stores project data under `.data/`. Desktop development
uses the app's user-data directory. Set `OHMYGAME_DATA_DIR` and
`PI_CODING_AGENT_DIR` to separate temporary directories when a manual test needs
isolated projects and agent settings. Neither directory belongs in a PR.

## Make and check your change

Keep each PR focused on one feature, bug fix, documentation change, chore, or
refactor. Use the [module map](docs/README.md#where-to-change-things) to find
related code, documents, and tests. Update public behavior documentation when
your change affects it. A change to stored data or a public contract follows
the [compatibility rules](docs/compatibility.md).

Maintainers update [CHANGELOG.md](CHANGELOG.md) during release preparation.
Ordinary contribution PRs do not need a changelog entry; explain user-visible
changes in the PR description so they can be summarized for the next release.

| Change                                    | Local verification                                                                                                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Documentation only                        | Check local links, examples, and formatting; run `git diff --check`. Application builds and tests are optional locally.                                                                                                        |
| Application behavior, dependencies, or CI | Run the public checks below. Add or update tests for new behavior and bug fixes; use a focused test while developing.                                                                                                          |
| UI or desktop behavior                    | Run the public checks and exercise the affected flow in the browser or Electron as appropriate. Include screenshots or a short recording for visual changes; [design](docs/design.md#checking-a-change) lists what to look at. |
| Plugin instructions or examples           | Check the relevant package/file contract and try the affected workflow in a project. If host behavior changes, run the public checks too.                                                                                      |
| Cloud publishing integration              | Run the public checks and describe any cloud verification still needed. Maintainers with cloud access complete the remote contract and staging checks.                                                                         |

Run `bun run docs:check` to check links, images, and heading anchors in tracked
Markdown, plus repository paths in the module map. It reads local files and
reports the source line for each broken reference. After staging a file move,
`bun run docs:check --fix-renames HEAD` can update plain destinations for
unique, content-identical moves. For a committed move, pass the commit before
the move as the base. Review the diff and choose replacement targets for
deleted, split, or edited files.

For changes that need the public checks, run:

```bash
bun run prepare:preinstalled-plugins
bun run changelog:check
bun run docs:check
bun run typecheck
bun run lint
bun run test
bun run build:renderer
bun run test:node-runtime
```

For example, run a focused suite with `bun run test -- test/preview.test.ts`.
`bun run lint` runs oxlint with the rules in [.oxlintrc.json](.oxlintrc.json)
and fails on warnings. To turn a rule off, do it there with a comment saying
why, rather than with inline disable comments.
It then runs `bun run lint:styles`, which counts the colours, font sizes,
weights, radii, shadows and z-indexes the renderer's stylesheets write out
instead of reading the tokens in
[src/renderer/ui/tokens.css](src/renderer/ui/tokens.css). A file may not add
any beyond [the baseline](scripts/style-values-baseline.json); when a change
moves styles onto the tokens, run `bun run lint:styles --update` to lock the
lower counts in. Last, `bun run lint:icons` does the same for icons given a
numeric `size` instead of `size="xs" | "sm" | "md" | "lg"` from
[src/renderer/icons.ts](src/renderer/icons.ts), against
[its baseline](scripts/icon-sizes-baseline.json). Import icons from that file;
lint rejects `@solar-icons` imports anywhere else.
A control's `title` shows as the app's own tip (`TooltipLayer`), so give icon
buttons a `title` or use `IconButton`. App-wide layers use the `--z-*` tokens;
keyboard focus draws one ring everywhere (`src/renderer/ui/base.css`), and with
reduced motion asked for, animations and transitions end at once.
The [CI workflow](.github/workflows/ci.yml) runs on PRs and pushes to `dev` and
`main`, including documentation PRs. It checks the changelog, plugin
preparation, types, lint, tests, the renderer build, and the Node daemon/player
build and startup.
`test:node-runtime` builds the host and player before checking Node startup, so
this sequence covers the full application build without building them twice.
These checks run on Ubuntu. Plugin preparation, types, tests and the Node
startup check also run on macOS and Windows, the platforms the app ships for.
Test shards run alongside the build checks: two on Ubuntu and macOS, and three
on Windows, where the same tests take about twice as long.
Not every run needs every platform, and the organization's few macOS runners
were most of a run's wait. A PR runs every platform unless it changes only
`docs/` and Markdown files at the root; then the checks, build and tests run on
Ubuntu alone. A push to `dev` was already checked as its PR and runs Ubuntu and
the Windows build, which saves the Windows dependency cache. A push to `main`
runs every platform.
[vitest.config.ts](vitest.config.ts) distributes test files by descending size,
dealing them to the shards in turn. Run `bun run test -- --shard=1/2` locally
to run the files of one shard (`1/3` for a Windows shard).
On macOS and Windows, the Node startup and Electron recording checks share
one host build, and the build job also loads the plugins' panels in Electron.
Windows jobs reuse `node_modules` for an exact match on the runner architecture,
setup action, manifest, lockfile, Bun configuration, and dependency patches.
On a miss they run a frozen install. The Windows build on pushes saves that
install in four tar files before running checks. On a hit, Windows extracts
the four files in parallel, each into its own set of top-level package paths.
If extraction fails, CI removes the partial dependency tree and runs a frozen
install. Packing or uploading the cache is optional. The `check` status
requires every build and test shard the run asked for to pass.
When a test cannot hold on one platform, skip only the assertion that does not
apply there, as the file permission checks do on Windows.
CLI integration cases that execute POSIX script fixtures run on Ubuntu and macOS;
Windows still runs the in-process adapter and protocol tests.

Remote publishing contract tests in `test/publish.test.ts` skip when the private
cloud repository or its dependencies are unavailable. That is expected for
public-only checkouts; mention the skips in your PR. A passing public suite
does not verify the hosted service. See [cloud integration](#cloud-integration)
and the [maintainer guide](docs/maintaining.md#review-and-merge).

For canvas drag changes, run `node --import tsx scripts/bench-canvas/run.cjs`.
Pass another checkout directory to measure that revision using the same fixture
and installed dependencies. A hidden, unthrottled Electron window runs the
production renderer and processes mouse events on a 320-node board with 2,400 catalog entries. The benchmark checks the
saved position after each drag and verifies renamed and missing assets. Compare
the p50/p95 time spent preparing nodes separately from the wait for the next
animation frame. Repeat both revisions on the same machine.

### Keep tests and documentation focused

- Extend an existing test or guide before adding one. Merge tests only when
  they share setup and inputs at the same boundary, and keep every assertion.
- Before removing a test, name the remaining test that guards its behavior or
  state that the behavior is no longer supported. A passing suite or unchanged
  line coverage is not proof; `bun run test:ablation` injects known faults and
  reports which test groups catch them. Diagnose or quarantine slow and flaky
  tests rather than deleting them or adding retries.
- Keep each rule in one guide and link to it from indexes and summaries. Put
  run-specific counts and logs in the PR. Translations and shipped agent
  instructions have their own readers, even when the wording is similar.
- AI can propose duplicates and merges; the evidence above and review decide.

## Formatting

Match the surrounding style when editing an existing file and keep formatting
changes limited to the parts you touch. The repository has not been fully
formatted with Prettier; whole-file checks are not required for existing files.

Use the repository's Prettier configuration for new supported files:

```bash
bunx --bun --no-install prettier --check <new files>
```

Keep broad formatting cleanup in a separate PR. CI does not enforce
repository-wide formatting.

## Open a pull request

Commit your change and push your contribution branch to your fork:

```bash
git push --set-upstream origin fix/short-description
```

Open a PR against **`WhiteTowerAI/ohmygame:dev`**. Use a Conventional Commit
title, such as `fix(runtime): handle missing tween state` or
`docs(contributing): clarify local setup`.

Fill in the PR template with what changed, why it changed, and how it was
checked. Link related issues; use `Closes #123` only when the PR fully resolves
the issue. Record the commands, results, skipped checks, and any manual
verification still needed. Include screenshots or a short recording for UI
changes.

Draft PRs are welcome for early feedback. Mark the PR ready when its intended
scope is complete. Respond to review comments and push follow-up changes to
the same branch. If it needs to catch up with development:

```bash
git fetch upstream
git merge upstream/dev
```

Resolve conflicts and rerun the affected checks. If you get stuck, explain the
blocker in the PR; maintainers can help narrow the remaining work. Maintainers
review scope, behavior, and verification before merging. See
[review and merge](docs/maintaining.md#review-and-merge) for that process.

## Configuration

Local development works with the defaults above. Use [.env.example](.env.example)
as a reference when an integration needs configuration; put only the settings
you need in an ignored `.env.local` and restart development after changing them.

### Sign-in (Supabase)

To test real authentication, use a Supabase project with Google, GitHub, and
Email Auth enabled. Add the renderer URL to its allowed redirect URLs and set
these public values:

```dotenv
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_your-key
```

Configuring both values disables debug sign-in and local debug publishing.
Production builds never enable the debug fallback. Real cloud publishing also
requires a matching Cloud API deployment.

For desktop OAuth, allow `http://127.0.0.1:*/auth/callback/**`. The app opens
the system browser and receives the result through a temporary loopback server.

Email sign-in sends a one-time code instead of a link, so it works in the
desktop app without a redirect. Edit the project's **Confirm signup** and
**Magic Link** email templates to show `{{ .Token }}` in place of the link:
Supabase sends the first to a new address and the second to an existing
account. The first code for an address
creates its account; Supabase links it to a Google or GitHub account with the
same verified address. Supabase's built-in mailer sends only a few emails an
hour, so set up custom SMTP before real users sign in with email.

### Cloud integration

The Community website and hosted Publish service are in
[`ohmygame-cloud`](https://github.com/WhiteTowerAI/ohmygame-cloud), which is
currently private. Access is optional for contributing to this repository.
The public client contract is [src/shared/publish-v1.ts](src/shared/publish-v1.ts);
[free cloud models](docs/free-cloud-models.md) documents the model/quota boundary.

If you have access, point the client at your local or preview Cloud API:

```dotenv
CLOUD_API_URL=http://127.0.0.1:43130
```

Cloud setup and the server contract are in that repository's
[`docs/publish-v1.md`](https://github.com/WhiteTowerAI/ohmygame-cloud/blob/main/docs/publish-v1.md).
Remote contract tests use an adjacent `ohmygame-cloud` checkout with its
dependencies installed, or a checkout selected by `OHMYGAME_CLOUD_ROOT`.
Contributors without access can describe the required cloud verification in
their PR so a maintainer can complete it.

### Projects, proxies, and desktop packaging

- Removing a project that uses an existing workspace folder never deletes
  that folder.
- Network defaults to Direct. Select Automatic in **Settings → Network** to
  honor `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` (either case), or select Manual
  to set a proxy URL. Local traffic bypasses the proxy. See
  [network proxy](docs/runtime.md#network-proxy).
- The desktop app manages its own authenticated daemon; the renderer has no
  Node.js access.
- Signing, hosted update feeds, and release credentials are maintainer tasks.
  See [desktop releases](docs/desktop-releases.md).

## Security and license

Report security issues privately using [SECURITY.md](SECURITY.md).
By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
