# Plugin security model

What a plugin can and can't do, what the person approves, and what OhMyGame
doesn't protect against yet. [plugins.md](plugins.md) has the details of each
part; this page is the summary to read before adding, publishing or reviewing
a plugin.

## Two kinds of code

| | Panels and pages | Native code |
| --- | --- | --- |
| Where it runs | A frame in the app, served by its own server, never the daemon's | An extension host: a Node child process per project (`src/daemon/extension-hosts.ts`) |
| What limits it | The frame's sandbox and CSP | Nothing: it is fully trusted |
| What it reaches | Only what the bridge (`@ohmygame/plugin-ui`) offers and the manifest allows | Everything the person's account can: files, network, processes |

**Panels.** The frame has only `allow-scripts`, so its origin is opaque. The
page's CSP allows no inline scripts, no forms, no other frame ancestors and
no `connect-src` beyond the files the page server serves it: its plugin's
panel folders and `assets/` (a Plugin Builder draft's too, which the agent
may be editing), or the files of a plugin a project carries
(`src/daemon/plugin-ui-server.ts`). Only a sandboxed page may read a draft's
or a project's plugin's files (`access-control-allow-origin: null`), and the
server answers a page's preflight for reading and nothing else. The desktop app keeps the frame within
its plugin version's files (`src/desktop/window.ts`). A page talks to the app
only through its MessageChannel; each request is checked against the
plugin's approved capabilities (`src/shared/plugin-ui-protocol.ts`), and
toasts and questions are rate limited. Other project files reach a page only
with `project.files`, never hidden files (a page may read OhMyGame's media
in `.ohmygame/media/`), agent instructions, `ohmygame.json` or links, and
every change is one the person can undo.

**Native code** is a plugin's `native` entry, its tools, commands and project
type hooks. The host runs it with the project's process environment
(`projectProcessEnvironment`), so it doesn't inherit the daemon's token or
settings, but it is not sandboxed: it can read and write anything the person
can. `capabilities.network` and `capabilities.processes` limit the MCP
servers the manifest declares, not what native code does by itself. Treat a
plugin that asks for `native` as you would an app you install.

A project's active plugin can open an HTTP(S) tab with `context.browser.open`
without requesting an extra capability. The operation returns no page data
and shares its rate limit with that plugin's panels.

Community plugins may carry native code. The add review says so plainly,
and nothing native runs until the person adds or turns on that plugin.

## Tool gates and agent instructions

Active plugins may contribute static agent instructions, displayed in full in
review and plugin details. These paragraphs are attributed and subordinate to
the person's instructions; they grant no additional capability.

`tool.beforeCall` is a native hook, so adding it requires the existing native
consent. It can refuse a hosted tool or request a one-call approval, but cannot
change arguments or approve on the person's behalf. Failures and timeouts block
execution. Its approval card shows the plugin, tool and exact arguments. A
persisted approval request may carry an optional `input` string for this display;
older records omit it and retain their existing rendering. No data is rewritten.
`tool.afterCall` cannot modify results. Both receive tool arguments; after hooks
also receive bounded text output, so native plugins must be trusted with it.

These hooks are workflow controls, not an OS sandbox: native plugin code and
coding agents' own internal file/shell tools remain outside their boundary.
See [tool hook contracts](plugins.md#hooks) for coverage and cancellation.

## What the person approves

Adding a plugin, after its review, or turning it on is the person's approval:
what the manifest asks for (`capabilityGrants`) is allowed then
(`PluginGrants`), with no second prompt. A plugin the agent installed with
`install_plugin` is allowed nothing until the person turns it on. What was
allowed holds in every project: a project's file, even from someone else,
runs a plugin the person allowed with nothing more to ask. One that asks for
something not yet allowed waits for **Allow** in the project's Plugins sheet:

| Grant | Allows |
| --- | --- |
| `native` | Running its native entry in the extension host, with no limits |
| `project.files:read`, `project.files:write` | Its pages reading, or also changing, the project's files |
| `project.selection` | Its pages seeing what is selected in the project |
| `composer` | Its pages filling the message box |
| `agent` | Reserved for plugins that work with the agent |
| `secrets` | Its native code and MCP servers getting the secret settings the person saves |
| `network:<host>` | Its HTTP MCP servers, its pages (`net.fetch`) and its media adapter reaching that host; a media adapter sends the key or a body only there, and from API 2.40 may download without either from any public HTTPS host |
| `process:<command>` | Its local MCP servers starting that command |

A plugin a project carries in `.ohmygame/plugins/`
([plugins a project carries](plugins.md#plugins-a-project-carries)) asks for
nothing. It is the project's own code, like its `dev` script, and runs with
the same trust. Opening a folder isn't running it, so a project from
elsewhere loads no copy until the person first presses Play or sends a
message.

A plugin that only adds Skills asks for nothing, so it applies once added.
An update the person adds allows what the new version adds (`newAsks`), shown
in its review. At startup, a plugin from the market updates by itself only when all of these hold:
- freshly read market indexes list the new version with the market's signature, and none turned it away;
- the person didn't remove that version or a newer one;
- it runs no code outside the app's sandboxes (no native code or processes);
- it asks for nothing not yet allowed;
- its chat model providers are unchanged.

That is the rule for a newer app's preinstalled lock below, plus the
market's check. Its Skills, panel pages and media adapters can still change,
within what was allowed; see [updates](plugins.md#updates). Uninstalling a plugin's last version forgets what was allowed.

## Who can publish what

- The publishers `ohmygame` and `personal` can't be added from outside the
  app (`assertAddablePlugin`), so no package stands in for a bundled plugin or
  one the Plugin Builder made. The one exception is OhMyGame's own plugins
  from a release of a `WhiteTowerAI/` repository that the market signed, which
  only the OhMyGame organization can publish, and a folder in development. A
  GitHub branch, a file and a plain folder can claim any publisher, so they
  can't use `ohmygame`; nor is an `ohmygame/` plugin from another repository
  listed. An ordinary Add operation never replaces a
  bundled plugin of the same ID: it comes from another source (below).
  The host's reviewed preinstalled npm lock is the explicit migration path:
  it suppresses that bundled ID, validates the package before relocation,
  records npm ownership and preserves existing settings and decisions without
  granting new capabilities. Only this path may move the same ID/version from
  bundled files to the managed store. Keep each ID under one active source;
  remove its bundled folder when activating the published npm lock. A managed
  version already installed is never overwritten or downgraded by
  preinstallation. A newer app's lock updates it only as the person's own
  update would: when its newest installed version came from the same source
  (an `@ohmygame/*` npm package and a WhiteTowerAI release count as one), the
  locked version is newer, and that version runs no code of its
  own (no native code or processes) and asks for nothing not yet allowed.
  The replacement is used by projects where the plugin is enabled. Switches and grants
  don't change. Anything else waits for the person in the update check.
- A package joins an installed plugin only from the same source, the same
  GitHub repository or, for one added from npm before, npm scope; from anywhere else the person uninstalls
  it first, which clears its approvals and settings. Settings and data kept
  at uninstall go back only to that same source.
- Adding reads the source again and refuses a package whose digest isn't the
  one reviewed. Nothing in a package runs while it's read.
- **Supply chain.** Plugins come from GitHub releases, not npm. The market's
  index job checks each release, copies its zip to OhMyGame's mirror, and signs
  a record of its id, version, size and SHA-256 with the market's Ed25519 key.
  The app ships that public key (`MARKET_RELEASE_KEYS`) and installs a market
  version only with a valid signature, then only a download of that size and
  SHA-256 holding that id and version. So the index's host, the mirror,
  GitHub, a proxy prefix the person sets and the network proxy can each fail a
  download, but none can get a changed package installed. Updates by
  themselves need the same signature, from an index read just then. Update
  checks read the index, not GitHub's API.
- The index can reject or block a version, which then can't be added. A version blocked
  after it was installed gets a badge and a warning, but stays on until the
  person uninstalls it: a takedown warns, it doesn't turn plugins off.
- Indexes the person adds in Plugin sources can only add plugins the main
  index doesn't list. Their versions still need the market's signature, and their
  marks (featured, source verified, stars, downloads, avatars) are dropped, so
  another index can't make a plugin look vetted. A main index the person points
  elsewhere is trusted as the official one is, which the dialog says.
- Market icons, screenshots and avatars come through the daemon, not the
  page, and are served with `nosniff` and a sandboxing CSP. Icons and
  screenshots are only those the current index lists, read from beside the
  index on its own host, by a path that stays below the index's folder. An
  icon is the type its name says, and is checked like an installed plugin's
  (PNG, WebP, or static SVG without scripts, styles or outside references);
  a screenshot must be a PNG, JPEG or WebP. Avatars are only from
  `avatars.githubusercontent.com`, as the main index gives them for a
  repository, so a plugin can't borrow someone else's face by naming theirs. An
  index can't make the app read from anywhere else, and no redirect is
  followed.

## Credentials and logs

- A plugin's settings, secrets among them, are in one file readable only by
  the person (`src/daemon/plugin-values.ts`, mode `0600`). The renderer only
  learns whether a secret is set; native code gets secrets only with
  `secrets`. Connections' secrets are encrypted with a private key file (see
  [Connections](plugins.md#connections)).
- The GitHub token the Plugin Builder publishes with is kept with
  connections' secrets, encrypted, and is only sent to GitHub. It has the
  `public_repo` scope, from WhiteTowerAI's OAuth App; signing out forgets it,
  and the person revokes it in their GitHub settings (see
  [Making a plugin](plugins.md#making-a-plugin)).
- A plugin's log (`src/daemon/plugin-logs.ts`) is kept in memory and goes
  through `redactCredentials` before the app shows or copies it: the plugin's
  saved secrets, bearer and basic tokens, `token=`-style values, URL passwords,
  and common key formats become `[redacted]`. A failed tool's or command's
  error loses the plugin's saved secrets before it reaches a toast, a page or
  an agent. It can't know every format, so it is a safety net, not a promise.

## When something goes wrong

A plugin blamed for three host crashes or hangs within five minutes is
quarantined until **Restart**; a panel that stops answering can be reloaded or
turned off; and
safe mode starts the app with every plugin off. See
[When a plugin misbehaves](plugins.md#when-a-plugin-misbehaves).

## Not covered yet

- Native code isn't sandboxed or limited to its declared hosts and commands.
- A plugin's settings file isn't encrypted; anything running as the person
  can read it.
- Packages added from GitHub outside the market aren't reviewed or signature
  checked beyond the pinned commit. Plugins added from npm before keep their
  npm origin and get no updates, except OhMyGame's own, which the market's
  releases update.
- One project's extension host runs all of that project's native plugins, so
  they can reach each other's memory and data folders.
- There is no remote access yet. If plugins are ever used from another
  device, each request from there would need the same grants checked again
  on the daemon, and native code would still run only on this computer.
