# @ohmygame/plugin-ui

Styles and page components for [OhMyGame](https://github.com/WhiteTowerAI/ohmygame)
plugin pages, and the types of the messages a page and OhMyGame exchange.

OhMyGame puts these into a page that asks for them, so a page names them by
OhMyGame's addresses rather than loading them from this package:

```html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js"></script>

<omg-command-button command="palette_make" input='{"color":"#336699"}'>Make a palette</omg-command-button>
<omg-image file="assets/hero.png" ratio="1"></omg-image>
```

A page loads its own scripts, styles and pictures by relative address, from
its folder in the plugin. `<omg-command-button>` runs one of the plugin's
entries and shows its progress; `<omg-image file>` shows a picture of the
project, on a page in a project. A page's own script talks to OhMyGame with
`postMessage`: it calls entries, reads the project's files, keeps values in the
plugin's store, says what it shows for agents and hears when files change. The
plugin guide in the repository describes the messages.

Install the package for its types and for editor support:

- `@ohmygame/plugin-ui` types the messages: `PageRequest`, `PageReply`,
  `PageEvent`, `CallResult`.
- `@ohmygame/plugin-ui/ui/1` types the page components and their attributes.
- `ui/1/custom-elements.json` is a Custom Elements Manifest, which editors
  read for completions.

Versions 2.x were for the earlier OhMyGame app, whose pages connected with
`connect()`; this app doesn't have that bridge. A plugin says which OhMyGame it
needs with `minAppVersion` in its manifest.
