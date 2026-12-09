// A plugin's page, wherever it shows (a panel, a whole page, a Settings section, a Home card): its HTML in a sandboxed frame with no origin of its own, so it can't reach the engine, the
// page or its cookies. It asks for things with postMessage: `{ omg: "call", id, entry, input }` runs one of this
// plugin's own entries, or one its manifest "uses", in the project and answers `{ omg: "result", id, result }` or
// `{ omg: "error", id, message }`. As with host.call, a used entry may change only the project, and the person says
// yes here first to anything that spends, publishes or asks before it runs. With `progress: true` the page also gets
// `{ omg: "progress", id, progress: { message, fraction } }` while it runs. A project's page reads its files with
// `{ omg: "file", id, path }`, answered `{ omg: "result", id, result: { type, bytes } }`: no more than its entries
// may (host.project), up to 20 MB, and never the project's chats.
// The page loads its own files (scripts, styles, pictures, wasm) by relative address: the `<base>` that goes in first
// points at its folder in the plugin. `{ omg: "store", id, key?, value?, remove? }` reads or keeps values in the
// plugin's store (`plugin_store`), answered with its data. `{ omg: "state", summary?, state? }` says what the page shows
// now, for agents (`panels`); it is taken back when the page goes. `{ omg: "subscribe", events }` with some of
// PLUGIN_EVENTS sends the page `{ omg: "event", type, data }` for each in its project (every project, for a page outside
// one), with its files relative to the project.
// A used entry that has the person's agent answer or work (`ai`: ai_answer, chat_send) asks once whether the plugin
// may use their AI, and is remembered (`plugin_ai`). The page's chats are its own: `chat_start` and `chats` get its
// `panel`, so the project's list leaves them out.
// Edit › Undo and Redo in the desktop shell reach a focused frame as `{ omg: "edit", command }`, which the script that
// goes in with the tokens carries out in it.
// The page's colours, fonts and radii go in as the same CSS variables, so a panel can look like the rest, and the language as `<html lang>`. A page that
// links OhMyGame's page stylesheet or components, at the addresses OhMyGame's pages use, gets them inlined here.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { type ChatFinishedEvent, type JobFinishedEvent, type JobState, PLUGIN_EVENTS, type PluginEvent } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { fileUrl, onNewEvents } from "../engine.ts";
import { within } from "../paths.ts";
import { language, t } from "../i18n.ts";
import { Empty, Loading, useConfirm } from "../ui/index.ts";

const TOKENS = [
  "--color-app",
  "--color-surface",
  "--color-surface-raised",
  "--color-fill",
  "--color-hover",
  "--color-selected",
  "--color-border",
  "--color-border-strong",
  "--color-text",
  "--color-text-secondary",
  "--color-text-tertiary",
  "--color-ink",
  "--color-on-ink",
  "--color-accent",
  "--color-focus",
  "--color-success",
  "--color-danger",
  "--font-sans",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
];

/** The page's tokens as a stylesheet for the frame, as they are now (light or dark), its appearance for the kit's own, and the language (`<html lang>`) for its words. */
function tokens(): string {
  const style = getComputedStyle(document.documentElement);
  const values = TOKENS.map((name) => `${name}:${style.getPropertyValue(name).trim()};`).join("");
  const appearance = document.documentElement.dataset.appearance === "dark" ? "dark" : "light";
  return `<script>document.documentElement.dataset.appearance="${appearance}";document.documentElement.lang="${language()}";addEventListener("message",function(e){var d=e.data;if(e.source===parent&&d&&d.omg==="edit"&&(d.command==="undo"||d.command==="redo"))document.execCommand(d.command)})</script><style>:root{${values}color-scheme:${appearance}}</style>`;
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

/** An event for a page in the project at `root` (any project, without one) as the page gets it, or undefined when it isn't the page's. */
function eventFor(root: string | undefined, type: PluginEvent, data: unknown): Record<string, unknown> | undefined {
  const inRoot = (folder: string | undefined) => !root || (folder !== undefined && (folder === root || within(root, folder) !== undefined));
  if (type === "chat.finished") {
    const chat = data as ChatFinishedEvent;
    return inRoot(chat.project) ? { chat: chat.chat, ...(root ? {} : { project: chat.project }) } : undefined;
  }
  const job = data as JobFinishedEvent;
  // A job in no project (a page keeping a value) is no project's event.
  if (!job.cwd || !inRoot(job.cwd)) return undefined;
  const files = (job.files ?? []).map((file) => (root ? within(root, file) : file)).filter((file) => file !== undefined);
  return { entry: job.entry, status: job.status, ...(job.subject ? { subject: job.subject } : {}), files, ...(root ? {} : { project: job.cwd }) };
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
export function PluginPanel({ client, root, plugin, page: pageId }: { client: EngineClient; root?: string; plugin: string; page?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  // `load` counts the times it was read: each goes in a new frame, even with the same HTML (its scripts may differ).
  const [page, setPage] = useState<{ html: string; base: string; page: string; entries: string[]; uses?: string[]; load: number }>();
  // The page loaded now, which answers go to.
  const loaded = useRef(page);
  loaded.current = page;
  // This frame, for what it says it shows: the same page open twice says what each shows.
  const [instance] = useState(() => crypto.randomUUID());
  // The events the page asked for (`subscribe`).
  const heard = useRef(new Set<PluginEvent>());
  const [confirm, confirmDialog] = useConfirm();
  const [failed, setFailed] = useState<string>();
  const [appearance, setAppearance] = useState(document.documentElement.dataset.appearance);
  // Calls the page is waiting on, marked on the frame: `omg plugin shot` waits for none before it takes the picture.
  const [calls, setCalls] = useState(0);
  // A plugin linked with `omg plugin dev` loaded again: its page is read anew.
  const [reloads, setReloads] = useState(0);
  useEffect(() => onNewEvents((event) => event.type === "plugin.changed" && (event.data as { name?: string }).name === plugin && setReloads((count) => count + 1)), [plugin]);

  useEffect(() => {
    setFailed(undefined);
    client
      .run("plugin_ui", { plugin, ...(pageId ? { page: pageId } : {}) })
      .then(async (result) => {
        const data = result.data as { html: string; base: string; page: string; entries: string[]; uses?: string[] };
        return { ...data, html: await withKit(data.html) };
      })
      .then((loaded) => {
        // A page loaded anew asks again for the events it wants.
        heard.current = new Set();
        setPage((last) => ({ ...loaded, load: (last?.load ?? 0) + 1 }));
      }, (cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)));
  }, [client, plugin, pageId, reloads]);

  // Light or dark changed: the frame starts again with the new colours.
  useEffect(() => {
    const observer = new MutationObserver(() => setAppearance(document.documentElement.dataset.appearance));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!page) return;
    const listen = async (event: MessageEvent) => {
      const window = frame.current?.contentWindow;
      const message = event.data as { omg?: string; id?: unknown; entry?: unknown; input?: unknown; path?: unknown; progress?: unknown; key?: unknown; value?: unknown; remove?: unknown; summary?: unknown; state?: unknown; events?: unknown };
      if (!window || event.source !== window || typeof message?.omg !== "string") return;
      // Said, not asked: nothing to answer.
      if (message.omg === "state") {
        const said = { ...(typeof message.summary === "string" ? { summary: message.summary } : {}), ...(message.state === undefined ? {} : { state: message.state }) };
        client.run("panel_state", { plugin, page: page.page, instance, ...said }).catch((cause: unknown) => console.error(`${plugin} page: state failed: ${cause instanceof Error ? cause.message : String(cause)}`));
        return;
      }
      if (message.omg === "subscribe") {
        heard.current = new Set(Array.isArray(message.events) ? message.events.filter(isPluginEvent) : []);
        return;
      }
      if (message.id === undefined) return;
      // Not to the page loaded after it (a plugin in development saved), whose requests have the same ids again; but
      // still when this listener was replaced while it worked (the panel drawn again), or the page would wait for good.
      const answer = (body: Record<string, unknown>, transfer: Transferable[] = []) => loaded.current === page && window.postMessage({ ...body, id: message.id }, "*", transfer);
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
      // One a later OhMyGame answers: refused, so the page doesn't wait for good (docs/compatibility.zh-CN.md).
      if (message.omg !== "call") return answer({ omg: "error", message: `This OhMyGame doesn't answer ${message.omg} from plugin pages; a newer one may` });
      const entry = message.entry;
      const used = typeof entry === "string" && (page.uses ?? []).includes(entry);
      if (typeof entry !== "string" || (!page.entries.includes(entry) && !used)) {
        const refused = `The ${plugin} page can only call ${plugin}'s own entries and those its manifest uses`;
        console.error(`${plugin} page: ${String(entry)} failed: ${refused}`);
        return answer({ omg: "error", message: refused });
      }
      const given = message.input ?? {};
      // Its own chats, which only it lists.
      const input = (entry === "chat_start" || entry === "chats") && typeof given === "object" && !Array.isArray(given) ? { ...given, panel: `${plugin}/${page.page}` } : given;
      setCalls((count) => count + 1);
      // Its progress, for a page that asks: started without waiting, so the job is known at once, then heard each
      // second while it runs.
      let told = "";
      const tell = (job: JobState) => {
        const progress = JSON.stringify(job.progress ?? {});
        if (job.progress && progress !== told) answer({ omg: "progress", progress: job.progress });
        told = progress;
      };
      const watch = message.progress === true ? { wait: 0, onProgress: tell } : {};
      try {
        if (used) {
          const descriptor = (await client.catalog()).entries.find((each) => each.name === entry);
          if (!descriptor) throw new Error(`There is no entry ${entry} in this engine`);
          if (descriptor.risk === "write" && descriptor.scope !== "project") throw new Error(`${entry} changes things outside a project; a plugin may only change the project it runs in`);
          if (descriptor.risk === "paid" || descriptor.risk === "public") {
            const title = t(descriptor.risk === "paid" ? "pluginPage.spend" : "pluginPage.publish", { plugin });
            if (!(await confirm({ title, description: `omg ${descriptor.command.join(" ")}`, confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
          }
          // Asked each time: the person may have taken it back on the plugin's page since.
          if (descriptor.ai && !((await client.run("plugin_ai", { plugin })).data as { allowed: boolean }).allowed) {
            if (!(await confirm({ title: t("pluginPage.aiTitle", { plugin }), description: t("pluginPage.aiDescription"), confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
            await client.run("plugin_ai", { plugin, allow: true });
          }
        }
        try {
          answer({ omg: "result", result: await client.run(entry, input, watch) });
        } catch (cause) {
          // It asks first (installing does): the person reads what it would do and says yes here.
          if (!(cause instanceof ConfirmRequired)) throw cause;
          if (!(await confirm({ title: t("pluginPage.allowTitle", { plugin }), description: cause.confirm.text, confirmLabel: t("pluginPage.allow") }))) throw new Error("The person said no");
          answer({ omg: "result", result: await client.run(entry, input, { yes: true, ...watch }) });
        }
      } catch (cause) {
        const failure = cause instanceof Error ? cause.message : String(cause);
        // For the browser's console, and `omg plugin shot`, which reports what the page couldn't do.
        console.error(`${plugin} page: ${String(entry)} failed: ${failure}`);
        answer({ omg: "error", message: failure });
      } finally {
        setCalls((count) => count - 1);
      }
    };
    addEventListener("message", listen);
    return () => {
      removeEventListener("message", listen);
    };
  }, [client, root, page, plugin, confirm, instance]);

  // What it showed is taken back when the page goes, or another page of the plugin takes its place.
  const shown = page?.page;
  useEffect(() => {
    if (!shown) return;
    return () => void client.run("panel_state", { plugin, page: shown, instance, closed: true }).catch(() => {});
  }, [client, plugin, shown, instance]);

  // The events it asked for; of jobs, those of entries that change something, as plugins' "on" hear them.
  useEffect(() => {
    let reads: Promise<Set<string>> | undefined;
    return onNewEvents((event) => {
      const type = event.type;
      if (!isPluginEvent(type) || !heard.current.has(type)) return;
      const data = eventFor(root, type, event.data);
      if (!data) return;
      const send = () => frame.current?.contentWindow?.postMessage({ omg: "event", type, data }, "*");
      if (type !== "job.finished") return send();
      reads ??= client.catalog().then(
        (catalog) => new Set(catalog.entries.filter((entry) => entry.risk === "read").map((entry) => entry.name)),
        () => new Set<string>(),
      );
      void reads.then((names) => !names.has(data.entry as string) && send());
    });
  }, [client, root]);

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

  if (failed) return <Empty fill tone="error" title={t("plugins.panelFailed")} description={failed} />;
  if (!page) return <Loading />;
  return (
    <>
      <iframe key={`${appearance} ${page.load}`} ref={frame} className="plugin-panel" title={plugin} data-calls={calls} sandbox="allow-scripts allow-forms" srcDoc={withTokens(page.html, page.base)} />
      {confirmDialog}
    </>
  );
}
