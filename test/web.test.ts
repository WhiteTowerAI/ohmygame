// The engine as a web server: the app, browser sign-in, and GET /v1/files.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  appendDocumentSuffix,
  classifyProjectHtml,
  cleanTypedPath,
  formatTargetPath,
  isAppBundle,
  isDownloadableArtifact,
  isInvalidFolderName,
  isPreviewableHtmlFile,
  joinPath,
  pathName,
  pathParent,
  previewErrorFile,
  previewPagePath,
  previewPageUrl,
  projectFile,
  projectFileTarget,
  samePath,
  slugOf,
  stepProjectFile,
  within,
} from "../apps/web/src/paths.ts";
import { formatBytes } from "../apps/web/src/format.ts";
import { freshId } from "../apps/web/src/fresh-id.ts";
import { installChunkRecovery, isChunkLoadError, recoverChunkLoad, resetChunkRecoveryForTest } from "../apps/web/src/chunk-recovery.ts";
import { resolveUpdateState } from "../apps/web/src/update-state.ts";
import { resolveWhatsNewPlan } from "../apps/web/src/whats-new-state.ts";
import { isComposing } from "../apps/web/src/keys.ts";
import { canSteerMessage, findMentions, mentionQueryAt, queuedEffectiveOverrides } from "../packages/protocol/src/index.ts";
import { virtualRange } from "../apps/web/src/virtual-range.ts";
import { blocks, stripChatDirectives } from "../apps/web/src/markdown-blocks.ts";
import { parseHttpUrl, parseInline, parseLocalUrl, splitPlainTextUrls } from "../apps/web/src/markdown-inline.ts";
import { highlightCode } from "../apps/web/src/code-highlight.worker.ts";
import { displayModelName, mediaModelName, modelIconProvider, providerLabel } from "../apps/web/src/providers/vendor.ts";
import { mcpStep, shellStep } from "../packages/engine/src/chat/driver.ts";
import { foldDelegateWaits, foldGenerationWaits } from "../apps/web/src/pages/generation-steps.ts";
import { chatDraftKey, clearChatDraftText, deleteChatDraft, readChatDraft, resetChatDraftsForTest, writeChatDraft } from "../apps/web/src/pages/chat-drafts.ts";
import { initialChatScrollState, interruptChatJump, onChatResize, onChatScroll, showLatestThreshold } from "../apps/web/src/pages/chat-scroll.ts";
import { titleIcon as icon } from "../apps/web/src/pages/step-icons.ts";
import { Bolt, FileText, Pencil, Search, Terminal, WandSparkles } from "../apps/web/src/icons.ts";
import { isDedicatedAudioRelayModel, relayModelKind, toggleCategoryChip, type CanvasBoardData, type CanvasNode, type ChatItem, type ChatModel, type ChatSummary } from "../packages/protocol/src/index.ts";
import { defaultLayout, LAYOUT_VERSION, parseLayout, resolveLayout, visiblePanels } from "../apps/web/src/pages/panel-layout.ts";
import { ALT_COPY_MIN_DISTANCE, cloneNodeForDuplicate, GROUP_EXPAND_PAD, GROUP_EXPAND_TOP_PAD, MAX_GROUP_SIZE, planDragEdits, prepareSnapContext, remapNodeRefs, SNAP_THRESHOLD, snapNodeWithContext, type DragNode } from "../apps/web/src/pages/canvas-drag.ts";
import { applyOptimisticEdits } from "../apps/web/src/pages/canvas-optimistic.ts";
import { canvasDownloadName, filterParamsForSettings, fitMediaSize, FOLDER_DROP_CONFIRM_BYTES, FOLDER_DROP_CONFIRM_FILES, GenerationMemory, MAX_ZOOM, mediaNodeSize, MIN_ZOOM, missingRequiredSettings, type ModelSchemaLike, newDocumentPath, nextChoiceSettingValue, parseCanvasViews, pinchedViewport, putCanvasView, renamedDocumentName, shapeOf, shouldConfirmFolderDrop, shouldSubmitCanvasPrompt, summarizeFolderDrop } from "../apps/web/src/pages/canvas-view.ts";
import { MAX_PLUGIN_OPEN_URL_CHARS, validatePluginOpenUrl } from "../apps/web/src/pages/plugin-url.ts";
import { CanvasRunTracker, CanvasUiStore, type CanvasRuns, type CanvasTool, type CanvasUiSnapshot, type JobStatusClient, type ModelsClient, nextCanvasZoomTier, NO_TOOLS, type TerminalJobStatus } from "../apps/web/src/pages/canvas-store.ts";
import { buildMediaModelOptions, filterMediaModelOptions, groupMediaModelOptions, resolveMediaProviderTitle, shouldShowMediaFilters, shouldShowMediaSearch } from "../apps/web/src/pages/media-models.ts";
import { latestWorkspace, revealScrollTop, splitOrderedProjects, visibleUnpinnedProjects } from "../apps/web/src/project-order.ts";
import { arrange, splitSidebarEntries, visibleSidebarApps } from "../apps/web/src/sidebar-order.ts";
import { keepWindowChoice, readWindowChoice, resetWindowChoicesForTest } from "../apps/web/src/choices.ts";
import { forgetWorkspaceRecent, recentWorkspaceRoots, rememberWorkspace, renameWorkspaceRecent } from "../apps/web/src/preferences.ts";
import { isKeyboardFocusModality, watchFocusModality, type FocusModalityDocument } from "../apps/web/src/ui/focus-modality.ts";
import { matchField, mergeRanges, rankCommands, type SearchableCommand } from "../apps/web/src/ui/command-search.ts";
import { zipFiles } from "../apps/web/src/zip.ts";
import { consumeGlobalUsageTarget, hasUsageActivity, pricingCoverage, setGlobalUsageTarget, summarize, summarizeMedia } from "../apps/web/src/pages/usage-data.ts";
import enLocale from "../apps/web/src/locales/en.ts";
import zhCNLocale from "../apps/web/src/locales/zh-CN.ts";
import { fakeCloud } from "./fakes.ts";
import { EngineClient } from "../packages/client/src/index.ts";
import { saveCheckpoint, snapshot } from "../packages/engine/src/chat/checkpoints.ts";
import { createEngineServer } from "../packages/engine/src/core/server.ts";
import { streamFile } from "../packages/engine/src/core/files.ts";
import { findAppBrowser, homeCookie, installedChromiumPaths, isHeadlessBrowser, openAppBrowser, openBrowser, WebAccess } from "../packages/engine/src/core/web.ts";
import { writeProgram } from "./fakes.ts";
import { acpDriver } from "../packages/engine/src/chat/acp.ts";
import { ANTIGRAVITY_INSTALL } from "../packages/engine/src/generate/antigravity-image.ts";
import { chatModule, codexDriver, generateModule, pluginsModule, projectModule, providersModule, readPicture, skillsModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { findWebKit, launchBrowser } from "../packages/engine/src/preview/browser.ts";

let home: string;
let engine: RunningEngine;
const previousWebDir = process.env.OMG_WEB_DIR;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-web-")));
  const app = path.join(home, "app");
  mkdirSync(path.join(app, "assets"), { recursive: true });
  writeFileSync(path.join(app, "index.html"), "<title>app</title>");
  writeFileSync(path.join(app, "assets", "index-abc.js"), "console.log(1)");
  process.env.OMG_WEB_DIR = app;
  engine = await startEngine({ home, modules: [projectModule()] });
});

afterEach(async () => {
  await engine.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  if (previousWebDir === undefined) delete process.env.OMG_WEB_DIR;
  else process.env.OMG_WEB_DIR = previousWebDir;
});

const tokenClient = (cwd?: string) => new EngineClient({ url: engine.url, token: engine.token, ...(cwd ? { cwd } : {}) });

/** Signs in like the page does and returns the cookie. */
async function signIn(target: RunningEngine = engine): Promise<string> {
  const client = new EngineClient({ url: target.url, token: target.token });
  const { data } = await client.run("web_open", { browser: false });
  const code = new URL((data as { url: string }).url).hash.slice(1);
  const response = await fetch(`${target.url}/v1/login`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code }) });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!;
  expect(cookie).toMatch(/^omg_session_[0-9a-f]{8}=[\w-]+; HttpOnly; SameSite=Strict; Path=\/$/);
  return cookie.split(";")[0]!;
}

describe("web UI", () => {
  test("the app is served at / and its own routes, with hashed assets cached", async () => {
    for (const route of ["/", "/p/anything", "/login"]) expect(await (await fetch(`${engine.url}${route}`)).text()).toBe("<title>app</title>");
    const asset = await fetch(`${engine.url}/assets/index-abc.js`);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    // Compressed for browsers that take it (fetch decodes it again): brotli first, else gzip.
    for (const [accept, encoding] of [["gzip, deflate, br", "br"], ["gzip, deflate", "gzip"]]) {
      const compressed = await fetch(`${engine.url}/assets/index-abc.js`, { headers: { "accept-encoding": accept! } });
      expect(compressed.headers.get("content-encoding")).toBe(encoding);
      expect(await compressed.text()).toBe("console.log(1)");
    }
    const plain = await fetch(`${engine.url}/assets/index-abc.js`, { headers: { "accept-encoding": "identity" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect((await fetch(`${engine.url}/assets/missing-chunk.js`)).status).toBe(404);
    expect((await fetch(`${engine.url}/%61ssets/missing-chunk.js`)).status).toBe(404);
    expect((await fetch(`${engine.url}/%E0%A4%A`)).status).toBe(400);
    const nulPath = await fetch(`${engine.url}/assets/app%00.js`);
    expect(nulPath.status).toBe(400);
    expect(await nulPath.text()).not.toContain(home);
    // Traversal out of /assets/ falls back to index.html and must NEVER receive immutable asset caching.
    const traversed = await fetch(`${engine.url}/assets/..%2Findex.html`);
    expect(traversed.status).toBe(200);
    expect(traversed.headers.get("cache-control")).toBe("no-cache");
    expect((await fetch(`${engine.url}/v1/catalog`)).status).toBe(401);

    // Missing index.html (e.g. during an in-place Windows update) returns 503 with Retry-After instead of throwing ENOENT.
    const indexPath = path.join(home, "app", "index.html");
    const savedIndex = readFileSync(indexPath, "utf8");
    rmSync(indexPath);
    try {
      const updating = await fetch(`${engine.url}/`, { headers: { "accept-encoding": "gzip" } });
      expect(updating.status).toBe(503);
      expect(updating.headers.get("retry-after")).toBe("1");
    } finally {
      writeFileSync(indexPath, savedIndex);
    }
    expect(await (await fetch(`${engine.url}/`)).text()).toBe("<title>app</title>");
  });

  test("web UI recovers once index.html appears and distinguishes packaged vs checkout 503 copy", async () => {
    const lateDir = path.join(home, "late-app");
    mkdirSync(lateDir, { recursive: true });
    const prevDir = process.env.OMG_WEB_DIR;
    const prevNoUpdate = process.env.OMG_NO_UPDATE_CHECK;
    const fakeInstall = path.join(home, "fake-install");
    mkdirSync(path.join(fakeInstall, "lib", "omg"), { recursive: true });
    writeFileSync(path.join(fakeInstall, "lib", "omg", "VERSION"), "0.1.0\n");

    const started: RunningEngine[] = [];
    process.env.OMG_WEB_DIR = lateDir;
    process.env.OMG_NO_UPDATE_CHECK = "1";
    try {
      const checkoutEngine = await startEngine({ home: path.join(home, "checkout-late"), installRoot: undefined });
      started.push(checkoutEngine);
      const packagedEngine = await startEngine({ home: path.join(home, "packaged-late"), installRoot: fakeInstall });
      started.push(packagedEngine);

      const checkoutRes = await fetch(`${checkoutEngine.url}/`);
      expect(checkoutRes.status).toBe(503);
      expect(await checkoutRes.text()).toContain("bun run --cwd apps/web build");

      const packagedRes = await fetch(`${packagedEngine.url}/`);
      expect(packagedRes.status).toBe(503);
      expect(packagedRes.headers.get("retry-after")).toBe("1");
      const packagedText = await packagedRes.text();
      expect(packagedText).not.toContain("bun run --cwd apps/web build");
      expect(packagedText).toContain("reinstall OhMyGame");

      writeFileSync(path.join(lateDir, "index.html"), "<title>recovered</title>");
      expect(await (await fetch(`${checkoutEngine.url}/`)).text()).toBe("<title>recovered</title>");
      expect(await (await fetch(`${packagedEngine.url}/`)).text()).toBe("<title>recovered</title>");
    } finally {
      try {
        await Promise.allSettled(started.map((instance) => instance.close()));
      } finally {
        if (prevDir === undefined) delete process.env.OMG_WEB_DIR;
        else process.env.OMG_WEB_DIR = prevDir;
        if (prevNoUpdate === undefined) delete process.env.OMG_NO_UPDATE_CHECK;
        else process.env.OMG_NO_UPDATE_CHECK = prevNoUpdate;
      }
    }
  });

  test("an appearance picked in Settings is the first one drawn: no flash of the system's", async () => {
    // The real index.html: its first script picks the appearance before anything paints.
    writeFileSync(path.join(home, "app", "index.html"), readFileSync(path.join(import.meta.dirname, "../apps/web/index.html"), "utf8"));
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ colorScheme: "light", locale: "zh-CN" });
      // Every value data-appearance takes, from before the page's own scripts. (Strings: these tests have no DOM types.)
      await page.addInitScript({
        content: `window.seen = []; new MutationObserver(() => window.seen.push(document.documentElement.dataset.appearance)).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-appearance"] });`,
      });
      const seen = () => page.evaluate("window.seen") as Promise<string[]>;
      await page.goto(`${engine.url}/login`);
      expect(await seen()).toEqual(["light"]);
      expect(await page.evaluate(`document.documentElement.lang`)).toBe("zh-CN");
      await page.evaluate(`localStorage.setItem("omg.appearance", "dark"); localStorage.setItem("omg.language", "en")`);
      await page.reload();
      expect(await seen()).toEqual(["dark"]);
      expect(await page.evaluate(`document.documentElement.lang`)).toBe("en");
      // Headless `omg plugin shot` ignores persisted appearance/palette choices so Playwright's colorScheme stays authoritative.
      await page.evaluate(`localStorage.setItem("omg.palette", "warm")`);
      await page.goto(`${engine.url}/shot/plugin/demo/panel`);
      expect(await seen()).toEqual(["light"]);
      expect(await page.evaluate(`document.documentElement.dataset.palette ?? null`)).toBeNull();
    } finally {
      await browser.close();
    }
  });

  test("a one-time code becomes a cookie that works once, and rejects cross-origin POST or non-loopback Host", async () => {
    const { data } = await tokenClient().run("web_open", { browser: false });
    const code = new URL((data as { url: string }).url).hash.slice(1);
    const crossOrigin = await fetch(`${engine.url}/v1/login`, { method: "POST", headers: { "x-omg-web": "1", origin: "https://evil.example" }, body: JSON.stringify({ code }) });
    expect(crossOrigin.status).toBe(401);
    const missingHeader = await fetch(`${engine.url}/v1/login`, { method: "POST", headers: { origin: engine.url }, body: JSON.stringify({ code }) });
    expect(missingHeader.status).toBe(401);
    // Rejecting cross-origin or missing X-OMG-Web must not burn the valid code.
    const first = await fetch(`${engine.url}/v1/login`, { method: "POST", headers: { "x-omg-web": "1", origin: engine.url }, body: JSON.stringify({ code }) });
    expect(first.status).toBe(200);
    const again = await fetch(`${engine.url}/v1/login`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code }) });
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: { message: string } }).error.message).toContain("omg open");
    // DNS rebinding against the loopback listener is refused.
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${engine.url}/v1/health`, { agent: false, headers: { host: "evil.example:4399" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    expect(rebound).toBe(404);
  });

  test("openBrowser rejects non-http(s) URLs and malformed input", () => {
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "smb://host/share", "ms-msdt:/id", "data:text/html,hi", "mailto:test@example.com", "not a url"]) {
      expect(openBrowser(bad)).toBe(false);
    }
  });

  test("findAppBrowser and openAppBrowser validate URLs, exclude headless shells, and pass --app=<url>", async () => {
    expect(isHeadlessBrowser("/cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell")).toBe(true);
    expect(isHeadlessBrowser("C:\\ms-playwright\\chromium_headless_shell-1234\\chrome-headless-shell.exe")).toBe(true);
    expect(isHeadlessBrowser("/usr/bin/chromium-headless-shell")).toBe(true);
    expect(isHeadlessBrowser("/opt/headless_shell")).toBe(true);
    expect(isHeadlessBrowser("/usr/bin/chromium")).toBe(false);

    // Platform candidate lists respect injected HOME on macOS and mixed-case env keys on Windows.
    const macPaths = installedChromiumPaths("darwin", { HOME: "/Users/pat" });
    expect(macPaths).toContain("/Users/pat/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    const winPaths = installedChromiumPaths("win32", { ProgramFiles: "C:\\Program Files", LocalAppData: "C:\\Users\\Pat\\AppData\\Local" });
    expect(winPaths).toContain(path.win32.join("C:\\Program Files", "BraveSoftware/Brave-Browser/Application/brave.exe"));
    expect(winPaths).toContain(path.win32.join("C:\\Users\\Pat\\AppData\\Local", "Chromium/Application/chrome.exe"));

    const bin = path.join(home, "app-browser-bin");
    mkdirSync(bin, { recursive: true });
    const told = path.join(home, "app-browser-args.json");
    const fakeBrowser = writeProgram(
      path.join(bin, "fake-chrome"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(told)}, JSON.stringify(process.argv.slice(2)));`,
    );

    // Explicit non-existent or directory OMG_BROWSER returns undefined instead of opening a different browser.
    expect(findAppBrowser({ OMG_BROWSER: path.join(bin, "missing-chrome"), PATH: bin })).toBeUndefined();
    expect(findAppBrowser({ OMG_BROWSER: bin, PATH: bin })).toBeUndefined();
    if (process.platform !== "win32") {
      const nonExec = path.join(bin, "not-exec-chrome");
      writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      expect(findAppBrowser({ OMG_BROWSER: nonExec, PATH: bin })).toBeUndefined();
    }

    // Runnable OMG_BROWSER override (both full path and bare name on PATH) resolves cleanly.
    expect(findAppBrowser({ OMG_BROWSER: fakeBrowser, PATH: "" })).toBe(fakeBrowser);
    expect(findAppBrowser({ OMG_BROWSER: path.basename(fakeBrowser), PATH: bin })).toBe(fakeBrowser);

    // Linux PATH discovery skips headless shell overrides and prefers PATH entries ahead of /usr/bin defaults.
    if (process.platform !== "win32") {
      const linuxChromium = writeProgram(path.join(bin, "chromium"), "process.exit(0);");
      expect(
        findAppBrowser({ OMG_BROWSER: "/cache/chromium_headless_shell-99/chrome-headless-shell", PATH: bin }, "linux"),
      ).toBe(linuxChromium);
      expect(findAppBrowser({ OMG_BROWSER: "/usr/bin/chromium-headless-shell", PATH: bin }, "linux")).toBe(linuxChromium);
    }

    // Rejects non-http(s) URLs before launching.
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "mailto:test@example.com", "not a url"]) {
      expect(await openAppBrowser(bad, { env: { OMG_BROWSER: fakeBrowser, PATH: "" } })).toBe(false);
    }
    expect(existsSync(told)).toBe(false);

    // Launches with exact --app=<url> preserving the login fragment.
    const target = "http://127.0.0.1:4399/login#secret-code-123";
    expect(await openAppBrowser(target, { env: { OMG_BROWSER: fakeBrowser, PATH: "" } })).toBe(true);
    for (let wait = 0; !existsSync(told) && wait < 50; wait++) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(readFileSync(told, "utf8"))).toEqual([`--app=${target}`]);

    // Missing executable returns false cleanly instead of reporting success.
    expect(await openAppBrowser(target, { env: { OMG_BROWSER: path.join(bin, "missing-chrome"), PATH: "" } })).toBe(false);
  });

  test("a page left open finds the engine again after it restarts: same port, same cookie", async () => {
    await engine.close();
    engine = await startEngine({ home, port: "last", modules: [projectModule()] });
    const cookie = await signIn();
    const { url } = engine;
    await engine.close();
    engine = await startEngine({ home, port: "last", modules: [projectModule()] });
    expect(engine.url).toBe(url);
    // Node's fetch may first try its connection to the engine that stopped, as a browser does before it retries.
    const read = () => fetch(`${engine.url}/v1/catalog`, { headers: { cookie } });
    expect((await read().catch(read)).status).toBe(200);
    // Taken by something else, another port for this run only: the next start has its own again.
    await engine.close();
    const squatter = createServer();
    await new Promise<void>((listening) => squatter.listen(Number(new URL(url).port), "127.0.0.1", listening));
    engine = await startEngine({ home, port: "last", modules: [projectModule()] });
    expect(engine.url).not.toBe(url);
    await engine.close();
    await new Promise((closed) => squatter.close(closed));
    engine = await startEngine({ home, port: "last", modules: [projectModule()] });
    expect(engine.url).toBe(url);
    // Only the cookie's hash is kept, readable by its owner only.
    const kept = readFileSync(path.join(home, "web.json"), "utf8");
    expect(kept).not.toContain(cookie.split("=")[1]);
    // Windows files have no Unix modes; only this user can read their profile anyway.
    if (process.platform !== "win32") expect(statSync(path.join(home, "web.json")).mode & 0o777).toBe(0o600);
  });

  test("the first start takes the port it is given, or any free one when that's taken; that one is kept", async () => {
    await engine.close();
    const squatter = createServer();
    await new Promise<void>((listening) => squatter.listen(0, "127.0.0.1", listening));
    const taken = (squatter.address() as { port: number }).port;
    await new Promise((closed) => squatter.close(closed));
    engine = await startEngine({ home, port: "last", firstPort: taken, modules: [projectModule()] });
    expect(new URL(engine.url).port).toBe(String(taken));
    await engine.close();
    rmSync(path.join(home, "web.json"));
    await new Promise<void>((listening) => squatter.listen(taken, "127.0.0.1", listening));
    engine = await startEngine({ home, port: "last", firstPort: taken, modules: [projectModule()] });
    const other = engine.url;
    expect(new URL(other).port).not.toBe(String(taken));
    await engine.close();
    await new Promise((closed) => squatter.close(closed));
    engine = await startEngine({ home, port: "last", firstPort: taken, modules: [projectModule()] });
    expect(engine.url).toBe(other);
  });

  test("a remembered HTTP-blocked port is replaced on restart", async () => {
    await engine.close();
    await expect(startEngine({ home, port: 6667 })).rejects.toThrow("Browsers won't open port 6667");
    writeFileSync(path.join(home, "web.json"), JSON.stringify({ version: 1, port: 6667, sessions: [] }));
    engine = await startEngine({ home, port: "last", modules: [projectModule()] });
    expect(new URL(engine.url).port).not.toBe("6667");
    expect((await fetch(`${engine.url}/v1/health`)).status).toBe(200);
  });

  test("the pages' choices are kept in the home: read, changed with the web header, null removes one", async () => {
    const cookie = await signIn();
    const choices = (init: RequestInit = {}) => fetch(`${engine.url}/v1/ui`, { ...init, headers: { cookie, ...init.headers } });
    // With the latest event's id: a page takes only the ui.changed events after it.
    expect(await (await choices()).json()).toEqual({ ok: true, values: {}, event: expect.any(Number) });
    const put = (values: unknown, headers: Record<string, string> = { "x-omg-web": "1" }) => choices({ method: "PUT", headers, body: JSON.stringify({ values }) });
    expect((await put({ "omg.language": "zh-CN" }, {})).status).toBe(401);
    expect(await (await put({ "omg.language": "zh-CN", "ohmygame:layout:/games/duel": '{"version":1}' })).json()).toEqual({ ok: true, changed: { "omg.language": "zh-CN", "ohmygame:layout:/games/duel": '{"version":1}' } });
    expect(await (await put({ "omg.language": null, "ohmygame:layout:/games/duel": '{"version":1}' })).json()).toEqual({ ok: true, changed: { "omg.language": null } });
    expect((await put({ "": "x" })).status).toBe(400);
    expect(JSON.parse(readFileSync(path.join(home, "ui.json"), "utf8"))).toEqual({ version: 1, values: { "ohmygame:layout:/games/duel": '{"version":1}' } });
    expect(await (await choices()).json()).toMatchObject({ ok: true, values: { "ohmygame:layout:/games/duel": '{"version":1}' } });

    // Conditional writes (`ifValues`) enforce optimistic concurrency for monotonic keys like lastSeenVersion.
    const putCond = (values: unknown, ifValues: unknown) =>
      choices({ method: "PUT", headers: { "x-omg-web": "1" }, body: JSON.stringify({ values, ifValues }) });
    expect((await putCond({ "omg.whatsNew.lastSeenVersion": "0.0.0-beta.6.2" }, { "omg.whatsNew.lastSeenVersion": "0.0.0-beta.6.1" })).status).toBe(409);
    expect((await putCond({ "omg.whatsNew.lastSeenVersion": "0.0.0-beta.6.2" }, { "omg.whatsNew.lastSeenVersion": null })).status).toBe(200);
    expect((await putCond({ "omg.whatsNew.lastSeenVersion": "0.0.0-beta.6.1" }, { "omg.whatsNew.lastSeenVersion": null })).status).toBe(409);
    expect(JSON.parse(readFileSync(path.join(home, "ui.json"), "utf8")).values["omg.whatsNew.lastSeenVersion"]).toBe("0.0.0-beta.6.2");

    // Unreadable or future-version ui.json is surfaced to clients so they never mistake it for a fresh install.
    writeFileSync(path.join(home, "ui.json"), '{"version":99}');
    expect(await (await choices()).json()).toMatchObject({ ok: true, values: {}, unreadable: true });
    writeFileSync(path.join(home, "ui.json"), JSON.stringify({ version: 1, values: {} }));
  });

  test("the cookie reads freely, changes only with the web header, and never from another origin", async () => {
    const cookie = await signIn();
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie } })).status).toBe(200);
    const call = (headers: Record<string, string>) => fetch(`${engine.url}/v1/call/project_list`, { method: "POST", headers: { cookie, ...headers }, body: "{}" });
    expect((await call({})).status).toBe(401);
    expect((await call({ "x-omg-web": "1" })).status).toBe(200);
    // A game preview on another local port is the same site, but not the same origin.
    expect((await call({ "x-omg-web": "1", origin: "http://127.0.0.1:1234" })).status).toBe(401);
    const cookieName = cookie.split("=")[0]!;
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie: `${cookieName}=forged` } })).status).toBe(401);
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie: "omg_session=forged" } })).status).toBe(401);
  });

  test("each OMG_HOME gets its own cookie name so multiple instances coexist on 127.0.0.1; default ~/.ohmygame keeps omg_session", async () => {
    // Two concurrent engines on 127.0.0.1 issue distinct cookies and stay signed in when a browser sends both.
    const secondHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-web-second-")));
    const second = await startEngine({ home: secondHome, modules: [projectModule()] });
    try {
      const cookieA = await signIn(engine);
      const cookieB = await signIn(second);
      expect(cookieA.split("=")[0]).not.toBe(cookieB.split("=")[0]);
      const combined = `${cookieA}; ${cookieB}`;
      expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie: combined } })).status).toBe(200);
      expect((await fetch(`${second.url}/v1/catalog`, { headers: { cookie: combined } })).status).toBe(200);
      expect((await fetch(`${second.url}/v1/catalog`, { headers: { cookie: cookieA } })).status).toBe(401);
    } finally {
      await second.close();
      rmSync(secondHome, { recursive: true, force: true, maxRetries: 20 });
    }

    // Default ~/.ohmygame keeps the unsuffixed cookie with 30-day Max-Age; persistent non-default homes suffix a hash with Max-Age.
    const previousHome = process.env.HOME;
    const fakeProfile = mkdtempSync(path.join(os.tmpdir(), "omg-profile-"));
    try {
      process.env.HOME = fakeProfile;
      const usual = path.join(fakeProfile, ".ohmygame");
      mkdirSync(usual, { recursive: true });
      expect(homeCookie("omg_session", usual)).toEqual({ name: "omg_session", temporary: false });
      expect(new WebAccess(usual).cookie("tok")).toBe("omg_session=tok; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000");

      const persistentNonDefault = path.resolve(path.parse(os.tmpdir()).root, "omg-persistent-home-check");
      expect(homeCookie("omg_session", persistentNonDefault).temporary).toBe(false);
      expect(new WebAccess(persistentNonDefault).cookie("tok")).toMatch(
        /^omg_session_[0-9a-f]{8}=tok; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/,
      );
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(fakeProfile, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("a folder the page packs uploads with the web header and starts a project as it was", async () => {
    const cookie = await signIn();
    const picked = [
      { path: "index.html", file: new File(["<title>Drop</title>"], "index.html") },
      { path: "art/ship 1.png", file: new File([new Uint8Array([137, 80, 78, 71, 0, 255])], "ship 1.png") },
      { path: "说明.txt", file: new File(["你好"], "说明.txt") },
    ];
    const zip = await zipFiles(picked);
    const upload = (headers: Record<string, string>) => fetch(`${engine.url}/v1/uploads`, { method: "PUT", headers: { cookie, ...headers }, body: zip });
    expect((await upload({})).status).toBe(401);
    const sent = await upload({ "x-omg-web": "1" });
    const { path: file } = (await sent.json()) as { path: string };
    await tokenClient(home).run("project_new", { folder: "dropped", from: file });
    expect([readFileSync(path.join(home, "dropped/index.html"), "utf8"), [...readFileSync(path.join(home, "dropped/art/ship 1.png"))], readFileSync(path.join(home, "dropped/说明.txt"), "utf8"), existsSync(file)]).toEqual(["<title>Drop</title>", [137, 80, 78, 71, 0, 255], "你好", false]);
  });

  test("the page finds a project's files in the paths the engine gives, Windows' too", () => {
    expect(within("/games/ship", "/games/ship/assets/a.png")).toBe("assets/a.png");
    expect(within("/games/ship", "/games/ship-2/a.png")).toBeUndefined();
    expect(within("/games/ship", "/games/ship\\a.png")).toBeUndefined();
    expect(within("D:\\games\\ship", "D:\\games\\ship\\.ohmygame\\playtest\\1\\1.png")).toBe(".ohmygame/playtest/1/1.png");
    expect(within("D:\\games\\ship", "D:\\games\\ship/assets/a.png")).toBe("assets/a.png");
    expect(within("D:\\games\\ship", "d:/Games/Ship/assets\\a.png")).toBe("assets/a.png");
    expect(within("\\\\server\\games\\ship", "\\\\SERVER\\Games\\Ship/assets/a.png")).toBe("assets/a.png");
    expect(within("D:\\games\\ship", "D:\\games\\ship2\\a.png")).toBeUndefined();
    expect(pathName("D:\\games\\名字 QA\\ship")).toBe("ship");
    expect(pathName("C:\\Users\\Pat\\Game\\")).toBe("Game");
    expect(pathParent("D:\\games\\名字 QA\\ship")).toBe("D:\\games\\名字 QA");
    expect(pathParent("C:\\my-game")).toBe("C:\\");
    expect(pathName("\\\\server\\games\\ship")).toBe("ship");
    expect(pathParent("D:\\games\\名字 QA/ship")).toBe("D:\\games\\名字 QA");
    expect(pathName("/games/name\\with-backslash")).toBe("name\\with-backslash");
    expect(joinPath("C:\\Users\\Pat\\Games", "my-game")).toBe("C:\\Users\\Pat\\Games\\my-game");
    expect(joinPath("~/Games", "my-game")).toBe("~/Games/my-game");
    expect(samePath("C:\\Users\\Pat\\Game", "c:/users/pat/game/")).toBe(true);
    expect(samePath("/games/ship", "/games/Ship")).toBe(false);
    expect(cleanTypedPath('  "E:\\MyGame\\godot4-project\\3d\\metroidvania_soul"  ')).toBe("E:\\MyGame\\godot4-project\\3d\\metroidvania_soul");
    expect(cleanTypedPath(" '~/Games/foo' ")).toBe("~/Games/foo");
    expect(pathName("~\\Games\\my-game")).toBe("my-game");
    expect(pathParent("~\\Games\\my-game")).toBe("~\\Games");
    expect(pathParent("\\\\server\\share")).toBe("\\\\server\\share");
    expect(within("", "/any/path")).toBeUndefined();
    expect(within("/games/ship", "/games/ship/../other")).toBeUndefined();
    expect(isInvalidFolderName("../Other/Game")).toBe(true);
    expect(isInvalidFolderName("sub/game")).toBe(true);
    expect(isInvalidFolderName("CON")).toBe(true);
    expect(isInvalidFolderName("game.")).toBe(true);
    expect(isInvalidFolderName("my-game")).toBe(false);
  });

  test("GET /v1/files serves known projects' files only and honors ETag/304 and ?v= immutable caching", async () => {
    const game = path.join(home, "game");
    mkdirSync(path.join(game, "assets"), { recursive: true });
    const shipPath = path.join(game, "assets", "ship 1.png");
    writeFileSync(shipPath, "png");
    writeFileSync(path.join(game, "assets", "intro.mov"), "MOV");
    writeFileSync(path.join(home, "secret.txt"), "secret");
    const files = (root: string, file: string, extra: Record<string, string> = {}, headers: Record<string, string> = {}) =>
      fetch(`${engine.url}/v1/files?${new URLSearchParams({ root, path: file, ...extra })}`, { headers: { authorization: `Bearer ${engine.token}`, ...headers } });
    expect((await files(game, "assets/ship 1.png")).status).toBe(404);
    await tokenClient(game).run("project_init", {});

    // Unversioned request gets ETag + private, no-cache and honors If-None-Match -> 304.
    const image = await files(game, "assets/ship 1.png");
    const info = statSync(shipPath);
    const expectedVersion = `${Math.trunc(info.mtimeMs)}-${info.size}`;
    const expectedEtag = `W/"${info.size}-${Math.trunc(info.mtimeMs)}"`;
    expect([image.status, image.headers.get("content-type"), image.headers.get("etag"), image.headers.get("cache-control"), await image.text()]).toEqual([
      200,
      "image/png",
      expectedEtag,
      "private, no-cache",
      "png",
    ]);
    const notModified = await files(game, "assets/ship 1.png", {}, { "if-none-match": expectedEtag });
    expect([notModified.status, notModified.headers.get("etag"), notModified.headers.get("cache-control"), await notModified.text()]).toEqual([
      304,
      expectedEtag,
      "private, no-cache",
      "",
    ]);

    // Matching ?v= (including revision derived from project_assets and project_list) returns immutable caching.
    await tokenClient(game).run("project_cover", { image: "assets/ship 1.png" });
    await tokenClient(game).run("project_icon", { image: "assets/ship 1.png" });
    const listedProjects = ((await tokenClient(game).run("project_list", {})).data as { projects: { root: string; coverVersion?: string; iconVersion?: string }[] }).projects;
    const listedGame = listedProjects.find((item) => item.root === realpathSync(game))!;
    expect([listedGame.coverVersion, listedGame.iconVersion]).toEqual([expectedVersion, expectedVersion]);
    const listed = ((await tokenClient(game).run("project_assets", {})).data as { assets: { path: string; size: number; modifiedAt: string }[] }).assets;
    const shipAsset = listed.find((asset) => asset.path === "assets/ship 1.png")!;
    expect(`${Date.parse(shipAsset.modifiedAt)}-${shipAsset.size}`).toBe(expectedVersion);
    const immutable = await files(game, "assets/ship 1.png", { v: expectedVersion });
    expect([immutable.status, immutable.headers.get("etag"), immutable.headers.get("cache-control"), await immutable.text()]).toEqual([
      200,
      expectedEtag,
      "private, max-age=31536000, immutable",
      "png",
    ]);

    // Overwriting the file invalidates the old ?v= so a stale request never receives immutable, and project_list exposes the new revision.
    writeFileSync(shipPath, "png-updated");
    const bumped = new Date(Math.trunc(info.mtimeMs) + 2000);
    utimesSync(shipPath, bumped, bumped);
    const updatedInfo = statSync(shipPath);
    const updatedVersion = `${Math.trunc(updatedInfo.mtimeMs)}-${updatedInfo.size}`;
    const stale = await files(game, "assets/ship 1.png", { v: expectedVersion });
    expect([stale.status, stale.headers.get("cache-control"), await stale.text()]).toEqual([200, "private, no-cache", "png-updated"]);
    expect(stale.headers.get("etag")).not.toBe(expectedEtag);
    const listedAfterUpdate = ((await tokenClient(game).run("project_list", {})).data as { projects: { root: string; coverVersion?: string; iconVersion?: string }[] }).projects;
    const updatedGame = listedAfterUpdate.find((item) => item.root === realpathSync(game))!;
    expect([updatedGame.coverVersion, updatedGame.iconVersion]).toEqual([updatedVersion, updatedVersion]);
    const refreshed = await files(game, "assets/ship 1.png", { v: updatedVersion });
    expect([refreshed.status, refreshed.headers.get("cache-control")]).toEqual([200, "private, max-age=31536000, immutable"]);

    const clip = await files(game, "assets/intro.mov");
    expect([clip.status, clip.headers.get("content-type"), await clip.text()]).toEqual([200, "video/quicktime", "MOV"]);

    // HEAD /v1/files works for both bearer and cookie-only requests (needed by poster missing-file probes), returning empty bodies.
    const cookie = await signIn();
    const headBearer = await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: game, path: "assets/intro.mov" })}`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${engine.token}` },
    });
    expect([headBearer.status, headBearer.headers.get("content-type"), headBearer.headers.get("content-length"), headBearer.headers.get("accept-ranges"), await headBearer.text()]).toEqual([
      200,
      "video/quicktime",
      "3",
      "bytes",
      "",
    ]);
    const headCookie = await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: game, path: "assets/intro.mov" })}`, {
      method: "HEAD",
      headers: { cookie },
    });
    expect([headCookie.status, headCookie.headers.get("content-length"), await headCookie.text()]).toEqual([200, "3", ""]);
    const headMissing = await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: game, path: "assets/missing.mov" })}`, {
      method: "HEAD",
      headers: { cookie },
    });
    expect([headMissing.status, await headMissing.text()]).toEqual([404, ""]);

    // If-Range honors matching Last-Modified (-> 206) and falls back to full 200 on stale dates or weak ETags.
    const lastModified = clip.headers.get("last-modified");
    expect(lastModified).toBeTruthy();
    const validIfRange = await files(game, "assets/intro.mov", {}, { range: "bytes=0-1", "if-range": lastModified! });
    expect([validIfRange.status, validIfRange.headers.get("content-range"), await validIfRange.text()]).toEqual([206, "bytes 0-1/3", "MO"]);
    const staleIfRange = await files(game, "assets/intro.mov", {}, { range: "bytes=0-1", "if-range": "Mon, 01 Jan 2024 00:00:00 GMT" });
    expect([staleIfRange.status, staleIfRange.headers.has("content-range"), await staleIfRange.text()]).toEqual([200, false, "MOV"]);
    const weakIfRange = await files(game, "assets/intro.mov", {}, { range: "bytes=0-1", "if-range": clip.headers.get("etag")! });
    expect([weakIfRange.status, weakIfRange.headers.has("content-range"), await weakIfRange.text()]).toEqual([200, false, "MOV"]);

    expect((await files(game, "../secret.txt")).status).toBe(404);
    expect((await files(home, "secret.txt")).status).toBe(404);
  });

  test("GET /v1/files serves checkpoint media with Range support and blocks unsafe types or plugins", async () => {
    const game = path.join(home, "media-game");
    mkdirSync(path.join(game, "assets"), { recursive: true });
    writeFileSync(path.join(game, "assets", "hero.png"), "PNG-OLD");
    await tokenClient(game).run("project_init", {});

    const before = (await snapshot(game)).files;
    writeFileSync(path.join(game, "assets", "hero.png"), "PNG-NEW-DATA");
    writeFileSync(path.join(game, "assets", "bgm.mp3"), "ID3-AUDIO-BYTES");
    writeFileSync(path.join(game, "assets", "clip.mov"), "MOV-VIDEO-BYTES");
    writeFileSync(path.join(game, "index.html"), "<script>alert(1)</script>");
    const after = (await snapshot(game)).files;
    const checkpoint = await saveCheckpoint(game, before, after);

    // Working-tree deletion or mutation must not break historical checkpoint previews.
    rmSync(path.join(game, "assets", "bgm.mp3"));
    rmSync(path.join(game, "assets", "clip.mov"));
    writeFileSync(path.join(game, "assets", "hero.png"), "PNG-LATER");

    const fetchCp = (params: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: game, checkpoint, ...params })}`, {
        headers: { authorization: `Bearer ${engine.token}`, ...headers },
      });

    const audio = await fetchCp({ path: "assets/bgm.mp3", side: "after" });
    expect([
      audio.status,
      audio.headers.get("content-type"),
      audio.headers.get("accept-ranges"),
      audio.headers.get("x-content-type-options"),
      audio.headers.get("cache-control"),
      await audio.text(),
    ]).toEqual([200, "audio/mpeg", "bytes", "nosniff", "private, immutable", "ID3-AUDIO-BYTES"]);

    const range = await fetchCp({ path: "assets/bgm.mp3", side: "after" }, { range: "bytes=0-3" });
    expect([range.status, range.headers.get("content-range"), await range.text()]).toEqual([206, "bytes 0-3/15", "ID3-"]);
    expect((await fetchCp({ path: "assets/bgm.mp3", side: "after" }, { range: "bytes=99-100" })).status).toBe(416);

    const imgBefore = await fetchCp({ path: "assets/hero.png", side: "before" });
    const imgAfter = await fetchCp({ path: "assets/hero.png", side: "after" });
    expect([imgBefore.status, imgBefore.headers.get("content-type"), await imgBefore.text()]).toEqual([200, "image/png", "PNG-OLD"]);
    expect([imgAfter.status, imgAfter.headers.get("content-type"), await imgAfter.text()]).toEqual([200, "image/png", "PNG-NEW-DATA"]);
    const movAfter = await fetchCp({ path: "assets/clip.mov", side: "after" });
    expect([movAfter.status, movAfter.headers.get("content-type"), await movAfter.text()]).toEqual([200, "video/quicktime", "MOV-VIDEO-BYTES"]);

    // Unsafe extensions, plugin context, missing sides, and invalid ids/sides are rejected.
    expect((await fetchCp({ path: "index.html", side: "after" })).status).toBe(404);
    expect((await fetchCp({ path: "assets/bgm.mp3", side: "after", for: "plugin" })).status).toBe(404);
    expect((await fetchCp({ path: "assets/bgm.mp3", side: "before" })).status).toBe(404);
    expect((await fetchCp({ path: "assets/bgm.mp3", side: "now" })).status).toBe(404);
    expect((await fetchCp({ checkpoint: "../bad", path: "assets/bgm.mp3", side: "after" })).status).toBe(404);
  });

  test("a file removed before its stream opens returns 404 without an uncaught stream error", async () => {
    await engine.close();
    engine = await startEngine({
      home,
      modules: [
        ({ route }) => {
          route("cleared-media", (_url, response, request) => streamFile(path.join(home, "cleared.mp3"), 16, "audio/mpeg", response, request));
          return { async stop() {} };
        },
      ],
    });
    const authorization = `Bearer ${engine.token}`;
    for (const range of [undefined, "bytes=0-3"]) {
      const headers = { authorization, ...(range ? { range } : {}) };
      const response = await fetch(`${engine.url}/v1/cleared-media`, { headers });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found");
    }
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { authorization } })).status).toBe(200);
  });

  test("client-aborted video Range streams close cleanly without triggering onUnexpectedError", async () => {
    const big = path.join(home, "clip-4k.mp4");
    writeFileSync(big, Buffer.alloc(4 * 1024 * 1024, 0x42));
    const unexpected: unknown[] = [];
    const { EntryCatalog } = await import("../packages/engine/src/core/catalog.ts");
    const { EventLog } = await import("../packages/engine/src/core/events.ts");
    const { Jobs } = await import("../packages/engine/src/core/jobs.ts");
    const events = new EventLog();
    const catalog = new EntryCatalog("0.0.0");
    const jobs = new Jobs(events);
    const routes = new Map([["files", (_url: URL, res: import("node:http").ServerResponse, req?: import("node:http").IncomingMessage) => streamFile(big, 4 * 1024 * 1024, "video/mp4", res, req)]]);
    const srv = createEngineServer({ catalog, jobs, events, token: "tok", home, routes, onUnexpectedError: (cause) => unexpected.push(cause) });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = srv.address() as { port: number };
      await new Promise<void>((resolve) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/v1/files", headers: { authorization: "Bearer tok", range: "bytes=0-" } }, (res) => {
          expect(res.statusCode).toBe(206);
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => resolve());
        req.end();
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unexpected).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  test("chat steps: paths keep filenames sharp and shorten deep or external folders; chats from beta.5 get their tools' icons", () => {
    expect(["bash", "Bash", "bash: echo hello", "powershell: dir", "shell", "Ran npm test"].map(icon)).toEqual(Array(6).fill(Terminal));
    expect(["read", "Read", "read: game.js", "opencode_native_tools__read", "ls"].map(icon)).toEqual(Array(5).fill(FileText));
    expect(["edit", "Write", "edit: game.js", "apply_patch", "MultiEdit"].map(icon)).toEqual(Array(5).fill(Pencil));
    expect(["grep", "Glob", "WebSearch"].map(icon)).toEqual(Array(3).fill(Search));
    expect(["ohmygame/gen_image", "Generated an image"].map(icon)).toEqual(Array(2).fill(WandSparkles));
    expect(["someone/odd_tool", "todo"].map(icon)).toEqual([Bolt, Bolt]);
    expect(formatTargetPath("src/data.js")).toEqual({ name: "data.js", dir: "src" });
    expect(formatTargetPath("../../.gemini/antigravity-cli/brain/SKILL.md")).toEqual({ name: "SKILL.md", dir: "…/brain" });
    expect(formatTargetPath("packages/engine/src/chat/acp.ts")).toEqual({ name: "acp.ts", dir: "…/src/chat" });
    expect(formatTargetPath("C:\\Users\\pat\\project\\src\\game.js")).toEqual({ name: "game.js", dir: "…/src" });
    expect(formatTargetPath("a/one.js, b/two.js")).toEqual({ name: "one.js, two.js" });
    expect(formatTargetPath("AGENTS.md")).toEqual({ name: "AGENTS.md" });
    expect(stepProjectFile({ action: "read", target: ".tmp/order/app.jpg" })).toBe(".tmp/order/app.jpg");
    expect(stepProjectFile({ action: "read", target: "./assets/hero.PNG" })).toBe("assets/hero.PNG");
    expect(stepProjectFile({ action: "read", target: "assets\\icon.svg" })).toBe("assets/icon.svg");
    expect(stepProjectFile({ action: "edit", target: "./src/main.ts" })).toBe("src/main.ts");
    expect(stepProjectFile({ action: "command", target: "cat assets/hero.png" })).toBeUndefined();
    for (const outside of ["/tmp/a.png", "../outside.png", "a/../../outside.png", "~/Desktop/a.png", "C:\\tmp\\a.png", "\\\\server\\share\\a.png", "https://example.com/a.png", "a.png, b.png", "."]) {
      expect(stepProjectFile({ action: "read", target: outside })).toBeUndefined();
    }
  });

  test("markdown projectFile resolves baseDir relative links, preserves .ohmygame paths, and blocks escapes", () => {
    const known = new Set(["assets/hero.png", "docs/design.md", "docs/notes.md", "README.md"]);
    expect(projectFile("../assets/hero.png", "/game", "docs/")).toBe("assets/hero.png");
    expect(projectFile("./notes.md", "/game", "docs/")).toBe("docs/notes.md");
    expect(projectFile("notes.md", "/game", "docs/", known)).toBe("docs/notes.md");
    expect(projectFile("assets/hero.png", "/game", "docs/", known)).toBe("assets/hero.png");
    expect(projectFile(".ohmygame/media/gen/boss.png", "/game", "docs/")).toBe(".ohmygame/media/gen/boss.png");
    expect(projectFile("../.ohmygame/media/gen/boss.png", "/game", "docs/")).toBe(".ohmygame/media/gen/boss.png");
    expect(projectFile("../../secret.txt", "/game", "docs/")).toBeUndefined();
    expect(projectFile("/game/src/main.js", "/game", "docs/")).toBe("src/main.js");
    expect(projectFile("file:///C:/Users/Pat/game/assets/hero.png", "C:\\Users\\Pat\\game", "docs/")).toBe("assets/hero.png");
    expect(projectFile("https://example.com/a.png", "/game", "docs/")).toBeUndefined();
  });

  test("markdown inline parses angle-bracket links, bare URLs, balanced parens, and keeps code/streaming/unsafe inputs safe", () => {
    const authUrl = "https://example.test/creator?_withType=true&tab_name=ai_workshop&space=%22ai_ext_personal%22&cli_auth=TOKEN-1#done";

    // Angle-bracketed Markdown links, bare URLs, and <url> autolinks all produce validated webLinks preserving encoding.
    expect(parseInline(`打开[链接](<${authUrl}>)，或者直接访问：`)).toEqual([
      { kind: "text", text: "打开" },
      { kind: "webLink", href: authUrl, children: [{ kind: "text", text: "链接" }] },
      { kind: "text", text: "，或者直接访问：" },
    ]);
    expect(parseInline(authUrl)).toEqual([
      { kind: "webLink", href: authUrl, children: [{ kind: "text", text: authUrl }] },
    ]);
    expect(parseInline(`See <${authUrl}> now.`)).toEqual([
      { kind: "text", text: "See " },
      { kind: "webLink", href: authUrl, children: [{ kind: "text", text: authUrl }] },
      { kind: "text", text: " now." },
    ]);

    // Bare URLs stop at CJK/English punctuation and unmatched closing brackets while keeping balanced parentheses inside the URL.
    expect(parseInline("请打开https://example.test/a，然后确认（https://example.test/b）。")).toEqual([
      { kind: "text", text: "请打开" },
      { kind: "webLink", href: "https://example.test/a", children: [{ kind: "text", text: "https://example.test/a" }] },
      { kind: "text", text: "，然后确认（" },
      { kind: "webLink", href: "https://example.test/b", children: [{ kind: "text", text: "https://example.test/b" }] },
      { kind: "text", text: "）。" },
    ]);
    expect(parseInline("请看(https://example.test/a)后再试")).toEqual([
      { kind: "text", text: "请看(" },
      { kind: "webLink", href: "https://example.test/a", children: [{ kind: "text", text: "https://example.test/a" }] },
      { kind: "text", text: ")后再试" },
    ]);
    expect(parseInline("See (https://en.wikipedia.org/wiki/Rust_(programming_language)).")).toEqual([
      { kind: "text", text: "See (" },
      {
        kind: "webLink",
        href: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
        children: [{ kind: "text", text: "https://en.wikipedia.org/wiki/Rust_(programming_language)" }],
      },
      { kind: "text", text: ")." },
    ]);

    // Explicit Markdown links support balanced parens, escaped parens, optional titles, uppercase schemes, and formatted labels.
    expect(parseInline('[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language) "Wiki")')).toEqual([
      {
        kind: "webLink",
        href: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
        children: [{ kind: "text", text: "Rust" }],
      },
    ]);
    expect(parseInline("[fn](https://example.test/a\\(b\\))")).toEqual([
      { kind: "webLink", href: "https://example.test/a(b)", children: [{ kind: "text", text: "fn" }] },
    ]);
    expect(parseInline("[`API`](HTTPS://Example.Test/Path)")).toEqual([
      { kind: "webLink", href: "https://Example.Test/Path", children: [{ kind: "code", text: "API" }] },
    ]);
    expect(parseInline("**[bold link](<https://example.test/x>)**")).toEqual([
      { kind: "strong", children: [{ kind: "webLink", href: "https://example.test/x", children: [{ kind: "text", text: "bold link" }] }] },
    ]);
    // Unmatched parens before a link title are rejected instead of producing a broken link destination.
    expect(parseInline('[bad](https://example.test/a(b "title")')).toEqual([
      { kind: "text", text: '[bad](https://example.test/a(b "title")' },
    ]);

    // Local file links (including angle-bracket paths with spaces and Windows backslashes/parens) stay `link` tokens intact.
    expect(parseInline("[ship](<assets/my ship.png>) and [hero](C:\\game\\assets\\(draft)\\hero.png)")).toEqual([
      { kind: "link", target: "assets/my ship.png", raw: "[ship](<assets/my ship.png>)", children: [{ kind: "text", text: "ship" }] },
      { kind: "text", text: " and " },
      {
        kind: "link",
        target: "C:\\game\\assets\\(draft)\\hero.png",
        raw: "[hero](C:\\game\\assets\\(draft)\\hero.png)",
        children: [{ kind: "text", text: "hero" }],
      },
    ]);

    // Formatting delimiters skip links/titles/escapes and handle combined strong+emphasis cleanly.
    expect(parseInline("*[docs](https://example.test/a*b)*")).toEqual([
      { kind: "em", children: [{ kind: "webLink", href: "https://example.test/a*b", children: [{ kind: "text", text: "docs" }] }] },
    ]);
    expect(parseInline('**[docs](https://example.test "a**b")**')).toEqual([
      { kind: "strong", children: [{ kind: "webLink", href: "https://example.test", children: [{ kind: "text", text: "docs" }] }] },
    ]);
    expect(parseInline("***abc*** **bold *em*** **bold***italic* \\*literal\\*")).toEqual([
      { kind: "strong", children: [{ kind: "em", children: [{ kind: "text", text: "abc" }] }] },
      { kind: "text", text: " " },
      { kind: "strong", children: [{ kind: "text", text: "bold " }, { kind: "em", children: [{ kind: "text", text: "em" }] }] },
      { kind: "text", text: " " },
      { kind: "strong", children: [{ kind: "text", text: "bold" }] },
      { kind: "em", children: [{ kind: "text", text: "italic" }] },
      { kind: "text", text: " *literal*" },
    ]);
    // Trailing backslashes inside code spans and Windows UNC paths in plain text stay intact.
    expect(parseInline("`C:\\temp\\` and `curl https://x.test` on \\\\server\\share\\folder")).toEqual([
      { kind: "code", text: "C:\\temp\\" },
      { kind: "text", text: " and " },
      { kind: "code", text: "curl https://x.test" },
      { kind: "text", text: " on \\\\server\\share\\folder" },
    ]);

    // Security, privacy, and code-span invariants: unsafe schemes, empty/blank labels, remote images, code spans, and nested links stay safe.
    for (const invalid of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "https://", "https://.", "https://..", "http://:8080", "https://example.test/a b"]) {
      expect(parseHttpUrl(invalid)).toBeUndefined();
    }
    expect(parseInline("[xss](javascript:alert(1))")).toEqual([
      { kind: "link", target: "javascript:alert(1)", raw: "[xss](javascript:alert(1))", children: [{ kind: "text", text: "xss" }] },
    ]);
    expect(parseInline("![tracker](https://example.test/pixel.png)")).toEqual([
      { kind: "image", target: "https://example.test/pixel.png", alt: "tracker", raw: "![tracker](https://example.test/pixel.png)" },
    ]);
    expect(parseInline("[](https://example.test/a) [   ](https://example.test/b)")).toEqual([
      { kind: "text", text: "[](https://example.test/a) [   ](https://example.test/b)" },
    ]);
    expect(parseInline("`https://example.test/code` and `` `https://example.test/nested` ``")).toEqual([
      { kind: "code", text: "https://example.test/code" },
      { kind: "text", text: " and " },
      { kind: "code", text: "`https://example.test/nested`" },
    ]);
    expect(parseInline("[see https://a.test](https://b.test)")).toEqual([
      { kind: "webLink", href: "https://b.test", children: [{ kind: "text", text: "see https://a.test" }] },
    ]);

    // Scheme-less loopback host:port URLs work in prose, explicit Markdown links, autolinks, and plain command output,
    // without turning non-HTTP schemes, usernames, subdomains, missing/invalid ports, or inline code spans into links.
    expect(parseLocalUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(parseLocalUrl("localhost:80")).toBe("http://localhost:80");
    expect(parseLocalUrl("localhost:80/app")).toBe("http://localhost:80/app");
    expect(parseLocalUrl("LOCALHOST:4173/demo?x=1#top")).toBe("http://localhost:4173/demo?x=1#top");
    expect(parseLocalUrl("127.0.0.1:80/play")).toBe("http://127.0.0.1:80/play");
    expect(parseLocalUrl("127.0.0.1:3000/play")).toBe("http://127.0.0.1:3000/play");
    expect(parseLocalUrl("[::1]:80/")).toBe("http://[::1]:80/");
    expect(parseLocalUrl("[::1]:8080/app")).toBe("http://[::1]:8080/app");
    for (const invalidLocal of ["localhost", "localhost/demo", "localhost:0", "localhost:70000", "localhost:abc", "127.0.0.1", "example.com:8080", "javascript:alert(1)"]) {
      expect(parseLocalUrl(invalidLocal)).toBeUndefined();
    }
    expect(parseInline("打开 localhost:5173/demo，或看 (127.0.0.1:3000/play) 和 [::1]:8080。")).toEqual([
      { kind: "text", text: "打开 " },
      { kind: "webLink", href: "http://localhost:5173/demo", children: [{ kind: "text", text: "localhost:5173/demo" }] },
      { kind: "text", text: "，或看 (" },
      { kind: "webLink", href: "http://127.0.0.1:3000/play", children: [{ kind: "text", text: "127.0.0.1:3000/play" }] },
      { kind: "text", text: ") 和 " },
      { kind: "webLink", href: "http://[::1]:8080", children: [{ kind: "text", text: "[::1]:8080" }] },
      { kind: "text", text: "。" },
    ]);
    expect(parseInline("[demo](localhost:5173/app) and <127.0.0.1:4173>")).toEqual([
      { kind: "webLink", href: "http://localhost:5173/app", children: [{ kind: "text", text: "demo" }] },
      { kind: "text", text: " and " },
      { kind: "webLink", href: "http://127.0.0.1:4173", children: [{ kind: "text", text: "127.0.0.1:4173" }] },
    ]);
    for (const untouched of ["ws://localhost:5173", "user@localhost:5173", "foo.localhost:5173", "bar-localhost:5173", "bind:localhost:5173", "localhost"]) {
      expect(parseInline(untouched)).toEqual([{ kind: "text", text: untouched }]);
    }
    expect(parseInline("`localhost:5173`")).toEqual([{ kind: "code", text: "localhost:5173" }]);
    expect(splitPlainTextUrls("  ➜  Local:   http://localhost:5173/\n  ➜  Alt:     localhost:4173/demo?v=1\nServing (http://127.0.0.1:8000/).")).toEqual([
      { kind: "text", text: "  ➜  Local:   " },
      { kind: "webLink", text: "http://localhost:5173/", href: "http://localhost:5173/" },
      { kind: "text", text: "\n  ➜  Alt:     " },
      { kind: "webLink", text: "localhost:4173/demo?v=1", href: "http://localhost:4173/demo?v=1" },
      { kind: "text", text: "\nServing (" },
      { kind: "webLink", text: "http://127.0.0.1:8000/", href: "http://127.0.0.1:8000/" },
      { kind: "text", text: ")." },
    ]);
    expect(splitPlainTextUrls("plain output without links")).toEqual([{ kind: "text", text: "plain output without links" }]);

    // Every incomplete streaming prefix of links, images, and code spans avoids premature active links.
    const hasInteractiveNode = (nodes: ReturnType<typeof parseInline>): boolean =>
      nodes.some((node) => node.kind === "webLink" || node.kind === "link" || node.kind === "image" || ("children" in node && hasInteractiveNode(node.children)));
    for (const streaming of [
      '[link](<https://example.test/p> "title")',
      "![alt](<https://example.test/p>)",
      "![alt](https://example.test/p)",
      "`curl **https://example.test/**`",
      "`[link](https://example.test/p)`",
      "`https://example.test/code`",
    ]) {
      for (let len = 1; len < streaming.length; len++) {
        expect(hasInteractiveNode(parseInline(streaming.slice(0, len)))).toBe(false);
      }
    }
    for (const partial of [
      "[链接](<https://example.test/auth",
      "[链接](https://example.test/auth",
      "[链接]( https://example.test/auth",
      "[go](https://a.test/?next=https://b.test",
      "[https://shown.test](https://actual.test",
      "<https://example.test/auth",
      "`curl https://example.test/auth",
      "foohttps://example.test/auth",
    ]) {
      expect(parseInline(partial)).toEqual([{ kind: "text", text: partial }]);
    }

    // Existing emphasis and math spacing remain intact, and adversarial unmatched delimiters stay linear-time.
    expect(parseInline("**bold `a*b` text** *em* ~~old~~ 2 * 3 * 4")).toEqual([
      { kind: "strong", children: [{ kind: "text", text: "bold " }, { kind: "code", text: "a*b" }, { kind: "text", text: " text" }] },
      { kind: "text", text: " " },
      { kind: "em", children: [{ kind: "text", text: "em" }] },
      { kind: "text", text: " " },
      { kind: "del", children: [{ kind: "text", text: "old" }] },
      { kind: "text", text: " 2 * 3 * 4" },
    ]);
    const startedAt = performance.now();
    parseInline("[".repeat(1200) + "`".repeat(1200));
    parseInline("[x](".repeat(4000));
    parseInline("[x](".repeat(4000) + ")");
    parseInline("https://example.test/a" + ")".repeat(2000));
    parseInline("*a ".repeat(1500));
    parseInline("1,".repeat(4000));
    parseInline("l,".repeat(4000));
    splitPlainTextUrls("1,".repeat(4000));
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  test("previewErrorFile maps bridge locations back to project files", () => {
    const files = [{ path: "game.js" }, { path: "src/Main.js" }];
    expect(previewErrorFile("/game.js:42", files)).toBe("game.js");
    expect(previewErrorFile("/src/main.js:12:5", files)).toBe("src/Main.js");
    expect(previewErrorFile("/src/Main.js?t=1:12", files)).toBe("src/Main.js");
    expect(previewErrorFile("/dist/bundle.js:1", files)).toBeUndefined();
    expect(previewErrorFile("https://cdn.example/lib.js:1", files)).toBeUndefined();

    // Project HTML subpage resolution respects the active served root and blocks engine/git internals.
    expect(previewPagePath("demos/boss.html")).toBe("demos/boss.html");
    expect(previewPagePath("reports/result.HTM")).toBe("reports/result.HTM");
    expect(previewPagePath("src/main.ts")).toBeUndefined();
    expect(previewPagePath("../outside.html")).toBeUndefined();
    expect(previewPagePath(".git/index.html")).toBeUndefined();
    expect(previewPagePath(".ohmygame/chats/1/files/a.html")).toBeUndefined();
    expect(previewPagePath(".ohmygame/build/web/index.html")).toBeUndefined();
    expect(previewPagePath("dist/report.html", "dist")).toBe("report.html");
    expect(previewPagePath("dist/nested/demo.html", "dist")).toBe("nested/demo.html");
    expect(previewPagePath("Dist/report.html", "dist")).toBeUndefined();
    expect(previewPagePath("src/demo.html", "dist")).toBeUndefined();
    expect(previewPagePath("dist-extra/demo.html", "dist")).toBeUndefined();
    expect(previewPagePath(".ohmygame/build/web/demo.html", ".ohmygame/build/web")).toBe("demo.html");
    expect(previewPageUrl("http://localhost:51234/", "demos/my stage/演示.html")).toBe("http://localhost:51234/demos/my%20stage/%E6%BC%94%E7%A4%BA.html");
    expect(previewPageUrl("http://localhost:51234/", undefined)).toBe("http://localhost:51234/");
    expect(previewPageUrl(undefined, "demos/boss.html")).toBeUndefined();

    // Project file targets preserve safe `?query`/`#hash` suffixes and classify HTML / binary deliverables accurately.
    expect(projectFileTarget("reports/audit.html?tab=2#section-3", "/proj")).toEqual({ file: "reports/audit.html", suffix: "?tab=2#section-3" });
    expect(projectFileTarget("release/offline.html", "/proj")).toEqual({ file: "release/offline.html" });
    expect(appendDocumentSuffix("http://localhost:53142/audit.html", "?tab=2#section-3")).toBe("http://localhost:53142/audit.html?tab=2#section-3");
    expect(appendDocumentSuffix("http://localhost:53142/audit.html", "//evil.test/x")).toBe("http://localhost:53142/audit.html");
    expect(appendDocumentSuffix("http://localhost:53142/audit.html", "/other.html")).toBe("http://localhost:53142/audit.html");

    expect(isPreviewableHtmlFile("release/offline.html")).toBe(true);
    expect(isPreviewableHtmlFile("reports/result.HTM")).toBe(true);
    expect(isPreviewableHtmlFile(".git/index.html")).toBe(false);
    expect(isPreviewableHtmlFile(".ohmygame/build/web/index.html")).toBe(false);
    expect(isPreviewableHtmlFile("node_modules/pkg/index.html")).toBe(false);
    expect(isPreviewableHtmlFile("src/main.ts")).toBe(false);
    expect(isDownloadableArtifact("release/game-mac.dmg")).toBe(true);
    expect(isDownloadableArtifact("release/game-win.zip")).toBe(true);
    expect(isDownloadableArtifact("release/game.html")).toBe(false);
    expect(isAppBundle("release/MyGame.app")).toBe(true);
    expect(isAppBundle("release/MyGame.dmg")).toBe(false);

    // Authoritative HTML role classification distinguishes main game entries, bundler templates, and independent documents.
    expect(classifyProjectHtml("index.html", { previewResolved: true, hasMainPage: true })).toBe("game-entry");
    expect(classifyProjectHtml("dist/index.html", { served: "dist", previewResolved: true, hasMainPage: true })).toBe("game-entry");
    expect(classifyProjectHtml("index.html", { served: "dist", previewResolved: true, hasMainPage: true })).toBe("source-template");
    expect(classifyProjectHtml("src/index.html", { served: "dist", previewResolved: true, hasMainPage: true })).toBe("source-template");
    expect(classifyProjectHtml("release/offline.html", { served: "dist", previewResolved: true, hasMainPage: true })).toBe("document");
    expect(classifyProjectHtml("dist/demo.html", { served: "dist", previewResolved: true, hasMainPage: true })).toBe("document");
    expect(classifyProjectHtml("reports/audit.html", { pluginProject: true })).toBe("document");
    expect(classifyProjectHtml("reports/audit.html", { taptapMaker: true })).toBe("document");
    expect(classifyProjectHtml(".ohmygame/build/web/sub.html", { served: ".ohmygame/build/web", previewResolved: true, hasMainPage: true })).toBe("game-subpage");
    expect(classifyProjectHtml(".git/index.html", { previewResolved: true, hasMainPage: true })).toBe("unsupported");

    // Imported ZIP/folder slugs never collapse to "-", ".", or "..".
    expect(slugOf("我的游戏.zip")).toBe("my-game");
    expect(slugOf("我的游戏")).toBe("my-game");
    expect(slugOf("..zip")).toBe("my-game");
    expect(slugOf("...zip")).toBe("my-game");
    expect(slugOf(".")).toBe("my-game");
    expect(slugOf("..")).toBe("my-game");
    expect(slugOf("---.zip")).toBe("my-game");
    expect(slugOf("Space Invaders!.zip")).toBe("Space-Invaders");
  });

  test("IME composition keys are detected, including WebKit's keyCode 229 Enter after compositionend", () => {
    expect(isComposing({ key: "Enter", keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    // Standard browsers: isComposing is true during IME confirmation.
    expect(isComposing({ key: "Enter", keyCode: 229, nativeEvent: { isComposing: true, keyCode: 229 } })).toBe(true);
    // macOS WebKit (Safari / WKWebView): compositionend fires before keydown, leaving isComposing false while keyCode is 229.
    expect(isComposing({ key: "Enter", keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isComposing({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isComposing({ key: "Process", isComposing: false })).toBe(true);
    expect(isComposing({ key: "Escape", keyCode: 229, isComposing: false })).toBe(true);
    expect(isComposing({ key: "Escape", keyCode: 27, isComposing: false })).toBe(false);
  });

  test("Markdown blocks keep ordered list numbering across nested sub-lists, blank lines, and interruptions", () => {
    // Ordered list with indented sub-bullets and blank lines stays one continuous <ol> with nested <ul> children.
    expect(
      blocks([
        "1. First item",
        "   - Sub note A",
        "   - Sub note B",
        "",
        "2. Second item",
        "   - Sub note C",
        "3. Third item",
      ].join("\n")),
    ).toEqual([
      {
        kind: "ol",
        items: [
          { lines: ["First item"], children: [{ kind: "ul", items: [{ lines: ["Sub note A"], children: [] }, { lines: ["Sub note B"], children: [] }] }] },
          { lines: ["Second item"], children: [{ kind: "ul", items: [{ lines: ["Sub note C"], children: [] }] }] },
          { lines: ["Third item"], children: [] },
        ],
      },
    ]);

    // Unindented bullets or code blocks between numbered items preserve the resumed `start` number instead of resetting to 1.
    expect(
      blocks([
        "1. First",
        "- Flat note",
        "2. Second",
        "",
        "```js",
        "ok();",
        "```",
        "",
        "3. Third",
      ].join("\n")),
    ).toEqual([
      { kind: "ol", items: [{ lines: ["First"], children: [] }] },
      { kind: "ul", items: [{ lines: ["Flat note"], children: [] }] },
      { kind: "ol", start: 2, items: [{ lines: ["Second"], children: [] }] },
      { kind: "code", lang: "js", lines: ["ok();"] },
      { kind: "ol", start: 3, items: [{ lines: ["Third"], children: [] }] },
    ]);

    // Assistant-only chat directives (`::browser-complete{title="..."}`) parse only when opted in, stay literal in docs/code fences/partial streams, and strip cleanly on copy.
    const sampleDirective = [
      '::browser-complete{title="Checked file picker access"}',
      "Done.",
      "```md",
      '::browser-complete{title="Inside code fence"}',
      "```",
      '::browser-complete{title="Unfinished stream',
    ].join("\n");
    expect(blocks(sampleDirective)).toEqual([
      { kind: "p", lines: ['::browser-complete{title="Checked file picker access"}', "Done."] },
      { kind: "code", lang: "md", lines: ['::browser-complete{title="Inside code fence"}'] },
      { kind: "p", lines: ['::browser-complete{title="Unfinished stream'] },
    ]);
    expect(blocks(sampleDirective, { directives: true })).toEqual([
      { kind: "directive", name: "browser-complete", title: "Checked file picker access" },
      { kind: "p", lines: ["Done."] },
      { kind: "code", lang: "md", lines: ['::browser-complete{title="Inside code fence"}'] },
      { kind: "p", lines: ['::browser-complete{title="Unfinished stream'] },
    ]);
    expect(stripChatDirectives(sampleDirective)).toBe(
      ["Done.", "```md", '::browser-complete{title="Inside code fence"}', "```", '::browser-complete{title="Unfinished stream'].join("\n"),
    );

    // Aggregator models (OhMyGame, OpenRouter) resolve to their maker's icon key and fall back to the aggregator.
    expect(modelIconProvider("ohmygame", "ohmygame/anthropic/claude-sonnet-4-5")).toBe("anthropic");
    expect(modelIconProvider("ohmygame", "ohmygame/claude-opus-4-6")).toBe("anthropic");
    expect(modelIconProvider("ohmygame", "ohmygame/gpt-5.4")).toBe("openai");
    expect(modelIconProvider("ohmygame", "ohmygame/o4-mini")).toBe("openai");
    expect(modelIconProvider("ohmygame", "ohmygame/gpt-image-1")).toBe("openai");
    expect(modelIconProvider("ohmygame", "ohmygame/gemini-2.5-pro")).toBe("google");
    expect(modelIconProvider("ohmygame", "ohmygame/deepseek-r1")).toBe("deepseek");
    expect(modelIconProvider("ohmygame", "ohmygame/moonshotai/kimi-k2")).toBe("moonshot");
    expect(modelIconProvider("ohmygame", "ohmygame/Gen-2.5-Medium")).toBe("hyper3d");
    expect(modelIconProvider("ohmygame", "ohmygame/custom-model")).toBe("ohmygame");
    expect(modelIconProvider("openrouter", "openrouter/x-ai/grok-4")).toBe("xai");
    expect(modelIconProvider("openrouter", "openrouter/z-ai/glm-4.6")).toBe("zai");
    expect(modelIconProvider("openrouter", "openrouter/bytedance-seed/seedream-5-0-lite")).toBe("volcengine");
    expect(modelIconProvider("openrouter", "openrouter/unknown/foo")).toBe("openrouter");
    // New Pi gateways, token plans, and cloud providers resolve upstream makers and fall back to their vendor icon.
    expect(modelIconProvider("vercel-ai-gateway", "vercel-ai-gateway/anthropic/claude-sonnet-4-6")).toBe("anthropic");
    expect(modelIconProvider("opencode", "opencode/claude-opus-4-5")).toBe("anthropic");
    expect(modelIconProvider("opencode-go", "opencode-go/unknown-model")).toBe("opencode");
    expect(modelIconProvider("qwen-token-plan-cn", "qwen-token-plan-cn/deepseek-v4-pro")).toBe("deepseek");
    expect(modelIconProvider("qwen-token-plan-cn", "qwen-token-plan-cn/unknown")).toBe("qwen");
    expect(modelIconProvider("cloudflare-ai-gateway", "cloudflare-ai-gateway/unknown")).toBe("cloudflare");
    expect(modelIconProvider("openai-codex")).toBe("codex");
    expect(modelIconProvider("google-ai-ultra")).toBe("google");
    expect(modelIconProvider("kimi-coding")).toBe("kimi-coding");
    // Direct providers and agents keep their own mark.
    expect(modelIconProvider("claude", "ohmygame/claude-sonnet-4-5")).toBe("claude");
    expect(modelIconProvider("anthropic", "claude-sonnet-4-5")).toBe("anthropic");
    // A region Pi has as a provider of its own wears its maker's mark.
    expect(modelIconProvider("minimax-cn")).toBe("minimax");
    expect(modelIconProvider("zai-coding-cn", "zai-coding-cn/glm-5.3")).toBe("zhipu");
    expect(modelIconProvider("ohmygame")).toBe("ohmygame");

    // Model display names strip redundant namespace prefixes without altering human titles.
    expect(displayModelName("openai/gpt-5.4", { provider: "ohmygame", modelId: "ohmygame/openai/gpt-5.4" })).toBe("gpt-5.4");
    expect(displayModelName("anthropic/claude-sonnet-4-6", { provider: "ohmygame", modelId: "ohmygame/anthropic/claude-sonnet-4-6" })).toBe("claude-sonnet-4-6");
    expect(displayModelName("accounts/fireworks/models/deepseek-r1")).toBe("deepseek-r1");
    expect(displayModelName("Anthropic: Claude Sonnet 4.6", { provider: "openrouter", modelId: "openrouter/anthropic/claude-sonnet-4.6" })).toBe("Claude Sonnet 4.6");
    expect(displayModelName("Z.AI: GLM 4.6", { provider: "openrouter", modelId: "openrouter/z-ai/glm-4.6" })).toBe("GLM 4.6");
    expect(displayModelName("Mistral AI: Mistral Large", { provider: "openrouter", modelId: "openrouter/mistralai/mistral-large" })).toBe("Mistral Large");
    expect(displayModelName("Meta: Llama 4 Maverick", { provider: "openrouter", modelId: "openrouter/meta-llama/llama-4-maverick" })).toBe("Llama 4 Maverick");
    // Unknown-icon vendors keep their colon prefix so the maker stays visible.
    expect(displayModelName("Cohere: Command A", { provider: "openrouter", modelId: "openrouter/cohere/command-a" })).toBe("Cohere: Command A");
    expect(displayModelName("GPT-4o / Mini")).toBe("GPT-4o / Mini");
    // Media models drop leading provider and aggregator vendor prefixes when unlabeled or raw-slugged.
    expect(mediaModelName({ name: "fal/flux-schnell" })).toBe("flux-schnell");
    expect(mediaModelName({ name: "openai/gpt-image-2.5-flare" })).toBe("gpt-image-2.5-flare");
    expect(mediaModelName({ name: "gemini/gemini-nano-banana-2.1" })).toBe("gemini-nano-banana-2.1");
    expect(mediaModelName({ name: "ohmygame/openai/gpt-image-1", label: "openai/gpt-image-1" })).toBe("gpt-image-1");
    expect(mediaModelName({ name: "openrouter/openai/gpt-image-2.5-flare", label: "GPT Image 2.5 Flare" })).toBe("GPT Image 2.5 Flare");
    expect(mediaModelName({ name: "codex/codex-image", label: "Codex Image" })).toBe("Codex Image");
    expect(mediaModelName({ name: "antigravity/antigravity-image", label: "Antigravity Image" })).toBe("Antigravity Image");
    expect(providerLabel("antigravity")).toBe("Antigravity");
    expect(providerLabel("fal")).toBe("fal.ai");
    expect(providerLabel("ohmygame")).toBe("OhMyGame");
    expect(providerLabel("minimax-cn")).toBe("MiniMax (China)");
    expect(providerLabel("zai-coding-cn")).toBe("Zhipu");
    expect(providerLabel("opencode")).toBe("OpenCode Zen");
    expect(providerLabel("opencode-go")).toBe("OpenCode Go");
    expect(providerLabel("vercel-ai-gateway")).toBe("Vercel AI Gateway");
    expect(providerLabel("kimi-coding")).toBe("Kimi For Coding");

    // Default panels per project front, and clean starts for newly created projects.
    expect(defaultLayout("game").center).toMatchObject({ panels: ["game", "canvas"], active: "game" });
    expect(defaultLayout("canvas").center).toMatchObject({ panels: ["canvas", "assets"], active: "canvas" });
    expect(defaultLayout("plugin", ["page:main"]).center).toMatchObject({ panels: ["page:main", "plugin"], active: "page:main" });

    // A customized previous project's layout never bleeds into a newly created project (`made = true`).
    const customGame = {
      ...defaultLayout("game"),
      center: { panels: ["files" as const, "game" as const], active: "files" as const, size: 0 },
      right: { panels: ["design" as const], active: "design" as const, size: 320 },
    };
    expect(resolveLayout(customGame, customGame, defaultLayout("game"), true)).toEqual(defaultLayout("game"));
    expect(resolveLayout(undefined, customGame, defaultLayout("canvas"), true)).toEqual(defaultLayout("canvas"));

    // An imported game project (`made = false`) inherits a compatible game layout, but ignores an assets layout missing `game`.
    const inherited = resolveLayout(undefined, customGame, defaultLayout("game"), false);
    expect(inherited.center).toMatchObject({ panels: ["files", "game"], active: "game" });
    expect(inherited.right.panels).toEqual(["design"]);
    expect(resolveLayout(undefined, defaultLayout("canvas"), defaultLayout("game"), false)).toEqual(defaultLayout("game"));

    // Legacy saved layouts containing the removed "browser" panel drop it cleanly and repair `active`.
    const legacySaved = JSON.stringify({
      version: LAYOUT_VERSION,
      layout: {
        left: { panels: ["chat"], active: "chat", size: 380 },
        center: { panels: ["game", "browser"], active: "browser", size: 0 },
        right: { panels: ["browser"], active: "browser", size: 320 },
        bottom: { panels: [], size: 240 },
      },
    });
    const parsedLegacy = parseLayout(legacySaved);
    expect(parsedLegacy?.center).toEqual({ panels: ["game"], active: "game", size: 0 });
    expect(parsedLegacy?.right).toEqual({ panels: [], size: 320 });
    expect(visiblePanels(parsedLegacy!)).toEqual(["chat", "game"]);
    expect(
      parseLayout(
        JSON.stringify({
          version: LAYOUT_VERSION,
          layout: {
            left: { panels: [], size: 380 },
            center: { panels: ["browser"], active: "browser", size: 0 },
            right: { panels: [], size: 280 },
            bottom: { panels: [], size: 240 },
          },
        }),
      ),
    ).toBeUndefined();

    // Sidebar project navigation keeps stable spatial order (pinned, then addedAt descending + manual order),
    // never reshuffling when an older project's lastUsedAt moves ahead.
    const alpha = { root: "/g/alpha", addedAt: "2026-12-01T00:00:00.000Z" };
    const beta = { root: "/g/beta", addedAt: "2026-12-02T00:00:00.000Z" };
    const gamma = { root: "/g/gamma", addedAt: "2026-12-03T00:00:00.000Z" };
    const delta = { root: "/g/delta", addedAt: "2026-12-04T00:00:00.000Z" };
    // Even if the engine returns alpha first because it was just edited (lastUsedAt), default sidebar order follows addedAt.
    expect(splitOrderedProjects([alpha, gamma, beta, delta], [], []).recent.map((p) => p.root)).toEqual([
      "/g/delta",
      "/g/gamma",
      "/g/beta",
      "/g/alpha",
    ]);
    // Pinned items stay first in user order; newly added items sit ahead of manually ordered unpinned items.
    const mixed = splitOrderedProjects([alpha, beta, gamma, delta], ["/g/beta"], ["/g/alpha", "/g/gamma"]);
    expect(mixed.pinned.map((p) => p.root)).toEqual(["/g/beta"]);
    expect(mixed.recent.map((p) => p.root)).toEqual(["/g/delta", "/g/alpha", "/g/gamma"]);
    // Identical timestamps break ties deterministically by root path.
    const tieA = { root: "/g/a", addedAt: "2026-12-05T00:00:00.000Z" };
    const tieB = { root: "/g/b", addedAt: "2026-12-05T00:00:00.000Z" };
    expect(splitOrderedProjects([tieB, tieA], [], []).recent.map((p) => p.root)).toEqual(["/g/a", "/g/b"]);
    // Quick access limit preserves slots 0..slots-1 and keeps out-of-limit active/attention projects visible at the end.
    expect(visibleUnpinnedProjects([delta, gamma, beta, alpha], 1, 3, new Set(["/g/alpha"])).map((p) => p.root)).toEqual([
      "/g/delta",
      "/g/gamma",
      "/g/alpha",
    ]);
    expect(visibleUnpinnedProjects([delta, gamma, beta, alpha], 1, 3).map((p) => p.root)).toEqual(["/g/delta", "/g/gamma"]);
    expect(visibleUnpinnedProjects([delta, gamma, beta, alpha], 1, 0).map((p) => p.root)).toEqual([
      "/g/delta",
      "/g/gamma",
      "/g/beta",
      "/g/alpha",
    ]);
    // Scroll reveal leaves already-visible items (including padding) untouched and scrolls minimally for off-screen items.
    expect(revealScrollTop(300, 90, 484, 288, 320, 4, 4)).toBe(300);
    expect(revealScrollTop(406, 90, 484, 448, 480, 4, 4)).toBe(406);
    expect(revealScrollTop(0, 90, 484, 854, 886, 4, 4)).toBe(406);
    expect(revealScrollTop(300, 90, 484, 50, 82, 4, 4)).toBe(256);
    expect(revealScrollTop(20, 90, 484, 50, 82, 4, 4)).toBe(0);
    // Workspace picker returns the most recently visited workspace of a kind, falling back to the first item.
    expect(latestWorkspace([alpha, beta, gamma], ["/g/gamma", "/g/alpha"])).toBe(gamma);
    expect(latestWorkspace([alpha, beta], ["/g/unknown"])).toBe(alpha);
    expect(latestWorkspace([], ["/g/alpha"])).toBeUndefined();

    // Sidebar entries split cleanly into fixed core navigation and scrollable plugin apps while preserving
    // each group's saved order and hidden flags from `ui.sidebar`, and overflow previews keep an active app visible.
    const rawEntries = [
      { id: "home", kind: "builtin" as const },
      { id: "projects", kind: "builtin" as const },
      { id: "plugins", kind: "builtin" as const },
      { id: "plugin:gpu:main", kind: "plugin" as const },
      { id: "plugin:fx:main", kind: "plugin" as const },
      { id: "plugin:audio:main", kind: "plugin" as const },
      { id: "plugin:assets:main", kind: "plugin" as const },
      { id: "plugin:shader:main", kind: "plugin" as const },
    ];
    const arranged = arrange(rawEntries, "projects,plugin:shader:main,-plugin:fx:main,home");
    const split = splitSidebarEntries(arranged);
    expect(split.core.map((entry) => `${entry.hidden ? "-" : ""}${entry.id}`)).toEqual(["projects", "home", "plugins"]);
    expect(split.apps.map((entry) => `${entry.hidden ? "-" : ""}${entry.id}`)).toEqual([
      "plugin:shader:main",
      "-plugin:fx:main",
      "plugin:gpu:main",
      "plugin:audio:main",
      "plugin:assets:main",
    ]);
    const visibleApps = split.apps.filter((entry) => !entry.hidden);
    expect(visibleSidebarApps(visibleApps, 3)).toEqual({
      shown: visibleApps.slice(0, 3),
      overflowCount: 1,
    });
    expect(visibleSidebarApps(visibleApps, 3, "plugin:assets:main")).toEqual({
      shown: [...visibleApps.slice(0, 3), visibleApps[3]!],
      overflowCount: 0,
    });
    expect(visibleSidebarApps(visibleApps, 0)).toEqual({
      shown: visibleApps,
      overflowCount: 0,
    });
  });

  test("desktop WebKit movement shim restores coalesced movementX/Y without double-counting coalesced children", async () => {
    if (!findWebKit()) return;
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><style>html,body{margin:0;height:100vh}</style><script>
        window.totals = { pointerX: 0, pointerY: 0, mouseX: 0, mouseY: 0, coalescedX: 0, coalescedY: 0, maxCoalesced: 0 };
        addEventListener("pointermove", (e) => {
          window.totals.pointerX += e.movementX;
          window.totals.pointerY += e.movementY;
          const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
          window.totals.maxCoalesced = Math.max(window.totals.maxCoalesced, list.length);
          for (const child of list) {
            window.totals.coalescedX += child.movementX;
            window.totals.coalescedY += child.movementY;
          }
        });
        addEventListener("mousemove", (e) => {
          window.totals.mouseX += e.movementX;
          window.totals.mouseY += e.movementY;
        });
      </script>`,
    );
    const browser = await launchBrowser("webkit");
    try {
      const page = await browser.newPage();
      await page.addInitScript({ content: readFileSync(path.join(import.meta.dirname, "../apps/desktop/src/webkit-movement.js"), "utf8") });
      await page.goto(`${engine.url}/`);
      await page.mouse.move(100, 100);
      // Stall the main thread briefly while firing 10 moves so WebKit coalesces them into one frame.
      const stall = page.evaluate(`(() => { const t = performance.now(); while (performance.now() - t < 50) {} })()`);
      const moves = Array.from({ length: 10 }, (_, index) => page.mouse.move(100 + (index + 1) * 10, 100 + (index + 1) * 5));
      await Promise.all([stall, ...moves]);
      await page.waitForTimeout(100);
      const totals = (await page.evaluate("window.totals")) as Record<string, number>;
      expect(totals.maxCoalesced).toBeGreaterThan(1);
      expect(totals.mouseX).toBe(100);
      expect(totals.mouseY).toBe(50);
      expect(totals.pointerX).toBe(100);
      expect(totals.pointerY).toBe(50);
      expect(totals.coalescedX).toBe(100);
      expect(totals.coalescedY).toBe(50);
    } finally {
      await browser.close();
    }
  });

  test("desktop context-menu guard suppresses blank chrome menus while preserving editable fields, active selections, and custom menus", async () => {
    const { hasExternalTextSelection } = (await import(path.join(import.meta.dirname, "../apps/web/src/ui/overlay.tsx"))) as {
      hasExternalTextSelection: (container: EventTarget | null, event: { clientX: number; clientY: number }) => boolean;
    };
    const html = `<!doctype html>
      <style>body { margin: 0; font: 16px/24px sans-serif; } #blank { width: 200px; height: 60px; } #prose { display: inline-block; margin: 16px; }</style>
      <div id="blank"></div>
      <p id="prose">Select this sentence to copy it.</p>
      <button id="btn" type="button">Action</button>
      <input id="text-input" type="text" value="hello" />
      <input id="disabled-input" type="text" value="locked" disabled />
      <input id="chk" type="checkbox" />
      <textarea id="area">notes</textarea>
      <div id="editable" contenteditable="true">rich text</div>
      <div id="custom">Custom menu target</div>
      <p id="link-prose">Click <span id="link-wrap"><a id="file-link" role="button" tabindex="0">offline.html</a></span> or copy this prose.</p>
      <iframe id="child" srcdoc="<div id='inner' style='width:120px;height:60px'>frame</div><script>window.seen=[];window.addEventListener('contextmenu',(e)=>window.seen.push(e.defaultPrevented));</script>"></iframe>
      <script>
        window.customOpened = 0;
        window.linkMenuOpened = 0;
        window.seen = [];
        const hasExternalTextSelection = ${hasExternalTextSelection.toString()};
        document.getElementById("custom").addEventListener("contextmenu", (event) => {
          event.preventDefault();
          window.customOpened++;
        });
        document.getElementById("link-wrap").addEventListener("contextmenu", (event) => {
          if (hasExternalTextSelection(event.currentTarget, event)) return;
          event.preventDefault();
          event.stopPropagation();
          window.linkMenuOpened++;
        });
        window.addEventListener("contextmenu", (event) => {
          window.seen.push({ target: event.target && event.target.id, prevented: event.defaultPrevented });
        });
      </script>`;
    writeFileSync(path.join(home, "app", "index.html"), html);
    const guard = readFileSync(path.join(import.meta.dirname, "../apps/desktop/src/context-menu.js"), "utf8");
    const engines: ("chromium" | "webkit")[] = findWebKit() ? ["chromium", "webkit"] : ["chromium"];
    for (const kind of engines) {
      const browser = await launchBrowser(kind);
      try {
        const page = await browser.newPage();
        await page.addInitScript({ content: guard });
        await page.goto(`${engine.url}/`);
        await page.waitForSelector("#child");

        const rightClickPrevented = async (selector: string) => {
          const box = (await page.locator(selector).boundingBox())!;
          const before = await page.evaluate<number>("window.seen.length");
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
          const seen = await page.evaluate<{ target: string; prevented: boolean }[]>("window.seen");
          expect(seen.length).toBeGreaterThan(before);
          return seen.at(-1)!.prevented;
        };

        // Blank chrome, non-text controls, disabled inputs, and unselected text stay clean.
        expect(await rightClickPrevented("#blank")).toBe(true);
        expect(await rightClickPrevented("#btn")).toBe(true);
        expect(await rightClickPrevented("#chk")).toBe(true);
        expect(await rightClickPrevented("#disabled-input")).toBe(true);
        expect(await rightClickPrevented("#prose")).toBe(true);

        // Editable controls keep the native Cut/Copy/Paste/Spellcheck menu.
        expect(await rightClickPrevented("#text-input")).toBe(false);
        expect(await rightClickPrevented("#area")).toBe(false);
        expect(await rightClickPrevented("#editable")).toBe(false);

        // Selecting text keeps native Copy / Look Up on the selection, while blank space elsewhere stays suppressed.
        await page.evaluate(`(() => {
          const node = document.getElementById("prose").firstChild;
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        })()`);
        expect(await rightClickPrevented("#prose")).toBe(false);
        expect(await rightClickPrevented("#blank")).toBe(true);

        // Custom in-app context menus continue to fire normally.
        expect(await rightClickPrevented("#custom")).toBe(true);
        expect(await page.evaluate("window.customOpened")).toBe(1);

        // Non-href inline project links always open their entity menu on first and repeated right-click (even when
        // selected inside the link by WebKit smart-selection), while a selection spanning surrounding prose keeps
        // the native selection menu.
        await page.evaluate("window.getSelection().removeAllRanges()");
        const linkBox = (await page.locator("#file-link").boundingBox())!;
        await page.mouse.click(linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2, { button: "right" });
        await page.mouse.click(linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2, { button: "right" });
        expect(await page.evaluate("window.linkMenuOpened")).toBe(2);
        await page.evaluate(`(() => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById("link-prose"));
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        })()`);
        expect(await rightClickPrevented("#file-link")).toBe(false);
        expect(await page.evaluate("window.linkMenuOpened")).toBe(2);

        // Subframes are never suppressed even if the script were injected into one.
        const frame = page.frameLocator("#child");
        const innerBox = (await frame.locator("#inner").boundingBox())!;
        const frameProbe = page.frames().find((entry) => entry !== page.mainFrame())!;
        await page.mouse.click(innerBox.x + innerBox.width / 2, innerBox.y + innerBox.height / 2, { button: "right" });
        expect(await frameProbe.evaluate<boolean[]>("window.seen")).toEqual([false]);
      } finally {
        await browser.close();
      }
    }
  });

  function buildWeb() {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const appDir = path.join(home, "app");
    execFileSync("bun", ["run", "--cwd", webRoot, "build", "--", "--outDir", appDir, "--emptyOutDir", "--sourcemap=false", "--minify=false"], { stdio: "pipe" });
  }

  test("first run keeps install and sign-in in setup, shares provider keys and only finishes on the assets step", async () => {
    buildWeb();
    await engine.close();
    let installed = false;
    const codex = { ...codexDriver({ command: [process.execPath] }), installed: () => installed, auth: async () => ({ signedIn: false }) };
    const antigravity = acpDriver({ id: "antigravity", title: "Antigravity CLI", driver: "acp", command: "agy", install: ANTIGRAVITY_INSTALL }, { program: path.join(home, "no-agy") });
    engine = await startEngine({
      home,
      modules: [projectModule(), pluginsModule(), providersModule(), chatModule({ drivers: { codex, antigravity } }), generateModule({ codex: { command: [process.execPath] } })],
    });
    const { data } = await tokenClient().run("web_open", { browser: false });
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ locale: "en-US", timezoneId: "Asia/Shanghai" });
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const row = (name: string) => page.getByRole("group", { name, exact: true });
      const images = page.getByRole("radio", { name: "Image", exact: true });
      const completion = async () => (await (await page.request.get(`${engine.url}/v1/ui`)).json()).values["omg.onboarding"];
      await page.goto((data as { url: string }).url);
      // Simulate Chrome/Edge Translate wrapping the CTA's text node in nested `<font>` elements (OHMYGAME-7Q).
      const wrapButtonText = async (selector: string) => {
        await page.locator(selector).first().waitFor();
        await page.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error("missing button");
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const textNode = walker.nextNode();
          if (!textNode || !textNode.parentNode) throw new Error("missing text node");
          const outer = document.createElement("font");
          const inner = document.createElement("font");
          textNode.parentNode.insertBefore(outer, textNode);
          outer.appendChild(inner);
          inner.appendChild(textNode);
        })()`);
      };
      await wrapButtonText("button.onboarding-cta");
      await button("Continue").click();
      await wrapButtonText("button.onboarding-cta");
      await page.getByRole("button", { name: /Agents on this computer/ }).click();
      await row("Codex").getByRole("button", { name: "Install guide" }).click();
      expect(await page.getByRole("dialog").textContent()).toContain(codex.install!.command);
      await page.keyboard.press("Escape");
      await button("Skip this step").click();
      expect(pageErrors).toEqual([]);
      await images.click();
      await row("Codex Image").getByText("Install guide").waitFor();
      await row("Antigravity Image").getByText("Install guide").waitFor();
      await row("Gemini Image").getByText("Add key").waitFor();

      // An audio key enables assets but is not a connection for the game agent.
      // Wrap the Save button's label before clicking so inserting its conditional spinner exercises Button text resilience.
      await page.getByRole("radio", { name: "Audio" }).click();
      await row("ElevenLabs").getByText("Add key").click();
      await page.getByLabel("API key", { exact: true }).fill("test-audio");
      await wrapButtonText('.onboarding-key-form button[type="submit"]');
      await button("Save").click();
      await row("ElevenLabs").getByText("Ready").waitFor();
      expect(pageErrors).toEqual([]);
      await button("Enter OhMyGame").waitFor();
      await images.click();

      // A local install does not imply a sign-in. Neither inspecting the instructions nor leaving
      // them cancels the setup or writes the completion flag.
      installed = true;
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_000); // Past the engine's two-second installation cache.
      try {
        await page.evaluate("window.dispatchEvent(new Event('focus'))");
        await row("Codex Image").getByRole("button", { name: "Sign in" }).click();
      } finally {
        later.mockRestore();
      }
      expect(await page.getByRole("dialog").textContent()).toContain(codex.install!.signIn);
      await page.keyboard.press("Escape");
      expect(await completion()).toBeUndefined();

      // A custom provider whose language models are all hidden is ready for images on step 3,
      // but does not make chat ready on step 2.
      await tokenClient().run("provider_add", {
        name: "Hidden Chat",
        url: "https://example.test/v1",
        api: "openai-completions",
        models: ["chat-1", "img-1"],
        hiddenModels: ["chat-1"],
        modelConfigs: { "img-1": { usages: { image: { protocol: "openai-images" } } } },
      });
      await row("Hidden Chat").getByText("Ready").waitFor();
      await button("Back").click();
      await button("Skip this step").waitFor();
      expect(await row("Hidden Chat").count()).toBe(0);
      await tokenClient().run("provider_remove", { provider: "hidden-chat" });

      // Chat OAuth credentials count for chat on step 2, but not for media generation on step 3.
      const piAuthFile = path.join(home, "pi", "auth.json");
      mkdirSync(path.dirname(piAuthFile), { recursive: true });
      writeFileSync(piAuthFile, JSON.stringify({ openai: { type: "oauth", access: "tok" } }));
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await row("OpenAI").getByText("Ready").waitFor();
      await button("Continue").click();
      await page.getByRole("button", { name: /more media providers/ }).click();
      await row("OpenAI").getByRole("button", { name: "Connect" }).click();
      await page.getByRole("dialog").getByText(/API key/i).first().waitFor();
      await page.keyboard.press("Escape");
      rmSync(piAuthFile);
      await button("Back").click();
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await button("Skip this step").waitFor();

      await row("Google Gemini").getByText("Add key").click();
      await page.getByLabel("API key", { exact: true }).fill("test-gemini");
      await button("Save").click();
      await row("Google Gemini").getByText("Ready").waitFor();
      await button("Continue").click();
      expect(await images.getAttribute("aria-checked")).toBe("true");
      await row("Gemini Image").getByText("Ready").waitFor();
      await tokenClient().run("config_set", { key: "gen.image", value: "off" });
      await button("Enable").click();
      await page.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape");
      expect(await row("Gemini Image").getByText("Ready").count()).toBe(0);
      expect((await tokenClient().run("models")).data).toMatchObject({ media: expect.arrayContaining([expect.objectContaining({ media: "image", off: true })]) });
      expect(await completion()).toBeUndefined();
      await button("Start creating").click();
      await page.waitForSelector(".home-page");
      await expect.poll(completion).toBe("done");

      // A window kept open overnight or resumed after Christmas keeps the same controls.
      await page.clock.install({ time: new Date("2026-12-21T23:59:00+08:00") });
      await page.goto(`${engine.url}/welcome?replay=1`);
      const pup = button("Pet the Shiba pup");
      await pup.focus();
      const decorations = page.locator(".christmas-hat, .christmas-scene");
      expect(await decorations.count()).toBe(0);
      await page.clock.fastForward(60_000);
      await expect.poll(() => decorations.count()).toBe(2);
      // Sleeping across midnight without a foreground event still clears on the bounded recheck.
      await page.clock.setSystemTime(new Date("2026-12-26T00:00:00+08:00"));
      await page.clock.fastForward(60_000);
      await expect.poll(() => decorations.count()).toBe(0);
      await page.clock.setSystemTime(new Date("2026-12-25T23:59:00+08:00"));
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await expect.poll(() => decorations.count()).toBe(2);
      await page.clock.setSystemTime(new Date("2026-12-26T00:00:00+08:00"));
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await expect.poll(() => decorations.count()).toBe(0);
      expect(await pup.and(page.locator(":focus")).count()).toBe(1);
      await button("Continue").click();
      await button("Continue").click();
      await button("Done").click();
      await page.waitForURL("**/settings/about");
      expect(await completion()).toBe("done");
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("Home loads only its entry and active locale chunk, keeps the sidebar mounted across routes, and lazily fetches route and language chunks on demand", async () => {
    buildWeb();
    const quickGame = path.join(home, "quick-access-game");
    mkdirSync(quickGame, { recursive: true });
    // Minimal 1x1 transparent PNG so Quick Access renders a real versioned <img> icon.
    writeFileSync(
      path.join(quickGame, "icon.png"),
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
    );
    await tokenClient(quickGame).run("project_init", {});
    await tokenClient(quickGame).run("project_icon", { image: "icon.png" });
    const cookie = await signIn();
    const putUi = await fetch(`${engine.url}/v1/ui`, {
      method: "PUT",
      headers: { cookie, "x-omg-web": "1", "content-type": "application/json" },
      body: JSON.stringify({ values: { "omg.choicesMoved": "1", "omg.onboarding": "done", "omg.letterSeen": "0.0.0-beta.6" } }),
    });
    expect(putUi.status).toBe(200);
    const { data } = await tokenClient().run("web_open", { browser: false });
    const openUrl = (data as { url: string }).url;

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US" });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.addInitScript({
        content: `localStorage.setItem("omg.onboarding", "done"); localStorage.setItem("omg.letterSeen", "0.0.0-beta.6");`,
      });
      const fetched: string[] = [];
      const iconRequestsAfterHome: string[] = [];
      let trackIconRequests = false;
      page.on("request", (req) => {
        const parsed = new URL(req.url());
        if (parsed.pathname.startsWith("/assets/") && parsed.pathname.endsWith(".js")) fetched.push(path.basename(parsed.pathname));
        if (trackIconRequests && parsed.pathname === "/v1/files" && parsed.searchParams.get("path") === "icon.png") {
          iconRequestsAfterHome.push(parsed.search);
        }
      });

      await page.goto(openUrl);
      await page.waitForSelector(".home-page");
      await page.waitForFunction(`document.documentElement.lang === "en" && document.querySelector("#home-new-heading")?.textContent === ${JSON.stringify(enLocale.home.newGame)}`);

      // Initial Home load must fetch the entry chunk and English locale only — never zh-CN or lazy route chunks.
      expect(fetched.some((name) => name.startsWith("index-"))).toBe(true);
      expect(fetched.some((name) => name.startsWith("en-"))).toBe(true);
      for (const deferred of ["zh-CN-", "settings-", "plugins-", "skills-", "community-", "onboarding-", "chat-composer-", "new-game-dialog-"]) {
        expect(fetched.some((name) => name.startsWith(deferred)), `Home should not eagerly fetch ${deferred}`).toBe(false);
      }

      // Quick access renders a versioned eager <img> and keeps both sidebar and icon DOM mounted across route switches.
      await page.waitForFunction(`(() => { const img = document.querySelector(".sidebar-project-list img"); return Boolean(img && img.complete && img.naturalWidth > 0); })()`);
      const iconAttrs = await page.evaluate(`(() => {
        const sidebar = document.querySelector("nav.sidebar");
        const img = document.querySelector(".sidebar-project-list img");
        window.__omgSidebar = sidebar;
        window.__omgQuickIcon = img;
        return {
          src: img?.getAttribute("src") ?? "",
          loading: img?.getAttribute("loading"),
          decoding: img?.getAttribute("decoding"),
        };
      })()`) as { src: string; loading: string | null; decoding: string | null };
      expect(iconAttrs.src).toContain("/v1/files?");
      expect(iconAttrs.src).toContain("&v=");
      expect(iconAttrs.loading).toBeNull();
      expect(iconAttrs.decoding).toBeNull();

      trackIconRequests = true;
      await page.locator('nav.sidebar a[href="/projects"]').click();
      await page.waitForSelector(".projects-import-region");
      // Force scroll overflow on Projects, then verify navigating to Skills resets .sidebar-page scrollTop to 0.
      await page.evaluate(`(() => {
        const region = document.querySelector(".projects-import-region");
        const scroller = document.querySelector("main.sidebar-page");
        if (region) region.style.minHeight = "2400px";
        if (scroller) scroller.scrollTop = 320;
      })()`);
      await page.locator('nav.sidebar a[href="/skills"]').click();
      await page.waitForSelector(".skills-page");
      expect(await page.evaluate(`document.querySelector("main.sidebar-page")?.scrollTop ?? -1`)).toBe(0);
      await page.locator('nav.sidebar a[href="/plugins"]').click();
      await page.waitForSelector(".plugins-page");
      await page.locator('nav.sidebar a[href="/"]').first().click();
      await page.waitForSelector(".home-page");

      const preserved = await page.evaluate(`({
        sameSidebar: window.__omgSidebar === document.querySelector("nav.sidebar"),
        sameIcon: window.__omgQuickIcon === document.querySelector(".sidebar-project-list img"),
      })`) as { sameSidebar: boolean; sameIcon: boolean };
      expect(preserved).toEqual({ sameSidebar: true, sameIcon: true });
      expect(iconRequestsAfterHome).toEqual([]);
      trackIconRequests = false;

      // Navigating to Settings lazily loads the settings chunk and renders localized content.
      await page.evaluate(`history.pushState(null, "", "/settings/general"); dispatchEvent(new PopStateEvent("popstate"));`);
      await page.waitForFunction(`document.querySelector(".settings-head h1")?.textContent === ${JSON.stringify(enLocale.settings.nav.general)}`);
      expect(fetched.some((name) => name.startsWith("settings-"))).toBe(true);
      expect(fetched.some((name) => name.startsWith("zh-CN-"))).toBe(false);

      // Switching language to zh-CN via Settings › General dynamically fetches the Chinese locale chunk and updates the UI in place.
      await page.getByRole("combobox", { name: enLocale.account.language }).click();
      await page.getByRole("option", { name: "简体中文" }).click();
      await page.waitForFunction(`document.documentElement.lang === "zh-CN" && document.querySelector(".settings-head h1")?.textContent === ${JSON.stringify(zhCNLocale.settings.nav.general)}`);
      expect(fetched.some((name) => name.startsWith("zh-CN-"))).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("plugin Settings views offer host-native sidebar navigation, omg.openPage/openSettings work cleanly, and secret.changed updates subscribed iframes without reload", async () => {
    buildWeb();
    await engine.close();
    engine = await startEngine({ home, modules: [projectModule(), pluginsModule(), providersModule()] });
    const pluginDir = path.join(home, "nav-demo-src");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      path.join(pluginDir, "omg-plugin.json"),
      JSON.stringify({
        name: "nav-demo",
        displayName: "Nav Demo",
        version: "0.1.0",
        description: "Navigation and secret.changed E2E test",
        secrets: { apiKey: { about: "Demo key", hosts: ["api.example.test"] } },
        endpoints: { title: "Demo Servers", about: "Connect your own inference servers." },
        pages: [
          { id: "studio", place: "sidebar", file: "studio.html", title: "Demo Studio" },
          { id: "cfg", place: "settings", file: "cfg.html", title: "Demo Config" },
        ],
      }),
    );
    writeFileSync(
      path.join(pluginDir, "studio.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="/_ohmygame/plugin-ui.css"><script type="module" src="/_ohmygame/ui/1/index.js"></script></head><body>
        <button id="go-settings">Go Settings</button>
        <button id="go-missing">Go Missing</button>
        <div id="err"></div>
        <script type="module">
          document.getElementById("go-settings").addEventListener("click", () => omg.openSettings());
          document.getElementById("go-missing").addEventListener("click", async () => {
            try { await omg.openPage("missing"); } catch (e) { document.getElementById("err").textContent = e.message; }
          });
        </script>
      </body></html>`,
    );
    writeFileSync(
      path.join(pluginDir, "cfg.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="/_ohmygame/plugin-ui.css"><script type="module" src="/_ohmygame/ui/1/index.js"></script></head><body>
        <button id="go-studio">Go Studio</button>
        <div id="secret-state">initial</div>
        <div id="boot-id"></div>
        <script type="module">
          document.getElementById("boot-id").textContent = String(Math.random());
          omg.subscribe(["secret.changed"], ({ data }) => {
            document.getElementById("secret-state").textContent = data.key + ":" + String(data.configured);
          });
          document.getElementById("go-studio").addEventListener("click", () => omg.openPage("studio"));
        </script>
      </body></html>`,
    );
    await tokenClient().run("plugin_add", { source: pluginDir }, { yes: true });
    const cookie = await signIn();
    await fetch(`${engine.url}/v1/ui`, {
      method: "PUT",
      headers: { cookie, "x-omg-web": "1", "content-type": "application/json" },
      body: JSON.stringify({ values: { "omg.choicesMoved": "1", "omg.onboarding": "done", "omg.letterSeen": "0.0.0-beta.6" } }),
    });
    const { data } = await tokenClient().run("web_open", { browser: false });
    const openUrl = (data as { url: string }).url;

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US" });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.addInitScript({
        content: `if (window === window.top) { localStorage.setItem("omg.onboarding", "done"); localStorage.setItem("omg.letterSeen", "0.0.0-beta.6"); }`,
      });

      await page.goto(openUrl);
      await page.waitForSelector(".home-page");

      // 1. Settings › Plugins page natively renders an Open Demo Studio button in the header.
      await page.evaluate(`history.pushState(null, "", "/settings/plugin:nav-demo:cfg"); dispatchEvent(new PopStateEvent("popstate"));`);
      const openStudioBtn = page.getByRole("button", { name: "Open Demo Studio" });
      await openStudioBtn.waitFor();
      await openStudioBtn.click();
      await page.waitForURL("**/plugin/nav-demo/studio");

      // 2. Inside sidebar iframe, unknown page rejects cleanly and omg.openSettings() opens /plugins/nav-demo on Settings tab.
      const studioFrame = page.frameLocator("iframe.plugin-panel");
      await studioFrame.locator("#go-missing").click();
      await expect.poll(() => studioFrame.locator("#err").textContent()).toContain("nav-demo has no page missing");
      await studioFrame.locator("#go-settings").click();
      await page.waitForURL("**/plugins/nav-demo");
      await page.getByRole("tabpanel", { name: enLocale.plugins.settings }).waitFor();
      await page.getByRole("button", { name: "Open Demo Studio" }).waitFor();

      // 2b. Native Endpoints section lets the user add an endpoint through the shared dialog cleanly and rejects duplicate IDs.
      await page.getByRole("button", { name: enLocale.plugins.endpointsAdd }).click();
      const epDialog = page.getByRole("dialog");
      await epDialog.getByLabel(enLocale.plugins.endpointsLabelField).fill("Home GPU");
      await epDialog.getByLabel(enLocale.plugins.endpointsUrlField).fill("https://gpu.example.test");
      await epDialog.getByLabel(enLocale.plugins.endpointsSecretField).fill("ep-ui-secret");
      await epDialog.getByRole("button", { name: enLocale.common.save }).click();
      await page.getByText("Home GPU").waitFor();
      await page.getByText(enLocale.plugins.endpointsSecretSaved).waitFor();
      await page.getByRole("button", { name: enLocale.plugins.endpointsAdd }).click();
      await epDialog.getByLabel(enLocale.plugins.endpointsLabelField).fill("Home GPU");
      await epDialog.getByText(enLocale.plugins.endpointsDuplicateId.replace("{{id}}", "home-gpu")).waitFor();
      await epDialog.getByRole("button", { name: enLocale.common.cancel }).click();

      // 3. Embedded settings iframe receives live secret.changed without reloading when apiKey is configured.
      const cfgFrame = page.frameLocator("iframe.plugin-panel");
      await cfgFrame.locator("#secret-state").waitFor();
      const bootBefore = await cfgFrame.locator("#boot-id").textContent();
      await tokenClient().run("plugin_config", { plugin: "nav-demo", key: "apiKey", value: "sk-live-nav-secret" });
      await expect.poll(() => cfgFrame.locator("#secret-state").textContent()).toBe("apiKey:true");
      expect(await cfgFrame.locator("#boot-id").textContent()).toBe(bootBefore);

      // 4. omg.openPage("studio") navigates cleanly back to the sidebar page.
      await cfgFrame.locator("#go-studio").click();
      await page.waitForURL("**/plugin/nav-demo/studio");
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("sidebar separates fixed core nav from scrollable plugin apps and Quick access, and Home groups home cards cleanly", async () => {
    buildWeb();
    await engine.close();
    engine = await startEngine({ home, modules: [projectModule(), pluginsModule()] });
    const pluginDir = path.join(home, "suite-src");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      path.join(pluginDir, "icon.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0d7a5f"/><circle cx="32" cy="32" r="14" fill="#9fffe0"/></svg>`,
    );
    writeFileSync(
      path.join(pluginDir, "omg-plugin.json"),
      JSON.stringify({
        name: "suite",
        displayName: "Creator Suite",
        version: "0.1.0",
        icon: "icon.svg",
        description: "Multi-page sidebar and Home card E2E fixture",
        pages: [
          { id: "app-1", place: "sidebar", file: "page.html", title: "GPU Workshop" },
          { id: "app-2", place: "sidebar", file: "page.html", title: "Pixel FX" },
          { id: "app-3", place: "sidebar", file: "page.html", title: "Audio Lab" },
          { id: "app-4", place: "sidebar", file: "page.html", title: "Asset Vault" },
          { id: "app-5", place: "sidebar", file: "page.html", title: "Shader Forge" },
          { id: "app-6", place: "sidebar", file: "page.html", title: "Publish Desk" },
          { id: "widget-1", place: "home", file: "card.html", title: "GPU Monitor" },
          { id: "widget-2", place: "home", file: "card.html", title: "Render Queue" },
        ],
      }),
    );
    writeFileSync(path.join(pluginDir, "page.html"), `<!doctype html><html><body><p>Sidebar App Page</p></body></html>`);
    writeFileSync(path.join(pluginDir, "card.html"), `<!doctype html><html><body><p>Home Widget</p></body></html>`);
    await tokenClient().run("plugin_add", { source: pluginDir }, { yes: true });

    const gameRoot = path.join(home, "games", "star-hopper");
    await tokenClient().run("project_new", { folder: gameRoot, kind: "web" });

    const cookie = await signIn();
    await fetch(`${engine.url}/v1/ui`, {
      method: "PUT",
      headers: { cookie, "x-omg-web": "1", "content-type": "application/json" },
      body: JSON.stringify({ values: { "omg.choicesMoved": "1", "omg.onboarding": "done", "omg.letterSeen": "0.0.0-beta.6" } }),
    });
    const { data } = await tokenClient().run("web_open", { browser: false });
    const openUrl = (data as { url: string }).url;

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.addInitScript({
        content: `if (window === window.top) { localStorage.setItem("omg.onboarding", "done"); localStorage.setItem("omg.letterSeen", "0.0.0-beta.6"); }`,
      });

      await page.goto(openUrl);
      await page.waitForSelector(".home-page");

      // 1. Core nav stays fixed in `.sidebar-core` (5 items only), while plugin apps and Quick access live inside `.sidebar-body`.
      await page.waitForSelector(".sidebar-body .sidebar-apps");
      expect(await page.locator(".sidebar-core [data-sidebar-entry]").count()).toBe(5);
      expect(await page.locator(".sidebar-apps .sidebar-app-row").count()).toBe(4);
      expect(await page.locator(".sidebar-body .sidebar-recent").count()).toBe(1);

      // 2. Expanding overflow reveals all 6 plugin apps; hiding via inline X removes it from sidebar and Undo restores it.
      await page.getByRole("button", { name: "Show 2 more" }).click();
      expect(await page.locator(".sidebar-apps .sidebar-app-row").count()).toBe(6);
      await page.getByRole("button", { name: "Show less" }).click();
      expect(await page.locator(".sidebar-apps .sidebar-app-row").count()).toBe(4);

      const firstWrap = page.locator('.sidebar-apps [data-sidebar-entry="plugin:suite:app-1"]');
      await firstWrap.hover();
      await firstWrap.locator(".sidebar-item-hide").click();
      await expect.poll(() => page.locator('.sidebar-apps [data-sidebar-entry="plugin:suite:app-1"]').count()).toBe(0);
      await page.getByRole("button", { name: enLocale.sidebar.undo }).click();
      await expect.poll(() => page.locator('.sidebar-apps [data-sidebar-entry="plugin:suite:app-1"]').count()).toBe(1);

      // 3. Navigating directly to an out-of-preview app keeps it visible in Apps and syncs document.title.
      await page.evaluate(`history.pushState(null, "", "/plugin/suite/app-5"); dispatchEvent(new PopStateEvent("popstate"));`);
      await page.waitForSelector(".plugin-page-whole");
      await expect.poll(() => page.title()).toBe("Shader Forge — OhMyGame");
      expect(await page.locator('.sidebar-apps [data-sidebar-entry="plugin:suite:app-5"]').count()).toBe(1);

      // 4. Collapsed 56px rail separates core nav, up to 3 (+ active) app tiles + overflow trigger, and projects.
      await page.getByRole("button", { name: enLocale.sidebar.collapse }).click();
      await page.waitForSelector(".page-frame.is-sidebar-collapsed");
      expect(await page.locator(".sidebar-apps-rail .sidebar-plugin-app").count()).toBe(4);
      expect(await page.locator(".sidebar-apps-rail .sidebar-app-more").count()).toBe(1);
      await page.getByRole("button", { name: enLocale.sidebar.expand }).click();

      // 5. Home groups both `place: "home"` pages under one unified "My apps" grid with card headers and hide/restore.
      await page.locator('.sidebar-core a[href="/"]').click();
      await page.waitForSelector(".home-plugins");
      expect(await page.locator(".home-plugins .home-plugin-card").count()).toBe(2);
      const firstCard = page.locator(".home-plugins .home-plugin-card").first();
      await firstCard.hover();
      await firstCard.getByRole("button", { name: enLocale.home.appCardMenu }).click();
      await page.getByRole("menuitem", { name: enLocale.home.hideAppCard }).click();
      await expect.poll(() => page.locator(".home-plugins .home-plugin-card").count()).toBe(1);
      await page.getByRole("button", { name: "Show 1 hidden" }).click();
      await expect.poll(() => page.locator(".home-plugins .home-plugin-card").count()).toBe(2);

      // 6. Settings › Appearance › Sidebar groups Navigation and Apps separately.
      await page.evaluate(`history.pushState(null, "", "/settings/appearance"); dispatchEvent(new PopStateEvent("popstate"));`);
      await page.waitForSelector(".sidebar-order-subheading");
      expect(await page.locator(".sidebar-order-subheading").allTextContents()).toEqual([
        enLocale.settings.sidebarCore,
        enLocale.settings.sidebarApps,
      ]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test("ErrorBoundary isolates panel failures, recovers on Retry, resets on resetKey change, and omits URL secrets", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "boundary-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const errorBoundaryPath = path.join(webRoot, "src/error-boundary.tsx");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    writeFileSync(
      entry,
      `
import { createElement as h, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { ErrorBoundary } from ${JSON.stringify(errorBoundaryPath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

let shouldThrow = true;

function BoomPanel() {
  if (shouldThrow) throw new Error("canvas exploded");
  return h("div", { "data-testid": "panel-ok" }, "Canvas ok");
}

function Harness() {
  const [resetKey, setResetKey] = useState("canvas:proj-1");
  const [siblingCount, setSiblingCount] = useState(0);
  const [tick, setTick] = useState(0);
  return h(
    "div",
    null,
    h("button", { type: "button", "data-testid": "fix", onClick: () => { shouldThrow = false; } }, "Fix"),
    h("button", { type: "button", "data-testid": "crash", onClick: () => { shouldThrow = true; setTick((n: number) => n + 1); } }, "Crash"),
    h("button", { type: "button", "data-testid": "switch", onClick: () => { shouldThrow = false; setResetKey("canvas:proj-2"); } }, "Switch"),
    h(
      "div",
      { "data-testid": "panel-wrap", "data-tick": tick },
      h(ErrorBoundary, { resetKey, label: "Canvas" }, h(BoomPanel)),
    ),
    h(
      "div",
      { "data-testid": "sibling" },
      h("button", { type: "button", "data-testid": "bump", onClick: () => setSiblingCount((n: number) => n + 1) }, \`Sibling \${siblingCount}\`),
    ),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
    );
    execFileSync("bun", ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--outdir", path.join(home, "app", "assets")], { cwd: webRoot, stdio: "pipe" });
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];"}}</script></head><body><div id="root"></div><script type="module" src="/assets/boundary-entry.js"></script></body></html>`,
    );

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US", permissions: ["clipboard-read", "clipboard-write"] });
      const page = await context.newPage();
      await page.goto(`${engine.url}/p/demo?token=secret-query#secret-hash`);

      // Crashed panel shows the localized recovery card while the sibling panel stays live and interactive.
      const alert = page.locator('[role="alert"]');
      await alert.waitFor();
      expect(await alert.textContent()).toContain("Canvas ran into an error");
      expect(await alert.textContent()).toContain("canvas exploded");

      await page.click('[data-testid="bump"]');
      expect(await page.textContent('[data-testid="bump"]')).toBe("Sibling 1");

      // Error details include pathname and view label, never query or hash secrets.
      await page.click("summary");
      const detailsText = (await page.textContent('[role="alert"] pre')) ?? "";
      expect(detailsText).toContain("View: Canvas");
      expect(detailsText).toContain("Path: /p/demo");
      expect(detailsText).toContain("canvas exploded");
      expect(detailsText).not.toContain("secret-query");
      expect(detailsText).not.toContain("secret-hash");

      // Copy error details button copies and flips to Copied.
      await page.getByRole("button", { name: "Copy error details" }).click();
      await page.getByRole("button", { name: "Copied" }).waitFor();

      // Clicking Try again recovers once the underlying failure clears.
      await page.click('[data-testid="fix"]');
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForSelector('[data-testid="panel-ok"]');

      // A second crash resets automatically when resetKey changes (e.g. switching projects/tabs).
      await page.click('[data-testid="crash"]');
      await alert.waitFor();
      await page.click('[data-testid="switch"]');
      await page.waitForSelector('[data-testid="panel-ok"]');
    } finally {
      await browser.close();
    }
  });

  test("ErrorBoundary auto-reloads once on a stale dynamic-import chunk, stops looping in cooldown, and reloads on Retry", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "chunk-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const errorBoundaryPath = path.join(webRoot, "src/error-boundary.tsx");
    const chunkRecoveryPath = path.join(webRoot, "src/chunk-recovery.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    writeFileSync(
      entry,
      `
import { createElement as h, lazy, Suspense } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { ErrorBoundary } from ${JSON.stringify(errorBoundaryPath)};
import { installChunkRecovery } from ${JSON.stringify(chunkRecoveryPath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

installChunkRecovery();
const count = Number(sessionStorage.getItem("test.loads") || "0") + 1;
sessionStorage.setItem("test.loads", String(count));
const staleUrl = "/assets/stale-chunk.js";
const LazyView = lazy(() => import(/* @vite-ignore */ staleUrl).then((mod) => ({ default: mod.View })));

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(
    h(
      ErrorBoundary,
      { className: "error-boundary-page" },
      h(Suspense, { fallback: h("div", { "data-testid": "loading" }, "Loading") }, h(LazyView)),
    ),
  );
});
`,
    );
    execFileSync("bun", ["build", entry, "--target=browser", "--format=esm", "--outdir", path.join(home, "app", "assets")], { cwd: webRoot, stdio: "pipe" });
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/assets/chunk-entry.js"></script></body></html>`,
    );

    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ locale: "en-US" });
      await page.goto(`${engine.url}/p/demo`);

      // Load #1 sees 404 on `/assets/stale-chunk.js`, probes `/` (200 HTML), and reloads once; load #2 stays in cooldown and shows the recovery card.
      const alert = page.locator('[role="alert"]');
      await alert.waitFor({ timeout: 10_000 });
      expect(await page.evaluate(() => Number(sessionStorage.getItem("test.loads")))).toBe(2);
      expect(await alert.textContent()).toContain("Failed to fetch dynamically imported module");

      // Once the updated asset is in place, clicking Try again reloads the page and renders the recovered view.
      writeFileSync(
        path.join(home, "app", "assets", "stale-chunk.js"),
        `export function View() { return { $$typeof: Symbol.for("react.transitional.element"), type: "div", key: null, props: { "data-testid": "lazy-ok", children: "Recovered" } }; }\n`,
      );
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForSelector('[data-testid="lazy-ok"]', { timeout: 10_000 });
      expect(await page.evaluate(() => Number(sessionStorage.getItem("test.loads")))).toBe(3);
    } finally {
      await browser.close();
    }
  });

  test("plans discard stale previews and billing responses, recover a decline and settle Stripe returns per user", async () => {
    const web = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "plans.ts");
    const cloud = await fakeCloud();
    await cloud.close();
    const pro = cloud.plans[1]!;
    pro.cloud_3d_daily_credits = 10; // Paid-tier 3D credits must not leak onto Free or Plus cards.
    cloud.plans[0]!.price = 80; // Higher than Pro on the public list, but the subscriber pays $20.
    cloud.plans.push(
      { ...pro, key: "annual", name: "Annual", interval: "year" },
      { ...pro, key: "quarter", name: "Quarter", interval_count: 3 },
      { ...pro, key: "eur", name: "Euro", currency: "EUR" },
      { ...pro, key: "retired", name: "Retired", available: false },
    );
    writeFileSync(entry, `
import { createElement, StrictMode } from ${JSON.stringify(path.join(web, "node_modules/react/index.js"))};
import { createRoot } from ${JSON.stringify(path.join(web, "node_modules/react-dom/client.js"))};
import { PlansDialogHost } from ${JSON.stringify(path.join(web, "src/pages/plans-dialog.tsx"))};
import { Account } from ${JSON.stringify(path.join(web, "src/pages/settings-account.tsx"))};
import { modelVendorLabel } from ${JSON.stringify(path.join(web, "src/providers/vendor.ts"))};
import { DropdownMenu } from ${JSON.stringify(path.join(web, "src/ui/overlay.tsx"))};
import { initLanguage } from ${JSON.stringify(path.join(web, "src/i18n.ts"))};
import { engine } from ${JSON.stringify(path.join(web, "src/engine.ts"))};
import * as store from ${JSON.stringify(path.join(web, "src/relay-store.ts"))};

const billing = ${JSON.stringify(cloud.billing)};
const plans = ${JSON.stringify(cloud.plans)};
const freeTier = ${JSON.stringify(cloud.freeTier)};
const calls = [];
const menuChanges = [];
const held = new Map();
function hold(entry) {
  let resume;
  const wait = new Promise(resolve => { resume = resolve; });
  held.set(entry, wait);
  return resume;
}
let now = Date.now();
Date.now = () => now;
window.returnFromStripe = () => { now += 11_000; window.dispatchEvent(new Event("focus")); };
Object.assign(window, { store, calls, menuChanges, hold, billing, plans, modelVendorLabel, userId: "A", decline: true });
engine.run = async (entry, input) => {
  calls.push([entry, input]);
  if (held.has(entry)) {
    const wait = held.get(entry);
    held.delete(entry);
    await wait;
  }
  if (entry === "account_whoami") return { data: window.userId ? { signedIn: true, user: { id: window.userId } } : { signedIn: false } };
  if (entry === "account_plans") return { data: { plans, freeTier } };
  if (entry === "gateway_status") return { data: { models: [{ id: "cloud-voxa3d/mesh", name: "Voxa3D Mesh", vendor: "Voxa3D", tags: [], modalities: { input: ["text"], output: ["3d"] }, endpoints: ["cloud-3d"], capabilities: {}, billing_type: "free_daily_credits", routable: true, health: "operational", entitled: true, active_multiplier: null, upgrade_plans: [] }] } };
  if (entry === "github_status") return { data: {} };
  if (entry === "account_checkout_preview") {
    const mode = input.mode ?? (input.method === "card" ? "recurring" : "prepaid");
    const method = input.method ?? (mode === "prepaid" ? "alipay" : "card");
    const intent = input.intent ?? "subscribe";
    const targetPlan = plans.find((p) => p.key === input.plan) ?? plans[0];
    return { data: {
      intent, billing_mode: mode, payment_method: method,
      available_payment_methods: intent === "renew" ? ["alipay", "wechat_pay"] : ["card", "alipay", "wechat_pay"],
      plan_key: targetPlan.key, plan_name: targetPlan.name,
      amount_minor: targetPlan.price * 100, amount: targetPlan.price, currency: targetPlan.currency,
      interval: targetPlan.interval, interval_count: targetPlan.interval_count,
      quota_usd: targetPlan.quota_usd, resets_cycle: intent === "upgrade",
      effective_starts_at: "2027-01-01T00:00:00Z", effective_ends_at: "2027-02-01T00:00:00Z",
      quote_token: "qt_checkout_" + method, expires_at: "2027-01-01T00:10:00Z",
    } };
  }
  if (entry === "account_checkout") {
    return { data: {
      checkout_id: "chk_web_1", session_id: "cs_web_1",
      url: "https://checkout.stripe.com/c/pay/cs_web_1",
      action: { type: "redirect", url: "https://checkout.stripe.com/c/pay/cs_web_1" },
      opened: true,
    } };
  }
  if (entry === "account_plan_change_preview") return { data: {
    kind: "upgrade", target_plan_key: "pro", target_plan_name: "Pro", quote_token: "quote",
    immediate_charge_minor: 6000, new_quota_usd: 100, currency: "USD",
  } };
  if (entry === "account_plan_change" && window.decline) throw { body: { reason: "subscription_payment_issue" } };
  if (entry === "account_billing") return { data: { opened: true } };
  const change = entry.startsWith("account_plan_change");
  return { data: { billing: { ...billing, catalog_revision: change ? entry : "read" }, dashboardUrl: "https://" + (change ? "new" : "old") + ".example" } };
};
function App() {
  window.snapshot = store.useRelayStore();
  return createElement(
    StrictMode,
    null,
    createElement(DropdownMenu, {
      items: [{ label: "Item", onSelect: () => {} }],
      onOpenChange: (open) => menuChanges.push(open),
      trigger: (props) => createElement("button", { ...props, type: "button", "data-testid": "menu-probe" }, "Menu"),
    }),
    createElement(Account),
    createElement(PlansDialogHost),
  );
}
history.replaceState(null, "", "/settings/account");
await initLanguage();
createRoot(document.getElementById("root")).render(createElement(App));
`);
    execFileSync("bun", ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui", "--outdir", path.join(home, "app", "assets")], { cwd: web, stdio: "pipe" });
    writeFileSync(path.join(home, "app", "index.html"),
      `<!doctype html><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script><div id="root"></div><script type="module" src="/assets/plans.js"></script>`);
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ locale: "en-US" });
      page.setDefaultTimeout(4_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.route("**/v1/events*", (route) => route.abort());
      await page.goto(engine.url);
      const dialog = page.getByRole("dialog");
      const button = (name: string) => dialog.getByRole("button", { name, exact: true });
      // Settings › Account opens the shared Plans dialog in place rather than navigating to a sub-page.
      await page.getByRole("button", { name: "Change plan", exact: true }).click();
      await dialog.waitFor();
      expect(await page.evaluate("location.pathname")).toBe("/settings/account");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Compare plans", exact: true }).click();
      await dialog.waitFor();
      expect(await page.evaluate("location.pathname")).toBe("/settings/account");
      const upgrade = button("Upgrade to Pro");
      const confirm = button("Pay $60 and upgrade");
      await upgrade.waitFor();
      expect(await page.locator(".settings-plan-card.is-current .settings-plan-amount").textContent()).toBe("$20");
      expect(await page.locator(".settings-plan-card.is-free").textContent()).not.toContain("Daily free 3D model generation");
      expect(await page.locator(".settings-plan-card.is-current").textContent()).toContain("$30 monthly usage");
      expect(await page.locator(".settings-plan-card.is-current").textContent()).not.toContain("Daily free 3D model generation");
      const proCard = page.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Pro$/ }) });
      expect(await proCard.textContent()).toContain("$100 monthly usage");
      expect(await proCard.textContent()).toContain("Daily free 3D model generation");
      const annualCard = page.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Annual$/ }) });
      expect(await annualCard.textContent()).toContain("$100 usage / year");
      expect(await annualCard.textContent()).toContain("Different billing cycle");
      expect(await annualCard.textContent()).not.toContain("Unavailable");
      const quarterCard = page.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Quarter$/ }) });
      expect(await quarterCard.textContent()).toContain("$100 usage / 3 months");
      const eurCard = page.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Euro$/ }) });
      expect(await eurCard.textContent()).toContain("Different currency");
      const retiredCard = page.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Retired$/ }) });
      expect(await retiredCard.textContent()).toContain("Unavailable");
      expect(await proCard.getAttribute("class")).toContain("is-featured");
      expect(await page.evaluate('[modelVendorLabel("ohmygame", "nano-banana-3", "Unknown"), modelVendorLabel("ohmygame", "mystery-model", "Unknown")]')).toEqual(["Google", undefined]);
      expect(await page.evaluate('store.includedQuotaMeter({ totalUsd: 100, usedUsd: 80, reservedUsd: 10, remainingUsd: 10 })')).toEqual({
        usedPct: 90,
        settledPct: 80,
        reservedPct: 10,
        exhausted: false,
        tone: " is-warning",
      });
      expect(await page.getByRole("button", { name: /^(Upgrade|Downgrade) to /, disabled: false }).count()).toBe(1);
      await page.evaluate('window.resume = hold("account_plan_change_preview"); void 0');
      await upgrade.click();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.getByTestId("menu-probe").click();
      await page.getByTestId("menu-probe").click();
      expect(await page.evaluate("menuChanges")).toEqual([true, false]);
      await page.evaluate("resume(); store.openPlansDialog()");
      await upgrade.click();
      await confirm.waitFor();
      expect(await page.evaluate('document.querySelector(\'[role="dialog"]\')?.contains(document.activeElement) ?? false')).toBe(true);
      await page.evaluate('window.resumeApply = hold("account_plan_change"); void 0');
      await confirm.click();
      await page.keyboard.press("Escape");
      expect(await dialog.isVisible()).toBe(true);
      await page.evaluate("resumeApply()");
      await button("Manage billing").click();
      expect(await page.evaluate('calls.some(([entry, input]) => entry === "account_subscription" && input.refresh)')).toBe(true);
      await page.evaluate("returnFromStripe()");
      await page.waitForFunction('calls.some(([entry]) => entry === "account_reconcile")');
      await page.evaluate("returnFromStripe()");
      expect(await page.evaluate('calls.filter(([entry]) => entry === "account_reconcile").length')).toBe(1);
      await button("Back").click();
      await upgrade.waitFor();
      expect(await page.evaluate('document.querySelector(\'[role="dialog"]\')?.contains(document.activeElement) ?? false')).toBe(true);

      for (const [entryName, change] of [["account_plan_change", 'store.applyPlanChange("pro", "quote")'], ["account_plan_change_cancel", "store.cancelPlanChange()"]]) {
        await page.evaluate(`(async () => {
          window.decline = false;
          const release = hold("account_subscription");
          const old = store.refreshAccountBilling("A", { refresh: true });
          await ${change};
          release();
          await old;
        })()`);
        await page.waitForFunction(`snapshot.billing.catalog_revision === "${entryName}"`);
        expect(await page.evaluate("[snapshot.plansUrl, snapshot.billingUrl, snapshot.billingLoading]")).toEqual(["https://new.example/plans", "https://new.example/billing", false]);
      }

      await page.evaluate(`
        store.openStripe("A", { opened: true });
        window.releaseChange = hold("account_plan_change_cancel");
        window.changing = store.cancelPlanChange();
        window.resume = hold("account_plan_change_preview");
        void 0;
      `);
      await upgrade.click();
      await page.evaluate('window.userId = "B"; billing.state = "activating"; billing.fulfillment.state = "failed"; window.dispatchEvent(new Event("focus"))');
      await dialog.getByText("Subscription sync failed", { exact: true }).waitFor();
      await page.evaluate('resume(); releaseChange(); changing');
      await page.evaluate("returnFromStripe()");
      expect(await page.evaluate('[snapshot.userId, snapshot.billing.catalog_revision, calls.filter(([entry]) => entry === "account_reconcile").length]')).toEqual(["B", "read", 1]);
      expect(await confirm.count()).toBe(0);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      // Granted plans show their end date without "won't renew", and available sibling plans never show "Unavailable".
      await page.evaluate(`
        window.userId = "C";
        billing.state = "active";
        billing.fulfillment.state = "synced";
        billing.current = { ...billing.current, plan_key: "pro", plan_name: "Pro", managed_by: "admin", period: { started_at: "2026-12-01T00:00:00Z", ends_at: "2027-01-17T00:00:00Z", renews_at: null } };
        window.dispatchEvent(new Event("focus"));
      `);
      const viewPlansBtn = page.getByRole("button", { name: "View plans", exact: true });
      await viewPlansBtn.waitFor();
      expect(await page.locator(".studio-pass-sub").textContent()).toContain("Ends ");
      expect(await page.locator(".studio-pass-sub").textContent()).not.toContain("won't renew");
      await viewPlansBtn.click();
      await dialog.waitFor();
      const plusCard = dialog.locator(".settings-plan-card", { has: page.locator(".settings-plan-name", { hasText: /^Plus$/ }) });
      expect(await plusCard.textContent()).not.toContain("Unavailable");
      expect(await dialog.locator(".settings-plan-card.is-current").textContent()).toContain("Granted by OhMyGame");
      expect(await retiredCard.textContent()).toContain("Unavailable");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });

      // Prepaid subscription: Studio Pass shows One-time pass + Renew CTA (never Manage billing),
      // and PlansDialog transitions in place to Step 2 payment-method selection for Renew and Upgrade.
      await page.evaluate(`
        window.userId = "D";
        for (const p of plans) {
          if (p.key === "plus" || p.key === "pro") {
            p.purchase_options = [
              { billing_mode: "recurring", payment_methods: ["card"], price_minor: p.price * 100, price: p.price, currency: p.currency, interval: p.interval, interval_count: p.interval_count },
              { billing_mode: "prepaid", payment_methods: ["alipay", "wechat_pay"], price_minor: p.price * 100, price: p.price, currency: p.currency, interval: p.interval, interval_count: p.interval_count },
            ];
          }
        }
        billing.state = "active";
        billing.fulfillment.state = "synced";
        billing.has_billing_portal = true;
        billing.allowed_actions = ["renew", "upgrade"];
        billing.current = {
          ...billing.current,
          plan_key: "plus",
          plan_name: "Plus",
          managed_by: "prepaid",
          renewal_mode: "manual",
          payment_method: "alipay",
          queued_cycles: 0,
          price: 20,
          price_minor: 2000,
          period: { started_at: "2026-12-01T00:00:00Z", current_cycle_ends_at: "2027-01-01T00:00:00Z", ends_at: "2027-01-01T00:00:00Z", renews_at: null },
        };
        store.loadPublicPlans(true);
        window.dispatchEvent(new Event("focus"));
      `);
      await page.getByRole("button", { name: "Renew", exact: true }).waitFor();
      expect(await page.locator(".studio-pass").textContent()).toContain("Expires");
      expect(await page.locator(".studio-pass").textContent()).not.toContain("One-time pass");
      expect(await page.getByRole("button", { name: "Change plan", exact: true }).count()).toBe(1);
      expect(await page.getByRole("button", { name: "Manage billing", exact: true }).count()).toBe(0);
      await page.getByRole("button", { name: "Renew", exact: true }).click();
      await dialog.waitFor();
      await dialog.getByRole("radio", { name: /Alipay/ }).waitFor();
      expect(await dialog.getByRole("radio", { name: /WeChat Pay/ }).count()).toBe(1);
      expect(await dialog.getByRole("radio", { name: /Card/ }).count()).toBe(0);
      await dialog.getByRole("radio", { name: /WeChat Pay/ }).click();
      await dialog.getByRole("button", { name: "Pay $80 with WeChat Pay", exact: true }).waitFor();
      await button("Back").click();
      await dialog.getByRole("button", { name: "Renew Plus", exact: true }).waitFor();
      await dialog.getByRole("button", { name: "Upgrade to Pro", exact: true }).click();
      await dialog.getByRole("radio", { name: /Card/ }).waitFor();
      expect(await dialog.getByRole("radio", { name: /Alipay/ }).count()).toBe(1);
      await dialog.getByRole("button", { name: "Pay $60 and upgrade", exact: true }).click();
      await dialog.getByRole("button", { name: "Renew Plus", exact: true }).waitFor();
      expect(await page.evaluate('calls.some(([entry, input]) => entry === "account_checkout" && input.plan === "pro" && input.intent === "upgrade" && input.quoteToken === "qt_checkout_card")')).toBe(true);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });

      await page.evaluate('window.userId = null; window.dispatchEvent(new Event("focus"))');
      await page.getByRole("button", { name: "View plans", exact: true }).click();
      await dialog.waitFor();
      expect(await page.evaluate("location.pathname")).toBe("/settings/account");
      expect(await page.evaluate('store.classifyRelayError("personal_exhausted", 429, undefined, "ohmygame/cloud-voxa3d/mesh")')).toEqual({ kind: "personal_exhausted" });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  test("PublishDialog preserves edited title and description across window focus, profile updates, and cover refreshes", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "publish-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const sharePath = path.join(webRoot, "src/pages/share.tsx");
    const accountPath = path.join(webRoot, "src/pages/account.tsx");
    const enginePath = path.join(webRoot, "src/engine.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    writeFileSync(
      entry,
      `
import { createElement as h, useRef } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { PublishDialog } from ${JSON.stringify(sharePath)};
import { useUser } from ${JSON.stringify(accountPath)};
import { engine, projectClient } from ${JSON.stringify(enginePath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

// A focus during an in-flight account refresh shares the same request.
const run = engine.run.bind(engine);
engine.run = (entry, ...args) => {
  const result = run(entry, ...args);
  if (entry === "account_whoami") window.whoami = result;
  return result;
};

function Harness() {
  const user = useUser();
  const seen = useRef(new Set());
  if (user) seen.current.add(user);
  return h(
    "div",
    { "data-testid": "user-ref-count", "data-count": String(seen.current.size) },
    h(PublishDialog, {
      client: projectClient("/tmp/demo-game"),
      root: "/tmp/demo-game",
      onClose: () => {},
    }),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
    );
    execFileSync(
      "bun",
      ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui", "--outdir", path.join(home, "app", "assets")],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/publish-entry.js"></script></body></html>`,
    );

    let currentUserName = "Alice";
    let currentCoverFrom: "chosen" | "playtest" = "chosen";
    let whoamiCalls = 0;
    let previewCalls = 0;
    let publishedInput: { title?: string; description?: string } | undefined;

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US" });
      const page = await context.newPage();
      await page.route("**/v1/events*", (route) => route.abort());
      await page.route("**/v1/files*", (route) =>
        route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") }),
      );
      await page.route("**/v1/call/**", async (route) => {
        const url = new URL(route.request().url());
        const entry = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        const yes = url.searchParams.get("yes") === "1";
        const input = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        if (entry === "account_whoami") {
          whoamiCalls++;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ result: { text: "", data: { signedIn: true, user: { id: "u-1", name: currentUserName, email: "alice@example.com" } } } }),
          });
        }
        if (entry === "project_cover") {
          currentCoverFrom = "playtest";
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data: { from: "playtest" } } }) });
        }
        if (entry === "share" && !yes) {
          previewCalls++;
          return route.fulfill({
            status: 428,
            contentType: "application/json",
            body: JSON.stringify({
              confirm: {
                text: "Preview",
                data: {
                  gameId: "g-1",
                  title: "Fly",
                  description: "Old description",
                  name: "fly",
                  url: "https://ohmygame.ai/g/fly",
                  source: "build",
                  build: "npm run build",
                  files: [{ path: "index.html", bytes: 128 }],
                  bytes: 128,
                  cover: "cover.png",
                  coverFrom: currentCoverFrom,
                },
              },
            }),
          });
        }
        if (entry === "share" && yes) {
          publishedInput = input as { title?: string; description?: string };
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              result: {
                text: "Shared",
                data: {
                  gameId: "g-1",
                  title: publishedInput.title ?? "Fly",
                  description: publishedInput.description ?? "",
                  name: "fly",
                  url: "https://ohmygame.ai/g/fly",
                },
              },
            }),
          });
        }
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data: {} } }) });
      });

      await page.goto(`${engine.url}/p/demo`);
      await page.getByRole("button", { name: enLocale.share.again }).click();

      const nameInput = page.getByLabel(enLocale.share.name);
      const descInput = page.getByLabel(enLocale.share.description);
      expect(await nameInput.inputValue()).toBe("Fly");
      expect(await descInput.inputValue()).toBe("Old description");
      expect(previewCalls).toBe(1);

      // Edit both fields, then trigger repeated window focus events (previously wiped both fields back to share.json).
      await nameInput.fill("Fly v2");
      await descInput.fill("Brand new description");
      const refocus = async () => {
        const before = whoamiCalls;
        await page.evaluate('window.dispatchEvent(new Event("focus")); window.whoami');
        expect(whoamiCalls).toBeGreaterThan(before);
      };
      await refocus();
      // Unchanged account_whoami payload must not churn the user object reference or re-run share preview.
      expect(await page.getAttribute('[data-testid="user-ref-count"]', "data-count")).toBe("1");
      expect(previewCalls).toBe(1);
      expect(await nameInput.inputValue()).toBe("Fly v2");
      expect(await descInput.inputValue()).toBe("Brand new description");

      // Even a genuine user profile change (display name updated) must still keep the user's draft intact.
      currentUserName = "Alice Renamed";
      await refocus();
      await expect.poll(() => page.getAttribute('[data-testid="user-ref-count"]', "data-count")).toBe("2");
      expect(previewCalls).toBe(1);
      expect(await nameInput.inputValue()).toBe("Fly v2");
      expect(await descInput.inputValue()).toBe("Brand new description");

      // Changing the cover re-runs preview (`look()`) without clobbering edited title/description.
      await page.getByRole("switch", { name: enLocale.share.automaticLabel }).click();
      await expect.poll(() => previewCalls).toBe(2);
      expect(await nameInput.inputValue()).toBe("Fly v2");
      expect(await descInput.inputValue()).toBe("Brand new description");

      // Clearing description to "" stays empty instead of falling back to preview's old description.
      await descInput.fill("");
      expect(await descInput.inputValue()).toBe("");
      await descInput.fill("Brand new description");

      await page.getByRole("button", { name: enLocale.share.again }).click();
      await expect.poll(() => publishedInput).toEqual({ title: "Fly v2", description: "Brand new description" });

      // Published view offers Link & QR alongside the Launch Poster tab (true 3:4 / 16:9, Dark / Light, restrained OhMyGame signature, real 2x PNG export).
      await page.getByRole("radio", { name: enLocale.share.tabPoster }).click();
      const posterSvg = page.locator("svg.publication-poster-svg");
      await posterSvg.waitFor();
      const portraitWidth = Number(await posterSvg.getAttribute("width"));
      const portraitHeight = Number(await posterSvg.getAttribute("height"));
      expect(portraitWidth * 4).toBe(portraitHeight * 3);
      const portraitText = (await posterSvg.textContent()) ?? "";
      expect(portraitText).toContain("Fly v2");
      expect(portraitText).toContain("OhMyGame");
      expect(portraitText).not.toContain("Made with");

      await page.getByRole("radio", { name: enLocale.share.poster.landscape }).click();
      expect(await posterSvg.getAttribute("width")).toBe("560");
      expect(await posterSvg.getAttribute("height")).toBe("315");

      await page.getByRole("radio", { name: enLocale.share.poster.light }).click();
      expect(await posterSvg.locator(":scope > rect").first().getAttribute("fill")).toBe("#FFFFFF");

      // Switching away to Link & QR and back preserves chosen poster ratio and theme.
      await page.getByRole("radio", { name: enLocale.share.tabLink }).click();
      await page.getByRole("radio", { name: enLocale.share.tabPoster }).click();
      expect(await posterSvg.getAttribute("width")).toBe("560");
      expect(await posterSvg.locator(":scope > rect").first().getAttribute("fill")).toBe("#FFFFFF");

      // Real 2x PNG download produces a valid 1120x630 opaque PNG with light background pixels.
      const saveBtn = page.getByRole("button", { name: enLocale.share.poster.save });
      await expect.poll(() => saveBtn.isDisabled()).toBe(false);
      const [downloaded] = await Promise.all([
        page.waitForEvent("download"),
        saveBtn.click(),
      ]);
      expect(downloaded.suggestedFilename()).toBe("fly-landscape.png");
      const downloadPath = await downloaded.path();
      expect(downloadPath).toBeTruthy();
      const decoded = await readPicture(downloadPath!);
      expect(decoded.width).toBe(1120);
      expect(decoded.height).toBe(630);
      // Sample an interior light-card pixel near the right margin (outside the rounded corner and cover).
      const sampleOffset = (60 * decoded.width + 1090) * 4;
      expect(decoded.data[sampleOffset]).toBe(255);
      expect(decoded.data[sampleOffset + 1]).toBe(255);
      expect(decoded.data[sampleOffset + 2]).toBe(255);
      expect(decoded.data[sampleOffset + 3]).toBe(255);

      // Long Chinese title and emoji author name stay within landscape width bounds and export cleanly without surrogate errors.
      currentUserName = "🎮 Games";
      await refocus();
      await page.getByRole("button", { name: enLocale.share.again }).click();
      await page.getByLabel(enLocale.share.name).fill("一个非常非常非常长的中文游戏标题需要正确截断");
      await page.getByRole("button", { name: enLocale.share.again }).click();
      await page.getByRole("radio", { name: enLocale.share.tabPoster }).click();
      await page.getByRole("radio", { name: enLocale.share.poster.portrait }).click();
      const emojiPosterText = (await posterSvg.textContent()) ?? "";
      expect(emojiPosterText).toContain("🎮G");
      await page.getByRole("radio", { name: enLocale.share.poster.landscape }).click();
      const titleBoxWidth = await posterSvg.locator("text").first().evaluate((el) => (el as unknown as { getComputedTextLength(): number }).getComputedTextLength());
      expect(titleBoxWidth).toBeLessThanOrEqual(188);
      const [emojiDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: enLocale.share.poster.save }).click(),
      ]);
      const emojiPng = await readPicture((await emojiDownload.path())!);
      expect(emojiPng.width).toBe(1120);
      expect(emojiPng.height).toBe(630);
    } finally {
      await browser.close();
    }
  });

  test("faulty published games read once, show sidebar/button yellow dots and bottom-right notice, and style faulty cards only in My games", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "faults-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const appPath = path.join(webRoot, "src/app.tsx");
    const appCssPath = path.join(webRoot, "src/app.css");
    const uiPath = path.join(webRoot, "src/ui/index.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    writeFileSync(
      entry,
      `
import { createElement as h } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { App } from ${JSON.stringify(appPath)};
import ${JSON.stringify(appCssPath)};
import { ToastProvider } from ${JSON.stringify(uiPath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(ToastProvider, null, h(App)));
});
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--define",
        '__OMG_APP_VERSION__="0.0.0-test"',
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/faults-entry.css"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/faults-entry.js"></script></body></html>`,
    );

    let creatorCalls = 0;
    const unpublishedIds: string[] = [];
    const myGames = [
      {
        id: "game-broken",
        title: "Broken Orbit",
        author: "Alice",
        authorId: "user-1",
        url: "https://ohmygame.ai/g/broken-orbit",
        playUrl: "https://play.ohmygame.ai/broken-orbit/",
        views: 12,
        likes: 3,
        publishedAt: "2026-12-20T00:00:00.000Z",
        deploymentStatus: "degraded",
        listed: true,
      },
      {
        id: "game-broken-2",
        title: "Lost Nebula",
        author: "Alice",
        authorId: "user-1",
        url: "https://ohmygame.ai/g/lost-nebula",
        playUrl: "https://play.ohmygame.ai/lost-nebula/",
        views: 5,
        likes: 1,
        publishedAt: "2026-12-19T00:00:00.000Z",
        deploymentStatus: "degraded",
        listed: true,
      },
      {
        id: "game-ok",
        title: "Healthy Comet",
        author: "Alice",
        authorId: "user-1",
        url: "https://ohmygame.ai/g/healthy-comet",
        playUrl: "https://play.ohmygame.ai/healthy-comet/",
        views: 40,
        likes: 9,
        publishedAt: "2026-12-21T00:00:00.000Z",
        deploymentStatus: "ready",
        listed: true,
      },
    ];

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US" });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("omg.onboarding", "done");
        localStorage.setItem("omg.letterSeen", "beta6");
        localStorage.setItem("omg.whatsNew.lastSeenVersion", "0.0.0-test");
      });
      await page.route("**/v1/events*", (route) => route.abort());
      await page.route("**/v1/ui*", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            choices: {
              "omg.onboarding": "done",
              "omg.letterSeen": "beta6",
              "omg.whatsNew.lastSeenVersion": "0.0.0-test",
            },
          }),
        }),
      );
      await page.route("**/v1/catalog*", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ entries: [] }) }),
      );
      await page.route("**/v1/call/**", async (route) => {
        const url = new URL(route.request().url());
        const call = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        const ok = (data: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data } }) });
        if (call === "account_whoami") return ok({ user: { id: "user-1", name: "Alice" } });
        if (call === "community_creator") {
          creatorCalls += 1;
          return ok({ author: { id: "user-1", name: "Alice" }, likes: 12, mine: true, games: myGames });
        }
        if (call === "community") return ok({ games: myGames });
        if (call === "unshare") {
          const payload = route.request().postDataJSON() as { game?: string } | undefined;
          if (payload?.game) unpublishedIds.push(payload.game);
          return ok({ gameId: payload?.game });
        }
        if (call === "project_list") return ok({ projects: [] });
        if (call === "plugin_list") return ok({ plugins: [] });
        if (call === "config_get") return ok({});
        if (call === "status") return ok({ engineVersion: "0.0.0-test" });
        return ok({});
      });

      await page.goto(`${engine.url}/community`);
      await expect.poll(() => creatorCalls, { timeout: 10_000 }).toBe(1);

      // Sidebar "Community" and Community header "My games" show yellow dots; bottom-right notice renders.
      await page.waitForSelector('[data-sidebar-entry="community"] .sidebar-item-dot', { timeout: 10_000 });
      await page.waitForSelector(".community-filters-end .community-fault-dot", { timeout: 10_000 });
      await page.waitForSelector(".community-fault-notice", { timeout: 10_000 });

      // Public Community feed never renders faulty card styling or badges.
      await page.waitForSelector(".community-card", { timeout: 10_000 });
      expect(await page.locator(".community-card.is-faulty").count()).toBe(0);
      expect(await page.locator(".community-card-fault-pill").count()).toBe(0);

      // Clicking "Go to My games" dismisses the popup and reuses the single initial read without refetching.
      await page.getByRole("button", { name: enLocale.community.goToMyGames }).click();
      await page.waitForSelector(".community-fault-banner", { timeout: 10_000 });
      expect(await page.locator(".community-fault-notice").count()).toBe(0);
      expect(creatorCalls).toBe(1);

      // Only the degraded games get faulty styling inside My games.
      expect(await page.locator(".community-card.is-faulty").count()).toBe(2);
      expect(await page.locator(".community-card-fault-pill").count()).toBe(2);

      // One-click unpublish opens a secondary confirmation dialog; Cancel leaves games untouched.
      const unpublishAllBtn = page.locator(".community-fault-banner-action");
      await unpublishAllBtn.click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ state: "visible", timeout: 10_000 });
      expect(await dialog.textContent()).toContain("Broken Orbit");
      expect(await dialog.textContent()).toContain("Lost Nebula");
      await dialog.getByRole("button", { name: enLocale.common.cancel }).click();
      expect(unpublishedIds).toEqual([]);
      expect(await page.locator(".community-card.is-faulty").count()).toBe(2);

      // Confirming unpublishes all faulty games, clears the banner and sidebar dot, and keeps healthy games.
      await unpublishAllBtn.click();
      await dialog.waitFor({ state: "visible", timeout: 10_000 });
      await dialog.getByRole("button", { name: "Unpublish 2 games" }).click();
      await expect.poll(() => unpublishedIds, { timeout: 10_000 }).toEqual(["game-broken", "game-broken-2"]);
      await expect.poll(() => page.locator(".community-fault-banner").count(), { timeout: 10_000 }).toBe(0);
      expect(await page.locator(".community-card.is-faulty").count()).toBe(0);
      expect(await page.locator('[data-sidebar-entry="community"] .sidebar-item-dot').count()).toBe(0);
      expect(await page.locator(".community-card").count()).toBe(1);
      expect(await page.locator(".community-card").textContent()).toContain("Healthy Comet");
    } finally {
      await browser.close();
    }
  });

  test("AddPlugin and AddSkill handle GitHub rate limits inline with auto-retry", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "gh-rl-entry.ts");
    const bundleDir = path.join(home, "app/assets");
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(entry, [
      `import { createElement as h, useState } from ${JSON.stringify(path.join(webRoot, "node_modules/react/index.js"))};`,
      `import { createRoot } from ${JSON.stringify(path.join(webRoot, "node_modules/react-dom/client.js"))};`,
      `import { AddPlugin } from ${JSON.stringify(path.join(webRoot, "src/pages/plugins.tsx"))};`,
      `import { AddSkill } from ${JSON.stringify(path.join(webRoot, "src/pages/skill-discover.tsx"))};`,
      `import { initLanguage } from ${JSON.stringify(path.join(webRoot, "src/i18n.ts"))};`,
      `import ${JSON.stringify(path.join(webRoot, "src/ohmygame.css"))};`,
      `import ${JSON.stringify(path.join(webRoot, "src/app.css"))};`,
      `function Harness() { const [tab, setTab] = useState("plugin"); return tab === "plugin" ? h(AddPlugin, { from: "github", onClose: () => setTab("skill"), onAdded: async () => {} }) : h(AddSkill, { from: "github", projects: [{ root: "/tmp/g1", name: "Game 1", kind: "game" }], onClose: () => {}, onInstalled: () => {} }); }`,
      `initLanguage("en"); createRoot(document.getElementById("root")).render(h(Harness));`,
    ].join("\n"));
    execFileSync(process.env.OMG_BUN || "bun", ["build", entry, "--outdir", bundleDir, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui"], { cwd: webRoot, stdio: "pipe" });
    writeFileSync(path.join(home, "app/index.html"), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/gh-rl-entry.css"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/gh-rl-entry.js"></script></body></html>`);

    let pluginCalls = 0;
    let skillMode: "authed-rl" | "plain-403" = "authed-rl";
    let status: { login?: string; signIn?: { code: string; url: string } } = {};
    const browser = await launchBrowser();
    try {
      const page = await (await browser.newContext({ locale: "en-US" })).newPage();
      await page.addInitScript("window.open = () => null;");
      await page.route("**/v1/call/**", async (route) => {
        const call = decodeURIComponent(new URL(route.request().url()).pathname.slice("/v1/call/".length));
        const ok = (data: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data } }) });
        const fail = (error: Record<string, unknown>) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error }) });
        if (call === "github_status") return ok(status);
        if (call === "github_login") { status = { signIn: { code: "RATE-2052", url: "https://github.com/login/device" } }; return ok(status); }
        if (call === "plugin_add") {
          pluginCalls += 1;
          if (!status.login) return fail({ code: "unavailable", message: "GitHub API rate limit exceeded", reason: "github_rate_limit", next: "omg github login", retryable: true });
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ confirm: { text: "Install", data: { name: "demo", version: "1.0.0", description: "Demo", entries: 1, skills: 0, hosts: [], keys: [], code: false } } }) });
        }
        if (call === "skill_add") {
          return skillMode === "authed-rl"
            ? fail({ code: "unavailable", message: "GitHub API rate limit exceeded on your signed-in GitHub account; resets at 2026-12-24 12:15:00 UTC.", reason: "github_rate_limit", retryable: true })
            : fail({ code: "unavailable", message: "GitHub answered 403 for acme/private", retryable: false });
        }
        return ok({});
      });
      await page.goto(`${engine.url}/`);
      // 1. AddPlugin: unauthenticated rate limit -> inline Connect GitHub -> auto-retry once into preview.
      await page.getByPlaceholder("https://github.com/owner/repo").fill("maker/demo");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByRole("button", { name: enLocale.settings.account.githubSignIn }).click();
      await page.getByText("RATE-2052").waitFor({ timeout: 5_000 });
      status = { login: "Octo" };
      await page.evaluate("window.dispatchEvent(new Event('focus'))");
      await page.getByText("demo").first().waitFor({ timeout: 5_000 });
      expect(pluginCalls).toBe(2);
      // 2. AddSkill: authenticated rate limit omits Connect GitHub; plain 403 does not trigger rate-limit UI.
      await page.getByRole("button", { name: "Close" }).click();
      await page.getByPlaceholder("https://github.com/owner/repo").fill("acme/skills");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByText(enLocale.githubRateLimit.authenticatedTitle).waitFor({ timeout: 5_000 });
      expect(await page.getByRole("button", { name: enLocale.settings.account.githubSignIn }).count()).toBe(0);
      skillMode = "plain-403";
      await page.getByPlaceholder("https://github.com/owner/repo").fill("acme/private");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByText("GitHub answered 403 for acme/private").waitFor({ timeout: 5_000 });
      expect(await page.locator(".github-rate-limit").count()).toBe(0);
    } finally { await browser.close(); }
  });

  test("NewProject separates source from destination, supports pasted local paths, deduplicates copy names, and preserves destination parent", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "import-dialog-entry.ts");
    const bundleDir = path.join(home, "app/assets");
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(entry, [
      `import { createElement as h, useState } from ${JSON.stringify(path.join(webRoot, "node_modules/react/index.js"))};`,
      `import { createRoot } from ${JSON.stringify(path.join(webRoot, "node_modules/react-dom/client.js"))};`,
      `import { NewProject } from ${JSON.stringify(path.join(webRoot, "src/pages/projects.tsx"))};`,
      `import { ToastProvider } from ${JSON.stringify(path.join(webRoot, "src/ui/index.ts"))};`,
      `import { initLanguage } from ${JSON.stringify(path.join(webRoot, "src/i18n.ts"))};`,
      `import ${JSON.stringify(path.join(webRoot, "src/ohmygame.css"))};`,
      `import ${JSON.stringify(path.join(webRoot, "src/app.css"))};`,
      `const projects = [{ root: "C:\\\\Games\\\\metroidvania_soul", name: "metroidvania_soul", title: "Soul Demo", kind: "game", addedAt: "2026-12-01T00:00:00Z", lastUsedAt: "2026-12-01T00:00:00Z", missing: false }];`,
      `function Harness() {`,
      `  const [key, setKey] = useState(0);`,
      `  window.__reopenImport = () => setKey((n) => n + 1);`,
      `  return h(ToastProvider, null, h(NewProject, { key, projects, projectsFolder: "C:\\\\Games", onClose: () => {} }));`,
      `}`,
      `initLanguage("en"); createRoot(document.getElementById("root")).render(h(Harness));`,
    ].join("\n"));
    execFileSync(process.env.OMG_BUN || "bun", ["build", entry, "--outdir", bundleDir, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui"], { cwd: webRoot, stdio: "pipe" });
    writeFileSync(path.join(home, "app/index.html"), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/import-dialog-entry.css"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/import-dialog-entry.js"></script></body></html>`);

    const calls: { entry: string; cwd?: string; body: Record<string, unknown> }[] = [];
    const browser = await launchBrowser();
    try {
      const page = await (await browser.newContext({ locale: "en-US" })).newPage();
      await page.addInitScript(`
        window.__pickFolderResult = "D:\\\\Projects";
        window.__pickFoldersResult = ["C:\\\\Games\\\\metroidvania_soul", "E:\\\\Other\\\\alpha"];
        window.__TAURI_INTERNALS__ = {
          invoke: async (cmd) => {
            if (cmd === "pick_folder") return window.__pickFolderResult;
            if (cmd === "pick_folders") return window.__pickFoldersResult;
            return null;
          },
        };
      `);
      await page.route("**/v1/call/**", async (route) => {
        const entryName = decodeURIComponent(new URL(route.request().url()).pathname.slice("/v1/call/".length));
        const rawCwd = route.request().headers()["x-omg-cwd"];
        const cwd = rawCwd ? decodeURIComponent(rawCwd) : undefined;
        const body = route.request().postDataJSON() as Record<string, unknown>;
        calls.push({ entry: entryName, ...(cwd ? { cwd } : {}), body });
        const ok = (data: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data } }) });
        if (entryName === "project_init") return ok({ root: cwd ?? "E:\\MyGame\\godot4-project\\3d\\metroidvania_soul", created: true });
        if (entryName === "project_new") return ok({ root: String(body.folder ?? ""), from: String(body.from ?? ""), files: 1 });
        if (entryName === "project_list") return ok({ projects: [] });
        return ok({});
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.goto(`${engine.url}/`);

      // 1. Empty state hides destination controls, has only one Choose folder button, focuses Local folder path, and disables Import.
      const pathInput = page.getByLabel(enLocale.newProject.localPath);
      await pathInput.waitFor({ timeout: 5_000 });
      expect(pageErrors).toEqual([]);
      expect(await page.evaluate("document.activeElement?.tagName")).toBe("INPUT");
      expect(await page.getByLabel(enLocale.newProject.saveTo).count()).toBe(0);
      expect(await page.getByLabel(enLocale.newProject.folderName).count()).toBe(0);
      expect(await page.getByRole("button", { name: enLocale.newProject.chooseFolder }).count()).toBe(1);
      expect(await page.getByRole("button", { name: enLocale.newProject.import }).isDisabled()).toBe(true);

      // 2. Pasting a quoted Windows folder path immediately enables "Open folder" and runs project_init without needing the picker.
      await pathInput.fill('"E:\\MyGame\\godot4-project\\3d\\metroidvania_soul"');
      const openBtn = page.getByRole("button", { name: enLocale.newProject.openFolder });
      expect(await openBtn.isDisabled()).toBe(false);
      await openBtn.click();
      await expect.poll(() => calls.some((call) => call.entry === "project_init")).toBe(true);
      expect(calls.find((call) => call.entry === "project_init")?.cwd).toBe("E:\\MyGame\\godot4-project\\3d\\metroidvania_soul");

      // 3. Reopen, paste colliding folder name, toggle Copy -> deduplicated Folder name, traversal rejected, and WYSIWYG Browse (no appended \my-game).
      await page.evaluate("window.__reopenImport()");
      await page.getByLabel(enLocale.newProject.localPath).fill("E:\\Backup\\metroidvania_soul");
      await page.getByText(enLocale.newProject.copyInstead).click();
      expect(await page.getByLabel(enLocale.newProject.saveTo).inputValue()).toBe("C:\\Games");
      expect(await page.getByLabel(enLocale.newProject.folderName).inputValue()).toBe("metroidvania_soul-2");
      await page.getByLabel(enLocale.newProject.folderName).fill("../Other/Game");
      await page.getByText(enLocale.newProject.invalidFolderName).waitFor({ timeout: 5_000 });
      expect(await page.getByRole("button", { name: enLocale.newProject.copyAndImport }).isDisabled()).toBe(true);
      await page.getByLabel(enLocale.newProject.folderName).fill("metroidvania_soul-2");
      await page.getByRole("button", { name: enLocale.newProject.browse }).click();
      expect(await page.getByLabel(enLocale.newProject.saveTo).inputValue()).toBe("D:\\Projects");
      expect(await page.getByLabel(enLocale.newProject.folderName).inputValue()).toBe("metroidvania_soul-2");
      await page.getByRole("button", { name: enLocale.newProject.copyAndImport }).click();
      await expect.poll(() => calls.some((call) => call.entry === "project_new")).toBe(true);
      expect(calls.find((call) => call.entry === "project_new")?.body).toEqual({
        folder: "D:\\Projects\\metroidvania_soul-2",
        from: "E:\\Backup\\metroidvania_soul",
      });

      // 4. Exact registered root shows display title + "Open project", whereas nested subfolder keeps "Open folder".
      await page.evaluate("window.__reopenImport()");
      await page.getByLabel(enLocale.newProject.localPath).fill("C:\\Games\\metroidvania_soul");
      await page.getByText("Soul Demo").waitFor({ timeout: 5_000 });
      expect(await page.getByRole("button", { name: enLocale.newProject.openExisting }).isVisible()).toBe(true);
      await page.getByLabel(enLocale.newProject.localPath).fill("C:\\Games\\metroidvania_soul\\subgame");
      expect(await page.getByRole("button", { name: enLocale.newProject.openFolder }).isVisible()).toBe(true);

      // 5. Batch -> single transition preserves user-chosen destination parent, and singular pending count uses "Open folder".
      await page.evaluate("window.__reopenImport()");
      await page.getByRole("button", { name: enLocale.newProject.chooseFolder }).click();
      await page.getByText("2 selected").waitFor({ timeout: 5_000 });
      expect(await page.getByRole("button", { name: enLocale.newProject.openFolder }).isVisible()).toBe(true);
      await page.getByText(enLocale.newProject.copyInsteadMany).click();
      await page.evaluate('window.__pickFolderResult = "D:\\\\BatchDest"');
      await page.getByRole("button", { name: enLocale.newProject.browse }).click();
      expect(await page.getByLabel(enLocale.newProject.destinationFolder).inputValue()).toBe("D:\\BatchDest");
      await page.getByRole("button", { name: "Remove alpha" }).click();
      expect(await page.getByLabel(enLocale.newProject.saveTo).inputValue()).toBe("D:\\BatchDest");
      expect(pageErrors).toEqual([]);
    } finally { await browser.close(); }
  });

  test("StrictMode dev replay keeps workspace Code/Assets/Git loaders, studio reloads, PhonePreviewQrDialog, and useAgentModels working", async () => {
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "strict-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const projectPath = path.join(webRoot, "src/pages/project.tsx");
    const studioHooksPath = path.join(webRoot, "src/pages/studio-hooks.ts");
    const modelPickerPath = path.join(webRoot, "src/pages/model-picker.tsx");
    const uiPath = path.join(webRoot, "src/ui/index.ts");
    const enginePath = path.join(webRoot, "src/engine.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    writeFileSync(
      entry,
      `
import { StrictMode, createElement as h, useEffect, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { Project } from ${JSON.stringify(projectPath)};
import { useProjectPlugin, useProjectSkill } from ${JSON.stringify(studioHooksPath)};
import { useAgentModels } from ${JSON.stringify(modelPickerPath)};
import { ToastProvider } from ${JSON.stringify(uiPath)};
import { projectClient } from ${JSON.stringify(enginePath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

const pluginClient = projectClient("/tmp/strict-plugin");
window.modelSignals = [];
const modelClient = {
  run(name, input, options) {
    window.modelSignals.push(options.signal);
    return pluginClient.run(name, input, options);
  },
};

function StrictProbe() {
  const [mountCount, setMountCount] = useState(0);
  const [skillActive, setSkillActive] = useState(true);
  const skillClient = projectClient("/tmp/strict-skill");
  const pluginState = useProjectPlugin(pluginClient, "/tmp/strict-plugin", "demo-plugin");
  const skillState = useProjectSkill(skillClient, "/tmp/strict-skill", skillActive);
  const { models, load } = useAgentModels(modelClient);

  useEffect(() => {
    setMountCount((n) => n + 1);
  }, []);

  useEffect(() => {
    load(["pi"]);
  }, [load]);

  const piModels = models.pi;
  const piText = Array.isArray(piModels) ? piModels.map((m) => m.id).join(",") : String(piModels ?? "none");
  const pluginTitle = pluginState.plugin && pluginState.plugin.problem === undefined ? String(pluginState.plugin.displayName ?? pluginState.plugin.name) : "none";
  const skillName = skillState.studio ? (skillState.studio.skills[0]?.name ?? "empty") : skillState.studio === null ? "null" : "loading";

  return h(
    "div",
    { "data-testid": "strict-probe" },
    h("span", { "data-testid": "strict-mounts" }, String(mountCount)),
    h("span", { "data-testid": "probe-plugin" }, pluginTitle),
    h("span", { "data-testid": "probe-skill" }, skillName),
    h("span", { "data-testid": "probe-models" }, piText),
    h(
      "button",
      {
        type: "button",
        "data-testid": "trigger-plugin-log",
        onClick: () => void pluginState.reload(),
      },
      "Log",
    ),
    h(
      "button",
      {
        type: "button",
        "data-testid": "toggle-skill-active",
        onClick: () => setSkillActive((current) => !current),
      },
      "ToggleSkill",
    ),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(
    h(
      StrictMode,
      null,
      h(
        ToastProvider,
        null,
        h(StrictProbe),
        h(Project, { name: "strict-demo", paid: new Set() }),
      ),
    ),
  );
});
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--define",
        'process.env.NODE_ENV="development"',
        "--define",
        '__OMG_APP_VERSION__="0.0.0-test"',
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, env: { ...process.env, NODE_ENV: "development" }, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/strict-entry.js"></script></body></html>`,
    );

    let filesCalls = 0;
    let assetsCalls = 0;
    let gitCalls = 0;
    let pluginCalls = 0;
    let skillCalls = 0;
    let deviceCalls = 0;
    let releaseFirstFiles!: () => void;
    const firstFilesGate = new Promise<void>((resolve) => (releaseFirstFiles = resolve));
    let releaseSlowSkill!: () => void;
    const slowSkillGate = new Promise<void>((resolve) => (releaseSlowSkill = resolve));
    let slowSkillStarted!: () => void;
    const slowSkillReady = new Promise<void>((resolve) => (slowSkillStarted = resolve));

    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ locale: "en-US" });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.addInitScript({
        content: `localStorage.setItem("omg.onboarding", "done"); localStorage.setItem("omg.letterSeen", "0.0.0-beta.6");`,
      });
      await page.route("**/v1/events*", (route) => route.abort());
      await page.route("**/v1/ui*", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ values: {} }) }),
      );
      await page.route("**/v1/files*", (route) =>
        route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") }),
      );
      await page.route("**/v1/call/**", async (route) => {
        const url = new URL(route.request().url());
        const entryName = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        const ok = (data: unknown) =>
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { text: "", data } }) });
        if (entryName === "project_list") {
          return ok({
            projects: [{ name: "strict-demo", root: "/tmp/strict-demo", missing: false, addedAt: "2026-12-23T00:00:00Z", lastUsedAt: "2026-12-23T00:00:00Z" }],
          });
        }
        if (entryName === "preview") return ok({ url: "about:blank", lanUrl: "http://192.168.1.9:4321", page: true });
        if (entryName === "project_files") {
          const call = ++filesCalls;
          if (call === 1) {
            // Delay the first StrictMode-mount request so it resolves after the remount's fresh loader.
            await firstFilesGate;
            return ok({ files: [{ path: "stale-first.ts", size: 10 }], folders: [] });
          }
          const files = [
            { path: "index.html", size: 120 },
            { path: "main.ts", size: 480 },
            ...(call > 2 ? [{ path: "refreshed.ts", size: 64 }] : []),
          ];
          return ok({ files, folders: [] });
        }
        if (entryName === "project_assets") {
          const call = ++assetsCalls;
          return ok({
            assets: [
              { path: "hero.png", kind: "image", size: 256, modifiedAt: "2026-12-23T00:00:00Z", inGame: true },
              ...(call > 1 ? [{ path: "boss.png", kind: "image", size: 512, modifiedAt: "2026-12-23T00:01:00Z", inGame: true }] : []),
            ],
          });
        }
        if (entryName === "file_changes") {
          gitCalls++;
          return ok({ available: true, changes: [{ path: "main.ts", change: "modified" }] });
        }
        if (entryName === "device_list") {
          deviceCalls++;
          return ok({
            devices: [{ id: "dev-1", name: "Pixel Phone", lastSeenAt: "2026-12-23T00:00:00Z" }],
            url: "http://192.168.1.9:4321",
          });
        }
        if (entryName === "project_plugin") {
          const cwd = decodeURIComponent(route.request().headers()["x-omg-cwd"] ?? "");
          if (cwd !== "/tmp/strict-plugin") return ok({ plugin: null });
          const call = ++pluginCalls;
          return ok({
            plugin: {
              name: "demo-plugin",
              displayName: call <= 2 ? "Demo Plugin v1" : "Demo Plugin v2",
              description: "Demo",
              version: "0.1.0",
              folder: "/tmp/strict-plugin/plugin",
              relative: "plugin",
              linked: false,
              scope: "studio",
              pages: [],
              entries: [],
              uses: [],
              secrets: [],
              programs: [],
              skills: [],
              templates: [],
              errorCount: 0,
            },
          });
        }
        if (entryName === "project_skill") {
          const call = ++skillCalls;
          if (call === 3) {
            slowSkillStarted();
            await slowSkillGate;
          }
          return ok({
            studio: {
              folder: "/tmp/strict-skill/skills",
              relative: "skills",
              skills: [{ name: call <= 2 ? "demo-skill-v1" : "stale-skill", path: "skills/demo/SKILL.md", description: "Demo", linked: false }],
            },
          });
        }
        if (entryName === "chat_models") {
          return ok({ models: [{ id: "gpt-5", title: "GPT-5", default: true }] });
        }
        if (entryName === "playtest_list") return ok({ playtests: [] });
        if (entryName === "chats") return ok({ chats: [], agents: [] });
        if (entryName === "skill_list") return ok({ skills: [] });
        if (entryName === "account_whoami") return ok({ signedIn: false });
        if (entryName === "agents") return ok({ agents: [] });
        if (entryName === "plugin_list") return ok({ plugins: [] });
        return ok({});
      });

      await page.goto(`${engine.url}/p/strict-demo`);

      // Confirm dev React StrictMode actually replayed mount effects twice.
      await expect.poll(async () => ({ mounts: await page.getByTestId("strict-mounts").textContent(), errors: [...pageErrors] }), { timeout: 5_000 }).toEqual({
        mounts: "2",
        errors: [],
      });

      // Open Code panel via `+` picker: files and Git changes load under StrictMode instead of rendering an empty `.dock-view`.
      await page.locator(".dock-area-center .dock-add").click();
      await page.getByRole("menuitem", { name: enLocale.panels.files }).click();
      await page.waitForSelector(".code-view");
      await expect.poll(() => page.locator(".code-view").textContent()).toContain("index.html");
      await expect.poll(() => page.locator(".code-view").textContent()).toContain("main.ts");
      await expect.poll(() => gitCalls).toBeGreaterThan(0);
      await expect.poll(() => page.locator(".git-change-count").textContent()).toBe("1");

      // Release the delayed first-mount `project_files` response: its disposed loader must not overwrite live files.
      releaseFirstFiles();
      await page.waitForTimeout(50);
      expect(await page.locator(".code-view").textContent()).not.toContain("stale-first.ts");
      expect(await page.locator(".code-view").textContent()).toContain("main.ts");

      // Manual refresh in Code panel still triggers the active coalesced loader.
      await page.getByRole("button", { name: enLocale.files.refresh }).click();
      await expect.poll(() => page.locator(".code-view").textContent()).toContain("refreshed.ts");

      // Open Assets panel via `+` picker: assets load and refresh under StrictMode instead of rendering an empty `.dock-view`.
      await page.locator(".dock-area-center .dock-add").click();
      await page.getByRole("menuitem", { name: enLocale.panels.assets }).click();
      await page.waitForSelector(".assets-pane");
      await expect.poll(() => page.locator(".assets-pane").textContent()).toContain("hero.png");
      await page.getByRole("button", { name: enLocale.assets.refresh }).click();
      await expect.poll(() => page.locator(".assets-pane").textContent()).toContain("boss.png");

      // PhonePreviewQrDialog restores `mountedRef.current = true` across StrictMode replay and loads devices.
      await page.getByRole("tab", { name: enLocale.panels.game }).click();
      await page.getByRole("button", { name: enLocale.game.more }).click();
      await page.getByRole("menuitem", { name: enLocale.game.playOnPhone }).click();
      await expect.poll(() => deviceCalls).toBeGreaterThan(0);
      await expect.poll(() => page.getByRole("dialog").textContent()).toContain("Pixel Phone");
      await page.keyboard.press("Escape");

      // Studio hooks keep live coalesced reloads alive after StrictMode replay, and Skill deactivation ignores stale results.
      await expect.poll(() => page.getByTestId("probe-plugin").textContent()).toBe("Demo Plugin v1");
      await page.getByTestId("trigger-plugin-log").click();
      await expect.poll(() => page.getByTestId("probe-plugin").textContent()).toBe("Demo Plugin v2");

      await expect.poll(() => page.getByTestId("probe-skill").textContent()).toBe("demo-skill-v1");
      // Toggle off -> on (starts slow call #3) -> off before call #3 resolves; stale response must not overwrite `null`.
      await page.getByTestId("toggle-skill-active").click();
      await expect.poll(() => page.getByTestId("probe-skill").textContent()).toBe("null");
      await page.getByTestId("toggle-skill-active").click();
      await slowSkillReady;
      await page.getByTestId("toggle-skill-active").click();
      await expect.poll(() => page.getByTestId("probe-skill").textContent()).toBe("null");
      releaseSlowSkill();
      await page.waitForTimeout(50);
      expect(await page.getByTestId("probe-skill").textContent()).toBe("null");

      // StrictMode aborts the first load before it necessarily reaches Playwright's route.
      // Observe both attempts at the client and verify that the replay renders its response.
      expect(await page.evaluate("modelSignals.map(signal => signal.aborted)")).toEqual([true, false]);
      await expect.poll(() => page.getByTestId("probe-models").textContent()).toBe("gpt-5");
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});

test("en and zh-CN locale trees have exact key parity including errorBoundary strings", () => {
  const leafKeys = (node: Record<string, unknown>, prefix = ""): string[] =>
    Object.entries(node).flatMap(([key, value]) => {
      const full = prefix ? `${prefix}.${key}` : key;
      return typeof value === "object" && value !== null ? leafKeys(value as Record<string, unknown>, full) : [full];
    });
  const enKeys = leafKeys(enLocale).sort();
  const zhKeys = leafKeys(zhCNLocale).sort();
  expect(zhKeys).toEqual(enKeys);
  for (const key of ["pageTitle", "panelTitle", "description", "copyDetails"] as const) {
    expect(enLocale.errorBoundary[key].length).toBeGreaterThan(0);
    expect(zhCNLocale.errorBoundary[key].length).toBeGreaterThan(0);
  }
  expect(enLocale.canvas.format).toBe("Format");
  expect(enLocale.canvas.voice).toBe("Voice");
  expect(zhCNLocale.canvas.format).toBe("格式");
  expect(zhCNLocale.canvas.voice).toBe("音色");
});

test("generation steps fold only waits for known jobs and keep the error and command available", () => {
  const id = "cd333faf-dd41-44bd-9b81-b1c6210c1ba8";
  const other = "84002ccf-352c-46c6-8e77-5501ce01cae5";
  type Tool = Extract<ChatItem, { kind: "tool" }>;
  const tool: Tool = {
    kind: "tool", at: "", id: "1", status: "failed", title: "Run", detail: "openai_error",
    step: { action: "command", target: "omg gen image ship --wait 0" },
    generation: { jobId: id, entry: "gen_image" },
  };
  const wait = (target: string): Tool => ({ kind: "tool", at: "", id: "2", title: "Wait", status: "done", step: shellStep(target) });
  const command = `omg job wait ${id} 2>&1 | tail -3`;
  expect(foldGenerationWaits([tool, wait(command)])).toEqual([{ ...tool, detail: `openai_error\n$ ${command}` }]);
  const second: Tool = { ...tool, id: "3", generation: { jobId: other, entry: "gen_image" } };
  const batch: Tool = { ...wait(""), detail: "mixed batch output", step: mcpStep("ohmygame", "job_wait", { job_ids: [id, other] }) };
  const foldedBatch = foldGenerationWaits([tool, second, batch]);
  expect(foldedBatch.map((item) => item.id)).toEqual(["1", "3"]);
  expect(foldedBatch[0]!.detail).toBe(`openai_error\njob_wait ${id} ${other}`);
  expect(shellStep(`omg job wait ${id} | tail -n 3`).waitForJobs).toEqual([id]);
  for (const target of [`${command}; ls`, `omg job wait ${id} ${other}`, "omg job wait unknown"]) {
    const tools = [tool, wait(target)];
    expect(foldGenerationWaits(tools)).toEqual(tools);
  }
});

test("foldDelegateWaits folds only waits belonging exclusively to delegated workers in the same turn", () => {
  const jobA = "11111111-1111-4111-8111-111111111111";
  const jobB = "22222222-2222-4222-8222-222222222222";
  const genJob = "33333333-3333-4333-8333-333333333333";
  const user: ChatItem = { kind: "user", id: "1", at: "", text: "run parallel workers" };
  const helperA: ChatItem = {
    kind: "tool", id: "2", at: "", status: "running", title: "Worker A",
    step: { action: "helper", target: "Prototype A", helper: { mode: "tracked", role: "codex", delegate: { project: "/tmp/a", chat: "aaaa1111", agent: "codex", jobId: jobA } } },
  };
  const helperB: ChatItem = {
    kind: "tool", id: "3", at: "", status: "running", title: "Worker B",
    step: { action: "helper", target: "Prototype B", helper: { mode: "tracked", role: "codex", delegate: { project: "/tmp/b", chat: "bbbb2222", agent: "codex", jobId: jobB } } },
  };
  const rawLaunch: ChatItem = {
    kind: "tool", id: "4", at: "", status: "done", title: "Used OhMyGame: chat_delegate",
    step: { action: "mcp", server: "ohmygame", name: "chat_delegate", waitForJobs: [jobA] },
  };
  const batchWait: ChatItem = {
    kind: "tool", id: "5", at: "", status: "done", title: "Wait",
    step: mcpStep("ohmygame", "job_wait", { job_ids: [jobA, jobB] }),
  };
  const mixedWait: ChatItem = {
    kind: "tool", id: "6", at: "", status: "done", title: "Mixed wait",
    step: mcpStep("ohmygame", "job_wait", { job_ids: [jobA, genJob] }),
  };
  const compoundCmd: ChatItem = {
    kind: "tool", id: "7", at: "", status: "done", title: "Compound",
    step: shellStep(`omg job wait ${jobA} && ls`),
  };
  const nextUser: ChatItem = { kind: "user", id: "8", at: "", text: "next turn" };
  const nextTurnWait: ChatItem = {
    kind: "tool", id: "9", at: "", status: "done", title: "Later wait",
    step: mcpStep("ohmygame", "job_wait", { job_ids: [jobA] }),
  };
  const folded = foldDelegateWaits([user, helperA, helperB, rawLaunch, batchWait, mixedWait, compoundCmd, nextUser, nextTurnWait]);
  expect(folded.map((item) => item.id)).toEqual(["1", "2", "3", "6", "7", "8", "9"]);
});

test("focus modality stays off until real keyboard navigation and clears on pointer input", () => {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  const doc: FocusModalityDocument = {
    documentElement: { dataset: { focusModality: "keyboard" } },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(listener as (event: Record<string, unknown>) => void);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener as (event: Record<string, unknown>) => void);
    },
  };
  const emit = (type: string, event: Record<string, unknown> = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };

  const stop = watchFocusModality(doc);
  try {
    // Starts suppressed so cold load / window reactivation / programmatic focus draws no ring.
    expect(isKeyboardFocusModality(doc)).toBe(false);
    // Cmd+Tab / Ctrl+Tab window/tab switches and IME composition must not turn keyboard rings on.
    for (const ignored of [
      { key: "Tab", metaKey: true },
      { key: "Tab", ctrlKey: true },
      { key: "Tab", isComposing: true },
    ]) {
      emit("keydown", ignored);
      emit("keyup", ignored);
      expect(isKeyboardFocusModality(doc)).toBe(false);
    }
    // Plain Tab, Shift+Tab, and macOS WebKit Option+Tab turn keyboard modality on; pointerdown clears it.
    emit("keydown", { key: "Tab" });
    expect(isKeyboardFocusModality(doc)).toBe(true);
    emit("pointerdown");
    expect(isKeyboardFocusModality(doc)).toBe(false);
    emit("keyup", { key: "Tab", shiftKey: true });
    expect(isKeyboardFocusModality(doc)).toBe(true);
    emit("pointerdown");
    expect(isKeyboardFocusModality(doc)).toBe(false);
    emit("keydown", { key: "Tab", altKey: true });
    expect(isKeyboardFocusModality(doc)).toBe(true);
    emit("pointerdown");
    expect(isKeyboardFocusModality(doc)).toBe(false);

    // Arrow keys inside text inputs, textareas, contentEditable, or comboboxes stay suppressed.
    for (const target of [
      { localName: "input", type: "text" },
      { localName: "textarea" },
      { localName: "div", isContentEditable: true },
      { localName: "button", getAttribute: (name: string) => (name === "role" ? "combobox" : null) },
    ]) {
      emit("keydown", { key: "ArrowDown", target });
      expect(isKeyboardFocusModality(doc)).toBe(false);
    }
    // Arrow keys on buttons or non-text inputs (radio/range) enable keyboard modality.
    emit("keydown", { key: "ArrowDown", target: { localName: "button" } });
    expect(isKeyboardFocusModality(doc)).toBe(true);
    emit("pointerdown");
    emit("keydown", { key: "ArrowRight", target: { localName: "input", type: "radio" } });
    expect(isKeyboardFocusModality(doc)).toBe(true);
  } finally {
    stop();
  }
  expect(isKeyboardFocusModality(doc)).toBe(false);
  emit("keydown", { key: "Tab" });
  expect(isKeyboardFocusModality(doc)).toBe(false);
});

test("web IDs work without randomUUID and keep distinct prefixes for canvas copies", () => {
  try {
    vi.stubGlobal("crypto", { randomUUID: () => "native-id" });
    expect(freshId()).toBe("native-id");

    let value = 0;
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(++value) });
    expect(freshId().slice(0, 8)).toBe("01010101");
    expect(freshId().slice(0, 8)).toBe("02020202");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("chunk recovery probes past transient 503s, bounds hangs, requires persisted cooldown, and supports forced retry", async () => {
  expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:4321/assets/settings-abc.js"))).toBe(true);
  expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
  expect(isChunkLoadError(new TypeError("error loading dynamically imported module: http://127.0.0.1/assets/x.js"))).toBe(true);
  expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/index.css"))).toBe(true);
  expect(isChunkLoadError(Object.assign(new Error("missing"), { name: "ChunkLoadError" }))).toBe(true);
  expect(isChunkLoadError(new TypeError("Failed to fetch"))).toBe(false);
  expect(isChunkLoadError(new Error("boom"))).toBe(false);

  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, value),
  };
  const okFetch = (async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;
  let now = 10_000;
  let reloads = 0;
  let probeCount = 0;
  const flakyFetch = (async () => {
    probeCount++;
    if (probeCount < 3) return new Response("temporarily unavailable", { status: 503, headers: { "content-type": "text/plain" } });
    return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }) as unknown as typeof fetch;

  resetChunkRecoveryForTest();
  // Retries past transient 503 responses during an in-place update, then reloads once HTML is back.
  expect(recoverChunkLoad({ storage, fetchFn: flakyFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {}, probeAttempts: 4 })).toBe(true);
  // A concurrent failure in the same page load joins the active recovery instead of starting a second probe.
  expect(recoverChunkLoad({ storage, fetchFn: flakyFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(probeCount).toBe(3);
  expect(reloads).toBe(1);

  // A subsequent load within the cooldown window refuses to loop; manual force retry bypasses cooldown while still probing.
  resetChunkRecoveryForTest();
  now += 5_000;
  expect(recoverChunkLoad({ storage, fetchFn: okFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} })).toBe(false);
  expect(recoverChunkLoad({ force: true, storage, fetchFn: okFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(reloads).toBe(2);

  // Clock rollback does not permanently lock out automatic recovery.
  resetChunkRecoveryForTest();
  now -= 10_000;
  expect(recoverChunkLoad({ storage, fetchFn: okFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(reloads).toBe(3);

  // Exhausted probes notify onFailed WITHOUT burning the cooldown, so recovery still works once the engine returns.
  resetChunkRecoveryForTest();
  now += 20_000;
  let failed = 0;
  const downFetch = (async () => new Response("unavailable", { status: 503, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
  expect(
    recoverChunkLoad({
      storage,
      fetchFn: downFetch,
      reload: () => { reloads++; },
      now: () => now,
      sleep: async () => {},
      probeAttempts: 2,
      onFailed: () => { failed++; },
    }),
  ).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(failed).toBe(1);
  expect(reloads).toBe(3);
  // Immediately afterward, engine is back: automatic recovery succeeds because the failed attempt did not consume cooldown.
  expect(recoverChunkLoad({ storage, fetchFn: okFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(reloads).toBe(4);

  // Hanging probe aborts via probeTimeoutMs and notifies onFailed instead of leaving the UI stuck.
  resetChunkRecoveryForTest();
  now += 20_000;
  let aborted = 0;
  const hangingFetch = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted++;
        reject(new Error("aborted"));
      });
    })) as unknown as typeof fetch;
  expect(
    recoverChunkLoad({
      storage,
      fetchFn: hangingFetch,
      reload: () => { reloads++; },
      now: () => now,
      sleep: async () => {},
      probeAttempts: 1,
      probeTimeoutMs: 25,
      maxDurationMs: 100,
      onFailed: () => { failed++; },
    }),
  ).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(aborted).toBe(1);
  expect(failed).toBe(2);
  expect(reloads).toBe(4);

  // Broken, blocked, or silently no-op storage refuses automatic reload so restricted webviews cannot enter a reload loop.
  for (const badStorage of [
    { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } },
    { getItem: () => null, setItem: () => {} },
  ]) {
    resetChunkRecoveryForTest();
    now += 20_000;
    expect(
      recoverChunkLoad({
        storage: badStorage,
        fetchFn: okFetch,
        reload: () => { reloads++; },
        now: () => now,
        sleep: async () => {},
        onFailed: () => { failed++; },
      }),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(failed).toBe(4);
  expect(reloads).toBe(4);

  // A probe that resolves after maxDurationMs has already elapsed is rejected instead of reloading late.
  resetChunkRecoveryForTest();
  now += 20_000;
  const lateFetch = (async () => {
    now += 500;
    return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;
  expect(
    recoverChunkLoad({
      storage,
      fetchFn: lateFetch,
      reload: () => { reloads++; },
      now: () => now,
      sleep: async () => {},
      probeAttempts: 1,
      maxDurationMs: 100,
      onFailed: () => { failed++; },
    }),
  ).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(failed).toBe(5);
  expect(reloads).toBe(4);

  // installChunkRecovery handles unhandled chunk rejections using native EventTarget while ignoring unrelated errors.
  resetChunkRecoveryForTest();
  now += 20_000;
  const target = new EventTarget();
  const stop = installChunkRecovery(target, { storage, fetchFn: okFetch, reload: () => { reloads++; }, now: () => now, sleep: async () => {} });
  try {
    const rejectionEvent = Object.assign(new Event("unhandledrejection", { cancelable: true }), {
      reason: new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1/assets/a.js"),
    });
    target.dispatchEvent(rejectionEvent);
    expect(rejectionEvent.defaultPrevented).toBe(true);
  } finally {
    stop();
    resetChunkRecoveryForTest();
  }
});

test("canvas drag planning reparents nodes, expands overflowing groups bottom-up, and clamps at 4096", () => {
  const byId = (edits: ReturnType<typeof planDragEdits>) => Object.fromEntries(edits.map((edit) => [edit.id, edit]));

  // Dragging a node into a group across its top-left corner reparents it, expands the group, and keeps siblings fixed on screen.
  const dropInto = byId(
    planDragEdits(
      [
        { id: "g1", type: "group", parentId: null, position: { x: 100, y: 100 }, width: 400, height: 300 },
        { id: "sib", type: "text", parentId: "g1", position: { x: 200, y: 120 }, width: 100, height: 80 },
        // Center at (130, 120) lands inside g1, while top-left (80, 90) overflows g1 by (-20, -10).
        { id: "moved", type: "text", parentId: null, position: { x: 80, y: 90 }, width: 100, height: 60 },
      ],
      new Set(["moved"]),
    ),
  );
  const shiftX = 20 + GROUP_EXPAND_PAD;
  const shiftY = 10 + GROUP_EXPAND_TOP_PAD;
  expect(dropInto.g1).toEqual({ op: "update", id: "g1", position: { x: 100 - shiftX, y: 100 - shiftY }, width: 400 + shiftX, height: 300 + shiftY });
  expect(dropInto.moved).toEqual({ op: "update", id: "moved", parentId: "g1", position: { x: GROUP_EXPAND_PAD, y: GROUP_EXPAND_TOP_PAD } });
  expect(dropInto.sib).toEqual({ op: "update", id: "sib", position: { x: 200 + shiftX, y: 120 + shiftY } });

  // Dragging a child completely outside its group detaches it without growing the group.
  const detach = byId(
    planDragEdits(
      [
        { id: "g1", type: "group", parentId: null, position: { x: 100, y: 100 }, width: 300, height: 300 },
        { id: "child", type: "text", parentId: "g1", position: { x: 400, y: 50 }, width: 100, height: 80 },
      ],
      new Set(["child"]),
    ),
  );
  expect(detach.g1).toBeUndefined();
  expect(detach.child).toEqual({ op: "update", id: "child", parentId: null, position: { x: 500, y: 150 } });

  // Nested groups: moving a node in outer and a node in inner simultaneously (outer listed first) expands inner first,
  // then propagates upward so outer encloses the newly expanded inner group.
  const nestedNodes: DragNode[] = [
    { id: "outer", type: "group", parentId: null, position: { x: 0, y: 0 }, width: 500, height: 400 },
    { id: "inner", type: "group", parentId: "outer", position: { x: 100, y: 100 }, width: 300, height: 200 },
    { id: "inOuter", type: "text", parentId: "outer", position: { x: 20, y: 60 }, width: 60, height: 60 },
    // Center stays inside inner ([100, 400]), while right edge (410) overflows inner and cascades past outer (500).
    { id: "inInner", type: "text", parentId: "inner", position: { x: 180, y: 80 }, width: 230, height: 60 },
  ];
  const nested = byId(planDragEdits(nestedNodes, new Set(["inOuter", "inInner"])));
  const expectedInnerW = 180 + 230 + GROUP_EXPAND_PAD;
  const expectedOuterW = 100 + expectedInnerW + GROUP_EXPAND_PAD;
  expect(nested.inner).toEqual({ op: "update", id: "inner", position: { x: 100, y: 100 }, width: expectedInnerW, height: 200 });
  expect(nested.outer).toEqual({ op: "update", id: "outer", position: { x: 0, y: 0 }, width: expectedOuterW, height: 400 });

  // Simultaneous left + right overflow near MAX_GROUP_SIZE splits the remaining budget and never exceeds 4096.
  const clamped = byId(
    planDragEdits(
      [
        { id: "big", type: "group", parentId: null, position: { x: 200, y: 0 }, width: 4000, height: 400 },
        { id: "leftEdge", type: "text", parentId: "big", position: { x: -60, y: 100 }, width: 200, height: 80 },
        { id: "rightEdge", type: "text", parentId: "big", position: { x: 3860, y: 100 }, width: 200, height: 80 },
      ],
      new Set(["leftEdge", "rightEdge"]),
    ),
  );
  // Left needs 60 + 40 = 100, right needs 60 + 40 = 100, remaining budget = 96 -> 48 each.
  expect(clamped.big).toEqual({ op: "update", id: "big", position: { x: 152, y: 0 }, width: MAX_GROUP_SIZE, height: 400 });
  expect(clamped.leftEdge).toEqual({ op: "update", id: "leftEdge", position: { x: -12, y: 100 } });
  expect(clamped.rightEdge).toEqual({ op: "update", id: "rightEdge", position: { x: 3908, y: 100 } });
});

test("virtualRange computes bounded slices, spacers, sticky header offset, and clamped shrink", () => {
  expect(virtualRange(0, 24, 0, 600)).toEqual({ start: 0, end: 0, top: 0, bottom: 0 });
  expect(virtualRange(10, 24, 0, 600, 12)).toEqual({ start: 0, end: 10, top: 0, bottom: 0 });

  // 3,000-row file tree: mounts ~38–50 rows while preserving exact total height.
  const top = virtualRange(3000, 24, 0, 600, 12);
  expect(top).toEqual({ start: 0, end: 38, top: 0, bottom: (3000 - 38) * 24 });
  expect(top.top + (top.end - top.start) * 24 + top.bottom).toBe(3000 * 24);

  const mid = virtualRange(3000, 24, 36_000, 600, 12);
  expect(mid).toEqual({ start: 1488, end: 1538, top: 1488 * 24, bottom: (3000 - 1538) * 24 });
  expect(mid.top + (mid.end - mid.start) * 24 + mid.bottom).toBe(3000 * 24);

  const bottom = virtualRange(3000, 24, 72_000, 600, 12);
  expect(bottom.end).toBe(3000);
  expect(bottom.bottom).toBe(0);
  expect(bottom.top + (bottom.end - bottom.start) * 24 + bottom.bottom).toBe(3000 * 24);

  // Shrinking count (e.g. applying a filter while scrolled far down) clamps scroll safely without empty slices.
  expect(virtualRange(5, 24, 36_000, 600, 12)).toEqual({ start: 0, end: 5, top: 0, bottom: 0 });

  // 1,000-row canvas table with 32px sticky header and 32px rows reaches row 1,000 cleanly.
  const tableEnd = virtualRange(1000, 32, 32_000, 360, 12, 32);
  expect(tableEnd.end).toBe(1000);
  expect(tableEnd.bottom).toBe(0);
  expect(tableEnd.end - tableEnd.start).toBeLessThan(40);
  expect(tableEnd.top + (tableEnd.end - tableEnd.start) * 32 + tableEnd.bottom).toBe(1000 * 32);
});

test("canvas optimistic edits patch deterministic updates, connections, removals, and tables while deferring server-computed ops", () => {
  const base: CanvasBoardData = {
    boards: [{ id: "b1", name: "Main" }],
    board: {
      id: "b1",
      name: "Main",
      nodes: [
        { id: "note", type: "text", position: { x: 40, y: 40 }, data: { text: "hello" } },
        { id: "hero", type: "image", title: "Hero", position: { x: 300, y: 40 }, data: { prompt: "knight", assetId: "a1", params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } },
        { id: "grp", type: "group", position: { x: 200, y: 10 }, width: 400, height: 300, data: { name: "Cast" } },
        { id: "tbl", type: "table", title: "Stats", position: { x: 0, y: 400 }, data: { tableId: "t1" } },
      ],
      edges: [{ id: "e1", source: "note", target: "hero" }],
    },
    assets: { a1: { path: "hero-v1.png", name: "hero-v1.png" } },
    runs: {},
    versions: { hero: [{ assetId: "a1", at: "1" }, { assetId: "a2", at: "2" }] },
    documents: {},
    tables: { t1: { version: 1, id: "t1", title: "Stats", columns: [{ id: "c1", title: "Name", type: "text" }], rows: [{ id: "r1", cells: { c1: "Hero" } }] } },
    files: {},
    issues: [],
  };

  // Version switch: cached asset applies optimistically while untouched nodes keep structural identity; uncached asset bails out.
  const cached = new Map([["a2", { path: "hero-v2.png", name: "hero-v2.png" }]]);
  const hit = applyOptimisticEdits(base, [{ op: "update", id: "hero", data: { assetId: "a2", params: { aspectRatio: "16:9", resolution: null } } }], cached)!;
  expect(hit.assets.a2).toEqual({ path: "hero-v2.png", name: "hero-v2.png" });
  expect(hit.board!.nodes.find((n) => n.id === "hero")?.data).toMatchObject({ assetId: "a2", params: { aspectRatio: "16:9" } });
  expect((hit.board!.nodes.find((n) => n.id === "hero")?.data.params as Record<string, unknown> | undefined)?.resolution).toBeUndefined();
  expect(hit.board!.nodes.find((n) => n.id === "note")).toBe(base.board!.nodes.find((n) => n.id === "note"));
  expect(hit.board!.nodes.find((n) => n.id === "tbl")).toBe(base.board!.nodes.find((n) => n.id === "tbl"));
  expect(hit.board!.edges).toBe(base.board!.edges);
  expect(hit.tables).toBe(base.tables);
  expect(applyOptimisticEdits(base, [{ op: "update", id: "hero", data: { assetId: "a2" } }])).toBeUndefined();

  // Connect + disconnect update node references and drawn edges immediately.
  const connected = applyOptimisticEdits(base, [{ op: "connect", from: "note", to: "hero" }])!;
  expect(connected.board!.nodes.find((n) => n.id === "hero")?.data.promptSource).toEqual({ type: "node", nodeId: "note" });
  const disconnected = applyOptimisticEdits(connected, [{ op: "disconnect", from: "note", to: "hero" }])!;
  expect(disconnected.board!.nodes.find((n) => n.id === "hero")?.data.promptSource).toBeUndefined();
  expect(disconnected.board!.edges).toEqual([]);

  // Reparenting puts parent group before child and computes relative coordinates; removing group restores absolute coords.
  const reparented = applyOptimisticEdits(base, [{ op: "update", id: "hero", parentId: "grp" }])!;
  const ids = reparented.board!.nodes.map((n) => n.id);
  expect(ids.indexOf("grp")).toBeLessThan(ids.indexOf("hero"));
  expect(reparented.board!.nodes.find((n) => n.id === "hero")).toMatchObject({ parentId: "grp", position: { x: 100, y: 30 } });
  const ungrouped = applyOptimisticEdits(reparented, [{ op: "remove", id: "grp" }])!;
  expect(ungrouped.board!.nodes.find((n) => n.id === "hero")).toMatchObject({ position: { x: 300, y: 40 } });
  expect(ungrouped.board!.nodes.find((n) => n.id === "hero")?.parentId).toBeUndefined();

  // Table rename + cell update works; CSV, add, group, and unresolved library paths bail out to server.
  const tablePatched = applyOptimisticEdits(base, [{ op: "table", id: "tbl", title: "Units", rows: [{ id: "r1", cells: { c1: "Knight" } }] }])!;
  expect(tablePatched.tables.t1?.title).toBe("Units");
  expect(tablePatched.tables.t1?.rows[0]?.cells.c1).toBe("Knight");
  expect(applyOptimisticEdits(base, [{ op: "table", id: "tbl", csv: "a,b\n1,2" }])).toBeUndefined();
  expect(applyOptimisticEdits(base, [{ op: "add", type: "text", id: "t2" }])).toBeUndefined();
  expect(applyOptimisticEdits(base, [{ op: "update", id: "hero", data: { images: [{ type: "library", path: "refs/x.png" }] } }])).toBeUndefined();
});

test("canvas drag alignment snapping aligns edges/centers within threshold, merges guides, and respects groups", () => {
  const sibling: DragNode = { id: "a", type: "image", parentId: null, position: { x: 100, y: 200 }, width: 240, height: 180 };
  const sibling2: DragNode = { id: "b", type: "image", parentId: null, position: { x: 100, y: 460 }, width: 240, height: 180 };
  const dragged: DragNode = { id: "c", type: "image", parentId: null, position: { x: 100 + SNAP_THRESHOLD - 1, y: 204 }, width: 240, height: 180 };

  // Within threshold on both axes: snaps left/top to sibling and merges coincident vertical guides across a and b.
  const snapOne = (active: DragNode, all: readonly DragNode[]) => snapNodeWithContext(active, prepareSnapContext(active.id, all));
  const snapped = snapOne(dragged, [sibling, sibling2, dragged]);
  expect(snapped.position).toEqual({ x: 100, y: 200 });
  const verticals = snapped.guides.filter((g) => g.axis === "vertical");
  expect(verticals).toEqual([
    { axis: "vertical", position: 100, from: 200, to: 640 },
    { axis: "vertical", position: 220, from: 200, to: 640 },
    { axis: "vertical", position: 340, from: 200, to: 640 },
  ]);
  const horizontals = snapped.guides.filter((g) => g.axis === "horizontal");
  expect(horizontals).toEqual([
    { axis: "horizontal", position: 200, from: 100, to: 340 },
    { axis: "horizontal", position: 290, from: 100, to: 340 },
    { axis: "horizontal", position: 380, from: 100, to: 340 },
  ]);

  // Outside threshold: no snap and no guides.
  const far: DragNode = { id: "c", type: "image", parentId: null, position: { x: 100 + SNAP_THRESHOLD + 2, y: 0 }, width: 100, height: 100 };
  expect(snapOne(far, [sibling, far])).toEqual({ position: { x: 100 + SNAP_THRESHOLD + 2, y: 0 }, guides: [] });

  // Center-to-center snapping with different widths, plus relative coordinates inside a parent group (ancestor ignored).
  const group: DragNode = { id: "g", type: "group", parentId: null, position: { x: 50, y: 50 }, width: 500, height: 400 };
  const outside: DragNode = { id: "out", type: "image", parentId: null, position: { x: 200, y: 0 }, width: 200, height: 100 }; // centerX = 300
  const child: DragNode = { id: "in", type: "image", parentId: "g", position: { x: 203, y: 120 }, width: 100, height: 80 }; // abs left 253, centerX 303 (3px off 300)
  const groupedContext = prepareSnapContext(child.id, [group, outside, child]);
  const groupedSnap = snapNodeWithContext(child, groupedContext);
  expect(groupedSnap.position).toEqual({ x: 200, y: 120 });
  expect(groupedSnap.guides).toEqual([{ axis: "vertical", position: 300, from: 0, to: 250 }]);
  // Reusing the same precomputed drag context across frames snaps both left edge (abs x=200 -> rel x=150) and center (abs x=250 -> rel x=200).
  expect(snapNodeWithContext({ ...child, position: { x: 152, y: 120 } }, groupedContext)).toEqual({
    position: { x: 150, y: 120 },
    guides: [{ axis: "vertical", position: 200, from: 0, to: 250 }],
  });
  expect(snapNodeWithContext({ ...child, position: { x: 175, y: 120 } }, groupedContext)).toEqual({
    position: { x: 175, y: 120 },
    guides: [],
  });

  // Dragging a parent group does not snap to its own descendant.
  const draggedGroup: DragNode = { id: "g", type: "group", parentId: null, position: { x: 52, y: 50 }, width: 500, height: 400 };
  expect(snapOne(draggedGroup, [draggedGroup, child])).toEqual({ position: { x: 52, y: 50 }, guides: [] });
});

test("canvas media sizing, prompt shortcuts, pinch zoom, download names, and LRU view persistence behave cleanly", () => {
  // Adaptive aspect ratios and clamping.
  expect(fitMediaSize(1)).toEqual({ width: 240, height: 240 });
  expect(fitMediaSize(16 / 9)).toEqual({ width: 320, height: 180 });
  expect(fitMediaSize(9 / 16)).toEqual({ width: 180, height: 320 });
  expect(fitMediaSize(4)).toEqual({ width: 360, height: 150 });
  expect(fitMediaSize(0.25)).toEqual({ width: 180, height: 340 });
  expect(mediaNodeSize("audio")).toEqual({ width: 300, height: 112 });
  expect(mediaNodeSize("image", { width: 1920, height: 1080 })).toEqual({ width: 320, height: 180 });
  expect(mediaNodeSize("image", undefined, "9:16")).toEqual({ width: 180, height: 320 });
  expect(mediaNodeSize("video", undefined, "adaptive")).toEqual({ width: 320, height: 180 });
  expect(mediaNodeSize("model", { width: 1920, height: 1080 })).toEqual({ width: 240, height: 240 });

  // Prompt submit shortcut respects Enter/Cmd+Enter, Shift+Enter newline, and IME composition guard.
  expect(shouldSubmitCanvasPrompt({ key: "Enter" })).toBe(true);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", shiftKey: false })).toBe(true);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", shiftKey: true })).toBe(false);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", altKey: true })).toBe(false);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", isComposing: true })).toBe(false);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", keyCode: 229 })).toBe(false);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(false);
  expect(shouldSubmitCanvasPrompt({ key: "Enter", defaultPrevented: true })).toBe(false);

  // Pinch-zoom keeps pointer coordinate fixed in flow space and clamps zoom bounds.
  const start = { x: 100, y: 50, zoom: 1 };
  const pointer = { x: 300, y: 200 };
  const zoomed = pinchedViewport(start, pointer, { deltaY: -10, deltaMode: 0 }, { minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, mac: true });
  expect(zoomed.zoom).toBeGreaterThan(1);
  // Flow point under pointer before and after zoom matches.
  expect((pointer.x - zoomed.x) / zoomed.zoom).toBeCloseTo((pointer.x - start.x) / start.zoom, 6);
  expect((pointer.y - zoomed.y) / zoomed.zoom).toBeCloseTo((pointer.y - start.y) / start.zoom, 6);
  expect(pinchedViewport(start, pointer, { deltaY: -10_000, deltaMode: 0 }, { minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, mac: true }).zoom).toBe(MAX_ZOOM);
  expect(pinchedViewport(start, pointer, { deltaY: 10_000, deltaMode: 0 }, { minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, mac: true }).zoom).toBe(MIN_ZOOM);

  // Download naming uses sanitized node title + real extension.
  expect(canvasDownloadName("Player Ship", ".ohmygame/media/generated/img-9f21a.png")).toBe("Player Ship.png");
  expect(canvasDownloadName("Boss.png", "assets/hash.png")).toBe("Boss.png");
  expect(canvasDownloadName('Hero: "Final" / v2?', "assets/abc.webp")).toBe("Hero Final  v2.webp");
  expect(canvasDownloadName("CON", "assets/abc.png")).toBe("_CON.png");
  expect(canvasDownloadName("   ", "assets/fallback.mp4")).toBe("fallback.mp4");
  const longCjk = canvasDownloadName("角色".repeat(60), "assets/char.png");
  expect(longCjk.endsWith(".png")).toBe(true);
  expect(new TextEncoder().encode(longCjk).length).toBeLessThanOrEqual(200);

  // Bounded LRU viewport map parsing and eviction.
  expect(parseCanvasViews('{"ok":[12,34,0.8],"badZoom":[0,0,99],"bad":[1,2]}')).toEqual({ ok: [12, 34, 0.8] });
  let map = putCanvasView({}, "p\0b1", { x: 10, y: 20, zoom: 1 }, 2)!;
  map = putCanvasView(map, "p\0b2", { x: 30, y: 40, zoom: 0.5 }, 2)!;
  expect(putCanvasView(map, "p\0b2", { x: 30, y: 40, zoom: 0.5 }, 2)).toBeUndefined();
  map = putCanvasView(map, "p\0b1", { x: 11, y: 20, zoom: 1 }, 2)!;
  map = putCanvasView(map, "p\0b3", { x: 50, y: 60, zoom: 1.5 }, 2)!;
  expect(Object.keys(map)).toEqual(["p\0b1", "p\0b3"]);
});

/** Mirrors React's useSyncExternalStore bailout: a subscriber records only selector snapshot changes. */
function observeCanvasUi<T>(store: CanvasUiStore, select: (ui: CanvasUiSnapshot) => T) {
  let current = select(store.snapshot);
  const updates: T[] = [];
  const off = store.subscribe(() => {
    const next = select(store.snapshot);
    if (Object.is(next, current)) return;
    current = next;
    updates.push(next);
  });
  return { updates, current: () => current, off };
}

function deferredModelsClient() {
  const calls: { media: string; resolve: (data: unknown) => void; reject: (cause: unknown) => void }[] = [];
  const client: ModelsClient = {
    run: (_command, input) =>
      new Promise((resolve, reject) => {
        calls.push({
          media: (input as { media: string }).media,
          resolve: (data) => resolve({ data }),
          reject,
        });
      }),
  };
  return { client, calls };
}

test("canvas UI store isolates node slices, batches board fields, and guards rename state per node and board (#2090)", () => {
  const store = new CanvasUiStore();
  const titleA = observeCanvasUi(store, (ui) => ui.renamingId === "a");
  const titleB = observeCanvasUi(store, (ui) => ui.renamingId === "b");
  const designDoc = observeCanvasUi(store, (ui) => ui.mainDocument === "docs/design.md");
  const notesDoc = observeCanvasUi(store, (ui) => ui.mainDocument === "docs/notes.md");
  const known = observeCanvasUi(store, (ui) => ui.knownFiles);
  const idleTools = observeCanvasUi(store, () => NO_TOOLS);
  const notifications = vi.fn();
  const offNotifications = store.subscribe(notifications);
  let viewing = false;
  const viewerTools = observeCanvasUi(store, (ui) => (viewing ? ui.tools : NO_TOOLS));

  // Starting a rename re-renders only that node's title; a late finish from another node cannot clear it.
  store.setRenamingId("a");
  expect(titleA.updates).toEqual([true]);
  expect(titleB.updates).toEqual([]);
  store.clearRenaming("b");
  expect(store.snapshot.renamingId).toBe("a");
  expect(titleA.updates).toEqual([true]);
  store.clearRenaming("a");
  expect(store.snapshot.renamingId).toBeUndefined();
  expect(titleA.updates).toEqual([true, false]);
  expect(titleB.updates).toEqual([]);
  // Switching boards resets whichever inline rename was open.
  store.setRenamingId("b");
  expect(titleB.updates).toEqual([true]);
  store.setRenamingId(undefined);
  expect(titleB.updates).toEqual([true, false]);

  // The Board mirrors main document, known files and tools in one snapshot update: every subscriber is notified once.
  const files = new Set(["docs/design.md"]);
  const cropTools: CanvasTool[] = [{ name: "crop", media: ["image"], title: "Crop" }];
  const cutTools: CanvasTool[] = [{ name: "cut", media: ["video"], title: "Cut" }];
  notifications.mockClear();
  store.setBoard({ knownFiles: files, tools: cutTools, mainDocument: "docs/design.md" });
  expect(notifications).toHaveBeenCalledTimes(1);
  expect(designDoc.updates).toEqual([true]);
  expect(notesDoc.updates).toEqual([]);
  expect(known.updates).toEqual([files]);
  expect(known.updates[0]).toBe(files);
  expect(idleTools.updates).toEqual([]);
  expect(viewerTools.updates).toEqual([]);

  // Repeating the same mirrored values neither notifies nor replaces the snapshot.
  const beforeNoop = store.snapshot;
  store.setBoard({ knownFiles: files, tools: cutTools, mainDocument: "docs/design.md" });
  expect(notifications).toHaveBeenCalledTimes(1);
  expect(store.snapshot).toBe(beforeNoop);

  // A media node tracks the tool list only while its viewer is open, even as other board fields change in the same update.
  viewing = true;
  store.setBoard({ knownFiles: files, tools: cropTools, mainDocument: "docs/design.md" });
  expect(notifications).toHaveBeenCalledTimes(2);
  expect(idleTools.updates).toEqual([]);
  expect(viewerTools.updates).toEqual([cropTools]);
  expect(viewerTools.current()).toBe(cropTools);
  expect(designDoc.updates).toEqual([true]);
  expect(notesDoc.updates).toEqual([]);
  expect(known.updates).toEqual([files]);

  // Changing every mirrored field still produces one notification, and only affected selectors change.
  const moreFiles = new Set(["docs/design.md", "docs/notes.md"]);
  store.setBoard({ knownFiles: moreFiles, tools: cropTools, mainDocument: "docs/notes.md" });
  expect(notifications).toHaveBeenCalledTimes(3);
  expect(designDoc.updates).toEqual([true, false]);
  expect(notesDoc.updates).toEqual([true]);
  expect(known.updates).toEqual([files, moreFiles]);
  expect(known.updates[1]).toBe(moreFiles);
  expect(viewerTools.updates).toEqual([cropTools]);
  expect(idleTools.updates).toEqual([]);

  titleA.off();
  offNotifications();
  store.setRenamingId("a");
  expect(titleA.updates).toEqual([true, false]);

  // Viewport media policy quantizes zoom with hysteresis so smooth wheel/pan never triggers per-frame subscriber updates.
  expect(nextCanvasZoomTier(0.1)).toBe("overview");
  expect(nextCanvasZoomTier(0.24, "overview")).toBe("overview");
  expect(nextCanvasZoomTier(0.25, "overview")).toBe("medium");
  expect(nextCanvasZoomTier(0.57, "medium")).toBe("medium");
  expect(nextCanvasZoomTier(0.58, "medium")).toBe("normal");
  expect(nextCanvasZoomTier(0.53, "normal")).toBe("normal");
  expect(nextCanvasZoomTier(0.51, "normal")).toBe("medium");
  expect(nextCanvasZoomTier(1.35, "normal")).toBe("detail");
  expect(nextCanvasZoomTier(1.26, "detail")).toBe("detail");
  expect(nextCanvasZoomTier(1.24, "detail")).toBe("normal");

  const policyObs = observeCanvasUi(store, (ui) => ui.mediaPolicy);
  const policyListener = vi.fn();
  const offPolicy = store.subscribe(policyListener);
  store.setViewportZoom(0.9); // still "normal"
  store.setViewportZoom(1.1); // still "normal"
  expect(policyListener).not.toHaveBeenCalled();
  store.setViewportZoom(0.15); // -> "overview"
  store.setViewportZoom(0.24); // hysteresis stays "overview"
  store.setViewportReady(true);
  store.setViewportMoving(true);
  store.setViewportMoving(true); // no-op
  store.setViewportMoving(false);
  expect(policyListener).toHaveBeenCalledTimes(4);
  expect(policyObs.current()).toEqual({ ready: true, moving: false, zoomTier: "overview" });
  policyObs.off();
  offPolicy();
});

test("canvas UI store preserves model catalog loading, invalidation, stale answers, retries, and add lookups (#2090)", async () => {
  const store = new CanvasUiStore();
  const image = observeCanvasUi(store, (ui) => ui.mediaModels.image ?? "loading");
  const video = observeCanvasUi(store, (ui) => ui.mediaModels.video ?? "loading");
  const { client, calls } = deferredModelsClient();

  expect(store.models("image")).toBe("loading");
  const firstLoad = store.loadModels(client, "image");
  void store.loadModels(client, "image");
  expect(calls.map((call) => call.media)).toEqual(["image"]);

  // Invalidation while a request is in flight starts a fresh request; the stale answer is ignored.
  store.invalidateModels(client);
  expect(calls.map((call) => call.media)).toEqual(["image", "image"]);
  calls[0]!.resolve({ media: [{ models: [{ name: "stale/old", node: { provider: "stale", id: "old" }, settings: {} }] }] });
  await firstLoad;
  expect(store.models("image")).toBe("loading");
  expect(image.updates).toEqual([]);

  calls[1]!.resolve({
    media: [
      {
        off: true,
        models: [
          {
            name: "openai/gpt-image",
            label: "GPT Image",
            detail: "Fast draft image model",
            node: { provider: "openai", id: "gpt-image" },
            settings: { aspectRatio: { type: "string", enum: ["1:1", "16:9"] } },
            maxImages: 4,
            maxVideos: 0,
            maxAudios: 2,
            default: true,
          },
        ],
      },
    ],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const loaded = store.models("image");
  expect(loaded).toEqual({
    off: true,
    models: [
      {
        provider: "openai",
        id: "gpt-image",
        catalogName: "openai/gpt-image",
        name: "GPT Image",
        detail: "Fast draft image model",
        settings: { aspectRatio: { type: "string", enum: ["1:1", "16:9"] } },
        maxImages: 4,
        maxVideos: 0,
        maxAudios: 2,
        default: true,
      },
    ],
  });
  expect(image.updates).toHaveLength(1);
  expect(image.updates[0]).toBe(loaded);
  expect(video.updates).toEqual([]);
  // Later add lookups and already-asked forms share the stable object and do not refetch.
  expect(store.models("image")).toBe(loaded);
  await store.loadModels(client, "image");
  expect(calls).toHaveLength(2);

  // Invalidation keeps the shown list until the refreshed answer arrives.
  store.invalidateModels(client);
  expect(calls.map((call) => call.media)).toEqual(["image", "image", "image"]);
  expect(store.models("image")).toBe(loaded);

  // A failed load marks the kind failed and allows a retry; a successful retry updates the form snapshot.
  const videoLoad = store.loadModels(client, "video");
  expect(calls.map((call) => call.media)).toEqual(["image", "image", "image", "video"]);
  calls[3]!.reject(new Error("offline"));
  await videoLoad;
  expect(store.models("video")).toBe("failed");
  expect(video.updates).toEqual(["failed"]);
  const videoRetry = store.loadModels(client, "video");
  expect(calls.map((call) => call.media)).toEqual(["image", "image", "image", "video", "video"]);
  calls[4]!.resolve({ media: [{ models: [{ name: "video/m1", node: { provider: "video", id: "m1" }, settings: {} }] }] });
  await videoRetry;
  const loadedVideo = store.models("video");
  expect(loadedVideo).toEqual({ models: [{ provider: "video", id: "m1", catalogName: "video/m1", name: "m1", settings: {} }] });
  expect(video.updates).toHaveLength(2);
  expect(video.updates[1]).toBe(loadedVideo);

  // A stale rejection after invalidation neither marks the kind failed nor clears the new in-flight ask.
  const racing = deferredModelsClient();
  const second = new CanvasUiStore();
  const staleFailure = second.loadModels(racing.client, "audio");
  second.invalidateModels(racing.client);
  expect(racing.calls.map((call) => call.media)).toEqual(["audio", "audio"]);
  racing.calls[0]!.reject(new Error("stale offline"));
  await staleFailure;
  expect(second.models("audio")).toBe("loading");
  racing.calls[1]!.resolve({ media: [{ models: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(second.models("audio")).toEqual({ models: [] });
  await second.loadModels(racing.client, "audio");
  expect(racing.calls).toHaveLength(2);
});

test("media model picker projects, groups, disambiguates, and filters dynamic and built-in models", () => {
  const providerNames = new Map([["custom", "Studio Render Farm"]]);
  const plugins = new Map([["autodl", { title: "AutoDL" }]]);

  expect(resolveMediaProviderTitle("custom", providerNames, plugins)).toBe("Studio Render Farm");
  expect(resolveMediaProviderTitle("openai", providerNames, plugins)).toBe("OpenAI");
  expect(resolveMediaProviderTitle("autodl", providerNames, plugins)).toBe("AutoDL");
  expect(resolveMediaProviderTitle("unknown-plugin", providerNames, plugins)).toBe("unknown-plugin");

  const options = buildMediaModelOptions(
    [
      { name: "autodl/wan22-high", label: "Wan 2.2 High", detail: "MINIMAX-H3提速500高画质" },
      { name: "autodl/wan22-high-fp8", label: "Wan 2.2 High", detail: "FP8 4-step" },
      { name: "autodl/svd-xt", label: "SVD XT" },
      { name: "ohmygame/flux-pro", label: "Flux Pro" },
      { name: "ohmygame/kling-2", label: "Kling 2" },
      { name: "ohmygame/veo-3", label: "Veo 3" },
      { name: "custom/render-v1", label: "Render V1" },
    ],
    {
      providerNames,
      plugins,
      freeDailyLabel: "Free daily",
      relayMeta: (_catalog, bareId) => {
        if (bareId === "flux-pro") return { billing_type: "free_daily_credits", health: "healthy" };
        if (bareId === "kling-2") return { active_multiplier: 2, health: "degraded" };
        if (bareId === "veo-3") return { active_multiplier: 1, routable: false };
        return undefined;
      },
    },
  );

  // Duplicate titles within a provider append their bare id as a quiet disambiguator alongside detail.
  expect(options[0]).toMatchObject({
    name: "autodl/wan22-high",
    provider: "autodl",
    providerTitle: "AutoDL",
    id: "wan22-high",
    title: "Wan 2.2 High",
    meta: "MINIMAX-H3提速500高画质 · wan22-high",
    tooltip: "Wan 2.2 High · MINIMAX-H3提速500高画质 · wan22-high",
  });
  expect(options[1]).toMatchObject({
    name: "autodl/wan22-high-fp8",
    meta: "FP8 4-step · wan22-high-fp8",
  });
  expect(options[2]).toMatchObject({
    name: "autodl/svd-xt",
    title: "SVD XT",
  });
  expect(options[2]!.meta).toBeUndefined();

  // Relay metadata only applies to ohmygame/* models and sets exception-only health tones.
  expect(options[3]).toMatchObject({ meta: "Free daily" });
  expect(options[3]!.healthTone).toBeUndefined();
  expect(options[4]).toMatchObject({ meta: "2×", healthTone: "warning" });
  expect(options[5]).toMatchObject({ healthTone: "danger" });
  expect(options[5]!.meta).toBeUndefined();
  expect(options[6]).toMatchObject({ providerTitle: "Studio Render Farm" });
  expect(options[6]!.meta).toBeUndefined();

  // Grouping preserves catalog order by first-seen provider.
  const groups = groupMediaModelOptions(options);
  expect(groups.map((group) => [group.provider, group.title, group.models.length])).toEqual([
    ["autodl", "AutoDL", 3],
    ["ohmygame", "OhMyGame", 3],
    ["custom", "Studio Render Farm", 1],
  ]);

  // Multi-word search spans title, detail (including CJK), raw id, and provider title, and overrides the provider filter.
  expect(filterMediaModelOptions(options, "wan 提速500", "ohmygame").map((item) => item.name)).toEqual([
    "autodl/wan22-high",
  ]);
  expect(filterMediaModelOptions(options, "autodl fp8").map((item) => item.name)).toEqual([
    "autodl/wan22-high-fp8",
  ]);
  expect(filterMediaModelOptions(options, "studio render").map((item) => item.name)).toEqual([
    "custom/render-v1",
  ]);
  expect(filterMediaModelOptions(options, "", "ohmygame").map((item) => item.name)).toEqual([
    "ohmygame/flux-pro",
    "ohmygame/kling-2",
    "ohmygame/veo-3",
  ]);

  // Thresholds stay compact for small lists and activate search/filters for larger catalogs.
  expect(shouldShowMediaSearch(6)).toBe(false);
  expect(shouldShowMediaSearch(7)).toBe(true);
  expect(shouldShowMediaFilters(groups, 6)).toBe(false);
  expect(shouldShowMediaFilters(groups.slice(0, 1), 10)).toBe(false);
  expect(shouldShowMediaFilters(groups, 7)).toBe(true);
});

test("CanvasRunTracker guards rapid duplicate clicks, batches, stale reads, foreign completions, fast-finishes, resync probes, and board isolation", async () => {
  const tracker = new CanvasRunTracker();

  // 1. Stale pre-ack read & unowned terminal changes never clear an active reservation; overlayRuns never mutates serverRuns.
  const initialRuns: CanvasRuns = { n1: { status: "failed", at: "2026-01-01T00:00:00.000Z", error: "old" } };
  expect(tracker.overlayRuns("b1", initialRuns)).toBe(initialRuns);
  expect(tracker.isBusy("b1", "n1", initialRuns)).toBe(false);

  const t1 = tracker.begin("b1", ["n1"], "2026-01-01T00:01:00.000Z");
  expect(tracker.has(t1)).toBe(true);
  expect(tracker.isBusy("b1", "n1", initialRuns)).toBe(true);
  const submittingOverlay = tracker.overlayRuns("b1", initialRuns);
  expect(submittingOverlay).not.toBe(initialRuns);
  expect(initialRuns.n1?.status).toBe("failed");
  expect(submittingOverlay.n1).toEqual({ status: "running", at: "2026-01-01T00:01:00.000Z" });

  // Stale reads before ack (including while still "submitting" and readSeq <= ackLoadSeq) are ignored.
  tracker.reconcileBoard("b1", { n1: { status: "succeeded", at: "2026-01-01T00:00:30.000Z" } }, 5);
  expect(tracker.isBusy("b1", "n1", initialRuns)).toBe(true);
  expect(tracker.accept(t1, "job-1", 5)).toEqual({ boardId: "b1", crossedResync: false });
  expect(tracker.overlayRuns("b1", initialRuns).n1).toEqual({ status: "running", at: "2026-01-01T00:01:00.000Z", jobId: "job-1" });
  tracker.reconcileBoard("b1", { n1: { status: "running", at: "2026-01-01T00:01:01.000Z", jobId: "job-1" } }, 4);
  tracker.reconcileBoard("b1", { n1: { status: "succeeded", at: "2026-01-01T00:01:02.000Z" } }, 5);
  expect(tracker.isBusy("b1", "n1", initialRuns)).toBe(true);

  // Post-ack read showing own job running, then terminal failure: releases node early while keeping jobId for late job.finished(failed).
  tracker.reconcileBoard("b1", { n1: { status: "running", at: "2026-01-01T00:01:03.000Z", jobId: "job-1" } }, 6);
  const failedNew: CanvasRuns = { n1: { status: "failed", at: "2026-01-01T00:01:03.000Z", error: "boom" } };
  tracker.reconcileBoard("b1", failedNew, 7);
  expect(tracker.isBusy("b1", "n1", failedNew)).toBe(false);
  expect(tracker.overlayRuns("b1", failedNew)).toBe(failedNew);
  expect(tracker.hasJob("job-1")).toBe(true);
  expect(tracker.finishJob("job-1", "failed")).toEqual({ tracked: true, boardId: "b1", hadNodes: false });
  expect(tracker.hasJob("job-1")).toBe(false);
  expect(tracker.finishJob("job-1", "failed")).toEqual({ tracked: false });

  // 2. Batch A -> B reservation, server-running handoff (including pre-ack running read), foreign fast-finish isolation,
  //    progressive reveal, and skipped cleanup.
  const batchBase: CanvasRuns = { A: { status: "failed", at: "2026-01-01T00:02:00.000Z", error: "prev" } };
  const tBatch = tracker.begin("b1", ["A", "B"], "2026-01-01T00:02:01.000Z");
  const aAlreadyRunningBeforeAck: CanvasRuns = {
    A: { status: "running", at: "2026-01-01T00:02:02.000Z", jobId: "job-batch" },
  };
  expect(tracker.accept(tBatch, "job-batch", 10, aAlreadyRunningBeforeAck)).toEqual({ boardId: "b1", crossedResync: false });
  expect(["A", "B"].some((id) => tracker.isBusy("b1", id, batchBase))).toBe(true);
  expect(tracker.isBusy("b1", "B", batchBase)).toBe(true);

  // Unrelated foreign job completes B without its running state ever being observed: B stays reserved for job-batch!
  const foreignFastDone: CanvasRuns = {
    A: { status: "running", at: "2026-01-01T00:02:02.000Z", jobId: "job-batch" },
    B: { status: "failed", at: "2026-01-01T00:02:03.000Z", error: "other client" },
  };
  tracker.reconcileBoard("b1", foreignFastDone, 11);
  expect(tracker.isBusy("b1", "B", foreignFastDone)).toBe(true);
  const overlaidWhileA = tracker.overlayRuns("b1", foreignFastDone);
  expect(overlaidWhileA.A).toBe(foreignFastDone.A);
  expect(overlaidWhileA.B).toEqual({ status: "running", at: "2026-01-01T00:02:01.000Z", jobId: "job-batch" });

  // A was observed running (even via accept's serverRuns snapshot), so A reveals progressively while B stays reserved.
  tracker.reconcileBoard("b1", batchBase, 12);
  expect(tracker.isBusy("b1", "A", batchBase)).toBe(false);
  expect(tracker.isBusy("b1", "B", batchBase)).toBe(true);
  const overlaidAfterA = tracker.overlayRuns("b1", batchBase);
  expect(overlaidAfterA.A).toBe(batchBase.A);
  expect(overlaidAfterA.B).toEqual({ status: "running", at: "2026-01-01T00:02:01.000Z", jobId: "job-batch" });

  // When B is skipped because A failed, job.finished clears B immediately (hadNodes: true).
  expect(tracker.finishJob("job-batch", "failed")).toEqual({ tracked: true, boardId: "b1", hadNodes: true });
  expect(tracker.isBusy("b1", "B", batchBase)).toBe(false);
  expect(tracker.overlayRuns("b1", batchBase)).toBe(batchBase);

  // 3. Board isolation: reservations on board-1 do not affect board-2 (and board-2 gets zero-alloc fast path).
  const tIso = tracker.begin("board-1", ["shared-id"], "2026-01-01T00:03:00.000Z");
  expect(tracker.accept(tIso, "job-iso", 20)).toEqual({ boardId: "board-1", crossedResync: false });
  const emptyRuns: CanvasRuns = {};
  expect(tracker.isBusy("board-1", "shared-id", emptyRuns)).toBe(true);
  expect(tracker.isBusy("board-2", "shared-id", emptyRuns)).toBe(false);
  expect(tracker.overlayRuns("board-2", emptyRuns)).toBe(emptyRuns);
  tracker.reconcileBoard("board-2", { "shared-id": { status: "running", at: "2026-01-01T00:03:04.000Z", jobId: "job-iso" } }, 21);
  tracker.reconcileBoard("board-2", { "shared-id": { status: "succeeded", at: "2026-01-01T00:03:05.000Z" } }, 22);
  expect(tracker.isBusy("board-1", "shared-id", emptyRuns)).toBe(true);
  expect(tracker.release(tIso)).toBe(true);
  expect(tracker.isBusy("board-1", "shared-id", emptyRuns)).toBe(false);
  expect(tracker.finishJob("job-iso", "succeeded")).toEqual({ tracked: false });

  // 4. Fast-finish before HTTP 202 ack for all 3 terminal statuses ("succeeded", "failed", "cancelled").
  for (const status of ["succeeded", "failed", "cancelled"] satisfies TerminalJobStatus[]) {
    const jobId = `fast-${status}`;
    const tok = tracker.begin("b1", ["n-fast"], "2026-01-01T00:04:00.000Z");
    expect(tracker.finishJob(jobId, status)).toEqual({ tracked: false });
    expect(tracker.accept(tok, jobId, 30)).toEqual({ boardId: "b1", alreadyFinished: status, crossedResync: false });
    expect(tracker.has(tok)).toBe(false);
    expect(tracker.isBusy("b1", "n-fast", emptyRuns)).toBe(false);
    expect(tracker.overlayRuns("b1", emptyRuns)).toBe(emptyRuns);
  }

  // Bounded LRU cap (64) evicts oldest untracked finished jobs without dropping recent ones.
  for (let i = 0; i < 65; i++) tracker.finishJob(`lru-${i}`, "succeeded");
  const tokEvicted = tracker.begin("b1", ["n-evict"], "2026-01-01T00:05:00.000Z");
  expect(tracker.accept(tokEvicted, "lru-0", 40)).toEqual({ boardId: "b1", crossedResync: false });
  tracker.release(tokEvicted);
  const tokKept = tracker.begin("b1", ["n-kept"], "2026-01-01T00:05:01.000Z");
  expect(tracker.accept(tokKept, "lru-64", 40)).toEqual({ boardId: "b1", alreadyFinished: "succeeded", crossedResync: false });

  // 5. release() clears error/confirm/throw submissions immediately without needing reconcileBoard.
  const tErr = tracker.begin("b1", ["e1", "e2"], "2026-01-01T00:06:00.000Z");
  expect(tracker.isBusy("b1", "e1", initialRuns)).toBe(true);
  expect(tracker.release(tErr)).toBe(true);
  expect(tracker.release(tErr)).toBe(false);
  expect(tracker.isBusy("b1", "e1", initialRuns)).toBe(false);
  expect(tracker.overlayRuns("b1", initialRuns)).toBe(initialRuns);

  // 6. Async resync reconciliation: preserves running batches across transport failures and overlapping resyncs,
  //    re-probes when a second resync arrives mid-flight, and settles missed finishes (including crossedResync acks).
  const tActive = tracker.begin("b1", ["A", "B"], "2026-01-01T00:07:00.000Z");
  expect(tracker.accept(tActive, "job-active", 50)).toEqual({ boardId: "b1", crossedResync: false });
  const tSubmitting = tracker.begin("b1", ["sub-a", "sub-b"], "2026-01-01T00:07:01.000Z");
  expect(tracker.markResync()).toEqual(["job-active"]);

  // 6a. Transport failures AND structured pre-lookup failures (`unauthorized` / `unavailable`) return "retry"
  //     WITHOUT discarding the active batch reservation (recovering cleanly on a subsequent successful probe).
  const failingClient: JobStatusClient = { job: async () => { throw new Error("network down"); } };
  expect(await tracker.reconcileJob(failingClient, "job-active")).toEqual({ kind: "retry" });
  const unauthorizedClient: JobStatusClient = { job: async () => ({ ok: false, error: { code: "unauthorized", message: "Missing token", retryable: true } }) };
  expect(await tracker.reconcileJob(unauthorizedClient, "job-active")).toEqual({ kind: "retry" });
  const unavailableClient: JobStatusClient = { job: async () => ({ ok: false, error: { code: "unavailable", message: "Restarting", retryable: true } }) };
  expect(await tracker.reconcileJob(unavailableClient, "job-active")).toEqual({ kind: "retry" });
  expect(tracker.has(tActive)).toBe(true);
  expect(tracker.hasJob("job-active")).toBe(true);
  expect(tracker.isBusy("b1", "B", emptyRuns)).toBe(true);

  // 6b. Overlapping probes deduplicate, and a second resync arriving mid-flight triggers an immediate re-probe.
  const probes: { resolve: (res: Awaited<ReturnType<JobStatusClient["job"]>>) => void }[] = [];
  const deferredClient: JobStatusClient = {
    job: () => new Promise((resolve) => probes.push({ resolve })),
  };
  const firstProbe = tracker.reconcileJob(deferredClient, "job-active");
  expect(await tracker.reconcileJob(deferredClient, "job-active")).toEqual({ kind: "ignored" });
  expect(probes).toHaveLength(1);
  // A second resync lands while the first probe is in flight; when probe 1 reports still-running, it re-probes once.
  expect(tracker.markResync()).toEqual(["job-active"]);
  probes[0]!.resolve({ ok: true, job: { id: "job-active", entry: "canvas_gen", status: "running", startedAt: "2026-01-01T00:07:00.000Z" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(probes).toHaveLength(2);
  probes[1]!.resolve({ ok: false, error: { code: "failed", message: "upstream boom", retryable: false } });
  expect(await firstProbe).toEqual({
    kind: "settled",
    boardId: "b1",
    hadNodes: true,
    status: "failed",
    errorMessage: "upstream boom",
  });
  expect(tracker.isBusy("b1", "B", emptyRuns)).toBe(false);

  // 6c. In-flight "submitting" call crossed resync -> accept flags crossedResync=true -> reconcileJob settles missed result.
  expect(tracker.accept(tSubmitting, "job-sub", 51)).toEqual({ boardId: "b1", crossedResync: true });
  const doneClient: JobStatusClient = { job: async () => ({ ok: true, result: { text: "done" } }) };
  expect(await tracker.reconcileJob(doneClient, "job-sub")).toEqual({
    kind: "settled",
    boardId: "b1",
    hadNodes: true,
    status: "succeeded",
  });
  expect(tracker.isBusy("b1", "sub-a", emptyRuns)).toBe(false);
  expect(tracker.isBusy("b1", "sub-b", emptyRuns)).toBe(false);

  // 6d. Engine restart (`not_found`) settles silently without an error message.
  const tRestart = tracker.begin("b1", ["r1"], "2026-01-01T00:07:10.000Z");
  tracker.accept(tRestart, "job-restart", 52);
  const notFoundClient: JobStatusClient = { job: async () => ({ ok: false, error: { code: "not_found", message: "No such job", retryable: false } }) };
  expect(await tracker.reconcileJob(notFoundClient, "job-restart")).toEqual({
    kind: "settled",
    boardId: "b1",
    hadNodes: true,
    status: "cancelled",
  });

  // 7. reset() on root switch clears everything and keeps tokens monotonic so stale responses cannot collide.
  const beforeReset = tracker.begin("b1", ["x"], "2026-01-01T00:08:00.000Z");
  tracker.reset();
  expect(tracker.has(beforeReset)).toBe(false);
  expect(tracker.has(tSubmitting)).toBe(false);
  const afterReset = tracker.begin("b1", ["x"], "2026-01-01T00:08:01.000Z");
  expect(afterReset).toBeGreaterThan(beforeReset);
  expect(tracker.accept(beforeReset, "stale-job", 60)).toBeUndefined();
  expect(tracker.release(beforeReset)).toBe(false);
  expect(tracker.has(afterReset)).toBe(true);
  // Server-reported running status also marks isBusy=true even when tracker has no local reservation.
  expect(tracker.isBusy("b1", "remote", { remote: { status: "running", at: "2026-01-01T00:08:02.000Z" } })).toBe(true);
});

test("newDocumentPath names a canvas document as typed, and keeps the default names when nothing was typed", () => {
  expect(newDocumentPath("战斗设计", false)).toBe("docs/战斗设计.md");
  expect(newDocumentPath(" Combat Design.md ", false)).toBe("docs/Combat Design.md");
  expect(newDocumentPath("docs/combat", false)).toBe("docs/combat.md");
  expect(newDocumentPath("docs\\Combat.md", false)).toBe("docs/Combat.md");
  expect(newDocumentPath("combat.markdown", false)).toBe("docs/combat.md");
  expect(newDocumentPath(".markdown", false)).toBe("docs/untitled.md");
  expect(newDocumentPath("COM0", false)).toBe("docs/_COM0.md");
  expect(newDocumentPath("LPT0", false)).toBe("docs/_LPT0.md");
  expect(newDocumentPath("CONIN$", false)).toBe("docs/_CONIN$.md");
  expect(newDocumentPath("CONOUT$", false)).toBe("docs/_CONOUT$.md");
  expect(newDocumentPath("../..", false)).toBe("docs/untitled.md");
  expect(newDocumentPath("  ", false)).toBe("docs/untitled.md");
  expect(newDocumentPath("", true)).toBe("docs/design.md");
});

test("renamedDocumentName gives a renamed document node's file the new title in its own folder and extension", () => {
  expect(renamedDocumentName("六边形棋盘与螺旋落位", "docs/features/hex-board/design.md")).toEqual({ kind: "rename", name: "六边形棋盘与螺旋落位.md" });
  expect(renamedDocumentName("Combat Design.md", "docs/combat.md")).toEqual({ kind: "rename", name: "Combat Design.md" });
  expect(renamedDocumentName("Notes.markdown", "docs/plan.md")).toEqual({ kind: "rename", name: "Notes.md" });
  expect(renamedDocumentName("Notes.md", "docs/plan.markdown")).toEqual({ kind: "rename", name: "Notes.markdown" });
  expect(renamedDocumentName("Notes", "docs/old.txt")).toEqual({ kind: "rename", name: "Notes.txt" });
  expect(renamedDocumentName('Plan: "v2" draft?', "docs/plan.md")).toEqual({ kind: "rename", name: "Plan v2 draft.md" });
  expect(renamedDocumentName("CON", "docs/plan.md")).toEqual({ kind: "rename", name: "_CON.md" });
  expect(renamedDocumentName("Design", "docs/design.md")).toEqual({ kind: "rename", name: "Design.md" });
  // Same filename clears any legacy title without renaming; invalid or slash-containing input is ignored without wiping title.
  expect(renamedDocumentName("design", "docs/design.md")).toEqual({ kind: "same" });
  expect(renamedDocumentName("  ", "docs/design.md")).toEqual({ kind: "invalid" });
  expect(renamedDocumentName("???", "docs/design.md")).toEqual({ kind: "invalid" });
  expect(renamedDocumentName("???", "docs/my:doc.md")).toEqual({ kind: "invalid" });
  expect(renamedDocumentName("a/b", "docs/plan.md")).toEqual({ kind: "invalid" });
});

test("canvas remembered generation settings keep per-kind choices and filter incompatible models/params (#51)", () => {
  const memory = new GenerationMemory();
  const imageModels: ModelSchemaLike[] = [
    {
      provider: "openai",
      id: "gpt-image-1",
      default: true,
      settings: {
        aspectRatio: { enum: ["1:1", "16:9"] },
        resolution: { enum: ["1K", "2K"] },
        quality: { anyOf: [{ const: "standard", title: "Standard" }, { const: "hd", title: "HD" }] },
      },
    },
    {
      provider: "fal",
      id: "flux-pro",
      settings: {
        aspectRatio: { enum: ["1:1", "21:9"] },
        steps: { type: "integer", minimum: 1, maximum: 50 },
        seed: { type: "number", minimum: 0 },
      },
    },
  ];
  const videoModels: ModelSchemaLike[] = [
    {
      provider: "fal",
      id: "kling-2",
      default: true,
      settings: {
        aspectRatio: { enum: ["16:9", "9:16"] },
        seconds: { enum: [5, 10] },
        audio: { type: "boolean" },
      },
    },
  ];
  const model3dModels: ModelSchemaLike[] = [
    {
      provider: "hyper3d",
      id: "rodin",
      default: true,
      settings: {
        targetPolycount: { type: "integer", minimum: 1000, maximum: 50000 },
        pbr: { type: "boolean" },
      },
    },
  ];

  // Stores independently per kind and maps `seconds` schema key <-> `duration` node param.
  memory.remember("image", { model: { provider: "fal", id: "flux-pro" }, params: { aspectRatio: "21:9", steps: 28, resolution: "4K", bogus: true } });
  memory.remember("video", { model: { provider: "fal", id: "kling-2" }, params: { aspectRatio: "9:16", duration: 10, audio: true, unsupported: "x" } });
  memory.remember("3d", { params: { targetPolycount: 20000, pbr: true } });

  expect(memory.resolve("image", imageModels)).toEqual({
    model: { provider: "fal", id: "flux-pro" },
    params: { aspectRatio: "21:9", steps: 28 },
  });
  expect(memory.resolve("video", videoModels)).toEqual({
    model: { provider: "fal", id: "kling-2" },
    params: { aspectRatio: "9:16", duration: 10, audio: true },
  });
  expect(memory.resolve("3d", model3dModels)).toEqual({
    params: { targetPolycount: 20000, pbr: true },
  });
  expect(memory.resolve("audio", [])).toEqual({});

  // When a remembered model is no longer offered, drop the model and filter params against the default model's schema.
  memory.remember("image", { model: { provider: "gemini", id: "removed-model" }, params: { aspectRatio: "16:9", steps: 28, quality: "hd" } });
  expect(memory.resolve("image", imageModels)).toEqual({
    params: { aspectRatio: "16:9", quality: "hd" },
  });
  // When default generation is turned off and the remembered model is missing, seed nothing.
  expect(memory.resolve("image", imageModels, true)).toEqual({});

  // Schema bounds reject out-of-range numbers, non-integers for integer settings, and wrong types.
  expect(
    filterParamsForSettings(
      { steps: 100, seed: -1, aspectRatio: "4:3" },
      imageModels[1]!.settings,
    ),
  ).toEqual({});
  expect(
    filterParamsForSettings(
      { steps: 12.5, seed: 42.5, aspectRatio: "1:1" },
      imageModels[1]!.settings,
    ),
  ).toEqual({ seed: 42.5, aspectRatio: "1:1" });

  // Optional choice settings (not required and no default, e.g. optional audio voice) clear to `null` on deselection and drop from memory,
  // while required or defaulted choice settings (e.g. required speech voice, audio format) stay selected.
  const audioModels: ModelSchemaLike[] = [
    {
      provider: "ohmygame",
      id: "seed-audio",
      default: true,
      settings: {
        format: { enum: ["mp3", "wav"], default: "mp3" },
        voice: { enum: ["Pat", "Sam"], required: false },
      },
    },
    {
      provider: "ohmygame",
      id: "speak",
      settings: {
        format: { enum: ["mp3", "wav"], default: "mp3" },
        voice: { enum: ["Pat", "Sam"], required: true },
      },
    },
  ];
  const audioSettings = audioModels[0]!.settings;
  const speakSettings = audioModels[1]!.settings;
  const formatShape = shapeOf(audioSettings.format!) as { choices: { value: string | number; label: string }[] };
  const voiceShape = shapeOf(audioSettings.voice!) as { choices: { value: string | number; label: string }[] };

  expect(nextChoiceSettingValue(audioSettings.voice!, voiceShape.choices, undefined, ["Pat"])).toBe("Pat");
  expect(nextChoiceSettingValue(audioSettings.voice!, voiceShape.choices, "Pat", ["Pat", "Sam"])).toBe("Sam");
  expect(nextChoiceSettingValue(audioSettings.voice!, voiceShape.choices, "Sam", [])).toBeNull();
  expect(nextChoiceSettingValue(audioSettings.voice!, voiceShape.choices, undefined, [])).toBeUndefined();
  expect(nextChoiceSettingValue(speakSettings.voice!, voiceShape.choices, undefined, ["Pat"])).toBe("Pat");
  expect(nextChoiceSettingValue(speakSettings.voice!, voiceShape.choices, "Pat", ["Pat", "Sam"])).toBe("Sam");
  expect(nextChoiceSettingValue(speakSettings.voice!, voiceShape.choices, "Sam", [])).toBeUndefined();
  expect(nextChoiceSettingValue(speakSettings.voice!, voiceShape.choices, undefined, [])).toBeUndefined();
  expect(nextChoiceSettingValue(audioSettings.format!, formatShape.choices, "mp3", [])).toBeUndefined();
  expect(nextChoiceSettingValue(audioSettings.format!, formatShape.choices, "wav", [])).toBeUndefined();

  // Required settings without a valid chosen value or default are flagged before run; optional or valid settings pass.
  expect(missingRequiredSettings(undefined, audioSettings)).toEqual([]);
  expect(missingRequiredSettings(undefined, speakSettings)).toEqual(["voice"]);
  expect(missingRequiredSettings({ voice: "Unknown" }, speakSettings)).toEqual(["voice"]);
  expect(missingRequiredSettings({ voice: "Pat" }, speakSettings)).toEqual([]);

  // Audio-capable chat models stay classified as language, while dedicated audio-generation models classify as audio.
  expect(isDedicatedAudioRelayModel(["audio-generation"])).toBe(true);
  expect(isDedicatedAudioRelayModel(["openai"])).toBe(false);
  expect(isDedicatedAudioRelayModel(["openai", "audio-generation"])).toBe(false);
  expect(
    relayModelKind({
      id: "gpt-4o-audio",
      billing_type: "plan_quota",
      modalities: { input: ["text", "audio"], output: ["text", "audio"] },
      endpoints: ["openai"],
    }),
  ).toBe("language");
  expect(
    relayModelKind({
      id: "seed-audio",
      billing_type: "plan_quota",
      modalities: { input: ["text"], output: ["audio"] },
      endpoints: ["audio-generation"],
    }),
  ).toBe("audio");

  memory.remember("audio", { model: { provider: "ohmygame", id: "seed-audio" }, params: { format: "wav", voice: "Pat" } });
  expect(memory.resolve("audio", audioModels)).toEqual({
    model: { provider: "ohmygame", id: "seed-audio" },
    params: { format: "wav", voice: "Pat" },
  });
  memory.remember("audio", { model: { provider: "ohmygame", id: "seed-audio" }, params: { format: "wav", voice: null } });
  expect(memory.resolve("audio", audioModels)).toEqual({
    model: { provider: "ohmygame", id: "seed-audio" },
    params: { format: "wav" },
  });
  memory.remember("audio", { model: { provider: "ohmygame", id: "seed-audio" }, params: { voice: null } });
  expect(memory.resolve("audio", audioModels)).toEqual({
    model: { provider: "ohmygame", id: "seed-audio" },
  });

  // Optimistic edit clears `params.voice` via RFC 7396 null patch while keeping sibling params.
  const audioBoard: CanvasBoardData = {
    boards: [{ id: "b1", name: "Main" }],
    board: {
      id: "b1",
      name: "Main",
      nodes: [
        { id: "sfx", type: "audio", position: { x: 0, y: 0 }, data: { prompt: "bell", model: { provider: "ohmygame", id: "seed-audio" }, params: { format: "wav", voice: "Pat" } } },
      ],
      edges: [],
    },
    assets: {},
    runs: {},
    versions: {},
    documents: {},
    tables: {},
    files: {},
    issues: [],
  };
  const clearedAudio = applyOptimisticEdits(audioBoard, [{ op: "update", id: "sfx", data: { params: { voice: null } } }])!;
  expect(clearedAudio.board!.nodes[0]!.data.params).toEqual({ format: "wav" });
});

test("cloneNodeForDuplicate preserves authored fields while stripping transient runtime fields and external node links (#230)", () => {
  expect(ALT_COPY_MIN_DISTANCE).toBe(8);

  const imageNode = {
    id: "image-orig",
    type: "image",
    title: "Hero Portrait",
    description: "Main character bust",
    position: { x: 10, y: 20 },
    parentId: "group-1",
    jobId: "job-top-level",
    status: "running",
    error: "stale-top",
    startedAt: "2026-12-01T00:00:00Z",
    by: "agent",
    source: "upstream",
    data: {
      id: "stale-data-id",
      prompt: "pixel art hero knight",
      model: { provider: "openai", id: "gpt-image-1" },
      params: { aspectRatio: "16:9", resolution: "2K" },
      assetId: "asset-42",
      images: [
        { type: "library", assetId: "lib-ref-1" },
        { type: "node", nodeId: "image-upstream" },
      ],
      promptSource: { type: "node", nodeId: "text-upstream" },
      jobId: "job-123",
      status: "failed",
      error: "rate limited",
      startedAt: "2026-12-01T00:00:00Z",
      by: "agent",
      source: { type: "node", nodeId: "model-upstream" },
    },
  } as unknown as CanvasNode;

  const cloned = cloneNodeForDuplicate(imageNode, { x: 145.6, y: 210.2 });
  expect(cloned).toEqual({
    op: "add",
    type: "image",
    title: "Hero Portrait",
    description: "Main character bust",
    position: { x: 146, y: 210 },
    data: {
      prompt: "pixel art hero knight",
      model: { provider: "openai", id: "gpt-image-1" },
      params: { aspectRatio: "16:9", resolution: "2K" },
      assetId: "asset-42",
      images: [{ type: "library", assetId: "lib-ref-1" }],
    },
  });
  for (const forbidden of ["id", "jobId", "status", "error", "startedAt", "by", "source", "parentId"]) {
    expect(Object.hasOwn(cloned, forbidden)).toBe(false);
    expect(Object.hasOwn(cloned.data, forbidden)).toBe(false);
  }
  // Deep-cloned: mutating the copy never mutates the original node.
  (cloned.data.params as Record<string, unknown>).resolution = "4K";
  expect((imageNode.data.params as Record<string, unknown>).resolution).toBe("2K");

  // Cleared default params (partial or empty `params` object) stay explicit on the `add` payload instead of being dropped.
  const clearedImage: CanvasNode = {
    id: "image-cleared",
    type: "image",
    position: { x: 0, y: 0 },
    data: { prompt: "minimal", params: {} },
  };
  expect(cloneNodeForDuplicate(clearedImage, { x: 40, y: 40 }).data.params).toEqual({});

  // Multi-node remap preserves internal wires between duplicated siblings while still stripping external ones.
  const remapped = cloneNodeForDuplicate(imageNode, { x: 300, y: 400 }, {
    id: "image-copy",
    parentId: "group-copy",
    remapNodeRef: (nodeId) => (nodeId === "text-upstream" ? "text-copy" : undefined),
  });
  expect(remapped.id).toBe("image-copy");
  expect(remapped.parentId).toBe("group-copy");
  expect(remapped.data.promptSource).toEqual({ type: "node", nodeId: "text-copy" });
  expect(remapped.data.images).toEqual([{ type: "library", assetId: "lib-ref-1" }]);

  // Table clone strips `tableId` and carries cloned `title`, `columns`, and `rows` so `canvas_edit` creates an independent table.
  const tableNode: CanvasNode = {
    id: "table-1",
    type: "table",
    title: "Units",
    width: 640,
    height: 360,
    position: { x: 0, y: 0 },
    data: { tableId: "tbl-orig", status: "running" },
  };
  const tableClone = cloneNodeForDuplicate(tableNode, { x: 50, y: 60 }, {
    table: {
      title: "Units Table",
      columns: [{ id: "c1", title: "Name", type: "text" }],
      rows: [{ id: "r1", cells: { c1: "Knight" } }],
    },
  });
  expect(tableClone).toEqual({
    op: "add",
    type: "table",
    title: "Units",
    width: 640,
    height: 360,
    position: { x: 50, y: 60 },
    columns: [{ id: "c1", title: "Name", type: "text" }],
    rows: [{ id: "r1", cells: { c1: "Knight" } }],
    data: {},
  });

  // Table clone without explicit `node.title` falls back to `table.title`.
  const untitledTableNode: CanvasNode = {
    id: "table-2",
    type: "table",
    width: 640,
    height: 360,
    position: { x: 0, y: 0 },
    data: { tableId: "tbl-2" },
  };
  const untitledTableClone = cloneNodeForDuplicate(untitledTableNode, { x: 10, y: 20 }, {
    table: {
      title: "Loot Table",
      columns: [{ id: "c1", title: "Item", type: "text" }],
      rows: [],
    },
  });
  expect(untitledTableClone.title).toBe("Loot Table");

  // 3D nodes (`model-3d` / `animate-3d`) preserve and remap internal `data.source` node refs while dropping external ones.
  const animateNode: CanvasNode = {
    id: "anim-orig",
    type: "animate-3d",
    title: "Walk Cycle",
    position: { x: 300, y: 0 },
    data: { source: { type: "node", nodeId: "model-orig" }, prompt: "walk forward", status: "succeeded" },
  };
  const internal3dClone = cloneNodeForDuplicate(animateNode, { x: 360, y: 40 }, {
    id: "anim-copy",
    remapNodeRef: (nodeId) => (nodeId === "model-orig" ? "model-copy" : undefined),
  });
  expect(internal3dClone.data.source).toEqual({ type: "node", nodeId: "model-copy" });
  const external3dClone = cloneNodeForDuplicate(animateNode, { x: 360, y: 40 }, {
    id: "anim-solo",
    remapNodeRef: () => undefined,
  });
  expect(Object.hasOwn(external3dClone.data, "source")).toBe(false);
  expect(remapNodeRefs({ source: { type: "node", nodeId: "m1" }, prompt: "hi" }, (id) => (id === "m1" ? "m2" : undefined))).toEqual({
    source: { type: "node", nodeId: "m2" },
    prompt: "hi",
  });

  // Option/Alt-drag placement via `planDragEdits`: dropping a cloned node from `g1` across `g2`'s top-left corner
  // reparents the clone into `g2`, expands `g2`, and shifts `g2`'s existing siblings while keeping `g1` untouched.
  const existingSnapshot: DragNode[] = [
    { id: "g1", type: "group", parentId: null, position: { x: 0, y: 0 }, width: 300, height: 240 },
    { id: "orig", type: "text", parentId: "g1", position: { x: 40, y: 60 }, width: 120, height: 80 },
    { id: "g2", type: "group", parentId: null, position: { x: 500, y: 100 }, width: 400, height: 300 },
    { id: "g2-sib", type: "text", parentId: "g2", position: { x: 180, y: 120 }, width: 100, height: 80 },
  ];
  const cloneRoot: DragNode = { id: "text-clone", type: "text", parentId: null, position: { x: 480, y: 90 }, width: 120, height: 80 };
  const rootCloneIds = new Set(["text-clone"]);
  const placementEdits = planDragEdits([...existingSnapshot, cloneRoot], rootCloneIds);
  const placementById = new Map(placementEdits.map((edit) => [edit.id, edit]));
  const groupAdjustEdits = placementEdits.filter((edit) => !rootCloneIds.has(edit.id));
  const cloneShiftX = 20 + GROUP_EXPAND_PAD;
  const cloneShiftY = 10 + GROUP_EXPAND_TOP_PAD;
  expect(placementById.get("text-clone")).toEqual({
    op: "update",
    id: "text-clone",
    parentId: "g2",
    position: { x: GROUP_EXPAND_PAD, y: GROUP_EXPAND_TOP_PAD },
  });
  expect(groupAdjustEdits).toEqual([
    { op: "update", id: "g2", position: { x: 500 - cloneShiftX, y: 100 - cloneShiftY }, width: 400 + cloneShiftX, height: 300 + cloneShiftY },
    { op: "update", id: "g2-sib", position: { x: 180 + cloneShiftX, y: 120 + cloneShiftY } },
  ]);
});

test("shouldConfirmFolderDrop triggers only for > 12 files or > 50 MB folder/multi-file drops (#382)", () => {
  expect(shouldConfirmFolderDrop([])).toBe(false);
  expect(summarizeFolderDrop([])).toEqual({ count: 0, bytes: 0, hasFolder: false });

  // Exact count boundary (12) does not confirm; 13 files does.
  const twelve = Array.from({ length: FOLDER_DROP_CONFIRM_FILES }, () => ({ size: 1024 }));
  expect(shouldConfirmFolderDrop(twelve)).toBe(false);
  expect(shouldConfirmFolderDrop([...twelve, { size: 1024 }])).toBe(true);

  // A single large non-folder file (> 50 MB) imports directly without a false folder confirmation.
  expect(shouldConfirmFolderDrop([{ size: FOLDER_DROP_CONFIRM_BYTES }])).toBe(false);
  expect(shouldConfirmFolderDrop([{ size: 60 * 1024 * 1024 }])).toBe(false);
  expect(summarizeFolderDrop([{ size: 60 * 1024 * 1024 }])).toEqual({ count: 1, bytes: 60 * 1024 * 1024, hasFolder: false });

  // A dropped folder with even 1 file over 50 MB confirms; exact 50 MB and empty folders do not.
  expect(shouldConfirmFolderDrop([{ size: FOLDER_DROP_CONFIRM_BYTES, folder: true }])).toBe(false);
  expect(shouldConfirmFolderDrop([{ size: 0, count: 0, folder: true }])).toBe(false);
  expect(summarizeFolderDrop([{ size: 60 * 1024 * 1024, folder: true }])).toEqual({ count: 1, bytes: 60 * 1024 * 1024, hasFolder: true });
  expect(shouldConfirmFolderDrop([{ size: 60 * 1024 * 1024, folder: true }])).toBe(true);

  // Desktop dropped folder entry carrying bounded scan count & bytes triggers confirmation.
  expect(summarizeFolderDrop([{ size: 1024, count: 15, folder: true }])).toEqual({ count: 15, bytes: 1024, hasFolder: true });
  expect(shouldConfirmFolderDrop([{ size: 1024, count: 15, folder: true }])).toBe(true);

  // Multi-file batch over 50 MB confirms with hasFolder === false.
  const multiBatch = [{ size: 30 * 1024 * 1024 }, { size: 30 * 1024 * 1024 }];
  expect(summarizeFolderDrop(multiBatch)).toEqual({ count: 2, bytes: 60 * 1024 * 1024, hasFolder: false });
  expect(shouldConfirmFolderDrop(multiBatch)).toBe(true);
  expect(shouldConfirmFolderDrop([{ size: 25 * 1024 * 1024 }, { size: 25 * 1024 * 1024 }])).toBe(false);

  // Aggregated folder count + invalid/negative size handling.
  expect(summarizeFolderDrop([{ count: 15, size: 12_000, folder: true }, { size: -5 }, { size: Number.NaN }])).toEqual({ count: 17, bytes: 12_000, hasFolder: true });
  expect(shouldConfirmFolderDrop([{ count: 13, size: 100 }])).toBe(true);
});

test("chat drafts persist text + planning per chat across reloads and guard async upload clear races (#119)", () => {
  const backing = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
  };
  const previous = (globalThis as { localStorage?: unknown }).localStorage;
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true, writable: true });
  try {
    resetChatDraftsForTest();
    const keyA = chatDraftKey("/proj", "chat-a");
    const keyB = chatDraftKey("/proj", "chat-b");

    writeChatDraft(keyA, { text: "Draft A", planning: true });
    writeChatDraft(keyB, { text: "Draft B" });
    expect(readChatDraft(keyA)).toEqual({ text: "Draft A", planning: true });
    expect(readChatDraft(keyB)).toEqual({ text: "Draft B", planning: false });

    // Simulated reload rehydrates both text and planning from localStorage.
    resetChatDraftsForTest();
    expect(readChatDraft(keyA)).toEqual({ text: "Draft A", planning: true });
    expect(readChatDraft(keyB)).toEqual({ text: "Draft B", planning: false });

    // Async upload clear race: if the user typed newer text while uploading, snapshot-checked clear does NOT wipe it.
    writeChatDraft(keyA, { text: "Follow-up typed during upload" });
    expect(clearChatDraftText(keyA, "Draft A")).toBe(false);
    expect(readChatDraft(keyA)).toEqual({ text: "Follow-up typed during upload", planning: true });

    // Matching snapshot clears text while preserving the chat's planning toggle.
    expect(clearChatDraftText(keyA, "Follow-up typed during upload")).toBe(true);
    expect(readChatDraft(keyA)).toEqual({ text: "", planning: true });

    // Deleting a chat removes its draft completely.
    deleteChatDraft(keyA);
    expect(readChatDraft(keyA)).toEqual({ text: "", planning: false });

    // Panel-scoped chats (such as Skill Lab candidate/baseline) stay isolated from main project chats.
    const mainNew = chatDraftKey("/proj", undefined);
    const labNew = chatDraftKey("/proj", undefined, "ohmygame/skill-lab");
    const baselineNew = chatDraftKey("/proj", undefined, "ohmygame/skill-lab-baseline");
    expect(mainNew).toBe("/proj:new");
    expect(labNew).not.toBe(mainNew);
    expect(baselineNew).not.toBe(labNew);
    writeChatDraft(mainNew, { text: "Main prompt", planning: true });
    writeChatDraft(labNew, { text: "Candidate prompt" });
    writeChatDraft(baselineNew, { text: "Baseline prompt" });
    resetChatDraftsForTest();
    expect(readChatDraft(mainNew)).toEqual({ text: "Main prompt", planning: true });
    expect(readChatDraft(labNew)).toEqual({ text: "Candidate prompt", planning: false });
    expect(readChatDraft(baselineNew)).toEqual({ text: "Baseline prompt", planning: false });

    // Cross-window write isolation: a sibling window updating another chat's draft in localStorage must survive
    // subsequent edits in this window without being overwritten by stale in-memory state.
    const keyWinA = chatDraftKey("/proj-a", "chat-1");
    const keyWinB = chatDraftKey("/proj-b", "chat-2");
    writeChatDraft(keyWinA, { text: "Window A initial" });
    const rawFromSibling = JSON.parse(fakeStorage.getItem("ohmygame:chat-drafts") ?? "[]") as [string, unknown][];
    rawFromSibling.push([keyWinB, { text: "Window B concurrent draft", planning: true }]);
    fakeStorage.setItem("ohmygame:chat-drafts", JSON.stringify(rawFromSibling));
    writeChatDraft(keyWinA, { text: "Window A follow-up" });
    expect(readChatDraft(keyWinA)).toEqual({ text: "Window A follow-up", planning: false });
    expect(readChatDraft(keyWinB)).toEqual({ text: "Window B concurrent draft", planning: true });

    // Window-scoped chrome choices keep each open window independent while updating the default for new windows.
    resetWindowChoicesForTest();
    fakeStorage.setItem("ohmygame:project-rail-hidden", "1");
    expect(readWindowChoice("ohmygame:project-rail-hidden")).toBe("1");
    // A sibling window changes localStorage directly; this already-open window keeps its own state.
    fakeStorage.removeItem("ohmygame:project-rail-hidden");
    expect(readWindowChoice("ohmygame:project-rail-hidden")).toBe("1");
    // Mutating in this window updates both this window and the persisted default for newly opened windows.
    keepWindowChoice("ohmygame:project-rail-hidden", null);
    expect(readWindowChoice("ohmygame:project-rail-hidden")).toBeNull();
    expect(fakeStorage.getItem("ohmygame:project-rail-hidden")).toBeNull();
    resetWindowChoicesForTest();

    // Cross-kind recent workspaces track visits, renames, and removals cleanly.
    rememberWorkspace("/games/cat");
    rememberWorkspace("/skills/inc");
    rememberWorkspace("/games/cat");
    expect(recentWorkspaceRoots()).toEqual(["/games/cat", "/skills/inc"]);
    renameWorkspaceRecent("/games/cat", "/games/cat-v2");
    expect(recentWorkspaceRoots()).toEqual(["/games/cat-v2", "/skills/inc"]);
    forgetWorkspaceRecent("/skills/inc");
    expect(recentWorkspaceRoots()).toEqual(["/games/cat-v2"]);

    // Bounded LRU keeps at most 50 drafts.
    for (let i = 0; i < 60; i++) writeChatDraft(chatDraftKey("/proj", `c${i}`), { text: `msg ${i}` });
    resetChatDraftsForTest();
    expect(readChatDraft(chatDraftKey("/proj", "c0")).text).toBe("");
    expect(readChatDraft(chatDraftKey("/proj", "c59")).text).toBe("msg 59");
  } finally {
    resetChatDraftsForTest();
    if (previous === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else Object.defineProperty(globalThis, "localStorage", { value: previous, configurable: true, writable: true });
  }
});

test("formatBytes formats byte boundaries and rolls up before rounding reaches 1024", () => {
  expect(formatBytes(-5)).toBe("0 B");
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1023)).toBe("1023 B");
  expect(formatBytes(1023.6)).toBe("1.0 KB");
  expect(formatBytes(1024)).toBe("1.0 KB");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(1023.94 * 1024)).toBe("1023.9 KB");
  expect(formatBytes(1023.95 * 1024)).toBe("1.0 MB");
  expect(formatBytes(1024 * 1024 - 1)).toBe("1.0 MB");
  expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
  expect(formatBytes(1024 ** 3 - 1)).toBe("1.0 GB");
  expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
  expect(formatBytes(1024 ** 4)).toBe("1.0 TB");
});

test("resolveUpdateState never masks a newer available release with an older downloaded version", () => {
  expect(resolveUpdateState({})).toEqual({ state: "none" });
  expect(resolveUpdateState({ updateAvailable: "0.2.0" })).toEqual({ state: "available", version: "0.2.0" });
  expect(resolveUpdateState({ updateAvailable: "0.2.0", updateDownloaded: "0.2.0" })).toEqual({ state: "ready", version: "0.2.0" });
  expect(resolveUpdateState({ updateAvailable: "0.3.0", updateDownloaded: "0.2.0" })).toEqual({ state: "available", version: "0.3.0" });
  expect(resolveUpdateState({ updateAvailable: "0.0.0-beta.10", updateDownloaded: "0.0.0-beta.6" })).toEqual({ state: "available", version: "0.0.0-beta.10" });
  expect(resolveUpdateState({ updateDownloaded: "0.2.0" })).toEqual({ state: "ready", version: "0.2.0" });
  expect(resolveUpdateState({ updateActivity: { phase: "downloading", targetVersion: "0.3.0" } })).toEqual({ state: "downloading", version: "0.3.0" });
  expect(resolveUpdateState({ updateActivity: { phase: "downloading", targetVersion: "0.3.0", fraction: 0.42 } })).toEqual({ state: "downloading", percent: 42, version: "0.3.0" });
  expect(resolveUpdateState({ updateActivity: { phase: "downloading", targetVersion: "0.3.0", fraction: 0.42, background: true } })).toEqual({ state: "downloading", percent: 42, version: "0.3.0", background: true });
  expect(resolveUpdateState({ updateActivity: { phase: "verifying", targetVersion: "0.3.0" } })).toEqual({ state: "verifying", version: "0.3.0" });
  expect(resolveUpdateState({ updateActivity: { phase: "verifying", targetVersion: "0.3.0", background: true } })).toEqual({ state: "verifying", version: "0.3.0", background: true });
  expect(resolveUpdateState({ updateActivity: { phase: "waiting", targetVersion: "0.3.0", waitingFor: 2 } })).toEqual({ state: "waiting", count: 2, version: "0.3.0" });
  expect(resolveUpdateState({ updateActivity: { phase: "installing", targetVersion: "0.3.0" } })).toEqual({ state: "installing", version: "0.3.0" });
  expect(
    resolveUpdateState({
      updateAvailable: "0.3.0",
      updateFailure: { phase: "download", version: "0.3.0", reason: "disk_full", message: "Not enough disk space.", at: 1 },
    }),
  ).toEqual({ state: "error", message: "Not enough disk space.", download: true, reason: "disk_full", version: "0.3.0", background: true });
  expect(
    resolveUpdateState({
      updateAvailable: "0.3.0",
      updateDownloaded: "0.3.0",
      updateFailure: { phase: "install", version: "0.3.0", reason: "install_incomplete", message: "Did not finish.", at: 1 },
    }),
  ).toEqual({ state: "error", message: "Did not finish.", download: false, reason: "install_incomplete", version: "0.3.0", background: true });
});

test("resolveWhatsNewPlan handles upgrades, multi-version jumps, mixed hotfixes, missing notes, downgrades, and beta.6 coexistence", () => {
  const releases = [
    { version: "0.0.0-beta.6.3", date: "2026-12-21", highlights: [], highlightItems: [] },
    {
      version: "0.0.0-beta.6.2",
      date: "2026-12-19",
      highlights: [{ en: "Skill Studio: Build Skills", "zh-CN": "技能工作室：构建技能" }],
      highlightItems: [{ title: { en: "Skill Studio", "zh-CN": "技能工作室" }, body: { en: "Build Skills", "zh-CN": "构建技能" } }],
    },
    { version: "0.0.0-beta.6.1", date: "2026-12-17", highlights: [{ en: "Canvas groups", "zh-CN": "画布分组" }] },
    { version: "0.0.0-beta.6", date: "2026-12-17", highlights: [{ en: "One engine", "zh-CN": "统一引擎" }] },
  ];
  const base = { installed: true, letterSeen: "0.0.0-beta.6", letterVersion: "0.0.0-beta.6", releases };

  // Source checkout stays quiet unless forceShow is enabled (and forceShow never opens an empty all-hotfix modal).
  expect(resolveWhatsNewPlan({ ...base, installed: false, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: "0.0.0-beta.6.1" })).toEqual({ kind: "none" });
  expect(resolveWhatsNewPlan({ ...base, installed: false, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: null, forceShow: true })).toMatchObject({ kind: "modal", version: "0.0.0-beta.6.2" });
  expect(resolveWhatsNewPlan({ ...base, releases: [releases[0]!], currentVersion: "0.0.0-beta.6.3", lastSeenVersion: null, forceShow: true })).toEqual({ kind: "none" });

  // Pending beta.6 letter takes priority so two dialogs never stack.
  expect(resolveWhatsNewPlan({ ...base, letterSeen: null, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: null })).toEqual({ kind: "none" });

  // Existing beta.6 user seeing generic What's New for the first time gets only the current version.
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: null })).toEqual({
    kind: "modal",
    version: "0.0.0-beta.6.2",
    releases: [releases[1]!],
  });

  // Multi-version jump aggregates unread releases cleanly.
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: "0.0.0-beta.5.14" })).toEqual({
    kind: "modal",
    version: "0.0.0-beta.6.2",
    releases: [releases[1]!, releases[2]!, releases[3]!],
  });

  // Mixed upgrade (micro-hotfix on top of a feature release) filters out empty hotfix headings while advancing to currentVersion.
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.3", lastSeenVersion: "0.0.0-beta.6.1" })).toEqual({
    kind: "modal",
    version: "0.0.0-beta.6.3",
    releases: [releases[1]!],
  });

  // Missing or empty release notes must stay quiet instead of emitting a false hotfix toast.
  expect(resolveWhatsNewPlan({ ...base, releases: [], currentVersion: "0.0.0-beta.6.3", lastSeenVersion: "0.0.0-beta.6.2" })).toEqual({ kind: "none" });
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.4", lastSeenVersion: "0.0.0-beta.6.2" })).toEqual({ kind: "none" });

  // Same version, downgrade, or corrupt stored value stays quiet.
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: "0.0.0-beta.6.2" })).toEqual({ kind: "none" });
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.1", lastSeenVersion: "0.0.0-beta.6.2" })).toEqual({ kind: "none" });
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.2", lastSeenVersion: "corrupt" })).toEqual({ kind: "none" });

  // Pure micro-hotfix with empty highlights shows a subtle toast instead of blocking with a modal.
  expect(resolveWhatsNewPlan({ ...base, currentVersion: "0.0.0-beta.6.3", lastSeenVersion: "0.0.0-beta.6.2" })).toEqual({
    kind: "toast",
    version: "0.0.0-beta.6.3",
  });
});

test("chat scroll decouples auto-follow from Back to latest with hysteresis, jump protection, and resize sync", () => {
  // Adaptive show threshold: 30% of readable area above the composer, clamped to [160, 240].
  expect(showLatestThreshold(420, 140)).toBe(160);
  expect(showLatestThreshold(740, 140)).toBe(180);
  expect(showLatestThreshold(1400, 140)).toBe(240);

  const at = (scrollTop: number, scrollHeight = 2000, clientHeight = 740, inputHeight = 140) => ({
    scrollTop,
    scrollHeight,
    clientHeight,
    inputHeight,
  });
  // Max scrollTop is 2000 - 740 = 1260; show threshold for (740, 140) is 180.
  let state = initialChatScrollState(1260);

  // Tiny upward brush (6 px) stays within bottom jitter tolerance.
  state = onChatScroll(state, at(1254));
  expect(state).toMatchObject({ following: true, jumping: false, behind: false });

  // Deliberate upward scroll past 8 px disengages auto-follow without flashing the button.
  state = onChatScroll(state, at(1250)); // gap = 10
  expect(state).toMatchObject({ following: false, jumping: false, behind: false });

  // Sub-pixel upward ticks accumulate past 0.5 px and disengage auto-follow once gap > 8 px.
  let fractional = initialChatScrollState(1251.4);
  fractional = onChatScroll(fractional, at(1251.0)); // -0.4 px: keeps high-water mark
  expect(fractional.following).toBe(true);
  fractional = onChatScroll(fractional, at(1250.6)); // -0.8 px cumulative, gap = 9.4 -> unpins
  expect(fractional).toMatchObject({ following: false, behind: false });

  // Modest upward scroll (120 px) still keeps "Back to latest" hidden; crossing 180 px shows it.
  state = onChatScroll(state, at(1140));
  expect(state).toMatchObject({ following: false, behind: false });
  state = onChatScroll(state, at(1060)); // gap = 200 >= 180
  expect(state).toMatchObject({ following: false, behind: true });

  // Hysteresis: scrolling down into the middle band (gap = 100) keeps the button visible without flickering.
  state = onChatScroll(state, at(1160));
  expect(state).toMatchObject({ following: false, behind: true });

  // Entering the hide zone (gap = 50 <= 64) hides the button; reaching gap <= 28 re-engages auto-follow.
  state = onChatScroll(state, at(1210));
  expect(state).toMatchObject({ following: false, behind: false });
  state = onChatScroll(state, at(1236)); // gap = 24 <= 28
  expect(state).toMatchObject({ following: true, behind: false });

  // Non-upward scroll while pinned (e.g. an image grew scrollHeight before ResizeObserver re-pinned) never unpins.
  state = onChatScroll(state, at(1236, 2150));
  expect(state).toMatchObject({ following: true, behind: false });

  // In-flight smooth jump ignores downward frames until reaching the bottom, and yields immediately on interruption.
  let jumping = { following: true, jumping: true, behind: false, prevScrollTop: 400 };
  jumping = onChatScroll(jumping, at(700)); // gap = 560, still descending
  expect(jumping).toMatchObject({ following: true, jumping: true, behind: false });
  expect(interruptChatJump(jumping, at(700))).toMatchObject({ following: false, jumping: false, behind: true });
  expect(onChatScroll(jumping, at(680))).toMatchObject({ following: false, jumping: false, behind: true });
  jumping = onChatScroll(jumping, at(1240)); // gap = 20 <= 28 -> landed
  expect(jumping).toMatchObject({ following: true, jumping: false, behind: false });

  // Resize sync: streaming growth reveals the button when unpinned; modest upward unpin (10-25 px) must never snap back to bottom; collapsing to fit viewport re-pins; hidden tabs do nothing.
  let nearUnpinned = onChatScroll(initialChatScrollState(1260), at(1248)); // gap = 12 > 8 -> unpinned
  expect(nearUnpinned).toMatchObject({ following: false, behind: false });
  nearUnpinned = onChatResize(nearUnpinned, at(1248, 2008)); // gap = 20 <= 28 -> must stay unpinned
  expect(nearUnpinned).toMatchObject({ following: false, behind: false });

  let unpinned = { following: false, jumping: false, behind: false, prevScrollTop: 1200 };
  unpinned = onChatResize(unpinned, at(1200, 2200)); // gap grew from 60 to 260 >= 180
  expect(unpinned).toMatchObject({ following: false, behind: true });
  expect(onChatResize(unpinned, { scrollTop: 0, scrollHeight: 0, clientHeight: 0, inputHeight: 0 })).toEqual(unpinned);
  unpinned = onChatResize(unpinned, at(0, 600)); // collapsed to fit viewport (gap = 0)
  expect(unpinned).toMatchObject({ following: true, behind: false });
});

test("code viewer UTF-8 truncation, Prism NBSP preservation, markdown labels, provider deep-links, skills, plugin search, and assets panel helpers", async () => {
  // Root tsconfig compiles tests without --jsx; dynamic imports let Vitest's Vite pipeline load the real TSX modules.
  vi.stubGlobal("document", { readyState: "complete" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.doMock("virtual:changelog", () => ({ version: "0.0.0-test", entries: [] }));
  try {
    const loadTsx = <T,>(rel: string): Promise<T> => import(path.join(import.meta.dirname, rel)) as Promise<T>;
    const { redeemLogin } = await loadTsx<{ redeemLogin: (code: string, fetcher?: typeof fetch) => Promise<"ok" | "expired" | "stopped"> }>("../apps/web/src/pages/login.tsx");
    const fakeFetch = (statuses: number[]): typeof fetch => {
      let index = 0;
      return (async () => new Response("", { status: statuses[index++] ?? 500 })) as typeof fetch;
    };
    expect(await redeemLogin("good", fakeFetch([200]))).toBe("ok");
    expect(await redeemLogin("used", fakeFetch([401, 200]))).toBe("ok");
    expect(await redeemLogin("used", fakeFetch([401, 401]))).toBe("expired");
    expect(await redeemLogin("good", fakeFetch([502]))).toBe("stopped");
    expect(await redeemLogin("used", fakeFetch([401, 502]))).toBe("stopped");
    expect(await redeemLogin("", fakeFetch([502]))).toBe("stopped");
    expect(await redeemLogin("", fakeFetch([401]))).toBe("expired");
    expect(await redeemLogin("good", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch)).toBe("stopped");
    const { decodeTextPreview } = await loadTsx<{ decodeTextPreview: (bytes: Uint8Array, truncated: boolean, limit?: number) => { content: string; truncated: boolean; binary: boolean } }>("../apps/web/src/pages/project-code.tsx");
    const { codeLanguageLabel, Markdown } = await loadTsx<{
      codeLanguageLabel: (lang: string) => string;
      Markdown: (props: { text: string; root?: string; onFile?: (file: string) => void }) => unknown;
    }>("../apps/web/src/markdown.tsx");
    const { parseProviderKind } = await loadTsx<{ parseProviderKind: (search: string) => string | undefined }>("../apps/web/src/pages/providers.tsx");
    const { skillDisplayName } = await loadTsx<{ skillDisplayName: (slug: string, displayName?: Record<string, string>) => string }>("../apps/web/src/pages/project-skills-dialog.tsx");
    const { formatSkillDate, formatSkillVersion, isMotionVideo, MarketCover, publisherHandle, skillRepoLink, SkillThumb } = await loadTsx<{
      formatSkillDate: (iso: string | undefined) => string | undefined;
      formatSkillVersion: (version: string) => string;
      isMotionVideo: (url: string) => boolean;
      MarketCover: (props: { cover?: string; motion?: string; large?: boolean }) => unknown;
      publisherHandle: (publisher: string) => string;
      skillRepoLink: (repository: string | undefined) => { href: string; label: string } | undefined;
      SkillThumb: (props: { cover?: string; motion?: string; categories?: readonly string[]; variant?: "wide" | "square" }) => unknown;
    }>("../apps/web/src/pages/skill-discover.tsx");
    const { resolvePublishCategories } = await loadTsx<{
      resolvePublishCategories: (args: {
        chosen: readonly string[];
        categoriesBySkill?: Record<string, readonly string[] | undefined>;
        marketCategories?: readonly { id: string; name: Record<string, string> }[];
        customCategories?: readonly string[];
      }) => {
        options: { id: string; name: Record<string, string> }[];
        selected: string[];
        override?: string[];
        valid: boolean;
      };
    }>("../apps/web/src/pages/skill-publish.tsx");
    const { matchesPluginQuery, withOfficialAlternatives } = await loadTsx<{
      matchesPluginQuery: (plugin: Record<string, unknown>, query: string) => boolean;
      withOfficialAlternatives: (installed: Record<string, unknown>[], market: Record<string, unknown>[]) => Record<string, unknown>[];
    }>("../apps/web/src/pages/plugins.tsx");
    const { classifyPluginIcon } = await loadTsx<{
      classifyPluginIcon: (icon: string | undefined) => "full" | "inset" | "mark";
    }>("../apps/web/src/plugin-tile.tsx");

    // Multi-byte UTF-8 (3-byte CJK + 4-byte emoji) cut mid-character at the byte limit drops the partial tail instead of emitting U+FFFD.
    const full = new TextEncoder().encode("你好世界🎮");
    const cutInsideCjk = full.subarray(0, 4); // "你" (3 bytes) + first byte of "好"
    expect(decodeTextPreview(cutInsideCjk, true)).toEqual({ content: "你", truncated: true, binary: false });
    const cutInsideEmoji = full.subarray(0, 14); // "你好世界" (12 bytes) + 2 bytes of "🎮"
    expect(decodeTextPreview(cutInsideEmoji, true)).toEqual({ content: "你好世界", truncated: true, binary: false });
    expect(decodeTextPreview(full, false, 7)).toEqual({ content: "你好", truncated: true, binary: false });
    expect(decodeTextPreview(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), false)).toEqual({ content: "", truncated: false, binary: true });

    // Prism syntax highlighter preserves literal NBSP (\u00a0) while still escaping HTML metacharacters.
    const highlighted = highlightCode("typescript", 'const label = "a\u00a0b & <c>";');
    expect(highlighted).toContain("a\u00a0b &amp; &lt;c>");
    expect(highlighted).not.toContain("<c>");

    // Readable markdown code block headers.
    expect(codeLanguageLabel("ts")).toBe("TypeScript");
    expect(codeLanguageLabel("TSX")).toBe("TSX");
    expect(codeLanguageLabel("gdscript")).toBe("GDScript");
    expect(codeLanguageLabel("csharp")).toBe("C#");
    expect(codeLanguageLabel("zsh")).toBe("Shell");
    expect(codeLanguageLabel("wgsl")).toBe("WGSL");
    expect(codeLanguageLabel("customlang")).toBe("customlang");

    // Rendered Markdown preserves link/privacy invariants and avoids nesting <button> inside <a> for linked images.
    const webRequire = createRequire(path.join(import.meta.dirname, "../apps/web/package.json"));
    const { createElement } = webRequire("react") as { createElement: (component: unknown, props: Record<string, unknown>) => unknown };
    const { renderToStaticMarkup } = webRequire("react-dom/server") as { renderToStaticMarkup: (element: unknown) => string };
    const rendered = renderToStaticMarkup(
      createElement(Markdown, {
        text: [
          "打开[链接](<https://example.test/a?space=%22x%22&k=1>)或 https://example.test/b",
          "![tracker](https://example.test/pixel.png) [xss](javascript:alert(1))",
          "[![ship](assets/ship.png)](docs/design.md)",
        ].join("\n\n"),
        root: "/game",
        onFile: () => {},
      }),
    );
    expect(rendered).toContain('href="https://example.test/a?space=%22x%22&amp;k=1"');
    expect(rendered).toContain('href="https://example.test/b"');
    expect(rendered).toContain('target="_blank" rel="noreferrer"');
    expect(rendered).not.toContain("<img src=\"https://example.test/pixel.png\"");
    expect(rendered).toContain("![tracker](https://example.test/pixel.png)");
    expect(rendered).not.toContain('href="javascript:');
    expect(rendered).toContain("[xss](javascript:alert(1))");
    expect(rendered).not.toContain('href="#docs/design.md"');
    expect(rendered).toContain('<a role="button" tabindex="0" class="markdown-file-link" title="docs/design.md"><img src="/v1/files?');
    expect(rendered).not.toContain("<button");

    // Chat Markdown maps h1–h2 to h3 and h3+ to h4; document mode (`levels`) keeps h1–h4 distinct.
    const headings = "# One\n\n## Two\n\n### Three\n\n#### Four";
    const chatHeadings = renderToStaticMarkup(createElement(Markdown, { text: headings }));
    expect(chatHeadings).toContain("<h3>One</h3><h3>Two</h3><h4>Three</h4><h4>Four</h4>");
    const docHeadings = renderToStaticMarkup(createElement(Markdown, { text: headings, levels: true }));
    expect(docHeadings).toContain("<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4>");

    // Provider query parameter parsing.
    expect(parseProviderKind("?kind=video")).toBe("video");
    expect(parseProviderKind("?kind=3D")).toBe("3d");
    expect(parseProviderKind("?kind=language")).toBe("language");
    expect(parseProviderKind("?kind=invalid")).toBeUndefined();
    expect(parseProviderKind("")).toBeUndefined();

    // Skill display titles use localized metadata first, then clean SKILL_DISPLAY_TERMS casing.
    expect(skillDisplayName("godot-2d-ui", { en: "Godot UI Helper" })).toBe("Godot UI Helper");
    expect(skillDisplayName("threejs-webgl-3d-ui")).toBe("Three.js WebGL 3D UI");
    expect(skillDisplayName("godot-gdscript-mcp-sdk")).toBe("Godot GDScript MCP SDK");
    expect(skillDisplayName("phaser-typescript-svg")).toBe("Phaser TypeScript SVG");

    // Skill Discover publisher handles and validated GitHub repo links.
    expect(publisherHandle("ohmygame")).toBe("@ohmygame");
    expect(publisherHandle("@alice")).toBe("@alice");
    expect(skillRepoLink("WhiteTowerAI/ohmygame-skills")).toEqual({ href: "https://github.com/WhiteTowerAI/ohmygame-skills", label: "WhiteTowerAI/ohmygame-skills" });
    expect(skillRepoLink("https://github.com/octo/hit-feel/")).toEqual({ href: "https://github.com/octo/hit-feel", label: "octo/hit-feel" });
    expect(skillRepoLink("javascript:alert(1)")).toBeUndefined();
    expect(skillRepoLink("https://evil.example/octo/hit-feel")).toBeUndefined();
    expect(formatSkillVersion("1.2.0")).toBe("v1.2.0");
    expect(formatSkillVersion("v2.0.0")).toBe("v2.0.0");
    expect(formatSkillVersion("beta-1")).toBe("beta-1");
    expect(formatSkillDate("2026-12-30T10:00:00Z")).toBeTruthy();
    expect(formatSkillDate("not-a-date")).toBeUndefined();
    expect(formatSkillDate(undefined)).toBeUndefined();

    // SkillPublish falls back to canonical Discover categories when offline, preserves per-skill collection tags unless edited, and requires >= 1 valid category.
    const uncategorized = resolvePublishCategories({ chosen: ["solo"], categoriesBySkill: { solo: ["audio"] } });
    expect(uncategorized.options.map((each) => each.id)).toEqual(["genres", "art-style", "assets", "engines", "feel", "levels", "story", "testing", "publishing"]);
    expect(uncategorized.selected).toEqual([]);
    expect(uncategorized.valid).toBe(false);
    expect(uncategorized.override).toBeUndefined();

    const picked = resolvePublishCategories({ chosen: ["solo"], categoriesBySkill: { solo: ["audio"] }, customCategories: ["assets", "feel"] });
    expect(picked.selected).toEqual(["assets", "feel"]);
    expect(picked.valid).toBe(true);
    expect(picked.override).toEqual(["assets", "feel"]);

    // Partial market lists never drop canonical categories, and toggling against reconciled selections never deadlocks when options change.
    const partialMarket = [
      { id: "feel", name: { en: "Feel Custom" } },
      { id: "audio", name: { en: "Audio Future" } },
    ];
    const mergedMarket = resolvePublishCategories({
      chosen: ["solo"],
      marketCategories: partialMarket,
      customCategories: ["genres", "assets", "feel"],
    });
    expect(mergedMarket.options.map((each) => each.id)).toContain("feel");
    expect(mergedMarket.options.map((each) => each.id)).toContain("audio");
    expect(mergedMarket.options.find((each) => each.id === "feel")?.name.en).toBe("Feel Custom");
    expect(mergedMarket.selected).toEqual(["genres", "assets", "feel"]);
    expect(toggleCategoryChip(mergedMarket.selected, "audio")).toEqual(["genres", "assets", "feel"]);
    expect(toggleCategoryChip(mergedMarket.selected, "feel")).toEqual(["genres", "assets"]);
    const afterMarketDrop = resolvePublishCategories({ chosen: ["solo"], customCategories: ["removed-a", "removed-b", "removed-c"] });
    expect(afterMarketDrop.selected).toEqual([]);
    expect(toggleCategoryChip(afterMarketDrop.selected, "feel")).toEqual(["feel"]);

    // Four inherited categories stay visible without silent truncation until explicitly edited.
    const fourInherited = resolvePublishCategories({
      chosen: ["solo"],
      categoriesBySkill: { solo: ["feel", "levels", "story", "testing"] },
    });
    expect(fourInherited.selected).toEqual(["feel", "levels", "story", "testing"]);
    expect(fourInherited.valid).toBe(true);
    expect(fourInherited.override).toBeUndefined();
    expect(toggleCategoryChip(fourInherited.selected, "testing")).toEqual(["feel", "levels", "story"]);

    const collectionInherited = resolvePublishCategories({
      chosen: ["a", "b"],
      categoriesBySkill: { a: ["art-style"], b: ["feel"] },
    });
    expect(collectionInherited.selected).toEqual(["art-style", "feel"]);
    expect(collectionInherited.valid).toBe(true);
    expect(collectionInherited.override).toBeUndefined();

    // Mixed collection with one categorized member is valid without overwriting individual members.
    const collectionMixed = resolvePublishCategories({
      chosen: ["a", "b"],
      categoriesBySkill: { a: ["engines"], b: [] },
    });
    expect(collectionMixed.selected).toEqual(["engines"]);
    expect(collectionMixed.valid).toBe(true);
    expect(collectionMixed.override).toBeUndefined();

    const collectionUncategorized = resolvePublishCategories({
      chosen: ["a", "b"],
      categoriesBySkill: { a: [], b: undefined },
    });
    expect(collectionUncategorized.valid).toBe(false);

    // Skill cover/motion helpers classify query-string video URLs and keep static cover mounted under motion overlay.
    expect(isMotionVideo("https://skills.ohmygame.ai/a/preview.mp4?v=2")).toBe(true);
    expect(isMotionVideo("https://skills.ohmygame.ai/a/preview.WEBM#t=0.5")).toBe(true);
    expect(isMotionVideo("https://skills.ohmygame.ai/a/preview.gif?v=2")).toBe(false);
    const thumbHtml = renderToStaticMarkup(
      createElement(SkillThumb, { cover: "https://skills.ohmygame.ai/c.png", motion: "https://skills.ohmygame.ai/m.mp4?v=1", variant: "wide" }),
    );
    expect(thumbHtml).toContain('src="https://skills.ohmygame.ai/c.png"');
    expect(thumbHtml).toContain('<video class="skills-market-motion" src="https://skills.ohmygame.ai/m.mp4?v=1"');
    const coverHtml = renderToStaticMarkup(
      createElement(MarketCover, { cover: "https://skills.ohmygame.ai/c.png", motion: "https://skills.ohmygame.ai/m.webp?v=3" }),
    );
    expect(coverHtml).toContain('src="https://skills.ohmygame.ai/c.png"');
    expect(coverHtml).toContain('<img class="skills-market-motion" src="https://skills.ohmygame.ai/m.webp?v=3"');

    // Plugin search matches id, name, title/displayName, description, repository, source, and categories.
    const plugin = {
      id: "alice/pixel-forge",
      name: "pixel-forge",
      displayName: { en: "Pixel Forge", "zh-CN": "像素工坊" },
      description: { en: "Retro sprite tooling" },
      source: "market:alice/pixel-forge",
      repository: "alice-dev/pixel-forge",
      categories: ["art", "3d"],
    };
    expect(matchesPluginQuery(plugin, "alice/pixel-forge")).toBe(true);
    expect(matchesPluginQuery(plugin, "alice-dev")).toBe(true);
    expect(matchesPluginQuery(plugin, "retro sprite")).toBe(true);
    expect(matchesPluginQuery(plugin, "3d")).toBe(true);
    expect(matchesPluginQuery(plugin, "像素")).toBe(true);
    expect(matchesPluginQuery({ name: "shader-lab", source: "bob/shader-lab@v1.0" }, "bob/shader-lab")).toBe(true);
    expect(matchesPluginQuery({ name: "volcengine", categories: ["model"], provides: ["image", "video", "audio"] }, "video")).toBe(true);
    expect(matchesPluginQuery({ name: "fal", categories: ["gateway"], provides: ["image", "video", "audio", "3d"] }, "video")).toBe(true);
    expect(matchesPluginQuery({ name: "openrouter", categories: ["gateway"], provides: ["image", "video"] }, "image")).toBe(true);
    expect(matchesPluginQuery({ name: "openai", categories: ["model", "art"] }, "image")).toBe(true);
    expect(matchesPluginQuery({ name: "godot", categories: ["engine"] }, "游戏引擎")).toBe(true);
    expect(matchesPluginQuery(plugin, "nonexistent-term")).toBe(false);

    // Multi-category Discover helpers: primary-first grouping, section order, InformationRail dedup, and overlap-ranked Related plugins.
    const pluginsMod = await loadTsx<{
      groupsOf: (p: { categories?: string[]; keys: number; provides?: string[]; agents?: string[] }) => string[];
      primaryGroupOf: (p: { categories?: string[]; keys: number; provides?: string[]; agents?: string[] }) => string;
      sectionsOf: (p: { categories?: string[]; keys: number; provides?: string[]; agents?: string[] }, group: string) => string[];
      informationCategoriesOf: (p: { categories?: string[]; keys: number; provides?: string[]; agents?: string[] }) => string[];
      rankRelatedPlugins: <T extends { name: string; categories?: string[]; keys: number; provides?: string[]; agents?: string[] }>(viewing: T, candidates: readonly T[], limit?: number) => T[];
    }>("../apps/web/src/pages/plugins.tsx");
    const pluginBuilderMod = await loadTsx<{
      resolvePluginPublishCategories: (args: { manifestCategories?: readonly string[]; customCategories?: readonly string[] }) => {
        selected: string[];
        override?: string[];
        valid: boolean;
      };
    }>("../apps/web/src/pages/plugin-builder.tsx");
    const refreshMod = await loadTsx<{
      shouldReloadPluginStudio: (changed: { files?: string[]; truncated?: boolean }, pluginRelative: string | undefined) => boolean;
    }>("../apps/web/src/pages/project-refresh.ts");

    const galgame = { name: "galgame", categories: ["engine", "story"], keys: 0 };
    const roblox = { name: "roblox", categories: ["engine", "testing"], keys: 0 };
    const maker = { name: "taptap-maker", categories: ["publishing", "engine"], keys: 0 };
    const polypizza = { name: "polypizza", categories: ["3d", "art"], keys: 1 };
    const excalidraw = { name: "excalidraw", categories: ["design", "workflow"], keys: 0 };
    const mdReader = { name: "md-reader", categories: ["workflow"], keys: 0 };
    const elevenlabs = { name: "elevenlabs", categories: ["model", "audio"], keys: 1 };
    const hybridModel = { name: "ai-level", categories: ["model", "art", "design"], keys: 1 };
    const volcengine = { name: "volcengine", categories: ["model"], keys: 3, provides: ["image", "video", "audio"] };
    const hybridMediaModel = { name: "hybrid-media", categories: ["model", "art"], keys: 1, provides: ["video"] };
    const fal = { name: "fal", categories: ["gateway"], keys: 1, provides: ["image", "video", "audio", "3d"] };
    const openrouter = { name: "openrouter", categories: ["gateway"], keys: 1, provides: ["image", "video"] };
    const uninstalledGateway = { name: "router-x", categories: ["gateway"], keys: 1 };
    const imageGateway = { name: "img-router", categories: ["gateway", "art"], keys: 1, provides: ["image", "video"] };
    const cfWorkers = { name: "cloudflare-workers-ai", categories: [], keys: 2 };

    expect(pluginsMod.groupsOf(galgame)).toEqual(["engine", "create"]);
    expect(pluginsMod.primaryGroupOf(galgame)).toBe("engine");
    expect(pluginsMod.sectionsOf(galgame, "create")).toEqual(["story"]);
    expect(pluginsMod.groupsOf(roblox)).toEqual(["engine", "connect"]);
    expect(pluginsMod.primaryGroupOf(roblox)).toBe("engine");
    expect(pluginsMod.sectionsOf(roblox, "connect")).toEqual(["testing"]);
    expect(pluginsMod.groupsOf(maker)).toEqual(["ship", "engine"]);
    expect(pluginsMod.primaryGroupOf(maker)).toBe("ship");
    expect(pluginsMod.groupsOf(polypizza)).toEqual(["create"]);
    expect(pluginsMod.sectionsOf(polypizza, "create")).toEqual(["3d", "art"]);
    expect(pluginsMod.groupsOf(excalidraw)).toEqual(["create", "connect"]);
    expect(pluginsMod.groupsOf(elevenlabs)).toEqual(["models"]);
    expect(pluginsMod.sectionsOf(elevenlabs, "models")).toEqual(["audio"]);
    expect(pluginsMod.sectionsOf(elevenlabs, "create")).toEqual([]);
    expect(pluginsMod.groupsOf(hybridModel)).toEqual(["models", "create"]);
    expect(pluginsMod.sectionsOf(hybridModel, "models")).toEqual(["image"]);
    expect(pluginsMod.sectionsOf(hybridModel, "create")).toEqual(["design"]);
    expect(pluginsMod.groupsOf(volcengine)).toEqual(["models"]);
    expect(pluginsMod.sectionsOf(volcengine, "models")).toEqual(["image", "video", "audio"]);
    expect(pluginsMod.sectionsOf(hybridMediaModel, "models")).toEqual(["image", "video"]);
    expect(pluginsMod.sectionsOf(fal, "models")).toEqual(["gateway"]);
    expect(pluginsMod.sectionsOf(openrouter, "models")).toEqual(["gateway"]);
    expect(pluginsMod.sectionsOf(uninstalledGateway, "models")).toEqual(["gateway"]);
    expect(pluginsMod.sectionsOf(imageGateway, "models")).toEqual(["gateway", "image"]);
    expect(pluginsMod.groupsOf(cfWorkers)).toEqual(["models"]);

    expect(pluginsMod.informationCategoriesOf(galgame)).toEqual(["Game engines", "Story & text"]);
    expect(pluginsMod.informationCategoriesOf(mdReader)).toEqual(["Workflow"]);
    expect(pluginsMod.informationCategoriesOf(polypizza)).toEqual(["3D", "Art"]);
    expect(pluginsMod.informationCategoriesOf(elevenlabs)).toEqual(["AI models", "settings.providerKinds.audio"]);
    expect(pluginsMod.informationCategoriesOf(hybridMediaModel)).toEqual(["AI models", "settings.providerKinds.image", "settings.providerKinds.video"]);
    expect(pluginsMod.informationCategoriesOf(fal)).toEqual(["Model gateways", "settings.providerKinds.image", "settings.providerKinds.video", "settings.providerKinds.audio", "settings.providerKinds.3d"]);
    expect(pluginsMod.informationCategoriesOf(openrouter)).toEqual(["Model gateways", "settings.providerKinds.image", "settings.providerKinds.video"]);
    expect(pluginsMod.informationCategoriesOf(imageGateway)).toEqual(["Model gateways", "settings.providerKinds.image", "settings.providerKinds.video"]);

    expect(pluginsMod.rankRelatedPlugins(galgame, [mdReader, roblox, maker, polypizza], 3).map((each) => each.name)).toEqual(["roblox", "taptap-maker", "polypizza"]);

    expect(pluginBuilderMod.resolvePluginPublishCategories({ manifestCategories: [] })).toEqual({ selected: [], override: undefined, valid: false });
    expect(pluginBuilderMod.resolvePluginPublishCategories({ manifestCategories: ["engine", "story"] })).toEqual({
      selected: ["engine", "story"],
      override: undefined,
      valid: true,
    });
    expect(pluginBuilderMod.resolvePluginPublishCategories({ manifestCategories: ["engine", "story", "theme"] })).toEqual({
      selected: ["engine", "story"],
      override: ["engine", "story"],
      valid: true,
    });
    expect(pluginBuilderMod.resolvePluginPublishCategories({ manifestCategories: ["engine", "story", "art", "workflow"] })).toEqual({
      selected: ["engine", "story", "art"],
      override: ["engine", "story", "art"],
      valid: true,
    });
    expect(pluginBuilderMod.resolvePluginPublishCategories({ manifestCategories: [], customCategories: ["3d", "art", "workflow", "testing"] })).toEqual({
      selected: ["3d", "art", "workflow"],
      override: ["3d", "art", "workflow"],
      valid: true,
    });

    expect(refreshMod.shouldReloadPluginStudio({ files: ["plugin/pages/panel.html"] }, "plugin")).toBe(false);
    expect(refreshMod.shouldReloadPluginStudio({ files: ["plugin/omg-plugin.json"] }, "plugin")).toBe(true);
    expect(refreshMod.shouldReloadPluginStudio({ files: ["ohmygame.json"] }, "plugin")).toBe(true);
    expect(refreshMod.shouldReloadPluginStudio({ files: ["plugin"] }, "plugin")).toBe(true);
    expect(refreshMod.shouldReloadPluginStudio({ files: ["omg-plugin.json"] }, ".")).toBe(true);
    expect(refreshMod.shouldReloadPluginStudio({ truncated: true }, "plugin")).toBe(true);

    // Plugin icon framing distinguishes full-bleed tiles, inset rounded tiles, and transparent marks.
    const svgUri = (body: string) => `data:image/svg+xml;base64,${Buffer.from(body).toString("base64")}`;
    expect(classifyPluginIcon(svgUri('<svg viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#000"/></svg>'))).toBe("full");
    expect(classifyPluginIcon(svgUri('<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5" fill="#5b6cff"/></svg>'))).toBe("inset");
    expect(classifyPluginIcon(svgUri('<svg viewBox="0 0 24 24"><path d="M0 0h24v24z" fill="#478CBF"/></svg>'))).toBe("mark");
    expect(classifyPluginIcon(undefined)).toBe("mark");

    const folder = { name: "pixel-forge", version: "0.1.0", source: "/local/pixel-forge" };
    const official = { name: folder.name, id: "ohmygame/pixel-forge", version: "0.1.5" };
    expect(withOfficialAlternatives([folder], [plugin, official])).toEqual([{ ...folder, officialAlternative: official }]);
    expect(withOfficialAlternatives([folder], [plugin])).toEqual([folder]);
    for (const other of [{ ...folder, dev: true }, { ...folder, builtIn: true }, { ...folder, source: folder.name }, { ...folder, source: plugin.source }, { ...folder, source: "alice/pixel-forge" }])
      expect(withOfficialAlternatives([other], [official])).toEqual([other]);

    // Assets panel pure helpers: sort parsing & persisted choices, stable tie-breakers, source classification, and time-range filtering.
    type AssetLike = { path: string; size: number; modifiedAt: string; origin?: "generated" | "uploaded" | "source" };
    type AssetSort = "newest" | "oldest" | "largest" | "smallest" | "name";
    type AssetSource = "generated" | "imported" | "recorded" | "project";
    type AssetTimeRange = "all" | "today" | "week" | "month";
    const panels = await loadTsx<{
      ASSETS_SORT_KEY: string;
      ASSET_SORTS: readonly AssetSort[];
      parseAssetSort: (value: string | null | undefined) => AssetSort;
      assetSourceOf: (asset: Pick<AssetLike, "path" | "origin"> | string) => AssetSource;
      matchesAssetTime: (modifiedAt: string | number | undefined, range: AssetTimeRange, now?: number) => boolean;
      sortAssets: <T extends Pick<AssetLike, "path" | "size" | "modifiedAt">>(assets: readonly T[], sort: AssetSort) => T[];
    }>("../apps/web/src/pages/project-panels.tsx");
    const choices = await loadTsx<{
      keepChoice: (key: string, value: string | null) => void;
      readChoice: (key: string) => string | null;
    }>("../apps/web/src/choices.ts");

    for (const sort of panels.ASSET_SORTS) expect(panels.parseAssetSort(sort)).toBe(sort);
    expect(panels.parseAssetSort(null)).toBe("newest");
    expect(panels.parseAssetSort(undefined)).toBe("newest");
    expect(panels.parseAssetSort("bogus")).toBe("newest");
    expect(panels.ASSETS_SORT_KEY).toBe("omg.assets-sort");
    choices.keepChoice(panels.ASSETS_SORT_KEY, "largest");
    expect(panels.parseAssetSort(choices.readChoice(panels.ASSETS_SORT_KEY))).toBe("largest");
    choices.keepChoice(panels.ASSETS_SORT_KEY, null);
    expect(panels.parseAssetSort(choices.readChoice(panels.ASSETS_SORT_KEY))).toBe("newest");

    // Missing-plugins header pill pure helpers: persistent dismiss set, pill copy state, batch action selection, and project rename choice migration.
    const projectPluginsMod = await loadTsx<{
      parseDismissedPlugins: (raw: string | null | undefined) => ReadonlySet<string>;
      serializeDismissedPlugins: (names: Iterable<string>) => string | null;
      hasUndismissedPlugins: (needed: readonly { name: string }[], dismissed: ReadonlySet<string>) => boolean;
      pluginPillSummary: (needed: readonly { kind: "missing" | "disabled"; title: string }[]) => { mode: "missing" | "disabled"; count: number; singleName?: string } | undefined;
      batchActionKind: (needed: readonly { kind: "missing" | "disabled"; source?: string }[]) => "install" | "enable" | "both" | undefined;
      resolveNeededPlugins: (
        starred: readonly string[],
        installedByName: ReadonlyMap<string, { name: string; disabled?: boolean; displayName?: string; description?: string; icon?: string }>,
        availableByName: ReadonlyMap<string, { name: string; source?: string; displayName?: string; description?: string; icon?: string }>,
        marketByName: ReadonlyMap<string, { id: string; name: string; displayName?: string; description?: string; icon?: string }>,
      ) => { kind: "missing" | "disabled"; name: string; title: string; description?: string; icon?: string; source?: string }[];
    }>("../apps/web/src/pages/project-plugins-dialog.tsx");
    const choicesFull = await loadTsx<{
      PLUGIN_NOTICE_DISMISSED_PREFIX: string;
      keepChoice: (key: string, value: string | null) => void;
      readChoice: (key: string) => string | null;
    }>("../apps/web/src/choices.ts");
    const projectListMod = await loadTsx<{
      renameProjectChoices: (from: string, to: string) => void;
    }>("../apps/web/src/project-list.tsx");

    expect(projectPluginsMod.serializeDismissedPlugins([])).toBeNull();
    const serialized = projectPluginsMod.serializeDismissedPlugins(["tiled", "galgame", "tiled"]);
    expect(serialized).toBe("galgame,tiled");
    const dismissedSet = projectPluginsMod.parseDismissedPlugins(serialized);
    expect(projectPluginsMod.hasUndismissedPlugins([{ name: "galgame" }, { name: "tiled" }], dismissedSet)).toBe(false);
    // Installing one previously dismissed plugin never re-surfaces the remaining dismissed plugin, while a brand-new plugin does.
    expect(projectPluginsMod.hasUndismissedPlugins([{ name: "tiled" }], dismissedSet)).toBe(false);
    expect(projectPluginsMod.hasUndismissedPlugins([{ name: "tiled" }, { name: "blender" }], dismissedSet)).toBe(true);

    expect(projectPluginsMod.pluginPillSummary([])).toBeUndefined();
    expect(projectPluginsMod.pluginPillSummary([{ kind: "missing", title: "Galgame" }])).toEqual({ mode: "missing", count: 1, singleName: "Galgame" });
    expect(projectPluginsMod.pluginPillSummary([{ kind: "disabled", title: "Pixel Sprites" }])).toEqual({ mode: "disabled", count: 1, singleName: "Pixel Sprites" });
    expect(projectPluginsMod.pluginPillSummary([{ kind: "missing", title: "Galgame" }, { kind: "disabled", title: "Pixel Sprites" }])).toEqual({ mode: "missing", count: 2 });
    expect(projectPluginsMod.pluginPillSummary([{ kind: "disabled", title: "A" }, { kind: "disabled", title: "B" }])).toEqual({ mode: "disabled", count: 2 });

    expect(projectPluginsMod.batchActionKind([{ kind: "missing", source: "galgame" }])).toBeUndefined();
    expect(projectPluginsMod.batchActionKind([{ kind: "missing", source: "galgame" }, { kind: "missing", source: "market:ohmygame/tiled" }])).toBe("install");
    expect(projectPluginsMod.batchActionKind([{ kind: "disabled" }, { kind: "disabled" }])).toBe("enable");
    expect(projectPluginsMod.batchActionKind([{ kind: "missing", source: "galgame" }, { kind: "disabled" }])).toBe("both");
    expect(projectPluginsMod.batchActionKind([{ kind: "missing" }, { kind: "missing", source: "galgame" }])).toBeUndefined();

    expect(
      projectPluginsMod.resolveNeededPlugins(
        ["installed-ok", "disabled-one", "bundled-one", "market-one", "ghost-one"],
        new Map([
          ["installed-ok", { name: "installed-ok" }],
          ["disabled-one", { name: "disabled-one", disabled: true, displayName: "Disabled One", description: "Paused tool" }],
        ]),
        new Map([["bundled-one", { name: "bundled-one", displayName: "Galgame", description: "VN studio" }]]),
        new Map([["market-one", { id: "ohmygame/market-one", name: "market-one", displayName: "Tiled", description: "Map editor" }]]),
      ),
    ).toEqual([
      { kind: "disabled", name: "disabled-one", title: "Disabled One", description: "Paused tool", icon: undefined },
      { kind: "missing", name: "bundled-one", title: "Galgame", description: "VN studio", icon: undefined, source: "bundled-one" },
      { kind: "missing", name: "market-one", title: "Tiled", description: "Map editor", icon: undefined, source: "market:ohmygame/market-one" },
      { kind: "missing", name: "ghost-one", title: "ghost-one" },
    ]);

    const oldRoot = "/tmp/old-project";
    const newRoot = "/tmp/new-project";
    choicesFull.keepChoice(`${choicesFull.PLUGIN_NOTICE_DISMISSED_PREFIX}${oldRoot}`, "galgame");
    projectListMod.renameProjectChoices(oldRoot, newRoot);
    expect(choicesFull.readChoice(`${choicesFull.PLUGIN_NOTICE_DISMISSED_PREFIX}${oldRoot}`)).toBeNull();
    expect(choicesFull.readChoice(`${choicesFull.PLUGIN_NOTICE_DISMISSED_PREFIX}${newRoot}`)).toBe("galgame");
    choicesFull.keepChoice(`${choicesFull.PLUGIN_NOTICE_DISMISSED_PREFIX}${newRoot}`, null);

    const sameTime = "2026-12-10T12:00:00.000Z";
    const assetItems: AssetLike[] = [
      { path: "z/sprite-10.png", size: 500, modifiedAt: sameTime },
      { path: "b/hero.png", size: 500, modifiedAt: sameTime },
      { path: "a/hero.png", size: 200, modifiedAt: "2026-12-15T12:00:00.000Z" },
      { path: "m/sprite-2.png", size: 900, modifiedAt: "2026-12-01T12:00:00.000Z" },
      { path: "c/missing-date.png", size: 500, modifiedAt: "" },
    ];
    const reversedAssets = [...assetItems].reverse();
    const assetSnapshot = assetItems.map((item) => item.path);

    expect(panels.sortAssets(assetItems, "newest").map((item) => item.path)).toEqual([
      "a/hero.png",
      "b/hero.png",
      "z/sprite-10.png",
      "m/sprite-2.png",
      "c/missing-date.png",
    ]);
    expect(panels.sortAssets(reversedAssets, "newest").map((item) => item.path)).toEqual(panels.sortAssets(assetItems, "newest").map((item) => item.path));
    expect(panels.sortAssets(assetItems, "oldest").map((item) => item.path)).toEqual([
      "m/sprite-2.png",
      "b/hero.png",
      "z/sprite-10.png",
      "a/hero.png",
      "c/missing-date.png",
    ]);
    expect(panels.sortAssets(reversedAssets, "oldest").map((item) => item.path)).toEqual(panels.sortAssets(assetItems, "oldest").map((item) => item.path));
    expect(panels.sortAssets(assetItems, "largest").map((item) => item.path)).toEqual([
      "m/sprite-2.png",
      "b/hero.png",
      "c/missing-date.png",
      "z/sprite-10.png",
      "a/hero.png",
    ]);
    expect(panels.sortAssets(reversedAssets, "largest").map((item) => item.path)).toEqual(panels.sortAssets(assetItems, "largest").map((item) => item.path));
    expect(panels.sortAssets(assetItems, "smallest").map((item) => item.path)).toEqual([
      "a/hero.png",
      "b/hero.png",
      "c/missing-date.png",
      "z/sprite-10.png",
      "m/sprite-2.png",
    ]);
    expect(panels.sortAssets(reversedAssets, "smallest").map((item) => item.path)).toEqual(panels.sortAssets(assetItems, "smallest").map((item) => item.path));
    expect(panels.sortAssets(assetItems, "name").map((item) => item.path)).toEqual([
      "a/hero.png",
      "b/hero.png",
      "c/missing-date.png",
      "m/sprite-2.png",
      "z/sprite-10.png",
    ]);
    expect(panels.sortAssets(reversedAssets, "name").map((item) => item.path)).toEqual(panels.sortAssets(assetItems, "name").map((item) => item.path));
    expect(assetItems.map((item) => item.path)).toEqual(assetSnapshot);

    // Source classification: recordings take precedence even with origin="uploaded", plugin outputs default to generated unless origin="source".
    expect(panels.assetSourceOf({ path: "assets/hero.png", origin: "generated" })).toBe("generated");
    expect(panels.assetSourceOf({ path: "assets/hero.png", origin: "uploaded" })).toBe("imported");
    expect(panels.assetSourceOf({ path: "assets/hero.png", origin: "source" })).toBe("imported");
    expect(panels.assetSourceOf(".ohmygame/media/plugins/foo/out.png")).toBe("generated");
    expect(panels.assetSourceOf({ path: ".ohmygame/media/plugins/kenney/tile.png", origin: "source" })).toBe("imported");
    expect(panels.assetSourceOf({ path: ".ohmygame/media/recordings/clip.webm", origin: "uploaded" })).toBe("recorded");
    expect(panels.assetSourceOf(".ohmygame/media/codex/ship.png")).toBe("generated");
    expect(panels.assetSourceOf(".OHMYGAME/MEDIA/ohmygame/tile.png")).toBe("generated");
    expect(panels.assetSourceOf(".ohmygame/media/imported-lookalike.png")).toBe("generated");
    expect(panels.assetSourceOf(".ohmygame/media/imported/photo.png")).toBe("imported");
    expect(panels.assetSourceOf(".ohmygame\\media\\imported\\win.png")).toBe("imported");
    expect(panels.assetSourceOf(".ohmygame/media/files/clip.mp4")).toBe("imported");
    expect(panels.assetSourceOf(".ohmygame/imported/legacy.png")).toBe("imported");
    expect(panels.assetSourceOf(".ohmygame/media/recordings/run.webm")).toBe("recorded");
    expect(panels.assetSourceOf(".ohmygame/playtest/2026-12-18/1.jpg")).toBe("recorded");
    expect(panels.assetSourceOf(".ohmygame/playtests/2026-12-18/1.jpg")).toBe("recorded");
    expect(panels.assetSourceOf("assets/sprites/hero.png")).toBe("project");
    expect(panels.assetSourceOf("sprites\\boss.png")).toBe("project");
    expect(panels.assetSourceOf("hero.png")).toBe("project");

    // Time-range filtering: exact rolling boundaries for ISO strings and epoch ms, invalid timestamps excluded except "all".
    const now = Date.parse("2026-12-18T12:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    expect(panels.matchesAssetTime(now - day, "today", now)).toBe(true);
    expect(panels.matchesAssetTime(new Date(now - day).toISOString(), "today", now)).toBe(true);
    expect(panels.matchesAssetTime(now - day - 1, "today", now)).toBe(false);
    expect(panels.matchesAssetTime(now - 7 * day, "week", now)).toBe(true);
    expect(panels.matchesAssetTime(now - 7 * day - 1, "week", now)).toBe(false);
    expect(panels.matchesAssetTime(now - 30 * day, "month", now)).toBe(true);
    expect(panels.matchesAssetTime(now - 30 * day - 1, "month", now)).toBe(false);
    expect(panels.matchesAssetTime(0, "all", now)).toBe(true);
    expect(panels.matchesAssetTime(undefined, "all", now)).toBe(true);
    expect(panels.matchesAssetTime("", "today", now)).toBe(false);
    expect(panels.matchesAssetTime("not-a-date", "week", now)).toBe(false);
    expect(panels.matchesAssetTime(Number.NaN, "month", now)).toBe(false);

    // @-mention filtering: project scope hides unstarred skill-only plugins, media-only, UI-only, and disabled plugins,
    // resolves local Skill covers via `/v1/skill-cover` for both global and project Skills, searches localized titles
    // across locales, and shares one canonical mention scanner/query parser with the engine.
    const { allWords, wordValues } = await loadTsx<{
      allWords: (value: string | Record<string, string> | undefined) => string;
      wordValues: (value: string | Record<string, string> | undefined) => string[];
    }>("../apps/web/src/i18n.ts");
    expect(wordValues(undefined)).toEqual([]);
    expect(wordValues("Solo")).toEqual(["Solo"]);
    expect(wordValues({ en: "Pixel Art", "zh-CN": "像素美术", "zh-TW": "像素美术", empty: "" })).toEqual(["Pixel Art", "像素美术"]);
    expect(allWords({ en: "Pixel Art", "zh-CN": "像素美术" })).toBe("Pixel Art 像素美术");

    const { fetchMentions } = await loadTsx<{
      fetchMentions: (client: { run: (name: string) => Promise<{ data: unknown }> }) => Promise<{
        kind: string;
        name: string;
        displayName?: string | Record<string, string>;
        cover?: string;
        starred?: boolean;
      }[]>;
    }>("../apps/web/src/pages/chat.tsx");
    const { isComposerMenuOpen, mentionMenuRows, renderMentions } = await loadTsx<{
      isComposerMenuOpen: (state: {
        suppress?: boolean;
        triggerKey?: string;
        closedTrigger?: string;
        query: string;
        loading: boolean;
        rowCount: number;
      }) => boolean;
      mentionMenuRows: (
        mentions: { kind: string; name: string; displayName?: string | Record<string, string>; cover?: string; starred?: boolean }[],
        query: string,
        onPick: (name: string) => void,
      ) => { key: string; label: string; pick: () => void }[];
      renderMentions: (
        text: string,
        mentions: { kind: string; name: string; displayName?: string | Record<string, string> }[],
        as: "mirror" | "message",
      ) => unknown;
    }>("../apps/web/src/pages/chat-composer.tsx");
    const fakeClient = {
      run: async (name: string) => ({
        data:
          name === "plugin_list"
            ? {
                plugins: [
                  { name: "skill-kit", hasCommands: false, skills: ["level-design"] },
                  { name: "starred-kit", starred: true, hasCommands: false, skills: ["shader"] },
                  { name: "cli-tool", displayName: { en: "TapTap Developer", "zh-CN": "TapTap 开发者" }, hasCommands: true },
                  { name: "media-only", provides: ["image"], hasCommands: false, skills: ["prompting"] },
                  { name: "ui-only", hasCommands: false, skills: [] },
                  { name: "off-tool", disabled: true, hasCommands: true },
                ],
              }
            : {
                project: "/games/demo",
                skills: [
                  { name: "pixel", description: "Pixel art", displayName: { en: "Pixel Art", "zh-CN": "像素美术" }, scope: "global", cover: "cover.png", coverVersion: "123-45", on: true },
                  { name: "waves", description: "Wave pacing", scope: "project", cover: "cover.webp", coverVersion: "678-90", on: true },
                  { name: "plain", description: "Plain skill", scope: "global", on: true },
                  { name: "incremental-game", description: "Active incrementals", displayName: { en: "Indie Incremental Game", "zh-CN": "独立增量游戏设计" }, scope: "global", on: false, off: "on-demand" },
                ],
              },
      }),
    };
    const projectMentions = await fetchMentions(fakeClient);
    expect(mentionMenuRows(projectMentions, "", () => {}).map((row) => row.key)).toEqual([
      "plugin:starred-kit",
      "plugin:cli-tool",
      "skill:pixel",
      "skill:waves",
      "skill:plain",
      "skill:incremental-game",
    ]);
    expect(projectMentions.find((m) => m.name === "pixel")?.cover).toBe("/v1/skill-cover?name=pixel&scope=global&v=123-45");
    expect(projectMentions.find((m) => m.name === "waves")?.cover).toBe("/v1/skill-cover?name=waves&scope=project&root=%2Fgames%2Fdemo&v=678-90");
    expect(projectMentions.find((m) => m.name === "plain")?.cover).toBeUndefined();
    const { skillCoverUrl } = await loadTsx<{
      skillCoverUrl: (skill: { name: string; scope?: string; cover?: string; coverVersion?: string }, root?: string) => string | undefined;
    }>("../apps/web/src/engine.ts");
    expect(skillCoverUrl({ name: "waves", scope: "project", cover: "cover.webp", coverVersion: "678-90" })).toBeUndefined();

    // Cross-locale search matches localized titles (and ranks prefix matches ahead of substring matches) while picking the canonical slug.
    let pickedMention = "";
    const zhRows = mentionMenuRows(projectMentions, "独立增量", (name) => {
      pickedMention = name;
    });
    expect(zhRows.map((row) => row.key)).toEqual(["skill:incremental-game"]);
    zhRows[0]!.pick();
    expect(pickedMention).toBe("incremental-game");
    expect(mentionMenuRows(projectMentions, "像素", () => {}).map((row) => row.key)).toEqual(["skill:pixel"]);
    expect(mentionMenuRows(projectMentions, "indie", () => {}).map((row) => row.key)).toEqual(["skill:incremental-game"]);
    expect(mentionMenuRows(projectMentions, "开发者", () => {}).map((row) => row.key)).toEqual(["plugin:cli-tool"]);
    expect(
      mentionMenuRows(
        [
          { kind: "skill", name: "sub-match", displayName: { en: "Sub", "zh-CN": "核心设计指南" }, starred: true },
          { kind: "skill", name: "prefix-match", displayName: { en: "Prefix", "zh-CN": "设计系统" } },
        ],
        "设计",
        () => {},
      ).map((row) => row.key),
    ).toEqual(["skill:prefix-match", "skill:sub-match"]);

    // Shared `mentionQueryAt` supports Unicode queries, CJK-adjacent & bracketed `@`, surrogate pairs,
    // closes on prose punctuation/paths/emails/double `@`, and stays inactive inside code or quote lines.
    expect(mentionQueryAt("@", 1)).toEqual({ from: 0, query: "" });
    expect(mentionQueryAt("@独立增量", 5)).toEqual({ from: 0, query: "独立增量" });
    expect(mentionQueryAt("@日本語", 4)).toEqual({ from: 0, query: "日本語" });
    expect(mentionQueryAt("@한국어", 4)).toEqual({ from: 0, query: "한국어" });
    expect(mentionQueryAt("@café", 5)).toEqual({ from: 0, query: "café" });
    expect(mentionQueryAt("请用 @独立", 6)).toEqual({ from: 3, query: "独立" });
    expect(mentionQueryAt("请用@独立", 5)).toEqual({ from: 2, query: "独立" });
    expect(mentionQueryAt("请用@独立 做一个游戏", 5)).toEqual({ from: 2, query: "独立" });
    expect(mentionQueryAt("（@独立", 4)).toEqual({ from: 1, query: "独立" });
    expect(mentionQueryAt("(@独立", 4)).toEqual({ from: 1, query: "独立" });
    expect(mentionQueryAt("😀 @独立", 6)).toEqual({ from: 3, query: "独立" });
    expect(mentionQueryAt("请用@incremental-game ", 20)).toBeUndefined();
    expect(mentionQueryAt("请安装@types/react，然后帮我写游戏", 23)).toBeUndefined();
    expect(mentionQueryAt("联系@张三，帮我写代码", 11)).toBeUndefined();
    expect(mentionQueryAt("@pixel.", 7)).toBeUndefined();
    expect(mentionQueryAt("@独立。", 4)).toBeUndefined();
    expect(mentionQueryAt("user@example", 12)).toBeUndefined();
    expect(mentionQueryAt("docs@kit", 8)).toBeUndefined();
    expect(mentionQueryAt("work@kit", 8)).toBeUndefined();
    expect(mentionQueryAt("josé@kit", 8)).toBeUndefined();
    expect(mentionQueryAt("foo@独立", 6)).toBeUndefined();
    expect(mentionQueryAt("@foo@bar", 8)).toBeUndefined();
    expect(mentionQueryAt("@@bar", 5)).toBeUndefined();
    expect(mentionQueryAt("```js\n@kit", 10)).toBeUndefined();
    expect(mentionQueryAt("use `@kit", 9)).toBeUndefined();
    expect(mentionQueryAt("> @kit", 6)).toBeUndefined();
    expect(mentionQueryAt("use `code` and @kit", 19)).toEqual({ from: 15, query: "kit" });
    expect(mentionQueryAt("> quote\n@kit", 12)).toEqual({ from: 8, query: "kit" });

    // Shared `findMentions` aligns engine and web highlighting across CJK, emails (including `s`/`k` endings & accented),
    // scoped packages, domains, multiline fences, inline code without gluing, and quote lines.
    expect(findMentions("帮我用@incremental-game和（@pixel）及(@waves).").map((span) => span.name)).toEqual([
      "incremental-game",
      "pixel",
      "waves",
    ]);
    expect(
      findMentions(
        "docs@kit.com work@kit.io ops@ohmygame.ai feedback@ohmygame.ai josé@kit.com café@kit привет@kit @Kit " +
          "请安装@ohmygame/game-sdk 帮我用@kit/foo 帮我用@kit.com @kit@pixel @@kit " +
          "用`code`@kit @ki`x`t\n> @kit\n```js\nconst a = 1;\n// @kit\n```",
      ),
    ).toEqual([]);
    expect(findMentions("```js\n// @kit\n```\n@pixel").map((span) => span.name)).toEqual(["pixel"]);

    // Composer menu auto-hides unmatched non-empty inline `@` queries (so prose like `请用@kit-maps做地图` never traps
    // the user), stays dismissed per trigger after Esc, keeps `/` empty-state visible, and reopens on a new trigger.
    expect(isComposerMenuOpen({ triggerKey: "@:0", query: "", loading: false, rowCount: 0 })).toBe(true);
    expect(isComposerMenuOpen({ triggerKey: "@:0", query: "独立", loading: true, rowCount: 0 })).toBe(true);
    expect(isComposerMenuOpen({ triggerKey: "@:2", query: "独立", loading: false, rowCount: 1 })).toBe(true);
    expect(isComposerMenuOpen({ triggerKey: "@:2", query: "kit-maps做地图", loading: false, rowCount: 0 })).toBe(false);
    expect(isComposerMenuOpen({ triggerKey: "@:2", closedTrigger: "@:2", query: "kit", loading: false, rowCount: 1 })).toBe(false);
    expect(isComposerMenuOpen({ triggerKey: "@:9", closedTrigger: "@:2", query: "kit", loading: false, rowCount: 1 })).toBe(true);
    expect(isComposerMenuOpen({ triggerKey: "/", query: "unknown", loading: false, rowCount: 0 })).toBe(true);

    // Mention highlighting recognizes CJK-adjacent `@slug` while ignoring emails, scoped packages, and multiline code fences.
    const renderedMentions = renderMentions(
      "帮我用@incremental-game和docs@pixel.com及josé@pixel.com和@pixel/sub\n```js\n// @pixel\n```",
      projectMentions,
      "message",
    );
    expect(Array.isArray(renderedMentions)).toBe(true);
    expect((renderedMentions as unknown[]).length).toBe(3);
    expect((renderedMentions as unknown[])[0]).toBe("帮我用");
    expect(((renderedMentions as { props?: { children?: string } }[])[1])?.props?.children).toBe("@incremental-game");
    expect((renderedMentions as unknown[])[2]).toBe("和docs@pixel.com及josé@pixel.com和@pixel/sub\n```js\n// @pixel\n```");

    // Video poster helpers: reject all-transparent frames, flag uniform fade-ins, preserve small alpha sprites,
    // choose multi-point poster timestamps, prioritize foreground playback, tear down decoders, inspect image headers,
    // compute resize options & distinct size cache keys, and format durations cleanly.
    const {
      beginForegroundVideo,
      classifyFramePixels,
      imageBitmapResizeOptions,
      inspectImageHeader,
      releaseVideo,
      thumbCacheKey,
      videoPosterTimestamps,
      waitForegroundVideoIdle,
    } = await loadTsx<{
      beginForegroundVideo: () => () => void;
      classifyFramePixels: (data: Uint8ClampedArray, width: number, height: number) => { kind: "transparent" | "uniform" | "content"; hasAlpha: boolean };
      imageBitmapResizeOptions: (header: { width?: number; height?: number }, maxDim: number) => { resizeWidth?: number; resizeHeight?: number; resizeQuality?: string } | undefined;
      inspectImageHeader: (blob: Blob) => Promise<{ width?: number; height?: number; animated?: boolean; hasAlpha?: boolean }>;
      releaseVideo: (video: HTMLVideoElement | null) => void;
      thumbCacheKey: (absolute: string, maxDim: number) => string;
      videoPosterTimestamps: (duration: number) => number[];
      waitForegroundVideoIdle: (signal?: AbortSignal) => Promise<void>;
    }>("../apps/web/src/media-thumbnails.ts");
    const { formatDuration } = await import("../apps/web/src/format.ts");

    // Image header alpha/dimension sniffing & aspect-preserving resize options.
    const makeTestPngBlob = (width: number, height: number, colorType: number, extraChunk?: { type: string; bytes: number }): Blob => {
      const chunks: Uint8Array[] = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
      const pushChunk = (type: string, body: Uint8Array) => {
        const out = new Uint8Array(12 + body.length);
        const view = new DataView(out.buffer);
        view.setUint32(0, body.length);
        for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
        out.set(body, 8);
        chunks.push(out);
      };
      const ihdr = new Uint8Array(13);
      const ihdrView = new DataView(ihdr.buffer);
      ihdrView.setUint32(0, width);
      ihdrView.setUint32(4, height);
      ihdr[8] = 8;
      ihdr[9] = colorType;
      pushChunk("IHDR", ihdr);
      if (extraChunk) pushChunk(extraChunk.type, new Uint8Array(extraChunk.bytes));
      pushChunk("IDAT", new Uint8Array(4));
      return new Blob([Buffer.concat(chunks)], { type: "image/png" });
    };
    expect(await inspectImageHeader(makeTestPngBlob(2048, 1024, 2))).toEqual({ width: 2048, height: 1024, animated: false, hasAlpha: false });
    expect(await inspectImageHeader(makeTestPngBlob(1024, 2048, 6))).toEqual({ width: 1024, height: 2048, animated: false, hasAlpha: true });
    expect(await inspectImageHeader(makeTestPngBlob(512, 512, 2, { type: "tRNS", bytes: 4 }))).toEqual({ width: 512, height: 512, animated: false, hasAlpha: true });
    expect(await inspectImageHeader(makeTestPngBlob(512, 512, 6, { type: "acTL", bytes: 4 }))).toEqual({ width: 512, height: 512, animated: true, hasAlpha: true });
    // Large pre-IDAT metadata exceeding the 64 KiB header slice must leave `hasAlpha` undefined (never falsely opaque).
    expect(await inspectImageHeader(makeTestPngBlob(512, 512, 3, { type: "iCCP", bytes: 70_000 }))).toEqual({ width: 512, height: 512, animated: false });
    expect(imageBitmapResizeOptions({ width: 2048, height: 1024 }, 640)).toEqual({ resizeWidth: 640, resizeQuality: "medium" });
    expect(imageBitmapResizeOptions({ width: 1024, height: 2048 }, 640)).toEqual({ resizeHeight: 640, resizeQuality: "medium" });
    expect(imageBitmapResizeOptions({ width: 512, height: 512 }, 640)).toBeUndefined();
    expect(thumbCacheKey("http://127.0.0.1/v1/files?path=a.png&v=1", 320)).toBe("http://127.0.0.1/v1/files?path=a.png&v=1");
    expect(thumbCacheKey("http://127.0.0.1/v1/files?path=a.png&v=1", 640)).toBe("http://127.0.0.1/v1/files?path=a.png&v=1&__omg_thumb=640");

    // Foreground video gate defers waiters until all foreground holders release, and honors AbortSignal immediately.
    await expect(waitForegroundVideoIdle()).resolves.toBeUndefined();
    const releaseA = beginForegroundVideo();
    const releaseB = beginForegroundVideo();
    let resumed = false;
    const waiting = waitForegroundVideoIdle().then(() => {
      resumed = true;
    });
    const abortCtrl = new AbortController();
    const abortedWait = waitForegroundVideoIdle(abortCtrl.signal);
    abortCtrl.abort();
    await expect(abortedWait).rejects.toThrow("Aborted");
    await Promise.resolve();
    expect(resumed).toBe(false);
    releaseA();
    releaseA(); // idempotent double release must not drop ref-count below B
    await Promise.resolve();
    expect(resumed).toBe(false);
    releaseB();
    await waiting;
    expect(resumed).toBe(true);

    // releaseVideo pauses, strips src, and reloads once when loaded; skips load() when already cleared.
    const calls: string[] = [];
    let hasSrc = true;
    const fakeVideo = {
      pause: () => calls.push("pause"),
      hasAttribute: (name: string) => name === "src" && hasSrc,
      get currentSrc() {
        return hasSrc ? "/v1/files?path=clip.mp4" : "";
      },
      removeAttribute: (name: string) => {
        if (name === "src") hasSrc = false;
        calls.push(`remove:${name}`);
      },
      load: () => calls.push("load"),
    } as unknown as HTMLVideoElement;
    releaseVideo(fakeVideo);
    releaseVideo(fakeVideo);
    expect(calls).toEqual(["pause", "remove:src", "load", "pause"]);

    const w = 32;
    const h = 32;
    const transparent = new Uint8ClampedArray(w * h * 4);
    expect(classifyFramePixels(transparent, w, h)).toEqual({ kind: "transparent", hasAlpha: false });

    const flatBlack = new Uint8ClampedArray(w * h * 4);
    for (let i = 3; i < flatBlack.length; i += 4) flatBlack[i] = 255;
    expect(classifyFramePixels(flatBlack, w, h)).toEqual({ kind: "uniform", hasAlpha: false });

    const flatGray = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < flatGray.length; i += 4) {
      flatGray[i] = 240;
      flatGray[i + 1] = 240;
      flatGray[i + 2] = 240;
      flatGray[i + 3] = 255;
    }
    expect(classifyFramePixels(flatGray, w, h)).toEqual({ kind: "uniform", hasAlpha: false });

    const tinySprite = new Uint8ClampedArray(w * h * 4);
    tinySprite[0] = 220;
    tinySprite[1] = 40;
    tinySprite[2] = 60;
    tinySprite[3] = 255;
    expect(classifyFramePixels(tinySprite, w, h)).toEqual({ kind: "content", hasAlpha: true });

    const gradient = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const at = (y * w + x) * 4;
        gradient[at] = x * 8;
        gradient[at + 1] = y * 8;
        gradient[at + 2] = 128;
        gradient[at + 3] = 255;
      }
    }
    expect(classifyFramePixels(gradient, w, h)).toEqual({ kind: "content", hasAlpha: false });

    expect(videoPosterTimestamps(Number.NaN)).toEqual([0]);
    expect(videoPosterTimestamps(Number.POSITIVE_INFINITY)).toEqual([0]);
    expect(videoPosterTimestamps(0)).toEqual([0]);
    expect(videoPosterTimestamps(0.2)).toEqual([0.05]);
    expect(videoPosterTimestamps(2)).toEqual([0.3, 0.7]);
    expect(videoPosterTimestamps(12)).toEqual([0.5, 1.5]);

    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(8.4)).toBe("0:08");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(3661)).toBe("1:01:01");
    expect(formatDuration(Number.NaN)).toBe("0:00");

    // Composer send vs send-now shortcuts: Alt/Option+Enter sends immediately in both Enter and Mod+Enter modes
    // while ignoring Shift, Meta, Ctrl (AltGr), and IME composition.
    type ComposerKeyEvent = { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing?: boolean; keyCode?: number };
    const { IS_MAC, sendNowShortcut, sendsMessage, sendsNow, setSendKey } = await loadTsx<{
      IS_MAC: boolean;
      sendNowShortcut: () => string;
      sendsMessage: (event: ComposerKeyEvent) => boolean;
      sendsNow: (event: ComposerKeyEvent) => boolean;
      setSendKey: (value: "enter" | "mod-enter") => void;
    }>("../apps/web/src/preferences.ts");
    const keyEvent = (overrides: Partial<ComposerKeyEvent> = {}): ComposerKeyEvent => ({
      key: "Enter",
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      ...overrides,
    });
    expect(sendNowShortcut()).toBe(IS_MAC ? "⌥↵" : "Alt+↵");
    expect(sendsNow(keyEvent({ altKey: true }))).toBe(true);
    expect(sendsNow(keyEvent())).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true, shiftKey: true }))).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true, ctrlKey: true }))).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true, metaKey: true }))).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true, isComposing: true }))).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true, keyCode: 229 }))).toBe(false);
    setSendKey("enter");
    expect(sendsMessage(keyEvent())).toBe(true);
    expect(sendsMessage(keyEvent({ altKey: true }))).toBe(false);
    setSendKey("mod-enter");
    expect(sendsMessage(keyEvent())).toBe(false);
    expect(sendsMessage(keyEvent(IS_MAC ? { metaKey: true } : { ctrlKey: true }))).toBe(true);
    expect(sendsMessage(keyEvent({ altKey: true }))).toBe(false);
    expect(sendsNow(keyEvent({ altKey: true }))).toBe(true);
    setSendKey("enter");

    // Canvas timeline steps: canvas_boards maps to localized canvasEdit and failed canvas_gen reports failure instead of success.
    const prevDoc = (globalThis as { document?: Record<string, unknown> }).document;
    vi.stubGlobal("document", { ...prevDoc, documentElement: { lang: "en" } });
    const i18n = await loadTsx<{ setLanguage: (lang: string) => Promise<void> }>("../apps/web/src/i18n.ts");
    await i18n.setLanguage("en");
    const { stepLine } = await loadTsx<{ stepLine: (tool: ChatItem & { kind: "tool" }) => { label: string } }>("../apps/web/src/pages/steps.ts");
    expect(
      stepLine({
        id: "t-boards-mcp",
        at: "2026-12-19T00:00:00Z",
        kind: "tool",
        title: "Used OhMyGame: canvas_boards",
        status: "done",
        step: { action: "mcp", server: "ohmygame", name: "canvas_boards" },
      }).label,
    ).toBe("Edited the canvas");
    expect(
      stepLine({
        id: "t-boards-cli",
        at: "2026-12-19T00:00:00Z",
        kind: "tool",
        title: "Ran omg canvas boards --rename Main",
        status: "done",
        step: { action: "command", target: "omg canvas boards --rename Main" },
      }).label,
    ).toBe("Edited the canvas");
    expect(
      stepLine({
        id: "t-canvas-gen-fail",
        at: "2026-12-19T00:00:00Z",
        kind: "tool",
        title: "Used OhMyGame: canvas_gen",
        status: "failed",
        step: { action: "mcp", server: "ohmygame", name: "canvas_gen" },
      }).label,
    ).toBe("Canvas generation failed");
    // Historical browser CLI steps keep safe localized titles without leaking raw command arguments.
    const legacyBrowserLabel = stepLine({
      id: "t-legacy-browser-cli",
      at: "2026-12-20T00:00:00Z",
      kind: "tool",
      title: "Ran command",
      status: "done",
      step: shellStep("omg browser act type e2 --text SECRET_VALUE"),
    }).label;
    expect(legacyBrowserLabel).not.toContain("SECRET_VALUE");
    expect(legacyBrowserLabel).toBe("Interacted with the browser page");

    // Agent-switch items sit between turns as their own divider instead of merging into the previous turn's entries
    // (which would otherwise break splitTurn and collapse the previous turn's final reply into work-activity).
    const { chatTurns, splitTurn } = await loadTsx<{
      chatTurns: (items: Record<string, unknown>[], folded: Set<string>) => Array<{ user?: { id: string }; switched?: { id: string; agent: string; from: string }; rewound?: { id: string }; entries: unknown[] }>;
      splitTurn: (entries: unknown[]) => { work: unknown[]; final: unknown[]; footer: unknown[] };
    }>("../apps/web/src/pages/chat-thread.tsx");
    const switchAt = "2026-12-19T10:00:00.000Z";
    const switchedTurns = chatTurns(
      [
        { id: "1", at: switchAt, kind: "user", text: "first" },
        { id: "2", at: switchAt, kind: "tool", title: "Read game.js", status: "done" },
        { id: "3", at: switchAt, kind: "agent", text: "Done first." },
        { id: "4", at: switchAt, kind: "usage", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } },
        { id: "5", at: switchAt, kind: "switched", agent: "codex", from: "claude" },
        { id: "6", at: switchAt, kind: "user", text: "second" },
        { id: "7", at: switchAt, kind: "agent", text: "Done second." },
      ],
      new Set(),
    );
    expect(switchedTurns).toHaveLength(3);
    expect(switchedTurns[0]?.user?.id).toBe("1");
    expect(switchedTurns[1]?.switched).toMatchObject({ id: "5", agent: "codex", from: "claude" });
    expect(switchedTurns[2]?.user?.id).toBe("6");
    const firstParts = splitTurn(switchedTurns[0]!.entries);
    expect(firstParts.work).toHaveLength(1);
    expect(firstParts.final).toHaveLength(1);
    expect(firstParts.footer).toHaveLength(1);

    // Historical whitespace-only agent records never become a fake final response (or orphan Copy/Branch controls),
    // while real replies keep their trailing whitespace intact.
    const blankEndedTurns = chatTurns(
      [
        { id: "1", at: switchAt, kind: "user", text: "analyze" },
        { id: "2", at: switchAt, kind: "tool", title: "Read catalog.mjs", status: "done" },
        { id: "3", at: switchAt, kind: "agent", text: "\n\n\n" },
        { id: "4", at: switchAt, kind: "usage", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } },
        { id: "5", at: switchAt, kind: "user", text: "next" },
        { id: "6", at: switchAt, kind: "agent", text: "Done.\n\n" },
        { id: "7", at: switchAt, kind: "agent", text: "   \n" },
      ],
      new Set(),
    );
    const blankParts = splitTurn(blankEndedTurns[0]!.entries);
    expect(blankParts.work).toHaveLength(1);
    expect(blankParts.final).toEqual([]);
    expect(blankParts.footer).toHaveLength(1);
    const realParts = splitTurn(blankEndedTurns[1]!.entries);
    expect(realParts.final).toMatchObject([{ id: "6", text: "Done.\n\n" }]);

    // Consecutive switch dividers separated only by an empty failed retry (no assistant reply) collapse to the latest switch.
    const collapsedTurns = chatTurns(
      [
        { id: "1", at: switchAt, kind: "user", text: "first" },
        { id: "2", at: switchAt, kind: "agent", text: "Done first." },
        { id: "3", at: switchAt, kind: "switched", agent: "antigravity", from: "claude" },
        { id: "4", at: switchAt, kind: "user", text: "second" },
        { id: "5", at: switchAt, kind: "note", about: "error", text: "Invalid image" },
        { id: "6", at: switchAt, kind: "rewound", from: "4", edited: false },
        { id: "7", at: switchAt, kind: "switched", agent: "codex", from: "antigravity" },
        { id: "8", at: switchAt, kind: "user", text: "second" },
        { id: "9", at: switchAt, kind: "agent", text: "Fixed." },
      ],
      new Set(["4", "5"]),
    );
    expect(collapsedTurns.filter((turn) => turn.switched).map((turn) => turn.switched?.id)).toEqual(["7"]);

    // 3D frame scheduler: synchronous re-entrant wake() inside onFrame (e.g. OrbitControls "change") must never
    // double-schedule rAF callbacks; delta clamps at 0.1s; pause and dispose cancel pending frames.
    const { computeModelStats, createFrameScheduler, disposeModel, frameModel, parseModel } = await loadTsx<{
      createFrameScheduler: (options: {
        onFrame(deltaSeconds: number): boolean;
        requestFrame?: (cb: (now: number) => void) => number;
        cancelFrame?: (id: number) => void;
        now?: () => number;
      }) => { wake(): void; setPaused(paused: boolean): void; dispose(): void };
      disposeModel: (model: unknown) => void;
      parseModel: (bytes: ArrayBuffer, folder: string, resolve: (relative: string) => string) => Promise<{
        scene: {
          traverse(fn: (obj: { isMesh?: boolean; geometry?: { attributes?: { position?: { count: number } }; index?: { array: ArrayLike<number> } } }) => void): void;
        };
        animations: { name: string; duration: number }[];
      }>;
      computeModelStats: (model: unknown, clips: readonly { name: string; duration: number }[]) => {
        triangles: number;
        vertices: number;
        meshes: number;
        clips: { index: number; name: string; duration: number }[];
      };
      frameModel: (model: unknown, aspect?: number) => {
        fov: number;
        near: number;
        far: number;
        radius: number;
        distance: number;
        target: { x: number; y: number; z: number };
        position: { x: number; y: number; z: number };
      };
    }>("../apps/web/src/pages/model-scene.ts");
    let nextRafId = 1;
    let clockMs = 1000;
    const pendingRafs = new Map<number, (now: number) => void>();
    const deltas: number[] = [];
    let keepRunning = true;
    const scheduler = createFrameScheduler({
      onFrame(delta) {
        deltas.push(delta);
        // Simulate OrbitControls.update() synchronously firing "change" -> wake() while returning true.
        scheduler.wake();
        scheduler.wake();
        return keepRunning;
      },
      requestFrame(cb) {
        const id = nextRafId++;
        pendingRafs.set(id, cb);
        return id;
      },
      cancelFrame(id) {
        pendingRafs.delete(id);
      },
      now: () => clockMs,
    });
    scheduler.wake();
    expect(pendingRafs.size).toBe(1);
    for (let tick = 0; tick < 10; tick++) {
      clockMs += 16;
      const batch = [...pendingRafs.entries()];
      pendingRafs.clear();
      for (const [, cb] of batch) cb(clockMs);
      expect(pendingRafs.size).toBe(1);
    }
    expect(deltas).toHaveLength(10);
    expect(deltas[0]).toBeCloseTo(0.016, 4);
    // Long stall clamps delta to 0.1s.
    clockMs += 500;
    const [stalledId, stalledCb] = [...pendingRafs.entries()][0]!;
    pendingRafs.delete(stalledId);
    stalledCb(clockMs);
    expect(deltas.at(-1)).toBe(0.1);
    // Pause cancels pending rAF and ignores wake() until resumed.
    scheduler.setPaused(true);
    expect(pendingRafs.size).toBe(0);
    scheduler.wake();
    expect(pendingRafs.size).toBe(0);
    // Resume schedules one frame; returning false stops the loop.
    keepRunning = false;
    scheduler.setPaused(false);
    expect(pendingRafs.size).toBe(1);
    clockMs += 16;
    const [, finalCb] = [...pendingRafs.entries()][0]!;
    pendingRafs.clear();
    finalCb(clockMs);
    expect(pendingRafs.size).toBe(0);
    scheduler.dispose();
    scheduler.wake();
    expect(pendingRafs.size).toBe(0);

    // 3D model parser decodes EXT_meshopt_compression GLB buffers (e.g. gltfpack / Tripo Studio exports).
    const meshoptPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const meshoptIndices = new Uint8Array(18); // meshopt TRIANGLES v1: 0xe1 header, 0xf0 fresh triangle [0,1,2], 16-byte tail
    meshoptIndices[0] = 0xe1;
    meshoptIndices[1] = 0xf0;
    const binLen = (meshoptPositions.byteLength + meshoptIndices.byteLength + 3) & ~3;
    const binChunk = new Uint8Array(binLen);
    binChunk.set(new Uint8Array(meshoptPositions.buffer), 0);
    binChunk.set(meshoptIndices, meshoptPositions.byteLength);
    const gltfJson = Buffer.from(
      JSON.stringify({
        asset: { version: "2.0" },
        extensionsUsed: ["EXT_meshopt_compression"],
        extensionsRequired: ["EXT_meshopt_compression"],
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        buffers: [{ byteLength: binLen }, { byteLength: 6, extensions: { EXT_meshopt_compression: { fallback: true } } }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: meshoptPositions.byteLength },
          {
            buffer: 1,
            byteOffset: 0,
            byteLength: 6,
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteOffset: meshoptPositions.byteLength,
                byteLength: meshoptIndices.byteLength,
                byteStride: 2,
                count: 3,
                mode: "TRIANGLES",
              },
            },
          },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ],
      }),
    );
    const jsonPad = (gltfJson.byteLength + 3) & ~3;
    const glb = new ArrayBuffer(12 + 8 + jsonPad + 8 + binLen);
    const glbView = new DataView(glb);
    const glbBytes = new Uint8Array(glb);
    glbView.setUint32(0, 0x46546c67, true); // "glTF"
    glbView.setUint32(4, 2, true);
    glbView.setUint32(8, glb.byteLength, true);
    glbView.setUint32(12, jsonPad, true);
    glbView.setUint32(16, 0x4e4f534a, true); // "JSON"
    glbBytes.set(gltfJson, 20);
    glbBytes.fill(0x20, 20 + gltfJson.byteLength, 20 + jsonPad);
    const binHeader = 20 + jsonPad;
    glbView.setUint32(binHeader, binLen, true);
    glbView.setUint32(binHeader + 4, 0x004e4942, true); // "BIN\0"
    glbBytes.set(binChunk, binHeader + 8);
    const parsedMeshopt = await parseModel(glb, "", (relative) => relative);
    const decodedMeshes: { vertices: number; indices: number[] }[] = [];
    parsedMeshopt.scene.traverse((obj) => {
      if (obj.isMesh) {
        decodedMeshes.push({
          vertices: obj.geometry?.attributes?.position?.count ?? 0,
          indices: obj.geometry?.index ? Array.from(obj.geometry.index.array) : [],
        });
      }
    });
    expect(decodedMeshes).toEqual([{ vertices: 3, indices: [0, 1, 2] }]);
    expect(computeModelStats(parsedMeshopt.scene, [{ name: "", duration: 2.5 }, { name: "Walk", duration: 1.2 }])).toEqual({
      triangles: 1,
      vertices: 3,
      meshes: 1,
      clips: [
        { index: 0, name: "", duration: 2.5 },
        { index: 1, name: "Walk", duration: 1.2 },
      ],
    });
    // Framing handles empty scenes without NaN/Infinity and pulls back on narrow portrait aspects.
    const squareFrame = frameModel(parsedMeshopt.scene, 1);
    const narrowFrame = frameModel(parsedMeshopt.scene, 0.5);
    expect(Number.isFinite(squareFrame.position.x)).toBe(true);
    expect(Number.isFinite(squareFrame.position.y)).toBe(true);
    expect(Number.isFinite(squareFrame.position.z)).toBe(true);
    expect(narrowFrame.distance).toBeGreaterThan(squareFrame.distance);
    const emptyScene = {
      position: { set: () => {} },
      updateMatrixWorld: () => {},
      updateWorldMatrix: () => {},
      children: [],
    };
    const emptyFrame = frameModel(emptyScene, 1);
    expect(emptyFrame.radius).toBe(1);
    expect(Number.isFinite(emptyFrame.position.x)).toBe(true);
    expect(Number.isFinite(emptyFrame.position.y)).toBe(true);
    expect(Number.isFinite(emptyFrame.position.z)).toBe(true);

    // disposeModel disposes geometries/materials/textures and closes each unique ImageBitmap once (avoiding GLTFLoader RAM leaks).
    let bitmapACloses = 0;
    let bitmapBCloses = 0;
    let texDisposes = 0;
    let matDisposes = 0;
    let geoDisposes = 0;
    const sharedBitmapA = { close: () => (bitmapACloses += 1) };
    const uniqueBitmapB = { close: () => (bitmapBCloses += 1) };
    const tex1 = { isTexture: true, image: sharedBitmapA, source: { data: sharedBitmapA }, dispose: () => (texDisposes += 1) };
    const tex1Clone = { isTexture: true, image: sharedBitmapA, source: { data: sharedBitmapA }, dispose: () => (texDisposes += 1) };
    const tex2 = { isTexture: true, source: { data: uniqueBitmapB }, dispose: () => (texDisposes += 1) };
    const fakeModel = {
      traverse(fn: (node: unknown) => void) {
        fn({
          geometry: { dispose: () => (geoDisposes += 1) },
          material: [
            { map: tex1, normalMap: tex2, dispose: () => (matDisposes += 1) },
            { map: tex1Clone, dispose: () => (matDisposes += 1) },
          ],
        });
      },
    };
    disposeModel(fakeModel);
    expect({ geoDisposes, matDisposes, texDisposes, bitmapACloses, bitmapBCloses }).toEqual({
      geoDisposes: 1,
      matDisposes: 2,
      texDisposes: 3,
      bitmapACloses: 1,
      bitmapBCloses: 1,
    });

    // 3D still cache keys are theme-independent and canonicalize ?v= across Assets, Canvas, and Chat callers;
    // transient still failures expire cleanly after backoff while permanent 404s stay suppressed for that version;
    // viewer shortcuts respect modifiers, IME, popovers, editable fields, native Space controls, and Dialog arrow nav.
    const { classifyModelShortcut, clearStillFailure, formatCompactCount, isStillFailureSuppressed, recordStillFailure, stillCacheKey } = await loadTsx<{
      stillCacheKey: (url: string, version: string) => string;
      recordStillFailure: (key: string, permanent: boolean, now?: number) => void;
      isStillFailureSuppressed: (key: string, now?: number) => boolean;
      clearStillFailure: (key?: string) => void;
      formatCompactCount: (count: number) => string;
      classifyModelShortcut: (
        event: {
          key?: string;
          code?: string;
          keyCode?: number;
          isComposing?: boolean;
          metaKey?: boolean;
          ctrlKey?: boolean;
          altKey?: boolean;
          defaultPrevented?: boolean;
          target?: unknown;
        },
        options: { hasClips: boolean; popoverOpen?: boolean },
      ) => string | undefined;
    }>("../apps/web/src/pages/model-view.tsx");
    clearStillFailure();
    recordStillFailure("still:transient", false, 1_000);
    expect(isStillFailureSuppressed("still:transient", 10_000)).toBe(true);
    expect(isStillFailureSuppressed("still:transient", 31_000)).toBe(false);
    recordStillFailure("still:missing", true, 1_000);
    expect(isStillFailureSuppressed("still:missing", 999_999_999)).toBe(true);
    clearStillFailure("still:missing");
    expect(isStillFailureSuppressed("still:missing", 999_999_999)).toBe(false);
    const versionedModelUrl = "/v1/files?root=%2Fproj&path=hero.glb&v=1700000000-4096";
    const keyFromAssets = stillCacheKey(versionedModelUrl, "1700000000-4096");
    const keyFromChat = stillCacheKey(versionedModelUrl, "2026-12-20T00:00:00.000Z");
    expect(keyFromAssets).toBe(keyFromChat);
    expect(keyFromAssets).not.toContain("still_theme");
    expect(stillCacheKey("/v1/files?root=%2Fproj&path=hero.glb", "fallback-v1")).toContain("v=fallback-v1");
    expect(formatCompactCount(420)).toBe("420");
    expect(formatCompactCount(12_400)).toBe("12.4k");
    expect(formatCompactCount(120_000)).toBe("120k");
    expect(formatCompactCount(1_500_000)).toBe("1.5M");
    expect(classifyModelShortcut({ code: "Space", key: " " }, { hasClips: true })).toBe("togglePlay");
    expect(classifyModelShortcut({ code: "Space", key: " " }, { hasClips: false })).toBeUndefined();
    expect(classifyModelShortcut({ code: "Space", key: " ", target: { tagName: "BUTTON" } }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ code: "Space", key: " ", target: { tagName: "INPUT", type: "range" } }, { hasClips: true })).toBe("togglePlay");
    expect(classifyModelShortcut({ key: "r" }, { hasClips: false })).toBe("reset");
    expect(classifyModelShortcut({ key: "G" }, { hasClips: false })).toBe("toggleGrid");
    expect(classifyModelShortcut({ key: "w" }, { hasClips: false })).toBe("toggleWireframe");
    expect(classifyModelShortcut({ key: "+" }, { hasClips: false })).toBe("zoomIn");
    expect(classifyModelShortcut({ key: "-" }, { hasClips: false })).toBe("zoomOut");
    expect(classifyModelShortcut({ key: "ArrowLeft" }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "ArrowRight" }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "r", metaKey: true }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "r", isComposing: true }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "r" }, { hasClips: true, popoverOpen: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "r", target: { tagName: "INPUT", type: "text" } }, { hasClips: true })).toBeUndefined();
    expect(classifyModelShortcut({ key: "r", target: { isContentEditable: true } }, { hasClips: true })).toBeUndefined();

    // ChatItemsStoreImpl merges 5,000 items linearly, prevents stale running tools / unanswered confirms from overwriting terminal server states,
    // and chatTurns keeps steered user messages inside their active turn instead of splitting into a synthetic turn.
    const { ChatItemsStoreImpl } = await loadTsx<{
      ChatItemsStoreImpl: new (standIn?: ChatItem[]) => {
        subscribe(listener: () => void): () => void;
        subscribeStructure(listener: () => void): () => void;
        upsert(item: ChatItem): void;
        beginSync(): number;
        mergeFromServer(serverItems: ChatItem[], sinceEpoch?: number): void;
        getSnapshot(): ChatItem[];
        applyHelperProgress(event: { chat: string; project: string; item: string; progress: unknown }, activeChat: string | undefined): void;
        applyDeltas(
          batch: { chat: string; project: string; item: string; offset: number; text: string }[],
          activeChat: string | undefined,
          onMissing: (chatId: string) => void,
        ): void;
      };
    }>("../apps/web/src/pages/chat.tsx");
    const store = new ChatItemsStoreImpl();
    store.upsert({ id: "t1", at: "2026-12-20T00:00:01Z", kind: "tool", title: "Build", status: "running" });
    store.upsert({ id: "c1", at: "2026-12-20T00:00:02Z", kind: "confirm", title: "Publish?", always: false });
    const epoch = store.beginSync();
    store.upsert({ id: "live-after", at: "2026-12-20T00:00:10Z", kind: "agent", text: "streaming live" });

    const serverItems: ChatItem[] = [
      { id: "t1", at: "2026-12-20T00:00:01Z", kind: "tool", title: "Build", status: "done", detail: "ok" },
      { id: "c1", at: "2026-12-20T00:00:02Z", kind: "confirm", title: "Publish?", always: false, answer: "yes" },
    ];
    for (let i = 0; i < 5000; i++) {
      serverItems.push({ id: `bulk-${i}`, at: "2026-12-20T00:00:03Z", kind: "tool", title: `Step ${i}`, status: "done" });
    }
    store.mergeFromServer(serverItems, epoch);
    const merged = store.getSnapshot();
    expect(merged).toHaveLength(5003);
    expect(merged.find((item) => item.id === "t1")).toMatchObject({ status: "done", detail: "ok" });
    expect(merged.find((item) => item.id === "c1")).toMatchObject({ answer: "yes" });
    expect(merged.find((item) => item.id === "live-after")).toMatchObject({ text: "streaming live" });

    store.upsert({ id: "t1", at: "2026-12-20T00:00:01Z", kind: "tool", title: "Build", status: "running" });
    store.mergeFromServer(serverItems);
    expect(store.getSnapshot().find((item) => item.id === "t1")).toMatchObject({ status: "done" });

    // A retrying note cleared via SSE while a snapshot fetch is in flight must not be resurrected by the delayed snapshot.
    const retryEpoch = store.beginSync();
    store.upsert({ id: "retry-1", at: "2026-12-20T00:00:11Z", kind: "note", about: "retrying", text: "" });
    store.mergeFromServer(
      [...serverItems, { id: "retry-1", at: "2026-12-20T00:00:11Z", kind: "note", about: "retrying", text: "Retrying (1/3)" }],
      retryEpoch,
    );
    expect(store.getSnapshot().some((item) => item.id === "retry-1")).toBe(false);

    // applyDeltas enforces offset monotonicity: covered deltas skip without truncating, partial overlaps append only the suffix, gaps request resync.
    const deltaStore = new ChatItemsStoreImpl();
    const missingChats: string[] = [];
    deltaStore.upsert({ id: "a1", at: "2026-12-20T00:00:12Z", kind: "agent", text: "Hello world" });
    deltaStore.applyDeltas([{ chat: "c1", project: "/p", item: "a1", offset: 0, text: "Hello" }], "c1", (id) => missingChats.push(id));
    expect((deltaStore.getSnapshot()[0] as ChatItem & { kind: "agent" }).text).toBe("Hello world");
    deltaStore.applyDeltas([{ chat: "c1", project: "/p", item: "a1", offset: 6, text: "world!!!" }], "c1", (id) => missingChats.push(id));
    expect((deltaStore.getSnapshot()[0] as ChatItem & { kind: "agent" }).text).toBe("Hello world!!!");
    deltaStore.applyDeltas([{ chat: "c1", project: "/p", item: "a1", offset: 99, text: "gap" }], "c1", (id) => missingChats.push(id));
    expect(missingChats).toEqual(["c1"]);

    const steeredTurns = chatTurns(
      [
        { id: "u1", at: switchAt, kind: "user", text: "make game" },
        { id: "s1", at: switchAt, kind: "tool", title: "Edit", status: "done" },
        { id: "u2", at: switchAt, kind: "user", text: "also add sound", steered: true },
        { id: "s2", at: switchAt, kind: "tool", title: "Add audio", status: "done" },
        { id: "a1", at: switchAt, kind: "agent", text: "Done." },
      ],
      new Set(),
    );
    expect(steeredTurns).toHaveLength(1);
    expect(steeredTurns[0]?.user?.id).toBe("u1");
    expect(steeredTurns[0]?.entries).toHaveLength(4);
    const { splitWorkBySteered } = await loadTsx<{
      splitWorkBySteered: (entries: unknown[]) => { kind: "work" | "steered"; entries?: unknown[]; item?: { id: string } }[];
    }>("../apps/web/src/pages/chat-thread.tsx");
    const workSegments = splitWorkBySteered(steeredTurns[0]!.entries.slice(0, 3));
    expect(workSegments).toHaveLength(3);
    expect(workSegments[0]).toMatchObject({ kind: "work", entries: [[expect.objectContaining({ id: "s1" })]] });
    expect(workSegments[1]).toMatchObject({ kind: "steered", item: { id: "u2" } });
    expect(workSegments[2]).toMatchObject({ kind: "work", entries: [[expect.objectContaining({ id: "s2" })]] });
    // Consecutive steered messages with no pre-steer work produce clean steered segments without empty work wrappers.
    const consecutiveSteered = splitWorkBySteered([
      { id: "u2", at: switchAt, kind: "user", text: "first steer", steered: true },
      { id: "u3", at: switchAt, kind: "user", text: "second steer", steered: true },
      { id: "n1", at: switchAt, kind: "note", text: "Stopped.", about: "stopped" },
    ]);
    expect(consecutiveSteered.map((segment) => segment.kind)).toEqual(["steered", "steered", "work"]);

    // Shared `canSteerMessage` and `queuedEffectiveOverrides` keep engine and UI steer rules aligned.
    expect(canSteerMessage("codex", { text: "also add sound" })).toBe(true);
    expect(canSteerMessage("codex", { text: "also add sound", agent: "codex" })).toBe(true);
    expect(canSteerMessage("codex", { text: "/compact" })).toBe(false);
    expect(canSteerMessage("codex", { text: "  /compact" })).toBe(false);
    expect(canSteerMessage("codex", { text: "plan this", plan: true })).toBe(false);
    expect(canSteerMessage("codex", { text: "save it", skill: true })).toBe(false);
    expect(canSteerMessage("codex", { text: "switch model", model: "o3" })).toBe(false);
    expect(canSteerMessage("codex", { text: "change effort", effort: "high" })).toBe(false);
    expect(canSteerMessage("codex", { text: "change speed", speed: "priority" })).toBe(false);
    expect(canSteerMessage("codex", { text: "switch agent", agent: "claude" })).toBe(false);
    expect(queuedEffectiveOverrides({ agent: "codex", model: "gpt-5" }, [{ model: "o3" }, {}], 1)).toEqual({ model: "o3" });
    expect(queuedEffectiveOverrides({ agent: "codex", model: "gpt-5" }, [{ effort: "default" }], 0)).toEqual({});
    expect(queuedEffectiveOverrides({ agent: "codex", model: "gpt-5", effort: "high" }, [{ effort: "default" }], 0)).toEqual({ effort: "default" });

    // Helper steps stay grouped separately from regular tools so running helpers never collapse into "N steps running".
    const mixedHelperTurns = chatTurns(
      [
        { id: "u1", at: "2026-12-20T00:00:00Z", kind: "user", text: "build" },
        { id: "r1", at: "2026-12-20T00:00:01Z", kind: "tool", title: "Read a.ts", status: "running", step: { action: "read", target: "a.ts" } },
        { id: "h1", at: "2026-12-20T00:00:02Z", kind: "tool", title: "Art", status: "running", step: { action: "helper", target: "Art", helper: { mode: "tracked" } } },
        { id: "h2", at: "2026-12-20T00:00:03Z", kind: "tool", title: "Audio", status: "running", step: { action: "helper", target: "Audio", helper: { mode: "tracked" } } },
        { id: "r2", at: "2026-12-20T00:00:04Z", kind: "tool", title: "Read b.ts", status: "running", step: { action: "read", target: "b.ts" } },
      ],
      new Set(),
    );
    expect(mixedHelperTurns).toHaveLength(1);
    const mixedEntries = mixedHelperTurns[0]!.entries as ChatItem[][];
    expect(mixedEntries).toHaveLength(3);
    expect(mixedEntries[0]!.map((i) => i.id)).toEqual(["r1"]);
    expect(mixedEntries[1]!.map((i) => i.id)).toEqual(["h1", "h2"]);
    expect(mixedEntries[2]!.map((i) => i.id)).toEqual(["r2"]);

    // Parallel running step counts, helper failure/plural summaries, async invoke_subagent launch wording,
    // distinct role icons, ephemeral helper progress store updates, and approval/questionnaire card keyboard shortcut guards.
    const { helperActivityLabel, helperIcon, runningStepsSummary, stepsSummary } = await loadTsx<{
      helperActivityLabel: (tool: ChatItem & { kind: "tool" }) => string | undefined;
      helperIcon: (step: Extract<ChatItem, { kind: "tool" }>["step"]) => unknown;
      runningStepsSummary: (steps: (ChatItem & { kind: "tool" })[]) => { label: string } | undefined;
      stepsSummary: (steps: (ChatItem & { kind: "tool" })[]) => string;
    }>("../apps/web/src/pages/steps.ts");
    const { Archive, Bot, Code2, Compass, Image, Music2, Rocket, ShieldCheck } = await loadTsx<{
      Archive: unknown;
      Bot: unknown;
      Code2: unknown;
      Compass: unknown;
      Image: unknown;
      Music2: unknown;
      Rocket: unknown;
      ShieldCheck: unknown;
    }>("../apps/web/src/icons.ts");
    const { parseTurnError, sameTurnFileVersions, shouldHandleCardShortcut, splitRecommendedLabel } = await loadTsx<{
      parseTurnError: (item: Pick<ChatItem & { kind: "note" }, "text" | "about" | "diagnostics">) => {
        category: string;
        status?: number;
        code?: string;
        badge?: string;
        cleanMessage?: string;
        prettyRaw: string;
      };
      sameTurnFileVersions: (
        turn: { user?: { images?: string[] }; entries: unknown[] },
        prev: ReadonlyMap<string, string> | undefined,
        next: ReadonlyMap<string, string> | undefined,
      ) => boolean;
      shouldHandleCardShortcut: (event: KeyboardEvent, card: HTMLElement | null) => boolean;
      splitRecommendedLabel: (raw: string) => { label: string; badge?: string };
    }>("../apps/web/src/pages/chat-thread.tsx");
    const { scrollAffects } = await loadTsx<{
      scrollAffects: (target: EventTarget | null, element: Element | null) => boolean;
    }>("../apps/web/src/ui/overlay.tsx");
    const { hasTurnErrorNote, visiblePickerAgents } = await loadTsx<{
      hasTurnErrorNote: (items: readonly ChatItem[], message?: string) => boolean;
      visiblePickerAgents: <T extends { name: string; installed: boolean; hidden?: boolean }>(agents: readonly T[], chatAgent?: string) => T[];
    }>("../apps/web/src/pages/chat.tsx");
    const { removeStoredModels, retainStoredModels } = await loadTsx<{
      removeStoredModels: (scope: string, agents: readonly string[]) => void;
      retainStoredModels: (scope: string, allowed: ReadonlySet<string>) => void;
    }>("../apps/web/src/pages/model-picker.tsx");

    // TurnError parser extracts structured gateway JSON errors cleanly and suppresses duplicate timeline `failed` banners.
    const parsed422 = parseTurnError({
      about: "error",
      text: '422: {"message":"请求未能完成，请稍后重试。 ","type":"gateway_error","param":"","code":"gateway_model_group_unavailable"}',
      diagnostics: { status: 422, provider: "ohmygame", model: "ohmygame/claude-opus-5-6", requestId: "a6dd1e796d6d1950-LAX" },
    });
    expect(parsed422.category).toBe("modelUnavailable");
    expect(parsed422.status).toBe(422);
    expect(parsed422.code).toBe("gateway_model_group_unavailable");
    expect(parsed422.badge).toBe("HTTP 422");
    expect(parsed422.cleanMessage).toBe("请求未能完成，请稍后重试。");
    expect(parsed422.prettyRaw).toContain('\n  "code": "gateway_model_group_unavailable"');
    expect(
      parseTurnError({
        about: "error",
        text: '400: {"error":{"code":"context_length_exceeded","message":"prompt is too long"}}',
      }).category,
    ).toBe("context");
    expect(
      parseTurnError({
        about: "error",
        text: "fetch failed: connect ECONNREFUSED 127.0.0.1:7897",
      }).category,
    ).toBe("network");
    expect(
      hasTurnErrorNote(
        [
          { id: "1", at: switchAt, kind: "user", text: "hi" },
          { id: "2", at: switchAt, kind: "note", about: "error", text: "422: gateway_model_group_unavailable" },
        ],
        "422: gateway_model_group_unavailable",
      ),
    ).toBe(true);
    expect(
      hasTurnErrorNote(
        [
          { id: "1", at: switchAt, kind: "user", text: "hi" },
          { id: "2", at: switchAt, kind: "note", about: "error", text: "old error" },
          { id: "3", at: switchAt, kind: "user", text: "retry" },
        ],
        "old error",
      ),
    ).toBe(false);

    // Model picker excludes hidden and uninstalled agents even when the active chat was started on one (#2134),
    // while keeping an enabled active chat agent ordered first.
    const sampleAgents = [
      { name: "pi", installed: true, hidden: false },
      { name: "opencode", installed: true, hidden: true },
      { name: "codex", installed: true, hidden: false },
      { name: "claude", installed: false, hidden: false },
    ];
    expect(visiblePickerAgents(sampleAgents, "opencode").map((a) => a.name)).toEqual(["pi", "codex"]);
    expect(visiblePickerAgents(sampleAgents, "codex").map((a) => a.name)).toEqual(["codex", "pi"]);
    expect(visiblePickerAgents(sampleAgents, "claude").map((a) => a.name)).toEqual(["pi", "codex"]);
    expect(visiblePickerAgents(sampleAgents).map((a) => a.name)).toEqual(["pi", "codex"]);

    // Evicting disabled/removed plugin agents removes their cached models without touching surviving agents.
    const prevStorage = globalThis.localStorage;
    const modelStore = new Map<string, string>([
      [
        "ohmygame:agent-models:anon",
        JSON.stringify({
          opencode: [{ id: "opencode/gpt-5", title: "GPT-5" }],
          pi: [{ id: "openai/gpt-5", title: "GPT-5" }],
        }),
      ],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => modelStore.get(key) ?? null,
        setItem: (key: string, value: string) => {
          modelStore.set(key, value);
        },
      },
    });
    try {
      removeStoredModels("anon", ["opencode"]);
      expect(JSON.parse(modelStore.get("ohmygame:agent-models:anon")!)).toEqual({
        pi: [{ id: "openai/gpt-5", title: "GPT-5" }],
      });
      retainStoredModels("anon", new Set(["codex"]));
      expect(JSON.parse(modelStore.get("ohmygame:agent-models:anon")!)).toEqual({});
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    }

    const mkTool = (id: string, status: "running" | "done" | "failed", step: Extract<ChatItem, { kind: "tool" }>["step"]): ChatItem & { kind: "tool" } => ({
      id,
      at: switchAt,
      kind: "tool",
      title: id,
      status,
      step,
    });
    expect(runningStepsSummary([mkTool("r1", "running", { action: "read", target: "a.ts" })])?.label).toBe("Reading a.ts");
    expect(
      runningStepsSummary([
        mkTool("r1", "running", { action: "read", target: "a.ts" }),
        mkTool("r2", "running", { action: "command", target: "bun test" }),
      ])?.label,
    ).toBe("2 steps running");
    expect(
      runningStepsSummary([
        mkTool("h1", "running", { action: "helper", target: "Art" }),
        mkTool("h2", "running", { action: "helper", target: "Audio" }),
      ])?.label,
    ).toBe("2 helpers working");
    expect(
      runningStepsSummary([
        mkTool("s1", "running", { action: "helper", name: "start", target: "SDK" }),
        mkTool("s2", "running", { action: "helper", name: "start", target: "UI" }),
      ])?.label,
    ).toBe("Starting 2 helpers");
    expect(stepLine(mkTool("hf", "failed", { action: "helper", target: "Art" })).label).toBe("A helper couldn't finish: Art");
    expect(stepLine(mkTool("hs", "failed", { action: "helper", target: "Art", helper: { mode: "tracked", outcome: "interrupted" } })).label).toBe("Helper stopped: Art");
    expect(stepLine(mkTool("hu", "done", { action: "helper", target: "Art", helper: { mode: "tracked", outcome: "unknown" } })).label).toBe("Helper still running in background: Art");
    expect(stepLine(mkTool("hl", "done", { action: "helper", name: "start", target: "Quick Echo" })).label).toBe("Started a helper: Quick Echo");
    // Pure monochrome semantic icons differentiate helpers by role/assignment (`Rocket` for launch-only, `Bot` fallback).
    expect(helperIcon({ action: "helper", target: "Explore codebase", helper: { mode: "tracked", role: "research" } })).toBe(Compass);
    expect(helperIcon({ action: "helper", target: "Audit security", helper: { mode: "tracked", role: "reviewer" } })).toBe(ShieldCheck);
    expect(helperIcon({ action: "helper", target: "Character sprites", helper: { mode: "tracked", role: "art" } })).toBe(Image);
    expect(helperIcon({ action: "helper", target: "Sound effects", helper: { mode: "tracked", role: "audio" } })).toBe(Music2);
    expect(helperIcon({ action: "helper", target: "Fix physics engine", helper: { mode: "tracked", role: "engineer" } })).toBe(Code2);
    expect(helperIcon({ action: "helper", name: "start", target: "Quick Echo", helper: { mode: "launch" } })).toBe(Rocket);
    expect(helperIcon({ action: "helper", target: "Misc task", helper: { mode: "tracked" } })).toBe(Bot);
    // Live helper activity localizes structured inner steps and starting/waiting states.
    expect(
      helperActivityLabel({
        ...mkTool("h-live", "running", { action: "helper", target: "Audit" }),
        helperProgress: { state: "running", activity: { action: "read", target: "src/game.ts" }, steps: 3 },
      }),
    ).toBe("Reading src/game.ts");
    expect(
      helperActivityLabel({
        ...mkTool("h-start", "running", { action: "helper", target: "Audit" }),
        helperProgress: { state: "starting" },
      }),
    ).toBe("Starting…");
    // Ephemeral `chat.helper` updates mutate only live subscribers (not structural subscribers) and survive running `upsert`.
    const helperStore = new ChatItemsStoreImpl();
    let liveTicks = 0;
    let structTicks = 0;
    helperStore.subscribe(() => liveTicks++);
    helperStore.subscribeStructure(() => structTicks++);
    helperStore.upsert(mkTool("h1", "running", { action: "helper", target: "Art", helper: { mode: "tracked" } }));
    expect(structTicks).toBe(1);
    helperStore.applyHelperProgress(
      { chat: "c1", project: "/p", item: "h1", progress: { state: "running", activityTitle: "Generating sprite", steps: 2 } },
      "c1",
    );
    expect(liveTicks).toBe(2);
    expect(structTicks).toBe(1);
    expect((helperStore.getSnapshot()[0] as ChatItem & { kind: "tool" }).helperProgress).toMatchObject({ activityTitle: "Generating sprite", steps: 2 });
    helperStore.upsert(mkTool("h1", "running", { action: "helper", target: "Art", helper: { mode: "tracked" } }));
    expect((helperStore.getSnapshot()[0] as ChatItem & { kind: "tool" }).helperProgress).toMatchObject({ activityTitle: "Generating sprite", steps: 2 });
    helperStore.applyHelperProgress({ chat: "c1", project: "/p", item: "h1", progress: null }, "c1");
    expect((helperStore.getSnapshot()[0] as ChatItem & { kind: "tool" }).helperProgress).toBeUndefined();
    // Launch-only background helper (`done` + `mode: "launch"`) upgrades back to `running` + `mode: "tracked"` and accepts live progress.
    helperStore.upsert(mkTool("bg1", "done", { action: "helper", name: "start", target: "Bg audit", helper: { mode: "launch" } }));
    helperStore.upsert(mkTool("bg1", "running", { action: "helper", target: "Bg audit", helper: { mode: "tracked", role: "reviewer" } }));
    helperStore.applyHelperProgress({ chat: "c1", project: "/p", item: "bg1", progress: { state: "running", activityTitle: "Scanning files", steps: 1 } }, "c1");
    expect(helperStore.getSnapshot().find((item) => item.id === "bg1")).toMatchObject({
      status: "running",
      step: { helper: { mode: "tracked", role: "reviewer" } },
      helperProgress: { activityTitle: "Scanning files", steps: 1 },
    });
    // Server snapshot `helperProgress` survives an in-flight `chat.item` running update that lacks `helperProgress`.
    const snapStore = new ChatItemsStoreImpl();
    const syncEpoch = snapStore.beginSync();
    snapStore.upsert(mkTool("s-live", "running", { action: "helper", target: "Live sync", helper: { mode: "tracked" } }));
    snapStore.mergeFromServer(
      [{ ...mkTool("s-live", "running", { action: "helper", target: "Live sync", helper: { mode: "tracked" } }), helperProgress: { state: "running", activityTitle: "Reading code", steps: 4 } }],
      syncEpoch,
    );
    expect((snapStore.getSnapshot()[0] as ChatItem & { kind: "tool" }).helperProgress).toMatchObject({ activityTitle: "Reading code", steps: 4 });

    // ChatPane view gating & shared chat SWR cache: cached/fetched transcripts render even before `chats` resolves,
    // A → B → A switching reuses per-chat snapshots cleanly, SSE archive/delete evicts snapshots, and stale prefetches are dropped.
    const { resolveChatPaneView } = await loadTsx<{
      resolveChatPaneView: (input: {
        chatsLoaded: boolean;
        chatsCount: number;
        agentsLoaded: boolean;
        readyAgentsCount: number;
        hasTranscript: boolean;
        hasError: boolean;
      }) => "error" | "loading" | "no-agent" | "pane";
    }>("../apps/web/src/pages/chat.tsx");
    expect(resolveChatPaneView({ chatsLoaded: false, chatsCount: 0, agentsLoaded: false, readyAgentsCount: 0, hasTranscript: true, hasError: false })).toBe("pane");
    expect(resolveChatPaneView({ chatsLoaded: false, chatsCount: 0, agentsLoaded: false, readyAgentsCount: 0, hasTranscript: false, hasError: false })).toBe("loading");
    expect(resolveChatPaneView({ chatsLoaded: false, chatsCount: 0, agentsLoaded: true, readyAgentsCount: 1, hasTranscript: false, hasError: false })).toBe("pane");
    expect(resolveChatPaneView({ chatsLoaded: false, chatsCount: 0, agentsLoaded: true, readyAgentsCount: 0, hasTranscript: false, hasError: false })).toBe("loading");
    expect(resolveChatPaneView({ chatsLoaded: false, chatsCount: 0, agentsLoaded: true, readyAgentsCount: 1, hasTranscript: false, hasError: true })).toBe("error");
    expect(resolveChatPaneView({ chatsLoaded: true, chatsCount: 0, agentsLoaded: true, readyAgentsCount: 0, hasTranscript: false, hasError: false })).toBe("no-agent");
    expect(resolveChatPaneView({ chatsLoaded: true, chatsCount: 2, agentsLoaded: true, readyAgentsCount: 0, hasTranscript: false, hasError: false })).toBe("pane");

    const chatCacheMod = await loadTsx<{
      rememberChatList: (root: string, panel: string | undefined, chats: ChatSummary[], meta?: { agents?: { name: string; title: string; installed: boolean; default?: boolean }[]; defaultPermission?: "auto" }) => void;
      cachedChatList: (root: string, panel?: string, maxAgeMs?: number) => { chats: ChatSummary[]; agents?: { name: string }[] } | undefined;
      cachedLastAgents: () => { agents: { name: string; title: string; installed: boolean; default?: boolean }[] } | undefined;
      loadProjectChatList: (root: string, panel?: string, options?: { client?: { run: (entry: string, input: unknown) => Promise<{ data: unknown }> }; ttlMs?: number; force?: boolean }) => Promise<{ chats: ChatSummary[]; agents?: { name: string }[] }>;
      rememberLastChatId: (root: string, chatId: string, panel?: string) => void;
      lastChatId: (root: string, panel?: string) => string | undefined;
      rememberChatSnapshot: (root: string, chatId: string, snapshot: { chat?: ChatSummary; items: ChatItem[]; status: ChatSummary["status"]; queued: unknown[]; later: unknown[] }, panel?: string) => void;
      cachedChatSnapshot: (root: string, chatId: string, panel?: string) => { chat?: ChatSummary; items: ChatItem[]; status: ChatSummary["status"]; queued: unknown[]; later: unknown[] } | undefined;
      applyChatCacheEvent: (event: { type: string; data: unknown }) => void;
      prefetchChatSnapshot: (root: string, chatId: string, panel?: string, fetchShow?: (chatId: string) => Promise<{ chat: ChatSummary; items: ChatItem[]; later?: unknown[] }>) => void;
      resetChatCachesOnResync: () => void;
      resetAllChatCachesForTest: () => void;
    }>("../apps/web/src/chat-cache.ts");
    chatCacheMod.resetAllChatCachesForTest();
    const sumA: ChatSummary = { id: "c1", project: "/proj-a", agent: "codex", title: "Chat A", status: "idle", createdAt: "2026-12-29T00:00:00Z", updatedAt: "2026-12-29T00:00:01Z" };
    const sumB: ChatSummary = { id: "c2", project: "/proj-a", agent: "codex", title: "Chat B", status: "idle", createdAt: "2026-12-29T00:00:00Z", updatedAt: "2026-12-29T00:00:02Z" };
    const itemA: ChatItem = { id: "1", at: "2026-12-29T00:00:01Z", kind: "user", text: "Hello A" };
    const itemB: ChatItem = { id: "1", at: "2026-12-29T00:00:02Z", kind: "user", text: "Hello B" };
    chatCacheMod.rememberChatList("/proj-a", undefined, [sumB, sumA], {
      agents: [{ name: "codex", title: "Codex", installed: true, default: true }],
      defaultPermission: "auto",
    });
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.map((c) => c.id)).toEqual(["c2", "c1"]);
    expect(chatCacheMod.cachedLastAgents()?.agents[0]?.name).toBe("codex");
    // plugin.changed clears both global lastAgents and per-scope cached agents while keeping chat summaries.
    chatCacheMod.applyChatCacheEvent({ type: "plugin.changed", data: {} });
    expect(chatCacheMod.cachedLastAgents()).toBeUndefined();
    expect(chatCacheMod.cachedChatList("/proj-a")?.agents).toBeUndefined();
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.map((c) => c.id)).toEqual(["c2", "c1"]);
    chatCacheMod.rememberLastChatId("/proj-a", "c1");
    chatCacheMod.rememberChatSnapshot("/proj-a", "c1", { chat: sumA, items: [itemA], status: "idle", queued: [], later: [] });
    chatCacheMod.rememberChatSnapshot("/proj-a", "c2", { chat: sumB, items: [itemB], status: "idle", queued: [], later: [] });
    // Switching A -> B -> A keeps both snapshots hot simultaneously.
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c1")?.items[0]).toMatchObject({ text: "Hello A" });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c2")?.items[0]).toMatchObject({ text: "Hello B" });
    // SSE status/queue/later updates keep cached list & snapshot coherent; background chat.item evicts stale snapshot; archiving evicts snapshot and lastChatId.
    chatCacheMod.applyChatCacheEvent({ type: "chat.status", data: { project: "/proj-a", chat: "c1", status: "working" } });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c1")?.status).toBe("working");
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.find((c) => c.id === "c1")?.status).toBe("working");
    chatCacheMod.applyChatCacheEvent({ type: "chat.queue", data: { project: "/proj-a", chat: "c2", queued: [{ id: "q1", text: "next", at: "2026-12-29T00:00:03Z" }] } });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c2")?.queued).toHaveLength(1);
    chatCacheMod.applyChatCacheEvent({ type: "chat.later", data: { project: "/proj-a", chat: "c2", later: [{ id: "l1", text: "later", at: "2026-12-29T01:00:00Z" }] } });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c2")?.later).toHaveLength(1);
    // chat.changed updates agent/model/effort/speed in both listCache and snapshotCache, and clears omitted optional fields.
    chatCacheMod.applyChatCacheEvent({
      type: "chat.changed",
      data: { project: "/proj-a", chat: "c1", summary: { ...sumA, agent: "pi", model: "openai/gpt-5", effort: "xhigh", speed: "priority" } },
    });
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.find((c) => c.id === "c1")).toMatchObject({
      agent: "pi",
      model: "openai/gpt-5",
      effort: "xhigh",
      speed: "priority",
    });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c1")?.chat).toMatchObject({
      agent: "pi",
      model: "openai/gpt-5",
      effort: "xhigh",
      speed: "priority",
    });
    chatCacheMod.applyChatCacheEvent({
      type: "chat.changed",
      data: { project: "/proj-a", chat: "c1", summary: { ...sumA, agent: "pi", model: "openai/gpt-5" } },
    });
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.find((c) => c.id === "c1")?.effort).toBeUndefined();
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.find((c) => c.id === "c1")?.speed).toBeUndefined();
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c1")?.chat?.effort).toBeUndefined();
    chatCacheMod.applyChatCacheEvent({ type: "chat.item", data: { project: "/proj-a", chat: "c2", item: { id: "2", at: "2026-12-29T00:04:00Z", kind: "agent", text: "updated" } } });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c2")).toBeUndefined();
    chatCacheMod.applyChatCacheEvent({ type: "chat.changed", data: { project: "/proj-a", chat: "c1", summary: { ...sumA, archivedAt: "2026-12-29T00:05:00Z" } } });
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c1")).toBeUndefined();
    expect(chatCacheMod.lastChatId("/proj-a")).toBeUndefined();
    expect(chatCacheMod.cachedChatList("/proj-a")?.chats.map((c) => c.id)).toEqual(["c2"]);
    // Late loadProjectChatList replays in-flight SSE archive/item mutations so archived chats are never resurrected.
    let resolveList!: (result: { data: { chats: ChatSummary[]; agents: { name: string; title: string; installed: boolean }[] } }) => void;
    let listCalls = 0;
    const listClient = {
      run: () => {
        listCalls += 1;
        return new Promise<{ data: { chats: ChatSummary[]; agents: { name: string; title: string; installed: boolean }[] } }>((resolve) => {
          resolveList = resolve;
        });
      },
    };
    const p1 = chatCacheMod.loadProjectChatList("/proj-race", undefined, { client: listClient, force: true });
    const p2 = chatCacheMod.loadProjectChatList("/proj-race", undefined, { client: listClient, force: true });
    expect(listCalls).toBe(1);
    chatCacheMod.applyChatCacheEvent({ type: "chat.changed", data: { project: "/proj-race", chat: "r1", summary: { ...sumA, id: "r1", project: "/proj-race", archivedAt: "2026-12-29T00:06:00Z" } } });
    chatCacheMod.applyChatCacheEvent({ type: "chat.changed", data: { project: "/proj-race", chat: "r2", summary: { ...sumB, id: "r2", project: "/proj-race", title: "", effort: "xhigh", speed: "priority" } } });
    chatCacheMod.applyChatCacheEvent({ type: "chat.item", data: { project: "/proj-race", chat: "r2", item: { id: "1", at: "2026-12-29T00:07:00Z", kind: "user", text: "Fresh title" } } });
    resolveList({
      data: {
        chats: [
          { ...sumA, id: "r1", project: "/proj-race" },
          { ...sumB, id: "r2", project: "/proj-race", title: "" },
        ],
        agents: [{ name: "codex", title: "Codex", installed: true }],
      },
    });
    const [loaded1, loaded2] = await Promise.all([p1, p2]);
    expect(loaded1).toBe(loaded2);
    expect(loaded1.chats.map((c) => c.id)).toEqual(["r2"]);
    expect(loaded1.chats[0]?.title).toBe("Fresh title");
    expect(loaded1.chats[0]?.effort).toBe("xhigh");
    expect(loaded1.chats[0]?.speed).toBe("priority");
    expect(chatCacheMod.cachedChatList("/proj-race")?.chats.map((c) => c.id)).toEqual(["r2"]);
    // Prefetch deduplicates in-flight calls and discards results invalidated by an SSE event mid-flight.
    let resolvePrefetch!: (data: { chat: ChatSummary; items: ChatItem[]; later: [] }) => void;
    let prefetchCalls = 0;
    const fetchMock = () => {
      prefetchCalls += 1;
      return new Promise<{ chat: ChatSummary; items: ChatItem[]; later: [] }>((resolve) => {
        resolvePrefetch = resolve;
      });
    };
    chatCacheMod.prefetchChatSnapshot("/proj-a", "c3", undefined, fetchMock);
    chatCacheMod.prefetchChatSnapshot("/proj-a", "c3", undefined, fetchMock);
    expect(prefetchCalls).toBe(1);
    chatCacheMod.applyChatCacheEvent({ type: "chat.item", data: { project: "/proj-a", chat: "c3", item: { id: "2", at: "2026-12-29T00:06:00Z", kind: "agent", text: "newer" } } });
    resolvePrefetch({ chat: { ...sumB, id: "c3" }, items: [{ id: "1", at: "2026-12-29T00:05:00Z", kind: "user", text: "stale" }], later: [] });
    await Promise.resolve();
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c3")).toBeUndefined();
    // Clean prefetch populates the cache and resync clears volatile snapshots while keeping `lastChatId`.
    chatCacheMod.rememberLastChatId("/proj-a", "c2");
    chatCacheMod.prefetchChatSnapshot("/proj-a", "c4", undefined, async () => ({ chat: { ...sumB, id: "c4" }, items: [itemB], later: [] }));
    await Promise.resolve();
    await Promise.resolve();
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c4")?.items[0]).toMatchObject({ text: "Hello B" });
    chatCacheMod.resetChatCachesOnResync();
    expect(chatCacheMod.cachedChatSnapshot("/proj-a", "c4")).toBeUndefined();
    expect(chatCacheMod.cachedLastAgents()).toBeUndefined();
    expect(chatCacheMod.lastChatId("/proj-a")).toBe("c2");
    chatCacheMod.resetAllChatCachesForTest();
    // Actual rendered HelperRow & HelperGroup: reserve checkmarks strictly for confirmed completed tracked helpers.
    const { HelperGroup, HelperRow } = await loadTsx<{
      HelperGroup: (props: { helpers: (ChatItem & { kind: "tool" })[]; live?: boolean; root: string }) => unknown;
      HelperRow: (props: { helper: ChatItem & { kind: "tool" }; grouped?: boolean; root: string }) => unknown;
    }>("../apps/web/src/pages/chat-thread.tsx");
    const doneTrackedHtml = renderToStaticMarkup(createElement(HelperRow, { helper: mkTool("r-ok", "done", { action: "helper", target: "Audit UI", helper: { mode: "tracked", outcome: "completed" } }), root: "" }));
    expect(doneTrackedHtml).toContain("helper-row-status");
    const launchHtml = renderToStaticMarkup(createElement(HelperRow, { helper: mkTool("r-launch", "done", { action: "helper", name: "start", target: "Quick Echo", helper: { mode: "launch" } }), root: "" }));
    expect(launchHtml).toContain("Started a helper: Quick Echo");
    expect(launchHtml).not.toContain("helper-row-status");
    const unknownHtml = renderToStaticMarkup(createElement(HelperRow, { helper: mkTool("r-unk", "done", { action: "helper", target: "Bg task", helper: { mode: "tracked", outcome: "unknown" } }), root: "" }));
    expect(unknownHtml).toContain("Helper still running in background");
    expect(unknownHtml).not.toContain("helper-row-status");
    const stoppedHtml = renderToStaticMarkup(createElement(HelperRow, { helper: mkTool("r-stop", "failed", { action: "helper", target: "Stopped task", helper: { mode: "tracked", outcome: "interrupted" } }), root: "" }));
    expect(stoppedHtml).toContain("Helper stopped");
    const startingOneGroupHtml = renderToStaticMarkup(
      createElement(HelperGroup, {
        helpers: [
          mkTool("g-1", "running", { action: "helper", name: "start", target: "One", helper: { mode: "launch" } }),
          mkTool("g-2", "done", { action: "helper", name: "start", target: "Two", helper: { mode: "launch" } }),
        ],
        live: true,
        root: "",
      }),
    );
    expect(startingOneGroupHtml).toContain("Starting 1 helper");
    expect(
      stepsSummary([
        mkTool("u1", "done", { action: "helper", target: "Art", helper: { mode: "tracked", outcome: "unknown" } }),
        mkTool("u2", "done", { action: "helper", target: "Audio", helper: { mode: "tracked", outcome: "unknown" } }),
      ]),
    ).toBe("2 helpers still running in background");
    expect(
      stepsSummary([
        mkTool("h1", "done", { action: "helper", target: "Art" }),
        mkTool("h2", "done", { action: "helper", target: "Audio" }),
      ]),
    ).toBe("2 helpers finished");
    expect(
      stepsSummary([
        mkTool("s1", "done", { action: "helper", name: "start", target: "SDK" }),
        mkTool("s2", "done", { action: "helper", name: "start", target: "UI" }),
        mkTool("s3", "done", { action: "helper", name: "start", target: "Ads" }),
      ]),
    ).toBe("Started 3 helpers");
    // Context compaction localizes cleanly (instead of generic "Used a tool"), and unnamed `other` steps keep meaningful titles.
    expect(stepLine(mkTool("c1", "running", { action: "other", name: "context_compaction" }))).toMatchObject({ icon: Archive, label: "Compacting conversation context" });
    expect(stepLine(mkTool("c1", "done", { action: "other", name: "context_compaction" }))).toMatchObject({ icon: Archive, label: "Compacted conversation context" });
    expect(stepLine(mkTool("c1", "failed", { action: "other", name: "context_compaction" }))).toMatchObject({ icon: Archive, label: "Couldn't compact conversation context" });
    expect(stepsSummary([mkTool("c1", "done", { action: "other", name: "context_compaction" })])).toBe("Compacted conversation context");
    const legacyCompact: ChatItem & { kind: "tool" } = { id: "c-old", at: switchAt, kind: "tool", title: "Summarized the conversation to free up context", status: "done", step: { action: "other" } };
    expect(stepLine(legacyCompact).label).toBe("Summarized the conversation to free up context");
    expect(stepsSummary([legacyCompact, { ...legacyCompact, id: "c-old-2" }])).toBe("Summarized the conversation to free up context");
    const targetedOther: ChatItem & { kind: "tool" } = { id: "o-target", at: switchAt, kind: "tool", title: "Used a tool", status: "done", step: { action: "other", target: "api.example.com" } };
    expect(stepLine(targetedOther).label).toBe("api.example.com");
    expect(stepsSummary([targetedOther])).toBe("Api.example.com");
    expect(stepsSummary([legacyCompact, targetedOther])).toBe("Summarized the conversation to free up context, api.example.com");
    const genericOther: ChatItem & { kind: "tool" } = { id: "g1", at: switchAt, kind: "tool", title: "Used a tool", status: "done", step: { action: "other" } };
    expect(stepLine(genericOther).label).toBe("Used a tool");
    expect(stepLine(mkTool("m-empty", "done", { action: "mcp", server: "ohmygame", name: "" })).label).toBe("Used a tool");
    expect(stepLine(mkTool("m-srv", "done", { action: "mcp", server: "custom", name: "" })).label).toBe("Used custom");
    expect(stepsSummary([mkTool("m-srv", "done", { action: "mcp", server: "custom", name: "" })])).toBe("Used custom");

    await i18n.setLanguage("zh-CN");
    expect(stepLine(mkTool("c1", "running", { action: "other", name: "context_compaction" })).label).toBe("正在压缩对话上下文");
    expect(stepLine(mkTool("c1", "done", { action: "other", name: "context_compaction" })).label).toBe("压缩了对话上下文");
    expect(stepLine(mkTool("c1", "failed", { action: "other", name: "context_compaction" })).label).toBe("未能压缩对话上下文");
    expect(stepsSummary([mkTool("c1", "done", { action: "other", name: "context_compaction" })])).toBe("压缩了对话上下文");
    expect(stepLine(genericOther).label).toBe("使用了工具");
    expect(
      runningStepsSummary([
        mkTool("h1", "running", { action: "helper", target: "美术" }),
        mkTool("h2", "running", { action: "helper", target: "音效" }),
      ])?.label,
    ).toBe("2 个助手正在处理");
    expect(
      runningStepsSummary([
        mkTool("s1", "running", { action: "helper", name: "start", target: "SDK" }),
        mkTool("s2", "running", { action: "helper", name: "start", target: "UI" }),
      ])?.label,
    ).toBe("正在启动 2 个助手");
    expect(stepLine(mkTool("hf", "failed", { action: "helper", target: "美术" })).label).toBe("助手未能完成：美术");
    expect(stepLine(mkTool("hl", "done", { action: "helper", name: "start", target: "SDK" })).label).toBe("已启动助手：SDK");
    expect(
      stepsSummary([
        mkTool("h1", "done", { action: "helper", target: "美术" }),
        mkTool("h2", "done", { action: "helper", target: "音效" }),
      ]),
    ).toBe("2 个助手完成了任务");
    expect(
      stepsSummary([
        mkTool("u1", "done", { action: "helper", target: "美术", helper: { mode: "tracked", outcome: "unknown" } }),
        mkTool("u2", "done", { action: "helper", target: "音效", helper: { mode: "tracked", outcome: "unknown" } }),
      ]),
    ).toBe("2 个助手仍在后台运行");
    expect(
      stepsSummary([
        mkTool("s1", "done", { action: "helper", name: "start", target: "SDK" }),
        mkTool("s2", "done", { action: "helper", name: "start", target: "UI" }),
      ]),
    ).toBe("启动了 2 个助手");
    await i18n.setLanguage("en");

    // Lightweight DOM tree exercising real `instanceof HTMLElement`, `closest`, `contains`, and cross-pane focus isolation.
    class FakeEl {
      tagName: string;
      classes = new Set<string>();
      attrs = new Map<string, string>();
      isContentEditable = false;
      parent: FakeEl | null = null;
      children: FakeEl[] = [];
      isConnected = true;
      ownerDocument: { querySelector: (sel: string) => FakeEl | null; querySelectorAll: (sel: string) => FakeEl[]; defaultView: { getComputedStyle: () => { display: string; visibility: string } } };
      constructor(tag: string, ownerDocument: FakeEl["ownerDocument"], opts?: { classes?: string[]; attrs?: Record<string, string> }) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = ownerDocument;
        for (const c of opts?.classes ?? []) this.classes.add(c);
        for (const [k, v] of Object.entries(opts?.attrs ?? {})) this.attrs.set(k, v);
      }
      append(child: FakeEl) {
        child.parent = this;
        this.children.push(child);
        return child;
      }
      matches(selector: string): boolean {
        return selector.split(",").some((part) => {
          const s = part.trim();
          if (s === "[hidden]") return this.attrs.has("hidden");
          if (s === '[aria-hidden="true"]') return this.attrs.get("aria-hidden") === "true";
          if (s === "a[href]") return this.tagName === "A" && this.attrs.has("href");
          if (s.startsWith(".")) return this.classes.has(s.slice(1));
          if (s.startsWith("[role=")) return this.attrs.get("role") === s.slice(7, -2);
          return this.tagName === s.toUpperCase();
        });
      }
      closest(selector: string): FakeEl | null {
        return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
      }
      contains(node: FakeEl | null): boolean {
        for (let cur: FakeEl | null = node; cur; cur = cur.parent) if (cur === this) return true;
        return false;
      }
    }
    vi.stubGlobal("HTMLElement", FakeEl);
    let modalOpen = false;
    let popoverOpen = false;
    const cardsInDoc: FakeEl[] = [];
    const fakeDoc: FakeEl["ownerDocument"] = {
      querySelector: (sel) =>
        (sel === '[aria-modal="true"]' && modalOpen) || (sel === ".ui-popover, .model-picker" && popoverOpen)
          ? new FakeEl("div", fakeDoc)
          : null,
      querySelectorAll: (sel) => (sel === ".questionnaire-card" ? cardsInDoc : []),
      defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible" }) },
    };
    const body = new FakeEl("body", fakeDoc);
    const mainPane = body.append(new FakeEl("section", fakeDoc, { classes: ["agent-pane"] }));
    const mainCard = mainPane.append(new FakeEl("section", fakeDoc, { classes: ["questionnaire-card"] }));
    const denyBtn = mainCard.append(new FakeEl("button", fakeDoc));
    const composerInput = mainPane.append(new FakeEl("textarea", fakeDoc));
    const labPane = body.append(new FakeEl("section", fakeDoc, { classes: ["agent-pane"] }));
    const labDiv = labPane.append(new FakeEl("div", fakeDoc));
    const hiddenWrap = body.append(new FakeEl("div", fakeDoc, { attrs: { hidden: "" } }));
    const hiddenCard = hiddenWrap.append(new FakeEl("section", fakeDoc, { classes: ["questionnaire-card"] }));
    cardsInDoc.push(mainCard, hiddenCard);

    const makeKey = (over: Record<string, unknown> = {}) =>
      ({
        key: "Enter",
        defaultPrevented: false,
        repeat: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        target: body,
        ...over,
      }) as unknown as KeyboardEvent;

    expect(shouldHandleCardShortcut(makeKey(), mainCard as unknown as HTMLElement)).toBe(true);
    expect(shouldHandleCardShortcut(makeKey({ target: denyBtn }), mainCard as unknown as HTMLElement)).toBe(false);
    expect(shouldHandleCardShortcut(makeKey({ key: "y", target: denyBtn }), mainCard as unknown as HTMLElement)).toBe(true);
    expect(shouldHandleCardShortcut(makeKey({ target: composerInput }), mainCard as unknown as HTMLElement)).toBe(false);
    expect(shouldHandleCardShortcut(makeKey({ keyCode: 229 }), mainCard as unknown as HTMLElement)).toBe(false);
    expect(shouldHandleCardShortcut(makeKey({ repeat: true }), mainCard as unknown as HTMLElement)).toBe(false);
    expect(shouldHandleCardShortcut(makeKey(), hiddenCard as unknown as HTMLElement)).toBe(false);
    // Single visible card must still reject shortcuts originating inside another chat pane (e.g., Skill Lab).
    expect(shouldHandleCardShortcut(makeKey({ key: "y", target: labDiv }), mainCard as unknown as HTMLElement)).toBe(false);
    modalOpen = true;
    expect(shouldHandleCardShortcut(makeKey(), mainCard as unknown as HTMLElement)).toBe(false);
    modalOpen = false;
    // Open non-modal popovers or model picker must also block card hotkeys (y/a/n/1-9/Enter/Escape).
    popoverOpen = true;
    expect(shouldHandleCardShortcut(makeKey({ key: "y" }), mainCard as unknown as HTMLElement)).toBe(false);
    popoverOpen = false;
    // With two visible cards, body-level shortcuts are ambiguous and rejected while in-pane shortcuts target only that pane.
    const labCard = labPane.append(new FakeEl("section", fakeDoc, { classes: ["questionnaire-card"] }));
    cardsInDoc.push(labCard);
    expect(shouldHandleCardShortcut(makeKey({ target: body }), mainCard as unknown as HTMLElement)).toBe(false);
    expect(shouldHandleCardShortcut(makeKey({ target: mainPane }), mainCard as unknown as HTMLElement)).toBe(true);
    expect(shouldHandleCardShortcut(makeKey({ target: mainPane }), labCard as unknown as HTMLElement)).toBe(false);

    // splitRecommendedLabel extracts trailing recommendation markers for badges while keeping bare markers intact.
    expect(splitRecommendedLabel("Interactive demo (Recommended)")).toEqual({ label: "Interactive demo", badge: "Recommended" });
    expect(splitRecommendedLabel("交互式首屏（推荐）")).toEqual({ label: "交互式首屏", badge: "推荐" });
    expect(splitRecommendedLabel("标准模式 (推荐)")).toEqual({ label: "标准模式", badge: "推荐" });
    expect(splitRecommendedLabel("(Recommended)")).toEqual({ label: "(Recommended)" });
    expect(splitRecommendedLabel("Plain option")).toEqual({ label: "Plain option" });

    // scrollAffects only triggers for strict ancestors (or window/document), ignoring sibling transcript scrollers and self.
    const transcriptScroller = mainPane.append(new FakeEl("div", fakeDoc, { classes: ["agent-body"] }));
    const popoverList = body.append(new FakeEl("div", fakeDoc, { classes: ["model-picker-list"] }));
    expect(scrollAffects(transcriptScroller as unknown as EventTarget, composerInput as unknown as Element)).toBe(false);
    expect(scrollAffects(popoverList as unknown as EventTarget, composerInput as unknown as Element)).toBe(false);
    expect(scrollAffects(composerInput as unknown as EventTarget, composerInput as unknown as Element)).toBe(false);
    expect(scrollAffects(mainPane as unknown as EventTarget, composerInput as unknown as Element)).toBe(true);
    expect(scrollAffects(body as unknown as EventTarget, composerInput as unknown as Element)).toBe(true);
    expect(scrollAffects(null, composerInput as unknown as Element)).toBe(false);
    expect(scrollAffects(mainPane as unknown as EventTarget, null)).toBe(false);

    // sameTurnFileVersions keeps historical Turn memoization intact when unrelated project files change.
    const turnWithMedia = {
      user: { images: ["assets/ref.png"] },
      entries: [[{ files: ["assets/out.png"], step: { action: "read", target: "assets/in.png" } }]],
    };
    const v1 = new Map([
      ["assets/ref.png", "100-10"],
      ["assets/out.png", "200-20"],
      ["assets/in.png", "300-30"],
      ["src/game.ts", "400-40"],
    ]);
    const vUnrelated = new Map(v1);
    vUnrelated.set("src/game.ts", "401-42");
    const vMediaChanged = new Map(v1);
    vMediaChanged.set("assets/out.png", "201-25");
    expect(sameTurnFileVersions(turnWithMedia, v1, vUnrelated)).toBe(true);
    expect(sameTurnFileVersions(turnWithMedia, v1, vMediaChanged)).toBe(false);
  } finally {
    vi.doUnmock("virtual:changelog");
    vi.unstubAllGlobals();
  }
});

test("audio waveform sampling, bounded decoding, cancellation, and single-active playback", async () => {
  const audioWaveMod = (await import(path.join(import.meta.dirname, "../apps/web/src/audio-waveform.ts"))) as {
    CARD_WAVEFORM_BARS: number;
    VIEWER_WAVEFORM_BARS: number;
    sampleWaveformPeaks: (channels: readonly ArrayLike<number>[], barCount: number) => number[];
    downsampleWaveformPeaks: (peaks: readonly number[], barCount: number) => number[];
    formatAudioTime: (seconds: number | undefined, referenceDuration?: number) => string;
    audioFormatLabel: (fileName?: string) => string | undefined;
    cachedAudioWaveform: (url: string, barCount: number) => { peaks: number[]; duration: number } | null | undefined;
    loadAudioWaveform: (url: string, barCount: number, options?: { fileBytes?: number; signal?: AbortSignal }) => Promise<{ peaks: number[]; duration: number } | null>;
    claimAudioPlayback: (target: { pause(): void }) => void;
    confirmAudioPlayback: (target: { pause(): void }) => boolean;
    releaseAudioPlayback: (target: { pause(): void }) => void;
    isInteractiveSpaceTarget: (target: EventTarget | null) => boolean;
    resetAudioWaveformStateForTest: () => void;
  };
  audioWaveMod.resetAudioWaveformStateForTest();

  // 1. Alias-free sampling: silence stays flat, single-sample impulses and periodic tones never alias away.
  expect(audioWaveMod.sampleWaveformPeaks([new Float32Array(100)], 8)).toEqual([0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.12]);
  const impulse = new Float32Array(44_100);
  impulse[1] = 1;
  expect(Math.max(...audioWaveMod.sampleWaveformPeaks([impulse], audioWaveMod.CARD_WAVEFORM_BARS))).toBe(1);
  const tone1050Hz = new Float32Array(44_100);
  for (let i = 0; i < tone1050Hz.length; i++) tone1050Hz[i] = Math.sin((2 * Math.PI * 1050 * i) / 44_100);
  expect(Math.min(...audioWaveMod.sampleWaveformPeaks([tone1050Hz], audioWaveMod.CARD_WAVEFORM_BARS))).toBeGreaterThan(0.9);
  const transient = new Float32Array(80);
  transient[5] = 0.95;
  transient[45] = -0.25;
  const stereoRight = new Float32Array(80);
  stereoRight[65] = 0.5;
  const peaks = audioWaveMod.sampleWaveformPeaks([transient, stereoRight], 8);
  expect(peaks).toHaveLength(8);
  expect(peaks[0]).toBe(1);
  expect(peaks[6]!).toBeGreaterThan(peaks[4]!);
  expect(peaks[2]).toBe(0.12);
  // Downsampling canonical 144 peaks serves both 48-bar card and 72-bar viewer without re-decoding.
  const canonical = audioWaveMod.sampleWaveformPeaks([transient, stereoRight], 144);
  expect(audioWaveMod.downsampleWaveformPeaks(canonical, audioWaveMod.CARD_WAVEFORM_BARS)).toHaveLength(audioWaveMod.CARD_WAVEFORM_BARS);
  expect(audioWaveMod.downsampleWaveformPeaks(canonical, audioWaveMod.VIEWER_WAVEFORM_BARS)).toHaveLength(audioWaveMod.VIEWER_WAVEFORM_BARS);

  // 2. Formatting: sub-10s SFX use tenth-of-a-second precision; >=10s use m:ss.
  expect(audioWaveMod.formatAudioTime(0, 1.4)).toBe("0.0s");
  expect(audioWaveMod.formatAudioTime(0.42, 1.4)).toBe("0.4s");
  expect(audioWaveMod.formatAudioTime(1.4, 1.4)).toBe("1.4s");
  expect(audioWaveMod.formatAudioTime(4, 16)).toBe("0:04");
  expect(audioWaveMod.formatAudioTime(125, 180)).toBe("2:05");
  expect(audioWaveMod.formatAudioTime(undefined, 16)).toBe("0:00");
  expect(audioWaveMod.audioFormatLabel("sfx/wind.wav?v=123")).toBe("WAV");
  expect(audioWaveMod.audioFormatLabel("music/theme.ogg")).toBe("OGG");
  expect(audioWaveMod.audioFormatLabel("no-extension")).toBeUndefined();
  expect(audioWaveMod.isInteractiveSpaceTarget(null)).toBe(false);
  expect(audioWaveMod.isInteractiveSpaceTarget({ tagName: "DIV", closest: () => null } as unknown as EventTarget)).toBe(false);
  expect(audioWaveMod.isInteractiveSpaceTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
  expect(audioWaveMod.isInteractiveSpaceTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(true);
  expect(audioWaveMod.isInteractiveSpaceTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
  expect(audioWaveMod.isInteractiveSpaceTarget({ tagName: "DIV", closest: (sel: string) => (sel.includes("[role='slider']") ? {} : null) } as unknown as EventTarget)).toBe(true);

  // 3. Playback coordination: new claim pauses previous owner, and delayed onPlay from a preempted player cannot steal ownership.
  let pausedA = 0;
  let pausedB = 0;
  const playerA = { pause: () => { pausedA += 1; } };
  const playerB = { pause: () => { pausedB += 1; } };
  audioWaveMod.claimAudioPlayback(playerA);
  audioWaveMod.claimAudioPlayback(playerA);
  expect(pausedA).toBe(0);
  audioWaveMod.claimAudioPlayback(playerB);
  expect(pausedA).toBe(1);
  expect(pausedB).toBe(0);
  // Stale play event from A after B claimed playback pauses A again and keeps B playing.
  expect(audioWaveMod.confirmAudioPlayback(playerA)).toBe(false);
  expect(pausedA).toBe(2);
  expect(pausedB).toBe(0);
  expect(audioWaveMod.confirmAudioPlayback(playerB)).toBe(true);
  audioWaveMod.releaseAudioPlayback(playerB);
  expect(audioWaveMod.confirmAudioPlayback(playerA)).toBe(true);
  expect(pausedB).toBe(0);

  // 4. Shared ref-counted cancellation, single decode across card/viewer, streaming 20 MB cap, and transient error recovery.
  const origFetch = globalThis.fetch;
  const origOffline = (globalThis as Record<string, unknown>).OfflineAudioContext;
  let fetchCalls = 0;
  let decodeCalls = 0;
  let cancelledOversize = 0;
  let transientAttempts = 0;
  let releaseShared!: () => void;
  const sharedGate = new Promise<void>((resolve) => { releaseShared = resolve; });
  let offlineContexts = 0;
  try {
    (globalThis as Record<string, unknown>).OfflineAudioContext = class FakeOfflineAudioContext {
      constructor() {
        offlineContexts += 1;
      }
      async decodeAudioData() {
        decodeCalls += 1;
        const channel = new Float32Array(256);
        channel[10] = 0.8;
        return { numberOfChannels: 1, duration: 1.5, getChannelData: () => channel };
      }
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      fetchCalls += 1;
      if (url.endsWith("/shared.wav")) {
        await sharedGate;
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(new Uint8Array(64), { status: 200 });
      }
      if (url.endsWith("/strict.wav")) {
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(new Uint8Array(64), { status: 200 });
      }
      if (url.endsWith("/transient.wav")) {
        transientAttempts += 1;
        if (transientAttempts === 1) return new Response("unavailable", { status: 503 });
        return new Response(new Uint8Array(64), { status: 200 });
      }
      if (url.endsWith("/huge-stream.wav")) {
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1;
            controller.enqueue(new Uint8Array(5 * 1024 * 1024));
            if (emitted >= 10) controller.close();
          },
          cancel() {
            cancelledOversize += 1;
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // Shared in-flight request: aborting caller 1 keeps caller 2 alive and serves both 48-bar and 72-bar from one decode.
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = audioWaveMod.loadAudioWaveform("http://local/shared.wav", audioWaveMod.CARD_WAVEFORM_BARS, { signal: c1.signal });
    const p2 = audioWaveMod.loadAudioWaveform("http://local/shared.wav", audioWaveMod.VIEWER_WAVEFORM_BARS, { signal: c2.signal });
    c1.abort();
    expect(await p1).toBeNull();
    releaseShared();
    const viewerData = await p2;
    expect(viewerData?.peaks).toHaveLength(audioWaveMod.VIEWER_WAVEFORM_BARS);
    expect(viewerData?.duration).toBe(1.5);
    expect(audioWaveMod.cachedAudioWaveform("http://local/shared.wav", audioWaveMod.CARD_WAVEFORM_BARS)?.peaks).toHaveLength(audioWaveMod.CARD_WAVEFORM_BARS);
    expect(decodeCalls).toBe(1);

    // StrictMode immediate abort + remount starts a fresh request instead of inheriting the aborted promise.
    const strict1 = new AbortController();
    const sp1 = audioWaveMod.loadAudioWaveform("http://local/strict.wav", audioWaveMod.CARD_WAVEFORM_BARS, { signal: strict1.signal });
    strict1.abort();
    const sp2 = audioWaveMod.loadAudioWaveform("http://local/strict.wav", audioWaveMod.CARD_WAVEFORM_BARS);
    expect(await sp1).toBeNull();
    expect((await sp2)?.peaks).toHaveLength(audioWaveMod.CARD_WAVEFORM_BARS);

    // Transient 503 is not permanently cached as null, so the next view recovers cleanly.
    expect(await audioWaveMod.loadAudioWaveform("http://local/transient.wav", audioWaveMod.CARD_WAVEFORM_BARS)).toBeNull();
    expect(audioWaveMod.cachedAudioWaveform("http://local/transient.wav", audioWaveMod.CARD_WAVEFORM_BARS)).toBeUndefined();
    expect((await audioWaveMod.loadAudioWaveform("http://local/transient.wav", audioWaveMod.CARD_WAVEFORM_BARS))?.duration).toBe(1.5);

    // Streaming >20 MB without Content-Length cancels the body reader immediately instead of buffering everything.
    expect(await audioWaveMod.loadAudioWaveform("http://local/huge-stream.wav", audioWaveMod.CARD_WAVEFORM_BARS)).toBeNull();
    expect(cancelledOversize).toBe(1);
    expect(audioWaveMod.cachedAudioWaveform("http://local/huge-stream.wav", audioWaveMod.CARD_WAVEFORM_BARS)).toBeNull();
    expect(fetchCalls).toBeGreaterThanOrEqual(5);
    expect(offlineContexts).toBe(1);
  } finally {
    globalThis.fetch = origFetch;
    if (origOffline === undefined) delete (globalThis as Record<string, unknown>).OfflineAudioContext;
    else (globalThis as Record<string, unknown>).OfflineAudioContext = origOffline;
    audioWaveMod.resetAudioWaveformStateForTest();
  }
});

test("game-frame iframe policy blocks sensitive permissions on embedded frames and builds standalone URLs", async () => {
  const { EXAMPLE_IFRAME_ALLOW, GAME_IFRAME_ALLOW, GAME_IFRAME_SANDBOX, isNativeCommunityUrl, standalonePlayUrl } = await import(
    "../apps/web/src/game-frame.ts"
  );

  for (const policy of [GAME_IFRAME_ALLOW, EXAMPLE_IFRAME_ALLOW]) {
    expect(policy).not.toMatch(/\b(?:camera|microphone|geolocation|display-capture|clipboard-read)\b/i);
  }
  expect(GAME_IFRAME_SANDBOX).toContain("allow-orientation-lock");
  expect(GAME_IFRAME_SANDBOX).toContain("allow-scripts");
  expect(GAME_IFRAME_SANDBOX).toContain("allow-same-origin");

  expect(isNativeCommunityUrl("https://abcdefgh.ohmygame.zone/")).toBe(true);
  expect(isNativeCommunityUrl("https://play.custom-cloud.example/game/1")).toBe(false);
  expect(isNativeCommunityUrl("http://abcdefgh.ohmygame.zone/")).toBe(false);

  expect(standalonePlayUrl("https://abcdefgh.ohmygame.zone/")).toBe("https://abcdefgh.ohmygame.zone/?__omg_mode=standalone");
  expect(standalonePlayUrl("https://abcdefgh.ohmygame.zone/?room=42")).toBe("https://abcdefgh.ohmygame.zone/?room=42&__omg_mode=standalone");
  expect(standalonePlayUrl("https://play.custom-cloud.example/game/1")).toBe("https://play.custom-cloud.example/game/1");
  expect(standalonePlayUrl("http://localhost:51234/")).toBe("http://localhost:51234/");
});

test("command-search ranks multi-token and fuzzy queries, merges highlight ranges, and scopes recents", () => {
  expect(mergeRanges([{ start: 5, end: 8 }, { start: 1, end: 3 }, { start: 3, end: 5 }])).toEqual([{ start: 1, end: 8 }]);

  const exact = matchField("main.ts", "main.ts")!;
  const prefix = matchField("main.ts", "main")!;
  const boundary = matchField("src/main.ts", "main")!;
  const substring = matchField("domain.ts", "main")!;
  const fuzzy = matchField("player_controller.ts", "plct")!;
  expect(exact.score).toBeGreaterThan(prefix.score);
  expect(prefix.score).toBeGreaterThan(boundary.score);
  expect(boundary.score).toBeGreaterThan(substring.score);
  expect(substring.score).toBeGreaterThan(fuzzy.score);
  expect(boundary.ranges).toEqual([{ start: 4, end: 8 }]);
  expect(matchField("alpha ---------------- epsilon", "ae")).toBeUndefined();
  expect(matchField("settings", "x")).toBeUndefined();

  const commands: SearchableCommand[] = [
    { id: "page-home", group: "Go to", label: "Home", keywords: "home 首页" },
    { id: "project-rose", group: "Projects", label: "Rose Garden", subtitle: "rose-garden" },
    { id: "file-player", group: "Files & Assets", label: "player.ts", subtitle: "src/entities", keywords: "src/entities/player.ts", searchOnly: true },
    { id: "file-enemy", group: "Files & Assets", label: "enemy-player.ts", subtitle: "src/entities", keywords: "src/entities/enemy-player.ts", searchOnly: true },
    { id: "plugin-taptap", group: "Plugins", label: "TapTap Play", subtitle: "Publish web games", keywords: "taptap-play plugin 插件", searchOnly: true },
    { id: "action-share", group: "Actions", label: "Publish to the OhMyGame community", keywords: "share publish 分享 发布" },
  ];

  // Empty query hides searchOnly items except valid recents, and drops stale/out-of-context recent IDs.
  const empty = rankCommands(commands, "", {
    recentIds: ["missing-project-action", "plugin-taptap", "plugin-taptap", "page-home"],
    recentGroup: "Recent",
    maxRecent: 5,
  });
  expect(empty.map((entry) => `${entry.group}:${entry.command.id}`)).toEqual([
    "Recent:plugin-taptap",
    "Recent:page-home",
    "Projects:project-rose",
    "Actions:action-share",
  ]);

  // Multi-token AND across subtitle + label surfaces searchOnly files, with exact/prefix label match first and accurate highlight ranges.
  const fileHits = rankCommands(commands, "entities player");
  expect(fileHits.map((entry) => entry.command.id)).toEqual(["file-player", "file-enemy"]);
  expect(fileHits[0]?.labelRanges).toEqual([{ start: 0, end: 6 }]);
  expect(fileHits[0]?.subtitleRanges).toEqual([{ start: 4, end: 12 }]);

  // Bilingual keyword search & subsequence fuzzy matching work across hidden searchOnly items.
  expect(rankCommands(commands, "分享")[0]?.command.id).toBe("action-share");
  expect(rankCommands(commands, "ttp")[0]?.command.id).toBe("plugin-taptap");

  // maxResults cap is enforced globally before grouping so many weak file matches never crowd out an exact action match.
  expect(rankCommands(commands, "e", { maxResults: 2 })).toHaveLength(2);
  const crowded: SearchableCommand[] = [
    { id: "file-exact", group: "Files & Assets", label: "run", searchOnly: true },
    ...Array.from({ length: 10 }, (_, idx) => ({ id: `file-weak-${idx}`, group: "Files & Assets", label: `dir/x_run_${idx}.ts`, searchOnly: true })),
    { id: "action-exact", group: "Actions", label: "run" },
  ];
  expect(rankCommands(crowded, "run", { maxResults: 3 }).map((entry) => entry.command.id)).toContain("action-exact");
});

test("run-alert tracker clears viewed waiting badges, syncs cross-window reads, survives idle off, and preserves seenWaiting on resync", async () => {
  const { alertChatKey, createRunAlertTracker, sameAlertPath, selectProjectChatNotice } = await import("../apps/web/src/run-alert-state.ts");
  const routeOf = (root: string) => `/p/${encodeURIComponent(pathName(root))}`;

  expect(sameAlertPath("/p/My%20Game/", "/p/My Game")).toBe(true);

  const focused = createRunAlertTracker(routeOf);
  const background = createRunAlertTracker(routeOf);
  const project = "/work/My Game";
  const route = routeOf(project);

  // 1. Focused window directly observes completion -> emits readBroadcast so background window never stays stuck at 1,
  // regardless of whether the storage broadcast arrives before or after the SSE event.
  focused.onStatus({ chat: "c1", project, status: "working" });
  background.onStatus({ chat: "c1", project, status: "working" });
  const focusedDone = focused.onStatus({ chat: "c1", project, status: "idle" }, { eventId: 42, lookingAt: `${route}/` });
  expect(focusedDone.kind).toBeUndefined();
  expect(focusedDone.completed).toBe(true);
  expect(focusedDone.readBroadcast).toEqual({ where: route, id: 42 });
  expect(focused.badgeCount()).toBe(0);

  // Historical replays, failed turns, and stopped turns must not count as clean completed turns.
  focused.onStatus({ chat: "c-hist", project, status: "working" }, { historical: true });
  expect(focused.onStatus({ chat: "c-hist", project, status: "idle" }, { historical: true }).completed).toBeUndefined();
  focused.onStatus({ chat: "c-fail", project, status: "working" });
  focused.onItem({ chat: "c-fail", project, item: { id: "e1", kind: "note", about: "error", text: "boom", at: "2026-12-30T00:00:00Z" } });
  expect(focused.onStatus({ chat: "c-fail", project, status: "idle" }, { eventId: 43, lookingAt: route }).completed).toBeUndefined();
  focused.onStatus({ chat: "c-stop", project, status: "working" });
  focused.onItem({ chat: "c-stop", project, item: { id: "s1", kind: "note", about: "stopped", text: "Stopped", at: "2026-12-30T00:00:00Z" } });
  expect(focused.onStatus({ chat: "c-stop", project, status: "idle" }, { eventId: 44, lookingAt: route }).completed).toBeUndefined();

  // `stopped` follows project renames, clears on resync, and resets on clearAll so stale stop flags never misclassify later turns.
  focused.onStatus({ chat: "c-stop-rename", project, status: "working" });
  focused.onItem({ chat: "c-stop-rename", project, item: { id: "s2", kind: "note", about: "stopped", text: "Stopped", at: "2026-12-30T00:00:01Z" } });
  focused.onProjectRenamed(project, "/work/My Game Renamed");
  expect(focused.onStatus({ chat: "c-stop-rename", project: "/work/My Game Renamed", status: "idle" }, { eventId: 45, lookingAt: routeOf("/work/My Game Renamed") }).completed).toBeUndefined();
  focused.onStatus({ chat: "c-stop-resync", project, status: "working" });
  focused.onItem({ chat: "c-stop-resync", project, item: { id: "s3", kind: "note", about: "stopped", text: "Stopped", at: "2026-12-30T00:00:02Z" } });
  focused.onResync();
  focused.onStatus({ chat: "c-stop-resync", project, status: "working" });
  expect(focused.onStatus({ chat: "c-stop-resync", project, status: "idle" }, { eventId: 1, lookingAt: route }).completed).toBe(true);
  focused.onStatus({ chat: "c-stop-clear", project, status: "working" });
  focused.onItem({ chat: "c-stop-clear", project, item: { id: "s4", kind: "note", about: "stopped", text: "Stopped", at: "2026-12-30T00:00:03Z" } });
  focused.clearAll();
  focused.onStatus({ chat: "c-stop-clear", project, status: "working" });
  expect(focused.onStatus({ chat: "c-stop-clear", project, status: "idle" }, { eventId: 2, lookingAt: route }).completed).toBe(true);

  // Storage broadcast arrives BEFORE SSE in background window:
  background.clearPath(focusedDone.readBroadcast!.where, focusedDone.readBroadcast!.id);
  const bgDone = background.onStatus({ chat: "c1", project, status: "idle" }, { eventId: 42, lookingAt: "/" });
  expect(bgDone.kind).toBeUndefined();
  expect(background.badgeCount()).toBe(0);

  // SSE arrives BEFORE storage broadcast in background window, and a delayed older eventId must not erase a newer alert:
  background.onStatus({ chat: "c1b", project, status: "working" });
  expect(background.onStatus({ chat: "c1b", project, status: "idle" }, { eventId: 46, lookingAt: "/" }).kind).toBe("finished");
  expect(background.badgeCount()).toBe(1);
  expect(background.clearPath(route, 42)).toBe(false);
  expect(background.badgeCount()).toBe(1);
  expect(background.clearPath(route, 46)).toBe(true);
  expect(background.badgeCount()).toBe(0);

  // An eventId acknowledged on a different project must never suppress an alert on this project (e.g. after engine restart).
  background.clearPath("/p/Other%20Game", 47);
  background.onStatus({ chat: "c1c", project, status: "working" });
  expect(background.onStatus({ chat: "c1c", project, status: "idle" }, { eventId: 47, lookingAt: "/" }).kind).toBe("finished");
  expect(background.badgeCount()).toBe(1);
  expect(background.clearPath(route)).toBe(true);
  expect(background.badgeCount()).toBe(0);

  // 2. Unseen completion must survive an agent's idle-timeout `off` transition.
  background.onStatus({ chat: "c2", project, status: "working" }, { eventId: 48 });
  const unreadDone = background.onStatus({ chat: "c2", project, status: "idle" }, { eventId: 49, lookingAt: "/" });
  expect(unreadDone.kind).toBe("finished");
  expect(unreadDone.completed).toBe(true);
  expect(background.badgeCount()).toBe(1);
  background.onStatus({ chat: "c2", project, status: "off" }, { eventId: 50, lookingAt: "/" });
  expect(background.badgeCount()).toBe(1);
  expect(background.unread.has(alertChatKey(project, "c2"))).toBe(true);

  // Renaming the project updates unread's target route so visiting the new route clears the badge.
  const renamed = "/work/Space Quest";
  expect(background.onProjectRenamed(project, renamed)).toBe(true);
  expect(background.clearPath(routeOf(renamed))).toBe(true);
  expect(background.badgeCount()).toBe(0);

  // 3. Viewing a waiting chat clears the badge while keeping `waiting` populated, and resync + in-flight hydration preserves seenWaiting.
  background.onStatus({ chat: "c3", project: renamed, status: "working" }, { eventId: 51 });
  expect(background.onStatus({ chat: "c3", project: renamed, status: "waiting" }, { eventId: 52, lookingAt: "/" }).kind).toBe("question");
  expect(background.badgeCount()).toBe(1);
  expect(background.waiting.has(alertChatKey(renamed, "c3"))).toBe(true);
  expect(background.clearPath(routeOf(renamed))).toBe(true);
  expect(background.badgeCount()).toBe(0);
  expect(background.waiting.has(alertChatKey(renamed, "c3"))).toBe(true);

  background.onResync();
  // Resync retains working/waiting provisionally until hydrate reconciles them, avoiding false idle flickers.
  expect(background.waiting.has(alertChatKey(renamed, "c3"))).toBe(true);
  background.hydrate(
    [{ chat: "c3", project: renamed, status: "working" }],
    [{ chat: "c3", project: renamed, status: "waiting" }],
    "/",
  );
  expect(background.badgeCount()).toBe(0);
  expect(background.waiting.has(alertChatKey(renamed, "c3"))).toBe(true);

  // A new question after resuming `working` raises the badge again, survives hydration with its eventId intact,
  // and cannot be cleared by a delayed older acknowledgement.
  background.onStatus({ chat: "c3", project: renamed, status: "working" }, { eventId: 53 });
  expect(background.onStatus({ chat: "c3", project: renamed, status: "waiting" }, { eventId: 54, lookingAt: "/" }).kind).toBe("question");
  expect(background.badgeCount()).toBe(1);
  background.hydrate(
    [{ chat: "c3", project: renamed, status: "working" }],
    [{ chat: "c3", project: renamed, status: "waiting" }],
    "/",
  );
  expect(background.clearPath(routeOf(renamed), 52)).toBe(false);
  expect(background.badgeCount()).toBe(1);
  expect(background.clearPath(routeOf(renamed), 54)).toBe(true);
  expect(background.badgeCount()).toBe(0);

  // Historical working -> waiting replay on a focused project does not resurrect a viewed badge.
  focused.onStatus({ chat: "c4", project: renamed, status: "working" }, { historical: true, eventId: 55, lookingAt: routeOf(renamed) });
  focused.onStatus({ chat: "c4", project: renamed, status: "waiting" }, { historical: true, eventId: 56, lookingAt: routeOf(renamed) });
  expect(focused.badgeCount()).toBe(0);

  // 4. Identical chat IDs in two distinct projects remain completely isolated across live events, items, hydration, and renames.
  const dual = createRunAlertTracker(routeOf);
  const projA = "/work/my-game-44";
  const projB = "/work/breakwater-tactics";
  dual.onStatus({ chat: "88f3ca84", project: projA, status: "working" }, { eventId: 60, lookingAt: "/" });
  // Starting B's agent emits `idle` then `working` with the same chat ID: A must remain working throughout.
  dual.onStatus({ chat: "88f3ca84", project: projB, status: "idle" }, { eventId: 61, lookingAt: "/" });
  expect([...dual.working.values()]).toEqual([projA]);
  dual.onStatus({ chat: "88f3ca84", project: projB, status: "working" }, { eventId: 62, lookingAt: "/" });
  expect(new Set(dual.working.values())).toEqual(new Set([projA, projB]));
  // B fails independently; A remains working and its later completion is classified as finished (not failed).
  dual.onItem({ chat: "88f3ca84", project: projB, item: { id: "9", at: "2026-12-26T08:00:00Z", kind: "note", text: "boom", about: "error" } });
  expect(dual.onStatus({ chat: "88f3ca84", project: projB, status: "idle" }, { eventId: 63, lookingAt: "/" }).kind).toBe("failed");
  expect([...dual.working.values()]).toEqual([projA]);
  expect(dual.onStatus({ chat: "88f3ca84", project: projA, status: "idle" }, { eventId: 64, lookingAt: "/" }).kind).toBe("finished");
  expect(dual.working.size).toBe(0);
  expect(dual.badgeCount()).toBe(2);

  // Live waiting on a chat that already has an unread completion replaces unread so badgeCount never double-counts.
  expect(dual.onStatus({ chat: "88f3ca84", project: projA, status: "waiting" }, { eventId: 65, lookingAt: "/" }).kind).toBe("question");
  expect(dual.badgeCount()).toBe(2);

  // Hydrating both projects with the same chat ID preserves both and clears stale unread entries.
  dual.hydrate(
    [
      { chat: "88f3ca84", project: projA, status: "working" },
      { chat: "88f3ca84", project: projB, status: "working" },
    ],
    [],
    "/",
    100,
  );
  expect(new Set(dual.working.values())).toEqual(new Set([projA, projB]));
  expect(dual.unread.size).toBe(0);

  // Renaming a working project moves its composite working key cleanly.
  const projARenamed = "/work/blackreef-fps";
  expect(dual.onProjectRenamed(projA, projARenamed)).toBe(true);
  expect(new Set(dual.working.values())).toEqual(new Set([projARenamed, projB]));

  // An empty authoritative snapshot rejects delayed older historical replays (no ghost working chat).
  dual.hydrate([], [], "/", 120);
  dual.onStatus({ chat: "88f3ca84", project: projB, status: "working" }, { historical: true, eventId: 80, lookingAt: "/" });
  expect(dual.working.size).toBe(0);

  // 5. Same-project multi-chat isolation: viewing chat B on the project route must not swallow chat A's waiting/finished alerts,
  // and viewing null (Chat panel hidden or New Chat) clears neither chat.
  const multi = createRunAlertTracker(routeOf);
  const mp = "/work/frontier-fps";
  const mpRoute = routeOf(mp);
  multi.onStatus({ chat: "a", project: mp, status: "working" }, { eventId: 200, lookingAt: mpRoute, viewingChat: "b" });
  multi.onStatus({ chat: "b", project: mp, status: "working" }, { eventId: 201, lookingAt: mpRoute, viewingChat: "b" });
  // Chat B finishes while viewed -> observed directly, broadcasts chat-scoped read for "b" only.
  const bDone = multi.onStatus({ chat: "b", project: mp, status: "idle" }, { eventId: 202, lookingAt: mpRoute, viewingChat: "b" });
  expect(bDone.kind).toBeUndefined();
  expect(bDone.readBroadcast).toEqual({ where: mpRoute, chat: "b", id: 202 });
  // Chat A asks a question in the background while user is looking at chat B -> alerts and increments badge.
  const aAsk = multi.onStatus({ chat: "a", project: mp, status: "waiting" }, { eventId: 203, lookingAt: mpRoute, viewingChat: "b" });
  expect(aAsk.kind).toBe("question");
  expect(multi.badgeCount()).toBe(1);
  // Clearing "b" or null (hidden Chat panel) must leave chat A's unseen waiting alert intact.
  expect(multi.clearPath(mpRoute, 203, "b")).toBe(false);
  expect(multi.clearPath(mpRoute, undefined, null)).toBe(false);
  expect(multi.badgeCount()).toBe(1);
  // Switching to chat A marks chat A's waiting prompt seen.
  expect(multi.clearPath(mpRoute, undefined, "a")).toBe(true);
  expect(multi.badgeCount()).toBe(0);
  // Chat A resumes and finishes while Chat panel is hidden (`viewingChat: null`) -> becomes unread and alerts.
  multi.onStatus({ chat: "a", project: mp, status: "working" }, { eventId: 204, lookingAt: mpRoute, viewingChat: null });
  const aDone = multi.onStatus({ chat: "a", project: mp, status: "idle" }, { eventId: 205, lookingAt: mpRoute, viewingChat: null });
  expect(aDone.kind).toBe("finished");
  expect(multi.unread.has(alertChatKey(mp, "a"))).toBe(true);
  expect(multi.badgeCount()).toBe(1);
  // Switching to chat A clears its unread completion.
  expect(multi.clearPath(mpRoute, undefined, "a")).toBe(true);
  expect(multi.unread.has(alertChatKey(mp, "a"))).toBe(false);
  expect(multi.badgeCount()).toBe(0);

  // 5b. Hydration replaying `working -> idle` preserves unseen completions AND respects read watermarks.
  const hydrating = createRunAlertTracker(routeOf);
  hydrating.onStatus({ chat: "h1", project: mp, status: "working" }, { eventId: 300, lookingAt: "/" });
  hydrating.onStatus({ chat: "h1", project: mp, status: "idle" }, { eventId: 301, lookingAt: "/" });
  expect(hydrating.badgeCount()).toBe(1);
  hydrating.hydrate(
    [{ chat: "h1", project: mp, status: "working" }],
    [{ event: { chat: "h1", project: mp, status: "idle" }, id: 301 }],
    "/",
    300,
  );
  expect(hydrating.unread.has(alertChatKey(mp, "h1"))).toBe(true);
  expect(hydrating.badgeCount()).toBe(1);
  // Once acknowledged at event 301, a subsequent hydration replaying that same buffered idle must not resurrect it.
  expect(hydrating.clearPath(mpRoute, 301, "h1", mp)).toBe(true);
  hydrating.hydrate(
    [{ chat: "h1", project: mp, status: "working" }],
    [{ event: { chat: "h1", project: mp, status: "idle" }, id: 301 }],
    "/",
    300,
  );
  expect(hydrating.unread.has(alertChatKey(mp, "h1"))).toBe(false);
  expect(hydrating.badgeCount()).toBe(0);

  // 5c. Distinct projects sharing a folder basename and chat ID do not clear each other's alerts when `projectRoot` is supplied.
  const sameName = createRunAlertTracker(routeOf);
  const p1 = "/work/alpha/shared-game";
  const p2 = "/work/beta/shared-game";
  const sharedRoute = routeOf(p1);
  expect(sharedRoute).toBe(routeOf(p2));
  sameName.onStatus({ chat: "c1", project: p1, status: "working" }, { eventId: 400, lookingAt: "/" });
  sameName.onStatus({ chat: "c1", project: p2, status: "working" }, { eventId: 401, lookingAt: "/" });
  sameName.onStatus({ chat: "c1", project: p1, status: "idle" }, { eventId: 402, lookingAt: "/" });
  sameName.onStatus({ chat: "c1", project: p2, status: "idle" }, { eventId: 403, lookingAt: "/" });
  expect(sameName.badgeCount()).toBe(2);
  expect(sameName.clearPath(sharedRoute, 403, "c1", p1)).toBe(true);
  expect(sameName.unread.has(alertChatKey(p1, "c1"))).toBe(false);
  expect(sameName.unread.has(alertChatKey(p2, "c1"))).toBe(true);
  expect(sameName.badgeCount()).toBe(1);

  // 6. Project header chat pill prioritizes waiting > working > unread for background chats, and hides when only the visible chat is active.
  const unreadSet = new Set([alertChatKey(mp, "c")]);
  expect(
    selectProjectChatNotice({
      project: mp,
      chatVisible: true,
      currentChatId: "a",
      currentStatus: "working",
      chats: [{ id: "a", title: "Main", status: "working" }],
      unreadChats: new Set(),
    }),
  ).toBeUndefined();
  expect(
    selectProjectChatNotice({
      project: mp,
      chatVisible: true,
      currentChatId: "b",
      currentStatus: "idle",
      chats: [
        { id: "b", title: "Side", status: "idle" },
        { id: "a", title: "Main", status: "working" },
        { id: "d", title: "Needs OK", status: "waiting" },
        { id: "c", title: "Done", status: "idle" },
      ],
      unreadChats: unreadSet,
    }),
  ).toEqual({ kind: "waiting", chatId: "d", title: "Needs OK", count: 1, background: true });
  expect(
    selectProjectChatNotice({
      project: mp,
      chatVisible: true,
      currentChatId: "b",
      currentStatus: "idle",
      chats: [
        { id: "b", title: "Side", status: "idle" },
        { id: "a", title: "Main", status: "working" },
        { id: "c", title: "Done", status: "idle" },
      ],
      unreadChats: unreadSet,
    }),
  ).toEqual({ kind: "working", chatId: "a", title: "Main", count: 1, background: true });
  expect(
    selectProjectChatNotice({
      project: mp,
      chatVisible: true,
      currentChatId: "b",
      currentStatus: "idle",
      chats: [
        { id: "b", title: "Side", status: "idle" },
        { id: "c", title: "Done", status: "idle" },
      ],
      unreadChats: unreadSet,
    }),
  ).toEqual({ kind: "unread", chatId: "c", title: "Done", count: 1, background: true });
  // When the Chat panel is hidden and the current chat is idle, a waiting sibling still surfaces with its exact chatId.
  expect(
    selectProjectChatNotice({
      project: mp,
      chatVisible: false,
      currentChatId: "b",
      currentStatus: "idle",
      chats: [
        { id: "b", title: "Side", status: "idle" },
        { id: "a", title: "Main", status: "waiting" },
      ],
      unreadChats: new Set(),
    }),
  ).toEqual({ kind: "waiting", chatId: "a", title: "Main", count: 1, background: true });
});

test("projectClient caches per root, canManageHost follows x-omg-access, sameUser checks fields, and reconcileProjects preserves unchanged references", async () => {
  vi.stubGlobal("document", { readyState: "complete" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.stubGlobal("location", { hostname: "omg.example.com" });
  let mockAccess = "local";
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ protocolVersion: 1, engineVersion: "0.0.0-test", entries: [] }), { status: 200, headers: { "content-type": "application/json", "x-omg-access": mockAccess } }));
  vi.doMock("virtual:changelog", () => ({ version: "0.0.0-test", entries: [] }));
  try {
    const loadWeb = <T,>(rel: string): Promise<T> => import(path.join(import.meta.dirname, rel)) as Promise<T>;
    const { canManageHost, engine: webEngine, hostAccessScope, isLocal, projectClient } = await loadWeb<{
      canManageHost: () => boolean;
      engine: { catalog: () => Promise<unknown> };
      hostAccessScope: () => "local" | "lan" | undefined;
      isLocal: () => boolean;
      projectClient: (root: string) => unknown;
    }>("../apps/web/src/engine.ts");
    const { followChoices, keepChoice, keepChoicesHere, readChoice } = await loadWeb<{
      followChoices: (
        onEvents: (listener: (event: unknown) => void) => () => void,
        onSettled?: (state: string) => void,
        onResync?: (listener: () => void) => () => void,
      ) => () => void;
      keepChoice: (key: string, value: string | null) => void;
      keepChoicesHere: () => void;
      readChoice: (key: string) => string | null;
    }>("../apps/web/src/choices.ts");
    const { sameUser } = await loadWeb<{ sameUser: (a: Record<string, unknown> | null | undefined, b: Record<string, unknown> | null | undefined) => boolean }>("../apps/web/src/pages/account.tsx");
    const { reconcileProjects } = await loadWeb<{ reconcileProjects: <T>(prev: T[] | undefined, next: T[]) => T[] }>("../apps/web/src/shell.tsx");

    // Remote domain (`isLocal() === false`) starts with unknown scope (`undefined`), gains host-management access
    // once the engine confirms `x-omg-access: local`, and loses it on `x-omg-access: lan` (paired phone) (#2134).
    expect(isLocal()).toBe(false);
    expect(hostAccessScope()).toBeUndefined();
    expect(canManageHost()).toBe(false);
    await webEngine.catalog();
    expect(isLocal()).toBe(false);
    expect(hostAccessScope()).toBe("local");
    expect(canManageHost()).toBe(true);
    mockAccess = "lan";
    await webEngine.catalog();
    expect(hostAccessScope()).toBe("lan");
    expect(canManageHost()).toBe(false);

    // Entering followChoices() after keepChoicesHere() must re-enable outgoing PUT /v1/ui writes.
    const uiPuts: Record<string, string | null>[] = [];
    const uiStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return uiStore.size; },
      key: (i: number) => [...uiStore.keys()][i] ?? null,
      getItem: (k: string) => uiStore.get(k) ?? null,
      setItem: (k: string, v: string) => { uiStore.set(k, v); },
      removeItem: (k: string) => { uiStore.delete(k); },
    });
    vi.stubGlobal("dispatchEvent", () => true);
    let uiEventId = 50;
    let failUiGet = false;
    let holdUiGet: (() => void) | undefined;
    let uiEventListener: ((event: unknown) => void) | undefined;
    let resyncListener: (() => void) | undefined;
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      if (String(url) === "/v1/ui" && init?.method === "PUT") {
        uiPuts.push((JSON.parse(String(init.body)) as { values: Record<string, string | null> }).values);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (holdUiGet) {
        const release = holdUiGet;
        holdUiGet = undefined;
        await new Promise<void>((resolve) => {
          holdUiGet = () => {
            release();
            resolve();
          };
        });
      }
      if (failUiGet) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ values: { "omg.choicesMoved": "1" }, event: uiEventId }), { status: 200, headers: { "content-type": "application/json" } });
    });
    keepChoicesHere();
    let settled = "";
    const stopFollow = followChoices(
      (listener) => {
        uiEventListener = listener;
        return () => { uiEventListener = undefined; };
      },
      (state) => { settled = state; },
      (listener) => {
        resyncListener = listener;
        return () => { resyncListener = undefined; };
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe("synced");
    keepChoice("omg.onboarding", "done");
    await new Promise((r) => setTimeout(r, 250));
    // After an engine restart (resync), event IDs restart from 1; followChoices must reset its watermark and apply new ui.changed events.
    uiEventId = 1;
    resyncListener?.();
    await new Promise((r) => setTimeout(r, 20));
    uiEventListener?.({ id: 2, type: "ui.changed", data: { values: { "omg.starPromptDismissed": "1" } } });
    expect(readChoice("omg.starPromptDismissed")).toBe("1");
    // Overlapping resyncs where the latest resync fails after an engine restart must never stall or drop restarted low event IDs.
    uiEventId = 500;
    resyncListener?.();
    await new Promise((r) => setTimeout(r, 20));
    holdUiGet = () => {};
    resyncListener?.();
    const releaseFirstResync = holdUiGet;
    holdUiGet = undefined;
    failUiGet = true;
    resyncListener?.();
    uiEventListener?.({ id: 1, type: "ui.changed", data: { values: { "omg.starPromptDismissed": null } } });
    await new Promise((r) => setTimeout(r, 20));
    releaseFirstResync?.();
    failUiGet = false;
    expect(readChoice("omg.starPromptDismissed")).toBeNull();
    uiEventListener?.({ id: 2, type: "ui.changed", data: { values: { "omg.starPromptDismissed": "1" } } });
    expect(readChoice("omg.starPromptDismissed")).toBe("1");
    stopFollow();
    expect(uiPuts).toContainEqual({ "omg.onboarding": "done" });

    const a1 = projectClient("/tmp/proj-a");
    const a2 = projectClient("/tmp/proj-a");
    const b1 = projectClient("/tmp/proj-b");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);

    expect(sameUser(null, null)).toBe(true);
    expect(sameUser(null, { id: "u1" })).toBe(false);
    expect(sameUser({ id: "u1", name: "Alice", email: "a@b.c", avatarUrl: "https://x/1.png" }, { id: "u1", name: "Alice", email: "a@b.c", avatarUrl: "https://x/1.png" })).toBe(true);
    expect(sameUser({ id: "u1", name: "Alice" }, { id: "u1", name: "Bob" })).toBe(false);
    expect(sameUser({ id: "u1", avatarUrl: "https://x/1.png" }, { id: "u1", avatarUrl: "https://x/2.png" })).toBe(false);

    const initial = [
      { name: "alpha", root: "/tmp/alpha", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", symbol: { icon: "star", tone: 1 } },
      { name: "beta", root: "/tmp/beta", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", plugin: true as const, pluginInfo: { name: "beta", displayName: { en: "Beta" } } },
    ];
    // Identical fresh objects keep the exact previous array reference.
    const unchanged = reconcileProjects(initial, [
      { name: "alpha", root: "/tmp/alpha", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", symbol: { icon: "star", tone: 1 } },
      { name: "beta", root: "/tmp/beta", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", plugin: true as const, pluginInfo: { name: "beta", displayName: { en: "Beta" } } },
    ]);
    expect(unchanged).toBe(initial);

    // When only one project changes (including nested fields), unchanged siblings still reuse their previous object references.
    const partial = reconcileProjects(initial, [
      { name: "alpha", root: "/tmp/alpha", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", symbol: { icon: "star", tone: 1 } },
      { name: "beta", root: "/tmp/beta", missing: false, addedAt: "2026-01-01", lastUsedAt: "2026-01-02", plugin: true as const, pluginInfo: { name: "beta", displayName: { en: "Beta 2" } } },
    ]);
    expect(partial).not.toBe(initial);
    expect(partial[0]).toBe(initial[0]);
    expect(partial[1]).not.toBe(initial[1]);
  } finally {
    vi.doUnmock("virtual:changelog");
    vi.unstubAllGlobals();
  }
});

test("project refresh primitives gate reloads across turns, coalesce bursts, and scope file-change refreshes", async () => {
  const {
    affectedLazyDirs,
    classifyProjectChange,
    createCoalescedLoader,
    createDeferredReloader,
    fileChangeTouchesPath,
    hasPathPrefix,
    reconcileSelectedPath,
    shouldReloadPluginBuilder,
    shouldReloadSkillContent,
    shouldReloadSkillStudio,
  } = await import("../apps/web/src/pages/project-refresh.ts");

  vi.useFakeTimers();
  try {
    let reloads = 0;
    const gate = createDeferredReloader({ blocked: true, settleMs: 450, onReload: () => reloads++ });

    // Unblocking with no pending changes never triggers a spurious reload.
    gate.setBlocked(false);
    vi.advanceTimersByTime(1000);
    expect(reloads).toBe(0);

    // Unblocked external edits reload immediately.
    gate.notify();
    expect(reloads).toBe(1);

    // Active turn / unhydrated / recording blocks reloads, and a late watcher event right after turn end merges into one reload.
    gate.setBlocked(true);
    gate.notify();
    gate.notify();
    expect(reloads).toBe(1);
    gate.setBlocked(false);
    vi.advanceTimersByTime(300);
    expect(reloads).toBe(1);
    gate.notify(); // Late watcher event arriving 300 ms after turn end coalesces with the pending turn-end reload.
    expect(reloads).toBe(2);
    vi.advanceTimersByTime(500);
    expect(reloads).toBe(2);

    // If a queued follow-up turn re-blocks before settleMs expires, the pending reload stays deferred until it ends.
    gate.setBlocked(true);
    gate.notify();
    gate.setBlocked(false);
    vi.advanceTimersByTime(200);
    gate.setBlocked(true);
    vi.advanceTimersByTime(1000);
    expect(reloads).toBe(2);
    gate.setBlocked(false);
    vi.advanceTimersByTime(450);
    expect(reloads).toBe(3);

    // Manual reload (`markReloaded`) cancels any queued auto-reload.
    gate.setBlocked(true);
    gate.notify();
    gate.setBlocked(false);
    gate.markReloaded();
    vi.advanceTimersByTime(1000);
    expect(reloads).toBe(3);
    gate.dispose();
  } finally {
    vi.useRealTimers();
  }

  // Coalesced loader runs at most one in-flight call plus one trailing call for bursts, and cancels trailing runs on dispose.
  let runs = 0;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => (releaseFirst = resolve));
  const loader = createCoalescedLoader(async () => {
    runs++;
    if (runs === 1) await firstPending;
  });
  const p1 = loader.trigger();
  void loader.trigger();
  void loader.trigger();
  void loader.trigger();
  expect(runs).toBe(1);
  releaseFirst();
  await p1;
  expect(runs).toBe(2);

  let disposedRuns = 0;
  const activeChecks: boolean[] = [];
  let releaseDisposed!: () => void;
  const secondPending = new Promise<void>((resolve) => (releaseDisposed = resolve));
  const disposedLoader = createCoalescedLoader(async (active) => {
    disposedRuns++;
    activeChecks.push(active());
    await secondPending;
    activeChecks.push(active());
  });
  const p2 = disposedLoader.trigger();
  void disposedLoader.trigger();
  disposedLoader.dispose();
  // Triggering after disposal is a no-op and never interferes with a fresh replacement loader.
  await disposedLoader.trigger();
  let replacementRuns = 0;
  let replacementActiveAfterAwait = false;
  const replacementLoader = createCoalescedLoader(async (active) => {
    replacementRuns++;
    await Promise.resolve();
    replacementActiveAfterAwait = active();
  });
  await replacementLoader.trigger();
  releaseDisposed();
  await p2;
  expect(disposedRuns).toBe(1);
  expect(activeChecks).toEqual([true, false]);
  expect(replacementRuns).toBe(1);
  expect(replacementActiveAfterAwait).toBe(true);

  // Scoped `project.changed` classification skips Assets for pure code edits, skips Files/Git for `.ohmygame/*` media,
  // and conservatively refreshes everything on truncated or empty batches.
  expect(classifyProjectChange({ files: ["src/game.ts", "styles/app.css"] })).toEqual({ files: true, assets: false, git: true });
  expect(classifyProjectChange({ files: ["sprites/hero.png"] })).toEqual({ files: true, assets: true, git: true });
  expect(classifyProjectChange({ files: ["sprites"] })).toEqual({ files: true, assets: true, git: true });
  expect(classifyProjectChange({ files: [".ohmygame/media/shot.webp", ".ohmygame/assets.json"] })).toEqual({ files: false, assets: true, git: false });
  expect(
    classifyProjectChange({
      files: Array.from({ length: 20 }, (_, index) => `.ohmygame/media/file-${index}.png`),
      truncated: true,
    }),
  ).toEqual({ files: true, assets: true, git: true });
  expect(classifyProjectChange({ files: [] })).toEqual({ files: true, assets: true, git: true });

  // Lazy directories & GitDiff target only affected paths unless truncated or empty.
  const openDirs = new Set(["dist", ".ohmygame", "src"]);
  const lazyDirs = new Set(["dist", ".ohmygame"]);
  expect(affectedLazyDirs(openDirs, lazyDirs, { files: ["src/game.ts"] })).toEqual([]);
  expect(affectedLazyDirs(openDirs, lazyDirs, { files: [".ohmygame/media/a.png"] })).toEqual([".ohmygame"]);
  expect(affectedLazyDirs(openDirs, lazyDirs, { truncated: true })).toEqual(["dist", ".ohmygame"]);
  expect(fileChangeTouchesPath({ files: ["src/other.ts"] }, "src/game.ts")).toBe(false);
  expect(fileChangeTouchesPath({ files: ["src/game.ts"] }, "src/game.ts")).toBe(true);
  expect(fileChangeTouchesPath({ files: ["src"] }, "src/game.ts")).toBe(true);
  expect(fileChangeTouchesPath({ truncated: true }, "src/game.ts")).toBe(true);

  // Direct-open reconciliation detects newly created hidden roots and stale expanded hidden ancestors.
  const visibleFiles = new Set(["src/main.ts", "index.html"]);
  const hiddenRoots = new Set(["dist", "src/.tmp"]);
  expect(hasPathPrefix("dist/open/README.html", hiddenRoots)).toBe(true);
  expect(hasPathPrefix("dist2/open/README.html", hiddenRoots)).toBe(false);
  expect(hasPathPrefix("src/.tmp/cache/a.txt", hiddenRoots)).toBe(true);
  // Already visible in default scan -> no refresh needed.
  expect(reconcileSelectedPath("src/main.ts", visibleFiles, hiddenRoots, new Map())).toEqual({ needsRootRefresh: false });
  // Newly created top-level hidden folder not yet in `hiddenSet` -> trigger root scan once.
  expect(reconcileSelectedPath("dist/open/README.html", visibleFiles, new Set(), new Map())).toEqual({ needsRootRefresh: true });
  // Known hidden root not yet loaded -> normal lazy expansion handles it.
  expect(reconcileSelectedPath("dist/open/README.html", visibleFiles, hiddenRoots, new Map())).toEqual({ needsRootRefresh: false });
  // Expanded hidden root missing newly created subfolder -> reload that stale dir.
  expect(
    reconcileSelectedPath(
      "dist/open/README.html",
      visibleFiles,
      hiddenRoots,
      new Map([["dist", { files: [{ path: "dist/index.html" }], folders: [] }]]),
    ),
  ).toEqual({ needsRootRefresh: false, staleDir: "dist" });
  // Expanded hidden subfolder missing newly created file -> reload the deeper stale dir.
  expect(
    reconcileSelectedPath(
      "dist/open/README.html",
      visibleFiles,
      hiddenRoots,
      new Map([
        ["dist", { files: [], folders: ["dist/open"] }],
        ["dist/open", { files: [], folders: [] }],
      ]),
    ),
  ).toEqual({ needsRootRefresh: false, staleDir: "dist/open" });
  // Expanded hidden subfolder already contains target -> no reload needed.
  expect(
    reconcileSelectedPath(
      "dist/open/README.html",
      visibleFiles,
      hiddenRoots,
      new Map([
        ["dist", { files: [], folders: ["dist/open"] }],
        ["dist/open", { files: [{ path: "dist/open/README.html" }], folders: [] }],
      ]),
    ),
  ).toEqual({ needsRootRefresh: false });
  // Nested hidden folder skips non-hidden parent (`src`) when checking loaded lazy dirs.
  expect(
    reconcileSelectedPath(
      "src/.tmp/sub/file.txt",
      visibleFiles,
      hiddenRoots,
      new Map([["src/.tmp", { files: [], folders: [] }]]),
    ),
  ).toEqual({ needsRootRefresh: false, staleDir: "src/.tmp" });

  // Skill Studio and PluginBuilder filters skip unrelated changes while keeping renames, sandbox, and truncated updates.
  expect(shouldReloadSkillStudio({ files: ["README.md"] }, "skills")).toBe(false);
  expect(shouldReloadSkillStudio({ files: ["skills/demo/SKILL.md"] }, "skills")).toBe(true);
  expect(shouldReloadSkillStudio({ files: ["sandbox/index.html"] }, "skills")).toBe(true);
  expect(shouldReloadSkillStudio({ files: ["ohmygame.json"] }, "skills")).toBe(true);
  expect(shouldReloadSkillStudio({ files: ["README.md"], truncated: true }, "skills")).toBe(true);

  const { shouldReloadPluginStudio } = await import("../apps/web/src/pages/project-refresh.ts");
  expect(shouldReloadPluginStudio({ files: ["README.md"] }, "plugin")).toBe(false);
  expect(shouldReloadPluginStudio({ files: ["plugin/omg-plugin.json"] }, "plugin")).toBe(true);
  expect(shouldReloadPluginStudio({ files: ["sandbox/index.html"] }, "plugin")).toBe(true);

  // `reconcileOwnPages` drops deleted/renamed ghost `page:<id>` tabs while opening newly added pages cleanly.
  const { defaultLayout, reconcileOwnPages } = await import("../apps/web/src/pages/panel-layout.ts");
  const startLayout = defaultLayout("plugin", ["page:old", "page:keep"]);
  const afterRename = reconcileOwnPages(startLayout, new Set(["old", "keep"]), ["keep", "fresh"]);
  expect(afterRename.center.panels).toEqual(["page:keep", "plugin", "page:fresh"]);
  expect(afterRename.center.active).toBe("page:keep");
  const afterRemoveAll = reconcileOwnPages(afterRename, new Set(["keep", "fresh"]), []);
  expect(afterRemoveAll.center.panels).toEqual(["plugin"]);
  expect(afterRemoveAll.center.active).toBe("plugin");
  const afterReAdd = reconcileOwnPages(afterRemoveAll, new Set(), ["reborn"]);
  expect(afterReAdd.center.panels).toEqual(["plugin", "page:reborn"]);
  expect(afterReAdd.center.active).toBe("page:reborn");

  expect(shouldReloadSkillContent({ files: ["sandbox/index.html"] }, "skills/demo/SKILL.md")).toBe(false);
  expect(shouldReloadSkillContent({ files: ["skills/other/SKILL.md"] }, "skills/demo/SKILL.md")).toBe(false);
  expect(shouldReloadSkillContent({ files: ["skills/demo/SKILL.md"] }, "skills/demo/SKILL.md")).toBe(true);
  expect(shouldReloadSkillContent({ files: ["skills/demo/README.zh-CN.md"] }, "skills/demo/README.zh-CN.md")).toBe(true);
  expect(shouldReloadSkillContent({ files: ["skills/demo/SKILL.md"] }, "skills/demo/README.zh-CN.md")).toBe(false);
  expect(shouldReloadSkillContent({ files: ["skills/demo"] }, "skills/demo/SKILL.md")).toBe(true);

  // Skill Studio document discovery, locale-first default selection, and per-document unsaved draft reconciliation.
  const { isSkillReadmeFile, skillReadmeLocale } = await import("../packages/protocol/src/index.ts");
  const { mergeLines } = await import("../packages/engine/src/core/line-diff.ts");
  const {
    cleanSkillReadme,
    clearDocDraft,
    defaultSkillStudioDocument,
    finishDocSave,
    isDocDraftDirty,
    marketReadmeCacheKey,
    reconcileDocDraft,
    skillLocaleDisplayName,
    skillStudioDocuments,
    stripSkillFrontmatter,
    updateDocDraft,
  } = await import("../apps/web/src/pages/skill-docs.ts");
  expect(skillStudioDocuments(["SKILL.md", "cover.webp", "references/README.md"], "zh-CN")).toEqual(["SKILL.md"]);
  expect(
    skillStudioDocuments(
      [
        "SKILL.md",
        "README.zh-CN.md",
        "README.md",
        "README.ja.md",
        "README.draft.md",
        "README.foo.bar.md",
        "references/README.md",
      ],
      "zh-CN",
      ["README.ko.md", "README.zh-CN.md"],
    ),
  ).toEqual(["README.zh-CN.md", "README.md", "README.ja.md", "README.ko.md", "SKILL.md"]);
  expect(defaultSkillStudioDocument(["SKILL.md", "README.md", "README.zh-CN.md"], "zh-CN")).toBe("README.zh-CN.md");
  expect(defaultSkillStudioDocument(["SKILL.md", "README.md", "README.zh-CN.md"], "en")).toBe("README.md");
  expect(defaultSkillStudioDocument(["SKILL.md", "README.zh-CN.md"], "en")).toBe("SKILL.md");
  // Empty / unreadable READMEs are skipped in favor of the next readable README or SKILL.md.
  expect(defaultSkillStudioDocument(["SKILL.md", "README.md", "README.zh-CN.md"], "zh-CN", ["README.md"])).toBe("README.md");
  expect(defaultSkillStudioDocument(["SKILL.md", "README.zh-CN.md"], "zh-CN", [])).toBe("SKILL.md");
  expect(skillLocaleDisplayName("zh-CN", "zh-CN")).toBe("简体中文");
  expect(skillLocaleDisplayName("zh-CN", "en")).toBe("Simplified Chinese");
  expect(skillLocaleDisplayName("ja", "zh-CN")).toBe("日语");
  expect(skillReadmeLocale("README.zh-CN.md")).toBe("zh-CN");
  expect(skillReadmeLocale("README.md")).toBeUndefined();
  expect(skillReadmeLocale("SKILL.md")).toBeUndefined();
  expect(isSkillReadmeFile("README.en.md")).toBe(true);
  expect(isSkillReadmeFile("README.draft.md")).toBe(false);
  expect(stripSkillFrontmatter("\uFEFF---\nname: demo\n---\n\n# Body\n")).toBe("\n# Body\n");
  expect(cleanSkillReadme("![Cover](cover.webp)\n\nSee [guide](references/a.md) and [web](https://ohmygame.ai).")).toBe(
    "See guide and [web](https://ohmygame.ai).",
  );
  // Drafts track each document independently with its original merge base and survive concurrent typing during save.
  const keySkill = "/studio\0skills/demo/SKILL.md";
  const keyZh = "/studio\0skills/demo/README.zh-CN.md";
  let drafts = updateDocDraft({}, keySkill, "v1-edit", "v1");
  drafts = updateDocDraft(drafts, keyZh, "中文修改", "中文原文");
  expect(drafts[keySkill]).toEqual({ content: "v1-edit", base: "v1" });
  expect(drafts[keyZh]).toEqual({ content: "中文修改", base: "中文原文" });
  expect(isDocDraftDirty(drafts[keySkill], "v1")).toBe(true);
  expect(isDocDraftDirty(drafts[keySkill], "v1-edit")).toBe(false);
  expect(isDocDraftDirty(drafts[keyZh], undefined)).toBe(true);
  // Typing more while saving keeps `base` at `savedContent` (the exact snapshot post-save typing branched from) so
  // concurrent AI edits merged into `writtenContent` are 3-way-merged or surfaced as conflicts instead of deleted.
  const origDoc = "line1\nline2\nline3\n";
  const userSave1 = "line1\nline2\nline3-user\n";
  const aiDisk = "line1-ai\nline2\nline3\n";
  const mergedWrite = mergeLines(origDoc, aiDisk, userSave1)!;
  expect(mergedWrite).toBe("line1-ai\nline2\nline3-user\n");
  let mergedDrafts = updateDocDraft({}, keyZh, userSave1, origDoc);
  // Author keeps typing line 4 while the merged save is in flight.
  const userExtra = "line1\nline2\nline3-user\nline4-more\n";
  mergedDrafts = updateDocDraft(mergedDrafts, keyZh, userExtra, origDoc, true);
  mergedDrafts = finishDocSave(mergedDrafts, keyZh, userSave1, mergedWrite);
  expect(mergedDrafts[keyZh]).toEqual({ content: userExtra, base: userSave1 });
  expect(mergeLines(mergedDrafts[keyZh]!.base, mergedWrite, mergedDrafts[keyZh]!.content)).toBe(
    "line1-ai\nline2\nline3-user\nline4-more\n",
  );
  // If post-save typing instead touches the same line AI edited, the next save conflicts instead of silently overwriting.
  const userConflictingExtra = "line1-user\nline2\nline3-user\n";
  expect(mergeLines(mergedDrafts[keyZh]!.base, mergedWrite, userConflictingExtra)).toBeUndefined();
  // When untouched during a merged save, the draft clears cleanly so the editor adopts the merged result.
  expect(finishDocSave(updateDocDraft({}, keyZh, userSave1, origDoc), keyZh, userSave1, mergedWrite)).toEqual({});
  // External convergence clears a matching draft when idle, and never clears while a save is in flight.
  expect(reconcileDocDraft(drafts, keySkill, "v1-edit")).toEqual({ [keyZh]: { content: "中文修改", base: "中文原文" } });
  expect(reconcileDocDraft(drafts, keySkill, "v1-edit", true)).toBe(drafts);
  // Editing back to a newer disk version while idle clears the draft even when disk diverged from the original base.
  expect(updateDocDraft(drafts, keySkill, "v2-disk", "v2-disk")).toEqual({ [keyZh]: { content: "中文修改", base: "中文原文" } });
  // Undoing back to original content while a save is in flight preserves the undo and rebases it onto the saved snapshot.
  let undoDrafts = updateDocDraft({}, keyZh, "B", "A");
  undoDrafts = updateDocDraft(undoDrafts, keyZh, "A", "A", true);
  expect(undoDrafts[keyZh]).toEqual({ content: "A", base: "A" });
  undoDrafts = finishDocSave(undoDrafts, keyZh, "B");
  expect(undoDrafts[keyZh]).toEqual({ content: "A", base: "B" });
  expect(isDocDraftDirty(undoDrafts[keyZh], "B")).toBe(true);
  expect(clearDocDraft(drafts, keySkill)).toEqual({ [keyZh]: { content: "中文修改", base: "中文原文" } });
  // Reverting edits back to original disk & base while idle clears the draft automatically.
  expect(updateDocDraft(updateDocDraft({}, keySkill, "temp", "orig"), keySkill, "orig", "orig")).toEqual({});

  // Market README cache keys stay isolated per entry & full candidate list even when two entries share a missing locale URL.
  const keyA = marketReadmeCacheKey(
    { kind: "skill", id: "pub/a", readme: "https://cdn.example/a.md", readmes: { "zh-CN": "https://cdn.example/missing.zh.md" } },
    "zh-CN",
  );
  const keyB = marketReadmeCacheKey(
    { kind: "skill", id: "pub/b", readme: "https://cdn.example/b.md", readmes: { "zh-CN": "https://cdn.example/missing.zh.md" } },
    "zh-CN",
  );
  expect(keyA).toBeTruthy();
  expect(keyB).toBeTruthy();
  expect(keyA).not.toBe(keyB);

  expect(shouldReloadPluginBuilder({ startup: true, name: "demo" }, "demo", "demo", false)).toBe(false);
  expect(shouldReloadPluginBuilder({ name: "other" }, "demo", "demo", false)).toBe(false);
  expect(shouldReloadPluginBuilder({ name: "demo" }, "demo", "demo", false)).toBe(true);
  expect(shouldReloadPluginBuilder({ name: "old-name" }, "demo", "old-name", false)).toBe(true);
  expect(shouldReloadPluginBuilder({ name: "renamed", installed: true }, "demo", "demo", false)).toBe(true);
  expect(shouldReloadPluginBuilder({ name: "other" }, undefined, undefined, true)).toBe(true);

  // `isProjectBusy` stays busy while active-chat hydration is pending, working, or waiting.
  vi.stubGlobal("document", { readyState: "complete" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.doMock("virtual:changelog", () => ({ version: "0.0.0-test", entries: [] }));
  try {
    const loadWeb = <T,>(rel: string): Promise<T> => import(path.join(import.meta.dirname, rel)) as Promise<T>;
    const { isProjectBusy, notificationTag } = await loadWeb<{
      isProjectBusy: (alerts: { working: ReadonlySet<string>; waiting: ReadonlySet<string>; unread: ReadonlySet<string>; ready: boolean }, root: string) => boolean;
      notificationTag: (project: string, chat: string) => string;
    }>("../apps/web/src/run-alerts.ts");
    const base = { working: new Set<string>(), waiting: new Set<string>(), unread: new Set<string>(), ready: false };
    expect(isProjectBusy(base, "/p/a")).toBe(true);
    expect(isProjectBusy({ ...base, ready: true }, "/p/a")).toBe(false);
    expect(isProjectBusy({ ...base, ready: true, working: new Set(["/p/a"]) }, "/p/a")).toBe(true);
    expect(isProjectBusy({ ...base, ready: true, waiting: new Set(["/p/a"]) }, "/p/a")).toBe(true);
    expect(isProjectBusy({ ...base, ready: true, working: new Set(["/p/b"]) }, "/p/a")).toBe(false);
    // Notification tags are deterministic 16-char ASCII hex scoped by `(project, chat)` without leaking paths.
    const tagA = notificationTag("/work/my-game-44", "88f3ca84");
    const tagB = notificationTag("/work/breakwater-tactics", "88f3ca84");
    expect(tagA).toMatch(/^[0-9a-f]{16}$/);
    expect(tagB).toMatch(/^[0-9a-f]{16}$/);
    expect(tagA).not.toBe(tagB);
    expect(notificationTag("/work/my-game-44", "88f3ca84")).toBe(tagA);
  } finally {
    vi.doUnmock("virtual:changelog");
    vi.unstubAllGlobals();
  }
});

test("followAppearance syncs shell state synchronously via inShell() and only persists menu-initiated omg-zoom events", async () => {
  const storage = new Map<string, string>([
    ["omg.appearance", "dark"],
    ["omg.zoom", "125"],
    ["omg.appIcon", "blue"],
  ]);
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const target = new EventTarget();
  const root = { dataset: { appearance: "dark" } as Record<string, string>, classList: { contains: () => false } };
  vi.stubGlobal("document", { documentElement: root, head: { append: () => {} }, createElement: () => ({ textContent: "", remove: () => {} }) });
  vi.stubGlobal("getComputedStyle", () => ({ color: "rgb(0, 0, 0)" }));
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 0;
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  });
  vi.stubGlobal("window", {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
      },
    },
  });
  vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
  vi.stubGlobal("dispatchEvent", target.dispatchEvent.bind(target));
  try {
    const loadWeb = <T,>(rel: string): Promise<T> => import(path.join(import.meta.dirname, rel)) as Promise<T>;
    const { followAppearance, zoomChoice } = await loadWeb<{ followAppearance: () => void; zoomChoice: () => number }>("../apps/web/src/appearance.ts");
    followAppearance();
    // Syncs each saved preference once synchronously without waiting for any omg-shell event.
    expect(calls).toEqual([
      { command: "set_appearance", args: { appearance: "dark" } },
      { command: "set_zoom", args: { percent: 125 } },
      { command: "set_app_icon", args: { icon: "blue" } },
    ]);

    // A delayed startup restoration echo (`persist: false`) must not overwrite the saved zoom.
    target.dispatchEvent(new CustomEvent("omg-zoom", { detail: { percent: 100, persist: false } }));
    expect(zoomChoice()).toBe(125);
    expect(storage.get("omg.zoom")).toBe("125");

    // A menu-initiated zoom change (`persist: true`) updates the persisted zoom choice.
    target.dispatchEvent(new CustomEvent("omg-zoom", { detail: { percent: 150, persist: true } }));
    expect(zoomChoice()).toBe(150);
    expect(storage.get("omg.zoom")).toBe("150");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("useNativeGame reconciles focus, retries failed placement, skips capture on tab hide, and surfaces crash/failure recovery", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-native-game-"));
  const webRoot = path.join(import.meta.dirname, "../apps/web");
  const entry = path.join(home, "native-game-entry.ts");
  const reactPath = path.join(webRoot, "node_modules/react/index.js");
  const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
  const nativeGamePath = path.join(webRoot, "src/native-game.tsx");
  writeFileSync(
    entry,
    `
import { createElement as h, useRef, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { useNativeGame } from ${JSON.stringify(nativeGamePath)};

function Harness() {
  const box = useRef(null);
  const [hidden, setHidden] = useState(false);
  const [reload, setReload] = useState(0);
  const { status, error } = useNativeGame(box, "http://localhost:54321/", reload);
  window.__ctrl = { setHidden, bumpReload: () => setReload((n) => n + 1) };
  return h(
    "div",
    { id: "panel", hidden, style: { width: "400px", height: "300px" } },
    h("div", { ref: box, id: "box", "data-status": status, "data-error": error ?? "", style: { width: "100%", height: "100%" } }),
  );
}

createRoot(document.getElementById("root")!).render(h(Harness));
`,
  );
  execFileSync(
    "bun",
    ["build", entry, "--target=browser", "--format=esm", "--outdir", path.join(home, "app")],
    { cwd: webRoot, stdio: "pipe" },
  );
  writeFileSync(
    path.join(home, "app/index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><style>[hidden]{display:none!important}</style></head><body style="margin:0">
      <div id="root"></div>
      <script>
        window.__calls = [];
        window.__failPlace = false;
        window.__TAURI_INTERNALS__ = {
          invoke: async (command, args) => {
            window.__calls.push({ command, args });
            if (command === "game_place" && window.__failPlace) {
              throw new Error("temporary failure");
            }
          },
        };
      </script>
      <script type="module" src="/native-game-entry.js"></script>
    </body></html>`,
  );
  const server = createHttpServer((req, res) => {
    const file = (req.url ?? "/") === "/" ? "index.html" : (req.url ?? "/").replace(/^\/+/, "");
    const target = path.join(home, "app", file);
    if (!existsSync(target)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" });
    res.end(readFileSync(target));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.visible === true)");
    await page.evaluate(`window.dispatchEvent(new CustomEvent("omg-game-loaded", { detail: { url: "http://localhost:54321/" } }))`);
    await page.waitForFunction("document.getElementById('box')?.dataset.status === 'ready'");

    // Switching tabs (`hidden` -> 0x0) immediately sends `visible: false` without calling `game_capture`.
    await page.evaluate("window.__calls.length = 0; window.__ctrl.setHidden(true);");
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.visible === false)");
    expect(await page.evaluate("window.__calls.some((c) => c.command === 'game_capture')")).toBe(false);

    // Background process termination (`deferred: true`) clears cache without entering terminal crashed state.
    await page.evaluate(`window.__calls.length = 0; window.dispatchEvent(new CustomEvent("omg-game-crashed", { detail: { url: "http://localhost:54321/", reloading: false, deferred: true, reason: "terminated" } }))`);
    await page.waitForFunction("document.getElementById('box')?.dataset.status === 'loading'");

    // Showing the tab again retries cleanly after a rejected `game_place` on `omg-window-focus`.
    // Keep failures enabled until MutationObserver and ResizeObserver settle across animation frames so a second
    // layout tick cannot consume a single-shot fault before `omg-window-focus` fires.
    await page.evaluate("window.__calls.length = 0; window.__failPlace = true; window.__ctrl.setHidden(false);");
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.visible === true)");
    await page.evaluate("() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    await page.evaluate(`window.__failPlace = false; window.__calls.length = 0; window.dispatchEvent(new Event("omg-window-focus"))`);
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.visible === true)");

    // Foreground navigation failure pauses and exposes status="failed"; bumping reload resumes placement.
    await page.evaluate(`window.__calls.length = 0; window.dispatchEvent(new CustomEvent("omg-game-failed", { detail: { url: "http://localhost:54321/", error: "Could not connect" } }))`);
    await page.waitForFunction("document.getElementById('box')?.dataset.status === 'failed'");
    expect(await page.evaluate("document.getElementById('box')?.dataset.error")).toBe("Could not connect");
    await page.evaluate("window.__ctrl.bumpReload()");
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.reload === 1 && c.args.visible === true)");
    expect(await page.evaluate("document.getElementById('box')?.dataset.status")).toBe("loading");

    // Terminal foreground crash-loop pauses with status="crashed" until reload increments.
    await page.evaluate(`window.__calls.length = 0; window.dispatchEvent(new CustomEvent("omg-game-crashed", { detail: { url: "http://localhost:54321/", reloading: false, deferred: false, reason: "oom" } }))`);
    await page.waitForFunction("document.getElementById('box')?.dataset.status === 'crashed'");
    await page.evaluate("window.__ctrl.bumpReload()");
    await page.waitForFunction("window.__calls.some((c) => c.command === 'game_place' && c.args.reload === 2 && c.args.visible === true)");
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("ImageFileView, ImageDialog context menu, LAN copy fallback, Dialog nav/overlay isolation, and Code Markdown lightbox", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-image-viewer-"));
  mkdirSync(path.join(home, "app"), { recursive: true });
  const webRoot = path.join(import.meta.dirname, "../apps/web");
  const entry = path.join(home, "image-viewer-entry.ts");
  const reactPath = path.join(webRoot, "node_modules/react/index.js");
  const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
  const viewerPath = path.join(webRoot, "src/image-viewer.tsx");
  const codePath = path.join(webRoot, "src/pages/project-code.tsx");
  const projectPath = path.join(webRoot, "src/pages/project.tsx");
  const uiPath = path.join(webRoot, "src/ui/index.ts");
  const i18nPath = path.join(webRoot, "src/i18n.ts");
  const tokensCssPath = path.join(webRoot, "src/ui/tokens.css");
  const ohmygameCssPath = path.join(webRoot, "src/ohmygame.css");
  const appCssPath = path.join(webRoot, "src/app.css");
  writeFileSync(
    entry,
    `
import { createElement as h, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import ${JSON.stringify(tokensCssPath)};
import ${JSON.stringify(ohmygameCssPath)};
import ${JSON.stringify(appCssPath)};
import { ImageDialog, ImageFileView } from ${JSON.stringify(viewerPath)};
import { CodePanel } from ${JSON.stringify(codePath)};
import { useOpenFile } from ${JSON.stringify(projectPath)};
import { ToastProvider } from ${JSON.stringify(uiPath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

const MARKDOWN_FILES = [
  { path: "README.md", size: 256 },
  { path: "docs/guide.md", size: 64 },
  { path: "sprites/hero.png", size: 80 },
  { path: "sprites/boss.png", size: 80 },
  { path: "sprites/badge.png", size: 80 },
  { path: "sprites/other.avif", size: 80 },
];
const EMPTY_ACTIONS = {
  local: false,
  dialogs: null,
  menu: () => [],
  fileItems: () => [],
  openItems: () => [],
  deleteItem: () => ({ label: "Delete", onSelect: () => {} }),
};

function CodeMarkdownHarness() {
  const [selected, setSelected] = useState("README.md");
  const [openCodeCalls, setOpenCodeCalls] = useState(0);
  const [openFile, fileDialog] = useOpenFile("/tmp/demo", undefined, {
    onOpenCode: (path) => {
      setOpenCodeCalls((n) => n + 1);
      setSelected(path);
    },
    editable: false,
  });
  return h(
    "div",
    {
      id: "code-markdown-host",
      "data-selected": selected ?? "",
      "data-open-code-calls": String(openCodeCalls),
      style: { width: "860px", height: "560px", display: "grid" },
    },
    h(CodePanel, {
      root: "/tmp/demo",
      files: MARKDOWN_FILES,
      folders: ["docs", "sprites"],
      git: undefined,
      actions: EMPTY_ACTIONS,
      selected,
      onSelect: (path) => setSelected(path),
      onOpenFile: openFile,
      onRefresh: () => {},
      narrow: false,
    }),
    fileDialog,
  );
}

function Harness() {
  const [mode, setMode] = useState("dialog");
  const [index, setIndex] = useState(0);
  const [version, setVersion] = useState("v1");
  const [refreshTick, setRefreshTick] = useState(0);
  const [parentMenus, setParentMenus] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(true);
  const files = ["sprites/hero.png", "sprites/boss.png"];
  window.__ctrl = { setMode, setVersion, bumpRefresh: () => setRefreshTick((n) => n + 1), setDialogOpen };

  return h(
    ToastProvider,
    null,
    h(
      "div",
      {
        id: "canvas-node-sim",
        "data-parent-menus": String(parentMenus),
        "data-index": String(index),
        "data-open": String(dialogOpen),
        onContextMenu: () => setParentMenus((n) => n + 1),
      },
      mode === "dialog" && dialogOpen
        ? h(ImageDialog, {
            root: "/tmp/demo",
            path: files[index],
            version,
            editable: true,
            nav: {
              index,
              total: files.length,
              onPrev: index > 0 ? () => setIndex((n) => n - 1) : undefined,
              onNext: index < files.length - 1 ? () => setIndex((n) => n + 1) : undefined,
            },
            onClose: () => setDialogOpen(false),
            onSaved: () => {},
          })
        : null,
      mode === "inline"
        ? h(
            "div",
            { id: "inline-host", className: "workspace-media-preview", style: { width: "480px", height: "320px", display: "grid", overflow: "auto" } },
            h(ImageFileView, {
              root: "/tmp/demo",
              path: "sprites/strip.png",
              url: "/img/strip.png",
              refreshTick,
            }),
          )
        : null,
      mode === "markdown" ? h(CodeMarkdownHarness) : null,
    ),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
  );
  execFileSync(
    "bun",
    ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui", "--outdir", path.join(home, "app")],
    { cwd: webRoot, stdio: "pipe" },
  );
  writeFileSync(
    path.join(home, "app/index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script><link rel="stylesheet" href="/image-viewer-entry.css"></head><body style="margin:0"><div id="root"></div><script type="module" src="/image-viewer-entry.js"></script></body></html>`,
  );
  // Minimal valid 16x4 RGBA PNG (non-square pixel art) for verifying aspect-ratio sizing and load recovery.
  const png16x4 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAECAYAAACHtL/sAAAAE0lEQVR4nGP4z8DwnxLMMPQNAADDxH+BwX0thgAAAABJRU5ErkJggg==",
    "base64",
  );
  const readmeText = [
    "# Demo",
    "",
    "![Hero](sprites/hero.png)",
    "",
    "![Missing](sprites/missing.png)",
    "",
    "[![Badge](sprites/badge.png)](https://example.com)",
    "",
    "![Boss](sprites/boss.png)",
    "",
    "[Other image](sprites/other.avif)",
    "",
    "[Guide](docs/guide.md)",
  ].join("\n");
  const guideText = "# Guide\n\nSecond document.\n";
  let failStrip = true;
  const server = createHttpServer((req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    if (pathname === "/v1/files" || pathname === "/img/strip.png") {
      const requested = parsedUrl.searchParams.get("path");
      if (pathname === "/img/strip.png" && failStrip) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (requested === "README.md") {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" });
        res.end(readmeText);
        return;
      }
      if (requested === "docs/guide.md") {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" });
        res.end(guideText);
        return;
      }
      if (requested === "sprites/missing.png") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(png16x4);
      return;
    }
    const file = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.join(home, "app", file);
    if (!existsSync(target)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const type = file.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : file.endsWith(".css")
        ? "text/css; charset=utf-8"
        : "text/html; charset=utf-8";
    res.writeHead(200, { "content-type": type });
    res.end(readFileSync(target));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 900, height: 640 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector(".image-viewer-dialog img", { timeout: 10_000 });
    expect(errors).toEqual([]);

    // 1. Right-click inside ImageDialog opens Copy image / Save image without bubbling to the Canvas-like ancestor.
    await page.locator(".image-viewer-dialog img").click({ button: "right" });
    await page.waitForSelector(".ui-popover-menu [role='menuitem']");
    expect(await page.locator(".ui-popover-menu [role='menuitem']").allTextContents()).toEqual(["Copy image", "Save image"]);
    expect(await page.locator("#canvas-node-sim").getAttribute("data-parent-menus")).toBe("0");

    // 2. ArrowRight is blocked while the context menu is open; Escape closes only the menu, restores focus into the dialog, and resumes ArrowRight nav.
    await page.keyboard.press("ArrowRight");
    expect(await page.locator("#canvas-node-sim").getAttribute("data-index")).toBe("0");
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.ui-popover-menu')");
    expect(await page.locator("#canvas-node-sim").getAttribute("data-open")).toBe("true");
    expect(await page.evaluate("Boolean(document.querySelector('.image-viewer-dialog')?.contains(document.activeElement))")).toBe(true);
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction("document.getElementById('canvas-node-sim')?.dataset.index === '1'");

    // 3. Updating the image version dismisses an open context menu so it never acts on a stale target.
    await page.locator(".image-viewer-dialog img").click({ button: "right" });
    await page.waitForSelector(".ui-popover-menu [role='menuitem']");
    await page.evaluate("window.__ctrl.setVersion('v2')");
    await page.waitForFunction("!document.querySelector('.ui-popover-menu')");

    // 4. Entering Crop mode disables the menu and right-clicking still stays isolated from parent context menus.
    await page.locator(".image-viewer-dialog img").click({ button: "right" });
    await page.waitForSelector(".ui-popover-menu [role='menuitem']");
    await page.keyboard.press("Escape");
    await page.locator(".image-viewer-dialog button[aria-label='Image tools']").click();
    await page.locator(".ui-popover-menu [role='menuitem']", { hasText: "Crop" }).click();
    await page.waitForSelector(".image-crop");
    await page.locator(".image-crop").click({ button: "right" });
    expect(await page.locator(".ui-popover-menu").count()).toBe(0);
    expect(await page.locator("#canvas-node-sim").getAttribute("data-parent-menus")).toBe("0");

    // 5. ImageFileView shows a broken-image message with Retry, disables Copy, keeps Download enabled, and recovers on refreshTick / Retry with exact pixel-art aspect ratio.
    await page.evaluate("window.__ctrl.setMode('inline')");
    await page.waitForSelector(".image-viewer-broken");
    expect(await page.locator(".image-file-viewer button[aria-label='Copy image']").isDisabled()).toBe(true);
    expect(await page.locator(".image-file-viewer button[aria-label='Download']").isDisabled()).toBe(false);
    failStrip = false;
    await page.evaluate("window.__ctrl.bumpRefresh()");
    await page.waitForSelector(".image-file-viewer img.is-pixelated");
    expect(await page.locator(".image-file-viewer .image-viewer-size").textContent()).toBe("16 × 4");
    const box = await page.locator(".image-file-viewer img.is-pixelated").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width / box!.height).toBeCloseTo(4, 1);

    // 5b. Short dock (116px content height) keeps the image stage usable rather than shrinking the image to slivers.
    await page.evaluate("document.getElementById('inline-host').style.height = '116px'");
    const shortStage = await page.locator(".image-file-viewer .image-viewer-stage").boundingBox();
    const shortImg = await page.locator(".image-file-viewer img.is-pixelated").boundingBox();
    expect(shortStage).not.toBeNull();
    expect(shortImg).not.toBeNull();
    expect(shortStage!.height).toBeGreaterThanOrEqual(80);
    expect(shortImg!.height).toBeGreaterThanOrEqual(48);

    // 6. Non-secure LAN context (no ClipboardItem) preserves the Copy link fallback in the right-click menu.
    const lanPage = await context.newPage();
    await lanPage.addInitScript("delete window.ClipboardItem;");
    await lanPage.goto(`http://127.0.0.1:${port}/`);
    await lanPage.waitForSelector(".image-viewer-dialog img");
    await lanPage.locator(".image-viewer-dialog img").click({ button: "right" });
    await lanPage.waitForSelector(".ui-popover-menu [role='menuitem']");
    expect(await lanPage.locator(".ui-popover-menu [role='menuitem']").allTextContents()).toEqual(["Copy link", "Save image"]);
    await lanPage.close();

    // 7. Code panel Markdown opens embedded images in ImageDialog with document gallery nav while keeping README selected,
    // skips degraded missing images and linked badges, opens non-embedded media links standalone, and keeps text links in CodePanel.
    await page.evaluate("window.__ctrl.setMode('markdown')");
    await page.waitForSelector(".design-doc-text .markdown-image-open[data-markdown-image='sprites/hero.png']");
    await page.waitForSelector(".design-doc-text code[title='sprites/missing.png']");
    expect(
      await page.evaluate("[...document.querySelectorAll('.design-doc-text .markdown-image-open')].map((el) => el.getAttribute('data-markdown-image'))"),
    ).toEqual([
      "sprites/hero.png",
      "sprites/boss.png",
    ]);
    await page.locator(".design-doc-text .markdown-image-open[data-markdown-image='sprites/hero.png']").click();
    await page.waitForSelector(".image-viewer-dialog img");
    expect(await page.locator("#code-markdown-host").getAttribute("data-selected")).toBe("README.md");
    expect(await page.locator(".image-viewer-dialog .ui-dialog-title").textContent()).toBe("hero.png");
    expect(await page.locator(".image-viewer-dialog .ui-dialog-count").textContent()).toBe("1 / 2");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction("document.querySelector('.image-viewer-dialog .ui-dialog-title')?.textContent === 'boss.png'");
    expect(await page.locator(".image-viewer-dialog .ui-dialog-count").textContent()).toBe("2 / 2");
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.image-viewer-dialog')");
    expect(await page.locator("#code-markdown-host").getAttribute("data-selected")).toBe("README.md");
    expect(await page.evaluate("document.activeElement?.getAttribute('data-markdown-image')")).toBe("sprites/hero.png");

    // Non-embedded media link (including .avif) opens standalone ImageDialog (no gallery nav).
    await page.locator(".design-doc-text a[title='sprites/other.avif']").click();
    await page.waitForSelector(".image-viewer-dialog img");
    expect(await page.locator(".image-viewer-dialog .ui-dialog-title").textContent()).toBe("other.avif");
    expect(await page.locator(".image-viewer-dialog .ui-dialog-count").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.image-viewer-dialog')");
    expect(await page.locator("#code-markdown-host").getAttribute("data-selected")).toBe("README.md");

    // Non-media Markdown link navigates in-place via CodePanel's onSelect (never invoking useOpenFile's onOpenCode).
    await page.locator(".design-doc-text a[title='docs/guide.md']").click();
    await page.waitForFunction("document.getElementById('code-markdown-host')?.dataset.selected === 'docs/guide.md'");
    await page.waitForSelector(".design-doc-text h1:has-text('Guide')");
    expect(await page.locator(".image-viewer-dialog").count()).toBe(0);
    expect(await page.locator("#code-markdown-host").getAttribute("data-open-code-calls")).toBe("0");
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("sent-message editor keeps IME/caret intact, clears composer fade, isolates chats, and guards sibling IME keys", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-chat-edit-ime-"));
  let server: ReturnType<typeof createHttpServer> | undefined;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  try {
    mkdirSync(path.join(home, "app"), { recursive: true });
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "chat-edit-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const chatPath = path.join(webRoot, "src/pages/chat.tsx");
    const threadPath = path.join(webRoot, "src/pages/chat-thread.tsx");
    const uiPath = path.join(webRoot, "src/ui/index.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    const clientPath = path.join(import.meta.dirname, "../packages/client/src/index.ts");
    const tokensCssPath = path.join(webRoot, "src/ui/tokens.css");
    const ohmygameCssPath = path.join(webRoot, "src/ohmygame.css");
    const appCssPath = path.join(webRoot, "src/app.css");
    writeFileSync(
      entry,
      `
import { createElement as h, useRef, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { EngineCallError } from ${JSON.stringify(clientPath)};
import ${JSON.stringify(tokensCssPath)};
import ${JSON.stringify(ohmygameCssPath)};
import ${JSON.stringify(appCssPath)};
import { ChatItemsStoreImpl, ChatPane } from ${JSON.stringify(chatPath)};
import { Thread } from ${JSON.stringify(threadPath)};
import { CommandMenu, Input, ToastProvider } from ${JSON.stringify(uiPath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

const makeItems = (prefix) => [
  { id: "1", kind: "user", text: prefix + " first message", at: "2026-12-29T00:00:00Z" },
  { id: "2", kind: "agent", text: Array.from({ length: 14 }, (_, i) => "Line " + (i + 1) + " of reply").join("\\n\\n"), at: "2026-12-29T00:00:01Z" },
  { id: "3", kind: "user", text: prefix + " bottom message\\nline two", at: "2026-12-29T00:00:02Z" },
  { id: "4", kind: "agent", text: "Short trailing reply", at: "2026-12-29T00:00:03Z" },
];

function Harness() {
  const [chatId, setChatId] = useState("chat-1");
  const [itemsByChat] = useState(() => ({ "chat-1": makeItems("Alpha"), "chat-2": makeItems("Beta") }));
  const [paneEscapes, setPaneEscapes] = useState(0);
  const [formSubmits, setFormSubmits] = useState(0);
  const [inputVal, setInputVal] = useState("");
  const [cmdOpen, setCmdOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState("working");
  const [liveChatId, setLiveChatId] = useState("live-1");
  const [liveStops, setLiveStops] = useState(0);
  const [liveStore] = useState(() => new ChatItemsStoreImpl([{ id: "1", kind: "user", text: "build", at: "2026-12-29T00:00:00Z" }]));
  const pendingResolvers = useRef([]);
  const editMode = useRef("resolve");

  window.__editCalls = window.__editCalls || [];
  window.__ctrl = {
    setChat: setChatId,
    setEditMode: (mode) => { editMode.current = mode; },
    resolveNext: () => {
      const fn = pendingResolvers.current.shift();
      if (fn) fn();
    },
    setCmdOpen,
    setLiveStatus,
    setLiveChatId,
    setLiveItems: (next) => liveStore.reset(next),
  };

  const state = {
    root: "/tmp/demo-project",
    current: chatId,
    status: "idle",
    later: [],
    agents: [],
    canCompact: false,
    agent: "pi",
    mentions: [],
    loadMentions: () => {},
    edit: (id, text, conflicts) => {
      window.__editCalls.push({ chatId, id, text, conflicts });
      if (editMode.current === "hold") {
        return new Promise((resolve) => { pendingResolvers.current.push(resolve); });
      }
      if (editMode.current === "conflict") {
        return Promise.reject(new EngineCallError({ code: "conflict", message: "files changed after the turn (--conflicts)" }));
      }
      return Promise.resolve();
    },
    fail: () => {},
    undo: () => Promise.resolve({ changed: [], kept: [] }),
    diff: () => Promise.resolve({ path: "", hunks: [] }),
    branch: () => {},
    setPlanning: () => {},
    send: () => Promise.resolve(chatId),
    schedule: () => Promise.resolve(chatId),
    openDelegate: () => {},
    stopDelegate: () => {},
  };

  const liveState = {
    ...state,
    current: liveChatId,
    chats: [{ id: liveChatId, title: "Live", agent: "pi", updatedAt: "2026-12-29T00:00:00Z" }],
    agentsLoaded: true,
    ready: [{ name: "pi", title: "OhMyGame", installed: true }],
    status: liveStatus,
    starting: false,
    stopping: false,
    loadingChat: false,
    fresh: false,
    failed: undefined,
    sentCount: 1,
    itemsStore: liveStore,
    quoteText: () => {},
    checkAgain: () => {},
    stop: () => setLiveStops((n) => n + 1),
  };

  return h(
    ToastProvider,
    null,
    h(
      "div",
      {
        id: "pane",
        className: "agent-pane",
        "data-pane-escapes": String(paneEscapes),
        style: { position: "relative", height: "360px", width: "480px", display: "flex", flexDirection: "column", "--chat-input-height": "96px" },
        onKeyDown: (e) => { if (e.key === "Escape") setPaneEscapes((n) => n + 1); },
      },
      h(
        "div",
        { className: "agent-body", id: "body" },
        h("div", { className: "timeline" }, h(Thread, { state, items: itemsByChat[chatId] })),
      ),
      h("div", { className: "chat-input", style: { height: "96px" } }),
    ),
    h(
      "div",
      { id: "live-pane-wrap", "data-live-stops": String(liveStops), style: { position: "relative", height: "220px", width: "480px", display: "flex" } },
      h(ChatPane, {
        state: liveState,
        input: h(
          "div",
          null,
          h("div", { className: "questionnaire-card" }, h("input", { id: "card-input", type: "text" })),
          h("textarea", { id: "live-composer" }),
        ),
      }),
    ),
    h(
      "form",
      {
        id: "ime-form",
        "data-submits": String(formSubmits),
        onSubmit: (e) => { e.preventDefault(); setFormSubmits((n) => n + 1); },
      },
      h(Input, { id: "ime-input", value: inputVal, onChange: (e) => setInputVal(e.target.value) }),
    ),
    h(CommandMenu, {
      open: cmdOpen,
      onClose: () => setCmdOpen(false),
      commands: [
        { id: "first", label: "First command", group: "General", run: () => {} },
        { id: "second", label: "Second command", group: "General", run: () => {} },
      ],
    }),
  );
}

void initLanguage("en").then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
    );
    execFileSync(
      "bun",
      ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui", "--outdir", path.join(home, "app")],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/chat-edit-entry.css"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/chat-edit-entry.js"></script></body></html>`,
    );
    server = createHttpServer((req, res) => {
      const file = (req.url ?? "/") === "/" ? "index.html" : (req.url ?? "/").replace(/^\/+/, "");
      const target = path.join(home, "app", file);
      if (!existsSync(target)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8" });
      res.end(readFileSync(target));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    browser = await launchBrowser();
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector(".user-message");
    expect(errors).toEqual([]);

    // 1. Editing near the bottom keeps the entire editor (including Cancel/Send actions) clear of the bottom composer fade.
    await page.evaluate("document.getElementById('body').scrollTop = document.getElementById('body').scrollHeight;");
    const editButtons = page.locator("button[data-edit-message]");
    await editButtons.nth(1).click({ force: true });
    const editor = page.locator(".user-message-editor");
    const textarea = editor.locator("textarea");
    await textarea.waitFor();
    const geometry = (await page.evaluate(`(() => {
      const body = document.getElementById("body").getBoundingClientRect();
      const ed = document.querySelector(".user-message-editor").getBoundingClientRect();
      const ta = document.querySelector(".user-message-editor textarea");
      return { bodyBottom: body.bottom, edBottom: ed.bottom, selStart: ta.selectionStart, selEnd: ta.selectionEnd, len: ta.value.length };
    })()`)) as { bodyBottom: number; edBottom: number; selStart: number; selEnd: number; len: number };
    expect(geometry.selStart).toBe(geometry.len);
    expect(geometry.selEnd).toBe(geometry.len);
    // 96px composer + 16px ::before gradient fade = 112px from bottom of .agent-body.
    expect(geometry.edBottom).toBeLessThanOrEqual(geometry.bodyBottom - 112);

    // 2. Typing in the middle keeps the caret in place (no ref-callback caret snap to end).
    await page.evaluate(`(() => {
      const ta = document.querySelector(".user-message-editor textarea");
      ta.focus();
      ta.setSelectionRange(5, 5);
    })()`);
    await page.keyboard.type("XYZ");
    const midState = (await page.evaluate(`(() => {
      const ta = document.querySelector(".user-message-editor textarea");
      return { value: ta.value, selStart: ta.selectionStart, selEnd: ta.selectionEnd };
    })()`)) as { value: string; selStart: number; selEnd: number };
    expect(midState.value.startsWith("AlphaXYZ bottom")).toBe(true);
    expect(midState.selStart).toBe(8);
    expect(midState.selEnd).toBe(8);

    // 3. Real CDP IME composition commits Chinese cleanly with zero duplicated pinyin letters.
    const cdp = await context.newCDPSession(page);
    await page.evaluate(`(() => {
      const ta = document.querySelector(".user-message-editor textarea");
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    })()`);
    for (const partial of ["g", "ga", "gan", "ganj", "ganju", "ganjue"]) {
      await cdp.send("Input.imeSetComposition", { text: partial, selectionStart: partial.length, selectionEnd: partial.length });
    }
    await cdp.send("Input.insertText", { text: "感觉" });
    const afterIme = await textarea.inputValue();
    expect(afterIme.endsWith("line two感觉")).toBe(true);
    expect(afterIme).not.toContain("gan");

    // 4. Escape (and keyboard Enter on Cancel) closes the editor, never bubbles to .agent-pane, and restores focus to Edit.
    await editor.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.user-message-editor')");
    expect(await page.locator("#pane").getAttribute("data-pane-escapes")).toBe("0");
    expect(await page.evaluate("document.activeElement?.getAttribute('data-edit-message')")).toBe("3");

    await editButtons.nth(1).click({ force: true });
    await textarea.waitFor();
    await editor.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction("!document.querySelector('.user-message-editor')");
    expect(await page.evaluate("document.activeElement?.getAttribute('data-edit-message')")).toBe("3");

    // 5. Switching chats closes the editor and never leaks a draft into another chat's same message id.
    await editButtons.nth(0).click({ force: true });
    await textarea.waitFor();
    await textarea.fill("Chat 1 secret draft");
    await page.evaluate("window.__ctrl.setChat('chat-2')");
    await page.waitForFunction("!document.querySelector('.user-message-editor')");
    expect(await page.locator(".user-message").first().textContent()).toContain("Beta first message");

    // 6. Double-submit lock blocks Enter/click re-entry while pending, and a late resolution after chat switch does not close the new chat's editor.
    await editButtons.nth(0).click({ force: true });
    await textarea.waitFor();
    await page.evaluate("window.__editCalls.length = 0; window.__ctrl.setEditMode('hold');");
    const sendBtn = editor.getByRole("button", { name: "Send" });
    await sendBtn.click();
    expect(await sendBtn.isDisabled()).toBe(true);
    await textarea.focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate("window.__editCalls.length")).toBe(1);
    await page.evaluate("window.__ctrl.setChat('chat-1')");
    await page.waitForFunction("!document.querySelector('.user-message-editor')");
    await editButtons.nth(0).click({ force: true });
    await textarea.waitFor();
    await page.evaluate("window.__ctrl.resolveNext()");
    await page.evaluate("() => new Promise((r) => setTimeout(r, 20))");
    expect(await editor.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.user-message-editor')");

    // Conflict clears as soon as the user edits the draft.
    await editButtons.nth(0).click({ force: true });
    await textarea.waitFor();
    await page.evaluate("window.__ctrl.setEditMode('conflict');");
    await sendBtn.click();
    await page.waitForSelector(".chat-edit-conflict");
    await textarea.type(" more");
    await page.waitForFunction("!document.querySelector('.chat-edit-conflict')");

    // 7. Input centralizes WebKit IME Enter (keyCode 229) guard so forms never submit prematurely.
    await page.locator("#ime-input").focus();
    const imeEnterPrevented = (await page.evaluate(`(() => {
      const input = document.getElementById("ime-input");
      const ev = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`)) as boolean;
    expect(imeEnterPrevented).toBe(true);
    expect(await page.locator("#ime-form").getAttribute("data-submits")).toBe("0");
    await page.keyboard.press("Enter");
    expect(await page.locator("#ime-form").getAttribute("data-submits")).toBe("1");

    // 8. CommandMenu ignores ArrowDown during IME composition and navigates normally otherwise.
    await page.evaluate("window.__ctrl.setCmdOpen(true)");
    await page.waitForSelector(".ui-command input");
    await page.evaluate(`(() => {
      const input = document.querySelector(".ui-command input");
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", keyCode: 229, bubbles: true, cancelable: true }));
    })()`);
    expect(await page.locator(".ui-command [role='option']").nth(0).getAttribute("aria-selected")).toBe("true");
    await page.locator(".ui-command input").press("ArrowDown");
    expect(await page.locator(".ui-command [role='option']").nth(1).getAttribute("aria-selected")).toBe("true");
    await page.keyboard.press("Escape");
    await page.waitForFunction("!document.querySelector('.ui-command')");

    // 9. ChatPane requires double-Esc within 1.5 s to stop an active turn, ignores repeats, yields to questionnaire/confirm cards,
    // and disarms on typing, chat switch, or timeout.
    const liveWrap = page.locator("#live-pane-wrap");
    const stopHint = liveWrap.locator(".chat-stop-hint");
    const liveComposer = page.locator("#live-composer");
    await liveComposer.focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => stopHint.getAttribute("class")).toContain("is-shown");
    expect(await stopHint.textContent()).toBe("Press Esc again to stop");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("0");

    // Held Escape (repeat: true) never completes the double-tap.
    await page.evaluate(`(() => {
      document.getElementById("live-composer").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true }));
    })()`);
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("0");

    // Any typing disarms so a later single Escape only re-arms.
    await page.keyboard.press("a");
    await expect.poll(() => stopHint.getAttribute("class")).not.toContain("is-shown");
    await page.keyboard.press("Escape");
    await expect.poll(() => stopHint.getAttribute("class")).toContain("is-shown");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("0");

    // Second Escape within the window stops once and hides the hint.
    await page.keyboard.press("Escape");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("1");
    await expect.poll(() => stopHint.getAttribute("class")).not.toContain("is-shown");

    // Switching chats while armed disarms immediately.
    await page.keyboard.press("Escape");
    await expect.poll(() => stopHint.getAttribute("class")).toContain("is-shown");
    await page.evaluate("window.__ctrl.setLiveChatId('live-2')");
    await expect.poll(() => stopHint.getAttribute("class")).not.toContain("is-shown");
    await page.keyboard.press("Escape");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("1");

    // Waiting past the 1.5 s window disarms so a later Escape does not stop.
    await page.waitForTimeout(1_600);
    await expect.poll(() => stopHint.getAttribute("class")).not.toContain("is-shown");
    await page.keyboard.press("Escape");
    await expect.poll(() => stopHint.getAttribute("class")).toContain("is-shown");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("1");

    // Focusing inside a questionnaire card disarms on Escape, and Escape there yields without arming stop.
    await page.locator("#card-input").focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => stopHint.getAttribute("class")).not.toContain("is-shown");
    await page.keyboard.press("Escape");
    expect(await stopHint.getAttribute("class")).not.toContain("is-shown");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("1");

    // Unfocused waiting confirm yields to the approval card's own Escape handler without arming stop.
    await page.evaluate(`(() => {
      window.__ctrl.setLiveItems([
        { id: "1", kind: "user", text: "build", at: "2026-12-29T00:00:00Z" },
        { id: "2", kind: "confirm", title: "Run command", at: "2026-12-29T00:00:01Z" },
      ]);
      window.__ctrl.setLiveStatus("waiting");
    })()`);
    await liveWrap.locator(".agent-pane").focus();
    await page.keyboard.press("Escape");
    expect(await stopHint.getAttribute("class")).not.toContain("is-shown");
    expect(await liveWrap.getAttribute("data-live-stops")).toBe("1");
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("validatePluginOpenUrl accepts https and local loopback URLs while rejecting dangerous schemes, credentials, and OhMyGame's own origin", () => {
  const local = { allowLoopback: true, appOrigin: "http://127.0.0.1:43123" };
  const remote = { allowLoopback: false, appOrigin: "http://192.168.1.20:43123" };

  expect(validatePluginOpenUrl("https://auth.example.com/oauth/authorize?client_id=demo", local)).toEqual({
    ok: true,
    url: "https://auth.example.com/oauth/authorize?client_id=demo",
    origin: "https://auth.example.com",
  });
  expect(validatePluginOpenUrl("http://127.0.0.1:54321/start", local)).toEqual({
    ok: true,
    url: "http://127.0.0.1:54321/start",
    origin: "http://127.0.0.1:54321",
  });
  expect(validatePluginOpenUrl("http://localhost:54321/start", local)).toEqual({
    ok: true,
    url: "http://localhost:54321/start",
    origin: "http://localhost:54321",
  });
  expect(validatePluginOpenUrl("http://[::1]:54321/start", local)).toEqual({
    ok: true,
    url: "http://[::1]:54321/start",
    origin: "http://[::1]:54321",
  });

  // Remote paired devices allow https:// but reject loopback http://.
  expect(validatePluginOpenUrl("https://auth.example.com/login", remote)).toMatchObject({ ok: true });
  expect(validatePluginOpenUrl("http://127.0.0.1:54321/start", remote)).toMatchObject({ ok: false });

  // Reject non-loopback http://, non-http schemes, embedded credentials, control chars, and overly long URLs.
  for (const bad of [
    "",
    "   ",
    "http://example.com/login",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,hi",
    "mailto:test@example.com",
    "https://user:pass@auth.example.com/login",
    "https://auth.example.com/a\nb",
    "https://auth.example.com/a b",
    `https://auth.example.com/${"a".repeat(MAX_PLUGIN_OPEN_URL_CHARS)}`,
  ]) {
    expect(validatePluginOpenUrl(bad, local), bad).toMatchObject({ ok: false });
  }

  // Reject OhMyGame's own origin and same-port loopback aliases so plugin pages cannot open authenticated app URLs.
  expect(validatePluginOpenUrl("http://127.0.0.1:43123/settings", local)).toMatchObject({ ok: false });
  expect(validatePluginOpenUrl("http://localhost:43123/settings", local)).toMatchObject({ ok: false });
  expect(validatePluginOpenUrl("http://[::1]:43123/settings", local)).toMatchObject({ ok: false });
  expect(validatePluginOpenUrl("http://192.168.1.20:43123/settings", remote)).toMatchObject({ ok: false });
});

test("useChat + ModelPicker keeps thinking depth flicker-free across new chats, stale list races, queued turns, agent switches, and mid-flight edits", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-effort-flicker-"));
  let server: ReturnType<typeof createHttpServer> | undefined;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  const sseClients = new Set<import("node:http").ServerResponse>();
  let eventSeq = 0;
  let markSseConnected!: () => void;
  const sseConnected = new Promise<void>((resolve) => (markSseConnected = resolve));
  const publishEvent = (type: string, data: unknown) => {
    const id = ++eventSeq;
    const payload = `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, type, at: new Date().toISOString(), data })}\n\n`;
    for (const res of sseClients) res.write(payload);
  };
  try {
    mkdirSync(path.join(home, "app"), { recursive: true });
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "effort-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    const chatPath = path.join(webRoot, "src/pages/chat.tsx");
    const modelPickerPath = path.join(webRoot, "src/pages/model-picker.tsx");
    const enginePath = path.join(webRoot, "src/engine.ts");
    const i18nPath = path.join(webRoot, "src/i18n.ts");
    const tokensCssPath = path.join(webRoot, "src/ui/tokens.css");
    const ohmygameCssPath = path.join(webRoot, "src/ohmygame.css");
    const appCssPath = path.join(webRoot, "src/app.css");
    writeFileSync(
      entry,
      `
import { createElement as h, useLayoutEffect, useRef } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import ${JSON.stringify(tokensCssPath)};
import ${JSON.stringify(ohmygameCssPath)};
import ${JSON.stringify(appCssPath)};
import { useChat } from ${JSON.stringify(chatPath)};
import { ModelPicker } from ${JSON.stringify(modelPickerPath)};
import { projectClient } from ${JSON.stringify(enginePath)};
import { initLanguage } from ${JSON.stringify(i18nPath)};

const ROOT = "/tmp/effort-project";
const client = projectClient(ROOT);
window.__effortFrames = [];
window.__clearFrames = () => { window.__effortFrames = []; };

function Harness() {
  const state = useChat(client, ROOT, { fresh: true });
  const containerRef = useRef(null);
  window.__chat = state;

  useLayoutEffect(() => {
    const label = containerRef.current?.querySelector(".model-selector-reasoning-value")?.textContent ?? "";
    window.__effortFrames.push({
      current: state.current ?? null,
      agent: state.agent ?? null,
      model: state.model ?? null,
      effort: state.effort ?? null,
      label,
    });
  });

  return h(
    "div",
    { ref: containerRef, "data-testid": "harness" },
    h(ModelPicker, {
      models: state.picker.models,
      failed: state.picker.failed,
      value: state.picker.value,
      valueAgentListed: state.picker.valueAgentListed,
      effort: state.effort,
      speed: state.speed,
      onOpen: state.loadModels,
      onPick: state.pick,
      onEffort: (level) => state.chooseEffort(level === state.picker.value?.defaultEffort ? "default" : level),
      onSpeed: state.chooseSpeed,
    }),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--define",
        '__OMG_APP_VERSION__="0.0.0-test"',
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/effort-entry.js"></script></body></html>`,
    );

    const ROOT = "/tmp/effort-project";
    const agents = [
      { name: "antigravity", title: "Antigravity", installed: true, default: true },
      { name: "pi", title: "OhMyGame", installed: true },
    ];
    const modelsByAgent: Record<string, ChatModel[]> = {
      antigravity: [
        { id: "gemini-neon", title: "Gemini Neon", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
        { id: "ohmygame/shared", title: "Shared Model", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
      ],
      pi: [
        { id: "ohmygame/shared", title: "Shared Model", default: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      ],
    };
    const chatsMap = new Map<string, ChatSummary>();
    const startCalls: Record<string, unknown>[] = [];
    const sendCalls: Record<string, unknown>[] = [];
    const modelCalls: Record<string, unknown>[] = [];
    let bootId = "test-boot";
    let failModelsFor: string | undefined;
    let holdNextSend: { resolve: () => void; started: Promise<void>; markStarted: () => void } | undefined;
    let holdNextChatsList: { resolve: (chats: ChatSummary[]) => void; started: Promise<void>; markStarted: () => void } | undefined;
    let holdModels = false;
    let releaseModels: (() => void) | undefined;
    let jobSeq = 0;

    const readBody = (req: import("node:http").IncomingMessage) =>
      new Promise<Record<string, unknown>>((resolve) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          try {
            resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
          } catch {
            resolve({});
          }
        });
      });

    server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-omg-boot": bootId,
          "x-omg-events-oldest": "0",
          "x-omg-events-latest": String(eventSeq),
        });
        res.flushHeaders?.();
        sseClients.add(res);
        markSseConnected();
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname.startsWith("/v1/ui")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ values: {} }));
        return;
      }
      if (url.pathname.startsWith("/v1/call/")) {
        const entryName = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        const input = await readBody(req);
        const ok = (data: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { text: "", data } }));
        };
        if (entryName === "account_whoami") return ok({ user: null });
        if (entryName === "chat_commands") return ok({ commands: [] });
        if (entryName === "chat_limits") return ok({ agents: [{ limits: [] }] });
        if (entryName === "chat_models") {
          const agent = String(input.agent ?? "antigravity");
          modelCalls.push({ ...input, agent });
          if (holdModels) await new Promise<void>((resolve) => (releaseModels = resolve));
          if (failModelsFor === agent) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: { code: "unavailable", message: "transient model probe failure" } }));
            return;
          }
          return ok({ agent, models: modelsByAgent[agent] ?? [] });
        }
        if (entryName === "chats") {
          if (holdNextChatsList) {
            const gate = holdNextChatsList;
            holdNextChatsList = undefined;
            const snapshot = [...chatsMap.values()].map((c) => ({ ...c }));
            gate.markStarted();
            const override = await new Promise<ChatSummary[]>((resolve) => (gate.resolve = resolve));
            return ok({ chats: override.length ? override : snapshot, agents, defaultPermission: "auto" });
          }
          return ok({ chats: [...chatsMap.values()], agents, defaultPermission: "auto" });
        }
        if (entryName === "chat_show") {
          const chat = chatsMap.get(String(input.chat));
          return ok({ chat, items: [], later: [] });
        }
        if (entryName === "chat_start") {
          startCalls.push(input);
          const id = `c${chatsMap.size + 1}`;
          const now = new Date().toISOString();
          const summary: ChatSummary = {
            id,
            project: ROOT,
            agent: String(input.agent ?? "antigravity"),
            ...(typeof input.model === "string" ? { model: input.model } : {}),
            ...(typeof input.effort === "string" && input.effort !== "default" ? { effort: input.effort } : {}),
            ...(typeof input.speed === "string" && input.speed !== "default" ? { speed: input.speed } : {}),
            title: "",
            createdAt: now,
            updatedAt: now,
            status: "idle",
            permission: "auto",
            auto: true,
          };
          chatsMap.set(id, summary);
          publishEvent("chat.changed", { project: ROOT, chat: id, summary });
          publishEvent("chat.status", { project: ROOT, chat: id, status: "idle" });
          return ok(summary);
        }
        if (entryName === "chat_send") {
          sendCalls.push(input);
          const id = String(input.chat);
          const jobId = `job-${++jobSeq}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, job: { id: jobId, entry: "chat_send", status: "running", createdAt: new Date().toISOString() } }));
          const chat = chatsMap.get(id)!;
          if (holdNextSend) {
            const gate = holdNextSend;
            holdNextSend = undefined;
            gate.markStarted();
            await new Promise<void>((resolve) => (gate.resolve = resolve));
          }
          const isBusy = chat.status === "working";
          if (isBusy) {
            if ((input.delivery === "steer" || input.now) && !input.agent && !input.model && !input.effort && !input.speed) {
              publishEvent("chat.item", { project: ROOT, chat: id, item: { id: String(jobSeq), kind: "user", text: String(input.text), steered: true, at: new Date().toISOString() } });
              publishEvent("job.progress", { id: jobId, entry: "chat_send", progress: { message: "Sent into the turn: the agent reads it after its current step." } });
              return;
            }
            const nextQueued = [
              ...(chat.queued ?? []),
              {
                id: `q${jobSeq}`,
                text: String(input.text),
                ...(typeof input.agent === "string" ? { agent: input.agent } : {}),
                ...(typeof input.model === "string" ? { model: input.model } : {}),
                ...(typeof input.effort === "string" ? { effort: input.effort } : {}),
                ...(typeof input.speed === "string" ? { speed: input.speed } : {}),
                at: new Date().toISOString(),
              },
            ];
            chatsMap.set(id, { ...chat, queued: nextQueued });
            publishEvent("chat.queue", { project: ROOT, chat: id, queued: nextQueued });
            publishEvent("job.progress", { id: jobId, entry: "chat_send", progress: { message: `Queued as q${jobSeq}.` } });
            return;
          }
          const prevKey = `${chat.agent}\0${chat.model ?? ""}\0${chat.effort ?? ""}\0${chat.speed ?? ""}`;
          const nextAgent = typeof input.agent === "string" ? input.agent : chat.agent;
          const nextModel = typeof input.model === "string" ? input.model : typeof input.agent === "string" ? undefined : chat.model;
          const nextEffort = input.effort === "default" ? undefined : typeof input.effort === "string" ? input.effort : (nextModel !== chat.model || nextAgent !== chat.agent ? undefined : chat.effort);
          const nextSpeed = input.speed === "default" ? undefined : typeof input.speed === "string" ? input.speed : (nextModel !== chat.model || nextAgent !== chat.agent ? undefined : chat.speed);
          const updated: ChatSummary = {
            ...chat,
            agent: nextAgent,
            ...(nextModel !== undefined ? { model: nextModel } : {}),
            ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
            ...(nextSpeed !== undefined ? { speed: nextSpeed } : {}),
            status: "working",
          };
          if (nextModel === undefined) delete updated.model;
          if (nextEffort === undefined) delete updated.effort;
          if (nextSpeed === undefined) delete updated.speed;
          chatsMap.set(id, updated);
          const nextKey = `${updated.agent}\0${updated.model ?? ""}\0${updated.effort ?? ""}\0${updated.speed ?? ""}`;
          if (nextKey !== prevKey) publishEvent("chat.changed", { project: ROOT, chat: id, summary: updated });
          publishEvent("chat.item", { project: ROOT, chat: id, item: { id: String(jobSeq), kind: "user", text: String(input.text), at: new Date().toISOString() } });
          publishEvent("chat.status", { project: ROOT, chat: id, status: "working" });
          publishEvent("job.progress", { id: jobId, entry: "chat_send", progress: { message: "Sent." } });
          return;
        }
        return ok({});
      }
      if (url.pathname.startsWith("/assets/")) {
        const assetPath = path.join(home, "app", url.pathname);
        if (existsSync(assetPath)) {
          res.writeHead(200, { "content-type": assetPath.endsWith(".css") ? "text/css" : "text/javascript" });
          res.end(readFileSync(assetPath));
          return;
        }
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readFileSync(path.join(home, "app/index.html")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    browser = await launchBrowser();
    const context = await browser.newContext({ locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 7a. Cold start with models held pending: pickerFallback still renders an active remembered effort immediately.
    holdModels = true;
    await page.addInitScript({
      content: `localStorage.setItem("ohmygame:model-recents", JSON.stringify([{ agent: "antigravity", id: "gemini-neon", effort: "xhigh" }]));`,
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector(".model-selector-trigger");
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("xHigh");
    holdModels = false;
    releaseModels?.();
    await expect.poll(() => page.locator(".model-selector-name").textContent()).toBe("Gemini Neon");
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("xHigh");
    // Wait until `engine.ts`'s deferred `pageSettled` SSE stream has connected before driving live SSE races.
    await sseConnected;

    // 1. New chat with non-default effort ("xhigh"): sending delays chat_send while chat_start emits chat.status: "idle" + chat_show runs.
    // Every single React render frame must keep "xHigh" (never flicker to default "High" or blank).
    let markSendStarted!: () => void;
    const sendGate1 = {
      resolve: () => {},
      started: new Promise<void>((resolve) => (markSendStarted = resolve)),
      markStarted: () => markSendStarted(),
    };
    holdNextSend = sendGate1;
    await page.evaluate("window.__clearFrames()");
    const firstSend = page.evaluate(`window.__chat.send("hello from new chat")`);
    await sendGate1.started;
    await page.waitForTimeout(40);
    sendGate1.resolve();
    const chatId = (await firstSend) as string;
    expect(startCalls[0]).toMatchObject({ agent: "antigravity", model: "gemini-neon", effort: "xhigh" });
    const frames1 = (await page.evaluate("window.__effortFrames")) as { label: string }[];
    expect(frames1.length).toBeGreaterThan(0);
    expect(frames1.every((frame) => frame.label === "xHigh")).toBe(true);

    // Finish Turn 1 while holding the `chats` refresh so we can simulate a stale pre-change `loadList()` resolving after Turn 2 starts.
    let markListStarted!: () => void;
    const listGate = {
      resolve: (_chats: ChatSummary[]) => {},
      started: new Promise<void>((resolve) => (markListStarted = resolve)),
      markStarted: () => markListStarted(),
    };
    holdNextChatsList = listGate;
    chatsMap.set(chatId, { ...chatsMap.get(chatId)!, status: "idle" });
    publishEvent("chat.status", { project: ROOT, chat: chatId, status: "idle" });
    await listGate.started;

    // 2. Existing chat resetting effort from "xhigh" back to default ("high") while stale loadList() (`effort: "xhigh"`) is in flight.
    // Also verifies ModelPicker.selectLevel normalizes defaultEffort in localStorage recents (no explicit "high" pinned).
    await page.locator(".model-selector-trigger").click();
    await page.locator('.model-picker-thinking button[role="radio"]', { hasText: /^High$/ }).click();
    const recentsAfterDefault = JSON.parse((await page.evaluate(`localStorage.getItem("ohmygame:model-recents")`)) as string) as { effort?: string }[];
    expect(recentsAfterDefault[0]?.effort).toBeUndefined();
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("High");

    await page.evaluate("window.__clearFrames()");
    await page.evaluate(`window.__chat.send("back to default effort")`);
    // Now resolve the stale pre-send loadList() (which still had effort: "xhigh"). Replayed chat.changed must prevent flicker back to "xHigh".
    listGate.resolve([{ ...chatsMap.get(chatId)!, effort: "xhigh", status: "idle" }]);
    await page.waitForTimeout(40);
    const frames2 = (await page.evaluate("window.__effortFrames")) as { label: string }[];
    expect(frames2.every((frame) => frame.label === "High")).toBe(true);

    // 3. Queued message while Turn 2 is "working" (at default "High"): pick "xHigh", queue Message 3, then verify:
    //    (a) a subsequent Send Now (steer) does NOT inherit Message 3's effort override (picked was cleared cleanly),
    //    (b) Turn 2 ending (`idle` + `loadList` with Turn 2's effort + queued q) stays "xHigh",
    //    (c) Turn 3 handoff (`chat.changed` before `chat.queue: []`) keeps every single frame on "xHigh".
    await page.evaluate(`window.__chat.chooseEffort("xhigh")`);
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("xHigh");
    await page.evaluate("window.__clearFrames()");
    await page.evaluate(`window.__chat.send("queued at xhigh")`);
    await page.evaluate(`window.__chat.send("steered follow-up", [], undefined, [], false, false, [], { delivery: "steer" })`);
    expect(sendCalls.at(-1)).toMatchObject({ text: "steered follow-up", delivery: "steer" });
    expect(sendCalls.at(-1)?.effort).toBeUndefined();
    // Queueing a second override ("low") and unqueuing it cleanly reverts back to Message 3's queued "xHigh".
    const prevQueue = chatsMap.get(chatId)!.queued ?? [];
    await page.evaluate(`window.__chat.chooseEffort("low")`);
    await page.evaluate(`window.__chat.send("queued temp low")`);
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("Low");
    chatsMap.set(chatId, { ...chatsMap.get(chatId)!, queued: prevQueue });
    publishEvent("chat.queue", { project: ROOT, chat: chatId, queued: prevQueue });
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("xHigh");
    await page.evaluate("window.__clearFrames()");
    // Turn 2 finishes while Message 3 sits queued; loadList() returns Turn 2's effort (undefined) alongside queued effort "xhigh". Display must stay "xHigh".
    chatsMap.set(chatId, { ...chatsMap.get(chatId)!, status: "idle" });
    publishEvent("chat.status", { project: ROOT, chat: chatId, status: "idle" });
    await page.waitForTimeout(40);
    // Turn 3 starts: engine emits chat.changed with effort: "xhigh" FIRST, then clears chat.queue, then working.
    const { queued: _droppedQ, ...turn3Base } = chatsMap.get(chatId)!;
    const turn3Chat: ChatSummary = { ...turn3Base, effort: "xhigh", status: "working" };
    chatsMap.set(chatId, turn3Chat);
    publishEvent("chat.changed", { project: ROOT, chat: chatId, summary: turn3Chat });
    publishEvent("chat.queue", { project: ROOT, chat: chatId, queued: [] });
    publishEvent("chat.status", { project: ROOT, chat: chatId, status: "working" });
    await page.waitForTimeout(40);
    const frames3 = (await page.evaluate("window.__effortFrames")) as { label: string }[];
    expect(frames3.every((frame) => frame.label === "xHigh")).toBe(true);

    // Finish Turn 3 so chat is idle at effort: "xhigh".
    chatsMap.set(chatId, { ...turn3Chat, status: "idle" });
    publishEvent("chat.status", { project: ROOT, chat: chatId, status: "idle" });
    await page.waitForTimeout(30);

    // 4. Mid-flight user effort change while send() is awaiting admission must not be clobbered when send() settles.
    await page.evaluate(`window.__chat.chooseEffort("low")`);
    let markMidSendStarted!: () => void;
    const midSendGate = {
      resolve: () => {},
      started: new Promise<void>((resolve) => (markMidSendStarted = resolve)),
      markStarted: () => markMidSendStarted(),
    };
    holdNextSend = midSendGate;
    const midSend = page.evaluate(`window.__chat.send("sent at low")`);
    await midSendGate.started;
    // User changes mind to "medium" for the NEXT message before admission completes.
    await page.evaluate(`window.__chat.chooseEffort("medium")`);
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("Medium");
    midSendGate.resolve();
    await midSend;
    await page.waitForTimeout(30);
    expect(await page.locator(".model-selector-reasoning-value").textContent()).toBe("Medium");

    // 5. Cross-agent switch to the SAME model ID (`antigravity` "ohmygame/shared" at "xhigh" -> `pi` "ohmygame/shared" default "medium"):
    // Must NOT leak old agent's effort before send, and must pass effort: "default" to reset any stored agent stay.
    const sharedChat: ChatSummary = { ...chatsMap.get(chatId)!, agent: "antigravity", model: "ohmygame/shared", effort: "xhigh", status: "idle" };
    chatsMap.set(chatId, sharedChat);
    publishEvent("chat.changed", { project: ROOT, chat: chatId, summary: sharedChat });
    publishEvent("chat.status", { project: ROOT, chat: chatId, status: "idle" });
    await page.evaluate(`window.__chat.chooseEffort("xhigh")`);
    await page.evaluate(`window.__chat.loadModels()`);
    await expect.poll(() => page.evaluate(`Boolean(window.__chat.picker.models?.some((m) => m.agent === "pi" && m.id === "ohmygame/shared"))`)).toBe(true);
    await page.evaluate(`window.__chat.pick(window.__chat.picker.models.find((m) => m.agent === "pi" && m.id === "ohmygame/shared"))`);
    await expect.poll(() => page.locator(".model-selector-reasoning-value").textContent()).toBe("Medium");
    await page.evaluate("window.__clearFrames()");
    await page.evaluate(`window.__chat.send("move to pi on shared model")`);
    expect(sendCalls.at(-1)).toMatchObject({ agent: "pi", model: "ohmygame/shared", effort: "default" });
    const frames5 = (await page.evaluate("window.__effortFrames")) as { label: string }[];
    expect(frames5.every((frame) => frame.label === "Medium")).toBe(true);

    // 6. Empty/failed chat_models retries with `refresh: true` and recovers automatically on SSE resync (engine restart).
    agents.push({ name: "codex", title: "Codex", installed: true });
    modelsByAgent.codex = [];
    // Trigger agents list reload via plugin.changed so `codex` enters `visibleAgentNames`.
    publishEvent("plugin.changed", { plugin: "sync" });
    await page.waitForTimeout(80);
    await page.evaluate(`window.__chat.loadModels()`);
    await expect.poll(() => modelCalls.filter((c) => c.agent === "codex").length).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(30);
    // Empty `[]` must not be persisted to localStorage (otherwise reload hydrates truthy `[]` and skips auto-load).
    const storedAfterEmpty = JSON.parse((await page.evaluate(`localStorage.getItem("ohmygame:agent-models:anon")`)) ?? "{}") as Record<string, unknown>;
    expect(storedAfterEmpty.codex).toBeUndefined();
    const beforeRetry = modelCalls.filter((c) => c.agent === "codex").length;
    // Empty result must retry with `refresh: true` on the next picker open.
    failModelsFor = "codex";
    await page.evaluate(`window.__chat.loadModels()`);
    await expect.poll(() => modelCalls.filter((c) => c.agent === "codex").length).toBeGreaterThan(beforeRetry);
    expect(modelCalls.filter((c) => c.agent === "codex").at(-1)?.refresh).toBe(true);
    // Simulate engine restart (new boot ID): SSE resync clears failed state and auto-reloads Codex with `refresh: true`.
    failModelsFor = undefined;
    modelsByAgent.codex = [{ id: "gpt-6", title: "GPT-6", default: true }];
    bootId = "test-boot-2";
    for (const res of sseClients) res.end();
    sseClients.clear();
    await expect.poll(() => page.evaluate(`Boolean(window.__chat.picker.models?.some((m) => m.agent === "codex" && m.id === "gpt-6"))`), { timeout: 5_000 }).toBe(true);
    expect(modelCalls.filter((c) => c.agent === "codex").at(-1)?.refresh).toBe(true);

    expect(pageErrors).toEqual([]);
  } finally {
    for (const res of sseClients) res.end();
    sseClients.clear();
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("StarCap syncs eligibility across origins, gates on /v1/ui, deduplicates out-of-order and rebooted events, snoozes unverified fallback visits, transfers focus, and isolates publish inline prompts", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-star-cap-"));
  let server: ReturnType<typeof createHttpServer> | undefined;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  try {
    mkdirSync(path.join(home, "app"), { recursive: true });
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "star-cap-entry.ts");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    writeFileSync(
      entry,
      `
import { createElement as h, useEffect, useRef, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import ${JSON.stringify(path.join(webRoot, "src/ui/tokens.css"))};
import ${JSON.stringify(path.join(webRoot, "src/ui/overlay.css"))};
import ${JSON.stringify(path.join(webRoot, "src/app.css"))};
import { followChoices } from ${JSON.stringify(path.join(webRoot, "src/choices.ts"))};
import { initLanguage } from ${JSON.stringify(path.join(webRoot, "src/i18n.ts"))};
import { StarCap, StarPromptInline } from ${JSON.stringify(path.join(webRoot, "src/pages/star-cap.tsx"))};
import { noteCleanChatTurn } from ${JSON.stringify(path.join(webRoot, "src/star-prompt.ts"))};
import { ToastProvider } from ${JSON.stringify(path.join(webRoot, "src/ui/index.ts"))};

(window as any).__noteTurn = noteCleanChatTurn;
function App() {
  const [mounted, setMounted] = useState(true);
  const [canShow, setCanShow] = useState(true);
  const [occupied, setOccupied] = useState(false);
  const [showPublishInline, setShowPublishInline] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  (window as any).__setMounted = setMounted;
  (window as any).__setCanShow = setCanShow;
  (window as any).__setOccupied = setOccupied;
  (window as any).__setShowPublishInline = setShowPublishInline;
  useEffect(() => followChoices(() => () => {}), []);
  return h(
    ToastProvider,
    null,
    h(
      "div",
      { className: "composer" },
      mounted ? h(StarCap, { canShow, occupied, onRestoreFocus: () => editor.current?.focus() }) : null,
      h("textarea", { ref: editor, className: "prompt-editor" }),
    ),
    showPublishInline ? h("div", { className: "publish-host" }, h(StarPromptInline, { surface: "skill_publish" })) : null,
  );
}
void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(App));
});
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--define",
        '__OMG_APP_VERSION__="0.0.0-test"',
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/star-cap-entry.css"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/star-cap-entry.js"></script></body></html>`,
    );

    const readJsonBody = (req: import("node:http").IncomingMessage) =>
      new Promise<Record<string, unknown>>((resolve) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          try {
            resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
          } catch {
            resolve({});
          }
        });
      });

    let starOutcome: { starred: boolean; via?: string; url: string } = { starred: true, via: "oauth", url: "https://github.com/WhiteTowerAI/ohmygame" };
    let holdStar: (() => void) | undefined;
    let holdUiGet: (() => void) | undefined;
    let starCalls = 0;
    const uiValues: Record<string, string> = { "omg.choicesMoved": "1" };
    server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/ui") {
        if (req.method === "GET" && holdUiGet) {
          await new Promise<void>((resolve) => {
            const release = holdUiGet!;
            holdUiGet = () => {
              release();
              resolve();
            };
          });
        }
        if (req.method === "PUT") {
          const body = (await readJsonBody(req)) as { values?: Record<string, string | null> };
          for (const [k, v] of Object.entries(body.values ?? {})) {
            if (v === null) delete uiValues[k];
            else uiValues[k] = v;
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ values: uiValues, event: 1 }));
        return;
      }
      if (url.pathname.startsWith("/v1/call/")) {
        const entryName = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        await readJsonBody(req);
        if (entryName === "github_star") {
          starCalls++;
          if (holdStar) {
            await new Promise<void>((resolve) => {
              const release = holdStar!;
              holdStar = () => {
                release();
                resolve();
              };
            });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { text: "", data: starOutcome } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { text: "", data: {} } }));
        return;
      }
      if (url.pathname.startsWith("/assets/")) {
        const file = path.join(home, "app", url.pathname);
        if (existsSync(file)) {
          res.writeHead(200, { "content-type": file.endsWith(".css") ? "text/css" : "text/javascript" });
          res.end(readFileSync(file));
          return;
        }
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readFileSync(path.join(home, "app/index.html")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    browser = await launchBrowser();
    const context = await browser.newContext({ locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${port}/`);
    // 1. Out-of-order duplicate events on the same boot (`101`, `102`, `101`) count as only 2 turns -> still hidden.
    await page.evaluate(`window.__noteTurn(101, "boot-a"); window.__noteTurn(102, "boot-a"); window.__noteTurn(101, "boot-a");`);
    await page.waitForTimeout(1400);
    expect(await page.locator(".composer .star-cap").count()).toBe(0);

    // 2. Engine reboot reusing numeric event ID `101` on `boot-b` counts as the 3rd turn and syncs eligibility to /v1/ui.
    await page.evaluate(`window.__noteTurn(101, "boot-b");`);
    await page.waitForSelector(".composer .star-cap");
    expect(await page.locator(".composer .star-cap-title").textContent()).toContain("open-source");
    await expect.poll(() => uiValues["omg.starPromptEligible"]).toBe("1");

    // 3. Reloading on a cold origin (empty localStorage) re-hydrates eligibility from /v1/ui so closing the page never loses the prompt.
    await page.evaluate("localStorage.clear();");
    await page.reload();
    await page.waitForSelector(".composer .star-cap");

    // 4. Once shown, typing (`canShow=false`) does not unmount or jump the cap.
    await page.evaluate("window.__setCanShow(false);");
    expect(await page.locator(".composer .star-cap").count()).toBe(1);
    await page.evaluate("window.__setCanShow(true);");

    // 5. Clicking the inline Shiba pup shows bark without remounting the cap or SVG, and hovering `?` opens the tooltip.
    await page.evaluate(`window.__capEl = document.querySelector(".composer .star-cap"); window.__pupSvg = document.querySelector(".inline-pup svg");`);
    await page.locator(".inline-pup").click();
    await page.waitForSelector(".inline-pup-bubble");
    expect(await page.evaluate(`document.querySelector(".composer .star-cap") === window.__capEl && document.querySelector(".inline-pup svg") === window.__pupSvg`)).toBe(true);
    await page.locator(".star-cap-help-btn").hover();
    await page.waitForSelector(".ui-tooltip");
    expect(await page.locator(".ui-tooltip").textContent()).toContain("open source");

    // 6. Delayed /v1/ui response carrying remote dismissal prevents a stale local cache from flashing the prompt.
    uiValues["omg.starPromptDismissed"] = "1";
    holdUiGet = () => {};
    await page.evaluate(`localStorage.removeItem("omg.starPromptDismissed"); localStorage.setItem("omg.starPromptTurns", "3");`);
    await page.reload();
    await page.waitForTimeout(1400);
    expect(await page.locator(".composer .star-cap").count()).toBe(0);
    holdUiGet?.();
    holdUiGet = undefined;
    await page.waitForTimeout(200);
    expect(await page.locator(".composer .star-cap").count()).toBe(0);

    // 7. Clicking Star calls github_star, shows the done banner, syncs /v1/ui dismissal, and restores composer focus.
    delete uiValues["omg.starPromptDismissed"];
    uiValues["omg.starPromptEligible"] = "1";
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.waitForSelector(".composer .star-cap");
    await page.locator(".composer .star-cap-action").click();
    await expect.poll(() => starCalls).toBe(1);
    await expect.poll(() => page.locator(".composer .star-cap.is-done").textContent()).toContain("Starred — thank you!");
    await expect.poll(() => uiValues["omg.starPromptDismissed"]).toBe("1");
    expect(await page.evaluate(`document.activeElement?.classList.contains("prompt-editor")`)).toBe(true);

    // 8. Browser fallback explains the second step, transfers keyboard focus onto the <a> link, and snoozes (not permanently dismisses) on 1st click,
    // then permanently dismisses on a 2nd unverified external click after the snooze expires.
    delete uiValues["omg.starPromptDismissed"];
    delete uiValues["omg.starPromptSnoozeUntil"];
    starOutcome = { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" };
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.evaluate(`window.__opened = 0; window.open = () => { window.__opened++; return null; };`);
    await page.waitForSelector(".composer .star-cap");
    await page.locator(".composer .star-cap-action").focus();
    await page.keyboard.press("Enter");
    const link = page.locator(".composer a.star-cap-action");
    await link.waitFor();
    expect(await link.textContent()).toBe("Open GitHub");
    expect(await page.locator(".composer .star-cap-title").textContent()).toContain("Finish starring on GitHub");
    expect(await link.getAttribute("href")).toBe("https://github.com/WhiteTowerAI/ohmygame");
    expect(await link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(await page.evaluate("window.__opened")).toBe(0);
    expect(await page.evaluate(`document.activeElement === document.querySelector(".composer a.star-cap-action")`)).toBe(true);
    // Prevent real navigation while clicking the fallback link.
    await page.evaluate(`document.querySelector(".composer a.star-cap-action").addEventListener("click", (e) => e.preventDefault());`);
    await link.click();
    await expect.poll(() => page.locator(".composer .star-cap").count()).toBe(0);
    await expect.poll(() => Number(uiValues["omg.starPromptSnoozeUntil"])).toBeGreaterThan(Date.now());
    expect(uiValues["omg.starPromptDismissed"]).toBeUndefined();
    // Simulate snooze expiration -> prompt returns once, and a 2nd unverified visit promotes to permanent dismissal.
    uiValues["omg.starPromptSnoozeUntil"] = String(Date.now() - 1000);
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.waitForSelector(".composer .star-cap");
    await page.locator(".composer .star-cap-action").click();
    await link.waitFor();
    await page.evaluate(`document.querySelector(".composer a.star-cap-action").addEventListener("click", (e) => e.preventDefault());`);
    await link.click();
    await expect.poll(() => uiValues["omg.starPromptDismissed"]).toBe("1");

    // 9. Dismissing with X while busy stays enabled, persists dismissal, and drops late fallback results cleanly.
    delete uiValues["omg.starPromptDismissed"];
    delete uiValues["omg.starPromptSnoozeUntil"];
    starOutcome = { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" };
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.waitForSelector(".composer .star-cap");
    holdStar = () => {};
    await page.locator(".composer .star-cap-action").click();
    await expect.poll(() => starCalls).toBe(4);
    expect(await page.locator(".composer .star-cap-dismiss").isDisabled()).toBe(false);
    await page.locator(".composer .star-cap-dismiss").click();
    await expect.poll(() => page.locator(".composer .star-cap").count()).toBe(0);
    await expect.poll(() => uiValues["omg.starPromptDismissed"]).toBe("1");
    expect(await page.evaluate(`document.activeElement?.classList.contains("prompt-editor")`)).toBe(true);
    holdStar?.();
    holdStar = undefined;
    await page.waitForTimeout(150);
    expect(await page.locator(".composer .star-cap").count()).toBe(0);

    // 10. Publish inline prompt (`StarPromptInline`) scopes busy/done state to itself without popping up a hidden composer StarCap.
    delete uiValues["omg.starPromptDismissed"];
    delete uiValues["omg.starPromptEligible"];
    starOutcome = { starred: true, via: "oauth", url: "https://github.com/WhiteTowerAI/ohmygame" };
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.evaluate(`window.__setCanShow(false); window.__setShowPublishInline(true);`);
    await page.waitForSelector(".publish-host .star-cap.is-inline");
    expect(await page.locator(".composer .star-cap").count()).toBe(0);
    await page.locator(".publish-host .star-cap-action").click();
    await expect.poll(() => page.locator(".publish-host .star-cap.is-done").textContent()).toContain("Starred — thank you!");
    expect(await page.locator(".composer .star-cap").count()).toBe(0);
    await expect.poll(() => uiValues["omg.starPromptDismissed"]).toBe("1");

    // 11. Module-owned star survives component unmount mid-request and still persists dismissal to /v1/ui.
    delete uiValues["omg.starPromptDismissed"];
    uiValues["omg.starPromptEligible"] = "1";
    starOutcome = { starred: true, via: "oauth", url: "https://github.com/WhiteTowerAI/ohmygame" };
    await page.evaluate(`localStorage.clear();`);
    await page.reload();
    await page.waitForSelector(".composer .star-cap");
    holdStar = () => {};
    await page.locator(".composer .star-cap-action").click();
    await expect.poll(() => starCalls).toBe(6);
    await page.evaluate("window.__setMounted(false);");
    holdStar?.();
    holdStar = undefined;
    await expect.poll(() => uiValues["omg.starPromptDismissed"]).toBe("1");

    expect(pageErrors).toEqual([]);
  } finally {
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("SkillBuilder previews locale-matched README first, pins scrolling/editing safely, recovers from save conflicts, and handles cross-doc saves", async () => {
  const studioHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-skill-builder-")));
  const appDir = path.join(studioHome, "app");
  mkdirSync(path.join(appDir, "assets"), { recursive: true });
  writeFileSync(
    path.join(appDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}.skill-builder{height:100%;overflow:auto}</style><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/skill-builder-entry.js"></script></body></html>`,
  );
  const prevWeb = process.env.OMG_WEB_DIR;
  process.env.OMG_WEB_DIR = appDir;
  const studioEngine = await startEngine({ home: studioHome, modules: [projectModule(), skillsModule()] });
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  try {
    const api = new EngineClient({ url: studioEngine.url, token: studioEngine.token });
    const created = (await api.run("project_new", { kind: "skill" })).data as { root: string };
    const skillDir = path.join(created.root, "skills", "my-skill");
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      '---\nname: my-skill\ndescription: "Voiceover pipeline for expressive trailers."\nmetadata:\n  ohmygame-title: Voiceover Director\n  ohmygame-title-zh-CN: 高表现力配音导演\n  ohmygame-description-zh-CN: 为宣传片打造高情绪配音。\n  ohmygame-categories: assets feel\n---\n\n# Voiceover Agent Contract\n\nAgent-only operational rule.\n',
    );
    writeFileSync(path.join(skillDir, "README.md"), "# Voiceover Director\n\nDefault English human overview.\n");
    // Start with an empty Chinese README so automatic Preview skips it and falls back cleanly to README.md.
    writeFileSync(path.join(skillDir, "README.zh-CN.md"), "  \n");
    mkdirSync(path.join(skillDir, "references"), { recursive: true });
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Deep Reference\n");

    // Second collection Skill starts with only a tall SKILL.md to verify first-README scroll pinning and Edit-tab switch pinning.
    const scrollSkillDir = path.join(created.root, "skills", "scroll-skill");
    mkdirSync(scrollSkillDir, { recursive: true });
    const tallBody = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: Scrollable SKILL.md body content.\n`).join("\n");
    writeFileSync(
      path.join(scrollSkillDir, "SKILL.md"),
      `---\nname: scroll-skill\ndescription: "Tall skill for scroll pinning test."\n---\n\n# Scroll Contract\n\n${tallBody}`,
    );
    const editPinDir = path.join(created.root, "skills", "edit-pin-skill");
    mkdirSync(editPinDir, { recursive: true });
    writeFileSync(
      path.join(editPinDir, "SKILL.md"),
      '---\nname: edit-pin-skill\ndescription: "Skill for Edit-tab switch pinning."\n---\n\n# Edit Pin Contract\n\nOriginal edit-pin body.\n',
    );

    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(studioHome, "skill-builder-entry.ts");
    writeFileSync(
      entry,
      `
import { createElement as h, useMemo, useState } from ${JSON.stringify(path.join(webRoot, "node_modules/react/index.js"))};
import { createRoot } from ${JSON.stringify(path.join(webRoot, "node_modules/react-dom/client.js"))};
import { projectClient } from ${JSON.stringify(path.join(webRoot, "src/engine.ts"))};
import { initLanguage } from ${JSON.stringify(path.join(webRoot, "src/i18n.ts"))};
import { ToastProvider } from ${JSON.stringify(path.join(webRoot, "src/ui/index.ts"))};
import { SkillBuilder } from ${JSON.stringify(path.join(webRoot, "src/pages/skill-builder.tsx"))};
import { useProjectSkill } from ${JSON.stringify(path.join(webRoot, "src/pages/studio-hooks.ts"))};

const root = ${JSON.stringify(created.root)};

function Harness() {
  const client = useMemo(() => projectClient(root), []);
  const state = useProjectSkill(client, root, true);
  const [opened, setOpened] = useState<string[]>([]);
  (window as unknown as { __reloadStudio?: () => Promise<unknown> }).__reloadStudio = () => state.reload();
  return h(
    ToastProvider,
    null,
    h("div", { "data-testid": "external-opens" }, opened.join(",")),
    h(SkillBuilder, {
      client,
      root,
      state,
      onOpenFile: (rel: string) => setOpened((prev) => [...prev, rel]),
    }),
  );
}

void initLanguage().then(() => {
  createRoot(document.getElementById("root")!).render(h(Harness));
});
`,
    );
    execFileSync("bun", ["build", entry, "--target=browser", "--format=esm", "--external", "virtual:changelog", "--external", "virtual:plugin-ui", "--outdir", path.join(appDir, "assets")], { cwd: webRoot, stdio: "pipe" });

    const { data: openData } = await api.run("web_open", { browser: false });
    const loginCode = new URL((openData as { url: string }).url).hash.slice(1);
    const loginRes = await fetch(`${studioEngine.url}/v1/login`, {
      method: "POST",
      headers: { "x-omg-web": "1" },
      body: JSON.stringify({ code: loginCode }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const [cookieName, cookieVal] = cookie.split("=");

    browser = await launchBrowser();
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1000, height: 480 } });
    await context.addCookies([{ name: cookieName!, value: cookieVal!, url: studioEngine.url }]);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const eventsConnected = page.waitForResponse((res) => res.url().includes("/v1/events"));
    await page.goto(`${studioEngine.url}/`);
    await page.waitForSelector(".skill-builder");
    // Activate ProjectWatch on the Studio folder just like ProjectPage does so disk edits emit live `project.changed` SSE events.
    const studioApi = new EngineClient({ url: studioEngine.url, token: studioEngine.token, cwd: created.root });
    await studioApi.run("project_files", {});
    // Select `my-skill` explicitly (collection skills are sorted alphabetically so `edit-pin-skill` may appear first).
    await page.getByRole("tab", { name: "my-skill" }).click();

    // 1. Empty README.zh-CN.md is skipped automatically; untouched Preview falls back to README.md.
    const picker = page.getByRole("combobox", { name: zhCNLocale.skillBuilder.documentLabel });
    await expect.poll(() => picker.textContent()).toContain("说明 · 默认");
    await expect.poll(() => page.locator(".skill-markdown").textContent()).toContain("Default English human overview.");

    // 2. Once AI writes non-empty Chinese README content, untouched Preview automatically upgrades to README.zh-CN.md.
    writeFileSync(path.join(skillDir, "README.zh-CN.md"), "# 高表现力配音导演\n\n中文用户说明正文。\n");
    await page.evaluate("window.__reloadStudio?.()");
    await expect.poll(() => picker.textContent()).toContain("说明 · 简体中文");
    await expect.poll(() => page.locator(".skill-markdown").textContent()).toContain("中文用户说明正文。");

    // 3. First-README scroll pinning: scrolling a single-doc SKILL.md pins it so AI adding the first README doesn't hijack Preview.
    await page.getByRole("tab", { name: "scroll-skill" }).click();
    await expect.poll(() => page.locator(".skill-markdown").textContent()).toContain("Paragraph 40:");
    await page.evaluate("(() => { const el = document.querySelector('.skill-builder'); if (el) { el.scrollTop = 120; el.dispatchEvent(new Event('scroll')); } })()");
    writeFileSync(path.join(scrollSkillDir, "README.zh-CN.md"), "# 滚动技能\n\n新建的中文说明。\n");
    await page.evaluate("window.__reloadStudio?.()");
    await expect.poll(() => picker.textContent()).toContain("Agent 指令");
    expect(await page.locator(".skill-markdown").textContent()).toContain("Paragraph 1:");

    // 4. Switching collection Skills while already on Edit tab pins the target Skill's document before the first keystroke.
    await page.getByRole("tab", { name: "my-skill" }).click();
    await picker.click();
    await page.getByRole("option", { name: /Agent 指令/ }).click();
    await expect.poll(() => page.locator(".skill-markdown").textContent()).toContain("Agent-only operational rule.");
    expect(await page.locator(".skill-markdown").textContent()).not.toContain("ohmygame-categories");

    await page.getByRole("tab", { name: zhCNLocale.skillBuilder.tabEdit }).click();
    const editor = page.locator("textarea.skill-builder-textarea");
    await editor.waitFor();
    await page.getByRole("tab", { name: "edit-pin-skill" }).click();
    await expect.poll(() => editor.inputValue()).toContain("Original edit-pin body.");
    writeFileSync(path.join(editPinDir, "README.zh-CN.md"), "# 编辑锁定技能\n\n不应抢占编辑器焦点。\n");
    await page.evaluate("window.__reloadStudio?.()");
    await expect.poll(() => picker.textContent()).toContain("Agent 指令");
    expect(await editor.inputValue()).toContain("Original edit-pin body.");

    // 5. Return to my-skill: editing SKILL.md stays pinned, tracks aggregate `*`, converges conflicts cleanly, and supports Overwrite & save.
    await page.getByRole("tab", { name: "my-skill" }).click();
    await expect.poll(() => editor.inputValue()).toContain("Agent-only operational rule.");
    const editedSkill = (await editor.inputValue()).replace("Agent-only operational rule.", "Author edited rule.");
    await editor.fill(editedSkill);

    writeFileSync(path.join(skillDir, "README.zh-CN.md"), "# 高表现力配音导演\n\n二次更新后的中文说明。\n");
    await page.evaluate("window.__reloadStudio?.()");
    await expect.poll(() => picker.textContent()).toContain("Agent 指令 *");
    expect(await editor.inputValue()).toContain("Author edited rule.");

    // Switching to README.zh-CN.md keeps the aggregate dirty asterisk on the Edit tab.
    await picker.click();
    await page.getByRole("option", { name: /说明 · 简体中文/ }).click();
    await expect.poll(() => page.getByRole("tab", { name: /编辑/ }).textContent()).toContain("*");

    // Trigger conflict on SKILL.md, verify external disk convergence automatically clears the conflict banner.
    await picker.click();
    await page.getByRole("option", { name: /Agent 指令/ }).click();
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      readFileSync(path.join(skillDir, "SKILL.md"), "utf8").replace("Agent-only operational rule.", "Conflicting AI edit."),
    );
    await page.getByRole("button", { name: zhCNLocale.common.save }).click();
    await page.getByRole("button", { name: zhCNLocale.skillBuilder.useDiskVersion }).waitFor();
    await page.getByRole("button", { name: zhCNLocale.skillBuilder.overwriteSave }).waitFor();
    await eventsConnected;
    writeFileSync(path.join(skillDir, "SKILL.md"), editedSkill);
    await expect.poll(() => page.getByRole("button", { name: zhCNLocale.skillBuilder.overwriteSave }).count(), { timeout: 5_000 }).toBe(0);
    await expect.poll(() => page.getByRole("tab", { name: /编辑/ }).textContent(), { timeout: 5_000 }).toBe(zhCNLocale.skillBuilder.tabEdit);

    // Trigger a fresh conflict and resolve via Overwrite & save.
    const overwrittenSkill = editedSkill.replace("Author edited rule.", "Author final rule.");
    await editor.fill(overwrittenSkill);
    writeFileSync(path.join(skillDir, "SKILL.md"), editedSkill.replace("Author edited rule.", "Second conflicting AI edit."));
    await page.getByRole("button", { name: zhCNLocale.common.save }).click();
    await page.getByRole("button", { name: zhCNLocale.skillBuilder.useDiskVersion }).waitFor();
    await page.getByRole("button", { name: zhCNLocale.skillBuilder.overwriteSave }).waitFor();
    await page.getByRole("button", { name: zhCNLocale.skillBuilder.overwriteSave }).click();
    await expect.poll(() => readFileSync(path.join(skillDir, "SKILL.md"), "utf8")).toContain("Author final rule.");
    await expect.poll(() => page.getByRole("tab", { name: /编辑/ }).textContent()).toBe(zhCNLocale.skillBuilder.tabEdit);

    // 6. Cross-document save completion must not invalidate or stall another document's pending read.
    let releaseSave!: () => void;
    let releaseRead!: () => void;
    const saveStarted = new Promise<void>((resolve) => {
      void page.route("**/v1/call/file_write*", async (route) => {
        resolve();
        await new Promise<void>((done) => {
          releaseSave = done;
        });
        await route.continue();
      });
    });
    const readStarted = new Promise<void>((resolve) => {
      void page.route("**/v1/files*", async (route) => {
        if (route.request().url().includes("README.md")) {
          resolve();
          await new Promise<void>((done) => {
            releaseRead = done;
          });
        }
        await route.continue();
      });
    });
    await editor.fill(overwrittenSkill.replace("Author final rule.", "Cross-doc saved rule."));
    await page.getByRole("button", { name: zhCNLocale.common.save }).click();
    await saveStarted;
    await page.getByRole("tab", { name: /文件/ }).click();
    const readmeRow = page.locator(".plugin-builder-command", { has: page.locator("code", { hasText: /^README\.md$/ }) });
    await readmeRow.getByRole("button", { name: zhCNLocale.files.open }).click();
    await readStarted;
    // Complete SKILL.md's save BEFORE README.md's read resolves; README.md must still finish loading cleanly.
    releaseSave();
    await expect.poll(() => readFileSync(path.join(skillDir, "SKILL.md"), "utf8")).toContain("Cross-doc saved rule.");
    releaseRead();
    await expect.poll(() => picker.textContent()).toContain("说明 · 默认");
    await expect.poll(() => page.locator(".skill-markdown").textContent()).toContain("Default English human overview.");
    expect(await page.getByTestId("external-opens").textContent()).toBe("");
    await page.unrouteAll();

    // 7. Opening non-Studio files (references/guide.md) from Files routes to the Code panel.
    await page.getByRole("tab", { name: /文件/ }).click();
    const refRow = page.locator(".plugin-builder-command", { has: page.locator("code", { hasText: /^references\/guide\.md$/ }) });
    await refRow.getByRole("button", { name: zhCNLocale.files.open }).click();
    expect(await page.getByTestId("external-opens").textContent()).toBe("skills/my-skill/references/guide.md");
    expect(pageErrors).toEqual([]);
  } finally {
    if (browser) await browser.close();
    await studioEngine.close();
    rmSync(studioHome, { recursive: true, force: true, maxRetries: 20 });
    if (prevWeb === undefined) delete process.env.OMG_WEB_DIR;
    else process.env.OMG_WEB_DIR = prevWeb;
  }
}, 60_000);

test("usage-data tracks pricing coverage, preserves cost-only rows, summarizes media, and hands off project filters once", () => {
  const stats = {
    today: "2026-12-30",
    projects: [{ root: "/games/alpha", name: "Alpha" }],
    agents: { claude: "Claude Code", codex: "Codex" },
    rows: [
      {
        date: "2026-12-30",
        project: "/games/alpha",
        agent: "claude",
        model: "claude-sonnet-4-5",
        input: 100_000,
        output: 20_000,
        cacheRead: 50_000,
        cacheWrite: 0,
        costUsd: 1.2,
        turns: 2,
        durationMs: 120_000,
        pricing: { reportedTurns: 2, estimatedTurns: 0, unpricedTurns: 0 },
      },
      {
        date: "2026-12-29",
        project: "/games/alpha",
        agent: "codex",
        model: "",
        input: 40_000,
        output: 5_000,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
        turns: 1,
        durationMs: 60_000,
        pricing: { reportedTurns: 0, estimatedTurns: 0, unpricedTurns: 1 },
      },
      {
        date: "2026-11-01",
        project: "/games/alpha",
        agent: "claude",
        model: "cost-only",
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.08,
        turns: 1,
        durationMs: 10_000,
        pricing: { reportedTurns: 1, estimatedTurns: 0, unpricedTurns: 0 },
      },
    ],
    mediaRows: [
      { date: "2026-12-30", project: "/games/alpha", media: "image" as const, model: "openai/gpt-image-1", count: 3, durationMs: 9000 },
      { date: "2026-11-01", project: "/games/alpha", media: "audio" as const, model: "elevenlabs/sfx", count: 2, durationMs: 4000 },
    ],
  };

  const all = summarize(stats, "all");
  expect(hasUsageActivity(all.totals)).toBe(true);
  expect(all.totals.turns).toBe(4);
  expect(all.totals.costUsd).toBeCloseTo(1.28);
  expect(pricingCoverage(all.totals)).toEqual({ state: "partial", pricedTurns: 3, totalTurns: 4, unpricedTurns: 1 });
  expect(all.models.map((group) => group.key)).toEqual(["claude/claude-sonnet-4-5", "codex/", "claude/cost-only"]);

  const week = summarize(stats, "7d");
  expect(week.totals.turns).toBe(3);
  expect(pricingCoverage(week.models[0]!)).toEqual({ state: "complete", pricedTurns: 2, totalTurns: 2, unpricedTurns: 0 });
  expect(pricingCoverage(week.models[1]!)).toEqual({ state: "unavailable", pricedTurns: 0, totalTurns: 1, unpricedTurns: 1 });

  const mediaAll = summarizeMedia(stats.mediaRows, "all", stats.today);
  expect(mediaAll.total).toBe(5);
  expect(mediaAll.byKind).toEqual({ image: 3, video: 0, "3d": 0, audio: 2 });
  expect(summarizeMedia(stats.mediaRows, "7d", stats.today).total).toBe(3);

  setGlobalUsageTarget("/games/alpha", "all");
  expect(consumeGlobalUsageTarget()).toEqual({ project: "/games/alpha", range: "all" });
  expect(consumeGlobalUsageTarget()).toBeUndefined();
});

test("Mine lifecycle summaries, folder path shortening, and studio run-activity aggregation stay accurate", async () => {
  const { shortFolderPath } = await import("../apps/web/src/paths.ts");
  const { aggregateRunStatus, projectRunStatus, studioAttentionTone } = await import("../apps/web/src/run-alert-state.ts");
  const { classifyPluginStudioLifecycle, classifySkillStudioLifecycle } = await import("../apps/web/src/pages/project-refresh.ts");

  expect(shortFolderPath("/Users/alice/Git/lase")).toBe("~/Git/lase");
  expect(shortFolderPath("/home/bob/skills/combat/")).toBe("~/skills/combat");
  expect(shortFolderPath("C:\\Users\\Alice\\dev\\my-plugin")).toBe("~/dev/my-plugin");
  expect(shortFolderPath("/opt/shared/skills/lase")).toBe("…/skills/lase");

  const alerts = {
    working: new Set(["/studios/b"]),
    waiting: new Set(["/studios/a"]),
    unread: new Set(["/studios/c"]),
  };
  expect(projectRunStatus(alerts, "/studios/a")).toBe("waiting");
  expect(projectRunStatus(alerts, "/studios/b")).toBe("working");
  expect(projectRunStatus(alerts, "/studios/c")).toBe("unread");
  expect(projectRunStatus(alerts, "/studios/idle")).toBeUndefined();
  expect(aggregateRunStatus(alerts, ["/studios/c", "/studios/b", "/studios/a"])).toBe("waiting");
  expect(aggregateRunStatus(alerts, ["/studios/c", "/studios/b"])).toBe("working");
  expect(aggregateRunStatus(alerts, ["/studios/c", "/studios/idle"])).toBe("unread");
  expect(aggregateRunStatus(alerts, ["/studios/idle"])).toBeUndefined();
  expect(studioAttentionTone("waiting")).toBe("warning");
  expect(studioAttentionTone("working")).toBe("working");
  expect(studioAttentionTone("unread")).toBe("accent");
  expect(studioAttentionTone(undefined)).toBeUndefined();

  expect(classifySkillStudioLifecycle(1, [])).toEqual({ kind: "draft", totalCount: 1 });
  expect(classifySkillStudioLifecycle(2, [])).toEqual({ kind: "draft", totalCount: 2 });
  expect(classifySkillStudioLifecycle(1, [{ scope: "global", mode: "on-demand" }])).toEqual({ kind: "on-demand", totalCount: 1 });
  expect(classifySkillStudioLifecycle(1, [{ scope: "global", mode: "always" }])).toEqual({ kind: "always", totalCount: 1 });
  expect(classifySkillStudioLifecycle(1, [{ scope: "global", off: "disabled" }])).toEqual({ kind: "disabled", totalCount: 1 });
  expect(classifySkillStudioLifecycle(2, [{ scope: "global", mode: "always" }])).toEqual({ kind: "partial", linkedCount: 1, totalCount: 2 });
  expect(classifySkillStudioLifecycle(2, [{ scope: "global", mode: "always" }, { scope: "global", mode: "on-demand" }])).toEqual({ kind: "mixed", totalCount: 2 });
  expect(classifySkillStudioLifecycle(2, [{ scope: "global", mode: "always" }, { scope: "global", off: "disabled" }])).toEqual({ kind: "partial-disabled", disabledCount: 1, totalCount: 2 });
  expect(classifySkillStudioLifecycle(2, [{ scope: "global", off: "disabled" }, { scope: "global", off: "disabled" }])).toEqual({ kind: "disabled", totalCount: 2 });

  expect(classifyPluginStudioLifecycle({ disabled: false }, { linkScope: "global" })).toBe("global");
  expect(classifyPluginStudioLifecycle({ disabled: true }, { linkScope: "global", disabled: true })).toBe("disabled");
  expect(classifyPluginStudioLifecycle(undefined, { linkScope: "studio" })).toBe("studio");
  expect(classifyPluginStudioLifecycle(undefined, { linkScope: "none" })).toBe("unlinked");
  expect(classifyPluginStudioLifecycle(undefined, undefined)).toBe("studio");
});

test("useChat recovers delayed sends via job-scoped admission, bounded job probes, monotonic cursors, and clean chat-switch/unmount teardown", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-chat-recovery-"));
  let server: ReturnType<typeof createHttpServer> | undefined;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  const sseClients = new Set<import("node:http").ServerResponse>();
  try {
    mkdirSync(path.join(home, "app", "assets"), { recursive: true });
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "chat-recovery-entry.tsx");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    writeFileSync(
      entry,
      `
import React, { useMemo, useState } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { ensureEventStream, projectClient } from ${JSON.stringify(path.join(webRoot, "src/engine.ts"))};
import { useChat, useChatItems } from ${JSON.stringify(path.join(webRoot, "src/pages/chat.tsx"))};

const ROOT = "/tmp/recovery-project";

function ChatProbe() {
  const client = useMemo(() => projectClient(ROOT), []);
  const state = useChat(client, ROOT);
  const items = useChatItems(state);
  (window as any).__chat = state;
  (window as any).__ensure = ensureEventStream;
  (window as any).__snapshot = () => ({
    current: state.current,
    status: state.status,
    starting: state.starting,
    model: state.model,
    queued: state.queued,
    chats: state.chats,
    failed: state.failed,
    items: state.itemsStore.getSnapshot(),
  });
  return React.createElement("div", { "data-testid": "probe", "data-status": state.status, "data-items": String(items.length) }, String(items.length));
}

function App() {
  const [mounted, setMounted] = useState(true);
  (window as any).__setMounted = setMounted;
  return mounted ? React.createElement(ChatProbe) : React.createElement("div", { "data-testid": "unmounted" }, "off");
}

createRoot(document.getElementById("root")!).render(React.createElement(App));
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/chat-recovery-entry.js"></script></body></html>`,
    );

    const ROOT = "/tmp/recovery-project";
    let currentBoot = "boot-rec-01";
    let sseConnections = 0;
    let eventSeq = 1;
    let ssePaused = false;
    const bufferedFrames: string[] = [];
    let markSseConnected!: () => void;
    const sseConnected = new Promise<void>((resolve) => (markSseConnected = resolve));

    const writeSse = (frame: string) => {
      for (const res of sseClients) res.write(frame);
    };
    const publishEvent = (type: string, data: unknown, options: { force?: boolean; id?: number } = {}): number => {
      const id = options.id ?? ++eventSeq;
      if (id > eventSeq) eventSeq = id;
      const frame = `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, type, at: new Date().toISOString(), data })}\n\n`;
      if (!ssePaused || options.force) writeSse(frame);
      else bufferedFrames.push(frame);
      return id;
    };
    const flushSse = () => {
      ssePaused = false;
      const pending = bufferedFrames.splice(0, bufferedFrames.length);
      for (const frame of pending) writeSse(frame);
    };

    const agents = [{ name: "pi", title: "OhMyGame", installed: true, default: true }];
    const nowIso = new Date().toISOString();
    const chatsMap = new Map<string, ChatSummary>([
      ["c1", { id: "c1", project: ROOT, agent: "pi", title: "Chat 1", createdAt: nowIso, updatedAt: nowIso, status: "idle", permission: "auto", auto: true }],
      ["c2", { id: "c2", project: ROOT, agent: "pi", title: "Chat 2", createdAt: nowIso, updatedAt: "2026-01-01T00:00:00.000Z", status: "idle", permission: "auto", auto: true }],
    ]);
    const itemsMap = new Map<string, ChatItem[]>([
      ["c1", []],
      ["c2", []],
    ]);
    const jobsMap = new Map<string, { status: "running" | "succeeded" | "failed" | "cancelled"; progress?: { message: string }; error?: { code: string; message: string; retryable: boolean } }>();
    const chatShowCalls: string[] = [];
    const jobProbeCalls: string[] = [];
    let sendCallCount = 0;
    let nextSendHandler: ((input: Record<string, unknown>, res: import("node:http").ServerResponse) => Promise<void> | void) | undefined;
    let nextChatShowGate: { started: () => void; aborted?: () => void; release: Promise<void> } | undefined;
    const chatShowGates: { started: () => void; aborted?: () => void; release: Promise<void> }[] = [];
    let failChatShowCount = 0;
    let nextChatStartGate: { started: () => void; release: Promise<void> } | undefined;
    let nextJobProbeGate: { started: () => void; release: Promise<void> } | undefined;
    const jobProbeGates: { started: () => void; release: Promise<void> }[] = [];
    let nextEditHandler: ((input: Record<string, unknown>, res: import("node:http").ServerResponse) => Promise<void> | void) | undefined;

    const readBody = (req: import("node:http").IncomingMessage) =>
      new Promise<Record<string, unknown>>((resolve) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          try {
            resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
          } catch {
            resolve({});
          }
        });
      });

    server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-omg-boot": currentBoot,
          "x-omg-oldest": "1",
          "x-omg-latest": String(eventSeq),
        });
        res.flushHeaders?.();
        res.write(": connected\n\n");
        sseClients.add(res);
        sseConnections += 1;
        markSseConnected();
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname.startsWith("/v1/jobs/")) {
        const jobId = decodeURIComponent(url.pathname.slice("/v1/jobs/".length));
        jobProbeCalls.push(jobId);
        const jobGate = nextJobProbeGate ?? jobProbeGates.shift();
        if (jobGate) {
          if (jobGate === nextJobProbeGate) nextJobProbeGate = undefined;
          jobGate.started();
          await jobGate.release;
        }
        const state = jobsMap.get(jobId);
        res.setHeader("x-omg-boot", currentBoot);
        res.setHeader("x-omg-latest", String(eventSeq));
        if (!state) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "No job", retryable: false } }));
          return;
        }
        if (state.status === "succeeded") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { text: "ok" } }));
          return;
        }
        if (state.status === "failed" || state.status === "cancelled") {
          res.writeHead(state.status === "cancelled" ? 409 : 500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: state.error ?? { code: "cancelled", message: "Cancelled", retryable: false } }));
          return;
        }
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, job: { id: jobId, entry: "chat_send", status: "running", startedAt: nowIso, ...(state.progress ? { progress: state.progress } : {}) } }));
        return;
      }
      if (url.pathname.startsWith("/v1/call/")) {
        const entryName = decodeURIComponent(url.pathname.slice("/v1/call/".length));
        const input = await readBody(req);
        res.setHeader("x-omg-boot", currentBoot);
        res.setHeader("x-omg-latest", String(eventSeq));
        const ok = (data: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { text: "", data } }));
        };
        if (entryName === "chat_commands") return ok({ commands: [] });
        if (entryName === "chat_models") return ok({ agent: "pi", models: [{ id: "m1", title: "M1", default: true }] });
        if (entryName === "chats") return ok({ chats: [...chatsMap.values()], agents, defaultPermission: "auto" });
        if (entryName === "chat_start") {
          if (nextChatStartGate) {
            const gate = nextChatStartGate;
            nextChatStartGate = undefined;
            gate.started();
            await gate.release;
          }
          const created: ChatSummary = {
            id: `c${chatsMap.size + 1}`,
            project: ROOT,
            agent: "pi",
            title: "",
            createdAt: nowIso,
            updatedAt: nowIso,
            status: "idle",
            permission: "auto",
            auto: true,
          };
          chatsMap.set(created.id, created);
          itemsMap.set(created.id, []);
          return ok(created);
        }
        if (entryName === "chat_show") {
          const id = String(input.chat);
          chatShowCalls.push(id);
          if (failChatShowCount > 0) {
            failChatShowCount -= 1;
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: { code: "unavailable", message: "transient show failure", retryable: true } }));
            return;
          }
          const showGate = nextChatShowGate ?? chatShowGates.shift();
          if (showGate) {
            if (showGate === nextChatShowGate) nextChatShowGate = undefined;
            if (showGate.aborted) {
              res.on("close", () => {
                if (!res.writableEnded) showGate.aborted!();
              });
            }
            showGate.started();
            await showGate.release;
            if (res.destroyed || res.writableEnded) return;
          }
          return ok({ chat: chatsMap.get(id), items: itemsMap.get(id) ?? [], later: [], boot: currentBoot, event: eventSeq });
        }
        if (entryName === "chat_edit" && nextEditHandler) {
          const handler = nextEditHandler;
          await handler(input, res);
          return;
        }
        if (entryName === "chat_send") {
          sendCallCount += 1;
          if (nextSendHandler) {
            const handler = nextSendHandler;
            await handler(input, res);
            return;
          }
        }
        return ok({});
      }
      if (url.pathname.startsWith("/assets/")) {
        const assetPath = path.join(home, "app", url.pathname);
        if (existsSync(assetPath)) {
          res.writeHead(200, { "content-type": "text/javascript" });
          res.end(readFileSync(assetPath));
          return;
        }
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readFileSync(path.join(home, "app/index.html")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    browser = await launchBrowser();
    const context = await browser.newContext({ locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('[data-testid="probe"]');
    await sseConnected;
    await expect.poll(() => chatShowCalls.includes("c1")).toBe(true);

    // (a) Delayed SSE + already persisted on HTTP 202: resolves composer immediately, recovers once via chat_show, and deduplicates late SSE replay.
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    ssePaused = true;
    nextSendHandler = (input, res) => {
      const id = String(input.chat);
      const userItem: ChatItem = { id: "1", at: new Date().toISOString(), kind: "user", text: String(input.text) };
      itemsMap.set(id, [userItem]);
      chatsMap.set(id, { ...chatsMap.get(id)!, status: "working" });
      jobsMap.set("job-a", { status: "running", progress: { message: "Sent." } });
      publishEvent("chat.item", { project: ROOT, chat: id, item: userItem });
      publishEvent("chat.status", { project: ROOT, chat: id, status: "working" });
      publishEvent("job.progress", { id: "job-a", entry: "chat_send", progress: { message: "Sent." } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-a", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    const sendAStart = Date.now();
    await page.evaluate(`window.__chat.send("hello persisted")`);
    expect(Date.now() - sendAStart).toBeLessThan(200);
    await expect
      .poll(() => page.evaluate(`window.__snapshot()`))
      .toMatchObject({
        status: "working",
        items: [{ id: "1", kind: "user", text: "hello persisted" }],
      });
    const snapA = (await page.evaluate(`window.__snapshot()`)) as { chats: ChatSummary[] };
    expect(snapA.chats.find((c) => c.id === "c1")?.status).toBe("working");
    expect(chatShowCalls).toEqual(["c1"]);
    // Replaying delayed SSE events must not duplicate item "1" or trigger another chat_show.
    flushSse();
    await page.waitForTimeout(60);
    const afterFlushA = (await page.evaluate(`window.__snapshot()`)) as { items: ChatItem[] };
    expect(afterFlushA.items).toHaveLength(1);
    expect(chatShowCalls).toEqual(["c1"]);
    chatsMap.set("c1", { ...chatsMap.get("c1")!, status: "idle" });
    jobsMap.set("job-a", { status: "succeeded" });
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "idle" });
    publishEvent("job.finished", { id: "job-a", entry: "chat_send", status: "succeeded" });
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("idle");

    // (b) Slow prepare() > 250 ms: does NOT call chat_show at 250 ms while progress is undefined, then recovers right after progress flips truthy.
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    ssePaused = true;
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-b", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-b", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("slow prepare")`);
    await expect.poll(() => jobProbeCalls.includes("job-b")).toBe(true);
    await page.waitForTimeout(120);
    expect(chatShowCalls).toEqual([]);
    // Now prepare() completes and persists the user item + sets job.progress.
    const item2: ChatItem = { id: "2", at: new Date().toISOString(), kind: "user", text: "slow prepare" };
    itemsMap.set("c1", [...itemsMap.get("c1")!, item2]);
    chatsMap.set("c1", { ...chatsMap.get("c1")!, status: "working" });
    jobsMap.set("job-b", { status: "running", progress: { message: "Sent." } });
    await expect.poll(() => chatShowCalls.length, { timeout: 2_000 }).toBe(1);
    await expect.poll(() => page.evaluate(`window.__snapshot().items.map((i) => i.text)`)).toEqual(["hello persisted", "slow prepare"]);

    // (c) Two overlapping sends with identical text: Send A's SSE must NOT cancel Send B's job-scoped admission/recovery.
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    ssePaused = false;
    bufferedFrames.length = 0;
    let overlapCount = 0;
    nextSendHandler = (input, res) => {
      const n = ++overlapCount;
      const jobId = n === 1 ? "job-c1" : "job-c2";
      const id = String(input.chat);
      jobsMap.set(jobId, { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: jobId, entry: "chat_send", status: "running", startedAt: nowIso } }));
      if (n === 1) {
        setTimeout(() => {
          const q1 = { id: "q1", text: String(input.text), at: new Date().toISOString() };
          chatsMap.set(id, { ...chatsMap.get(id)!, queued: [q1] });
          jobsMap.set(jobId, { status: "running", progress: { message: "Queued as q1." } });
          publishEvent("chat.queue", { project: ROOT, chat: id, queued: [q1] }, { force: true });
          publishEvent("job.progress", { id: jobId, entry: "chat_send", progress: { message: "Queued as q1." } }, { force: true });
        }, 30);
      } else {
        setTimeout(() => {
          const existing = chatsMap.get(id)!.queued ?? [];
          const q2 = { id: "q2", text: String(input.text), at: new Date().toISOString() };
          chatsMap.set(id, { ...chatsMap.get(id)!, queued: [...existing, q2] });
          // Deliberately emit NO SSE for job-c2; recovery must probe job-c2 independently of job-c1's SSE.
          jobsMap.set(jobId, { status: "running", progress: { message: "Queued as q2." } });
        }, 120);
      }
    };
    await page.evaluate(`Promise.all([window.__chat.send("same text"), window.__chat.send("same text")])`);
    await expect.poll(() => jobProbeCalls.includes("job-c2"), { timeout: 2_000 }).toBe(true);
    await expect.poll(() => page.evaluate(`window.__snapshot().queued.map((q) => q.id)`), { timeout: 2_000 }).toEqual(["q1", "q2"]);

    // (d) Snapshot-ahead-of-delta & stale status/queue protection: stale event ids <= snap.id are ignored, newer partial-overlap deltas extend cleanly.
    const agentItem: ChatItem = { id: "3", at: new Date().toISOString(), kind: "agent", text: "Hello world" };
    itemsMap.set("c1", [...itemsMap.get("c1")!, agentItem]);
    const { queued: _dropQ, ...c1Idle } = chatsMap.get("c1")!;
    chatsMap.set("c1", { ...c1Idle, status: "idle" });
    eventSeq += 10;
    const snapCursor = eventSeq;
    // Switch c2 -> c1 so chat_show loads the snapshot stamped at `snapCursor`.
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    await page.evaluate(`window.__chat.open("c1")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().items.find((i) => i.id === "3")?.text`)).toBe("Hello world");
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("idle");

    // Replay stale events with id <= snapCursor: status, queue, and shorter delta must all be ignored.
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "working" }, { force: true, id: snapCursor - 3 });
    publishEvent("chat.queue", { project: ROOT, chat: "c1", queued: [{ id: "q-stale", text: "stale", at: nowIso }] }, { force: true, id: snapCursor - 2 });
    publishEvent("chat.delta", { project: ROOT, chat: "c1", item: "3", offset: 0, text: "Hel" }, { force: true, id: snapCursor - 1 });
    await page.waitForTimeout(80);
    expect(await page.evaluate(`window.__snapshot()`)).toMatchObject({
      status: "idle",
      queued: [],
    });
    expect(await page.evaluate(`window.__snapshot().items.find((i) => i.id === "3")?.text`)).toBe("Hello world");

    // Newer event (> snapCursor) with partial overlap extends cleanly; newer covered delta never truncates.
    publishEvent("chat.delta", { project: ROOT, chat: "c1", item: "3", offset: 6, text: "world!!!" }, { force: true, id: snapCursor + 1 });
    await expect.poll(() => page.evaluate(`window.__snapshot().items.find((i) => i.id === "3")?.text`)).toBe("Hello world!!!");
    publishEvent("chat.delta", { project: ROOT, chat: "c1", item: "3", offset: 0, text: "Hello" }, { force: true, id: snapCursor + 2 });
    await page.waitForTimeout(80);
    expect(await page.evaluate(`window.__snapshot().items.find((i) => i.id === "3")?.text`)).toBe("Hello world!!!");

    // (d2) Stale SSE arriving DURING an in-flight `chat_show` must NOT override a newer snapshot cursor (nor stick status at "working").
    const toolDone: ChatItem = { id: "4", at: nowIso, kind: "tool", title: "Build", status: "done", detail: "built" };
    itemsMap.set("c1", [...itemsMap.get("c1")!, toolDone]);
    chatsMap.set("c1", { ...chatsMap.get("c1")!, status: "idle" });
    eventSeq += 10;
    const midSnapCursor = eventSeq;
    let releaseMidShow!: () => void;
    let midShowStarted!: () => void;
    const onMidShowStarted = new Promise<void>((resolve) => (midShowStarted = resolve));
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    await expect.poll(() => chatShowCalls.at(-1)).toBe("c2");
    // Open c1 (triggers held chat_show at `midSnapCursor`), then deliver delayed SSE events (< midSnapCursor) mid-flight.
    nextChatShowGate = { started: midShowStarted, release: new Promise<void>((resolve) => (releaseMidShow = resolve)) };
    const openingC1 = page.evaluate(`window.__chat.open("c1")`);
    await onMidShowStarted;
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "working" }, { force: true, id: midSnapCursor - 4 });
    publishEvent(
      "chat.item",
      { project: ROOT, chat: "c1", item: { id: "4", at: nowIso, kind: "tool", title: "Build", status: "running" } },
      { force: true, id: midSnapCursor - 3 },
    );
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("working");
    releaseMidShow();
    await openingC1;
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("idle");
    expect(await page.evaluate(`window.__snapshot().items.find((i) => i.id === "4")?.status`)).toBe("done");
    // Delayed SSE event <= midSnapCursor arriving right after is skipped; genuinely newer event (> midSnapCursor) applies.
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "working" }, { force: true, id: midSnapCursor - 1 });
    await page.waitForTimeout(50);
    expect(await page.evaluate(`window.__snapshot().status`)).toBe("idle");
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "working" }, { force: true, id: midSnapCursor + 1 });
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("working");
    publishEvent("chat.status", { project: ROOT, chat: "c1", status: "idle" }, { force: true, id: midSnapCursor + 2 });
    await expect.poll(() => page.evaluate(`window.__snapshot().status`)).toBe("idle");

    // (d3) Fast `chat_edit` returning `{ ok: true, result }` while SSE is paused still reconciles transcript via `chat_show`.
    ssePaused = true;
    chatShowCalls.length = 0;
    nextEditHandler = (input, res) => {
      const id = String(input.chat);
      const editedItem: ChatItem = { id: "5", at: nowIso, kind: "user", text: String(input.text) };
      itemsMap.set(id, [...itemsMap.get(id)!, editedItem]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { text: "edited", data: { chat: chatsMap.get(id), items: [editedItem] } } }));
    };
    await page.evaluate(`window.__chat.edit("1", "fast edited prompt")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().items.some((i) => i.text === "fast edited prompt")`)).toBe(true);
    expect(chatShowCalls).toEqual(["c1"]);
    nextEditHandler = undefined;

    // (d4) Late failure on chat c1 must NOT clear `starting` or surface an error on active chat c2.
    ssePaused = false;
    bufferedFrames.length = 0;
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-cross-a", { status: "failed", error: { code: "failed", message: "Chat A boom", retryable: false } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-cross-a", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("from chat a")`);
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    let releaseCrossB!: () => void;
    let crossBStarted!: () => void;
    const onCrossBStarted = new Promise<void>((resolve) => (crossBStarted = resolve));
    const crossBGate = new Promise<void>((resolve) => (releaseCrossB = resolve));
    nextSendHandler = async (_input, res) => {
      crossBStarted();
      await crossBGate;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-cross-b", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    const sendCrossB = page.evaluate(`window.__chat.send("from chat b")`);
    await onCrossBStarted;
    await expect.poll(() => page.evaluate(`window.__snapshot().starting`)).toBe(true);
    publishEvent("job.finished", { id: "job-cross-a", entry: "chat_send", status: "failed" }, { force: true });
    await page.waitForTimeout(80);
    expect(await page.evaluate(`window.__snapshot().starting`)).toBe(true);
    expect(await page.evaluate(`window.__snapshot().failed`)).toBeUndefined();
    releaseCrossB();
    await sendCrossB;
    await page.evaluate(`window.__chat.open("c1")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c1");

    // (e1) Chat switch during active recovery cancels c1's watcher cleanly.
    ssePaused = true;
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-e1", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e1", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("switch during recovery")`);
    await expect.poll(() => jobProbeCalls.includes("job-e1")).toBe(true);
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    await page.waitForTimeout(350);
    expect(jobProbeCalls).toEqual([]);
    expect(chatShowCalls).toEqual(["c2"]);

    // (e2) Unmount before unconfirmed chat_send HTTP 202 returns rejects (preserving unsent draft) with zero leaked job probes or chat_show calls.
    await page.evaluate(`window.__chat.open("c1")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c1");
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    let releaseHttp!: () => void;
    let httpReceived!: () => void;
    const onHttpReceived = new Promise<void>((resolve) => (httpReceived = resolve));
    const httpGate = new Promise<void>((resolve) => (releaseHttp = resolve));
    nextSendHandler = async (_input, res) => {
      httpReceived();
      await httpGate;
      jobsMap.set("job-e2", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e2", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    const sendE2 = page.evaluate(`window.__chat.send("unmount before http").then(() => "ok", (err) => err?.body?.code ?? err?.message)`);
    await onHttpReceived;
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    releaseHttp();
    expect(await sendE2).toBe("cancelled");
    await page.waitForTimeout(350);
    expect(jobProbeCalls).toEqual([]);
    expect(chatShowCalls).toEqual([]);

    const remountOnC1 = async () => {
      chatShowCalls.length = 0;
      await page.evaluate(`window.__setMounted(true)`);
      await page.waitForSelector('[data-testid="probe"]');
      await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c1");
      await expect.poll(() => chatShowCalls.includes("c1")).toBe(true);
      chatShowCalls.length = 0;
      jobProbeCalls.length = 0;
    };
    const reconnectWithBoot = async (nextBoot: string) => {
      currentBoot = nextBoot;
      const prev = sseConnections;
      for (const res of sseClients) res.end();
      sseClients.clear();
      await expect
        .poll(async () => {
          if (sseConnections === prev) await page.evaluate(`window.__ensure()`);
          return sseConnections;
        })
        .toBeGreaterThan(prev);
    };

    // (e3) Unmount during 250 ms admission wait rejects immediately (preserving draft) with zero probes or chat_show calls.
    await remountOnC1();
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-e3", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e3", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    const e3Start = Date.now();
    const sendE3 = page.evaluate(`window.__chat.send("unmount during admission").then(() => "ok", (err) => err?.body?.code ?? err?.message)`);
    await page.waitForTimeout(40);
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    expect(await sendE3).toBe("cancelled");
    expect(Date.now() - e3Start).toBeLessThan(220);
    await page.waitForTimeout(350);
    expect(jobProbeCalls).toEqual([]);
    expect(chatShowCalls).toEqual([]);

    // (e4) Unmount during active recovery probe cancels the watcher immediately with zero follow-up probes.
    await remountOnC1();
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-e4", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e4", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("unmount during recovery")`);
    await expect.poll(() => jobProbeCalls.includes("job-e4")).toBe(true);
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    await page.waitForTimeout(350);
    expect(jobProbeCalls).toEqual([]);
    expect(chatShowCalls).toEqual([]);

    // (e5) Unmount during `chat_start` rejects without calling `chat_send` (preserving unsent composer draft),
    // rejected `chat_send` after unmount still rejects, and unmount during failed-admission `readJobError` still settles.
    await remountOnC1();
    sendCallCount = 0;
    let releaseStart!: () => void;
    let startReceived!: () => void;
    const onStartReceived = new Promise<void>((resolve) => (startReceived = resolve));
    nextChatStartGate = { started: startReceived, release: new Promise<void>((resolve) => (releaseStart = resolve)) };
    const startSend = page.evaluate(`window.__chat.send("unsent draft", [], undefined, [], false, false, [], { chat: null }).then(() => "ok", (err) => err?.body?.code ?? err?.message)`);
    await onStartReceived;
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    releaseStart();
    expect(await startSend).toBe("cancelled");
    expect(sendCallCount).toBe(0);

    // Unmount while failed admission's `readJobError` is STALLED (never released) aborts and rejects `send()` immediately without hanging.
    await remountOnC1();
    ssePaused = false;
    bufferedFrames.length = 0;
    let releaseErrProbe!: () => void;
    let errProbeStarted!: () => void;
    const onErrProbeStarted = new Promise<void>((resolve) => (errProbeStarted = resolve));
    nextJobProbeGate = { started: errProbeStarted, release: new Promise<void>((resolve) => (releaseErrProbe = resolve)) };
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-e5", { status: "failed", error: { code: "conflict", message: "reserved", retryable: false } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e5", entry: "chat_send", status: "running", startedAt: nowIso } }));
      setTimeout(() => publishEvent("job.finished", { id: "job-e5", entry: "chat_send", status: "failed" }, { force: true }), 20);
    };
    const errSend = page.evaluate(`window.__chat.send("will fail during unmount").then(() => "ok", (err) => err?.body?.code ?? err?.message)`);
    await onErrProbeStarted;
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    // Must reject immediately via unmount abort BEFORE releaseErrProbe() is ever called!
    expect(await errSend).toBe("failed");
    releaseErrProbe();

    // (e6) Genuine application `not_found` error (e.g. missing attached document) during recovery probe surfaces as an error instead of being swallowed as a missing job.
    await remountOnC1();
    ssePaused = true;
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-e6", { status: "failed", error: { code: "not_found", message: "There is no document docs/missing.md.", retryable: false } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-e6", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("with missing doc")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().failed`)).toBe("There is no document docs/missing.md.");
    expect(chatShowCalls).toEqual([]);

    // (f) Fast `edit()` whose SSE `job.finished` beats HTTP 202 (succeeded: no `pendingJobs` leak; failed: surfaces rejection).
    ssePaused = false;
    bufferedFrames.length = 0;
    chatShowCalls.length = 0;
    jobProbeCalls.length = 0;
    nextEditHandler = async (_input, res) => {
      publishEvent("job.finished", { id: "job-edit-fast-ok", entry: "chat_edit", status: "succeeded" }, { force: true });
      await new Promise((resolve) => setTimeout(resolve, 40));
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-edit-fast-ok", entry: "chat_edit", status: "running", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.edit("1", "fast succeeded edit")`);
    expect(chatShowCalls).toEqual([]);
    // Force an `onResync` reconnect: if `job-edit-fast-ok` had leaked into `pendingJobs`, `onResync` would probe it.
    await reconnectWithBoot("boot-rec-02");
    await expect.poll(() => chatShowCalls.includes("c1")).toBe(true);
    await page.waitForTimeout(60);
    expect(jobProbeCalls).not.toContain("job-edit-fast-ok");

    jobsMap.set("job-edit-fast-fail", { status: "failed", error: { code: "conflict", message: "edit conflict raced", retryable: false } });
    nextEditHandler = async (_input, res) => {
      publishEvent("job.finished", { id: "job-edit-fast-fail", entry: "chat_edit", status: "failed" }, { force: true });
      await new Promise((resolve) => setTimeout(resolve, 40));
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-edit-fast-fail", entry: "chat_edit", status: "running", startedAt: nowIso } }));
    };
    const fastFailEdit = await page.evaluate(
      `window.__chat.edit("1", "fast failed edit").then(() => "ok", (err) => err?.body?.message ?? err?.message)`,
    );
    expect(fastFailEdit).toBe("edit conflict raced");
    nextEditHandler = undefined;

    // (g) `onResync` reconciles lingering `pendingJobs` whose `job.finished` was missed during disconnect: probes job, clears `starting`, surfaces error, and removes it.
    jobProbeCalls.length = 0;
    chatShowCalls.length = 0;
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-resync-missed", { status: "running", progress: { message: "Sent." } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-resync-missed", entry: "chat_send", status: "running", startedAt: nowIso } }));
      setTimeout(() => {
        publishEvent("job.progress", { id: "job-resync-missed", entry: "chat_send", progress: { message: "Sent." } }, { force: true });
      }, 15);
    };
    await page.evaluate(`window.__chat.send("will fail during drop")`);
    expect(await page.evaluate(`window.__snapshot().starting`)).toBe(true);
    // Drop SSE, mark job failed on the engine without emitting SSE, and bump boot so reconnect triggers `onResync`.
    jobsMap.set("job-resync-missed", { status: "failed", error: { code: "failed", message: "missed failure during drop", retryable: false } });
    await reconnectWithBoot("boot-rec-03");
    await expect.poll(() => jobProbeCalls.includes("job-resync-missed")).toBe(true);
    await expect.poll(() => page.evaluate(`window.__snapshot().starting`)).toBe(false);
    await expect.poll(() => page.evaluate(`window.__snapshot().failed`)).toBe("missed failure during drop");
    // A subsequent reconnect must not re-probe the already-reconciled job.
    jobProbeCalls.length = 0;
    await reconnectWithBoot("boot-rec-04");
    await page.waitForTimeout(60);
    expect(jobProbeCalls).not.toContain("job-resync-missed");

    // (g2) `onResync` also reconciles a job that ALREADY has an active persisted `watchJobVisibility` watcher (which otherwise only calls `chat_show`).
    ssePaused = true;
    bufferedFrames.length = 0;
    jobProbeCalls.length = 0;
    let releaseG2Show!: () => void;
    let g2ShowStarted!: () => void;
    const onG2ShowStarted = new Promise<void>((resolve) => (g2ShowStarted = resolve));
    nextChatShowGate = { started: g2ShowStarted, release: new Promise<void>((resolve) => (releaseG2Show = resolve)) };
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-resync-persisted", { status: "running", progress: { message: "Sent." } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-resync-persisted", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("persisted watcher active across drop")`);
    await onG2ShowStarted;
    // Job fails while the persisted watcher is active and SSE drops + reconnects.
    jobsMap.set("job-resync-persisted", { status: "failed", error: { code: "failed", message: "persisted watcher missed failure", retryable: false } });
    await reconnectWithBoot("boot-rec-05");
    releaseG2Show();
    await expect.poll(() => jobProbeCalls.includes("job-resync-persisted")).toBe(true);
    await expect.poll(() => page.evaluate(`window.__snapshot().starting`)).toBe(false);
    await expect.poll(() => page.evaluate(`window.__snapshot().failed`)).toBe("persisted watcher missed failure");

    // (g3) Terminal `succeeded` probe in `watchJobVisibility` releases `pendingJobPicks` even when snapshot resync fails.
    ssePaused = true;
    bufferedFrames.length = 0;
    jobProbeCalls.length = 0;
    await page.evaluate(`window.__chat.chooseModel("m2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().model`)).toBe("m2");
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-pick-term", { status: "succeeded" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-pick-term", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    failChatShowCount = 10;
    await page.evaluate(`window.__chat.send("terminal probe fails resync")`);
    await expect.poll(() => jobProbeCalls.includes("job-pick-term")).toBe(true);
    await expect.poll(() => page.evaluate(`window.__snapshot().model`)).not.toBe("m2");
    failChatShowCount = 0;
    // Cancel the retrying persisted watcher cleanly by switching c2 -> c1 before (g4).
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    await page.evaluate(`window.__chat.open("c1")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c1");

    // (g4) HTTP `succeeded` without pre-ack SSE clears staged pick immediately so chat-switching before watcher finishes never orphans it.
    ssePaused = true;
    bufferedFrames.length = 0;
    await page.evaluate(`window.__chat.chooseModel("m2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().model`)).toBe("m2");
    nextSendHandler = (_input, res) => {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-http-ok-pick", entry: "chat_send", status: "succeeded", startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("http succeeded clears pick")`);
    await page.evaluate(`window.__chat.open("c2")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c2");
    chatShowCalls.length = 0;
    await page.evaluate(`window.__chat.open("c1")`);
    await expect.poll(() => page.evaluate(`window.__snapshot().current`)).toBe("c1");
    await expect.poll(() => chatShowCalls.includes("c1")).toBe(true);
    expect(await page.evaluate(`window.__snapshot().model`)).not.toBe("m2");

    // (g5) `onResync` snapshot (`seq N`) still applies when a watcher's `chat_show` (`seq N+1`) supersedes `syncSeq` and is then aborted by terminal reconciliation.
    ssePaused = true;
    bufferedFrames.length = 0;
    let releaseWatcherProbe!: () => void;
    let watcherProbeStarted!: () => void;
    const onWatcherProbeStarted = new Promise<void>((resolve) => (watcherProbeStarted = resolve));
    jobProbeGates.push({ started: watcherProbeStarted, release: new Promise<void>((resolve) => (releaseWatcherProbe = resolve)) });
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-g5", { status: "running" });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-g5", entry: "chat_send", status: "running", startedAt: nowIso } }));
    };
    const g5Start = Date.now();
    await page.evaluate(`window.__chat.send("syncSeq abort ordering")`);
    await onWatcherProbeStarted;

    // Arm deterministic gates for `onResync`'s `chat_show` (seq N) + probe, and the watcher's `chat_show` (seq N+1).
    itemsMap.set("c1", [...itemsMap.get("c1")!, { id: "g5-item", at: nowIso, kind: "agent", text: "from onResync snapshot" }]);
    let releaseResyncShow!: () => void;
    let resyncShowStarted!: () => void;
    const onResyncShowStarted = new Promise<void>((resolve) => (resyncShowStarted = resolve));
    let releaseWatcherShow!: () => void;
    let watcherShowStarted!: () => void;
    let watcherShowAborted!: () => void;
    const onWatcherShowStarted = new Promise<void>((resolve) => (watcherShowStarted = resolve));
    const onWatcherShowAborted = new Promise<void>((resolve) => (watcherShowAborted = resolve));
    chatShowGates.push(
      { started: resyncShowStarted, release: new Promise<void>((resolve) => (releaseResyncShow = resolve)) },
      { started: watcherShowStarted, aborted: watcherShowAborted, release: new Promise<void>((resolve) => (releaseWatcherShow = resolve)) },
    );
    let releaseResyncProbe!: () => void;
    let resyncProbeStarted!: () => void;
    const onResyncProbeStarted = new Promise<void>((resolve) => (resyncProbeStarted = resolve));
    jobProbeGates.push({ started: resyncProbeStarted, release: new Promise<void>((resolve) => (releaseResyncProbe = resolve)) });

    await reconnectWithBoot("boot-rec-06");
    await onResyncShowStarted;
    await onResyncProbeStarted;

    // Release watcher's job probe as `running + progress` so watcher starts `chat_show` (seq N+1), superseding `syncSeq`.
    jobsMap.set("job-g5", { status: "running", progress: { message: "Sent." } });
    releaseWatcherProbe();
    await onWatcherShowStarted;

    // Now release `onResync`'s job probe as `succeeded` -> cancels watcher and aborts seq N+1.
    jobsMap.set("job-g5", { status: "succeeded" });
    releaseResyncProbe();
    await onWatcherShowAborted;

    // Releasing `onResync`'s `chat_show` (seq N) MUST still apply its fresh snapshot instead of discarding as stale!
    releaseResyncShow();
    await expect.poll(() => page.evaluate(`window.__snapshot().items.some((i) => i.text === "from onResync snapshot")`)).toBe(true);
    expect(Date.now() - g5Start).toBeLessThan(2_000);
    releaseWatcherShow();

    // (h) Stalled `resyncChat` (`chat_show`) inside `watchJobVisibility` aborts cleanly on watcher cancel and on unmount.
    ssePaused = true;
    bufferedFrames.length = 0;
    let releaseH1!: () => void;
    let h1Started!: () => void;
    let h1Aborted!: () => void;
    const onH1Started = new Promise<void>((resolve) => (h1Started = resolve));
    const onH1Aborted = new Promise<void>((resolve) => (h1Aborted = resolve));
    nextChatShowGate = { started: h1Started, aborted: h1Aborted, release: new Promise<void>((resolve) => (releaseH1 = resolve)) };
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-h1", { status: "running", progress: { message: "Sent." } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-h1", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("stall resync sse cancel")`);
    await onH1Started;
    publishEvent("job.progress", { id: "job-h1", entry: "chat_send", progress: { message: "Sent." } }, { force: true });
    await onH1Aborted;
    releaseH1();
    publishEvent("job.finished", { id: "job-h1", entry: "chat_send", status: "succeeded" }, { force: true });

    let releaseH2!: () => void;
    let h2Started!: () => void;
    let h2Aborted!: () => void;
    const onH2Started = new Promise<void>((resolve) => (h2Started = resolve));
    const onH2Aborted = new Promise<void>((resolve) => (h2Aborted = resolve));
    nextChatShowGate = { started: h2Started, aborted: h2Aborted, release: new Promise<void>((resolve) => (releaseH2 = resolve)) };
    nextSendHandler = (_input, res) => {
      jobsMap.set("job-h2", { status: "running", progress: { message: "Sent." } });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, job: { id: "job-h2", entry: "chat_send", status: "running", progress: { message: "Sent." }, startedAt: nowIso } }));
    };
    await page.evaluate(`window.__chat.send("stall resync unmount")`);
    await onH2Started;
    await page.evaluate(`window.__setMounted(false)`);
    await page.waitForSelector('[data-testid="unmounted"]');
    await onH2Aborted;
    releaseH2();

    expect(pageErrors).toEqual([]);
  } finally {
    for (const res of sseClients) res.end();
    sseClients.clear();
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("ensureEventStream wakes cold-load deferral immediately and skips reconnect backoff without resetting failure count", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omg-ensure-sse-"));
  let server: ReturnType<typeof createHttpServer> | undefined;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  const sseClients = new Set<import("node:http").ServerResponse>();
  try {
    mkdirSync(path.join(home, "app", "assets"), { recursive: true });
    const webRoot = path.join(import.meta.dirname, "../apps/web");
    const entry = path.join(home, "ensure-sse-entry.tsx");
    const reactPath = path.join(webRoot, "node_modules/react/index.js");
    const reactDomClientPath = path.join(webRoot, "node_modules/react-dom/client.js");
    writeFileSync(
      entry,
      `
import React, { useEffect } from ${JSON.stringify(reactPath)};
import { createRoot } from ${JSON.stringify(reactDomClientPath)};
import { ensureEventStream, onNewEvents, useEngineConnection } from ${JSON.stringify(path.join(webRoot, "src/engine.ts"))};

function Probe() {
  const conn = useEngineConnection();
  useEffect(() => onNewEvents(() => {}), []);
  (window as any).__conn = () => conn;
  (window as any).__ensure = ensureEventStream;
  return React.createElement("div", { "data-testid": "conn" }, conn.status);
}

createRoot(document.getElementById("root")!).render(React.createElement(Probe));
`,
    );
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--format=esm",
        "--external",
        "virtual:changelog",
        "--external",
        "virtual:plugin-ui",
        "--outdir",
        path.join(home, "app", "assets"),
      ],
      { cwd: webRoot, stdio: "pipe" },
    );
    writeFileSync(
      path.join(home, "app", "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"virtual:changelog":"data:text/javascript,export const version='0.0.0-test';export const entries=[];","virtual:plugin-ui":"data:text/javascript,export default {};"}}</script></head><body><div id="root"></div><script type="module" src="/assets/ensure-sse-entry.js"></script></body></html>`,
    );

    const eventRequests: number[] = [];
    let failRemaining = 2;
    server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/events") {
        eventRequests.push(Date.now());
        if (failRemaining > 0) {
          failRemaining -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "unavailable", message: "temporarily unavailable", retryable: true } }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-omg-boot": "boot-ensure-1",
          "x-omg-oldest": "1",
          "x-omg-latest": "1",
        });
        res.flushHeaders?.();
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname.startsWith("/assets/")) {
        const assetPath = path.join(home, "app", url.pathname);
        if (existsSync(assetPath)) {
          res.writeHead(200, { "content-type": "text/javascript" });
          res.end(readFileSync(assetPath));
          return;
        }
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readFileSync(path.join(home, "app/index.html")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    browser = await launchBrowser();
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForSelector('[data-testid="conn"]');
    // Passive cold load still honors pageSettled deferral (zero /v1/events requests right after load).
    await page.waitForTimeout(80);
    expect(eventRequests).toHaveLength(0);

    // ensureEventStream() wakes cold-load deferral immediately (well before 1000 ms pageSettled).
    const wake1 = Date.now();
    await page.evaluate(`window.__ensure()`);
    await expect.poll(() => eventRequests.length, { timeout: 500 }).toBe(1);
    expect(Date.now() - wake1).toBeLessThan(400);
    // Wait until the first 503 response has settled into reconnect backoff (only 1 failure so connection is still "connected").
    await page.waitForTimeout(80);
    expect(eventRequests).toHaveLength(1);
    expect(await page.evaluate(`window.__conn().status`)).toBe("connected");

    // Calling ensureEventStream() during backoff skips remaining backoff immediately WITHOUT resetting failures,
    // so the 2nd consecutive 503 reaches DISCONNECT_FAILURES (2) and transitions status to "disconnected".
    const wake2 = Date.now();
    await page.evaluate(`window.__ensure()`);
    await expect.poll(() => eventRequests.length, { timeout: 450 }).toBe(2);
    expect(Date.now() - wake2).toBeLessThan(400);
    await expect.poll(() => page.evaluate(`window.__conn().status`), { timeout: 1_000 }).toBe("disconnected");

    // Next attempt succeeds (200 SSE) and restores "connected".
    await page.evaluate(`window.__ensure()`);
    await expect.poll(() => eventRequests.length, { timeout: 1_000 }).toBe(3);
    await expect.poll(() => page.evaluate(`window.__conn().status`), { timeout: 1_000 }).toBe("connected");
    expect(pageErrors).toEqual([]);
  } finally {
    for (const res of sseClients) res.end();
    sseClients.clear();
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
