# Bilibili Toy JS SDK Reference

Official documentation: `https://www.bilibili.com/toy/publish/sdk`

Inside the Bilibili Toy container (with `//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js` loaded), the platform exposes `window.toy`. Outside the container (OhMyGame preview, `omg play`, or a normal browser tab), `window.toy` is absent or container methods are unavailable.

## Recommended adapter pattern

Keep all `window.toy` access in one small module, use the same JSON codec for local and cloud storage, feature-detect every method, and never let a stale cloud copy overwrite an unsynced local save:

```js
const hasMethod = (name) =>
  typeof window !== "undefined" &&
  typeof window.toy?.[name] === "function" &&
  (typeof window.toy.available !== "function" || Boolean(window.toy.available()));

const localKey = (key) => `toy:v1:${key}`;
const dirtyKey = (key) => `toy:v1:dirty:${key}`;

function readLocal(key) {
  try {
    const raw = localStorage.getItem(localKey(key));
    return raw == null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export const toyPlatform = {
  isToy: () => hasMethod("getCloudStorage") || hasMethod("setCloudStorage"),

  async loadSave(key, fallback = null) {
    const local = readLocal(key);
    const hasUnsyncedLocal = (() => {
      try {
        return localStorage.getItem(dirtyKey(key)) === "1";
      } catch {
        return false;
      }
    })();
    if (hasUnsyncedLocal && local !== undefined) return local;

    if (hasMethod("getCloudStorage")) {
      try {
        const res = await window.toy.getCloudStorage([key]);
        const raw = res?.[key];
        if (raw !== undefined && raw !== null) {
          return typeof raw === "string" ? JSON.parse(raw) : raw;
        }
      } catch (err) {
        console.warn("Toy cloud load failed; using local save", err);
      }
    }
    return local !== undefined ? local : fallback;
  },

  async save(key, value) {
    const encoded = JSON.stringify(value);
    let localSaved = false;
    try {
      localStorage.setItem(localKey(key), encoded);
      localSaved = true;
    } catch (err) {
      console.warn("Local save failed", err);
    }

    if (!hasMethod("setCloudStorage")) return { localSaved, cloudSaved: false };
    try {
      await window.toy.setCloudStorage({ [key]: encoded });
      try {
        localStorage.removeItem(dirtyKey(key));
      } catch {}
      return { localSaved, cloudSaved: true };
    } catch (err) {
      try {
        localStorage.setItem(dirtyKey(key), "1");
      } catch {}
      console.warn("Toy cloud save failed; marked for retry", err);
      return { localSaved, cloudSaved: false, error: err };
    }
  },
};
```

## Core SDK capabilities & constraints

Verify exact method signatures and quotas against `https://www.bilibili.com/toy/publish/sdk`, and feature-detect each method before calling it:

- **Container state & viewport**:
  - Read device type (`phone` / `tablet` / `desktop`), safe areas, orientation, and immersive state via the container-state API, and subscribe to `onContainerChange` (cleaning up listeners on unmount) rather than assuming a fixed viewport.
  - Use `setContainerMode` to request orientation or immersive fullscreen (pass both together when changing both; treat `onContainerChange` as source of truth, and wrap calls in `try/catch` because desktop web containers may reject mode changes).
- **User & creator context**: provide a clear guest fallback when profile APIs are unavailable or denied; never fabricate an authenticated profile.
- **Cloud storage & cross-Toy shared storage**:
  - Store serialized strings via `getCloudStorage` / `setCloudStorage` / `removeCloudStorage`.
  - Shared storage requires platform authorization across Toys by the creator.
  - **Rate limits**: cloud/shared storage and leaderboards share a per-Toy QPS cap (error `307044`). Save at checkpoints, batch keys, cache in memory/localStorage, and back off on `307044`.
- **Leaderboards**:
  - Supports multiple boards (up to 5) and periodic rankings; submit integer scores at end-of-round/game-over (never every frame), handle unranked states, and guard against `307044`.
- **Share & input safety**:
  - `share` opens Bilibili's native share sheet inside the App (pass paths relative to the current Toy; handle unsupported environments).
  - Run player-entered text through the SDK's input safety check before displaying or persisting it; treat an unavailable safety check as unapproved rather than auto-approved.
