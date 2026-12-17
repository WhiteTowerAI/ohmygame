# Compatibility

Adapted from the legacy app's [compatibility.md](https://github.com/WhiteTowerAI/ohmygame/blob/2e054723/docs/compatibility.md): what keeps working across versions, where compatibility code goes, and when it is removed.

**Effective from 0.0.0-beta.6** (the first release replacing the legacy Electron app). Moving data over from the legacy app is done by the legacy app's own final release; there is no legacy migration code here—see [When to remove it](#when-to-remove-it) below.

## What stays compatible

| Kind | Examples | Rule |
| --- | --- | --- |
| Internal code | Functions, modules, and calls between the engine and its own `omg` CLI, web UI, and desktop shell | Not compatible. Update every caller in the same change; never keep a wrapper for the old shape. |
| Stored data | Settings, account, plugin state, and `web.json` under `<home>`; `ohmygame.json`, `.ohmygame/`, canvas data, chat files, and file history inside a project | Migrate on read; see below. |
| Public contracts | Plugin manifests and the `host` API, plugin page components, the HTTP/JSON protocol for third-party clients, exported project archives | Semantic versioning: additive only, no breaking changes; deprecate first and remove only in the next major version. |

Older versions of OhMyGame ignore unknown manifest fields, so newly added capabilities do not break older builds—they simply are not active. Plugins that rely on a new capability set `minAppVersion` (see [plugins](plugins.md#omg-pluginjson)) so older builds refuse to list or install them instead of installing them and silently misbehaving. Requests sent by plugin pages follow the same rule: unknown request types receive an error reply so the page never hangs waiting.

`omg` CLI commands, catalog entries, and bundled Skills ship together with the app and are treated as internal code: when renaming one, update the bundled Skills and documentation in the same change.

## Stored data

- **Every record has a `version`.** Every file and stored object written by the engine carries one.
- **Migrate once, where it is read.** Step forward from the stored version to the current one (`1 → 2 → 3`) on read and write it back; code past the reader sees only the current shape and never branches on old versions elsewhere. Keep migration steps next to the code that owns the format.
- **Never overwrite what cannot be read.** Leave files written by a newer version—or corrupted files—untouched: refuse the write and explain why, or skip the file when other work must continue, never writing empty or partial data back over it.
- **Test every migration step** against a sample of the old data.
- **Avoid needing migration when possible.** Store a stable key alongside user-facing text whose wording may change; never keep parameters for agents or plugins solely for legacy stored data.

Inside the engine, use `packages/engine/src/core/stored.ts`: read with `readStored` / `parseStored` (treating unreadable data as empty while recording that it could not be read), guard writes with `refuseUnreadable`, and write atomically with `writeStored` (write beside the target, then rename). Build new stores the same way and add them to the table in `test/stored.test.ts`. Keychain secrets (key-value entries) have no `version`, but follow the same rule: never overwrite an entry that cannot be read.

Reading old formats without writing them back is a last resort, reserved for data we cannot or should not rewrite in place: historical chat transcripts, exported project archives on someone else's machine, and files owned by external programs.

## When to remove it

Mark the start of every piece of compatibility code with:

```ts
// compat: since 1.2.0, remove from 1.4 and 2027-03-01. The canvas board moved nodes out of the index.
```

`since` is the first released version shipping the compatibility code. `remove from` names the version **two minor series later** (`1.2.x` → `1.4`) and the date **30 days** after `since` shipped; remove it only after both have passed so users updating from any version in between migrate cleanly. Once a migration is removed, data from before it must produce a clear message rather than being misread. Find due markers with `git grep -n "compat:"` (checked in `bun run lint` via `scripts/check-compat.ts`).

Exceptions with their own conditions:

- **External program versions** (such as agent CLIs): remove once the oldest affected version no longer needs to be supported, and name that version in the comment.
- **Moving over from the legacy app**: the legacy app's final release (`0.0.0-beta.5.15`) installs the newest release and migrates into it with its own code. It calls public commands (`omg init`, `config`, `provider`, `plugin`, `skill`, `mcp-server`, `search-key`, `setup`, `stop`) and writes stored files directly: chats (`.ohmygame/chats/<id>.jsonl` at version 1, with `handoff`), `.ohmygame/share.json`, `ohmygame.json` (`title`, `design`, `cover`, `plugins`), `.ohmygame/canvas` (index version 1, boards version 2), `docs/*.md` and `<OMG_HOME>/ui.json`. Because every later release is what it installs, those commands keep their inputs (and `omg config get` leaves out `value` for a setting not set, which it reads to bring its projects folder over) and those formats stay readable (through the usual `stored.ts` migrations) for as long as `0.0.0-beta.5.15` is in use. This codebase does not read the legacy app's data directory or legacy formats; `omg import` and legacy canvas conversion were removed on 2026-12-08 without waiting two series.
- **Exported project archives**: archives live outside the app, so import accepts all prior archive formats until the next major version.
