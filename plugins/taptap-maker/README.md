# TapTap Maker

Make TapTap Maker games (UrhoX and Lua) in OhMyGame with Maker's own CLI (`@taptap/maker`, pinned): connect a
Maker project, run it in Maker Runtime's window, use Maker's tools and submit builds. Needs a Maker account and
Python 3.8 or later. See [the plugin guide](https://github.com/WhiteTowerAI/ohmygame/blob/dev/docs/plugins.md).

## Connecting a project

Maker checks out the game's Git repository. The plugin recognizes OhMyGame's unchanged starter
`.gitignore` and lets Maker supply the repository's rules. Local exclusions go in `.git/info/exclude`.
If the folder has a custom `.gitignore`, back it up outside the folder and move it aside before connecting.
Review its rules against Maker's file afterwards.

If checkout stops, the panel keeps the error visible. When the game ID is known, **Resume connection**
continues with that game (or **Choose another** picks a different existing project when the folder has
no Git repository yet). The CLI can repeat the original command. If Maker stopped before returning
an ID, check **Your projects** and connect the existing game. The plugin restores the starter file
when no replacement exists, including on the next connection attempt after an interruption. Checking status never rewrites project files.
