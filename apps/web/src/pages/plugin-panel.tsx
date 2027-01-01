// A plugin's page, wherever it shows (a panel, a whole page, a Settings section, a Home card): its HTML in a sandboxed frame with no origin of its own, so it can't reach the engine, the
// page or its cookies. It asks for things with postMessage: `{ omg: "call", id, entry, input }` runs one of this
// plugin's own entries, or one its manifest "uses", in the project and answers `{ omg: "result", id, result }` or
// `{ omg: "error", id, message }`. The call names the page (PAGE_HEADER), and the engine holds it to what the plugin
// may call; what the person must say yes to first comes back as a preview, asked here. With `progress: true` the page also gets
// `{ omg: "progress", id, progress: { message, fraction } }` while it runs. A project's page reads its files with
// `{ omg: "file", id, path }`, answered `{ omg: "result", id, result: { type, bytes } }`: no more than its entries
// may (host.project), up to 20 MB, and never the project's chats.
// The page loads its own files (scripts, styles, pictures, wasm) by relative address: the `<base>` that goes in first
// points at its folder in the plugin. `{ omg: "store", id, key?, value?, remove? }` reads or keeps values in the
// plugin's store (`plugin_store`), answered with its data. `{ omg: "state", summary?, state? }` says what the page shows
// now, for agents (`panels`); it is taken back when the page goes. `{ omg: "subscribe", events }` with some of
// PLUGIN_EVENTS sends the page `{ omg: "event", type, data }` for each in its project (every project, for a page outside
// one), as the engine put it on the stream (`plugin.event`).
// Edit › Undo and Redo in the desktop shell reach a focused frame as `{ omg: "edit", command }`, which the script that
// goes in with the tokens carries out in it.
// The page's colours, fonts and radii go in as the same CSS variables, so a panel can look like the rest, and the language as `<html lang>`. A page that
// links OhMyGame's page stylesheet or components, at the addresses OhMyGame's pages use, gets them inlined here.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { CWD_HEADER, type JobState, PLUGIN_EVENTS, type PluginEvent, type PluginEventData, WEB_HEADER } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { canManageHost, fileUrl, isLocal, onNewEvents, onResync } from "../engine.ts";
import { freshId } from "../fresh-id.ts";
import { language, t } from "../i18n.ts";
import { findPluginPage, pluginPagePath, pluginSection, pluginSettingsPath } from "../plugin-pages.tsx";
import { Button, Dialog, Empty, Loading, useConfirm } from "../ui/index.ts";
import { type ChatDropItem, copyFromPlugin, endPointerDrag, movePointerDrag, parsePluginDropItem, startPointerDrag } from "./chat-drop.ts";
import { validatePluginOpenUrl } from "./plugin-url.ts";
import { createDeferredReloader, type DeferredReloader } from "./project-refresh.ts";
import { isProjectBusy, projectAlerts, subscribeProjectAlerts } from "../run-alerts.ts";

const TOKENS = [
  "--color-app",
  "--color-stage",
  "--color-surface",
  "--color-surface-raised",
  "--color-fill",
  "--color-hover",
  "--color-selected",
  "--color-border",
  "--color-border-strong",
  "--color-hairline",
  "--color-segment",
  "--color-text",
  "--color-text-secondary",
  "--color-text-tertiary",
  "--color-ink",
  "--color-on-ink",
  "--color-accent",
  "--color-on-accent",
  "--color-link",
  "--color-focus",
  "--color-control-thumb",
  "--color-success",
  "--color-warning",
  "--color-danger",
  "--shadow-segment",
  "--shadow-surface",
  "--shadow-float",
  "--font-sans",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--text-lg",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-6",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
];

const FRAME_SCROLLBAR = `@media (hover:hover){*::-webkit-scrollbar{width:8px;height:8px}*::-webkit-scrollbar-track{background:transparent}*::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;background-color:var(--scrollbar-thumb);background-clip:padding-box}*::-webkit-scrollbar-thumb:hover{background-color:var(--scrollbar-thumb-hover)}}@supports not selector(::-webkit-scrollbar){*{scrollbar-width:thin;scrollbar-color:var(--scrollbar-thumb) transparent}}`;

// Mirrors apps/web/src/ui/tokens.css so macOS WebKit plugin iframes resolve "OMG PingFang SC" in --font-sans.
const FRAME_CJK_FONT = `@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Regular"),local("PingFang SC");font-weight:100 400;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Medium"),local("PingFang SC Medium");font-weight:500;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Semibold"),local("PingFang SC Semibold");font-weight:600 900;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}`;

/** The page's tokens as a stylesheet for the frame, as they are now (light or dark), its appearance for the kit's own, and the language (`<html lang>`) for its words. */
function tokens(): string {
  const style = getComputedStyle(document.documentElement);
  const values = TOKENS.map((name) => `${name}:${style.getPropertyValue(name).trim()};`).join("");
  const appearance = document.documentElement.dataset.appearance === "dark" ? "dark" : "light";
  const palette = document.documentElement.dataset.palette ?? "neutral";
  return `<script>(function(){var r=document.documentElement;r.dataset.appearance="${appearance}";r.dataset.palette=${JSON.stringify(palette)};r.lang="${language()}";addEventListener("pointerdown",function(){r.style.setProperty("--_omg-focus-ring","none")},true);function k(e){if(e.key==="Tab"&&!e.metaKey&&!e.ctrlKey)r.style.removeProperty("--_omg-focus-ring")}addEventListener("keydown",k,true);addEventListener("keyup",k,true);addEventListener("message",function(e){var d=e.data;if(e.source===parent&&d&&d.omg==="edit"&&(d.command==="undo"||d.command==="redo"))document.execCommand(d.command)});var pe=0;function rep(m,s){if(++pe>20)return;parent.postMessage({type:"omg:page-error",message:String(m||"Unknown error").slice(0,1000),stack:s?String(s).slice(0,2000):""},"*")}addEventListener("error",function(e){var er=e.error;rep((er&&er.message)||e.message||er,(er&&er.stack)||(e.filename?e.filename+(e.lineno?":"+e.lineno+(e.colno?":"+e.colno:""):""):""))});addEventListener("unhandledrejection",function(e){var u=e.reason;rep((u&&u.message)||u,u&&u.stack)})})()</script><style>${FRAME_CJK_FONT}:root{${values}color-scheme:${appearance}}${FRAME_SCROLLBAR}</style>`;
}

/**
 * OhMyGame's page stylesheet and components in place of the tags that load them. The stylesheet goes in a layer, so
 * the tokens above and the page's own styles win over it.
 */
const KIT_CSS = /<link\b[^>]*href=["']\/_ohmygame\/plugin-ui\.css["'][^>]*>/gi;
const KIT_SCRIPT = /<script\b[^>]*src=["']\/_ohmygame\/ui\/1\/index\.js["'][^>]*>\s*<\/script>/gi;
/** Loaded only for a page that asks: it is about 100 KB. */
async function withKit(html: string): Promise<string> {
  if (!html.match(KIT_CSS) && !html.match(KIT_SCRIPT)) return html;
  const kit = await import("virtual:plugin-ui");
  return html.replace(KIT_CSS, () => `<style>@layer ohmygame{${kit.css}}</style>`).replace(KIT_SCRIPT, () => `<script type="module">${kit.script}</script>`);
}

/** The page's folder as its base, then the tokens, at the top of the head, so a doctype stays first. */
function withTokens(html: string, base: string): string {
  const top = `<base href="${new URL(base, location.href).href}">${tokens()}`;
  return /<head(\s[^>]*)?>/i.test(html) ? html.replace(/<head(\s[^>]*)?>/i, (head) => head + top) : top + html;
}

const isPluginEvent = (type: unknown): type is PluginEvent => (PLUGIN_EVENTS as readonly unknown[]).includes(type);

const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** A file of the project at `root` for its page, as the type and bytes it has. */
async function projectFile(root: string | undefined, file: unknown): Promise<{ type: string; bytes: ArrayBuffer }> {
  if (!root) throw new Error("Only a page in a project can read the project's files");
  if (typeof file !== "string" || !file) throw new Error("Say which file to read: its path in the project");
  const response = await fetch(`${fileUrl(root, file)}&for=plugin`);
  if (!response.ok) throw new Error(`There is no file ${file} in the project`);
  const tooBig = () => new Error(`${file} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB, more than a page may read`);
  if (Number(response.headers.get("content-length")) > MAX_FILE_BYTES) {
    void response.body?.cancel();
    throw tooBig();
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) throw tooBig();
  return { type: response.headers.get("content-type") ?? "application/octet-stream", bytes };
}

/** `client`: the project's, for a project panel, whose entries then run in the project; else the engine's. `root`: that project, whose files the page may read. */
export function PluginPanel({ client, root, plugin, page: pageId, reloadKey = 0, deferProject, trackPresence = true, onAttach, onOpenPage }: { client: EngineClient; root?: string; plugin: string; page?: string; reloadKey?: number; deferProject?: string; trackPresence?: boolean; onAttach?: (item: ChatDropItem) => void; onOpenPage?: (pageId?: string) => string | undefined | Promise<string | undefined> }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // `load` counts the times it was read: each goes in a new frame, even with the same HTML (its scripts may differ).
  const [page, setPage] = useState<{ html: string; base: string; page: string; load: number }>();
  // The page loaded now, which answers go to.
  const loaded = useRef(page);
  loaded.current = page;
  const attachRef = useRef(onAttach);
  attachRef.current = onAttach;
  const openPageRef = useRef(onOpenPage);
  openPageRef.current = onOpenPage;
  // This frame, for what it says it shows: the same page open twice says what each shows.
  const [instance] = useState(freshId);
  // The events the page asked for (`subscribe`).
  const heard = useRef(new Set<PluginEvent>());
  const [confirm, confirmDialog] = useConfirm();
  const [openUrlRequest, setOpenUrlRequest] = useState<{ url: string; origin: string; settle: (opened: boolean) => void }>();
  const openUrlRef = useRef(openUrlRequest);
  openUrlRef.current = openUrlRequest;
  const [failed, setFailed] = useState<string>();
  const [themeKey, setThemeKey] = useState(() => `${document.documentElement.dataset.appearance ?? ""}:${document.documentElement.dataset.palette ?? ""}:${document.documentElement.lang}`);
  // Calls the page is waiting on, marked on the frame: `omg plugin shot` waits for none before it takes the picture.
  const [calls, setCalls] = useState(0);
  // A plugin linked with `omg plugin dev` or updated loaded again: its page is read anew (deferred while a Studio turn is active).
  const [reloads, setReloads] = useState(0);
  const reloaderRef = useRef<DeferredReloader | undefined>(undefined);
  useEffect(() => {
    const reloader = createDeferredReloader({
      blocked: deferProject ? isProjectBusy(projectAlerts(), deferProject) : false,
      // Slightly longer than `watchDev`'s 200 ms debounce so a late `plugin.changed` right after turn end merges into one remount.
      settleMs: 250,
      onReload: () => setReloads((count) => count + 1),
    });
    reloaderRef.current = reloader;
    const stopAlerts = deferProject
      ? subscribeProjectAlerts(() => reloader.setBlocked(isProjectBusy(projectAlerts(), deferProject)))
      : undefined;
    const stop = onNewEvents((event) => {
      if (event.type !== "plugin.changed") return;
      const data = event.data as { name?: string; installed?: boolean; removed?: boolean; enabled?: boolean };
      if (data.name === plugin && !data.installed && !data.removed && data.enabled === undefined) reloader.notify();
    });
    return () => {
      stopAlerts?.();
      stop();
      reloader.dispose();
      if (reloaderRef.current === reloader) reloaderRef.current = undefined;
    };
  }, [plugin, deferProject]);

  useEffect(() => {
    reloaderRef.current?.markReloaded();
  }, [reloadKey]);

  useEffect(() => {
    let live = true;
    setFailed(undefined);
    client
      .run("plugin_ui", { plugin, ...(pageId ? { page: pageId } : {}) })
      .then(async (result) => {
        const data = result.data as { html: string; base: string; page: string };
        return { ...data, html: await withKit(data.html) };
      })
      .then(
        (nextPage) => {
          if (!live) return;
          // A page loaded anew asks again for the events it wants.
          heard.current = new Set();
          setPage((last) => ({ ...nextPage, load: (last?.load ?? 0) + 1 }));
        },
        (cause: unknown) => {
          if (!live) return;
          setFailed(cause instanceof Error ? cause.message : String(cause));
        },
      );
    return () => {
      live = false;
    };
  }, [client, plugin, pageId, reloads, reloadKey]);

  // Light, dark, palette, or language changed: the frame starts again with the new tokens and <html lang>.
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeKey(`${document.documentElement.dataset.appearance ?? ""}:${document.documentElement.dataset.palette ?? ""}:${document.documentElement.lang}`));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance", "data-palette", "lang"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!page) return;
    const listen = async (event: MessageEvent) => {
      const window = frame.current?.contentWindow;
      if (!window || event.source !== window) return;
      const raw = event.data as { type?: unknown; message?: unknown; stack?: unknown; omg?: string; id?: unknown; entry?: unknown; input?: unknown; path?: unknown; progress?: unknown; key?: unknown; value?: unknown; remove?: unknown; summary?: unknown; state?: unknown; events?: unknown; item?: unknown; text?: unknown; imageUrl?: unknown; url?: unknown; page?: unknown; x?: unknown; y?: unknown; cancelled?: unknown } | null;
      if (raw?.type === "omg:page-error") {
        if (!trackPresence || !canManageHost()) return;
        const msg = typeof raw.message === "string" ? raw.message.trim() : "";
        const stack = typeof raw.stack === "string" ? raw.stack.trim() : "";
        const detail = stack && msg && stack.includes(msg) ? stack : [msg, stack].filter(Boolean).join("\n");
        if (!detail) return;
        void client
          .run("plugin_logs", { name: plugin, page: page.page, level: "error", message: detail })
          .then(() => dispatchEvent(new CustomEvent("omg-plugin-logs", { detail: { plugin } })))
          .catch(() => {});
        return;
      }
      const message = raw;
      if (typeof message?.omg !== "string") return;
      // Said, not asked: nothing to answer.
      if (message.omg === "state") {
        if (!trackPresence) return;
        const said = { ...(typeof message.summary === "string" ? { summary: message.summary } : {}), ...(message.state === undefined ? {} : { state: message.state }) };
        client.run("panel_state", { plugin, page: page.page, instance, ...said }).catch((cause: unknown) => console.error(`${plugin} page: state failed: ${cause instanceof Error ? cause.message : String(cause)}`));
        return;
      }
      if (message.omg === "subscribe") {
        heard.current = new Set(Array.isArray(message.events) ? message.events.filter(isPluginEvent) : []);
        return;
      }
      if (message.omg === "drag-start" || message.omg === "drag-move" || message.omg === "drag-end") {
        const rect = frame.current?.getBoundingClientRect();
        const x = typeof message.x === "number" && rect ? rect.left + message.x : undefined;
        const y = typeof message.y === "number" && rect ? rect.top + message.y : undefined;
        if (message.omg === "drag-start") {
          const parsed = parsePluginDropItem(message.item);
          if (parsed && x !== undefined && y !== undefined) startPointerDrag(parsed, root, instance, x, y);
        } else if (message.omg === "drag-move") {
          if (x !== undefined && y !== undefined) movePointerDrag(instance, x, y);
        } else {
          endPointerDrag(instance, x, y, message.cancelled === true);
        }
        return;
      }
      const answer = (body: Record<string, unknown>, transfer: Transferable[] = []) =>
        message.id !== undefined && loaded.current === page && window.postMessage({ ...body, id: message.id }, "*", transfer);
      if (message.omg === "attach") {
        const parsed = parsePluginDropItem(message.item);
        if (!attachRef.current) return void answer({ omg: "error", message: "Chat isn't available from this page" });
        if (!parsed) return void answer({ omg: "error", message: "Nothing to attach" });
        attachRef.current(parsed);
        return void answer({ omg: "result", result: { ok: true } });
      }
      if (message.id === undefined) return;
      if (message.omg === "copy") {
        try {
          await copyFromPlugin(message);
          answer({ omg: "result", result: { ok: true } });
        } catch (cause) {
          answer({ omg: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
        return;
      }
      if (message.omg === "open-page") {
        if (!trackPresence) {
          answer({ omg: "error", message: "Page navigation isn't available here" });
          return;
        }
        let targetPage: string | undefined;
        if (message.page !== undefined) {
          if (typeof message.page !== "string" || !message.page.trim()) {
            answer({ omg: "error", message: "Page id must be a non-empty string" });
            return;
          }
          targetPage = message.page.trim();
        }
        try {
          if (openPageRef.current) {
            const refused = await openPageRef.current(targetPage);
            if (refused) answer({ omg: "error", message: refused });
            else answer({ omg: "result", result: { ok: true } });
            return;
          }
          if (targetPage === undefined) {
            const dest = pluginSettingsPath(plugin);
            if (`${location.pathname}${location.search}` !== dest) navigate(dest);
            answer({ omg: "result", result: { ok: true } });
            return;
          }
          const found = await findPluginPage(plugin, targetPage);
          if (!found) {
            answer({ omg: "error", message: `${plugin} has no page ${targetPage}` });
            return;
          }
          if (found.place === "project") {
            answer({ omg: "error", message: "Open a project to view this panel" });
            return;
          }
          const dest = found.place === "sidebar" ? pluginPagePath(found) : found.place === "settings" ? `/settings/${pluginSection(found)}` : "/";
          if (location.pathname !== dest) navigate(dest);
          answer({ omg: "result", result: { ok: true } });
        } catch (cause) {
          answer({ omg: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
        return;
      }
      if (message.omg === "open-url") {
        const checked = validatePluginOpenUrl(message.url, { allowLoopback: isLocal(), appOrigin: location.origin });
        if (!checked.ok) {
          answer({ omg: "error", message: checked.error });
          return;
        }
        if (openUrlRef.current) {
          answer({ omg: "error", message: "Another external link confirmation is already open" });
          return;
        }
        let settled = false;
        const settle = (opened: boolean) => {
          if (settled) return;
          settled = true;
          openUrlRef.current = undefined;
          setOpenUrlRequest(undefined);
          if (opened) answer({ omg: "result", result: { ok: true } });
          else answer({ omg: "error", message: "The person said no" });
        };
        const pending = { url: checked.url, origin: checked.origin, settle };
        openUrlRef.current = pending;
        setOpenUrlRequest(pending);
        return;
      }
      if (message.omg === "file") {
        setCalls((count) => count + 1);
        try {
          const file = await projectFile(root, message.path);
          answer({ omg: "result", result: file }, [file.bytes]);
        } catch (cause) {
          const failure = cause instanceof Error ? cause.message : String(cause);
          console.error(`${plugin} page: reading ${String(message.path)} failed: ${failure}`);
          answer({ omg: "error", message: failure });
        } finally {
          setCalls((count) => count - 1);
        }
        return;
      }
      if (message.omg === "store") {
        try {
          const input = { plugin, ...(typeof message.key === "string" ? { key: message.key } : {}), ...(message.value === undefined ? {} : { value: message.value }), ...(message.remove === true ? { remove: true } : {}) };
          answer({ omg: "result", result: (await client.run("plugin_store", input)).data });
        } catch (cause) {
          answer({ omg: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
        return;
      }
      // One a later OhMyGame answers: refused, so the page doesn't wait for good (docs/compatibility.md).
      if (message.omg !== "call") return answer({ omg: "error", message: `This OhMyGame doesn't answer ${message.omg} from plugin pages; a newer one may` });
      const entry = String(message.entry);
      const input = message.input ?? {};
      setCalls((count) => count + 1);
      // Its progress, for a page that asks: started without waiting, so the job is known at once, then heard each
      // second while it runs.
      let told = "";
      const tell = (job: JobState) => {
        const progress = JSON.stringify(job.progress ?? {});
        if (job.progress && progress !== told) answer({ omg: "progress", progress: job.progress });
        told = progress;
      };
      const options = { page: `${plugin}/${page.page}`, ...(message.progress === true ? { wait: 0, onProgress: tell } : {}) };
      try {
        try {
          answer({ omg: "result", result: await client.run(entry, input, options) });
        } catch (cause) {
          // The person says yes here first: to spending, publishing or their AI, or to what the entry would do.
          if (!(cause instanceof ConfirmRequired)) throw cause;
          const { why, command, detail } = (cause.confirm.data ?? {}) as { why?: "paid" | "public" | "ai"; command?: string; detail?: string };
          const title = why === "paid" ? t("pluginPage.spend", { plugin }) : why === "public" ? t("pluginPage.publish", { plugin }) : why === "ai" ? t("pluginPage.aiTitle", { plugin }) : t("pluginPage.allowTitle", { plugin });
          const description = why === "ai" ? t("pluginPage.aiDescription") : why ? (detail ?? command) : cause.confirm.text;
          if (!(await confirm({ title, description, confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
          answer({ omg: "result", result: await client.run(entry, input, { ...options, yes: true }) });
        }
      } catch (cause) {
        const failure = cause instanceof Error ? cause.message : String(cause);
        // For the browser's console, and `omg plugin shot`, which reports what the page couldn't do.
        console.error(`${plugin} page: ${entry} failed: ${failure}`);
        answer({ omg: "error", message: failure });
      } finally {
        setCalls((count) => count - 1);
      }
    };
    addEventListener("message", listen);
    return () => {
      removeEventListener("message", listen);
      openUrlRef.current?.settle(false);
      endPointerDrag(instance, undefined, undefined, true);
    };
  }, [client, root, page, plugin, confirm, instance, trackPresence]);

  // Register open presence for `omg panels` and active project Skills (and re-register after engine restarts),
  // clearing on unmount and abrupt window close (`pagehide`).
  const shown = page?.page;
  useEffect(() => {
    if (!shown || !trackPresence) return;
    let closedSent = false;
    const register = () => {
      closedSent = false;
      void client.run("panel_state", { plugin, page: shown, instance, opened: true }).catch(() => {});
    };
    const sendClosed = (keepalive: boolean) => {
      if (closedSent) return;
      closedSent = true;
      if (keepalive) {
        void fetch("/v1/call/panel_state?wait=0", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [WEB_HEADER]: "1",
            ...(root ? { [CWD_HEADER]: encodeURIComponent(root) } : {}),
          },
          body: JSON.stringify({ plugin, page: shown, instance, closed: true }),
          keepalive: true,
        }).catch(() => {});
      } else {
        void client.run("panel_state", { plugin, page: shown, instance, closed: true }).catch(() => {});
      }
    };
    const onPageHide = () => sendClosed(true);
    register();
    const stopResync = onResync(register);
    addEventListener("pagehide", onPageHide);
    return () => {
      removeEventListener("pagehide", onPageHide);
      stopResync();
      sendClosed(false);
    };
  }, [client, plugin, root, shown, instance, trackPresence]);

  // The events it asked for, in its project (any, for a page outside one; global plugin events reach both).
  useEffect(
    () =>
      onNewEvents((event) => {
        if (event.type !== "plugin.event") return;
        const { event: type, project, plugin: targetPlugin, data } = event.data as PluginEventData;
        if (targetPlugin && targetPlugin !== plugin) return;
        if (!heard.current.has(type)) return;
        if (root && project && project !== root) return;
        frame.current?.contentWindow?.postMessage({ omg: "event", type, data: root || !project ? data : { ...data, project } }, "*");
      }),
    [plugin, root],
  );

  // The desktop shell's Edit › Undo and Redo (`omg-edit`) while the panel has focus: its own text fields', in the frame.
  useEffect(() => {
    const edit = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (!frame.current || document.activeElement !== frame.current) return;
      event.preventDefault();
      frame.current.contentWindow?.postMessage({ omg: "edit", command }, "*");
    };
    addEventListener("omg-edit", edit);
    return () => removeEventListener("omg-edit", edit);
  }, []);

  if (failed)
    return (
      <Empty
        fill
        tone="error"
        title={t("plugins.panelFailed")}
        description={failed}
        action={<Button onClick={() => setReloads((count) => count + 1)}>{t("pluginPage.reload")}</Button>}
      />
    );
  if (!page) return <Loading />;
  return (
    <>
      <iframe key={`${themeKey} ${page.load}`} ref={frame} className="plugin-panel" title={plugin} data-calls={calls} sandbox="allow-scripts allow-forms" srcDoc={withTokens(page.html, page.base)} />
      {confirmDialog}
      <Dialog
        open={Boolean(openUrlRequest)}
        size="sm"
        onClose={() => openUrlRequest?.settle(false)}
        title={t("pluginPage.openUrlTitle", { plugin })}
        description={openUrlRequest ? t("pluginPage.openUrlDescription", { origin: openUrlRequest.origin }) : undefined}
        footer={
          <>
            {/* Keep Cancel focused so a background plugin message cannot hijack Enter/Space. */}
            <Button autoFocus onClick={() => openUrlRequest?.settle(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (!openUrlRequest) return;
                const { url, settle } = openUrlRequest;
                // Open synchronously inside the user's click so browser popup blockers and the desktop shell honor it.
                window.open(url, "_blank", "noopener,noreferrer");
                settle(true);
              }}
            >
              {t("pluginPage.openUrlConfirm")}
            </Button>
          </>
        }
      >
        {openUrlRequest ? (
          <div className="plugin-open-url-box">
            <code>{openUrlRequest.url}</code>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
