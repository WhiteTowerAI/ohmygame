# Bilibili Toy JS SDK Reference

Official documentation: `https://www.bilibili.com/toy/publish/sdk`

When a Toy runs inside the Bilibili Toy container, the platform exposes `window.toy` (loaded from `//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js`). Outside the container (such as OhMyGame's local preview, `omg play`, or a standalone browser tab), `window.toy` is absent or `window.toy.available()` returns `false`.

## Recommended adapter pattern

Keep all `window.toy` access in one small module so gameplay code stays portable and testable locally:

```js
const hasToy = () => typeof window !== "undefined" && typeof window.toy !== "undefined" && Boolean(window.toy.available?.());

export const toyPlatform = {
  isToy: hasToy,

  async loadSave(key, fallback = null) {
    if (hasToy() && window.toy.getCloudStorage) {
      try {
        const res = await window.toy.getCloudStorage([key]);
        if (res && key in res && res[key] !== undefined) return res[key];
      } catch (err) {
        console.warn("Toy cloud load failed, falling back to localStorage", err);
      }
    }
    try {
      const raw = localStorage.getItem(`toy:${key}`);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  },

  async save(key, value) {
    try {
      localStorage.setItem(`toy:${key}`, JSON.stringify(value));
    } catch {}
    if (hasToy() && window.toy.setCloudStorage) {
      try {
        await window.toy.setCloudStorage({ [key]: value });
      } catch (err) {
        console.warn("Toy cloud save failed", err);
      }
    }
  },
};
```

## Core SDK capabilities & practical constraints

Always verify exact method signatures against `https://www.bilibili.com/toy/publish/sdk` if you rely on newer container APIs, and feature-detect each method before calling it (`typeof window.toy?.<method> === "function"`):

- **Environment check**: `window.toy.available()` — always check before calling container-only methods; calling them outside the container throws.
- **Container state & viewport**:
  - Read device type (`phone` / `tablet` / `desktop`), safe areas, orientation, and immersive state via the container-state API and subscribe to `onContainerChange` for viewport updates rather than assuming a fixed screen size.
  - Use `setContainerMode` to request landscape/portrait or immersive fullscreen (pass orientation and immersive state together in one call when changing both; treat the actual state reported by `onContainerChange` as source of truth, and wrap calls in `try/catch` because desktop web containers may reject mode changes).
- **User & creator context**: user profile (nickname/avatar) and author profile/relation helpers — always provide a graceful guest fallback when unavailable or denied.
- **Cloud storage & cross-Toy shared storage**:
  - Per-user, per-Toy KV storage (`getCloudStorage` / `setCloudStorage` / `removeCloudStorage`) syncs progress across devices.
  - Shared storage allows multiple Toys by authorized creators to share player save data for the same user (configured on the platform or via `toy shared-storage`).
  - **Rate limits**: cloud storage and leaderboards share a per-Toy QPS cap (error code `307044`). Treat cloud storage as a save checkpoint (batch keys, debounce saves, keep an in-memory/localStorage cache, and show loading states).
- **Leaderboards**:
  - Supports multiple boards (up to 5) and periodic rankings (such as weekly boards; ties typically favor earlier submissions).
  - Keep scores within safe numeric bounds (prefer integers / Float32-safe values), debounce score submissions to end-of-round/game-over rather than mid-run, and guard against `307044` throttling.
- **Share & input safety**:
  - `share` opens Bilibili's native share sheet inside the App (pass paths relative to the current Toy).
  - If players can enter custom text that is displayed or saved, pass it through the SDK's input safety check before rendering/persisting.
  - Toys with freeform drawing capabilities must enable `--watermark` when publishing (`omg bilibili-toy publish --watermark`), or review will reject them.
