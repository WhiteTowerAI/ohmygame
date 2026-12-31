# @ohmygame/plugin-ui

Styles, page components, and the runtime host bridge for [OhMyGame](https://github.com/WhiteTowerAI/ohmygame)
plugin pages.

OhMyGame injects these into any page that references them by OhMyGame's addresses:

```html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js"></script>

<omg-panel>
  <omg-input slot="header" id="query" type="search" placeholder="Search…"></omg-input>
  <omg-command-button slot="header" variant="primary" command="palette_make">Make</omg-command-button>
  <omg-image file="assets/hero.png" ratio="1"></omg-image>
</omg-panel>
```

- **Layouts**: `<omg-panel>` builds a full-height dock tool panel (sticky `header` toolbar, scrolling body, optional docked `footer` detail bar); `<omg-page>` builds a centered settings or multi-step setup flow.
- **Bridge (`window.omg`)**: Loading `/_ohmygame/ui/1/index.js` sets `window.omg` (`omg.call(entry, input, onProgress)`, `omg.store.get/set/remove`, `omg.state(summary, state)`, `omg.subscribe(events, fn)`, `omg.file(path)` / `omg.fileUrl(path)`, `omg.attach(item)`, `omg.copy(payload)`, `omg.openUrl(url)`, `omg.openPage(pageId)`, `omg.openSettings()`, `omg.drag(el, getItem)`, and `omg.menu(event, items)`).
- **Types & editor support**:
  - `@ohmygame/plugin-ui` types the messages and `OmgBridge` (`PageRequest`, `PageReply`, `PageEvent`, `CallResult`, `PageDropItem`, `OmgBridge`).
  - `@ohmygame/plugin-ui/ui/1` types the custom elements, their attributes, and `window.omg`.
  - `ui/1/custom-elements.json` is a Custom Elements Manifest for editor completions.

Versions 2.x were for the legacy Electron app; set `minAppVersion` in `omg-plugin.json` when relying on newer capabilities.
