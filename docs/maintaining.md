# Maintainer workflow

Use [CONTRIBUTING.md](../CONTRIBUTING.md) for contributor-facing rules and
[the label workflow](../.github/LABELS.md) for issue states. This guide covers
maintainer decisions: review, dependencies, and releases.

## Branches

- `dev` integrates ordinary contributions.
- `main` receives reviewed releases from `dev` and exceptional release fixes.
- Contribution branches use the prefixes in `CONTRIBUTING.md`.

Merge PRs with a merge commit, so both long-lived branches keep their shared
history. Head branches are deleted after merge, so never open a PR whose head
is `dev` or `main`: deleting `dev` closes every PR that targets it and
retargets the rest to `main`. Release and sync PRs use a temporary `chore/`
branch.

GitHub's default branch is still `main`, so new PRs may suggest it: check
that ordinary PRs target `dev`. Setting the default branch to `dev`, and rules
on both branches (a PR, a review, the `CI result` check, no deletion or force
push), are repository settings an administrator makes. Require `CI result`
rather than the jobs it waits for: their names change with what a PR touches,
and a docs-only PR skips them.

## Issue triage and starter tasks

Confirm reproduction details and choose a type and relevant areas. Use
`flag: needs-info` for a specific missing detail, link duplicates to their
original issue, and explain acceptance, postponement, or closure. Keep one
status label on each open issue.

Keep three to five starter tasks when suitable work is available. Before
adding `good first issue`, write down the problem and expected behavior, the
code and documents to read, how to reproduce and check it, and what done
looks like. Use `help wanted` for accepted work open to the community, and
record who is working on a task to avoid duplication.

## Review and merge

Start with whether the problem is real and worth the complexity, and whether
the change fixes the root cause across sibling paths directly rather than
patching a symptom or adding detours and redundant code ([AGENTS.md](../AGENTS.md)).
Check that ordinary PRs target `dev`, have a focused scope (no unrelated files
in the diff) and a Conventional Commit title, and say what changed, why, and
how they were checked. Review
behavior, tests, public contracts, and documentation together, and the
screenshots for UI changes. A change to stored data or a public contract
follows [compatibility](compatibility.md). Confirm CI passed for the
latest revision and resolve substantive review comments before merging.

The checks use a fake cloud (`test/fakes.ts`). For changes to sign-in,
sharing, or the model relay, a maintainer with cloud access tries them against
staging and records the result in the PR; never share test games to the real
community.

After merging, close fully resolved issues or explain what remains.

## Dependency updates

Dependabot opens PRs into `dev` on the 1st and 15th of each month from
[dependabot.yml](../.github/dependabot.yml), for the root workspace, `sdk/`,
the Rust crates (`crates/omg`, `apps/desktop`), and GitHub Actions. GitHub reads that file from the default branch, so a
change to it takes effect once it reaches `main`. Pi
(`@earendil-works/pi-coding-agent`) and `typebox` move together: the engine
drives Pi over its RPC, so run the chat tests on a Pi update.

Dependabot does not open security updates for Bun. Run `bun audit` and raise
the package by hand.

## Official plugins and offline seeds

Official plugins publish independently through `WhiteTowerAI/ohmygame-plugins`
into the signed v3 plugin index (`ohmygame/<name>`). Packaged OhMyGame builds
ship only the curated offline seeds (the built-in model providers and
recommended ACP agents) under `lib/omg/engine/plugins/` with a `seeds.json`
runtime whitelist.

- **Refreshing locked seeds**: run `bun run seeds:sync` to fetch the latest
  signed v3 releases for the curated seeds, verify their Ed25519 signatures and
  SHA-256 digests, write immutable archives under `plugins/seeds/<sha256>.tar.gz`,
  and update `plugins/seeds.lock.json`. Commit both so offline packaging stays
  100% reproducible without build-time network fetches.
- **Packaging behavior**: when `plugins/seeds.lock.json` is present,
  `scripts/package.ts` verifies every locked archive against the target app
  version before unpacking it and writing `<engine>/plugins/seeds.json`. Until
  the `WhiteTowerAI/ohmygame-plugins` source cutover completes, `scripts/package.ts`
  falls back to copying non-excluded `plugins/` folders and emitting the same
  `seeds.json` runtime whitelist.

## Release preparation

1. In a `chore/<short-name>` PR into `dev`, set the version in
   `packages/engine/src/core/version.ts`, `crates/omg/Cargo.toml`, and the desktop
   shell's `apps/desktop/Cargo.toml` and `tauri.conf.json` (`scripts/release.ts`
   checks all four against the tag), and add the release's section to both
   [CHANGELOG.md](../CHANGELOG.md) and [CHANGELOG.zh-CN.md](../CHANGELOG.zh-CN.md)
   (`## [0.0.0-beta.6] - YYYY-MM-DD`):
   - Start feature releases with `### Highlights` (`### 重点更新` in
     `CHANGELOG.zh-CN.md`), containing up to 5 bullets (typically 2–5) in
     `- **Title**: Body` (`- **标题**：正文`) form, with no PR links. Write
     for quick scanning in the What's New dialog: highlight only the most
     noticeable changes rather than summarizing the entire release. Focus each
     bullet on one user-facing topic with a short title and one brief,
     plain-language sentence; leave internals, API names, and secondary
     details to `Added` / `Changed` / `Fixed` below. Omit the highlights
     heading in both files for silent micro-hotfixes (which surface a toast
     instead of a modal).
   - Follow with `### Added`, `### Changed`, and `### Fixed` (`### 新增`,
     `### 变更`, `### 修复`) using concise single-topic bullets. Credit every
     contributor and fold consecutive PRs by the same author, e.g.
     `([#1964](...) by @ShiYioo, [#1962](...), [#1932](...) by @dogxii)`.
   `scripts/release.ts` validates both changelogs strictly (date, highlight
   count, and PR/author parity), bundles `release-notes.json` into packaged
   engines, and renders the GitHub Release body via `--notes-file`. Ordinary
   PRs do not update the changelog. List compat code
   that is due with `git grep -n "compat:"` and remove it first; `bun run lint`
   fails once a marker's version is out.
2. Check the candidate: `bun run check`, `bun run bench`, and the parts that
   need a person (a real agent, sign-in, sharing, the desktop app on macOS and
   Windows). Record what remains.
3. Push a temporary branch at `dev`'s commit, for example
   `git push origin origin/dev:refs/heads/chore/release-v0.0.0-beta.6`, and
   open the release PR from it into `main`, titled
   `chore(release): prepare v0.0.0-beta.6`. Merge it with a merge commit.
4. Tag the merged `main` commit `v<version>` and push the tag. The
   [release workflow](../.github/workflows/release.yml) checks that the tag
   matches all four version files, packages macOS DMGs and update archives
   (arm64 and x64), Linux (arm64 and x64), and Windows (x64, plus the NSIS
   installer `OhMyGame-<version>-win-x64-setup.exe`), and puts them,
   `macos-update.json`, `release-notes.json`, `install.sh`, `install.ps1`, and
   `SHA256SUMS` on a draft release, and copies them to the mirror's
   `desktop/omg/v<version>/` on R2
   (the DMGs and the Windows installer also to the CNB mirror for mainland
   China, in a job of its own: if it fails, re-run it, or run the Release
   workflow by hand with the tag). Install the draft's packages on macOS and Windows before going on.
   Publish the release (not as a pre-release, and as the latest): the workflow
   then copies that version to the mirror's `latest/` (archives first, then
   `*.version` and `macos-update.json`). `install.sh`, `install.ps1`, and
   `omg update` read the mirror first and GitHub's latest release after it;
   `https://updates.ohmygame.ai/desktop/omg/latest/install.sh` installs from
   the mirror alone, and the website's download links read `latest/` too.
   The legacy app's final release, `0.0.0-beta.5.15`, also installs from
   `latest/`, so check its move-over against the release ([compatibility](compatibility.md)).
5. Synchronize `main` into `dev`: push a temporary branch at `main`'s commit,
   such as `chore/sync-main-v0.0.0-beta.6`, open a PR from it into `dev`, and
   merge it with a merge commit.

The macOS `.app` and `.dmg` artifacts are signed with the team's Developer ID
and notarized when the repository has the secrets listed at the top of the
release workflow (`scripts/sign.ts` signs nested `.node`/`.dylib`/`.so` modules,
`omg`, `node` if unsigned, `OhMyGame.app`, and the `.dmg` from
`OMG_CODESIGN_IDENTITY` and `OMG_NOTARY_PROFILE`); without them the app is
signed ad hoc, which runs locally and after `install.sh` but a browser download
of the DMG does not. When `OMG_MAC_UPDATE_PUBKEY` and
`TAURI_SIGNING_PRIVATE_KEY` (with optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`)
are configured, the build also embeds the minisign public key into the app and
signs each `.app.tar.gz` with `--app-version`, enforcing cryptographic signature
and version verification during updates. `scripts/release.ts` is what the
workflow runs. To try it locally:

```sh
bun run release package --tag v<version> --out <folder>
bun run release collect <folder> --tag v<version> --platforms darwin-arm64
OMG_DOWNLOAD_URL=<folder> sh install.sh
```

For an urgent fix to a released version, start a `fix/<short-name>` branch
from `main`, open a PR into `main`, and synchronize `main` back into `dev`
afterwards.

If `dev` is deleted anyway, push it back at its last commit
(`git push origin <sha>:refs/heads/dev`), reopen the PRs GitHub closed, and
retarget the ones it moved to `main`.

## The SDK packages

`@ohmygame/game-sdk` and `@ohmygame/plugin-ui` are released on their own,
by tag, with npm trusted publishing: see [sdk/README.md](../sdk/README.md#publishing).
