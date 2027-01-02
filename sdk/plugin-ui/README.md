# @ohmygame/plugin-ui

Styles, page components, and the runtime host bridge for [OhMyGame](https://github.com/WhiteTowerAI/ohmygame)
plugin pages.

OhMyGame injects these into any page that references them by OhMyGame's addresses:

```html
<link rel="stylesheet" href="/_ohmygame/plugin-ui.css" />
<script type="module" src="/_ohmygame/ui/1/index.js" data-live-theme></script>

<omg-panel flush>
  <div slot="header" class="omg-toolbar">
    <omg-segmented size="sm" value="grid" aria-label="View">
      <option value="grid" data-icon="grid">Grid</option>
      <option value="list" data-icon="list">List</option>
    </omg-segmented>
    <omg-tooltip content="Copy">
      <omg-button variant="ghost" size="sm" icon aria-label="Copy">
        <omg-icon name="copy" size="sm"></omg-icon>
      </omg-button>
    </omg-tooltip>
  </div>
  <omg-image file="assets/hero.png" ratio="1" fit="contain" checker pixelated loading="eager"></omg-image>
</omg-panel>
```

- **Layouts & compact craft**: `<omg-panel>` builds a full-height dock tool panel (sticky `header` toolbar, scrolling body, optional docked `footer`); `<omg-page>` builds a centered settings or setup flow; `.omg-toolbar`, `.omg-inspector`, `.omg-chip`, and `inline` form controls keep creative inspectors compact; `<omg-icon name size="xs|sm|md|lg">` draws OhMyGame's curated 58 Solar Linear glyphs.
- **Live appearance sync**: Add `data-live-theme` on the kit `<script>` tag to update host CSS tokens in place on theme/palette changes (and receive `window`'s `omg-theme-change` event for canvas redraws) without remounting the iframe.
- **Bridge (`window.omg`)**: Loading `/_ohmygame/ui/1/index.js` sets `window.omg` (`omg.call(entry, input, onProgress)`, `omg.store.get/set/remove`, `omg.state(summary, state)`, `omg.subscribe(events, fn)`, `omg.file(path)` / `omg.fileUrl(path)`, `omg.attach(item)`, `omg.copy(payload)`, `omg.openUrl(url)`, `omg.openPage(pageId)`, `omg.openSettings()`, `omg.drag(el, getItem)`, `omg.menu(event, items)`, `omg.toast(message, options)`, and `omg.confirm(options)`).
- **Types & editor support**:
  - `@ohmygame/plugin-ui` types the messages and `OmgBridge` (`PageRequest`, `PageReply`, `PageEvent`, `CallResult`, `PageDropItem`, `OmgBridge`).
  - `@ohmygame/plugin-ui/ui/1` types the custom elements, their attributes, and `window.omg`.
  - `ui/1/custom-elements.json` is a Custom Elements Manifest for editor completions.

Versions 2.x were for the legacy Electron app; set `minAppVersion` in `omg-plugin.json` when relying on newer capabilities.
