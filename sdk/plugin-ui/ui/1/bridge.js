// How plugin pages and components talk to OhMyGame across the sandboxed iframe boundary (`docs/plugins.md`).
// `<omg-command-button>` and `<omg-image file>` use `host` below; plugin scripts use `window.omg` (provided by
// `<script type="module" src="/_ohmygame/ui/1/index.js"></script>`) so pages don't hand-roll postMessage correlation,
// pointer-capture dragging, context-menu positioning, transient toasts, or local confirmations.
import { uiText } from "./base.js";
import { showToast } from "./feedback.js";

/** @typedef {(progress: { command?: string; message?: string; fraction?: number }) => void} Watcher */

let asked = 0;
/** @type {Map<string, { command?: string; watcher?: Watcher; resolve(value: unknown): void; reject(error: Error): void }>} */
const waiting = new Map();
/** @type {Watcher | undefined} */
let listening;
/** @type {Set<Watcher>} */
const watchers = new Set();
/** @type {Map<(event: { type: string; data: unknown }) => void, Set<string>>} */
const subscribers = new Map();

function syncSubscriptions() {
  const events = new Set();
  for (const list of subscribers.values()) for (const type of list) events.add(type);
  parent.postMessage({ omg: "subscribe", events: [...events] }, "*");
}

addEventListener("message", (event) => {
  const reply = event.data;
  if (event.source !== parent || !reply || typeof reply !== "object") return;
  if (reply.omg === "event" && typeof reply.type === "string") {
    for (const [fn, types] of subscribers) {
      if (types.has(reply.type)) fn({ type: reply.type, data: reply.data });
    }
    return;
  }
  if (typeof reply.id !== "string") return;
  const done = waiting.get(reply.id);
  if (!done) return;
  if (reply.omg === "progress") {
    if (done.watcher && (!done.command || watchers.size === 0 || watchers.has(done.watcher))) {
      done.watcher({ ...(done.command ? { command: done.command } : {}), ...reply.progress });
    }
    return;
  }
  waiting.delete(reply.id);
  if (reply.omg === "result") done.resolve(reply.result);
  else done.reject(new Error(reply.message ?? "The call failed"));
});

/**
 * @param {string} omg
 * @param {Record<string, unknown>} body
 * @param {Watcher} [watcher]
 */
const ask = (omg, body, watcher) =>
  new Promise((resolve, reject) => {
    const id = `omg-ui-${++asked}`;
    waiting.set(id, { ...(typeof body.entry === "string" ? { command: body.entry } : {}), ...(watcher ? { watcher } : {}), resolve, reject });
    parent.postMessage({ omg, id, ...body }, "*");
  });

export const host = {
  /**
   * Runs an entry (its full name) with `input`; with a listener just added by `on("progress")`, that listener hears it.
   * @param {string} command
   * @param {unknown} [input]
   */
  run(command, input = {}) {
    const watcher = listening;
    listening = undefined;
    return ask("call", { entry: command, input, ...(watcher ? { progress: true } : {}) }, watcher);
  },
  /**
   * What the command run next says while it runs; returns a function that stops listening.
   * @param {"progress"} event
   * @param {Watcher} listener
   */
  on(event, listener) {
    if (event !== "progress") return () => {};
    listening = listener;
    watchers.add(listener);
    return () => {
      watchers.delete(listener);
      if (listening === listener) listening = undefined;
    };
  },
  files: {
    /**
     * An address for a file of the project, in this page's own origin; the caller releases it.
     * @param {string} file
     */
    async url(file) {
      const { type, bytes } = /** @type {{ type: string; bytes: ArrayBuffer }} */ (await ask("file", { path: file }));
      return URL.createObjectURL(new Blob([bytes], { type }));
    },
  },
};

/** @type {HTMLUListElement | undefined} */
let contextMenu;
let menuBound = false;

function closeMenu() {
  if (!contextMenu || contextMenu.hidden) return;
  contextMenu.hidden = true;
  contextMenu.replaceChildren();
}

function ensureMenu() {
  if (contextMenu) return contextMenu;
  const ul = document.createElement("ul");
  ul.className = "omg-menu";
  ul.setAttribute("role", "menu");
  ul.hidden = true;
  ul.style.cssText = "position:fixed;z-index:1000;min-width:156px;max-height:min(360px,calc(100dvh - 16px));overflow:auto;font-size:var(--text-sm,12px);user-select:none;-webkit-user-select:none;";
  document.body.append(ul);
  contextMenu = ul;
  if (!menuBound) {
    menuBound = true;
    addEventListener("pointerdown", (event) => {
      if (contextMenu && !contextMenu.hidden && !contextMenu.contains(/** @type {Node} */ (event.target))) closeMenu();
    });
    addEventListener("keydown", (event) => {
      if (!contextMenu || contextMenu.hidden) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
      const items = [...contextMenu.querySelectorAll('li[role="menuitem"]:not([aria-disabled="true"])')];
      if (!items.length) return;
      const at = items.indexOf(/** @type {Element} */ (document.activeElement));
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const nextIndex = at < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1) : (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        /** @type {HTMLElement | undefined} */ (items[nextIndex])?.focus();
      } else if ((event.key === "Enter" || event.key === " ") && at >= 0) {
        event.preventDefault();
        /** @type {HTMLElement} */ (items[at]).click();
      }
    });
    addEventListener("blur", closeMenu);
    addEventListener(
      "scroll",
      (event) => {
        if (contextMenu && event.target instanceof Node && contextMenu.contains(event.target)) return;
        closeMenu();
      },
      true,
    );
  }
  return ul;
}

export const omg = {
  /**
   * Calls an entry by its full name (`<plugin>_<entry>`, `-` as `_`, or an entry listed in `uses`).
   * Pass a progress callback or `{ onProgress }` to receive `host.progress` updates while it runs.
   * @param {string} entry
   * @param {unknown} [input]
   * @param {((progress: { message?: string; fraction?: number }) => void) | { onProgress?: (progress: { message?: string; fraction?: number }) => void }} [options]
   */
  call(entry, input = {}, options = undefined) {
    const onProgress = typeof options === "function" ? options : options?.onProgress;
    const watcher = onProgress ? (/** @type {{ message?: string; fraction?: number }} */ progress) => onProgress({ message: progress.message, fraction: progress.fraction }) : undefined;
    if (watcher) watchers.add(watcher);
    return ask("call", { entry, input, ...(watcher ? { progress: true } : {}) }, watcher).finally(() => {
      if (watcher) watchers.delete(watcher);
    });
  },
  /**
   * Reads a project file's MIME type and bytes (up to 20 MB, on a page in a project).
   * @param {string} path
   * @returns {Promise<{ type: string; bytes: ArrayBuffer }>}
   */
  file(path) {
    return /** @type {Promise<{ type: string; bytes: ArrayBuffer }>} */ (ask("file", { path }));
  },
  /**
   * Reads a project file and returns a `blob:` URL; revoke it with `URL.revokeObjectURL` when done.
   * @param {string} path
   */
  fileUrl(path) {
    return host.files.url(path);
  },
  store: {
    /**
     * Reads `key` from the plugin's store (or all key-value pairs as an object when `key` is omitted).
     * @param {string} [key]
     */
    async get(key) {
      const result = /** @type {{ value?: unknown; values?: Record<string, unknown> }} */ (await ask("store", key === undefined ? {} : { key }));
      return key === undefined ? (result.values ?? {}) : result.value;
    },
    /**
     * Saves any JSON `value` under `key` in the plugin's store.
     * @param {string} key
     * @param {unknown} value
     */
    async set(key, value) {
      const result = /** @type {{ value?: unknown }} */ (await ask("store", { key, value }));
      return result.value;
    },
    /**
     * Removes `key` from the plugin's store.
     * @param {string} key
     */
    async remove(key) {
      await ask("store", { key, remove: true });
    },
  },
  /**
   * Reports what the page currently shows so agents see it via `omg panels`.
   * @param {string} summary
   * @param {unknown} [state]
   */
  state(summary = "", state = undefined) {
    parent.postMessage({ omg: "state", summary, ...(state === undefined ? {} : { state }) }, "*");
  },
  /**
   * Subscribes to `"job.finished"`, `"chat.finished"`, `"process.changed"`, and/or `"secret.changed"` events; returns an unsubscribe function.
   * @param {Array<"job.finished" | "chat.finished" | "process.changed" | "secret.changed">} events
   * @param {(event: { type: string; data: unknown }) => void} handler
   */
  subscribe(events, handler) {
    subscribers.set(handler, new Set(events));
    syncSubscriptions();
    return () => {
      subscribers.delete(handler);
      syncSubscriptions();
    };
  },
  /**
   * Attaches an asset or reference item (`{ name, imageUrl?, text? }`) to the project's chat composer.
   * @param {{ name: string; imageUrl?: string; text?: string }} item
   */
  attach(item) {
    return ask("attach", { item });
  },
  /**
   * Copies text (pass a string or `{ text }`) or an image (`{ imageUrl }`) to the system clipboard.
   * @param {string | { text?: string; imageUrl?: string }} payload
   */
  copy(payload) {
    return ask("copy", typeof payload === "string" ? { text: payload } : payload);
  },
  /**
   * Asks OhMyGame to open an external `https://` (or local loopback `http://`) URL in the user's browser after host confirmation.
   * @param {string} url
   */
  openUrl(url) {
    return ask("open-url", { url });
  },
  /**
   * Navigates within OhMyGame to another declared page of this same plugin (e.g. a `sidebar`, `settings`, or `project` page).
   * @param {string} pageId
   */
  openPage(pageId) {
    return ask("open-page", { page: String(pageId) });
  },
  /**
   * Opens this plugin's native Settings tab in OhMyGame (where API keys, programs, AI access, and embedded settings pages live).
   */
  openSettings() {
    return ask("open-page", {});
  },
  /**
   * Binds pointer-capture dragging across the sandboxed iframe boundary into OhMyGame's chat or canvas.
   * @param {HTMLElement} element
   * @param {(() => { name: string; imageUrl?: string; text?: string } | null | undefined) | { name: string; imageUrl?: string; text?: string }} source
   */
  drag(element, source) {
    const resolveItem = typeof source === "function" ? source : () => source;
    /** @type {{ pointerId: number; startX: number; startY: number; dragging: boolean; item: { name: string; imageUrl?: string; text?: string } } | null} */
    let active = null;
    let suppressClick = false;
    const onDown = (/** @type {PointerEvent} */ event) => {
      if (event.button !== 0) return;
      const item = resolveItem();
      if (!item) return;
      active = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, dragging: false, item };
      try {
        element.setPointerCapture(event.pointerId);
      } catch {}
    };
    const onMove = (/** @type {PointerEvent} */ event) => {
      if (!active || event.pointerId !== active.pointerId) return;
      if (!active.dragging) {
        if (Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < 6) return;
        active.dragging = true;
        closeMenu();
        parent.postMessage({ omg: "drag-start", item: active.item, x: event.clientX, y: event.clientY }, "*");
      } else {
        parent.postMessage({ omg: "drag-move", x: event.clientX, y: event.clientY }, "*");
      }
    };
    const onFinish = (/** @type {PointerEvent} */ event) => {
      if (!active || event.pointerId !== active.pointerId) return;
      const wasDragging = active.dragging;
      active = null;
      try {
        element.releasePointerCapture(event.pointerId);
      } catch {}
      if (wasDragging) {
        suppressClick = true;
        setTimeout(() => {
          suppressClick = false;
        }, 0);
        parent.postMessage({ omg: "drag-end", x: event.clientX, y: event.clientY, cancelled: event.type === "pointercancel" }, "*");
      }
    };
    const onClick = (/** @type {MouseEvent} */ event) => {
      if (suppressClick) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    element.addEventListener("pointerdown", onDown);
    element.addEventListener("pointermove", onMove);
    element.addEventListener("pointerup", onFinish);
    element.addEventListener("pointercancel", onFinish);
    element.addEventListener("click", onClick, true);
    return () => {
      element.removeEventListener("pointerdown", onDown);
      element.removeEventListener("pointermove", onMove);
      element.removeEventListener("pointerup", onFinish);
      element.removeEventListener("pointercancel", onFinish);
      element.removeEventListener("click", onClick, true);
    };
  },
  /**
   * Opens a viewport-clamped context menu at a MouseEvent (calling `preventDefault()`) or `(x, y)` coordinates.
   * @param {MouseEvent | number} atOrX
   * @param {Array<{ label: string; danger?: boolean; disabled?: boolean; onSelect?: () => void; run?: () => void }> | number} itemsOrY
   * @param {Array<{ label: string; danger?: boolean; disabled?: boolean; onSelect?: () => void; run?: () => void }>} [maybeItems]
   */
  menu(atOrX, itemsOrY, maybeItems = undefined) {
    let rawX = 0;
    let rawY = 0;
    /** @type {Array<{ label: string; danger?: boolean; disabled?: boolean; onSelect?: () => void; run?: () => void }>} */
    let items = [];
    if (typeof atOrX === "number") {
      rawX = atOrX;
      rawY = Number(itemsOrY) || 0;
      items = maybeItems ?? [];
    } else {
      atOrX?.preventDefault?.();
      rawX = atOrX?.clientX ?? 0;
      rawY = atOrX?.clientY ?? 0;
      items = Array.isArray(itemsOrY) ? itemsOrY : [];
    }
    const ul = ensureMenu();
    ul.replaceChildren(
      ...items.map((entry) => {
        const li = document.createElement("li");
        li.setAttribute("role", "menuitem");
        li.tabIndex = entry.disabled ? -1 : 0;
        if (entry.disabled) {
          li.setAttribute("aria-disabled", "true");
          li.style.opacity = "0.4";
          li.style.cursor = "default";
        }
        if (entry.danger) li.style.color = "var(--color-danger)";
        li.textContent = entry.label;
        li.onclick = () => {
          if (entry.disabled) return;
          closeMenu();
          (entry.onSelect ?? entry.run)?.();
        };
        return li;
      }),
    );
    ul.hidden = false;
    const rect = ul.getBoundingClientRect();
    const x = Math.min(rawX, Math.max(8, innerWidth - rect.width - 8));
    const y = Math.min(rawY, Math.max(8, innerHeight - rect.height - 8));
    ul.style.left = `${x}px`;
    ul.style.top = `${y}px`;
  },
  /**
   * Shows a brief, non-blocking toast inside the plugin iframe without stealing focus.
   * @param {string} message
   * @param {{ tone?: "neutral" | "info" | "good" | "warning" | "bad"; duration?: number }} [options]
   */
  toast(message, options = undefined) {
    showToast(message, options);
  },
  /**
   * Opens an iframe-local confirmation dialog reusing `<omg-dialog size="sm">`.
   * Resolves `true` on confirmation and `false` on Cancel, Escape, or backdrop click.
   * Never replaces OhMyGame's host approval checks for paid, public, or AI operations.
   * @param {{ heading: string; description?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean }} options
   * @returns {Promise<boolean>}
   */
  confirm(options) {
    if (typeof document === "undefined" || !document.body) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const dialog = document.createElement("omg-dialog");
      dialog.setAttribute("size", "sm");
      dialog.setAttribute("heading", String(options?.heading ?? ""));
      if (options?.description) dialog.setAttribute("description", String(options.description));

      const cancel = document.createElement("omg-button");
      cancel.setAttribute("slot", "footer");
      cancel.setAttribute("variant", "secondary");
      cancel.textContent = options?.cancelLabel || uiText(document, "cancel");

      const confirm = document.createElement("omg-button");
      confirm.setAttribute("slot", "footer");
      confirm.setAttribute("variant", options?.danger ? "danger" : "primary");
      confirm.textContent = options?.confirmLabel || uiText(document, "confirm");
      // Destructive confirmations default focus to Cancel so Enter cannot delete by accident.
      if (options?.danger) cancel.setAttribute("autofocus", "");
      else confirm.setAttribute("autofocus", "");

      const finish = (accepted) => {
        if (settled) return;
        settled = true;
        dialog.removeAttribute("open");
        dialog.remove();
        resolve(accepted);
      };
      cancel.addEventListener("click", () => finish(false));
      confirm.addEventListener("click", () => finish(true));
      dialog.addEventListener("omg-close", (event) => {
        event.preventDefault();
        finish(false);
      });

      dialog.append(cancel, confirm);
      document.body.append(dialog);
      dialog.setAttribute("open", "");
    });
  },
  closeMenu,
};

if (typeof globalThis === "object" && !("omg" in globalThis)) {
  Object.defineProperty(globalThis, "omg", { value: omg, configurable: true, writable: true });
}
