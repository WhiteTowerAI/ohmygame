# OhMyGame SDK packages

The packages games and plugin pages use, released to npm on their own. They
live apart from the app (the rest of this repository) and have their own
workspace: OhMyGame installs them from npm like any other dependency.

| Folder | Package | What it is |
| --- | --- | --- |
| `game-sdk/` | `@ohmygame/game-sdk` | What a game imports: multiplayer rooms, sign-in, cloud saves, share links. See [multiplayer](multiplayer.md), [game sign-in](game-sign-in.md), [cloud saves](cloud-saves.md). |
| `plugin-ui/` | `@ohmygame/plugin-ui` | The components and styles of plugin pages. |
| `server/` | `@ohmygame/server` (private) | The multiplayer room service. |
| `games/` | `@ohmygame/games` (private) | The built-in multiplayer rules and the hosted service that registers them. |

```sh
cd sdk
bun install
bun run check    # typecheck, tests, SDK build
```

CI runs the same on every pull request that touches `sdk/`.

## Publishing

Both packages use npm Trusted Publishing (GitHub Actions OIDC), with no
`NPM_TOKEN`: on npmjs.com each names `WhiteTowerAI/ohmygame` and its workflow
file as its trusted publisher, so keep those file names.

**`@ohmygame/game-sdk`**, from [release-game-sdk.yml](../.github/workflows/release-game-sdk.yml):

1. In a PR into `dev`, raise `version` in `game-sdk/package.json` and add its
   section to `game-sdk/CHANGELOG.md`, `## [0.0.2] - YYYY-MM-DD`, listing what
   games and their developers can notice. Run `bun install` so `bun.lock`
   records it. A change to the room protocol follows
   [protocol versions](multiplayer.md#protocol-versions): add a version, never
   change one games already speak.
2. Once merged, tag the merge commit `game-sdk-v<version>` and push the tag. The
   workflow checks that the tag, `package.json` and the changelog agree, runs
   the checks and publishes with npm provenance. Run it by hand to check and
   pack without publishing.

**`@ohmygame/plugin-ui`**, from [release-plugin-packages.yml](../.github/workflows/release-plugin-packages.yml):
raise `version` in `plugin-ui/package.json` in a PR, then tag the merge commit
`plugin-ui-v<version>`. A version already on npm is skipped.

A tag whose version is already on npm fails at the publish step; raise the
version instead.
