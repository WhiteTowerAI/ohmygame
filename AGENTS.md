# Repository instructions

OhMyGame is engine-first: the engine is the product, and the CLI, web UI,
desktop shell, MCP adapter and third-party clients are equal frontends of one
public command catalog. Before changing an area, read its document:
[decisions](docs/decisions.md) (why things are as they are),
[plugins](docs/plugins.zh-CN.md), [Skills](docs/skills.zh-CN.md),
[compatibility](docs/compatibility.zh-CN.md) and
[foundation](docs/foundation.zh-CN.md) (agents, providers, panels). How the
engine runs and packages: [docs/engine.md](docs/engine.md); contributing:
[CONTRIBUTING.md](CONTRIBUTING.md); reviews and releases:
[docs/maintaining.md](docs/maintaining.md).

- What stays compatible across versions, where compat code goes and when it
  is removed: [docs/compatibility.zh-CN.md](docs/compatibility.zh-CN.md).
  Internal code never keeps a wrapper or an old name. Stores go through
  `packages/engine/src/core/stored.ts`. Workarounds for an external agent or
  platform quirk stay off hot paths and out of compliant peers' way: handle
  the specific failure or miss, and mark temporary external-bug workarounds
  `compat:`.
- Fix the root cause, not the symptom: confirm the problem is real and worth
  the complexity, fix it where the invariant breaks without detours, and check
  sibling drivers, routes, stores and platforms (`git grep`) for the same
  defect.
- Restraint first: use the runtime, OS and workspace primitives before adding
  a package, crate, config knob or subsystem; discuss new dependencies and
  large designs before building them.
- No redundant code: before adding a helper, look for one that does it
  (`git grep`); change every caller instead of adding a variant; delete what
  a change leaves unused in the same commit.
- Never touch real data: tests and trials use a test directory (`OMG_HOME`), never
  `~/.ohmygame/`, nor the old Electron app's data directory.
  Never share test games to the real cloud: sharing lists them in the
  community. Use the fake cloud in `test/fakes.ts`.
- Everything a frontend does goes through the catalog. A private route is a
  bug, except for the page's own display state (`/v1/ui`), which no other
  frontend uses. What only a desktop can do (windows, dialogs, a terminal)
  goes in the shell, not the engine. Secrets never appear in output, logs or
  `--json`.
- Record decisions and their reasons in `docs/decisions.md`.
- Code, comments and commit messages in English, and these guides:
  `README.md` (`README.zh-CN.md` and `README.ja.md` follow it),
  `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `sdk/`, `docs/engine.md`
  and `docs/maintaining.md`. The other guides in `docs/` are in Chinese.
- A correction becomes a rule here at once; a rule broken twice becomes a
  test, check or hook, and its text goes.
- Build UI from the tokens and components in `apps/web/src/ui/` and the page
  classes in `apps/web/src/ohmygame.css` (taken over from the Electron app;
  change them there); the web UI's own rules go in `apps/web/src/app.css`,
  text through `t()`. Check dark and light.
- Read third-party Skills and guides online to learn from them; never
  download or install them here.

## Tests and documentation

- Extend an existing test or guide before adding one. Merge tests only when
  they share setup and inputs at the same boundary, and keep every assertion.
- Test a behavior once, at the layer that proves it best, against the real
  code rather than mock markup or source text. A capability change in the
  engine needs an end-to-end case in `test/cli.test.ts`: the Rust CLI and the
  TS engine only meet there. Pure style and layout fixes are checked with
  `scripts/web-shots.ts`, not synthetic browser tests.
- Before removing a test, name the remaining test that guards its behavior or
  say the behavior is gone. A passing suite is not proof. Diagnose slow and
  flaky tests instead of deleting them or adding retries.
- Keep each rule in one document and link to it from the others. Counts and
  logs of one run go in the pull request, not in guides.

## Checks

- `bun run check` before calling work done; `bun run bench` when the CLI,
  engine startup or the protocol changes. When a check decides the next step
  (commit, amend), read its exit status: `cmd | tail` reports `tail`'s.
- A web UI change: `bun run build:web && node scripts/web-shots.ts <out>
  [path ...]` renders it signed in, light and dark, against sample projects;
  look at both before calling it done. `node scripts/web-flows.ts <out>
  [--lan]` clicks through it and fails on the first step that breaks.
- `cargo test` does not rebuild `target/debug/omg`; run `cargo build` before
  trying the binary by hand. A stale binary can start a stray engine.
- Try things against real agents in a folder under the system temp
  directory, never inside a git repository, with `OMG_KEYCHAIN=file` and
  `OMG_LAN_ADDRESS=127.0.0.1`; stop the engine and delete the folder
  afterwards (it may hold copied credentials). A real Claude Code run there
  also leaves `~/.claude/projects/<temp folder's name>`: delete it. Programs
  that keep data in `~/Library` (WebKit, so the desktop shell) get a profile
  in the temp folder.
- On macOS temp folders are symlinks (`/var` → `/private/var`); tests that
  compare paths use `realpathSync` on them.
- `sdk/` is its own workspace (`cd sdk && bun install && bun run check`); its
  packages are released on their own, see [sdk/README.md](sdk/README.md).

## Git

- Start branches from `dev`, named `feat/`, `fix/`, `chore/`, `refactor/` or
  `docs/<short-name>`, and target pull requests at `dev`; `main` receives the
  maintainers' release pull requests from `dev`.
- Never open a pull request whose head is `dev` or `main`: head branches are
  deleted after merge, and deleting `dev` closes every pull request on it.
  Release and sync pull requests use a temporary `chore/` branch.
- One feature, fix, docs change, chore or refactor per pull request, with a
  Conventional Commit title such as `fix(chat): keep the queue after a stop`.
  Stage explicit paths and check `git diff --stat` against `dev` before
  pushing so unrelated edits never ride along.
  The description says what changed, why, and how it was checked.
- While iterating fast, commit related work on one branch and push it without
  a pull request (CI runs only on pull requests); open one pull request when
  the batch is done. Work on the next thing while its CI runs.
