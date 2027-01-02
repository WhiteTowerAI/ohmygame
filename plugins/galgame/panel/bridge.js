// Shared v3 host adapter for the Galgame Characters and Story panels.
// Communicates directly with OhMyGame's sandboxed iframe host via `parent.postMessage`
// (`{ omg: "call" | "file" | "copy" | "drag" | "attach" | "store" | "state" | "subscribe" }`),
// with `globalThis.omg` fallback if a host injects it directly.

function createPostMessageOmg() {
  let asked = 0;
  const waiting = new Map();
  const subscribers = new Map(); // listener -> Set<eventType>

  const syncSubscriptions = () => {
    const events = new Set();
    for (const set of subscribers.values()) {
      for (const ev of set) events.add(ev);
    }
    parent.postMessage({ omg: "subscribe", events: [...events] }, "*");
  };

  addEventListener("message", (event) => {
    const reply = event.data;
    if (!reply || typeof reply !== "object") return;
    if (event.source !== parent) return;
    if (reply.omg === "event") {
      for (const [handler, set] of subscribers) {
        if (set.has(reply.type)) {
          try {
            handler({ type: reply.type, data: reply.data });
          } catch {}
        }
      }
      return;
    }
    if (typeof reply.id !== "string" || !waiting.has(reply.id)) return;
    if (reply.omg === "progress") return;
    const { resolve, reject } = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.omg === "result") resolve(reply.result);
    else reject(new Error(reply.message ?? "Host request failed"));
  });

  const request = (omg, body) =>
    new Promise((resolve, reject) => {
      const id = `galgame-${++asked}`;
      waiting.set(id, { resolve, reject });
      parent.postMessage({ omg, id, ...body }, "*");
    });

  return {
    call(entry, input = {}) {
      return request("call", { entry, input });
    },
    file(path) {
      return request("file", { path });
    },
    copy(payload = {}) {
      return request("copy", payload);
    },
    attach(item) {
      return request("attach", { item });
    },
    drag(item) {
      parent.postMessage({ omg: "drag", item: item ?? null }, "*");
    },
    store(payload = {}) {
      return request("store", payload);
    },
    state(summary = "", state = undefined) {
      parent.postMessage(
        {
          omg: "state",
          ...(summary ? { summary: String(summary) } : {}),
          ...(state !== undefined ? { state } : {}),
        },
        "*",
      );
    },
    subscribe(events, handler) {
      const list = Array.isArray(events) ? events.filter((e) => typeof e === "string" && e) : [];
      if (!list.length || typeof handler !== "function") return () => {};
      subscribers.set(handler, new Set(list));
      syncSubscriptions();
      return () => {
        subscribers.delete(handler);
        syncSubscriptions();
      };
    },
  };
}

let cachedOmg;
function getOmg() {
  if (globalThis.omg && typeof globalThis.omg.call === "function") return globalThis.omg;
  if (!cachedOmg) cachedOmg = createPostMessageOmg();
  return cachedOmg;
}

function detectLocale() {
  const raw = document.documentElement.lang || navigator.language || "en";
  return /^zh/i.test(raw) ? "zh-CN" : "en";
}

async function blobToBase64(data) {
  let bytes;
  if (data instanceof Uint8Array) bytes = data;
  else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (data && typeof data.arrayBuffer === "function") bytes = new Uint8Array(await data.arrayBuffer());
  else bytes = new TextEncoder().encode(String(data ?? ""));
  const chunk = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return btoa(parts.join(""));
}

let toastBox;
let toastTimer;

function showToast(message, tone = "success") {
  if (!message) return;
  if (typeof globalThis.omg?.toast === "function") {
    const mapped = tone === "danger" || tone === "bad" ? "bad" : tone === "warning" ? "warning" : tone === "info" ? "info" : "good";
    globalThis.omg.toast(String(message), { tone: mapped });
    return;
  }
  if (!toastBox) {
    toastBox = document.createElement("div");
    toastBox.setAttribute("role", "status");
    toastBox.setAttribute("aria-live", "polite");
    toastBox.style.cssText = [
      "position:fixed",
      "right:16px",
      "bottom:16px",
      "z-index:999",
      "max-width:min(360px, calc(100vw - 32px))",
      "padding:7px 14px",
      "border-radius:999px",
      "font-size:var(--text-xs, 12px)",
      "font-weight:var(--weight-medium, 500)",
      "box-shadow:var(--shadow-float, 0 8px 24px rgba(0,0,0,0.18))",
      "pointer-events:none",
      "opacity:0",
      "transform:translateY(6px)",
      "transition:opacity 150ms ease, transform 150ms ease",
    ].join(";");
    document.body.append(toastBox);
  }
  const isWarn = tone === "warning" || tone === "bad" || tone === "danger";
  toastBox.style.background = isWarn ? "var(--color-danger, #d94343)" : "var(--color-ink, #18181b)";
  toastBox.style.color = isWarn ? "#ffffff" : "var(--color-on-ink, #ffffff)";
  toastBox.textContent = String(message);
  requestAnimationFrame(() => {
    if (!toastBox) return;
    toastBox.style.opacity = "1";
    toastBox.style.transform = "translateY(0)";
  });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (!toastBox) return;
    toastBox.style.opacity = "0";
    toastBox.style.transform = "translateY(6px)";
  }, 2200);
}

function confirmDialog({ title, message, confirmLabel, cancelLabel, locale }) {
  if (typeof globalThis.omg?.confirm === "function") {
    const isZh = locale === "zh-CN";
    return globalThis.omg.confirm({
      heading: title || "",
      ...(message ? { description: message } : {}),
      confirmLabel: confirmLabel || (isZh ? "确认" : "Confirm"),
      cancelLabel: cancelLabel || (isZh ? "取消" : "Cancel"),
      danger: true,
    });
  }
  return new Promise((resolve) => {
    const isZh = locale === "zh-CN";
    const dialog = document.createElement("omg-dialog");
    if (title) dialog.setAttribute("heading", title);
    if (message) dialog.setAttribute("description", message);
    dialog.setAttribute("close-label", cancelLabel || (isZh ? "取消" : "Cancel"));
    dialog.setAttribute("open", "");

    const cancelBtn = document.createElement("omg-button");
    cancelBtn.setAttribute("slot", "footer");
    cancelBtn.setAttribute("variant", "ghost");
    cancelBtn.textContent = cancelLabel || (isZh ? "取消" : "Cancel");

    const okBtn = document.createElement("omg-button");
    okBtn.setAttribute("slot", "footer");
    okBtn.setAttribute("variant", "danger");
    okBtn.textContent = confirmLabel || (isZh ? "确认" : "Confirm");

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.removeAttribute("open");
      dialog.remove();
      resolve(value);
    };

    cancelBtn.addEventListener("click", () => finish(false));
    okBtn.addEventListener("click", () => finish(true));
    dialog.addEventListener("omg-close", () => finish(false));

    dialog.append(cancelBtn, okBtn);
    document.body.append(dialog);
  });
}

export async function connect() {
  const omg = getOmg();
  const locale = detectLocale();
  return {
    locale,
    files: {
      async text(file) {
        const res = await omg.call("galgame_panel_read", { file });
        if (!res?.data?.inProject || !res?.data?.exists) {
          throw new Error(`ENOENT: no such file ${file}`);
        }
        return String(res.data.text ?? "");
      },
      async list(folder) {
        const res = await omg.call("galgame_panel_read", { folder });
        return Array.isArray(res?.data?.files) ? res.data.files : [];
      },
      async read(file) {
        const { type, bytes } = await omg.file(file);
        return new Blob([bytes], { type });
      },
      async write(file, content) {
        if (typeof content === "string") {
          await omg.call("galgame_panel_write", { path: file, text: content });
        } else {
          const base64 = await blobToBase64(content);
          await omg.call("galgame_panel_write", { path: file, base64 });
        }
      },
      async delete(file) {
        await omg.call("galgame_panel_delete", { path: file });
      },
    },
    async saveSnapshot(fileName, dataUrl) {
      const base64 = String(dataUrl ?? "").replace(/^data:image\/[\w.+-]+;base64,/, "");
      const res = await omg.call("galgame_panel_write", { path: fileName, base64, saveMedia: true });
      await omg.copy({ imageUrl: dataUrl }).catch(() => {});
      return res?.data?.savedPath ?? fileName;
    },
    userLibrary: {
      async list() {
        const res = await omg.call("galgame_user_library_list", {});
        return Array.isArray(res?.data?.characters) ? res.data.characters : [];
      },
      async save(character, thumbDataUrl = "") {
        const res = await omg.call("galgame_user_library_save", { character, ...(thumbDataUrl ? { thumbDataUrl } : {}) });
        return res?.data?.character;
      },
      async apply(id, fileBase = "") {
        const res = await omg.call("galgame_user_library_apply", { id, ...(fileBase ? { fileBase } : {}) });
        return res?.data ?? {};
      },
      async remove(id) {
        await omg.call("galgame_user_library_delete", { id });
      },
    },
    async request(method, params = {}) {
      if (method === "ui.toast") {
        showToast(params.message, params.tone);
        return { ok: true };
      }
      if (method === "ui.confirm") {
        return confirmDialog({ ...params, locale });
      }
      return undefined;
    },
    on(event, handler) {
      if (event !== "files") return () => {};
      return omg.subscribe(["job.finished", "chat.finished"], (ev) => {
        if (ev.type === "job.finished") {
          if (ev.data?.status === "succeeded") {
            handler({ paths: Array.isArray(ev.data.files) ? ev.data.files : undefined });
          }
        } else if (ev.type === "chat.finished") {
          handler({});
        }
      });
    },
    async attach(item) {
      if (typeof omg.attach === "function") return omg.attach(item);
      throw new Error("Chat attach is unavailable in this host");
    },
    drag(item) {
      if (typeof omg.drag === "function") omg.drag(item);
    },
    store: {
      async get(key) {
        if (typeof omg.store !== "function") return null;
        const res = await omg.store({ key }).catch(() => null);
        return res?.value ?? null;
      },
      async set(key, value) {
        if (typeof omg.store !== "function") return;
        await omg.store({ key, value }).catch(() => {});
      },
      async remove(key) {
        if (typeof omg.store !== "function") return;
        await omg.store({ key, remove: true }).catch(() => {});
      },
    },
    state(summary = "", data = undefined) {
      omg.state(summary, data);
    },
  };
}
