# Repository instructions

OhMyGame Next is an experiment: the engine is the product, and the CLI, web
UI, desktop shell, MCP adapter and third-party clients are equal frontends of
one public command catalog. Read [docs/plan.zh-CN.md](docs/plan.zh-CN.md)
before changing anything.

- Compatibility follows [docs/compatibility.zh-CN.md](docs/compatibility.zh-CN.md).
  Until the release that replaces the old app, change formats, commands and
  the protocol freely; internal code never keeps a wrapper or an old name.
  Importing the old app's data is compatibility code already: mark it with
  `// compat:` and when it goes.
- No redundant code: before adding a helper, look for one that does it
  (`git grep`); change every caller instead of adding a variant; delete what
  a change leaves unused in the same commit.
- Never touch real data: use `~/.ohmygame-next/` (or a test directory), never
  the OhMyGame app's data directory except to read it in `dev import-settings`.
  Never share test games to the real cloud: sharing lists them in the
  community. Use the fake cloud in `test/fakes.ts`.
- Everything a frontend does goes through the catalog. A private route is a
  bug, except for shell capabilities such as windows and dialogs.
- Every catalog entry declares a risk class: `read`, `write`, `paid`, `public`
  or `secret`. Secrets never appear in output, logs or `--json`.
- Each hypothesis keeps its scripts and results in `experiments/<id>/`.
  Record decisions and their reasons in `docs/decisions.md`.
- Code, comments and commit messages in English; plans and results in Chinese.
- Improve as you go, following [docs/evolution.zh-CN.md](docs/evolution.zh-CN.md):
  a correction becomes a rule here at once; work done twice becomes a Skill in
  `.claude/skills/` (`.agents/skills` links to it); a rule broken twice becomes
  a test, check or hook. Write no Skill without first seeing an agent fail
  without it, and evaluate Skill changes against a baseline.
- Build UI as OhMyGame's: its tokens, `ui/` components and page classes come
  from `scripts/ohmygame-ui.ts` (run it again after using a new class); Next's
  own rules go in `apps/web/src/next.css`, text through `t()` with every key in both
  `locales/en.ts` and `locales/zh-CN.ts`. Fix the old
  app's detours instead of copying them. Check dark, light and phone.
- Read third-party Skills and guides online to learn from them; never
  download or install them here.

## Tests and documentation

- Extend an existing test or guide before adding one. Merge tests only when
  they share setup and inputs at the same boundary, and keep every assertion.
- Test a behavior once, at the layer that proves it best: an end-to-end case
  in `test/cli.test.ts` doesn't need a unit test saying the same.
- Before removing a test, name the remaining test that guards its behavior or
  say the behavior is gone. A passing suite is not proof. Diagnose slow and
  flaky tests instead of deleting them or adding retries.
- Keep each rule in one document and link to it from the others. Counts and
  logs of one run go in `experiments/`, not in guides.

## Checks

- `bun run check` before calling work done; `bun run bench` when the CLI,
  engine startup or the protocol changes.
- A capability change in the engine needs an end-to-end case in
  `test/cli.test.ts`: the Rust CLI and the TS engine only meet there.
- Bun installs packages in isolation: a package may import only what its own
  `package.json` lists. Entries take `Type` from the engine, not `typebox`.
- `cargo test` does not rebuild `target/debug/omg`; run `cargo build` before
  trying the binary by hand. A stale binary can start a stray engine.
- Try things against real agents and the real old daemon in a folder under
  the system temp directory, never inside a git repository, and stop the
  engine and delete the folder afterwards (it may hold copied credentials).
- A web UI change: `bun run build:web && node experiments/web-shots.ts <out>
  [path ...]` renders it signed in, light and dark, against sample projects;
  look at both before calling it done. `node experiments/web-flows.ts <out>
  [--lan]` clicks through it (new game, playtest, generating, phone pairing)
  and fails on the first step that breaks.
- Tests never listen on the real local network: engines in tests get
  `lanAddress: () => "127.0.0.1"` or `OMG_LAN_ADDRESS=127.0.0.1`. Checking
  pairing on the real address belongs in a temp home, unpaired and deleted
  afterwards.
- When the legacy bridge or `test/fixtures/fake-legacy.ts` changes, run
  `OMG_LEGACY_ROOT=<OhMyGame checkout> node experiments/legacy-smoke.ts`: the
  same scenarios against the real old daemon. Fix the fake where they differ.
- Never sign in against the person's keychain from a test or experiment:
  `OMG_KEYCHAIN=file` (vitest sets it) or a keychain file you created.
  `security` sent to a keychain path that doesn't exist writes to the login
  keychain instead. Afterwards `security find-generic-password -s "OhMyGame
  Next"` must exit 44.
- Programs that keep data in `~/Library` (Electron, WebKit, so the desktop
  shell) get a profile in the temp folder or have the folders this run made
  removed by name afterwards; `test/leftovers.ts` fails a test run that adds
  to the home folder or the login keychain.
- A real Claude Code run in a temp folder leaves a folder named after it in
  `~/.claude/projects/`, even with `--no-session-persistence`; delete it by
  the temp folder's name when done (H1 left six until M6).
- When a check decides the next step (commit, amend), read its exit status:
  `cmd | tail` reports `tail`'s.
- On macOS temp folders are symlinks (`/var` → `/private/var`); tests that
  compare paths use `realpathSync` on them.
