// `omg plugin shot`: a picture of one of a plugin's pages as people see it, drawn by the web UI in a headless browser
// with OhMyGame's components, colours and fonts, so whoever writes the page (often an agent) can look at it. Signed
// in to the web UI the way `omg open` is, with a one-time code; the page's calls run as they would in its panel (in
// the project the call came from). What the page couldn't do (errors, failed calls) comes back with the pictures.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { Type } from "typebox";
import type { EntryCatalog } from "../core/catalog.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { launchBrowser } from "../preview/browser.ts";
import { findProject } from "../project/paths.ts";
import type { WebAccess } from "../core/web.ts";

/** Longest a page may take to load and finish the calls it makes on its own. */
const SETTLE_MS = 15_000;
/** No calls for this long counts as settled; a page that polls never stops for good. */
const QUIET_MS = 600;

/** Waits until the page's frame is loaded in `appearance` and has had no calls out for a moment. */
async function settled(page: Page, signal: AbortSignal, appearance: "light" | "dark"): Promise<void> {
  const frame = page.locator("iframe.plugin-panel");
  await frame.waitFor({ timeout: SETTLE_MS }).catch(async () => {
    const shown = (await page.locator(".plugin-shot-page").innerText().catch(() => "")).trim();
    throw new EngineError("failed", shown ? `The page didn't open: ${shown.replace(/\s+/g, " ")}` : "The page didn't open in time.");
  });
  const iframe = page.frameLocator("iframe.plugin-panel");
  await iframe.locator(`html[data-appearance="${appearance}"]`).waitFor({ state: "attached", timeout: SETTLE_MS });
  await iframe.locator("body").waitFor({ timeout: SETTLE_MS });
  const until = Date.now() + SETTLE_MS;
  let quietSince = Date.now();
  while (Date.now() < until && !signal.aborted) {
    await page.waitForTimeout(100);
    if ((await frame.getAttribute("data-calls")) !== "0") quietSince = Date.now();
    else if (Date.now() - quietSince >= QUIET_MS) break;
  }
  // Fonts, visible remote images inside the plugin iframe, and the components' first paint.
  await page.evaluate("document.fonts.ready");
  const imageUntil = Math.min(until, Date.now() + 5_000);
  while (Date.now() < imageUntil && !signal.aborted) {
    const pending = await iframe
      .locator("img")
      .evaluateAll((images) => images.filter((image) => {
        const el = image as unknown as { complete?: boolean; offsetParent?: unknown };
        return !el.complete && Boolean(el.offsetParent);
      }).length)
      .catch(() => 0);
    if (!pending) break;
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(200);
}

export function pluginShotEntry(catalog: EntryCatalog, web: WebAccess, engineUrl: () => string): Entry {
  return defineEntry({
    name: "plugin_shot",
    command: ["plugin", "shot"],
    summary: "Take a picture of a plugin's page as OhMyGame shows it",
    description:
      "Draws the page in a headless browser with OhMyGame's page components, colours and fonts, light and dark, and saves PNGs to look at: in the project's .ohmygame/shots when run in a project (its calls then run in the project, as in its panel), else in the engine's shots folder. Also says what went wrong on the page: script errors and calls that failed. Its first page when --page is left out.",
    risk: "read",
    scope: "global",
    positional: ["plugin"],
    input: Type.Object({
      plugin: Type.String({ minLength: 1 }),
      page: Type.Optional(Type.String({ minLength: 1, description: "The page's id" })),
      appearance: Type.Union([Type.Literal("both"), Type.Literal("light"), Type.Literal("dark")], { default: "both" }),
      width: Type.Optional(Type.Integer({ minimum: 240, maximum: 2000, description: "In CSS pixels; defaults to 1040 for sidebar, 720 for settings, and 480 otherwise" })),
      height: Type.Optional(Type.Integer({ minimum: 240, maximum: 2000, description: "In CSS pixels; defaults to 240 for home, 420 for settings, and 720 otherwise" })),
      language: Type.Union([Type.Literal("en"), Type.Literal("zh-CN")], { default: "en", description: "The UI language the page is given as <html lang>" }),
      out: Type.Optional(Type.String({ minLength: 1, description: "The folder to save the pictures in" })),
    }),
    async run(input, context) {
      const ui = catalog.get("plugin_ui");
      if (!ui) throw new EngineError("unavailable", "Plugins aren't loaded in this engine.");
      const { page: pageId, place } = (await ui.run({ plugin: input.plugin, ...(input.page ? { page: input.page } : {}) }, context)).data as { page: string; place?: string };
      const project = context.cwd ? await findProject(context.cwd).catch(() => undefined) : undefined;
      const pageRoot = place === "project" ? project : undefined;
      const out = input.out ? path.resolve(context.cwd ?? context.home, input.out) : project ? path.join(project, ".ohmygame", "shots") : path.join(context.home, "shots");
      await mkdir(out, { recursive: true });

      const width = input.width ?? (place === "sidebar" ? 1040 : place === "settings" ? 720 : 480);
      const height = input.height ?? (place === "home" ? 240 : place === "settings" ? 420 : 720);
      context.progress("Starting the browser");
      const browser = await launchBrowser();
      const close = () => void browser.close().catch(() => {});
      context.signal.addEventListener("abort", close, { once: true });
      try {
        const appearances = input.appearance === "both" ? (["light", "dark"] as const) : [input.appearance];
        const view = await browser.newPage({ viewport: { width, height }, locale: input.language, colorScheme: appearances[0] });
        const problems: string[] = [];
        view.on("pageerror", (error) => problems.push(`Script error: ${error.message}`));
        view.on("console", (message) => message.type() === "error" && problems.push(message.text()));
        // Route straight from ephemeral /login to /shot/plugin/... so Home never runs or syncs ui.json into localStorage.
        const shotPath = `/shot/plugin/${encodeURIComponent(input.plugin)}/${encodeURIComponent(pageId)}`;
        const target = `${shotPath}${pageRoot ? `?${new URLSearchParams({ root: pageRoot })}` : ""}`;
        context.progress("Opening the page");
        await view.goto(`${engineUrl()}/login?${new URLSearchParams([["then", target]])}#${web.newCode({ ephemeral: true })}`);
        await view.waitForURL((url) => url.pathname === shotPath, { timeout: SETTLE_MS });
        const files: string[] = [];
        for (const appearance of appearances) {
          if (appearance !== appearances[0]) {
            await view.emulateMedia({ colorScheme: appearance });
            await view.waitForSelector(`html[data-appearance="${appearance}"]`);
          }
          await settled(view, context.signal, appearance);
          if (!files.length && (await view.frameLocator("iframe.plugin-panel").locator("select:visible").count().catch(() => 0)) > 0) {
            problems.push("Native <select> on the page: use <omg-select> so macOS WebKit opens OhMyGame's dropdown instead of an OS-native menu.");
          }
          const file = path.join(out, `${input.plugin}-${pageId}-${appearance}.png`);
          await writeFile(file, await view.screenshot());
          files.push(file);
        }
        const seen = [...new Set(problems)];
        const lines = [`${input.plugin}'s ${pageId} page, ${width}×${height}:`, ...files.map((file) => `  ${file}`), ...(seen.length ? ["On the page:", ...seen.map((problem) => `  ${problem}`)] : [])];
        return { text: lines.join("\n"), data: { plugin: input.plugin, page: pageId, files, problems: seen } };
      } finally {
        context.signal.removeEventListener("abort", close);
        await browser.close().catch(() => {});
      }
    },
  });
}
