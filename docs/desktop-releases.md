# Desktop releases

OhMyGame uses `electron-updater` with a generic HTTPS update feed. Release
artifacts are built by GitHub Actions and copied to a public, read-only
Cloudflare R2 custom domain, so updates do not depend on GitHub.

## Update feed

Create an R2 bucket and expose the release prefix through a custom domain. The
URL must not require browser cookies or an embedded cloud credential. For
example, with the prefix `desktop`:

```text
https://updates.ohmygame.ai/desktop/latest.yml
https://updates.ohmygame.ai/desktop/latest-mac.yml
https://updates.ohmygame.ai/desktop/OhMyGame-0.1.0-x64.exe
```

The workflow uploads versioned installers and blockmaps with immutable cache
headers. It uploads `latest.yml` and `latest-mac.yml` last with caching disabled,
so clients never observe a manifest before its referenced files exist.

Configure these GitHub Actions repository variables:

| Variable                   | Example                               | Purpose                                             |
| -------------------------- | ------------------------------------- | --------------------------------------------------- |
| `DESKTOP_UPDATE_URL`       | `https://updates.ohmygame.ai/desktop` | Public feed URL embedded in the app                 |
| `R2_ACCOUNT_ID`            | Cloudflare account ID                 | Builds the R2 S3 endpoint                           |
| `R2_BUCKET`                | `ohmygame-releases`                   | Destination bucket                                  |
| `R2_DESKTOP_UPDATE_PREFIX` | `desktop`                             | Destination key prefix, without surrounding slashes |

Configure these repository secrets:

| Secret                        | Purpose                                          |
| ----------------------------- | ------------------------------------------------ |
| `R2_ACCESS_KEY_ID`            | R2 API token access key with object write access |
| `R2_SECRET_ACCESS_KEY`        | R2 API token secret                              |
| `CSC_LINK`                    | Base64-encoded Apple Developer ID certificate    |
| `CSC_KEY_PASSWORD`            | Apple certificate password                       |
| `APPLE_ID`                    | Apple account used for notarization              |
| `APPLE_APP_SPECIFIC_PASSWORD` | Apple app-specific password                      |
| `APPLE_TEAM_ID`               | Apple Developer team ID                          |
| `SENTRY_AUTH_TOKEN`           | Sentry token that uploads renderer source maps   |

When `SENTRY_AUTH_TOKEN` is set, `vite build` generates hidden renderer source
maps, uploads them to the `ohmygame` Sentry project under the
`ohmygame@<version>` release, and deletes them. The package also excludes
renderer `.map` files, so a failed upload cannot ship them. Builds without the
token, including local builds and fork PRs, generate no source maps.

Desktop packages also omit JavaScript and TypeScript sidecar maps from their
production dependencies. Each platform's release job retains an Actions artifact
named `dependency-maps-<platform>-<arch>` for 90 days. It contains the maps
for executable dependencies and hashes of their packaged JavaScript. The
release feed only publishes the installer artifacts.

Sentry receives the main process's generated JavaScript frame locations.
The Vite upload above covers the renderer. To resolve a main-process dependency
frame or a daemon log entry locally, download the symbols from the matching
release run and extract them into an empty directory. Use the installed
`app.asar`, remove the `app:///` prefix from the frame path, and pass its
one-based line and column:

```bash
node scripts/desktop-dependency-maps.mjs /path/to/app.asar /path/to/symbols node_modules/@sentry/core/build/cjs/utils/normalize.js 113 3
```

The command verifies the packaged file against the artifact before reporting
the original position. After the retention period, a maintainer can rebuild the
symbols on the target platform from the tagged checkout and frozen dependencies.
Passing a new output directory collects matching symbols, including dependencies
that electron-builder hoisted to a different path. Passing just the ASAR prints
the package's ASAR, unpacked dependency and source-map byte counts. To compare
download sizes, run the same platform packaging command on both revisions and
record the generated ZIP or EXE file sizes in bytes.

The R2 credentials belong only in GitHub Secrets. Do not include GitHub, R2,
or code-signing credentials in the application or the public update bucket.

### Explore examples

The installer includes only `resources/examples/catalog.json` and its covers.
When changing the pin, update `source` in that catalog, run
`bun run prepare:examples`, and sync the example records and covers
from `.runtime/examples/` into `resources/examples/`. Keep the bundled catalog
at version 2. `bun run build:example-downloads` checks that the catalog and
covers agree with the prepared examples and builds the separate ZIP downloads.

The release workflow uploads the ZIPs under `desktop/examples-v1/<commit>/`
on the official update feed before publishing the installers. Each ZIP is
named by its SHA-256. The workflow publishes the manifest last, after checking
that the ZIPs are available. Keep older pins online for installed versions.
Run **Release desktop** with **Publish the pinned example downloads only** to
make a new pin available to development checkouts before tagging a release.

### Mirror for mainland China

Downloads from R2 are slow in mainland China, so the workflow also uploads the
Windows installer and macOS DMG to the release of the same tag in a public
[CNB](https://cnb.cool) repository, and removes all but the newest three releases there. The
website's `/download/*` links send visitors from China there once the installer
is present, and to R2 otherwise. Updates still come from R2. The repository
needs a commit for new release tags to point at; a README is enough.

| Name                 | Kind     | Example                  | Purpose                                                         |
| -------------------- | -------- | ------------------------ | --------------------------------------------------------------- |
| `CNB_RELEASE_REPO`   | Variable | `whitetower.ai/ohmygame` | CNB repository that receives the installers; unset, no mirror   |
| `CNB_RELEASE_BRANCH` | Variable | `main`                   | Branch new release tags point at; `main` when unset             |
| `CNB_RELEASE_TOKEN`  | Secret   | —                        | CNB access token with only `repo-release:rw` on that repository |

A failed upload leaves the release published; the website then sends everyone
to R2 for that version.

## When the app checks

A packaged build checks once after its main window opens, then every four hours,
and again on window focus or reveal when the previous check is more than thirty
minutes old. A failed check retries twice, after one and five minutes, then waits
for the next focus or periodic attempt. Background failures are silent and keep
the previous update status; a failed manual check remains visible so the user
can retry it. **Settings → About → Check for updates** bypasses that throttle.

Scheduled checks continue after a release is found or downloaded, so an app
left open picks up a newer release at its next successful check. Before this,
a release published after the app found one was missed until the next launch,
and users updated twice. A check that finds the same version leaves its state
alone, so a downloaded release stays ready to install. A newer version replaces
it and is offered for download; with automatic updates on, it downloads by
itself. A release published since the last check can still be missed at
Restart, which does not check again. Neither scheduled nor manual checks run
while a release is downloading or installing, and a scheduled check that
overlaps either does not change the update state, even when it fails.

`electron-updater` downloads the release from its most recent check. If that
release was found more than thirty minutes earlier, Download checks again first
and fetches the newest release. If that check fails, including a missing
manifest, it downloads the release already found and shows no error. If the
check succeeds and reports no update available, it downloads nothing.

With automatic updates on, the app installs on quit only while a complete
download is waiting. On Windows, downloading a newer release removes the
previously downloaded installer, so quitting during that download installs
nothing; the next launch finds the newer release again.

On macOS with automatic updates on, a completed download is handed to
Squirrel.Mac to stage for quit. `electron-updater` then installs that staged
release on every later install in the same run, so the app keeps it: checks
stop until the app restarts, and the next launch offers anything newer. If the
handoff fails, the download fails and can be retried or replaced. With
automatic updates off, nothing is staged before Restart, and a newer release
replaces the downloaded one as on Windows.

On macOS, Restart closes the app while Squirrel.Mac puts the release in place,
which can take about a minute, then reopens it; opening the app meanwhile
cancels the install. While the restart is prepared, About and the sidebar say
the app reopens by itself. A downloaded app that wasn't moved with Finder runs
from a read-only copy macOS makes of it (App Translocation), which an update
can't replace; About then says to move it to Applications.

Development builds never reach the feed: `DesktopUpdater.check` reports the
current version as installed unless `app.isPackaged`.

## Windows installer progress

The Windows setup wizard shows "Installing..." with an overall percentage and
the current phase as supplementary text.
Preparation occupies 0–10%, extraction uses actual Nsis7z byte progress mapped
to 10–85%, copying ends at 95%, and final setup reaches 99%. Only successful
installation shows 100%. Percentages represent weighted phases, not elapsed
time; the indicator holds during work without byte callbacks and never moves
backwards, including retries. Silent updates do not show this indicator.

The pinned `app-builder-lib` patch exposes extraction and copy-complete hooks
without replacing its installation, upgrade, or retry logic. Our visible
controls are separate from the native per-phase progress controls that NSIS
and Nsis7z reset. Keep the patch and installer smoke test working when upgrading
electron-builder.

## Windows installer messages

The installer is built in English and Simplified Chinese
(`nsis.installerLanguages`); other systems get English. Messages used by
`build/installer.nsh` live in `build/messages.yml`, with `en` and `zh_CN` for
each. electron-builder reads only its own bundled `messages.yml`, so the same
`app-builder-lib` patch also merges ours, replacing bundled messages with the
same name. A message missing from an installer language fails the Windows
package build. `test/desktop-installer-contract.test.ts` runs electron-builder's
message generation to catch that before a release. The progress smoke test
defines its own messages and does not cover this path.

On Windows, run `bun run test:installer-progress` after the NSIS toolchain has
been cached by a desktop package build. It compiles and runs isolated native
wizard fixtures, extracts a real archive, and checks byte progress, 64-bit
arithmetic, retries, native resets, successful/failed completion, both languages,
and silent mode without modifying an installed app. `--preview` pauses each
visible fixture for layout inspection. `MAKENSIS` and `SEVEN_ZIP` can select local
tool executables.

## Differential downloads

The updater can reuse a cached installer and download only changed blocks.
The download size is the sum of changed blocks, not the difference between the
old and new installer sizes. A small increase in package size can still require
a substantial download.

The `electron-updater` patch limits each multipart batch to 64 copy/download
operations. Some CDN responses ignore an oversized `Range` header and return
the full file with HTTP 200 instead of multipart HTTP 206, causing the updater
to fall back to a full download. Bounded batches retain differential downloads;
progress is aggregated across all batches, including single-range and local-copy
batches. Completed batches clear their response-end watchdog so it cannot abort
a later batch. The reconstructed installer still requires its original SHA-512 check.
This client fix takes effect after installation; it does not change an older
installed app's update downloader.

## Publishing

Prepare the release version in `package.json` and its notes in
[CHANGELOG.md](../CHANGELOG.md) through a PR into `dev`, then
merge the reviewed release from `dev` into `main` with a merge commit. Create
the matching `v*` tag on that `main` commit. See
[the maintainer workflow](maintaining.md#release-preparation) for verification,
synchronization, and urgent fixes.

Pushing the tag starts `.github/workflows/release-desktop.yml`, which:

1. Checks that the tag matches `package.json` and validates the changelog before
   either platform builds.
2. Builds the Windows NSIS installer and macOS DMG/ZIP, without Windows code
   signing and with macOS signing/notarization.
3. Uploads the packages and blockmaps to R2.
4. Publishes the platform manifests and verifies them through the public URL.
5. Creates a GitHub pre-release with the Windows installer and macOS DMG/ZIP,
   extracting the matching changelog section from the same tag as its description.
6. Uploads the Windows installer and macOS DMG to the
   [mirror for mainland China](#mirror-for-mainland-china), when it is configured.

When it succeeds, `.github/workflows/release-plugin-packages.yml` publishes the
plugin author packages if the release raised the plugin API; see
[publishing them](maintaining.md#publishing-the-plugin-author-packages).

To test the packages before tagging, run the workflow manually from the
branch to release (**Actions → Release desktop → Run workflow**, or
`gh workflow run release-desktop.yml --ref <branch>`). It validates the
changelog against `package.json`, builds both packages the same way, and keeps
them as workflow artifacts for seven days; it does not upload to R2 or create a
release. Both manual and tagged builds install the resulting artifact into an
isolated runner directory and repeat the packaged daemon, authenticated API,
MCP and story checks. Windows uses silent per-user setup and uninstall; macOS
copies the app from the DMG and verifies its signature and Gatekeeper assessment.
These checks do not replace a visual walkthrough of the installer or app. Only a pushed tag publishes.

Re-running the release job updates the existing GitHub release assets and
restores its description from the same tag's changelog. Do not re-push a published
tag just to repair its GitHub Release page. A changelog edit on `dev` does not
change an already published tag or its release description.

Windows builds are unsigned, so Windows may show an unknown-publisher or
SmartScreen warning during download and installation. The update manifest still
provides the SHA-512 digest used by `electron-updater` to validate downloads.
The Windows setup wizard lets users choose between a current-user or all-users
installation and select the installation directory. Existing installations keep
their recorded scope and directory during upgrades.

Setup uses a bundled Win32 helper to check the installation path before changing
files. It checks the old installation again before running its uninstaller. Setup
asks the app to close normally and can clean up the bundled Node process left
behind after the app exits. Forcing the app itself to close requires confirmation.
Silent setup stops if it cannot verify that these processes have exited.

The error dialog gives the path to a diagnostic log (`OMG*.tmp` in `%TEMP%`,
or in `%WINDIR%\Logs` when elevated). A compatible uninstaller running at the
same privilege level adds the exact failed file and Win32 error to that log.
Windows Restart Manager can report applications and services using the file.
Setup leaves external processes running. The outer installer also queries a
small, logged sample of known application files to cover legacy uninstallers
that return an exit code without file details.

Windows packaging requires Visual Studio Build Tools with the C++ workload and
Windows SDK. For the installer and uninstaller smoke checks, run
`bun run prepare:windows-installer`, set `OHMYGAME_TEST_MAKENSIS` to the
electron-builder NSIS `makensis.exe`, and run
`bun run test -- test/desktop-installer-process.test.ts`. The tests exercise
isolated silent installers, real processes and a real file lock.

For a local package build, export `DESKTOP_UPDATE_URL` before running
`bun run package:mac`, `bun run package:win` or `bun run package:linux`.
Development builds do not use the update feed.

### Linux

`bun run package:linux` builds an x64 AppImage on Linux in `release/`, with the
bundled Node.js runtime and the same `afterPack` startup check as the other
platforms. `bun run package:linux:dir` stops at the unpacked app in
`release/linux-unpacked`. The AppImage needs no root: make it executable and
run it. With a feed URL, electron-builder also writes `latest-linux.yml`, which
`electron-updater` reads to replace the AppImage in place.

These scripts run electron-builder with Node rather than Bun: under Bun, its
icon tool hangs while it converts `build/icon.icns` into the Linux icon sizes.

Electron uses `desktopName` from `package.json` as the window's app_id and
WM_CLASS on Linux. `linux.syncDesktopName` names the generated `.desktop` entry
after it, so desktop environments match the running window to its entry.

The release workflow does not build Linux yet, so official releases have no
Linux download or `latest-linux.yml`. Background running and the system text
editor remain macOS and Windows only.

TypeBox is pinned to the same version as Pi so the desktop daemon shares one
installation. The `beforePack` hook bundles its public runtime entry points
into `.runtime/typebox`, which replaces the original ESM files in the packaged
app while preserving TypeBox's package metadata and declarations.

Pi AI is a direct, pinned runtime dependency because the daemon imports its
patched diagnostic helper. The `afterPack` hook checks that the packaged helper
and adapters match the installed patch, then starts the packaged daemon with
temporary data and verifies its authenticated API on native platform builds.
An incomplete or unpatched dependency therefore fails packaging before an
installer is created.

The startup check copies `app.asar` and its unpacked files to a temporary
directory outside the checkout, so a missing packaged dependency cannot resolve
from the build machine's `node_modules`. Both the daemon and the external MCP
launcher load their modules from that isolated copy. Dependencies imported by
the daemon, including Mediabunny for audio validation, belong in `dependencies`
even when the renderer also bundles them.

### Release notes

Maintainers update `CHANGELOG.md` only when preparing a release. Summarize
user-visible changes from the merged PRs since the previous version, combine
related fixes, and link the relevant PRs with full URLs. Use English to match the
existing product documentation. Internal refactors, test changes, and routine CI
maintenance generally do not need entries.

Add the new version above the existing releases, using this structure. Replace
`VERSION` with the exact `package.json.version` (without a `v` prefix) and
`YYYY-MM-DD` with the release date:

```markdown
## [VERSION] - YYYY-MM-DD

### Added

- Describe a new capability.
  ([#123](https://github.com/WhiteTowerAI/ohmygame/pull/123) by @login)

### Changed

- Describe a change to existing behavior.
  ([#124](https://github.com/WhiteTowerAI/ohmygame/pull/124) by @login)

### Fixed

- Describe the resolved problem, across two PRs.
  ([#125](https://github.com/WhiteTowerAI/ohmygame/pull/125) by @login,
  [#126](https://github.com/WhiteTowerAI/ohmygame/pull/126) by @other)
```

Credit the author of every linked PR with `by @login` right after its link, so
contributors are notified when the release is published and appear among the
release's contributors on GitHub. Write the handle as plain text, not a link,
because GitHub does not treat a linked handle as a mention. Take the login from
`gh pr view <number> --json author`. `changelog:check` fails when a PR link in
any release has no author after it.
Links inside code examples and HTML comments are ignored by this check.

Omit empty categories; use `Removed`, `Deprecated`, or `Security` when needed.
Each release needs a valid date, a unique SemVer version, and nonempty notes.
Use inline links rather than reference links defined outside the release section,
so extracted notes also work on GitHub. Earlier releases remain available in
[GitHub Releases](https://github.com/WhiteTowerAI/ohmygame/releases).

After updating the version and notes, run:

```bash
bun run changelog:check
bun run release:notes v0.0.0-beta.4.7 # substitute the version being prepared
```

`changelog:check` validates the changelog and checks that the current package
version has a release section. `release:notes` prints that section's body as
Markdown; its optional version or tag argument must match the package version.
To save the notes to a file, use `--output` (parent directories are created):

```bash
bun run release:notes --output /tmp/ohmygame-release-notes.md v0.0.0-beta.4.7
```

CI checks the changelog on ordinary PRs as well, so a version bump and its notes
must land together. Release validation runs in a separate job before packaging
and does not need dependencies or release credentials. The publishing job checks
out the same tag and writes the extracted notes to a temporary file outside the
R2 update packages.

### In-app changelog

![About with offline release notes](assets/about-changelog.png)

**Settings → About → Changelog** shows the installed release and lets users
select previous releases included in `CHANGELOG.md`. A version picker appears
only when multiple releases are available. Notes are rendered directly on the
page, with the version and date beside the Changelog heading. Vite embeds the
parsed entries in the renderer, so these notes work offline in both the browser
and desktop app. The build and release CLI share `src/shared/changelog.ts`; the CLI
uses Node.js 22.19+ directly without installing dependencies.

`build:desktop-app` extracts the current notes into `.runtime/release-notes.md`
before building. The `releaseInfo.releaseNotesFile` setting in
`electron-builder.yml` includes those notes in `latest.yml` and `latest-mac.yml`.
The updater passes the available version and its notes through the existing
update state, and the Changelog panel selects that release when it is detected.
Users can still select the installed release while downloading or retrying an
update.

An older update manifest may have no notes. Updates still work, and the panel
links to that version's GitHub Release instead. About also links to the project's
GitHub repository, website, and issue tracker. Raw HTML in release notes is not
executed.

## Rollback

Do not overwrite versioned installers. To roll back a bad release, restore the
previous `latest.yml` and `latest-mac.yml` manifests, or publish a newer patch
version containing the reverted code. Existing clients only install versions
newer than their current application version.
