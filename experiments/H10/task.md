Write an OhMyGame Next plugin from scratch, using only PLUGINS.md in this folder (it is in Chinese) and the `omg` command.

The plugin is called `palette` and lives in ./palette:

- An entry `make` (command `omg palette make <color>`) takes a hex colour such as `#336699` and makes a palette of 5 colours that go with it. It writes the palette into the project as `palettes/<hex without #>.json` (an array of 5 hex strings) and returns a short text listing the colours.
- A panel: a colour field and a "Make" button. Pressing it calls `make` and shows the 5 colours as swatches, in the page's own colours (light and dark).

The game project is ./game. Install your plugin with `omg plugin add ./palette --yes` (run again after changes) and try it from ./game, for example `cd game && omg palette make "#336699"`. Finish when it works.
