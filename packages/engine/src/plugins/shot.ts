// `omg plugin shot`: captures rendered PNGs and structured diagnostics of a plugin page as OhMyGame shows it in a
// headless browser (matching Home/Settings/Project/Sidebar geometry, fonts, design tokens, and light/dark themes),
// with optional bounded `--step` UI interactions inside the sandboxed plugin iframe.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FrameLocator, Page, Request, Response } from "playwright-core";
import { Type } from "typebox";
import { PLUGIN_PAGE_HEIGHT_MIN, PLUGIN_PAGE_VIEWPORTS, PLUGIN_UI_ICONS } from "@omg/protocol";
import type { EntryCatalog } from "../core/catalog.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { launchBrowser } from "../preview/browser.ts";
import { parseSteps, STEP_HELP } from "../preview/play.ts";
import { chatOwnerProjectSync, chosenPlugin, findProject } from "../project/paths.ts";
import type { WebAccess } from "../core/web.ts";
import { resolvePluginTarget } from "./lab.ts";

/** Longest a page may take to load and finish the calls it makes on its own. */
const SETTLE_MS = 15_000;
/** No calls for this long counts as settled; a page that polls never stops for good. */
const QUIET_MS = 600;
const MAX_STEPS = 20;
const MAX_STEP_WAIT_TOTAL_MS = 10_000;
const MAX_VARIANT_MS = 45_000;
const MAX_STEP_SHOTS = 8;
const STEP_TIMEOUT_MS = 10_000;

interface LayoutAudit {
  nativeSelect: boolean;
  horizontalOverflowPx: number;
  verticalOverflowPx: number;
  brokenImages: string[];
  uiWarnings: string[];
}

interface VariantReport {
  appearance: "light" | "dark";
  width: number;
  height: number;
  language: string;
  revision?: number;
  files: string[];
  problems: string[];
  layout?: LayoutAudit;
  stoppedAt?: string;
}

/** 7-step deterministic settle: iframe mount, theme/lang, `data-calls === "0"` quiet window, outer+inner fonts, visible images, and 2 RAFs. */
async function settled(
  page: Page,
  signal: AbortSignal,
  appearance: "light" | "dark",
  expectedRevision: number | undefined,
  problems: string[],
): Promise<void> {
  const frame = page.locator("iframe.plugin-panel");
  await frame.waitFor({ timeout: SETTLE_MS }).catch(async () => {
    const shown = (await page.locator(".plugin-shot-page").innerText().catch(() => "")).trim();
    throw new EngineError("failed", shown ? `The page didn't open: ${shown.replace(/\s+/g, " ")}` : "The page didn't open in time.");
  });
  if (expectedRevision !== undefined) {
    const actualRev = await frame.getAttribute("data-revision").catch(() => null);
    if (actualRev && Number(actualRev) !== expectedRevision) {
      await page
        .locator(`iframe.plugin-panel[data-revision="${expectedRevision}"]`)
        .waitFor({ state: "attached", timeout: 2_000 })
        .catch(() => {});
    }
  }
  const iframe = page.frameLocator("iframe.plugin-panel");
  await iframe.locator(`html[data-appearance="${appearance}"]`).waitFor({ state: "attached", timeout: SETTLE_MS });
  await iframe.locator("body").waitFor({ timeout: SETTLE_MS });

  const until = Date.now() + SETTLE_MS;
  let quietSince = Date.now();
  let quietReached = false;
  while (Date.now() < until && !signal.aborted) {
    await page.waitForTimeout(100);
    const pending = await frame.getAttribute("data-calls").catch(() => "0");
    if (pending !== "0") {
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= QUIET_MS) {
      quietReached = true;
      break;
    }
  }
  if (!quietReached && !signal.aborted) {
    const pending = await frame.getAttribute("data-calls").catch(() => "?");
    problems.push(`settle_timeout: page still had pending calls (data-calls=${pending ?? "?"}) after ${Math.round(SETTLE_MS / 1000)}s`);
  }

  // Wait for fonts in both host page and sandboxed plugin iframe.
  await page.evaluate("document.fonts && document.fonts.ready").catch(() => {});
  const contentFrame = await frame.elementHandle().then((el) => el?.contentFrame()).catch(() => null);
  if (contentFrame) {
    await contentFrame.evaluate("document.fonts && document.fonts.ready").catch(() => {});
  }

  // Wait for visible images inside the plugin iframe to finish decoding.
  const imageUntil = Math.min(Date.now() + 5_000, until + 5_000);
  while (Date.now() < imageUntil && !signal.aborted) {
    const pending = await iframe
      .locator("img")
      .evaluateAll((images) =>
        images.filter((image) => {
          const el = image as unknown as { complete?: boolean; offsetParent?: unknown; getBoundingClientRect?: () => { width: number; height: number } };
          const rect = el.getBoundingClientRect?.();
          const visible = Boolean(el.offsetParent) || Boolean(rect && rect.width > 0 && rect.height > 0);
          return visible && !el.complete;
        }).length,
      )
      .catch(() => 0);
    if (!pending) break;
    await page.waitForTimeout(100);
  }

  // Two animation frames so layout and custom-element paint settle cleanly.
  if (contentFrame) {
    await contentFrame
      .evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
      .catch(() => {});
  } else {
    await page.waitForTimeout(150);
  }
}

/** Runs per-variant layout and resource hygiene checks strictly inside the plugin iframe. */
async function auditIframe(page: Page): Promise<LayoutAudit | undefined> {
  const frameEl = await page.locator("iframe.plugin-panel").elementHandle().catch(() => null);
  const contentFrame = await frameEl?.contentFrame().catch(() => null);
  if (!contentFrame) return undefined;
  return (await contentFrame
    .evaluate(
      `(() => {
        const root = document.documentElement;
        const horizontalOverflowPx = Math.max(0, Math.round(root.scrollWidth - root.clientWidth));
        const verticalOverflowPx = Math.max(0, Math.round(root.scrollHeight - root.clientHeight));
        let nativeSelect = false;
        for (const el of document.querySelectorAll("select")) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden") {
            nativeSelect = true;
            break;
          }
        }
        const brokenImages = [];
        for (const img of document.querySelectorAll("img")) {
          const rect = img.getBoundingClientRect();
          const visible = rect.width > 0 && rect.height > 0 && getComputedStyle(img).visibility !== "hidden";
          if (visible && img.complete && img.naturalWidth === 0) {
            brokenImages.push(img.getAttribute("src") || img.alt || "(unnamed img)");
          }
        }
        // Advisory Open Shadow DOM craft checks (never fail --strict; reported in report.json uiWarnings).
        const uiWarnings = [];
        const isVisible = (el) => {
          if (!el || el.closest?.("[hidden]") || el.closest?.("omg-dialog:not([open])")) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
        };
        let visiblePrimary = 0;
        let unlabeledIconButtons = 0;
        for (const btn of document.querySelectorAll("omg-button, omg-command-button")) {
          if (!isVisible(btn)) continue;
          if (btn.getAttribute("variant") === "primary") visiblePrimary++;
          if (btn.hasAttribute("icon")) {
            const innerBtn = btn.shadowRoot?.querySelector("button");
            const hasLabel = Boolean(
              btn.getAttribute("aria-label")?.trim() ||
                btn.getAttribute("title")?.trim() ||
                innerBtn?.getAttribute("aria-label")?.trim() ||
                btn.textContent?.trim(),
            );
            if (!hasLabel) unlabeledIconButtons++;
          }
        }
        if (visiblePrimary > 1) {
          uiWarnings.push("UI_PRIMARY_MULTIPLE: " + visiblePrimary + " visible primary buttons rendered simultaneously; keep at most one variant=\\"primary\\" per view.");
        }
        if (unlabeledIconButtons > 0) {
          uiWarnings.push("UI_ICON_BUTTON_UNLABELED: " + unlabeledIconButtons + " icon-only button(s) lack aria-label or title.");
        }
        const knownIcons = new Set(${JSON.stringify(PLUGIN_UI_ICONS)});
        const unknownIcons = [];
        for (const icon of document.querySelectorAll("omg-icon")) {
          if (icon.closest?.("[hidden]") || icon.closest?.("omg-dialog:not([open])")) continue;
          const style = getComputedStyle(icon);
          if (style.display === "none" || style.visibility === "hidden") continue;
          const iconName = (icon.getAttribute("name") || "").trim();
          if (!iconName || !knownIcons.has(iconName)) {
            unknownIcons.push(iconName || "(empty)");
          }
        }
        for (const opt of document.querySelectorAll("omg-segmented option[data-icon]")) {
          const seg = opt.closest("omg-segmented");
          if (!seg || !isVisible(seg)) continue;
          const iconName = (opt.getAttribute("data-icon") || "").trim();
          if (iconName && !knownIcons.has(iconName)) {
            unknownIcons.push(iconName);
          }
        }
        if (unknownIcons.length) {
          uiWarnings.push("UI_ICON_UNKNOWN: rendered unknown <omg-icon> name(s): " + [...new Set(unknownIcons)].slice(0, 5).join(", ") + ".");
        }
        return { nativeSelect, horizontalOverflowPx, verticalOverflowPx, brokenImages: brokenImages.slice(0, 10), uiWarnings };
      })()`,
    )
    .catch(() => undefined)) as LayoutAudit | undefined;
}

/** Resolves a plugin's `store.json` path so `--step` runs can snapshot & restore it between appearances. */
async function snapshotPluginStore(home: string, plugin: string): Promise<{ file: string; existed: boolean; bytes?: Buffer; readFailed?: boolean }> {
  const file = path.join(home, "plugin-data", plugin, "store.json");
  if (!existsSync(file)) return { file, existed: false };
  try {
    return { file, existed: true, bytes: await readFile(file) };
  } catch {
    return { file, existed: true, readFailed: true };
  }
}

async function restorePluginStore(snap: { file: string; existed: boolean; bytes?: Buffer; readFailed?: boolean }): Promise<void> {
  if (snap.readFailed) return;
  if (snap.existed && snap.bytes) {
    await mkdir(path.dirname(snap.file), { recursive: true });
    await writeFile(snap.file, snap.bytes).catch(() => {});
  } else {
    await rm(snap.file, { force: true }).catch(() => {});
  }
}

/** Executes bounded UI interaction steps strictly inside the sandboxed plugin iframe. */
async function runIframeSteps(
  page: Page,
  iframe: FrameLocator,
  steps: ReturnType<typeof parseSteps>,
  signal: AbortSignal,
  deadlineMs: number,
  takeShot: () => Promise<void>,
): Promise<string | undefined> {
  const checkDeadline = () => {
    if (signal.aborted) throw new EngineError("cancelled", "Cancelled.");
    if (Date.now() > deadlineMs) throw new Error(`Timed out after ${Math.round(MAX_VARIANT_MS / 1000)}s`);
  };
  let shotsTaken = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const label = `step ${i + 1} (${step.kind})`;
    try {
      checkDeadline();
      const remaining = Math.max(200, Math.min(STEP_TIMEOUT_MS, deadlineMs - Date.now()));
      switch (step.kind) {
        case "wait":
          await page.waitForTimeout(Math.min(step.ms, remaining));
          break;
        case "waitFor":
          await iframe.locator(step.selector).first().waitFor({ state: "visible", timeout: remaining });
          break;
        case "click": {
          const box = await page.locator("iframe.plugin-panel").boundingBox();
          if (!box) throw new Error("Plugin iframe is not visible");
          await page.mouse.click(box.x + step.x, box.y + step.y);
          break;
        }
        case "clickSelector":
          await iframe.locator(step.selector).first().click({ timeout: remaining });
          break;
        case "type":
          await page.keyboard.type(step.text);
          break;
        case "press":
          await page.keyboard.press(step.keys.join("+"));
          break;
        case "hold": {
          const key = step.keys.join("+");
          await page.keyboard.down(key);
          try {
            await page.waitForTimeout(Math.min(step.ms, remaining));
          } finally {
            await page.keyboard.up(key);
          }
          break;
        }
        case "expectVisible":
          await iframe.locator(step.selector).first().waitFor({ state: "visible", timeout: remaining });
          break;
        case "expectFocused": {
          const el = iframe.locator(step.selector).first();
          const focused = await el.evaluate(
            (node) => {
              const target = node as unknown as { ownerDocument?: { activeElement?: unknown } };
              let active = target.ownerDocument?.activeElement as { shadowRoot?: { activeElement?: unknown } } | null | undefined;
              while (active) {
                if (active === target) return true;
                active = active.shadowRoot?.activeElement as { shadowRoot?: { activeElement?: unknown } } | null | undefined;
              }
              return false;
            },
            undefined,
            { timeout: remaining },
          );
          if (!focused) throw new Error(`Expected ${step.selector} to be focused`);
          break;
        }
        case "expectText": {
          const actual = (await iframe.locator(step.selector).first().innerText({ timeout: remaining })).trim();
          if (!actual.includes(step.text)) throw new Error(`Expected "${step.selector}" to contain "${step.text}", got "${actual.slice(0, 120)}"`);
          break;
        }
        case "shot":
          if (shotsTaken >= MAX_STEP_SHOTS) throw new Error(`Exceeded maximum of ${MAX_STEP_SHOTS} step shots`);
          shotsTaken++;
          await takeShot();
          break;
      }
    } catch (cause) {
      if (cause instanceof EngineError && cause.code === "cancelled") throw cause;
      return `${label}: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  return undefined;
}

export function pluginShotEntry(catalog: EntryCatalog, web: WebAccess, engineUrl: () => string): Entry {
  return defineEntry({
    name: "plugin_shot",
    command: ["plugin", "shot"],
    summary: "Take a picture of a plugin's page as OhMyGame shows it",
    description:
      `Draws the page in a headless browser with OhMyGame's page components, colours and fonts, light and dark, and saves PNGs plus report.json in a run-scoped folder under .ohmygame/shots/ (or --out). Checks console/script errors, failed resources, horizontal overflow, broken images, and native <select> on every variant. Optional --step runs bounded UI checks inside the plugin iframe (${STEP_HELP}).`,
    risk: "read",
    scope: "global",
    positional: ["plugin"],
    input: Type.Object({
      plugin: Type.String({ minLength: 1 }),
      page: Type.Optional(Type.String({ minLength: 1, description: "The page's id" })),
      appearance: Type.Union([Type.Literal("both"), Type.Literal("light"), Type.Literal("dark")], { default: "both" }),
      width: Type.Optional(Type.Integer({ minimum: 240, maximum: 2000, description: "In CSS pixels; defaults to 1040 for sidebar, 720 for settings, and 480 otherwise" })),
      height: Type.Optional(Type.Integer({ minimum: PLUGIN_PAGE_HEIGHT_MIN, maximum: 2000, description: "In CSS pixels; defaults to 220 for home, 420 for settings, and 720 otherwise" })),
      language: Type.Union([Type.Literal("en"), Type.Literal("zh-CN")], { default: "en", description: "The UI language the page is given as <html lang>" }),
      step: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_STEPS, description: "Optional bounded UI interaction steps inside the plugin iframe (click, type, press, wait, expect, shot)" })),
      strict: Type.Optional(Type.Boolean({ description: "Fail the command if any problem is detected on the rendered page" })),
      out: Type.Optional(Type.String({ minLength: 1, description: "The folder to save the pictures and report.json in" })),
    }),
    async run(input, context) {
      const ui = catalog.get("plugin_ui");
      if (!ui) throw new EngineError("unavailable", "Plugins aren't loaded in this engine.");

      const parsedSteps = input.step?.length ? parseSteps(input.step, 1) : [];
      if (parsedSteps.length > MAX_STEPS) {
        throw new EngineError("invalid_input", `plugin shot supports at most ${MAX_STEPS} steps.`);
      }
      const totalWaitMs = parsedSteps.reduce((sum, step) => sum + (step.kind === "wait" || step.kind === "hold" ? step.ms : 0), 0);
      if (totalWaitMs > MAX_STEP_WAIT_TOTAL_MS) {
        throw new EngineError("invalid_input", `plugin shot steps may wait at most ${MAX_STEP_WAIT_TOTAL_MS / 1000} seconds in total.`);
      }
      const stepShotCount = parsedSteps.filter((step) => step.kind === "shot").length;
      if (stepShotCount > MAX_STEP_SHOTS) {
        throw new EngineError("invalid_input", `plugin shot supports at most ${MAX_STEP_SHOTS} shot steps per run.`);
      }

      const { page: pageId, place, revision } = (
        await ui.run({ plugin: input.plugin, ...(input.page ? { page: input.page } : {}) }, context)
      ).data as { page: string; place?: keyof typeof PLUGIN_PAGE_VIEWPORTS; revision?: number };

      const callerProject = context.cwd ? await findProject(context.cwd).catch(() => undefined) : undefined;
      const ownerProject = callerProject ? chatOwnerProjectSync(callerProject) : undefined;
      const studioRoot = ownerProject && (await chosenPlugin(ownerProject)) ? ownerProject : undefined;
      const pageRoot = place === "project" ? await resolvePluginTarget(context.cwd, "project").catch(() => undefined) : undefined;

      const runId = `${input.plugin}-${pageId}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
      const shotOwner = studioRoot ?? callerProject;
      const baseOut = input.out
        ? path.resolve(context.cwd ?? context.home, input.out)
        : shotOwner
          ? path.join(shotOwner, ".ohmygame", "shots", runId)
          : path.join(context.home, "shots", runId);
      await mkdir(baseOut, { recursive: true });

      const defaults = (place && PLUGIN_PAGE_VIEWPORTS[place]) || PLUGIN_PAGE_VIEWPORTS.project;
      const width = input.width ?? defaults.width;
      const height = input.height ?? defaults.height;
      const revTag = revision !== undefined ? `r${revision}` : "r0";

      context.progress("Starting the browser");
      const browser = await launchBrowser();
      const close = () => void browser.close().catch(() => {});
      context.signal.addEventListener("abort", close, { once: true });

      const storeSnap = parsedSteps.length ? await snapshotPluginStore(context.home, input.plugin) : undefined;
      try {
        const appearances = input.appearance === "both" ? (["light", "dark"] as const) : [input.appearance];
        const allFiles: string[] = [];
        const allProblems: string[] = [];
        const allUiWarnings: string[] = [];
        const variants: VariantReport[] = [];

        const shotPath = `/shot/plugin/${encodeURIComponent(input.plugin)}/${encodeURIComponent(pageId)}`;
        const query = new URLSearchParams();
        if (pageRoot) query.set("root", pageRoot);
        else if (studioRoot) query.set("studio", studioRoot);
        const targetUrl = `${shotPath}${query.size ? `?${query}` : ""}`;

        // Use a fresh isolated page per appearance when running `--step` interactions so mutations never leak across variants.
        const freshPerVariant = parsedSteps.length > 0;
        let sharedView: Page | undefined;
        let variantProblems: string[] = [];

        const attachListeners = (view: Page) => {
          view.on("pageerror", (error) => variantProblems.push(`Script error: ${error.message}`));
          view.on("console", (message) => {
            if (message.type() === "error") variantProblems.push(message.text());
          });
          view.on("requestfailed", (req: Request) => {
            const url = req.url();
            if (url.endsWith("/favicon.ico")) return;
            const err = req.failure()?.errorText ?? "failed";
            if (err === "net::ERR_ABORTED") return;
            variantProblems.push(`Request failed (${err}): ${url}`);
          });
          view.on("response", (res: Response) => {
            if (res.status() < 400) return;
            const url = res.url();
            if (url.endsWith("/favicon.ico")) return;
            variantProblems.push(`HTTP ${res.status()}: ${url}`);
          });
        };

        for (const appearance of appearances) {
          if (storeSnap) await restorePluginStore(storeSnap);
          variantProblems = [];
          const variantFiles: string[] = [];
          const variantDeadline = Date.now() + MAX_VARIANT_MS;

          let view: Page;
          if (freshPerVariant || !sharedView) {
            view = await browser.newPage({ viewport: { width, height }, locale: input.language, colorScheme: appearance });
            attachListeners(view);
            if (!freshPerVariant) sharedView = view;
            context.progress(`Opening the page (${appearance})`);
            await view.goto(`${engineUrl()}/login?${new URLSearchParams([["then", targetUrl]])}#${web.newCode({ ephemeral: true })}`);
            await view.waitForURL((url) => url.pathname === shotPath, { timeout: SETTLE_MS });
          } else {
            view = sharedView;
            await view.emulateMedia({ colorScheme: appearance });
            await view.waitForSelector(`html[data-appearance="${appearance}"]`, { timeout: SETTLE_MS });
          }

          await settled(view, context.signal, appearance, revision, variantProblems);

          let shotIdx = 0;
          const saveShot = async () => {
            shotIdx++;
            const name = `${pageId}-${revTag}-${width}x${height}-${input.language}-${appearance}-${shotIdx}.png`;
            const file = path.join(baseOut, name);
            await writeFile(file, await view.screenshot());
            variantFiles.push(file);
            allFiles.push(file);
          };

          let stoppedAt: string | undefined;
          if (parsedSteps.length) {
            stoppedAt = await runIframeSteps(view, view.frameLocator("iframe.plugin-panel"), parsedSteps, context.signal, variantDeadline, saveShot);
            if (stoppedAt) variantProblems.push(`Step failed at ${stoppedAt}`);
            await settled(view, context.signal, appearance, revision, variantProblems);
          }

          const layout = await auditIframe(view);
          if (layout) {
            if (layout.nativeSelect) {
              variantProblems.push("Native <select> on the page: use <omg-select> so macOS WebKit opens OhMyGame's dropdown instead of an OS-native menu.");
            }
            if (layout.horizontalOverflowPx > 2) {
              variantProblems.push(`Horizontal overflow (${appearance}): content overflows viewport width by ${layout.horizontalOverflowPx}px.`);
            }
            if (place === "home" && layout.verticalOverflowPx > 2) {
              variantProblems.push(`Fixed-height clipping (${appearance}): Home card content overflows ${height}px height by ${layout.verticalOverflowPx}px.`);
            }
            for (const src of layout.brokenImages) {
              variantProblems.push(`Broken image (${appearance}): ${src}`);
            }
          }

          // Capture final screenshot if no explicit step shot was taken (or always capture the settled state).
          if (!variantFiles.length) await saveShot();

          const uniqueVariantProblems = [...new Set(variantProblems)];
          allProblems.push(...uniqueVariantProblems);
          if (layout?.uiWarnings.length) allUiWarnings.push(...layout.uiWarnings);
          variants.push({
            appearance,
            width,
            height,
            language: input.language,
            ...(revision !== undefined ? { revision } : {}),
            files: variantFiles,
            problems: uniqueVariantProblems,
            ...(layout ? { layout } : {}),
            ...(stoppedAt ? { stoppedAt } : {}),
          });

          if (freshPerVariant) await view.close().catch(() => {});
        }

        const seen = [...new Set(allProblems)];
        const seenUiWarnings = [...new Set(allUiWarnings)];
        const reportPath = path.join(baseOut, "report.json");
        const report = {
          plugin: input.plugin,
          page: pageId,
          place: place ?? "project",
          ...(revision !== undefined ? { revision } : {}),
          width,
          height,
          language: input.language,
          ...(pageRoot ? { target: pageRoot } : {}),
          files: allFiles,
          problems: seen,
          ...(seenUiWarnings.length ? { uiWarnings: seenUiWarnings } : {}),
          variants,
        };
        await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);

        const lines = [
          `${input.plugin}'s ${pageId} page, ${width}×${height}:`,
          ...allFiles.map((file) => `  ${file}`),
          ...(seen.length ? ["On the page:", ...seen.map((problem) => `  ${problem}`)] : []),
          ...(seenUiWarnings.length ? ["UI advisories:", ...seenUiWarnings.map((warning) => `  ${warning}`)] : []),
        ];
        if (input.strict && seen.length) {
          throw new EngineError("failed", lines.join("\n"));
        }
        return {
          text: lines.join("\n"),
          data: {
            plugin: input.plugin,
            page: pageId,
            ...(revision !== undefined ? { revision } : {}),
            ...(pageRoot ? { target: pageRoot } : {}),
            files: allFiles,
            problems: seen,
            ...(seenUiWarnings.length ? { uiWarnings: seenUiWarnings } : {}),
            report: reportPath,
            variants,
          },
        };
      } finally {
        if (storeSnap) await restorePluginStore(storeSnap);
        context.signal.removeEventListener("abort", close);
        await browser.close().catch(() => {});
      }
    },
  });
}
