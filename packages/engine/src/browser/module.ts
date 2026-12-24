// The browser the Browser panel shows and agents browse with: one Chrome the engine starts headless, its sign-ins and
// cookies kept in <home>/browser so every project shares them, and one tab for each project. Agents use three entries
// (`browser_open`, `browser_look`, `browser_act`) sharing one observation contract; the Browser panel streams frames
// through `GET /v1/browser-frames` and sends user input via `browser_input`.
import path from "node:path";
import type { Page } from "playwright-core";
import { Type, type Static } from "typebox";
import { defineEntry, type CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { redactSecrets } from "../core/redact.ts";
import { withTimeout } from "../preview/browser.ts";
import { findProject } from "../project/paths.ts";
import { classifyActionError, isPasswordField, observePage, STOP_RULE, UNTRUSTED, type ObservationOptions } from "./observe.ts";
import { addressOf, defaultDownloadFolder, INPUT_MS, LOAD_MS, MAX_DIRECTORY_UPLOAD_FILES, pageIdOf, SharedBrowser, type BrowserState, type Tab } from "./session.ts";

export { addressOf, type BrowserState };

/** Shared flat observation schema reused across `browser_open`, `browser_look`, and `browser_act`. */
const OBSERVATION_PROPS = {
  snapshot: Type.Optional(
    Type.Union([Type.Literal("full"), Type.Literal("compact"), Type.Literal("none")], {
      description: 'Page accessibility snapshot detail: "full" (default), "compact" (less noise), or "none" (skip ARIA for pure screenshot/display calls)',
    }),
  ),
  screenshot: Type.Optional(Type.Boolean({ description: "Also capture a screenshot (returned as a file path, and inline image in MCP)" })),
  saveAs: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "Save the screenshot to this project-relative path (implies screenshot: true; .png keeps PNG, else JPEG)" })),
  maxWidth: Type.Optional(Type.Integer({ minimum: 120, maximum: 3840, description: "Maximum output screenshot width in pixels (aspect ratio preserved; default 1280 for JPEG)" })),
  clip: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'Crop region: "video" for the main visible <video>, or "x,y,width,height" in CSS pixels' })),
  ready: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("dom")], {
      description: 'Readiness wait: "auto" (default; briefly waits if an SPA renders empty) or "dom" (return right after DOMContentLoaded)',
    }),
  ),
};

const UPLOAD_ITEM_SCHEMA = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 1000 }),
  name: Type.String({ minLength: 1, maxLength: 300 }),
  relativePath: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
  mimeType: Type.Optional(Type.String({ maxLength: 200 })),
});

const INPUT_ITEM_PROPS = {
  type: Type.Union(["click", "down", "up", "move", "wheel", "key", "text", "resize", "back", "forward", "reload", "upload", "cancelChooser"].map((each) => Type.Literal(each))),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
  button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
  clicks: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  dx: Type.Optional(Type.Number()),
  dy: Type.Optional(Type.Number()),
  key: Type.Optional(Type.String({ maxLength: 60 })),
  text: Type.Optional(Type.String({ maxLength: 10_000 })),
  width: Type.Optional(Type.Integer({ minimum: 200, maximum: 3840 })),
  height: Type.Optional(Type.Integer({ minimum: 150, maximum: 2160 })),
  chooserId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  pageId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  uploads: Type.Optional(Type.Array(UPLOAD_ITEM_SCHEMA, { minItems: 1, maxItems: MAX_DIRECTORY_UPLOAD_FILES })),
};
const INPUT_ITEM_SCHEMA = Type.Object(INPUT_ITEM_PROPS);
type InputItem = Static<typeof INPUT_ITEM_SCHEMA>;

/** The project a call is about: each has its own tab, which its Browser panel shows. */
async function projectOf(call: CallContext): Promise<string> {
  const project = call.cwd ? await findProject(call.cwd) : undefined;
  if (!project) throw new EngineError("invalid_input", "The browser opens a project's tab: run it in a project.");
  return project;
}

function assertIfPage(tab: Tab, expected: string | undefined): void {
  if (!expected) return;
  const actual = pageIdOf(tab);
  if (actual !== expected) {
    throw new EngineError(
      "conflict",
      `Expected page ${expected}, but the tab is now on ${actual} (${redactSecrets(tab.pages.at(-1)?.url() ?? "")}). Call browser_look to refresh before acting.`,
    );
  }
}

function pickObservation(input: ObservationOptions): ObservationOptions {
  return {
    ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
    ...(input.screenshot !== undefined ? { screenshot: input.screenshot } : {}),
    ...(input.saveAs !== undefined ? { saveAs: input.saveAs } : {}),
    ...(input.maxWidth !== undefined ? { maxWidth: input.maxWidth } : {}),
    ...(input.clip !== undefined ? { clip: input.clip } : {}),
    ...(input.ready !== undefined ? { ready: input.ready } : {}),
    ...(input.frames !== undefined ? { frames: input.frames } : {}),
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
  };
}

export function browserModule(): EngineModule {
  return ({ home, catalog, config, publish, route, activity, onRelease }) => {
    const browser = new SharedBrowser(home, (project, state) => publish("browser.changed", { project, ...state }));
    config.onChange((key) => {
      if (key === "network.proxy" || key === "network.bypass") void browser.close();
    });
    onRelease(async (root) => {
      await browser.closeTab(root);
      return undefined;
    });
    const keepUp = setInterval(() => browser.watched && activity(), 30_000);
    keepUp.unref();
    route("browser-frames", async (url, response) => {
      const project = await findProject(url.searchParams.get("project") ?? "");
      if (!project) throw new EngineError("not_found", "Give a project's folder: each project has its own tab.");
      const attached = await browser.watch(project, response);
      if (!attached) throw new EngineError("not_found", "No browser tab is open for this project.");
    });

    const ref = (page: Page, value: string | undefined) => {
      if (!value) throw new EngineError("invalid_input", "Give the ref of the element, such as e12, from the latest snapshot.");
      return page.getByRef(value);
    };

    const runInputEvent = async (project: string, tab: Tab, item: InputItem): Promise<string> => {
      if (item.type === "resize") {
        if (!item.width || !item.height) throw new EngineError("invalid_input", "resize needs width and height.");
        await withTimeout(browser.resize(project, tab, item.width, item.height, false), INPUT_MS, "browser resize").catch((cause: unknown) => {
          throw new EngineError("unavailable", cause instanceof Error ? cause.message : String(cause));
        });
        return `The page shows at ${item.width}×${item.height}.`;
      }
      if (item.type === "upload") {
        if (!item.chooserId || !item.pageId || !item.uploads?.length) {
          throw new EngineError("invalid_input", "upload requires chooserId, pageId, and at least one staged upload.");
        }
        return browser.fulfillFileChooser(project, tab, { chooserId: item.chooserId, pageId: item.pageId, uploads: item.uploads });
      }
      if (item.type === "cancelChooser") {
        const cancelled = browser.cancelFileChooser(project, tab, item.chooserId);
        return cancelled ? "Cancelled file selection." : "No file picker was open.";
      }
      const page = browser.page(tab);
      const x = item.x ?? 0;
      const y = item.y ?? 0;
      const button = item.button ?? "left";
      const timeoutMs = item.type === "back" || item.type === "forward" || item.type === "reload" ? LOAD_MS : INPUT_MS;
      const act = async () => {
        if (item.type === "click") await page.mouse.click(x, y, { button, clickCount: item.clicks ?? 1 });
        else if (item.type === "down") await page.mouse.move(x, y).then(() => page.mouse.down({ button, clickCount: item.clicks ?? 1 }));
        else if (item.type === "up") await page.mouse.move(x, y).then(() => page.mouse.up({ button, clickCount: item.clicks ?? 1 }));
        else if (item.type === "move") await page.mouse.move(x, y);
        else if (item.type === "wheel") await page.mouse.move(x, y).then(() => page.mouse.wheel(item.dx ?? 0, item.dy ?? 0));
        else if (item.type === "key") await page.keyboard.press(item.key ?? "Enter");
        else if (item.type === "text") await page.keyboard.insertText(item.text ?? "");
        else if (item.type === "back") await browser.back(tab);
        else if (item.type === "forward") await page.goForward({ timeout: LOAD_MS });
        else if (item.type === "reload") await page.reload({ timeout: LOAD_MS });
        else throw new EngineError("invalid_input", `Unknown browser input type: ${String(item.type)}`);
      };
      await withTimeout(act(), timeoutMs, `browser ${item.type}`).catch((cause: unknown) => {
        if (cause instanceof EngineError) throw cause;
        throw new EngineError("unavailable", cause instanceof Error ? cause.message.split("\n")[0]! : String(cause));
      });
      return "Done.";
    };

    catalog.register(
      defineEntry({
        name: "browser_open",
        command: ["browser", "open"],
        summary: "Open a web page in the project's browser tab, with optional screenshot and panel reveal",
        description: `Opens a URL in the project's shared browser tab (persistent sign-ins across projects). Pass screenshot: true or saveAs to capture in one call; pass snapshot: "none" when you only need a screenshot or want to show a page to the person (with show: true). Use omg search for general web research. ${STOP_RULE}`,
        risk: "write",
        scope: "project",
        positional: ["url"],
        input: Type.Object({
          url: Type.String({ minLength: 1, maxLength: 4000, description: "A web address (or words to search for)" }),
          width: Type.Optional(Type.Integer({ minimum: 200, maximum: 3840, description: "Viewport width in CSS pixels (pass together with height)" })),
          height: Type.Optional(Type.Integer({ minimum: 150, maximum: 2160, description: "Viewport height in CSS pixels (pass together with width)" })),
          show: Type.Optional(Type.Boolean({ description: "Bring the Browser panel to the front so the person sees the page immediately" })),
          ...OBSERVATION_PROPS,
        }),
        async run(input, call) {
          if ((input.width !== undefined) !== (input.height !== undefined)) {
            throw new EngineError("invalid_input", "Pass both width and height together when setting the viewport size.");
          }
          const target = addressOf(input.url);
          const project = await projectOf(call);
          return browser.enqueue(project, async () => {
            if (call.signal.aborted) throw new EngineError("cancelled", "Browser navigation cancelled.");
            const tab = (await browser.tab(project))!;
            const page = browser.page(tab);
            if (input.width && input.height) {
              // Pin viewport when an agent sets it explicitly so BrowserPanel mount does not overwrite it.
              await browser.resize(project, tab, input.width, input.height, Boolean(call.chat));
            }
            let httpStatus: number | undefined;
            tab.dialogs.length = 0;
            tab.errors.length = 0;
            try {
              const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
              httpStatus = response?.status();
              tab.lastNav = { requestedUrl: target, status: "committed", ...(httpStatus ? { httpStatus } : {}), url: page.url() };
            } catch (cause) {
              const reason = cause instanceof Error ? cause.message.split("\n")[0]! : String(cause);
              const current = page.url();
              tab.lastNav = { requestedUrl: target, status: "failed", url: current, error: reason };
              const still = current && current !== "about:blank" ? ` The tab is still showing ${redactSecrets(current)}.` : "";
              throw new EngineError("unavailable", `Couldn't open ${redactSecrets(input.url)}: ${reason}.${still}`);
            }
            if (input.show) browser.tell(project, true);
            return observePage(project, tab, browser.page(tab), pickObservation(input), { signal: call.signal, jobId: call.jobId });
          });
        },
      }),
      defineEntry({
        name: "browser_look",
        command: ["browser", "look"],
        summary: "Observe the project's browser tab: snapshot, screenshot, clip, or multi-frame sample",
        description: `Reads the current tab as an accessibility snapshot and/or captures bounded screenshots (with optional saveAs, maxWidth, clip="video" or "x,y,w,h", and multi-frame sampling via frames + intervalMs). Pass snapshot: "none" when you only need visual output. ${UNTRUSTED}`,
        risk: "write",
        scope: "project",
        input: Type.Object({
          ifPage: Type.Optional(Type.String({ minLength: 1, maxLength: 32, description: "Only observe if the tab is still on this pageId (e.g. p3); fails with conflict if navigated away" })),
          frames: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "Capture up to 12 frames into a contact sheet + individual images (implies screenshot: true)" })),
          intervalMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 5000, description: "Delay between frames in ms when frames > 1 (default 500; total span <= 30s)" })),
          ...OBSERVATION_PROPS,
        }),
        async run(input, call) {
          const project = await projectOf(call);
          return browser.enqueue(project, async () => {
            const tab = (await browser.tab(project))!;
            assertIfPage(tab, input.ifPage);
            return observePage(project, tab, browser.page(tab), pickObservation(input), { signal: call.signal, jobId: call.jobId });
          });
        },
      }),
      defineEntry({
        name: "browser_act",
        command: ["browser", "act"],
        summary: "Click, type, press a key, select, hover, scroll, or navigate in the project's browser tab",
        description: `Acts on an element by its ref from the latest snapshot, then returns a fresh observation (with optional screenshot / saveAs / snapshot mode). Never types into password fields. ${STOP_RULE}`,
        risk: "write",
        scope: "project",
        positional: ["action", "ref"],
        input: Type.Object({
          action: Type.Union(["click", "type", "press", "select", "hover", "scroll", "back", "forward", "reload"].map((each) => Type.Literal(each)), { description: "What to do" }),
          ref: Type.Optional(Type.String({ maxLength: 40, description: "Element ref (e.g. e12): required by click, type, select, hover; optional scrollable container for scroll" })),
          text: Type.Optional(Type.String({ maxLength: 10_000, description: "Text to type (required by type), or option label/value to pick (required by select)" })),
          submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
          key: Type.Optional(Type.String({ maxLength: 40, description: "Key for press (required by press), such as Enter, Escape, ArrowDown, or Control+A" })),
          direction: Type.Optional(Type.Union([Type.Literal("down"), Type.Literal("up")], { description: "Scroll direction; down by default" })),
          ifPage: Type.Optional(Type.String({ minLength: 1, maxLength: 32, description: "Only act if the tab is still on this pageId (e.g. p3)" })),
          ...OBSERVATION_PROPS,
        }),
        async run(input, call) {
          if (input.action === "press" && !input.key?.trim()) throw new EngineError("invalid_input", 'action "press" requires a non-empty key (e.g. "Enter", "Escape").');
          if (input.action === "type" && input.text === undefined) throw new EngineError("invalid_input", 'action "type" requires text.');
          if (input.action === "select" && !input.text?.trim()) throw new EngineError("invalid_input", 'action "select" requires text naming the option to pick.');
          const project = await projectOf(call);
          return browser.enqueue(project, async () => {
            if (call.signal.aborted) throw new EngineError("cancelled", "Browser action cancelled.");
            const tab = (await browser.tab(project))!;
            assertIfPage(tab, input.ifPage);
            const page = browser.page(tab);

            const canDownload = input.action === "click" || input.action === "press" || (input.action === "type" && Boolean(input.submit));
            // Inside a chat (sandboxed agents such as Codex), save triggered downloads inside the project so the agent can read them.
            const downloadFolder = call.chat ? path.join(project, ".ohmygame", "browser", "downloads") : defaultDownloadFolder();
            const waiter = canDownload ? { folder: downloadFolder, captured: [] as Promise<string | undefined>[] } : undefined;
            if (waiter) tab.downloadWaiter = waiter;

            let navNote: string | undefined;
            try {
              if (input.action === "click") {
                await ref(page, input.ref).click({ timeout: LOAD_MS });
              } else if (input.action === "hover") {
                await ref(page, input.ref).hover({ timeout: LOAD_MS });
              } else if (input.action === "type") {
                const target = ref(page, input.ref);
                if (await isPasswordField(target)) {
                  throw new EngineError("invalid_input", "Refusing to type into a password field. Ask the person to enter credentials directly in the Browser panel.");
                }
                await target.fill(input.text!, { timeout: LOAD_MS });
                if (input.submit) await target.press("Enter", { timeout: LOAD_MS });
              } else if (input.action === "select") {
                await ref(page, input.ref).selectOption(input.text!, { timeout: LOAD_MS });
              } else if (input.action === "press") {
                await withTimeout(page.keyboard.press(input.key!), LOAD_MS, "browser press");
              } else if (input.action === "scroll") {
                const delta = (input.direction === "up" ? -1 : 1) * Math.round((page.viewportSize()?.height ?? 800) * 0.8);
                if (input.ref) {
                  const box = await ref(page, input.ref).boundingBox({ timeout: LOAD_MS });
                  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                } else {
                  const vp = page.viewportSize() ?? tab.viewport;
                  await page.mouse.move(Math.round(vp.width / 2), Math.round(vp.height / 2));
                }
                await withTimeout(page.mouse.wheel(0, delta), LOAD_MS, "browser scroll");
              } else if (input.action === "back") {
                await browser.back(tab);
              } else if (input.action === "forward") {
                const went = await page.goForward({ timeout: LOAD_MS });
                if (!went) navNote = "No forward history entry.";
              } else {
                await page.reload({ timeout: LOAD_MS });
              }
            } catch (cause) {
              if (waiter && tab.downloadWaiter === waiter) tab.downloadWaiter = undefined;
              if (cause instanceof EngineError) throw cause;
              throw new EngineError("failed", classifyActionError(input.action, input.ref, cause));
            }

            let downloadLines = "";
            if (waiter) {
              // Give clicks/submits a brief window to emit a download event before detaching the waiter.
              if (!waiter.captured.length && (input.action === "click" || input.submit)) {
                await new Promise((resolve) => setTimeout(resolve, 250));
              }
              if (tab.downloadWaiter === waiter) tab.downloadWaiter = undefined;
              if (waiter.captured.length) {
                const saved = await Promise.all(waiter.captured);
                const lines = saved.map((file) => (file ? `Downloaded to ${file}` : "A download started but failed."));
                downloadLines = `${lines.join("\n")}\n\n`;
              }
            }

            const read = await observePage(project, tab, browser.page(tab), pickObservation(input), { signal: call.signal, jobId: call.jobId, navNote });
            return { ...read, text: downloadLines + read.text };
          });
        },
      }),
      defineEntry({
        name: "browser_state",
        command: ["browser", "state"],
        summary: "Where the project's browser tab is",
        description: "Whether the project has a tab and its page. `browser.changed` says when this changes.",
        risk: "read",
        scope: "project",
        agents: false,
        input: Type.Object({}),
        async run(_input, call) {
          const state = await browser.state(await projectOf(call));
          return { text: state.open ? `${state.title ? `${state.title}\n` : ""}${state.url}` : "No page is open.", data: state };
        },
      }),
      defineEntry({
        name: "browser_input",
        command: ["browser", "input"],
        summary: "Send the person's click, scroll, keys, text, or panel resize to the project's browser tab",
        description: "What the Browser panel sends as the person uses the page shown in it: coordinates are the page's CSS pixels. Accepts a single input or a coalesced batch.",
        risk: "write",
        scope: "project",
        agents: false,
        input: Type.Object({
          ...INPUT_ITEM_PROPS,
          type: Type.Optional(INPUT_ITEM_PROPS.type),
          batch: Type.Optional(Type.Array(INPUT_ITEM_SCHEMA, { minItems: 1, maxItems: 32 })),
        }),
        async run(input, call) {
          const project = await projectOf(call);
          const items = input.batch ?? (input.type ? [input as InputItem] : undefined);
          if (!items?.length) throw new EngineError("invalid_input", "Provide an input type or a non-empty batch.");
          const tab = await browser.tab(project, false);
          if (!tab) {
            if (items.some((item) => item.type === "upload")) {
              throw new EngineError("conflict", "No browser tab is open for file upload.");
            }
            return { text: "No page is open." };
          }
          let last = "Done.";
          for (const item of items) {
            if (call.signal.aborted) throw new EngineError("cancelled", "Browser input cancelled.");
            last = await runInputEvent(project, tab, item);
          }
          return { text: last };
        },
      }),
      defineEntry({
        name: "browser_clear",
        command: ["browser", "clear"],
        summary: "Forget the browser's sign-ins and cookies",
        description: "Closes the browser every project's tab shares and deletes its profile. Sites will ask to sign in again.",
        risk: "write",
        scope: "global",
        agents: false,
        input: Type.Object({}),
        async preview() {
          return { text: "Close the shared browser and delete all saved sign-ins and cookies? Every project shares this browser; sites will ask you to sign in again." };
        },
        async run() {
          await browser.clear();
          return { text: "Cleared the browser's sign-ins and cookies." };
        },
      }),
    );
    return {
      stop: async () => {
        clearInterval(keepUp);
        await browser.close();
      },
    };
  };
}
