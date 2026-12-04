# Repository instructions

Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, verification, formatting, and
the contribution workflow. [docs/README.md](docs/README.md) maps modules to
their code, documentation, and tests.

## Git

- Keep PRs focused on one feature, bug fix, documentation change, chore, or refactor.
- Start contribution branches from `dev` and target ordinary PRs at `dev`.
  `main` receives maintainer release PRs from `dev`.
- Never open a PR whose head branch is `dev` or `main`. The repository deletes
  head branches after merge, and deleting `dev` closes or retargets every PR
  based on it. Release and synchronization PRs use a temporary `chore/` branch
  pushed from the source branch; see
  [release preparation](docs/maintaining.md#release-preparation).
- Use `feat/<short-name>`, `fix/<short-name>`, `chore/<short-name>`,
  `refactor/<short-name>`, or `docs/<short-name>` for contribution branches.
- Use Conventional Commit PR titles, for example
  `feat(editor): add marquee selection`, `fix(runtime): handle missing tween state`,
  or `docs(agents): update collaboration rules`.
- PR descriptions must say what changed, why it changed, and how it was checked.

## Changes and verification

- Match existing style and keep unrelated formatting cleanup in a separate PR.
- Update relevant documentation when public behavior or file contracts change.
- Follow [compatibility](docs/compatibility.md) when changing stored data or a
  public contract: migrate where it loads, never overwrite what you can't
  read, and mark compatibility code with when it goes.
- `README.md` is the source for `README.zh-CN.md` and `README.ja.md`. Update
  all three in the same PR, keeping sections, media, and links aligned; say so
  in the PR if a translation's wording must follow later.
- Add new UI text to both `src/renderer/locales/en.ts` and `zh-CN.ts` in the
  same PR, and keep text sent to the agent in English. See
  [UI languages](docs/ui-languages.md).
- Follow [design](docs/design.md) for renderer look and behaviour: read the
  tokens and `src/renderer/ui/` components, and render a visual change in dark
  and light before calling it done.
- Use the [checks guidance](CONTRIBUTING.md#make-and-check-your-change) for the
  change type. Record skipped checks and manual validation still needed.
- Extend existing tests and guides before adding new ones. Follow
  [focused tests and documentation](CONTRIBUTING.md#keep-tests-and-documentation-focused)
  before merging or removing either.
- Work on letting agent CLIs answer outside chat (canvas, naming, plugin models
  and panel assistants) follows
  [docs/agent-models-plan.zh-CN.md](docs/agent-models-plan.zh-CN.md). Implement
  one PR from it at a time, keep to its scope, and confirm scope changes with a
  maintainer before changing the plan.
- Work on rebuilding the canvas (one asset registry and generation service,
  agent media on the canvas, canvas tools for agents, the new editor) follows
  [docs/canvas-plan.zh-CN.md](docs/canvas-plan.zh-CN.md) the same way.
- Work on community Skills on Discover (publishing from GitHub, `publisher/name`
  ids) and the Skills and plugin user docs follows
  [docs/skills-community-plan.zh-CN.md](docs/skills-community-plan.zh-CN.md)
  the same way.
