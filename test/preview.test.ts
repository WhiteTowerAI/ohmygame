import { execFileSync, spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import type { CanvasChangedEvent, EngineEvent, PreviewChangedEvent, ProjectChangedEvent } from "../packages/protocol/src/index.ts";
import { EntryCatalog, EventLog, findWebKit, Jobs, previewModule, projectModule, startEngine, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";
import { isClientDisconnect, serveFile, streamFile } from "../packages/engine/src/core/files.ts";
import { createEngineServer, UPLOADS } from "../packages/engine/src/core/server.ts";
import { UiChoices } from "../packages/engine/src/core/ui.ts";
import { closeBrowser, launchBrowser, playwrightProxy } from "../packages/engine/src/preview/browser.ts";
import { isConsoleError, listPlaytests, parseSteps, play, trackPageNavigations } from "../packages/engine/src/preview/play.ts";
import { checkDocs } from "../scripts/check-docs.ts";
import { Previews } from "../packages/engine/src/preview/module.ts";
import { projectArchiveFiles } from "../packages/engine/src/project/archive.ts";
import { isPreviewSourceFile, projectFiles } from "../packages/engine/src/project/contents.ts";
import { chosenDesign, writeInside } from "../packages/engine/src/project/paths.ts";
import { webBuildFresh } from "../packages/engine/src/project/web.ts";
import { latestShot, ProjectRegistry } from "../packages/engine/src/project/registry.ts";
import { CanvasWatch } from "../packages/engine/src/canvas/module.ts";
import { ProjectWatch, RootWatchRegistry } from "../packages/engine/src/project/watch.ts";
import { gitChanges, gitDiff } from "../packages/engine/src/project/git.ts";
import { GAME_IFRAME_SANDBOX } from "../apps/web/src/game-frame.ts";
import { fakeExamples, linkIfAllowed } from "./fakes.ts";

let home: string;
let game: string;
let engine: RunningEngine;
const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });

/**
 * Whether the preview at `url` stopped. The freed port can go to another test's
 * server at once (CI saw a 503 from one), so anything but our page counts.
 */
function stopped(url: string): Promise<boolean> {
  return get(url, "/").then((response) => !response.body.includes("/__ohmygame/bridge.js"), () => true);
}

/** A raw GET, so `..` reaches the server as sent. */
function get(url: string, pathname: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    httpRequest({ hostname, port, path: pathname }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, type: String(response.headers["content-type"]), body }));
    }).on("error", reject).end();
  });
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-preview-")));
  game = path.join(home, "game");
  mkdirSync(path.join(game, "src"), { recursive: true });
  writeFileSync(path.join(game, "ohmygame.json"), "{}");
  writeFileSync(path.join(game, "index.html"), "<h1>hi</h1>");
  writeFileSync(path.join(game, "src", "main.js"), "console.log(1)");
  writeFileSync(path.join(home, "secret.txt"), "secret");
  engine = await startEngine({ home, modules: [projectModule(), previewModule()] });
});

afterEach(async () => {
  await engine.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
});

describe("preview", () => {
  test("serves the project folder found from a subfolder on localhost, and only that folder", async () => {
    const { data } = await client(path.join(game, "src")).run("preview", {});
    const { url, root, served } = data as { url: string; root: string; served?: string };
    expect(root).toBe(game);
    expect(served).toBeUndefined();
    expect(url).toMatch(/^http:\/\/localhost:\d+\/$/);
    const port = new URL(url).port;
    expect(await get(url, "/")).toMatchObject({ status: 200, type: "text/html; charset=utf-8", body: '<script src="/__ohmygame/bridge.js"></script><h1>hi</h1>' });
    // Dual-stack localhost: IPv4 loopback must answer directly, and IPv6 loopback too whenever the host supports ::1.
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    const probe = createServer();
    const hasIpv6 = await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false)).listen(0, "::1", () => probe.close(() => resolve(true)));
    });
    if (hasIpv6) expect((await fetch(`http://[::1]:${port}/`)).status).toBe(200);
    expect(await get(url, "/src/main.js")).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8" });
    expect((await get(url, "/../secret.txt")).status).toBe(404);
    expect((await get(url, "/%2e%2e/secret.txt")).status).toBe(404);
    if (linkIfAllowed(path.join(home, "secret.txt"), path.join(game, "leak.txt"))) expect((await get(url, "/leak.txt")).status).toBe(404);
    expect((await get(url, "/missing.png")).status).toBe(404);
  });

  test("serves project HTML subpages even without a root index.html and reports served subfolder for built projects", async () => {
    const subOnly = path.join(home, "sub-only");
    mkdirSync(path.join(subOnly, "demos"), { recursive: true });
    writeFileSync(path.join(subOnly, "ohmygame.json"), "{}");
    writeFileSync(path.join(subOnly, "demos", "boss.html"), "<h1>boss</h1>");
    const subResult = (await client(subOnly).run("preview", {})).data as { url: string; page: boolean; served?: string };
    expect(subResult.page).toBe(false);
    expect(subResult.served).toBeUndefined();
    expect(await get(subResult.url, "/demos/boss.html")).toMatchObject({
      status: 200,
      type: "text/html; charset=utf-8",
      body: '<script src="/__ohmygame/bridge.js"></script><h1>boss</h1>',
    });

    const built = path.join(home, "built-dist");
    mkdirSync(path.join(built, "dist", "reports"), { recursive: true });
    writeFileSync(path.join(built, "ohmygame.json"), "{}");
    writeFileSync(path.join(built, "package.json"), JSON.stringify({ scripts: { build: "node -e \"\"" } }));
    writeFileSync(path.join(built, "dist", "index.html"), "<h1>built</h1>");
    writeFileSync(path.join(built, "dist", "reports", "summary.html"), "<h1>summary</h1>");
    const builtResult = (await client(built).run("preview", {})).data as { url: string; page: boolean; served?: string };
    expect(builtResult.page).toBe(true);
    expect(builtResult.served).toBe("dist");
    expect(await get(builtResult.url, "/reports/summary.html")).toMatchObject({
      status: 200,
      type: "text/html; charset=utf-8",
      body: '<script src="/__ohmygame/bridge.js"></script><h1>summary</h1>',
    });
  });

  test("redirects static directories containing index.html to trailing-slash URLs on GET and HEAD, preserving queries", async () => {
    mkdirSync(path.join(game, "sub"), { recursive: true });
    writeFileSync(path.join(game, "sub", "index.html"), "<h1>sub</h1>");
    mkdirSync(path.join(game, "my stage"), { recursive: true });
    writeFileSync(path.join(game, "my stage", "index.html"), "<h1>stage</h1>");
    mkdirSync(path.join(game, "empty-dir"), { recursive: true });
    mkdirSync(path.join(game, "escape-dir"), { recursive: true });
    const escapedLinked = linkIfAllowed(path.join(home, "secret.txt"), path.join(game, "escape-dir", "index.html"));

    const { url } = (await client().run("preview", {})).data as { url: string };

    // GET directory without trailing slash returns 301 preserving encoded path and query string.
    const getRedirect = await fetch(new URL("/sub?level=2&mode=hard", url), { redirect: "manual" });
    expect(getRedirect.status).toBe(301);
    expect(getRedirect.headers.get("location")).toBe("/sub/?level=2&mode=hard");
    expect(getRedirect.headers.get("cache-control")).toBe("no-store");
    expect(getRedirect.headers.get("content-length")).toBe("0");
    expect(await getRedirect.text()).toBe("");

    // HEAD directory without trailing slash returns 301 with empty body and Location.
    const headRedirect = await fetch(new URL("/sub?level=2", url), { method: "HEAD", redirect: "manual" });
    expect(headRedirect.status).toBe(301);
    expect(headRedirect.headers.get("location")).toBe("/sub/?level=2");
    expect(headRedirect.headers.get("content-length")).toBe("0");
    expect(await headRedirect.text()).toBe("");

    // Percent-encoded directory names preserve encoding in Location.
    const encodedRedirect = await fetch(new URL("/my%20stage?a=1", url), { redirect: "manual" });
    expect(encodedRedirect.status).toBe(301);
    expect(encodedRedirect.headers.get("location")).toBe("/my%20stage/?a=1");

    // Trailing slash and root serve index.html directly with 200 (no redirect loop).
    const canonical = await fetch(new URL("/sub/?level=2", url), { redirect: "manual" });
    expect(canonical.status).toBe(200);
    expect(await canonical.text()).toContain("<h1>sub</h1>");
    const rootRes = await fetch(new URL("/", url), { redirect: "manual" });
    expect(rootRes.status).toBe(200);

    // Missing index.html or symlink-escaping index.html returns 404 instead of 301.
    expect((await fetch(new URL("/empty-dir", url), { redirect: "manual" })).status).toBe(404);
    if (escapedLinked) {
      expect((await fetch(new URL("/escape-dir", url), { redirect: "manual" })).status).toBe(404);
    }

    // /v1/files serves files by query parameter and never emits a bogus root-relative directory redirect.
    const filesRoute = await fetch(`${engine.url}/v1/files?${new URLSearchParams({ root: game, path: "sub" })}`, {
      headers: { authorization: `Bearer ${engine.token}` },
      redirect: "manual",
    });
    expect(filesRoute.status).toBe(200);
    expect(await filesRoute.text()).toBe("<h1>sub</h1>");
  });

  test("built web games (package.json scripts.build) still inject the preview bridge while static examples skip it", async () => {
    const built = path.join(home, "vite-game");
    mkdirSync(path.join(built, "dist"), { recursive: true });
    writeFileSync(path.join(built, "ohmygame.json"), "{}");
    writeFileSync(path.join(built, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
    writeFileSync(path.join(built, "dist", "index.html"), "<h1>bundled</h1>");
    const preview = (await client(built).run("preview", {})).data as { url: string; built?: true };
    expect(preview.url).toMatch(/^http:\/\/localhost:\d+\/$/);
    expect(preview.built).toBeUndefined();
    expect(await (await fetch(preview.url)).text()).toBe('<script src="/__ohmygame/bridge.js"></script><h1>bundled</h1>');
    const bridge = await fetch(new URL("/__ohmygame/bridge.js", preview.url));
    expect(bridge.status).toBe(200);
    expect(await bridge.text()).toContain("window.__omgBridge");
  });

  test("files are read fresh, the address stays the same, and --stop closes it", async () => {
    const first = (await client().run("preview", {})).text;
    writeFileSync(path.join(game, "index.html"), "<h1>changed</h1>");
    writeFileSync(path.join(game, "sprite.png"), "png");
    const sprite = await fetch(new URL("/sprite.png", first));
    expect([sprite.status, sprite.headers.get("cache-control"), sprite.headers.get("etag")]).toEqual([200, "no-store", null]);
    expect((await get(first, "/")).body).toContain("<h1>changed</h1>");
    expect((await client(path.join(game, "src")).run("preview", {})).text).toBe(first);
    expect((await client().run("preview", { stop: true })).text).toContain("Stopped");
    expect(await stopped(first)).toBe(true);
  });

  test("previews stop with the engine", async () => {
    const url = (await client().run("preview", {})).text;
    await engine.close();
    expect(await stopped(url)).toBe(true);
  });

  test("a game with the SDK saves, signs in and ranks on this computer's game service, which stops with the engine", async () => {
    const url = (await client().run("preview", {})).text;
    writeFileSync(path.join(game, "manifest.json"), JSON.stringify({ name: "Moon" }));
    // Without the SDK, a manifest.json (a web app's) is the game's own.
    expect(JSON.parse((await get(url, "/manifest.json")).body)).toEqual({ name: "Moon" });
    mkdirSync(path.join(game, "ohmygame"));
    writeFileSync(path.join(game, "ohmygame", "client.js"), "export {}");
    const served = JSON.parse((await get(url, "/manifest.json")).body) as { cloud: { serverUrl: string; gameId: string }; account: { issuer: string } };
    expect(served).toEqual({ name: "Moon", cloud: { serverUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/$/), gameId: expect.stringMatching(/^local-[0-9a-f]{16}$/) }, account: { issuer: served.cloud.serverUrl.slice(0, -1) } });
    // The file stays as it was.
    expect(readFileSync(path.join(game, "manifest.json"), "utf8")).toBe(JSON.stringify({ name: "Moon" }));
    const service = served.cloud.serverUrl;
    const guest = (await (await fetch(new URL("v1/guests", service), { method: "POST" })).json()) as { token: string };
    const save = new URL(`v1/games/${served.cloud.gameId}/saves/slot`, service);
    const headers = { authorization: `Bearer ${guest.token}`, "content-type": "application/json" };
    expect((await fetch(save, { method: "PUT", headers, body: JSON.stringify({ value: { level: 3 } }) })).status).toBe(200);
    expect(await (await fetch(save, { headers })).json()).toMatchObject({ value: { level: 3 } });
    expect((await fetch(new URL("v1/game-auth/authorize", service))).status).not.toBe(404);
    // A game that names another service keeps it.
    writeFileSync(path.join(game, "manifest.json"), JSON.stringify({ cloud: { serverUrl: "https://games.example.test/", gameId: "g1" } }));
    expect(JSON.parse((await get(url, "/manifest.json")).body)).toMatchObject({ cloud: { serverUrl: "https://games.example.test/", gameId: "g1" }, account: { issuer: service.slice(0, -1) } });
    await engine.close();
    await expect(fetch(new URL("healthz", service))).rejects.toThrow();
  });
});

describe("play", () => {
  const html = `<!doctype html><title>Tiny</title>
<canvas id="c" width="200" height="100"></canvas><img src="missing.png">
<script>
  let score = 0, x = 100, held = new Set();
  addEventListener("keydown", (e) => { held.add(e.code); if (e.code === "Space") score++; if (e.code === "KeyE") throw new Error("boom on E"); });
  addEventListener("keyup", (e) => held.delete(e.code));
  setInterval(() => { if (held.has("ArrowLeft")) x--; }, 10);
  console.warn("warming up");
  // Cancelled by the page itself, as Godot's loader does: not a failed load.
  const cancel = new AbortController(); fetch("index.html", { signal: cancel.signal }).catch(() => {}); cancel.abort();
  window.__OHMYGAME_PLAYTEST__ = () => ({ score, x });
</script>`;

  test("acts like a player and reports screenshots, errors, failed loads and state", async () => {
    writeFileSync(path.join(game, "index.html"), html);
    const result = await client(path.join(game, "src")).run("play", { step: ["press space", "press Space", "hold left 300", "shot", "press KeyE"], settle: 100 });
    const data = result.data as { screenshots: string[]; state: { score: number; x: number }; errors: string[]; failedRequests: string[]; console: string[]; title: string };
    expect(data.title).toBe("Tiny");
    expect(data.state.score).toBe(2);
    expect(data.state.x).toBeLessThan(100);
    expect(data.errors.join()).toContain("boom on E");
    expect(data.failedRequests).toEqual(["GET /missing.png: HTTP 404"]);
    expect(data.console).toEqual(["warning: warming up"]);
    expect(data.screenshots).toHaveLength(2);
    expect(data.screenshots.map((file) => path.basename(file))).toEqual(["1.jpg", "2.jpg"]);
    for (const file of data.screenshots) {
      expect(file.startsWith(path.join(game, ".ohmygame", "playtest"))).toBe(true);
      expect([...readFileSync(file).subarray(0, 2)]).toEqual([0xff, 0xd8]);
    }
    expect(result.files).toEqual(data.screenshots);
    expect(result.text).toContain("Failed loads (1):");
    expect(result.text).toContain('Game state: {"score":2');
  }, 60_000);

  test("--players opens separate browsers: one player's steps, everyone's at once, text from another page, rooms compared", async () => {
    writeFileSync(
      path.join(game, "index.html"),
      `<!doctype html><title>Pair</title><p id="code"></p><input id="join">
<script>
  // Each browser its own storage, so its own guest; the room is whatever code was typed, or this page's own.
  localStorage.me ??= Math.random().toString(36).slice(2, 8);
  document.getElementById("code").textContent = "R" + localStorage.me;
  // How long ArrowRight was held, a tenth per millisecond, by the events' own times: a busy page handles them late.
  let x = 0, since;
  addEventListener("keydown", (e) => { if (e.code === "ArrowRight") since ??= e.timeStamp; if (e.code === "Escape") throw new Error("boom"); });
  addEventListener("keyup", (e) => { if (since !== undefined) x += (e.timeStamp - since) / 10; since = undefined; });
  const room = () => document.getElementById("join").value || document.getElementById("code").textContent;
  window.__OHMYGAME_PLAYTEST__ = { snapshot: () => ({ x, multiplayer: { roomId: room(), sequence: 1, phase: "playing", players: [] }, flag: new URL(location.href).searchParams.get("ohmygamePlaytest") }) };
</script>`,
    );
    const result = await client().run("play", { players: 2, step: ["2: click #join", "2: type {{1:#code}}", "hold right 300", "2: press esc"], settle: 100 });
    const data = result.data as { state: { x: number; flag: string; multiplayer: { roomId: string } }[]; screenshots: string[]; errors: string[]; rooms: string; players: number };
    expect(data.players).toBe(2);
    const [one, two] = data.state;
    expect(one!.multiplayer.roomId).toMatch(/^R\w+$/);
    expect(two!.multiplayer.roomId).toBe(one!.multiplayer.roomId);
    // Both held the key at once; the SDK's room client sees it is a playtest.
    expect(one!.x).toBeGreaterThan(10);
    expect(two!.x).toBeGreaterThan(10);
    expect(one!.flag).toBe("1");
    expect(data.errors).toEqual(["player 2: boom"]);
    expect(data.rooms).toBe(`all 2 players in ${one!.multiplayer.roomId} at 1 (playing)`);
    expect(data.screenshots.map((file) => path.basename(file))).toEqual(["1-p1.jpg", "2-p2.jpg"]);
    expect(result.text).toContain(`Played "Pair" as 2 players with 4 steps; 2 screenshots, 1 page error.`);
    expect(result.text).toContain("Player 2's state: ");
    // Without the code, player 2 stays in a room of its own.
    expect((await client().run("play", { players: 2, settle: 100 })).text).toMatch(/Rooms: not the same: player 1 in R\w+ at 1 \(playing, 0 seated\); player 2 in R\w+/);
  }, 60_000);

  test("checks steps before starting anything", async () => {
    await expect(client().run("play", { step: ["1: press space"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("names a player, which needs --players") } });
    await expect(client().run("play", { players: 2, step: ["3: press space"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("there are players 1 to 2") } });
    await expect(client().run("play", { players: 2, step: ["type {{3:#code}}"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("names a player there isn't") } });
    await expect(client().run("play", { players: 2, record: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("--record films one player") } });
    await expect(client().run("play", { engine: "webkit", record: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("--record uses Chromium") } });
    await expect(client().run("play", { step: ["jump 3"] })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("unknown step jump") } });
    await expect(client().run("play", { step: ["hold Space"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    // The total, not the step that crossed it: a 1 ms hold after a long wait isn't the problem.
    await expect(client().run("play", { step: ["wait 59999", "hold left 1", "hold right 1"] })).rejects.toMatchObject({ body: { message: expect.stringContaining("The steps wait and hold 60.001 seconds in all; a playtest gets 60.") } });
  });

  test("a step that can't be done stops the steps but keeps the report", async () => {
    writeFileSync(path.join(game, "index.html"), "<title>Menu</title><button disabled>Start</button>");
    const result = await client().run("play", { step: ["shot", "click text=Start", "press Space"], settle: 0 });
    expect(result.text).toMatch(/^Played "Menu" but stopped at step 2 of 3; 2 screenshots\.\n/);
    expect(result.text).toContain("Stopped at step 2 of 3: could not click text=Start: it is disabled.");
    expect(result.text).not.toContain("No errors.");
    expect((result.data as { screenshots: string[] }).screenshots).toHaveLength(2);
    writeFileSync(path.join(game, "index.html"), `<title>Broken</title><script>throw new Error("play-probe")</script>`);
    const missing = await client().run("play", { step: ["click #nothing"], settle: 0 });
    expect(missing.text).toMatch(/^Played "Broken" but stopped at step 1 of 1; 1 screenshot, 1 page error\./);
    expect(missing.text).toContain("could not click #nothing: nothing matches it");
    // `wait <selector>` waits for what comes later, instead of a guessed pause.
    writeFileSync(path.join(game, "index.html"), `<title>Later</title><button onclick="setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p id=done>ok</p>'), 400)">Go</button>`);
    const later = await client().run("play", { step: ["click text=Go", "wait #done", "click #done"], settle: 0 });
    expect(later.text).toContain("No errors.");
  }, 60_000);

  test("a clean game says so, and cancelling stops the browser", async () => {
    writeFileSync(path.join(game, "index.html"), "<title>Clean</title><p>ok</p>");
    expect((await client().run("play", { settle: 0 })).text).toContain("No errors.");
    const started = await client().call("play", { step: ["wait 20000"], settle: 0 }, { wait: 1000 });
    if (!("job" in started)) throw new Error("expected a job");
    const cancelled = await client().cancel(started.job.id);
    expect(cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
    // A cancelled playtest keeps no report.
    const [latest, before] = ((await client().run("playtest_list", { limit: 2 })).data as { playtests: { incomplete?: boolean; title?: string }[] }).playtests;
    expect(latest).toMatchObject({ incomplete: true });
    expect(before).toMatchObject({ title: "Clean", errors: [] });
  }, 60_000);

  test("webkit engine fails cleanly when missing, and reports frame and compatibility diagnostics when installed", async () => {
    const previous = process.env.OMG_WEBKIT;
    process.env.OMG_WEBKIT = path.join(home, "no-webkit");
    try {
      await expect(client().run("play", { engine: "webkit", settle: 0 })).rejects.toMatchObject({
        body: { code: "unavailable", message: expect.stringContaining("OMG_WEBKIT") },
      });
    } finally {
      if (previous === undefined) delete process.env.OMG_WEBKIT;
      else process.env.OMG_WEBKIT = previous;
    }
    if (!findWebKit()) return;
    writeFileSync(
      path.join(game, "index.html"),
      `<!doctype html><title>WK</title><canvas id="c" width="120" height="80"></canvas><video id="v"></video>
<script>
  const ctx = document.getElementById("c").getContext("2d");
  const filterSupported = "filter" in ctx;
  ctx.filter = "blur(4px)";
  for (let i = 0; i < 60; i++) { ctx.createRadialGradient(10, 10, 1, 10, 10, 10); ctx.shadowBlur = 4; }
  document.getElementById("v").canPlayType("video/ogg");
  addEventListener("load", () => {
    requestAnimationFrame(() => {
      const end = performance.now() + 220;
      while (performance.now() < end) {}
    });
  });
  window.__OHMYGAME_PLAYTEST__ = () => ({ ok: true, filterSupported });
</script>`,
    );
    const result = await client().run("play", { engine: "webkit", settle: 500 });
    const data = result.data as {
      engine: string;
      title: string;
      state: { ok: boolean; filterSupported: boolean };
      diagnostics: { fps: number; maxStallMs: number; unsupportedMedia?: string[]; canvas2d?: { radial?: number; shadow?: number; filter?: true } };
    };
    expect(data).toMatchObject({
      engine: "webkit",
      title: "WK",
      state: { ok: true, filterSupported: false },
      diagnostics: {
        unsupportedMedia: ["video/ogg"],
        canvas2d: { radial: 60, shadow: 60, filter: true },
      },
    });
    expect(data.diagnostics.maxStallMs).toBeGreaterThanOrEqual(150);
    expect(result.text).toContain('Played "WK" in WebKit with 0 steps; 1 screenshot.');
    expect(result.text).toContain("Unsupported media types: video/ogg");
    expect(result.text).toContain("Canvas 2D hotspots: ctx.filter used (ignored in WebKit), 60 radial gradients, 60 shadowBlur calls");
  }, 60_000);

  test("ignores prior-page in-flight fetches dropped by navigation while reporting failures on the new page", async () => {
    const openResponses: ServerResponse[] = [];
    let sawPending = false;
    let eventsRes: ServerResponse | undefined;
    let readySent = false;
    const notifyReady = () => {
      if (sawPending && eventsRes && !readySent) {
        readySent = true;
        eventsRes.write("data: ready\n\n");
      }
    };
    const corsServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("no-cors");
    });
    await new Promise<void>((resolve) => corsServer.listen(0, "127.0.0.1", () => resolve()));
    const { port: corsPort } = corsServer.address() as { port: number };
    const mainServer = createServer((req, res) => {
      if (req.url === "/pending") {
        sawPending = true;
        openResponses.push(res);
        notifyReady();
        return;
      }
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n");
        eventsRes = res;
        openResponses.push(res);
        notifyReady();
        return;
      }
      if (req.url === "/page2") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Page 2</title><script>
          addEventListener("load", () => {
            Promise.allSettled([
              fetch("/missing-on-page2"),
              fetch("/dropped-on-page2"),
              fetch("http://127.0.0.1:${corsPort}/cors-blocked"),
            ]).then(() => {
              const done = document.createElement("p");
              done.id = "done";
              done.textContent = "done";
              document.body.append(done);
            });
          });
        </script>`);
        return;
      }
      if (req.url === "/missing-on-page2") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("missing");
        return;
      }
      if (req.url === "/dropped-on-page2") {
        req.socket.destroy();
        return;
      }
      if (req.url === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Page 1</title><button id="go" hidden onclick="location.href='/page2'">Go</button><script>
        addEventListener("load", () => {
          fetch("/pending").catch(() => {});
          const stream = new EventSource("/events");
          stream.onmessage = () => { document.getElementById("go").hidden = false; };
        });
      </script>`);
    });
    await new Promise<void>((resolve) => mainServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port: mainPort } = mainServer.address() as { port: number };
      const report = await play({
        url: `http://127.0.0.1:${mainPort}/`,
        root: game,
        steps: parseSteps(["wait #go", "click #go", "wait #done", "wait 150"]),
        width: 320,
        height: 240,
        settleMs: 100,
        signal: new AbortController().signal,
        progress: () => {},
      });
      expect(readySent).toBe(true);
      expect(report.title).toBe("Page 2");
      expect(report.stoppedAt).toBeUndefined();
      expect(report.failedRequests.some((entry) => entry.includes("/pending") || entry.includes("/events"))).toBe(false);
      expect(report.failedRequests).toContain("GET /missing-on-page2: HTTP 404");
      expect(report.failedRequests.some((entry) => entry.startsWith("GET /dropped-on-page2: "))).toBe(true);
      expect(report.failedRequests).toContain(`GET http://127.0.0.1:${corsPort}/cors-blocked: net::ERR_FAILED`);
    } finally {
      for (const res of openResponses) res.destroy();
      mainServer.closeAllConnections();
      corsServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => mainServer.close(() => resolve())),
        new Promise<void>((resolve) => corsServer.close(() => resolve())),
      ]);
    }
  }, 60_000);

  test("--record captures Web Audio and HTMLMediaElement audio by default, reports silence, and respects --no-audio", async () => {
    writeFileSync(path.join(game, "tone.wav"), makeSineWav(440, 2.0));
    writeFileSync(
      path.join(game, "index.html"),
      `<!doctype html><title>AudioGame</title><canvas id="c" width="200" height="120"></canvas>
<button id="bgm">BGM</button>
<script>
  const ctx2d = document.getElementById("c").getContext("2d");
  let tick = 0;
  setInterval(() => { ctx2d.fillStyle = tick++ % 2 ? "#4af" : "#f84"; ctx2d.fillRect(0, 0, 200, 120); }, 30);
  addEventListener("keydown", (event) => {
    if (event.code !== "Space") return;
    const ac = new AudioContext();
    const osc = ac.createOscillator();
    osc.frequency.value = 440;
    const gain = ac.createGain();
    gain.gain.value = 0.35;
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start();
  });
  document.getElementById("bgm").addEventListener("click", () => {
    const el = new Audio("/tone.wav");
    el.loop = true;
    void el.play();
  });
</script>`,
    );

    type AudioSummary = { captured: boolean; activeMs: number; peakDb?: number; sources: { webAudio: number; htmlMedia: number } };
    type RecordedData = { video?: string; audio?: AudioSummary };

    // 1. Web Audio started after load (on keypress) is captured into recording.webm and persisted in playtests.
    const webAudioRun = await client().run("play", { step: ["press Space", "wait 700"], settle: 150, record: true });
    const webAudioData = webAudioRun.data as RecordedData;
    expect(webAudioData.video).toBeDefined();
    expect(webAudioData.audio).toMatchObject({ captured: true, sources: { webAudio: 1, htmlMedia: 0 } });
    expect(webAudioData.audio!.activeMs).toBeGreaterThan(200);
    expect(webAudioData.audio!.peakDb).toBeGreaterThan(-20);
    expect(webAudioRun.text).toMatch(/Recording: .*recording\.webm \(audio: \d+\.\ds active, peak -?\d+(\.\d+)? dB\)/);
    const listed = (await client().run("playtest_list", { limit: 1 })).data as { playtests: RecordedData[] };
    expect(listed.playtests[0]!.audio).toEqual(webAudioData.audio);

    // 2. HTMLAudioElement (`new Audio("/tone.wav")`) is captured too.
    const htmlAudioRun = await client().run("play", { step: ["click #bgm", "wait 700"], settle: 150, record: true });
    const htmlAudioData = htmlAudioRun.data as RecordedData;
    expect(htmlAudioData.video).toBeDefined();
    expect(htmlAudioData.audio).toMatchObject({ captured: true, sources: { webAudio: 0, htmlMedia: 1 } });
    expect(htmlAudioData.audio!.activeMs).toBeGreaterThan(200);

    // 3. Silent run still produces a valid video and reports that no audible audio was captured.
    const silentRun = await client().run("play", { step: ["wait 300"], settle: 150, record: true });
    const silentData = silentRun.data as RecordedData;
    expect(silentData.video).toBeDefined();
    expect(silentData.audio).toEqual({ captured: false, activeMs: 0, sources: { webAudio: 0, htmlMedia: 0 } });
    expect(silentRun.text).toContain(`Recording: ${silentData.video} (no audible audio captured)`);

    // 4. --no-audio (`audio: false`) omits audio capture and audio track cleanly.
    const mutedRun = await client().run("play", { step: ["press Space", "wait 400"], settle: 150, record: true, audio: false });
    const mutedData = mutedRun.data as RecordedData;
    expect(mutedData.video).toBeDefined();
    expect(mutedData.audio).toBeUndefined();
    expect(mutedRun.text).toContain(`Recording: ${mutedData.video}`);
    expect(mutedRun.text).not.toContain("(audio:");
    expect(mutedRun.text).not.toContain("no audible audio captured");

    // Verify the saved WebM files by decoding their actual Opus audio tracks in Chromium.
    const browser = await launchBrowser();
    try {
      const verifier = await browser.newPage();
      const decodePeak = async (file: string) => {
        const b64 = readFileSync(file).toString("base64");
        return verifier.evaluate<{ ok: true; peak: number; duration: number } | { ok: false }>(
          `(async (encoded) => {
            const raw = atob(encoded);
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
            const ac = new AudioContext();
            try {
              const decoded = await ac.decodeAudioData(bytes.buffer.slice(0));
              const ch = decoded.getChannelData(0);
              let peak = 0;
              for (let i = 0; i < ch.length; i++) {
                const abs = Math.abs(ch[i]);
                if (abs > peak) peak = abs;
              }
              return { ok: true, peak, duration: decoded.duration };
            } catch {
              return { ok: false };
            } finally {
              await ac.close();
            }
          })(${JSON.stringify(b64)})`,
        );
      };
      const webAudioDecoded = await decodePeak(webAudioData.video!);
      expect(webAudioDecoded).toMatchObject({ ok: true });
      if (webAudioDecoded.ok) expect(webAudioDecoded.peak).toBeGreaterThan(0.1);

      const htmlAudioDecoded = await decodePeak(htmlAudioData.video!);
      expect(htmlAudioDecoded).toMatchObject({ ok: true });
      if (htmlAudioDecoded.ok) expect(htmlAudioDecoded.peak).toBeGreaterThan(0.1);

      const mutedDecoded = await decodePeak(mutedData.video!);
      expect(mutedDecoded).toEqual({ ok: false });
    } finally {
      await closeBrowser(browser);
    }
  }, 90_000);
});

/** Generates a 16-bit mono PCM WAV sine wave for audio recording tests. */
function makeSineWav(freq = 440, durationSec = 1.5, sampleRate = 48_000): Buffer {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 16_000), 44 + i * 2);
  return buf;
}

describe("projects", () => {
  /** A zip of these files, as the examples download has them. */
  async function zipOf(files: Record<string, string>): Promise<Buffer> {
    const folder = mkdtempSync(path.join(home, "zip-"));
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeFileSync(path.join(folder, file), text);
    }
    const out = path.join(home, `${path.basename(folder)}.zip`);
    await writeZip(folder, Object.entries(files).map(([file, text]) => ({ path: file, bytes: Buffer.byteLength(text) })), out);
    return readFileSync(out);
  }

  test("new --example downloads the example once, checks it and plays it; a built one plays its build and builds again after a change", async () => {
    const commit = JSON.parse(readFileSync("packages/engine/src/project/examples/catalog.json", "utf8")).source.commit as string;
    const examples = await fakeExamples(
      commit,
      {
        "toy-lanes/files": await zipOf({ "index.html": "<title>Toy Lanes</title>", "game.js": "roads()" }),
        "circuit-craftsman/files": await zipOf({
          "package.json": JSON.stringify({ scripts: { build: "node build.mjs" } }),
          "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist", { recursive: true });\nwriteFileSync("dist/index.html", "<h1>rebuilt</h1>");\n',
          "index.html": '<script type="module" src="/src/main.ts"></script>',
          "src/main.ts": "wires()",
        }),
        "circuit-craftsman/play": await zipOf({ "index.html": "<h1>built</h1>" }),
        "ember-route/files": await zipOf({ "index.html": "<h1>ember</h1>" }),
      },
      "ember-route/files",
    );
    process.env.OMG_EXAMPLES_URL = examples.url;
    try {
      expect((await client(home).run("project_examples", {})).text).toMatch(/^operation-ironhold +Operation Ironhold +Clear ten hostiles/m);
      const made = await client(home).run("project_new", { folder: "lanes", example: "toy-lanes" });
      expect(made.text).toBe("Made lanes from the example Toy Lanes: game.js, index.html, ohmygame.json.\nNext: cd lanes, then omg play");
      expect(await (await fetch(new URL("game.js", (await client(path.join(home, "lanes")).run("preview", {})).text))).text()).toBe("roads()");
      // The second one comes from what the first downloaded.
      await client(home).run("project_new", { folder: "lanes-2", example: "toy-lanes" });
      expect(examples.seen.filter((seen) => seen.endsWith(".zip"))).toHaveLength(1);

      // Not what the manifest promised: nothing is kept, and no folder is made.
      await expect(client(home).run("project_new", { folder: "ember", example: "ember-route" })).rejects.toMatchObject({ body: { message: expect.stringContaining("doesn't match its SHA-256") } });
      expect(existsSync(path.join(home, "ember"))).toBe(false);
      expect(existsSync(path.join(home, "examples", commit, "ember-route"))).toBe(false);
      await expect(client(home).run("project_new", { folder: "x", example: "nope" })).rejects.toMatchObject({ body: { code: "invalid_input", next: "omg examples" } });

      // Static example_play skips the preview bridge.
      const playedExample = (await client(home).run("example_play", { id: "circuit-craftsman" })).data as { url: string };
      expect(await (await fetch(playedExample.url)).text()).toBe("<h1>built</h1>");
      expect((await fetch(new URL("/__ohmygame/bridge.js", playedExample.url))).status).toBe(404);

      // Built with Vite: plays its build at once (with the preview bridge), and builds again once a file changed.
      const circuit = path.join(home, "circuit");
      await client(home).run("project_new", { folder: circuit, example: "circuit-craftsman" });
      expect(await (await fetch((await client(circuit).run("preview", {})).text)).text()).toBe('<script src="/__ohmygame/bridge.js"></script><h1>built</h1>');
      const later = new Date(Date.now() + 5000);
      utimesSync(path.join(circuit, "src/main.ts"), later, later);
      expect(await (await fetch((await client(circuit).run("preview", {})).text)).text()).toBe('<script src="/__ohmygame/bridge.js"></script><h1>rebuilt</h1>');

      // Local ohmygame-examples checkout: reads catalog, covers, play builds (dist/ or build/) and remix files straight from disk without node_modules.
      const localRepo = path.join(home, "local-examples");
      mkdirSync(path.join(localRepo, "covers"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-chess/node_modules/pkg"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-chess/dist/ohmygame"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-chess/ohmygame"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-chess/src"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-out/build"), { recursive: true });
      mkdirSync(path.join(localRepo, "web-game/local-out/src"), { recursive: true });
      writeFileSync(
        path.join(localRepo, "catalog.json"),
        JSON.stringify({
          version: 1,
          examples: [
            { id: "local-chess", type: "web-game", name: "Local Chess", description: "Glass board", path: "web-game/local-chess", cover: "covers/local-chess.webp" },
            { id: "local-out", type: "web-game", name: "Local Out", description: "Custom build dir", path: "web-game/local-out" },
          ],
        }),
      );
      writeFileSync(path.join(localRepo, "covers/local-chess.webp"), "RIFFwebp");
      writeFileSync(path.join(localRepo, "web-game/local-chess/package.json"), JSON.stringify({ scripts: { build: "node -e 0" } }));
      writeFileSync(path.join(localRepo, "web-game/local-chess/src/main.ts"), "board()");
      writeFileSync(path.join(localRepo, "web-game/local-chess/manifest.json"), JSON.stringify({ name: "Local Chess" }));
      writeFileSync(path.join(localRepo, "web-game/local-chess/ohmygame/client.js"), "export {}");
      writeFileSync(path.join(localRepo, "web-game/local-chess/dist/index.html"), "<h1>local-chess-dist</h1>");
      writeFileSync(path.join(localRepo, "web-game/local-chess/dist/manifest.json"), JSON.stringify({ name: "Local Chess" }));
      writeFileSync(path.join(localRepo, "web-game/local-chess/dist/ohmygame/client.js"), "export {}");
      writeFileSync(path.join(localRepo, "web-game/local-chess/node_modules/pkg/index.js"), "skip()");
      writeFileSync(path.join(localRepo, "web-game/local-out/package.json"), JSON.stringify({ scripts: { build: "node -e 'process.exit(1)'" } }));
      writeFileSync(path.join(localRepo, "web-game/local-out/src/main.ts"), "custom()");
      writeFileSync(path.join(localRepo, "web-game/local-out/build/index.html"), "<h1>local-build-folder</h1>");
      process.env.OMG_EXAMPLES_URL = localRepo;

      expect((await client(home).run("project_examples", {})).text).toBe("local-chess  Local Chess  Glass board\nlocal-out    Local Out  Custom build dir");
      const coverRes = await fetch(`${engine.url}/v1/example-cover?id=local-chess`, { headers: { authorization: `Bearer ${engine.token}` } });
      expect([coverRes.status, await coverRes.text()]).toEqual([200, "RIFFwebp"]);
      const playedLocal = (await client(home).run("example_play", { id: "local-chess" })).data as { url: string };
      expect(await (await fetch(playedLocal.url)).text()).toBe("<h1>local-chess-dist</h1>");
      // Static example_play never rewrites manifest.json to the local game service.
      expect(await (await fetch(new URL("/manifest.json", playedLocal.url))).json()).toEqual({ name: "Local Chess" });
      const remixed = path.join(home, "remixed-chess");
      await client(home).run("project_new", { folder: remixed, example: "local-chess" });
      expect(existsSync(path.join(remixed, "node_modules"))).toBe(false);
      expect(readFileSync(path.join(remixed, "dist/index.html"), "utf8")).toBe("<h1>local-chess-dist</h1>");
      const remixedPreviewUrl = (await client(remixed).run("preview", {})).text;
      expect(await (await fetch(remixedPreviewUrl)).text()).toBe('<script src="/__ohmygame/bridge.js"></script><h1>local-chess-dist</h1>');
      expect(await (await fetch(new URL("/manifest.json", remixedPreviewUrl))).json()).toMatchObject({ name: "Local Chess", cloud: { gameId: expect.stringMatching(/^local-/) } });

      // Non-dist build folder (build/) is copied and marked fresh on remix without triggering a rebuild.
      const remixedOut = path.join(home, "remixed-out");
      await client(home).run("project_new", { folder: remixedOut, example: "local-out" });
      expect(readFileSync(path.join(remixedOut, "build/index.html"), "utf8")).toBe("<h1>local-build-folder</h1>");
      expect(await (await fetch((await client(remixedOut).run("preview", {})).text)).text()).toBe('<script src="/__ohmygame/bridge.js"></script><h1>local-build-folder</h1>');
    } finally {
      delete process.env.OMG_EXAMPLES_URL;
      await examples.close();
    }
  }, 60_000);

  test("init marks a folder once; a folder inside a project is already one", async () => {
    const plain = path.join(home, "plain");
    mkdirSync(path.join(plain, "inner"), { recursive: true });
    expect((await client(plain).run("project_init", {})).text).toBe("Made plain a project.");
    expect(JSON.parse(readFileSync(path.join(plain, "ohmygame.json"), "utf8"))).toEqual({});
    expect((await client(path.join(plain, "inner")).run("project_init", {})).text).toBe(`${plain} is already a project.`);
    expect(readdirSync(path.join(plain, "inner"))).toEqual([]);
  });

  test("the engine lists the projects made or worked in, newest first, and marks missing ones", async () => {
    expect((await client(home).run("project_list", {})).text).toContain("No projects yet.");
    const plain = path.join(home, "plain");
    mkdirSync(plain);
    await client(plain).run("project_init", {});
    // Apart in time: within the same millisecond the order is a tie.
    await delay(10);
    await client(home).run("project_new", { folder: "fresh" });
    await delay(10);
    // A project command in a project's subfolder makes it known too.
    await client(path.join(game, "src")).run("preview", {});
    await delay(100);
    const listed = (await client(home).run("project_list", {})).data as { projects: { name: string; root: string; missing: boolean }[] };
    expect(listed.projects.map((project) => project.name)).toEqual(["game", "fresh", "plain"]);
    rmSync(plain, { recursive: true });
    expect((await client(home).run("project_list", {})).text).toMatch(/plain .* missing/);
    expect((await client(home).run("project_list", { forgetMissing: true })).text).toContain("Forgot 1 missing project.");
    expect(JSON.parse(readFileSync(path.join(home, "projects.json"), "utf8")).projects).toHaveLength(2);
  });

  test("a projects.json from another version is never overwritten", async () => {
    await engine.close();
    writeFileSync(path.join(home, "projects.json"), '{"version":2,"projects":{}}');
    engine = await startEngine({ home, modules: [projectModule(), previewModule()] });
    await client().run("project_init", {});
    expect((await client().run("project_list", {})).text).toContain("is from another version and was left as it is");
    expect(readFileSync(path.join(home, "projects.json"), "utf8")).toBe('{"version":2,"projects":{}}');
  });

  test("new makes a game that plays, and won't write over files", async () => {
    const made = await client(home).run("project_new", { folder: "my game" });
    expect(made.text).toBe('Made my game from the Canvas 2D template: .gitignore, game.js, index.html, ohmygame.json.\nNext: cd "my game", then omg play');
    const result = await client(path.join(home, "my game")).run("play", { step: ["hold right 400"], settle: 300 });
    const data = result.data as { title: string; errors: string[]; failedRequests: string[]; state: { score: number; player: { x: number } } };
    expect(data).toMatchObject({ title: "my game", errors: [], failedRequests: [], state: { score: expect.any(Number) } });
    expect(data.state.player.x).toBeGreaterThan(480 - 12 + 20);
    // The latest playtest's last screenshot is the project's cover.
    const listed = (await client(home).run("project_list", {})).data as { projects: { name: string; cover?: string }[] };
    expect(listed.projects.find((project) => project.name === "my game")?.cover).toBe((result.data as { screenshots: string[] }).screenshots.at(-1));
    // The playtest is kept, report and all.
    const kept = await client(path.join(home, "my game")).run("playtest_list", { limit: 1 });
    expect(kept.text).toContain("No errors.");
    expect((kept.data as { playtests: unknown[] }).playtests).toEqual([
      expect.objectContaining({ title: "my game", screenshots: (result.data as { screenshots: string[] }).screenshots, state: data.state, at: expect.stringMatching(/Z$/) }),
    ]);
    // --record: the playtest as a WebM, in its folder and in the list.
    const recorded = await client(path.join(home, "my game")).run("play", { step: ["hold right 600"], settle: 200, record: true });
    const video = (recorded.data as { video?: string }).video!;
    expect(recorded.text).toContain(`Recording: ${video}`);
    expect(path.basename(video)).toBe("recording.webm");
    expect(readFileSync(video).subarray(0, 4).toString("hex")).toBe("1a45dfa3");
    expect(statSync(video).size).toBeGreaterThan(1000);
    // With its length written in, so players can show it and seek.
    expect(readFileSync(video).includes(Buffer.from([0x44, 0x89, 0x88]))).toBe(true);
    expect(((await client(path.join(home, "my game")).run("playtest_list", { limit: 1 })).data as { playtests: { video?: string }[] }).playtests[0]!.video).toBe(video);
    await expect(client(home).run("project_new", { folder: "game" })).rejects.toMatchObject({ body: { code: "conflict" } });
    // A name for now takes the next free number instead.
    const numbered = await client(home).run("project_new", { folder: "game", autoName: true });
    expect(path.basename((numbered.data as { root: string }).root)).toBe("game-2");
    expect(numbered.text).toContain("Made game-2");
    // ~/ is the home folder: the web UI has no folder of its own to start from.
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const tilde = await client(home).run("project_new", { folder: "~/tilde" });
      expect((tilde.data as { root: string }).root).toBe(path.join(realpathSync(home), "tilde"));
    } finally {
      process.env.HOME = realHome;
    }

    // Default .gitignore ignores local .ohmygame/* state and build/env clutter while keeping canvas boards and media.
    const repo = path.join(home, "my game");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const ignored = [
      ".ohmygame/checkpoints/abc",
      ".ohmygame/chats/c1.jsonl",
      ".ohmygame/playtest/1/1.png",
      ".ohmygame/browser/screenshot.png",
      ".ohmygame/jobs/j1.json",
      ".ohmygame/trash/old.png",
      ".ohmygame/share.json",
      ".tmp/scratch.txt",
      "node_modules/pkg/index.js",
      "dist/index.html",
      ".DS_Store",
      ".env",
      ".env.local",
    ];
    const keptInGit = [".ohmygame/canvas/board.json", ".ohmygame/media/gen/hero.png", ".ohmygame/assets.json", ".env.example", "game.js"];
    const checkIgnore = execFileSync("git", ["check-ignore", "--stdin"], {
      cwd: repo,
      input: [...ignored, ...keptInGit].join("\n"),
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(checkIgnore).toEqual(ignored);
    await client(home).run("project_new", { folder: "blank-general", kind: "general" });
    expect(readFileSync(path.join(home, "blank-general", ".gitignore"), "utf8")).toBe(readFileSync(path.join(repo, ".gitignore"), "utf8"));
  }, 60_000);

  test("files and assets: the game's, and generated media apart", async () => {
    const root = path.join(home, "stocked");
    await client(home).run("project_new", { folder: "stocked" });
    for (const file of ["assets/hero.png", "sounds/jump.ogg", "node_modules/x/index.js", ".godot/imported/hero.ctex", ".tmp/qa/1.png", ".ohmygame/media/generated/slime.png", ".ohmygame/playtest/run/1.png"]) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), "x");
    }
    const files = (await client(path.join(root, "assets")).run("project_files", {})).data as { files: { path: string }[]; truncated: boolean };
    expect(files.files.map((file) => file.path).sort()).toEqual([".gitignore", "assets/hero.png", "game.js", "index.html", "ohmygame.json", "sounds/jump.ogg"]);
    const assets = await client(root).run("project_assets", {});
    expect((assets.data as { assets: { path: string; kind: string; inGame: boolean }[] }).assets.map(({ path, kind, inGame }) => ({ path, kind, inGame }))).toEqual([
      expect.objectContaining({ inGame: true }),
      expect.objectContaining({ inGame: true }),
      { path: ".ohmygame/media/generated/slime.png", kind: "image", inGame: false },
    ]);
    expect(assets.text).toContain("In the game (2):");
    expect(assets.text).toContain("Generated (1):");
    // What the canvas knows of a file comes with it, and follows the file when it's renamed.
    mkdirSync(path.join(root, ".ohmygame/jobs"), { recursive: true });
    const slime = { name: "slime.png", path: ".ohmygame/media/generated/slime.png", origin: "generated", prompt: "a green slime" };
    writeFileSync(path.join(root, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { slime, hero: { name: "hero.png", path: "assets/hero.png", origin: "workspace", sourcedFrom: { source: "Kenney", license: "CC0", item: "x" } } } }));
    writeFileSync(path.join(root, ".ohmygame/jobs/j1.json"), JSON.stringify({ id: "j1", createdAt: "2026-12-10T00:00:00Z", model: { provider: "fal", id: "flux" }, run: { files: [{ assetId: "slime", path: slime.path }] } }));
    const facts = async () => Object.fromEntries(((await client(root).run("project_assets", {})).data as { assets: { path: string }[] }).assets.map(({ path, ...asset }) => [path, asset]));
    expect(await facts()).toMatchObject({
      "assets/hero.png": { origin: "source", credit: { source: "Kenney", license: "CC0" } },
      [slime.path]: { origin: "generated", prompt: "a green slime", model: "fal/flux" },
    });
    await client(root).run("file_rename", { path: slime.path, name: "goo.png" });
    expect(JSON.parse(readFileSync(path.join(root, ".ohmygame/assets.json"), "utf8")).assets.slime.path).toBe(".ohmygame/media/generated/goo.png");
    expect(await facts()).toMatchObject({ ".ohmygame/media/generated/goo.png": { prompt: "a green slime", model: "fal/flux" } });
    const deleted = (await client(root).run("file_delete", { path: ".ohmygame/media/generated/goo.png" })).data as { id: string };
    expect(Object.keys(await facts())).not.toContain(".ohmygame/media/generated/goo.png");
    await client(root).run("file_restore", { id: deleted.id });
    expect(Object.keys(await facts())).toContain(".ohmygame/media/generated/goo.png");
    await expect(client(root).run("file_delete", { path: ".ohmygame/assets.json" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    // Editor caches (TapTap Maker preview/tooling caches, Unity Library) stay out of file lists, assets, and exports.
    const maker = path.join(home, "maker");
    for (const file of ["ohmygame.json", ".maker-mcp/config.json", "scripts/main.lua", "assets/hero.png", ".maker-preview/source/assets/hero.png", ".emmylua/types.lua", ".tmp/qa/shot.png"]) {
      mkdirSync(path.dirname(path.join(maker, file)), { recursive: true });
      writeFileSync(path.join(maker, file), "x");
    }
    const makerFiles = (await client(maker).run("project_files", {})).data as { files: { path: string }[] };
    expect(makerFiles.files.map((file) => file.path).sort()).toEqual([".maker-mcp/config.json", "assets/hero.png", "ohmygame.json", "scripts/main.lua"]);
    expect(((await client(maker).run("project_assets", {})).data as { assets: { path: string }[] }).assets.map((asset) => asset.path)).toEqual(["assets/hero.png"]);
    expect((await projectArchiveFiles(maker)).files.map((file) => file.path)).toEqual([".maker-mcp/config.json", "assets/hero.png", "ohmygame.json", "scripts/main.lua"]);

    const unity = path.join(home, "unity-game");
    for (const file of ["ohmygame.json", "ProjectSettings/ProjectVersion.txt", "Assets/Main.cs", "Library/Artifacts/blob.bin", "Temp/build.tmp"]) {
      mkdirSync(path.dirname(path.join(unity, file)), { recursive: true });
      writeFileSync(path.join(unity, file), "x");
    }
    expect((await projectArchiveFiles(unity)).files.map((file) => file.path)).toEqual(["Assets/Main.cs", "ProjectSettings/ProjectVersion.txt", "ohmygame.json"]);

    // Importing a media file into .ohmygame/media/imported/ records it as uploaded for Assets details, and always consumes page uploads.
    const rawUpload = path.join(home, "uploads", "badge.png");
    mkdirSync(path.dirname(rawUpload), { recursive: true });
    writeFileSync(rawUpload, "png");
    const imported = (await client(root).run("file_new", { path: ".ohmygame/media/imported/badge.png", from: rawUpload, free: true })).data as { path: string };
    expect(imported.path).toBe(".ohmygame/media/imported/badge.png");
    expect(existsSync(rawUpload)).toBe(false);
    expect(await facts()).toMatchObject({ ".ohmygame/media/imported/badge.png": { kind: "image", inGame: false, origin: "uploaded" } });
    const badUpload = path.join(home, "uploads", "bad.png");
    writeFileSync(badUpload, "png");
    await expect(client(root).run("file_new", { path: ".ohmygame/bad.png", from: badUpload })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    expect(existsSync(badUpload)).toBe(false);

    // Case-insensitive guards block OHMYGAME.JSON, .OHMYGAME/*, and .GIT/* on all filesystems.
    await expect(client(root).run("file_write", { path: "OHMYGAME.JSON", content: "{}" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client(root).run("file_delete", { path: "OHMYGAME.JSON" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client(root).run("file_write", { path: ".OHMYGAME/assets.json", content: "{}" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client(root).run("file_delete", { path: ".OHMYGAME/assets.json" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client(root).run("file_new", { path: ".GIT/hooks/pre-commit" })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    // Cross-platform/Windows name checks apply across file_write, file_new, file_rename targets, and writeInside, leaving no leftovers.
    for (const bad of ["aux.ts", "nul.js", "notes.txt ", "dots.md.", "sub /a.txt", "stream.txt:hidden", "col:on.md"]) {
      await expect(client(root).run("file_write", { path: bad, content: "x" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client(root).run("file_new", { path: bad })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    expect(existsSync(path.join(root, "notes.txt"))).toBe(false);
    expect(existsSync(path.join(root, "sub "))).toBe(false);
    await expect(writeInside(root, "sub /tile.png", new Uint8Array([1]))).rejects.toThrow("can't be a name");
    await expect(writeInside(root, "aux.png", new Uint8Array([1]))).rejects.toThrow("Windows keeps aux for a device");
    await client(root).run("file_write", { path: "ok.txt", content: "hi" });
    await expect(client(root).run("file_rename", { path: "ok.txt", name: "ok.txt " })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    if (process.platform !== "win32") {
      // Pre-existing files with invalid names can still be renamed or deleted.
      writeFileSync(path.join(root, "legacy.txt "), "old");
      await client(root).run("file_rename", { path: "legacy.txt ", name: "legacy.txt" });
      expect(readFileSync(path.join(root, "legacy.txt"), "utf8")).toBe("old");
      writeFileSync(path.join(root, "dots.md."), "old");
      await client(root).run("file_delete", { path: "dots.md." });
      expect(existsSync(path.join(root, "dots.md."))).toBe(false);
    }

    // chosenDesign guards case-insensitively and returns canonical on-disk casing.
    mkdirSync(path.join(root, "Notes"), { recursive: true });
    writeFileSync(path.join(root, "Notes", "GDD.md"), "# Design\n");
    expect(await chosenDesign(root, { design: "OHMYGAME.JSON" })).toBeUndefined();
    expect(await chosenDesign(root, { design: ".OHMYGAME/assets.json" })).toBeUndefined();
    expect(await chosenDesign(root, { design: "Notes/GDD.md" })).toBe("Notes/GDD.md");
    if (existsSync(path.join(root, "notes", "gdd.md"))) {
      expect(await chosenDesign(root, { design: "notes/gdd.md" })).toBe("Notes/GDD.md");
    }
  });

  test("project_cover, project_icon, and file_rename emit project.changed and canvas.changed and sync settings", async () => {
    const root = path.join(home, "synced");
    await client(home).run("project_new", { folder: "synced" });
    mkdirSync(path.join(root, "art"), { recursive: true });
    mkdirSync(path.join(root, "docs"), { recursive: true });
    writeFileSync(path.join(root, "art", "cover.png"), "png");
    writeFileSync(path.join(root, "art", "icon.png"), "png");
    writeFileSync(path.join(root, "docs", "gdd.md"), "# GDD\n");
    mkdirSync(path.join(root, ".ohmygame", "canvas", "boards"), { recursive: true });
    writeFileSync(path.join(root, ".ohmygame", "canvas", "index.json"), JSON.stringify({ version: 1, boards: [{ id: "main", name: "Main" }] }));
    writeFileSync(
      path.join(root, ".ohmygame", "canvas", "boards", "main.json"),
      JSON.stringify({ id: "main", version: 2, viewport: { width: 1280, height: 720 }, nodes: [{ id: "n1", type: "document", x: 0, y: 0, data: { path: "docs/gdd.md" } }], edges: [] }),
    );

    const projectEvents: ProjectChangedEvent[] = [];
    const canvasEvents: CanvasChangedEvent[] = [];
    const controller = new AbortController();
    const listening = (async () => {
      try {
        for await (const event of client(root).events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) {
          if (event.type === "project.changed") projectEvents.push(event.data as ProjectChangedEvent);
          else if (event.type === "canvas.changed") canvasEvents.push(event.data as CanvasChangedEvent);
        }
      } catch {}
    })();
    await delay(100);
    projectEvents.length = 0;
    canvasEvents.length = 0;

    await client(root).run("project_cover", { image: "art/cover.png" });
    await client(root).run("project_icon", { image: "art/icon.png" });
    await client(root).run("project_design", { path: "docs/gdd.md" });
    for (let tries = 0; tries < 50 && projectEvents.filter((e) => e.project === root && e.files.includes("ohmygame.json")).length < 3; tries++) await delay(10);
    expect(projectEvents.filter((e) => e.project === root && e.files.includes("ohmygame.json")).length).toBeGreaterThanOrEqual(3);

    // Rename art/ folder and docs/gdd.md: settings.cover, settings.icon, settings.design, and canvas node all follow, emitting events.
    projectEvents.length = 0;
    canvasEvents.length = 0;
    await client(root).run("file_rename", { path: "art", name: "media" });
    await client(root).run("file_rename", { path: "docs/gdd.md", name: "design.md" });
    for (let tries = 0; tries < 50 && (!canvasEvents.some((e) => e.project === root) || projectEvents.filter((e) => e.project === root && e.files.includes("ohmygame.json")).length < 2); tries++) await delay(10);
    expect(JSON.parse(readFileSync(path.join(root, "ohmygame.json"), "utf8"))).toMatchObject({
      cover: "media/cover.png",
      icon: "media/icon.png",
      design: "docs/design.md",
    });
    expect(JSON.parse(readFileSync(path.join(root, ".ohmygame", "canvas", "boards", "main.json"), "utf8")).nodes[0].data.path).toBe("docs/design.md");
    expect(canvasEvents.some((e) => e.project === root)).toBe(true);
    expect(projectEvents.filter((e) => e.project === root && e.files.includes("ohmygame.json")).length).toBeGreaterThanOrEqual(2);

    controller.abort();
    await listening;
  });

  test("file_write serializes concurrent base checks, file_new --free avoids EEXIST races, git stays inside project, and registry/rename stay race-free", async () => {
    const root = path.join(home, "hardened");
    await client(home).run("project_new", { folder: "hardened" });

    // Concurrent file_write with the same base: exactly one succeeds and one conflicts.
    writeFileSync(path.join(root, "doc.md"), "v0");
    const writes = await Promise.allSettled([
      client(root).run("file_write", { path: "doc.md", content: "v1-a", base: "v0" }),
      client(root).run("file_write", { path: "doc.md", content: "v1-b", base: "v0" }),
    ]);
    expect(writes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((r) => r.status === "rejected")).toHaveLength(1);
    const rejected = writes.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ body: { code: "conflict" } });

    // Concurrent file_new --free produces distinct files and folders with no EEXIST failure.
    const madeFiles = await Promise.all(Array.from({ length: 4 }, () => client(root).run("file_new", { path: "docs/note.md", free: true })));
    const filePaths = madeFiles.map((r) => (r.data as { path: string }).path);
    expect(new Set(filePaths).size).toBe(4);
    const madeFolders = await Promise.all(Array.from({ length: 3 }, () => client(root).run("file_new", { path: "levels", folder: true, free: true })));
    const folderPaths = madeFolders.map((r) => (r.data as { path: string }).path);
    expect(new Set(folderPaths).size).toBe(3);
    // Creating with --free under an existing regular file parent fails cleanly instead of retrying EEXIST forever.
    writeFileSync(path.join(root, "README.md"), "# hi\n");
    await expect(client(root).run("file_new", { path: "README.md/note.md", free: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    // Git changes and diff do not read symlinks escaping the project.
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "ohmygame.json"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    const outsideDir = path.join(home, "git-outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret-line\n");
    if (linkIfAllowed(path.join(outsideDir, "secret.txt"), path.join(root, "leak.txt"))) {
      const changes = await gitChanges(root);
      expect(changes.available).toBe(true);
      if (changes.available) {
        const entry = changes.changes.find((c) => c.path === "leak.txt");
        expect(entry?.added).toBeUndefined();
      }
      expect((await gitDiff(root, "leak.txt")).unsupported).toBe(true);
    }
    if (linkIfAllowed(outsideDir, path.join(root, "linkdir"))) {
      await expect(gitDiff(root, "linkdir/secret.txt")).rejects.toThrow("isn't in the project");
    }

    // ProjectRegistry concurrent #load() keeps every concurrent record.
    const regHome = path.join(home, "reg-race");
    mkdirSync(regHome, { recursive: true });
    const p1 = path.join(regHome, "p1");
    const p2 = path.join(regHome, "p2");
    mkdirSync(p1);
    mkdirSync(p2);
    writeFileSync(path.join(p1, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(p2, "ohmygame.json"), "{}\n");
    const registry = new ProjectRegistry(regHome);
    await Promise.all([registry.record(p1), registry.record(p2)]);
    expect((await registry.list()).map((p) => p.root).sort()).toEqual([p1, p2].sort());

    // project_rename does not leave the old path re-inserted by onCall.
    const moved = (await client(root).run("project_rename", { name: "hardened-renamed" })).data as { root: string };
    await delay(100);
    const listed = ((await client(home).run("project_list", {})).data as { projects: { root: string }[] }).projects.map((p) => p.root);
    expect(listed).toContain(moved.root);
    expect(listed).not.toContain(root);
  });

  test("file_rename and project_rename guard against dangling symlinks, symlinks, and hard links while allowing case-only renames", async () => {
    const root = path.join(home, "rename-guard");
    await client(home).run("project_new", { folder: "rename-guard" });
    const source = path.join(root, "foo.txt");
    writeFileSync(source, "original");

    // Refuses overwriting an existing hard link.
    const hardlink = path.join(root, "hard.txt");
    linkSync(source, hardlink);
    await expect(client(root).run("file_rename", { path: "foo.txt", name: "hard.txt" })).rejects.toMatchObject({ body: { code: "conflict" } });
    expect(readdirSync(root)).toEqual(expect.arrayContaining(["foo.txt", "hard.txt"]));
    expect(readFileSync(source, "utf8")).toBe("original");

    // On case-sensitive filesystems, refuses renaming onto a distinct case-variant hard link too.
    const caseInsensitive = existsSync(path.join(root, "FOO.TXT"));
    if (!caseInsensitive) {
      linkSync(source, path.join(root, "Foo.txt"));
      await expect(client(root).run("file_rename", { path: "foo.txt", name: "Foo.txt" })).rejects.toMatchObject({ body: { code: "conflict" } });
      expect(readdirSync(root)).toEqual(expect.arrayContaining(["foo.txt", "Foo.txt"]));
      rmSync(path.join(root, "Foo.txt"));
    }

    // Refuses overwriting a dangling symlink or a symlink pointing to the source itself.
    if (linkIfAllowed(path.join(root, "does-not-exist.txt"), path.join(root, "dangling.txt"))) {
      await expect(client(root).run("file_rename", { path: "foo.txt", name: "dangling.txt" })).rejects.toMatchObject({ body: { code: "conflict" } });
      expect(lstatSync(path.join(root, "dangling.txt")).isSymbolicLink()).toBe(true);
      expect(existsSync(source)).toBe(true);
    }
    if (linkIfAllowed(source, path.join(root, "alias.txt"))) {
      await expect(client(root).run("file_rename", { path: "foo.txt", name: "alias.txt" })).rejects.toMatchObject({ body: { code: "conflict" } });
      expect(lstatSync(path.join(root, "alias.txt")).isSymbolicLink()).toBe(true);
      expect(existsSync(source)).toBe(true);
    }

    // Allows a true case-only rename of the same entry.
    await client(root).run("file_rename", { path: "foo.txt", name: "Foo.txt" });
    expect(readdirSync(root)).toContain("Foo.txt");
    expect(readFileSync(path.join(root, "Foo.txt"), "utf8")).toBe("original");

    // project_rename refuses overwriting a dangling symlink or a symlink to the project, and allows case-only rename.
    if (linkIfAllowed(path.join(home, "missing-target"), path.join(home, "dangling-proj"))) {
      await expect(client(root).run("project_rename", { name: "dangling-proj" })).rejects.toMatchObject({ body: { code: "conflict" } });
      expect(lstatSync(path.join(home, "dangling-proj")).isSymbolicLink()).toBe(true);
    }
    if (linkIfAllowed(root, path.join(home, "alias-proj"))) {
      await expect(client(root).run("project_rename", { name: "alias-proj" })).rejects.toMatchObject({ body: { code: "conflict" } });
      expect(lstatSync(path.join(home, "alias-proj")).isSymbolicLink()).toBe(true);
    }
    const renamedProject = (await client(root).run("project_rename", { name: "Rename-Guard" })).data as { root: string };
    expect(path.basename(renamedProject.root)).toBe("Rename-Guard");
    expect(readdirSync(home)).toContain("Rename-Guard");
  });

  test("HEAD returns 200 with accurate content-length and empty body across Range, injected HTML, rewritten manifest, errors, and streamFile", async () => {
    writeFileSync(path.join(game, "clip.mp4"), "0123456789");
    writeFileSync(path.join(game, "empty.mp4"), "");
    writeFileSync(path.join(game, "manifest.json"), JSON.stringify({ name: "Moon" }));
    mkdirSync(path.join(game, "ohmygame"), { recursive: true });
    writeFileSync(path.join(game, "ohmygame", "client.js"), "export {}");
    const url = (await client().run("preview", {})).text;

    // Range headers (valid, unsatisfiable, or on empty files) are ignored on HEAD.
    for (const [pathname, range, expectedLength] of [
      ["/clip.mp4", "bytes=2-5", "10"],
      ["/clip.mp4", "bytes=10-", "10"],
      ["/empty.mp4", "bytes=0-", "0"],
    ] as const) {
      const res = await fetch(new URL(pathname, url), { method: "HEAD", headers: { range } });
      expect(res.status, `${pathname} ${range}`).toBe(200);
      expect(res.headers.get("content-length")).toBe(expectedLength);
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.has("content-range")).toBe(false);
      expect(await res.text()).toBe("");
    }

    // GET still honors byte ranges normally.
    const partial = await fetch(new URL("/clip.mp4", url), { headers: { range: "bytes=2-5" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await partial.text()).toBe("2345");

    // Injected HTML and rewritten manifest.json return accurate content-length and empty body on HEAD.
    const getHtml = await fetch(new URL("/", url));
    const htmlBody = await getHtml.text();
    const headHtml = await fetch(new URL("/", url), { method: "HEAD" });
    expect(headHtml.status).toBe(200);
    expect(headHtml.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headHtml.headers.get("content-length")).toBe(String(Buffer.byteLength(htmlBody)));
    expect(await headHtml.text()).toBe("");

    const getManifest = await fetch(new URL("/manifest.json", url));
    const manifestBody = await getManifest.text();
    const headManifest = await fetch(new URL("/manifest.json", url), { method: "HEAD" });
    expect(headManifest.status).toBe(200);
    expect(headManifest.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(headManifest.headers.get("content-length")).toBe(String(Buffer.byteLength(manifestBody)));
    expect(await headManifest.text()).toBe("");

    // Missing paths return 404 with empty body on HEAD.
    const headMissing = await fetch(new URL("/nope.txt", url), { method: "HEAD" });
    expect(headMissing.status).toBe(404);
    expect(Number(headMissing.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await headMissing.text()).toBe("");

    // streamFile on HEAD does not open a read stream (nonexistent path still succeeds with 200 and headers).
    const probe = createServer((req, res) => {
      void streamFile(path.join(home, "never-opened.bin"), 42, "application/octet-stream", res, req);
    });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = probe.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD", headers: { range: "bytes=0-10" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe("42");
      expect(res.headers.has("content-range")).toBe(false);
      expect(await res.text()).toBe("");
    } finally {
      probe.close();
    }
  });

  test("streamFile uses live handle metadata, filters inbound disconnects without masking upstream errors, and handles Windows locks", async () => {
    // isClientDisconnect requires inbound disconnect evidence when request/response are passed so upstream errors aren't masked.
    expect(isClientDisconnect(Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" }))).toBe(true);
    expect(isClientDisconnect(Object.assign(new Error("Cannot pipe to a closed or destroyed stream"), { code: "ERR_STREAM_DESTROYED" }))).toBe(true);
    expect(isClientDisconnect(new Error("aborted"), { destroyed: true, complete: false } as never)).toBe(true);
    expect(
      isClientDisconnect(
        Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        { destroyed: true, complete: true, aborted: false } as never,
        { destroyed: false, writableEnded: false, closed: false } as never,
      ),
    ).toBe(false);
    expect(isClientDisconnect(Object.assign(new Error("EBUSY"), { code: "EBUSY" }))).toBe(false);
    expect(isClientDisconnect(new Error("boom"))).toBe(false);

    // Client disconnects mid-stream and aborted request bodies are never reported to onUnexpectedError,
    // while an upstream ECONNRESET on a connected client IS still reported.
    const bigFile = path.join(home, "big.bin");
    writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024, 0x61));
    const resizedFile = path.join(home, "resized.bin");
    writeFileSync(resizedFile, "hello");
    const unexpected: unknown[] = [];
    const routes = new Map([
      ["big", (_url: URL, res: ServerResponse, req?: import("node:http").IncomingMessage) => streamFile(bigFile, 2 * 1024 * 1024, "application/octet-stream", res, req)],
      ["resized", (_url: URL, res: ServerResponse, req?: import("node:http").IncomingMessage) => streamFile(resizedFile, 9999, "text/plain; charset=utf-8", res, req)],
      ["upstream-reset", async () => { throw Object.assign(new Error("upstream reset"), { code: "ECONNRESET" }); }],
    ]);
    const srv = createEngineServer({
      catalog: new EntryCatalog("0.0.0-test"),
      jobs: new Jobs(new EventLog()),
      events: new EventLog(),
      token: "tok",
      home,
      ui: new UiChoices(home),
      routes,
      onUnexpectedError: (cause) => unexpected.push(cause),
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    try {
      const { port } = srv.address() as { port: number };
      // Live handle.stat() wins over stale caller-supplied size (both 200 and 206 Range).
      const fullRes = await fetch(`http://127.0.0.1:${port}/v1/resized`, { headers: { authorization: "Bearer tok" } });
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-length")).toBe("5");
      expect(await fullRes.text()).toBe("hello");
      const rangeRes = await fetch(`http://127.0.0.1:${port}/v1/resized`, { headers: { authorization: "Bearer tok", range: "bytes=1-3" } });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 1-3/5");
      expect(await rangeRes.text()).toBe("ell");

      // 1. Abort mid-stream while downloading big.bin.
      await new Promise<void>((resolve) => {
        const req = httpRequest({ hostname: "127.0.0.1", port, path: "/v1/big", headers: { authorization: "Bearer tok" } }, (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => resolve());
        req.end();
      });
      // 2. Abort mid-body on PUT /v1/ui (enters readBody -> triggers abortIncoming).
      await new Promise<void>((resolve) => {
        const req = httpRequest({ hostname: "127.0.0.1", port, method: "PUT", path: "/v1/ui", headers: { authorization: "Bearer tok", "content-length": "1000" } });
        req.on("error", () => resolve());
        req.write("{");
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 20);
      });
      await delay(80);
      expect(unexpected).toEqual([]);

      // 3. Upstream ECONNRESET while the inbound client stays connected returns 500 AND reports to onUnexpectedError.
      const upstreamRes = await fetch(`http://127.0.0.1:${port}/v1/upstream-reset`, { headers: { authorization: "Bearer tok" } });
      expect(upstreamRes.status).toBe(500);
      expect(unexpected).toHaveLength(1);
      unexpected.length = 0;

      // 4. Windows exclusive file locks: brief locks succeed via retry; prolonged locks return 503 instead of crashing/reporting.
      if (process.platform === "win32") {
        const lockedFile = path.join(home, "locked-asset.glb");
        writeFileSync(lockedFile, "glb-payload");
        const lockRoute = new Map([["asset", (_url: URL, res: ServerResponse, req?: import("node:http").IncomingMessage) => streamFile(lockedFile, 11, "model/gltf-binary", res, req)]]);
        const lockSrv = createEngineServer({
          catalog: new EntryCatalog("0.0.0-test"),
          jobs: new Jobs(new EventLog()),
          events: new EventLog(),
          token: "tok",
          home,
          routes: lockRoute,
          onUnexpectedError: (cause) => unexpected.push(cause),
        });
        await new Promise<void>((resolve) => lockSrv.listen(0, "127.0.0.1", () => resolve()));
        try {
          const { port: lockPort } = lockSrv.address() as { port: number };
          const holdLock = async (ms: number) => {
            const child = spawn("powershell", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${lockedFile}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep -Milliseconds ${ms}; $f.Close()`]);
            const exited = new Promise<void>((done) => child.once("exit", () => done()));
            await new Promise<void>((held, fail) => {
              child.stdout.once("data", () => held());
              child.once("exit", () => fail(new Error("lock holder exited before signaling")));
            });
            return { exited, kill: () => { if (child.exitCode === null) child.kill(); } };
          };
          // Brief exclusive lock (200ms) -> retried and served with 200.
          const shortHold = await holdLock(200);
          try {
            const okRes = await fetch(`http://127.0.0.1:${lockPort}/v1/asset`, { headers: { authorization: "Bearer tok" } });
            expect(okRes.status).toBe(200);
            expect(await okRes.text()).toBe("glb-payload");
          } finally {
            await shortHold.exited;
          }

          // Prolonged exclusive lock (1200ms) -> clean 503 with Retry-After, zero unexpected errors.
          const longHold = await holdLock(1200);
          try {
            const busyRes = await fetch(`http://127.0.0.1:${lockPort}/v1/asset`, { headers: { authorization: "Bearer tok" } });
            expect(busyRes.status).toBe(503);
            expect(busyRes.headers.get("retry-after")).toBe("1");
          } finally {
            longHold.kill();
            await longHold.exited;
          }
          expect(unexpected).toEqual([]);
        } finally {
          lockSrv.closeAllConnections();
          await new Promise<void>((resolve) => lockSrv.close(() => resolve()));
        }
      }
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  test("projectFiles parallel scan preserves deterministic sorted BFS order, exclusions, symlinks, and truncation cap", async () => {
    const root = path.join(home, "parallel-scan");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "ohmygame.json"), "{}\n");
    writeFileSync(path.join(root, "root-a.txt"), "a");
    writeFileSync(path.join(root, "root-b.txt"), "bb");
    // Span more than 32 directories so multiple parallel BFS batches execute.
    for (let dir = 0; dir < 40; dir++) {
      const name = `dir-${String(dir).padStart(2, "0")}`;
      mkdirSync(path.join(root, name, "nested"), { recursive: true });
      writeFileSync(path.join(root, name, "alpha.ts"), `export const a = ${dir};\n`);
      writeFileSync(path.join(root, name, "nested", "leaf.ts"), `export const l = ${dir};\n`);
    }
    mkdirSync(path.join(root, "empty-folder"), { recursive: true });
    mkdirSync(path.join(root, "plugin", "dist"), { recursive: true });
    writeFileSync(path.join(root, "plugin", "dist", "bundle.js"), "export {};\n");
    for (const skipped of ["node_modules/pkg/index.js", ".git/HEAD", ".ohmygame/state.json", ".ohmygame/chats/c1.jsonl", "dist/out.js", ".tmp/scratch.txt", ".DS_Store"]) {
      mkdirSync(path.dirname(path.join(root, skipped)), { recursive: true });
      writeFileSync(path.join(root, skipped), "skip");
    }
    const outside = path.join(home, "outside-scan");
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "ext.txt"), "outside");
    linkIfAllowed(path.join(outside, "ext.txt"), path.join(root, "linked-file.txt"));
    linkIfAllowed(outside, path.join(root, "linked-dir"));

    const expectedFiles = [
      "ohmygame.json",
      "root-a.txt",
      "root-b.txt",
      ...Array.from({ length: 40 }, (_, i) => `dir-${String(i).padStart(2, "0")}/alpha.ts`),
      ...Array.from({ length: 40 }, (_, i) => `dir-${String(i).padStart(2, "0")}/nested/leaf.ts`),
      "plugin/dist/bundle.js",
    ];
    const expectedFolders = [
      ...Array.from({ length: 40 }, (_, i) => `dir-${String(i).padStart(2, "0")}`),
      "empty-folder",
      "plugin",
      ...Array.from({ length: 40 }, (_, i) => `dir-${String(i).padStart(2, "0")}/nested`),
      "plugin/dist",
    ];

    const first = await projectFiles(root);
    const second = await projectFiles(root);
    expect(first.truncated).toBe(false);
    expect(first.files.map((f) => f.path)).toEqual(expectedFiles);
    expect(first.folders).toEqual(expectedFolders);
    expect(first.hidden).toEqual([
      { path: ".git", folder: true },
      { path: ".ohmygame", folder: true },
      { path: ".tmp", folder: true },
      { path: "dist", folder: true },
      { path: "node_modules", folder: true },
    ]);
    expect(second.files.map((f) => f.path)).toEqual(expectedFiles);
    expect(second.folders).toEqual(expectedFolders);

    const skippedRes = await projectFiles(root, 5000, { skipPaths: new Set(["dir-00", "root-b.txt"]) });
    expect(skippedRes.files.map((f) => f.path)).not.toContain("root-b.txt");
    expect(skippedRes.files.map((f) => f.path)).not.toContain("dir-00/alpha.ts");
    expect(skippedRes.files.map((f) => f.path)).not.toContain("dir-00/nested/leaf.ts");
    // Caller-supplied skipPaths (used by checkpoints for .gitignore) do not leak into structural `hidden`.
    expect(skippedRes.hidden.map((h) => h.path)).not.toContain("dir-00");

    const capped = await projectFiles(root, 20);
    expect(capped.truncated).toBe(true);
    expect(capped.files.map((f) => f.path)).toEqual(expectedFiles.slice(0, 20));

    // Lazy single-directory listing exposes hidden folders on demand while keeping .ohmygame/chats and symlinks out.
    const distListing = (await client(root).run("project_files", { dir: "dist" })).data as { dir: string; files: { path: string }[]; folders: string[]; truncated: boolean };
    expect(distListing).toMatchObject({ dir: "dist", folders: [], truncated: false });
    expect(distListing.files.map((f) => f.path)).toEqual(["dist/out.js"]);
    const omgListing = (await client(root).run("project_files", { dir: ".ohmygame" })).data as { files: { path: string }[]; folders: string[] };
    expect(omgListing.files.map((f) => f.path)).toEqual([".ohmygame/state.json"]);
    expect(omgListing.folders).not.toContain(".ohmygame/chats");
    await expect(client(root).run("project_files", { dir: ".ohmygame/chats" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client(root).run("project_files", { dir: "../outside-scan" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    if (existsSync(path.join(root, "linked-dir"))) {
      await expect(client(root).run("project_files", { dir: "linked-dir" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
  });

  test("gitChanges and gitDiff handle git rm --cached, filemode, symlinks, special paths, renames, and parallel untracked reads", async () => {
    const repo = path.join(home, "git-status-cases");
    mkdirSync(repo, { recursive: true });
    const runGit = (...args: string[]) =>
      execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" },
      });
    runGit("init", "-q");
    runGit("config", "user.email", "test@example.com");
    runGit("config", "user.name", "Test");
    runGit("config", "core.filemode", "false");

    const write = (rel: string, content: string | Buffer) => {
      mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      writeFileSync(path.join(repo, rel), content);
    };
    write(".gitignore", "ignored.txt\n");
    write("keep.txt", "same\n");
    write("edit.txt", "line1\nline2\n");
    write("remove.txt", "gone\n");
    write("rename-from.txt", "moved\n");
    write("nested/cached.txt", "before\n");
    write("场景 space.txt", "before\n");
    write("-option.txt", "before\n");
    write("exec.sh", "echo ok\n");
    write("ignored.txt", "secret\n");
    runGit("add", ".");
    runGit("add", "-f", "ignored.txt");
    runGit("update-index", "--chmod=+x", "exec.sh");
    runGit("commit", "-qm", "initial");

    // git rm --cached on unchanged working copies omits them (including mode-ignored files), while ignored files stay removed.
    runGit("rm", "--cached", "--", "nested/cached.txt", "场景 space.txt", "-option.txt", "exec.sh", "ignored.txt");
    const afterCachedRm = await gitChanges(repo);
    expect(afterCachedRm).toMatchObject({
      available: true,
      changes: [{ path: "ignored.txt", change: "removed", added: 0, removed: 1 }],
    });

    // Editing git rm --cached working copies lists them as modified (untracked) with counts matching gitDiff.
    write("nested/cached.txt", "before\nadded\n");
    write("场景 space.txt", "after\n");
    write("-option.txt", "after\nextra\n");
    write("edit.txt", "line1\nchanged\nline3\n");
    rmSync(path.join(repo, "remove.txt"));
    runGit("mv", "rename-from.txt", "rename-to.txt");
    for (let i = 0; i < 20; i++) write(`untracked/u-${String(i).padStart(2, "0")}.txt`, `row ${i}\nsecond\n`);
    write("untracked/bin.dat", Buffer.from([0, 1, 2, 3]));

    const listed = await gitChanges(repo);
    expect(listed.available).toBe(true);
    if (!listed.available) return;
    const byPath = new Map(listed.changes.map((item) => [item.path, item]));
    expect(byPath.get("keep.txt")).toBeUndefined();
    expect(byPath.get("exec.sh")).toBeUndefined();
    expect(byPath.get("ignored.txt")).toEqual({ path: "ignored.txt", change: "removed", added: 0, removed: 1 });
    expect(byPath.get("nested/cached.txt")).toEqual({ path: "nested/cached.txt", change: "modified", untracked: true, added: 1, removed: 0 });
    expect(byPath.get("场景 space.txt")).toEqual({ path: "场景 space.txt", change: "modified", untracked: true, added: 1, removed: 1 });
    expect(byPath.get("-option.txt")).toEqual({ path: "-option.txt", change: "modified", untracked: true, added: 2, removed: 1 });
    expect(byPath.get("edit.txt")).toEqual({ path: "edit.txt", change: "modified", added: 2, removed: 1 });
    expect(byPath.get("remove.txt")).toEqual({ path: "remove.txt", change: "removed", added: 0, removed: 1 });
    expect(byPath.get("rename-from.txt")).toEqual({ path: "rename-from.txt", change: "removed", added: 0, removed: 1 });
    expect(byPath.get("rename-to.txt")).toEqual({ path: "rename-to.txt", change: "added", added: 1, removed: 0 });
    expect(byPath.get("untracked/u-00.txt")).toEqual({ path: "untracked/u-00.txt", change: "added", untracked: true, added: 2, removed: 0 });
    expect(byPath.get("untracked/u-19.txt")).toEqual({ path: "untracked/u-19.txt", change: "added", untracked: true, added: 2, removed: 0 });
    expect(byPath.get("untracked/bin.dat")).toEqual({ path: "untracked/bin.dat", change: "added", untracked: true });

    // gitDiff agrees with gitChanges on git rm --cached files (including unicode and leading-dash paths).
    for (const [rel, expectedAdded, expectedRemoved] of [
      ["nested/cached.txt", 1, 0],
      ["场景 space.txt", 1, 1],
      ["-option.txt", 2, 1],
    ] as const) {
      const diff = await gitDiff(repo, rel);
      expect(diff).toMatchObject({ path: rel, change: "modified", added: expectedAdded, removed: expectedRemoved });
    }

    // core.symlinks=false honors symlink placeholder files after git rm --cached without false mode diffs.
    runGit("config", "core.symlinks", "false");
    write("link.txt", "target.txt");
    const oid = runGit("hash-object", "-w", "link.txt").trim();
    runGit("update-index", "--add", "--cacheinfo", `120000,${oid},link.txt`);
    runGit("commit", "-qm", "add link");
    runGit("rm", "--cached", "link.txt");
    const symUnchanged = await gitChanges(repo);
    expect(symUnchanged.available && symUnchanged.changes.find((c) => c.path === "link.txt")).toBeUndefined();
    write("link.txt", "other.txt");
    const symChanged = await gitChanges(repo);
    expect(symChanged.available && symChanged.changes.find((c) => c.path === "link.txt")).toEqual({
      path: "link.txt",
      change: "modified",
      untracked: true,
      added: 1,
      removed: 1,
    });
  });
});

test("preview.changed says which of a previewed game's files changed, not the engine's own or non-game docs", async () => {
  // Pre-create a custom-folder text file that will be designated as `design` after the watcher starts.
  mkdirSync(path.join(game, "specs"), { recursive: true });
  writeFileSync(path.join(game, "specs", "test-plan.txt"), "v1\n");
  await client().run("preview", {});
  const events: PreviewChangedEvent[] = [];
  const projectEvents: ProjectChangedEvent[] = [];
  const controller = new AbortController();
  const listening = (async () => {
    try {
      for await (const event of client().events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) {
        if (event.type === "preview.changed") events.push(event.data as PreviewChangedEvent);
        else if (event.type === "project.changed") projectEvents.push(event.data as ProjectChangedEvent);
      }
    } catch {
      // Aborted.
    }
  })();
  // Register ProjectWatch too so we verify doc edits still refresh Design/Code (`project.changed`) while keeping the game quiet.
  await client().run("project_files", {});
  // macOS replays the setup's writes to a new watcher; those aren't this test's.
  await delay(600);
  events.length = 0;
  projectEvents.length = 0;
  mkdirSync(path.join(game, ".ohmygame", "playtest"), { recursive: true });
  writeFileSync(path.join(game, ".ohmygame", "playtest", "1.png"), "x");
  mkdirSync(path.join(game, "build"), { recursive: true });
  mkdirSync(path.join(game, "out"), { recursive: true });
  writeFileSync(path.join(game, "build", "index.html"), "<h1>build</h1>");
  writeFileSync(path.join(game, "out", "index.html"), "<h1>out</h1>");
  // Non-code docs, design notes, project settings, dotfiles, and dynamic `design` targets must not reload the game preview.
  await client().run("file_write", { path: "docs/design.md", content: "# Game Design\n" });
  writeFileSync(path.join(game, "docs", "playtest.txt"), "boss feels too fast\n");
  writeFileSync(path.join(game, "README.md"), "# Readme\n");
  mkdirSync(path.join(game, "notes"), { recursive: true });
  writeFileSync(path.join(game, "notes", "playtest.md"), "# Playtest notes\n");
  writeFileSync(path.join(game, "notes.txt"), "check jump height\n");
  mkdirSync(path.join(game, ".agents", "skills", "demo"), { recursive: true });
  writeFileSync(path.join(game, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
  await client().run("project_title", { title: "Renamed Live" });
  await client().run("project_design", { path: "specs/test-plan.txt" });
  // Wait for ohmygame.json change to refresh the watcher's cached design path, then edit the custom design file.
  await delay(200);
  await client().run("file_write", { path: "specs/test-plan.txt", content: "v2\n" });
  await delay(700);
  expect(events).toEqual([]);
  expect(projectEvents.flatMap((event) => event.files)).toContain("docs/design.md");
  // Actual game code and runtime subfolder assets still trigger preview.changed.
  mkdirSync(path.join(game, "data"), { recursive: true });
  writeFileSync(path.join(game, "data", "words.txt"), "apple\n");
  writeFileSync(path.join(game, "src", "main.js"), "console.log(2)");
  writeFileSync(path.join(game, "index.html"), "<h1>bye</h1>");
  for (let tries = 0; tries < 300 && !events.length; tries++) await delay(10);
  await delay(100);
  expect(events).toEqual([{ project: game, files: ["data/words.txt", "index.html", "src/main.js"] }]);
  controller.abort();
  await listening;
});

test("isPreviewSourceFile and webBuildFresh ignore non-game docs, metadata, and caches while tracking game files", async () => {
  const caches = new Set(["Library", "Temp"]);
  const opts = { caches, design: "specs/test-plan.txt", buildFolder: "dist" };
  for (const ignored of [
    "ohmygame.json",
    "OHMYGAME.JSON",
    "README.md",
    "AGENTS.md",
    "docs/design.md",
    "DOCS\\playtest.txt",
    "notes/playtest.md",
    "guides/Combat.MARKDOWN",
    "notes.txt",
    "TODO.TXT",
    "specs/test-plan.txt",
    "specs\\TEST-PLAN.TXT",
    ".ohmygame/playtest/1.png",
    ".agents/skills/foo/SKILL.md",
    "assets/.DS_Store",
    "src/._main.js",
    "sub/node_modules/pkg/index.js",
    "dist/index.html",
    "build/app.js",
    "out/game.js",
    "Library/Artifacts/blob.bin",
    "src/main.js.1234.tmp",
    "src/main.js.swp",
    "builds.log",
    "tsconfig.tsbuildinfo",
    "docs",
  ]) {
    expect(isPreviewSourceFile(ignored, opts), ignored).toBe(false);
  }
  for (const included of ["index.html", "src/main.js", "src\\game.ts", "assets/ship.png", "data/words.txt", "levels/level1.txt", "package.json"]) {
    expect(isPreviewSourceFile(included, opts), included).toBe(true);
  }

  // webBuildFresh stays true when only non-game docs or ohmygame.json are newer than the build output.
  const built = path.join(home, "fresh-docs-game");
  mkdirSync(path.join(built, "src"), { recursive: true });
  mkdirSync(path.join(built, "dist"), { recursive: true });
  mkdirSync(path.join(built, "docs"), { recursive: true });
  mkdirSync(path.join(built, "notes"), { recursive: true });
  mkdirSync(path.join(built, "specs"), { recursive: true });
  writeFileSync(path.join(built, "ohmygame.json"), JSON.stringify({ design: "specs/gdd.txt" }));
  writeFileSync(path.join(built, "src", "main.js"), "console.log(1)\n");
  writeFileSync(path.join(built, "dist", "index.html"), "<h1>built</h1>");
  const past = new Date(Date.now() - 10_000);
  const builtAt = new Date(Date.now() - 5_000);
  utimesSync(path.join(built, "src", "main.js"), past, past);
  utimesSync(path.join(built, "dist", "index.html"), builtAt, builtAt);
  writeFileSync(path.join(built, "docs", "design.md"), "# Design\n");
  writeFileSync(path.join(built, "docs", "notes.txt"), "playtest note\n");
  writeFileSync(path.join(built, "README.md"), "# Readme\n");
  writeFileSync(path.join(built, "notes", "playtest.md"), "# Notes\n");
  writeFileSync(path.join(built, "notes.txt"), "todo\n");
  writeFileSync(path.join(built, "specs", "gdd.txt"), "custom design\n");
  expect(await webBuildFresh(built, { folder: path.join(built, "dist") })).toBe(true);

  // Editing an actual source file or nested runtime text asset marks the build stale.
  writeFileSync(path.join(built, "src", "main.js"), "console.log(2)\n");
  expect(await webBuildFresh(built, { folder: path.join(built, "dist") })).toBe(false);
});

test("project.changed reports .ohmygame/media/ and game files without reloading preview, and works without a preview", async () => {
  await client().run("preview", {});
  await client().run("project_assets", {});
  const projectEvents: ProjectChangedEvent[] = [];
  const previewEvents: PreviewChangedEvent[] = [];
  const controller = new AbortController();
  const listening = (async () => {
    try {
      for await (const event of client().events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) {
        if (event.type === "project.changed") projectEvents.push(event.data as ProjectChangedEvent);
        else if (event.type === "preview.changed") previewEvents.push(event.data as PreviewChangedEvent);
      }
    } catch {
      // Aborted.
    }
  })();
  // macOS replays setup writes to a new watcher; discard those first.
  await delay(600);
  projectEvents.length = 0;
  previewEvents.length = 0;

  // Internal engine folders outside .ohmygame/media/ stay quiet.
  mkdirSync(path.join(game, ".ohmygame", "playtest"), { recursive: true });
  mkdirSync(path.join(game, ".ohmygame", "chats", "c1", "files"), { recursive: true });
  writeFileSync(path.join(game, ".ohmygame", "playtest", "1.png"), "x");
  writeFileSync(path.join(game, ".ohmygame", "chats", "c1", "files", "ref.png"), "x");
  await delay(500);
  expect(projectEvents).toEqual([]);
  expect(previewEvents).toEqual([]);

  // Media imported into .ohmygame/media/ emits project.changed so Assets refreshes live without reloading the game preview.
  mkdirSync(path.join(game, ".ohmygame", "media", "imported"), { recursive: true });
  writeFileSync(path.join(game, ".ohmygame", "media", "imported", "hero.png"), "png");
  for (let tries = 0; tries < 300 && !projectEvents.some((e) => e.files.includes(".ohmygame/media/imported/hero.png")); tries++) await delay(10);
  await delay(500);
  expect(projectEvents.flatMap((e) => e.files)).toContain(".ohmygame/media/imported/hero.png");
  expect(previewEvents).toEqual([]);

  // A project with no preview open still emits project.changed after project_assets starts watching it.
  const noPreview = path.join(home, "assets-only");
  await client(home).run("project_new", { folder: "assets-only", kind: "assets" });
  await client(noPreview).run("project_assets", {});
  await delay(600);
  projectEvents.length = 0;
  mkdirSync(path.join(noPreview, "sprites"), { recursive: true });
  writeFileSync(path.join(noPreview, "sprites", "coin.png"), "png");
  for (let tries = 0; tries < 300 && !projectEvents.some((e) => e.project === noPreview && e.files.includes("sprites/coin.png")); tries++) await delay(10);
  expect(projectEvents.filter((e) => e.project === noPreview).flatMap((e) => e.files)).toContain("sprites/coin.png");

  // Burst writes exceeding the 20-file cap set `truncated: true` so open Markdown docs still refresh.
  projectEvents.length = 0;
  mkdirSync(path.join(noPreview, "burst"), { recursive: true });
  for (let i = 0; i < 25; i++) writeFileSync(path.join(noPreview, "burst", `f-${String(i).padStart(2, "0")}.txt`), `v${i}`);
  for (let tries = 0; tries < 300 && !projectEvents.some((e) => e.project === noPreview && e.truncated); tries++) await delay(10);
  const burstEvent = projectEvents.find((e) => e.project === noPreview && e.truncated);
  expect(burstEvent).toBeDefined();
  expect(burstEvent!.files).toHaveLength(20);
  expect(burstEvent!.truncated).toBe(true);

  controller.abort();
  await listening;
});

test("shared watcher deduplicates recursive fs.watch across ProjectWatch, CanvasWatch, and Previews and releases on idle", async () => {
  let openCount = 0;
  let closeCount = 0;
  const registry = new RootWatchRegistry((root, listener) => {
    openCount += 1;
    const watcher = watch(root, { recursive: true }, listener);
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      closeCount += 1;
      close();
    };
    return watcher;
  });

  const projectEvents: ProjectChangedEvent[] = [];
  const previewEvents: { root: string; files: string[] }[] = [];
  const projectWatch = new ProjectWatch((event) => projectEvents.push(event), () => {}, { registry, idleMs: 0 });
  const canvasWatch = new CanvasWatch(() => {}, () => {}, { registry, idleMs: 0 });
  const previews = new Previews(() => {}, undefined, (root, files) => previewEvents.push({ root, files }), undefined, { registry, watchIdleMs: 0 });

  try {
    await previews.open(game);
    expect(openCount).toBe(1);
    expect(registry.size).toBe(1);
    expect(registry.subscribers(game)).toBe(1);

    // Additional subscribers on the exact same project root reuse the single recursive OS watcher.
    projectWatch.watch(game);
    canvasWatch.watch(game);
    expect(openCount).toBe(1);
    expect(registry.size).toBe(1);
    expect(registry.subscribers(game)).toBe(3);

    // macOS replays setup writes to a new watcher; discard those first.
    await delay(600);
    projectEvents.length = 0;
    previewEvents.length = 0;

    // A game file edit fires both project.changed and preview.changed through the single shared watcher.
    writeFileSync(path.join(game, "src", "main.js"), "console.log(99)");
    for (let tries = 0; tries < 300 && (!projectEvents.some((e) => e.files.includes("src/main.js")) || !previewEvents.some((e) => e.files.includes("src/main.js"))); tries++) {
      await delay(10);
    }
    expect(projectEvents.flatMap((e) => e.files)).toContain("src/main.js");
    expect(previewEvents.flatMap((e) => e.files)).toContain("src/main.js");

    // Releasing two subscribers keeps the shared watcher alive for the remaining subscriber.
    await previews.close(game);
    canvasWatch.release(game);
    expect(registry.size).toBe(1);
    expect(registry.subscribers(game)).toBe(1);
    expect(closeCount).toBe(0);

    // Releasing the last subscriber immediately closes the underlying OS watcher.
    projectWatch.forget(game);
    expect(registry.size).toBe(0);
    expect(registry.subscribers(game)).toBe(0);
    expect(closeCount).toBe(1);
  } finally {
    await previews.closeAll();
    canvasWatch.close();
    projectWatch.close();
  }

  // Idle release: when ProjectWatch, CanvasWatch, and Previews all go idle, the shared OS watcher closes automatically,
  // while the preview HTTP server stays reachable and re-acquires the watcher on the next request.
  const idleProjectWatch = new ProjectWatch(() => {}, () => {}, { registry, idleMs: 120 });
  const idleCanvasWatch = new CanvasWatch(() => {}, () => {}, { registry, idleMs: 120 });
  const idlePreviews = new Previews(() => {}, undefined, () => {}, undefined, { registry, watchIdleMs: 120 });
  try {
    const opened = await idlePreviews.open(game);
    idleProjectWatch.watch(game);
    idleCanvasWatch.watch(game);
    expect(openCount).toBe(2);
    expect(registry.size).toBe(1);
    expect(registry.subscribers(game)).toBe(3);

    for (let tries = 0; tries < 150 && registry.size > 0; tries++) await delay(20);
    expect(registry.size).toBe(0);
    expect(registry.subscribers(game)).toBe(0);
    expect(closeCount).toBe(2);

    // Visiting the preview re-attaches the watcher on demand.
    const res = await fetch(opened.url);
    expect(res.status).toBe(200);
    expect(registry.size).toBe(1);
    expect(registry.subscribers(game)).toBe(1);
    expect(openCount).toBe(3);
  } finally {
    await idlePreviews.closeAll();
    idleCanvasWatch.close();
    idleProjectWatch.close();
  }
  expect(registry.size).toBe(0);
  expect(closeCount).toBe(3);
});

test("chunked /v1/uploads streams chunks directly to disk, integrates with file_new, and cleans up on abort, overflow, and idle TTL", async () => {
  const authHeaders = { authorization: `Bearer ${engine.token}` };

  // Unauthenticated chunked start is rejected.
  expect((await fetch(`${engine.url}/v1/uploads?name=unauth.webm`, { method: "POST" })).status).toBe(401);

  // Start -> sequential PATCH appends -> finish -> consume via file_new.
  const startedRes = await fetch(`${engine.url}/v1/uploads?name=recording-test.webm`, { method: "POST", headers: authHeaders });
  expect(startedRes.status).toBe(200);
  const started = (await startedRes.json()) as { ok: boolean; id: string; bytes: number };
  expect(started).toMatchObject({ ok: true, id: expect.any(String), bytes: 0 });

  for (const [chunk, total] of [
    ["chunk-one-", 10],
    ["chunk-two-", 20],
    ["chunk-three", 31],
  ] as const) {
    const appendedRes = await fetch(`${engine.url}/v1/uploads/${started.id}`, { method: "PATCH", headers: authHeaders, body: chunk });
    expect(appendedRes.status).toBe(200);
    expect(await appendedRes.json()).toEqual({ ok: true, id: started.id, bytes: total });
  }

  const finishedRes = await fetch(`${engine.url}/v1/uploads/${started.id}/finish`, { method: "POST", headers: authHeaders });
  expect(finishedRes.status).toBe(200);
  const finished = (await finishedRes.json()) as { ok: boolean; path: string; bytes: number };
  expect(finished).toMatchObject({ ok: true, bytes: 31 });
  expect(finished.path.endsWith(".webm")).toBe(true);
  expect(readFileSync(finished.path, "utf8")).toBe("chunk-one-chunk-two-chunk-three");

  // Once finalized, the session id cannot be appended to or finished again.
  expect((await fetch(`${engine.url}/v1/uploads/${started.id}`, { method: "PATCH", headers: authHeaders, body: "late" })).status).toBe(404);
  expect((await fetch(`${engine.url}/v1/uploads/${started.id}/finish`, { method: "POST", headers: authHeaders })).status).toBe(404);

  // Consuming via file_new copies the recording into the project and removes the temp upload file.
  const saved = (await client().run("file_new", { path: ".ohmygame/media/recordings/recording-test.webm", from: finished.path, free: true })).data as { path: string };
  expect(saved.path).toBe(".ohmygame/media/recordings/recording-test.webm");
  expect(readFileSync(path.join(game, saved.path), "utf8")).toBe("chunk-one-chunk-two-chunk-three");
  expect(existsSync(finished.path)).toBe(false);

  // DELETE aborts an active upload, removes its partial file from disk, and is idempotent.
  const abortedStart = (await (await fetch(`${engine.url}/v1/uploads?name=aborted.webm`, { method: "POST", headers: authHeaders })).json()) as { id: string };
  expect((await fetch(`${engine.url}/v1/uploads/${abortedStart.id}`, { method: "PATCH", headers: authHeaders, body: "partial" })).status).toBe(200);
  const partialFile = path.join(home, UPLOADS, `${abortedStart.id}.webm`);
  expect(existsSync(partialFile)).toBe(true);
  const abortRes = await fetch(`${engine.url}/v1/uploads/${abortedStart.id}`, { method: "DELETE", headers: authHeaders });
  expect(abortRes.status).toBe(200);
  expect(await abortRes.json()).toEqual({ ok: true, deleted: true });
  expect(existsSync(partialFile)).toBe(false);
  expect(await (await fetch(`${engine.url}/v1/uploads/${abortedStart.id}`, { method: "DELETE", headers: authHeaders })).json()).toEqual({ ok: true, deleted: false });

  // Backwards-compatible single-shot PUT /v1/uploads still works identically.
  const singleRes = await fetch(`${engine.url}/v1/uploads?name=clip.mp4`, { method: "PUT", headers: authHeaders, body: "single-shot" });
  expect(singleRes.status).toBe(200);
  const single = (await singleRes.json()) as { ok: boolean; path: string; bytes: number };
  expect(single).toMatchObject({ ok: true, bytes: 11 });
  expect(readFileSync(single.path, "utf8")).toBe("single-shot");
  rmSync(single.path, { force: true });

  // Dedicated server with tight size limit and idle TTL verifies overflow and idle expiration cleanup.
  const uploadHome = path.join(home, "upload-limits");
  mkdirSync(uploadHome, { recursive: true });
  const events = new EventLog();
  const limitServer = createEngineServer({
    catalog: new EntryCatalog("0.0.0-test"),
    jobs: new Jobs(events),
    events,
    token: "limit-token",
    home: uploadHome,
    maxUploadBytes: 10,
    uploadIdleMs: 120,
  });
  await new Promise<void>((resolve) => limitServer.listen(0, "127.0.0.1", () => resolve()));
  try {
    const { port } = limitServer.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const limitHeaders = { authorization: "Bearer limit-token" };

    // Cumulative size overflow drops the session and deletes the partial temp file.
    const over = (await (await fetch(`${base}/v1/uploads?name=over.webm`, { method: "POST", headers: limitHeaders })).json()) as { id: string };
    expect((await fetch(`${base}/v1/uploads/${over.id}`, { method: "PATCH", headers: limitHeaders, body: "123456" })).status).toBe(200);
    expect((await fetch(`${base}/v1/uploads/${over.id}`, { method: "PATCH", headers: limitHeaders, body: "123456" })).status).toBe(400);
    expect(existsSync(path.join(uploadHome, UPLOADS, `${over.id}.webm`))).toBe(false);
    expect((await fetch(`${base}/v1/uploads/${over.id}/finish`, { method: "POST", headers: limitHeaders })).status).toBe(404);

    // Idle un-finalized upload is automatically purged after uploadIdleMs.
    const idle = (await (await fetch(`${base}/v1/uploads?name=stale.webm`, { method: "POST", headers: limitHeaders })).json()) as { id: string };
    expect((await fetch(`${base}/v1/uploads/${idle.id}`, { method: "PATCH", headers: limitHeaders, body: "1234" })).status).toBe(200);
    const staleFile = path.join(uploadHome, UPLOADS, `${idle.id}.webm`);
    expect(existsSync(staleFile)).toBe(true);
    for (let tries = 0; tries < 100 && existsSync(staleFile); tries++) await delay(20);
    expect(existsSync(staleFile)).toBe(false);
    expect((await fetch(`${base}/v1/uploads/${idle.id}/finish`, { method: "POST", headers: limitHeaders })).status).toBe(404);
  } finally {
    limitServer.closeAllConnections();
    await new Promise<void>((resolve) => limitServer.close(() => resolve()));
  }
});

describe("preview, playtest, and recording hardening", () => {
  test("playwrightProxy forwards credentials and bypasses loopback, and closeBrowser force-kills hung browsers", async () => {
    expect(playwrightProxy(undefined, [])).toBeUndefined();
    expect(playwrightProxy("not a url", [])).toBeUndefined();
    expect(playwrightProxy("http://alice:p%40ss@proxy.example:8080", ["*.local", "internal.test"])).toEqual({
      server: "http://proxy.example:8080",
      username: "alice",
      password: "p@ss",
      bypass: "localhost,127.0.0.1,::1,[::1],*.local,internal.test",
    });
    expect(playwrightProxy("http://alice:p%ZZss@proxy.example:8080", [])).toEqual({
      server: "http://proxy.example:8080",
      username: "alice",
      password: "p%ZZss",
      bypass: "localhost,127.0.0.1,::1,[::1]",
    });

    const signals: (NodeJS.Signals | undefined)[] = [];
    const hung = {
      close: () => new Promise<void>(() => {}),
      process: () => ({
        kill: (signal?: NodeJS.Signals) => {
          signals.push(signal);
          return true;
        },
      }),
    };
    await closeBrowser(hung as unknown as Parameters<typeof closeBrowser>[0], 25);
    expect(signals).toEqual(["SIGKILL"]);

    // When browser.close() tears down Playwright's internal connection map before timing out,
    // closeBrowser still kills the pre-captured child process and never throws.
    let tornDown = false;
    const preCapturedSignals: (NodeJS.Signals | undefined)[] = [];
    const tearingDown = {
      close: () => {
        tornDown = true;
        return new Promise<void>(() => {});
      },
      process: () => {
        if (tornDown) throw new TypeError("Cannot read properties of undefined (reading '_object')");
        return {
          kill: (signal?: NodeJS.Signals) => {
            preCapturedSignals.push(signal);
            return true;
          },
        };
      },
      _connection: {
        toImpl: () => {
          if (tornDown) throw new TypeError("Cannot read properties of undefined (reading '_object')");
          return undefined;
        },
      },
    };
    await expect(closeBrowser(tearingDown as unknown as Parameters<typeof closeBrowser>[0], 25)).resolves.toBeUndefined();
    expect(preCapturedSignals).toEqual(["SIGKILL"]);

    // Even if process() and _connection.toImpl() always throw, closeBrowser resolves cleanly.
    const broken = {
      close: () => new Promise<void>(() => {}),
      process: () => {
        throw new TypeError("Cannot read properties of undefined (reading '_object')");
      },
      _connection: {
        toImpl: () => {
          throw new TypeError("Cannot read properties of undefined (reading '_object')");
        },
      },
    };
    await expect(closeBrowser(broken as unknown as Parameters<typeof closeBrowser>[0], 25)).resolves.toBeUndefined();
  });

  test("latestShot and listPlaytests discover .jpg, legacy .png, and multiplayer screenshots in order", async () => {
    const runs = path.join(game, ".ohmygame", "playtest");
    const legacyRun = path.join(runs, "2026-12-01T10-00-00-000Z");
    const multiRun = path.join(runs, "2026-12-02T10-00-00-000Z");
    const jpegRun = path.join(runs, "2026-12-03T10-00-00-000Z");
    mkdirSync(legacyRun, { recursive: true });
    mkdirSync(multiRun, { recursive: true });
    mkdirSync(jpegRun, { recursive: true });
    for (const file of ["1.png", "2.png", "10.png", "notes.png"]) writeFileSync(path.join(legacyRun, file), "x");
    for (const file of ["2-p2.jpg", "1-p2.png", "1-p1.png", "10-p1.jpg", "ignore.txt"]) writeFileSync(path.join(multiRun, file), "x");
    for (const file of ["1.jpg", "2.jpg", "10.jpg"]) writeFileSync(path.join(jpegRun, file), "x");

    expect(await latestShot(game)).toBe(path.join(jpegRun, "10.jpg"));
    const listed = await listPlaytests(game, 10);
    expect(listed.map((run) => run.screenshots.map((file) => path.basename(file)))).toEqual([
      ["1.jpg", "2.jpg", "10.jpg"],
      ["1-p1.png", "1-p2.png", "2-p2.jpg", "10-p1.jpg"],
      ["1.png", "2.png", "10.png"],
    ]);

    // When the latest run is a multiplayer run, latestShot picks its final multiplayer frame.
    rmSync(jpegRun, { recursive: true });
    expect(await latestShot(game)).toBe(path.join(multiRun, "10-p1.jpg"));
    rmSync(multiRun, { recursive: true });
    expect(await latestShot(game)).toBe(path.join(legacyRun, "10.png"));
  });

  test("trackPageNavigations filters navigation-cancelled net::ERR_FAILED while keeping real failures", () => {
    let mainUrl = "http://127.0.0.1/page1";
    const mainFrame = { id: "main", url: () => mainUrl };
    const childFrame = { id: "child", url: () => "http://127.0.0.1/iframe" };
    const handlers = new Map<string, ((arg: unknown) => void)[]>();
    const emit = (event: string, arg: unknown) => {
      for (const fn of handlers.get(event) ?? []) fn(arg);
    };
    const fakePage = {
      mainFrame: () => mainFrame,
      on: (event: string, fn: (arg: unknown) => void) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    const req = (nav: boolean, url = mainUrl, frame = mainFrame) =>
      ({ isNavigationRequest: () => nav, frame: () => frame, url: () => url }) as unknown as Parameters<typeof isNavCancelled>[0];
    const res = (request: Parameters<typeof isNavCancelled>[0], status: number, headers: Record<string, string> = {}) => ({
      request: () => request,
      status: () => status,
      headers: () => headers,
    });
    const isNavCancelled = trackPageNavigations(fakePage as unknown as Parameters<typeof trackPageNavigations>[0]);

    // Initial page load + subresources on page 1.
    const doc1 = req(true, "http://127.0.0.1/page1");
    emit("request", doc1);
    emit("framenavigated", mainFrame);
    const asset1 = req(false, "http://127.0.0.1/a1.png");
    const missing1 = req(false, "http://127.0.0.1/m1.png");
    emit("request", asset1);
    emit("request", missing1);

    // Same-document pushState/hash fires framenavigated without a navigation request: real failures must still report.
    mainUrl = "http://127.0.0.1/page1#section";
    emit("framenavigated", mainFrame);
    expect(isNavCancelled(missing1, "net::ERR_FAILED")).toBe(false);

    // Cross-document navigation to page 2: page 1's in-flight asset dropped before OR after commit is filtered,
    // and a same-document pushState while doc2 is still in flight must not consume the pending commit.
    const doc2 = req(true, "http://127.0.0.1/page2");
    emit("request", doc2);
    const lateAsset1 = req(false, "http://127.0.0.1/late1.png");
    emit("request", lateAsset1);
    expect(isNavCancelled(asset1, "net::ERR_FAILED")).toBe(true);
    expect(isNavCancelled(asset1, "net::ERR_ABORTED")).toBe(true);
    expect(isNavCancelled(asset1, "net::ERR_CONNECTION_REFUSED")).toBe(false);
    mainUrl = "http://127.0.0.1/page1/state";
    emit("framenavigated", mainFrame); // same-document pushState while doc2 is in flight
    emit("requestfinished", doc2); // finishing before commit must not prevent framenavigated from advancing pageLoad
    emit("framenavigated", childFrame); // iframe commit does not advance main-frame generation
    mainUrl = "http://127.0.0.1/page2#top";
    emit("framenavigated", mainFrame);
    expect(isNavCancelled(lateAsset1, "net::ERR_FAILED")).toBe(true);
    expect(isNavCancelled(lateAsset1, "net::ERR_ABORTED")).toBe(true);

    // Requests started on page 2 BEFORE a failed navigation still report after that navigation fails (rollback).
    const asset2 = req(false, "http://127.0.0.1/a2.png");
    emit("request", asset2);
    expect(isNavCancelled(asset2, "net::ERR_FAILED")).toBe(false);
    expect(isNavCancelled(asset2, "net::ERR_ABORTED")).toBe(false);
    const failedDoc = req(true, "http://127.0.0.1/unreachable");
    emit("request", failedDoc);
    expect(isNavCancelled(failedDoc, "net::ERR_FAILED")).toBe(false);
    expect(isNavCancelled(asset2, "net::ERR_FAILED")).toBe(false);
    expect(isNavCancelled(asset2, "net::ERR_ABORTED")).toBe(false);
    // After a failed navigation, a subsequent same-document framenavigated does not falsely suppress page 2 loads.
    mainUrl = "http://127.0.0.1/page2/tab";
    emit("framenavigated", mainFrame);
    const asset3 = req(false, "http://127.0.0.1/a3.png");
    emit("request", asset3);
    expect(isNavCancelled(asset3, "net::ERR_FAILED")).toBe(false);

    // Non-committing responses (204, 205, Content-Disposition: attachment) roll back so in-flight page 2 loads still report.
    const noContentDoc = req(true, "http://127.0.0.1/ping-204");
    emit("request", noContentDoc);
    emit("response", res(noContentDoc, 204));
    expect(isNavCancelled(asset2, "net::ERR_FAILED")).toBe(false);

    const resetDoc = req(true, "http://127.0.0.1/reset-205");
    emit("request", resetDoc);
    emit("response", res(resetDoc, 205));
    expect(isNavCancelled(asset2, "net::ERR_FAILED")).toBe(false);

    const downloadDoc = req(true, "http://127.0.0.1/export.zip");
    emit("request", downloadDoc);
    emit("response", res(downloadDoc, 200, { "content-disposition": 'attachment; filename="export.zip"' }));
    expect(isNavCancelled(asset2, "net::ERR_FAILED")).toBe(false);

    // Superseded navigation: docA cancelled by docB is ignored and does not prevent docB from committing.
    const docA = req(true, "http://127.0.0.1/pageA");
    emit("request", docA);
    const docB = req(true, "http://127.0.0.1/pageB");
    emit("request", docB);
    const betweenAB = req(false, "http://127.0.0.1/between.png");
    emit("request", betweenAB);
    expect(isNavCancelled(docA, "net::ERR_ABORTED")).toBe(true);
    mainUrl = "http://127.0.0.1/pageB";
    emit("framenavigated", mainFrame);
    expect(isNavCancelled(betweenAB, "net::ERR_FAILED")).toBe(true);
  });

  test("checkDocs validates local Markdown links, skips code/external/placeholders, and handles CRLF", () => {
    const docsRoot = path.join(home, "docs-check");
    mkdirSync(path.join(docsRoot, "docs", "nested"), { recursive: true });
    mkdirSync(path.join(docsRoot, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(docsRoot, "docs", "my guide.md"), "# Guide\n");
    writeFileSync(path.join(docsRoot, "docs", "nested", "img.png"), "png");
    writeFileSync(path.join(docsRoot, "node_modules", "pkg", "README.md"), "[ignored](does-not-exist.md)\n");
    writeFileSync(path.join(docsRoot, "UPPER.MD"), "[valid](docs/my%20guide.md) and [missing-upper](docs/upper-missing.md)\n");
    writeFileSync(
      path.join(docsRoot, "README.md"),
      [
        "# Docs",
        "Valid: [guide](docs/my%20guide.md?v=1#top) and [space](<docs/my guide.md>) and [`code-label`](docs/my%20guide.md) and [dir](docs/) and [ref][ok] and [ref2][ok-space].",
        'HTML: <a href="docs/my%20guide.md">g</a> <img src="docs/nested/img.png" /> <source srcset="docs/nested/img.png 1x, docs/nested/img.png 2x" />',
        "External & skipped: [http](https://example.com) [mail](mailto:a@b.c) [file](file:///tmp/x) [data](data:text/plain,a) [proto](%2F%2Fexample.com/x) [hash](#top) [tmpl](docs/<slug>.md).",
        "[Note]: Run omg play",
        "Inline code skipped: `[bad](missing-inline.md)` and ``[bad2](missing-double.md)``.",
        "```md",
        "[fenced](missing-fence.md)",
        "```",
        "~~~md",
        "[tilde](missing-tilde.md)",
        "~~~",
        "Broken inline: [gone](docs/nope.md) and [bad-space](<docs/missing file.md>) and [not-dir](docs/my%20guide.md/) and [bad-pct](docs/%ZZ.md) and [escape](../../etc/hosts) and [escape-real](../secret.txt).",
        'Broken HTML: <img src="docs/missing.png" />',
        "",
        "[ok]: docs/my%20guide.md",
        '[ok-space]: <docs/my guide.md> "Guide"',
        "[badref]: docs/missing-ref.md",
        "[badref-space]: <docs/missing file.md>",
      ].join("\r\n"),
    );

    const expected = [
      "README.md:13: missing target docs/nope.md",
      "README.md:13: missing target docs/missing file.md",
      "README.md:13: missing target docs/my%20guide.md/",
      "README.md:13: invalid percent-encoding in docs/%ZZ.md",
      "README.md:13: target escapes repository root ../../etc/hosts",
      "README.md:13: target escapes repository root ../secret.txt",
      "README.md:14: missing target docs/missing.png",
      "README.md:18: missing target docs/missing-ref.md",
      "README.md:19: missing target docs/missing file.md",
      "UPPER.MD:1: missing target docs/upper-missing.md",
    ];
    expect(checkDocs(docsRoot)).toEqual(expected);

    // Git-tracked mode (`git ls-files -z`) also checks uppercase `.MD` files consistently.
    execFileSync("git", ["init", "-q"], { cwd: docsRoot });
    execFileSync("git", ["add", "README.md", "UPPER.MD", "docs"], { cwd: docsRoot });
    expect(checkDocs(docsRoot)).toEqual(expected);
  });

  test("play aborts immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      play({
        url: "http://localhost:1/",
        root: game,
        steps: [],
        width: 320,
        height: 240,
        settleMs: 0,
        signal: controller.signal,
        progress: () => {},
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  test("ensurePlayable single-flights concurrent builds and Previews.open canonicalizes symlinked folders", async () => {
    const built = path.join(home, "single-flight-game");
    mkdirSync(built, { recursive: true });
    writeFileSync(path.join(built, "ohmygame.json"), "{}");
    writeFileSync(path.join(built, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
    writeFileSync(
      path.join(built, "build.mjs"),
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
await new Promise((resolve) => setTimeout(resolve, 250));
appendFileSync("builds.log", "1\\n");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<h1>single</h1>");
`,
    );
    const [a, b] = await Promise.all([client(built).run("preview", {}), client(built).run("preview", {})]);
    expect((a.data as { url: string }).url).toBe((b.data as { url: string }).url);
    expect(readFileSync(path.join(built, "builds.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(await (await fetch((a.data as { url: string }).url)).text()).toContain("<h1>single</h1>");

    // Previews.open canonicalizes symlinked build folders so serveFile's root containment check passes.
    const realTarget = path.join(home, "real-dist");
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(path.join(realTarget, "index.html"), "<h1>symlinked</h1>");
    const linkFolder = path.join(home, "link-dist");
    if (linkIfAllowed(realTarget, linkFolder)) {
      const previews = new Previews();
      try {
        const opened = await previews.open(game, linkFolder);
        expect(await (await fetch(opened.url)).text()).toContain("<h1>symlinked</h1>");
      } finally {
        await previews.closeAll();
      }
    }
  }, 30_000);

  test("preview builds that write root outputs, delete build outputs, skip unchanged outputs, or fail after writing never loop", async () => {
    // 1. A build that writes dist/index.html AND a newer root index.html (plus deletes a pre-existing build artifact
    //    and creates/deletes a transient temp file) must stay fresh and must not self-trigger preview.changed —
    //    while later real edits to src/, index.html, or recreating the deleted file still reload once.
    const mirror = path.join(home, "mirror-output-game");
    mkdirSync(path.join(mirror, "src"), { recursive: true });
    writeFileSync(path.join(mirror, "ohmygame.json"), "{}");
    writeFileSync(path.join(mirror, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
    writeFileSync(path.join(mirror, "src", "main.js"), "export const version = 'v1';\n");
    writeFileSync(path.join(mirror, "src", "removable.js"), "export const temp = true;\n");
    writeFileSync(path.join(mirror, "stale-artifact.js"), "// removed by build\n");
    writeFileSync(
      path.join(mirror, "build.mjs"),
      `import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
appendFileSync("builds.log", "1\\n");
const src = readFileSync("src/main.js", "utf8");
if (src.includes("BROKEN")) {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/index.html", "<h1>partial-broken-output</h1>");
  writeFileSync("generated-before-fail.js", "// partial output " + Date.now() + "\\n");
  process.exit(1);
}
rmSync("stale-artifact.js", { force: true });
writeFileSync("transient-stage.js", "tmp");
rmSync("transient-stage.js", { force: true });
mkdirSync("dist", { recursive: true });
const html = "<h1>" + src.trim() + "</h1>";
writeFileSync("dist/index.html", html);
await new Promise((resolve) => setTimeout(resolve, 40));
writeFileSync("index.html", html);
`,
    );

    const events: PreviewChangedEvent[] = [];
    const controller = new AbortController();
    const listening = (async () => {
      try {
        for await (const event of client().events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) {
          if (event.type === "preview.changed") events.push(event.data as PreviewChangedEvent);
        }
      } catch {
        // Aborted.
      }
    })();

    const countBuilds = (dir: string) => readFileSync(path.join(dir, "builds.log"), "utf8").trim().split("\n").length;

    try {
      const first = (await client(mirror).run("preview", {})).data as { url: string };
      expect(countBuilds(mirror)).toBe(1);
      expect(await (await fetch(first.url)).text()).toContain("version = 'v1'");
      // Even though root index.html has a strictly newer mtime than dist/index.html, the build is fresh.
      expect(await webBuildFresh(mirror, { folder: path.join(mirror, "dist") })).toBe(true);
      // Let macOS FSEvents drain any pre-watcher setup replay, verifying build-written/deleted outputs never appear.
      await delay(750);
      const initialFiles = events.filter((event) => event.project === mirror).flatMap((event) => event.files);
      expect(initialFiles).not.toContain("index.html");
      expect(initialFiles).not.toContain("stale-artifact.js");
      expect(initialFiles).not.toContain("transient-stage.js");

      // Calling preview again (e.g. Reload / onResync / omg play) must not rebuild.
      await client(mirror).run("preview", {});
      expect(countBuilds(mirror)).toBe(1);

      // A genuine source edit triggers preview.changed once; rebuilding serves v2 and settles completely silently
      // (including root index.html, deleted pre-existing artifact, and transient stage file).
      events.length = 0;
      writeFileSync(path.join(mirror, "stale-artifact.js"), "// recreated to verify build deletion suppression\n");
      writeFileSync(path.join(mirror, "src", "main.js"), "export const version = 'v2-updated';\n");
      for (let tries = 0; tries < 300 && !events.some((event) => event.project === mirror && event.files.includes("src/main.js")); tries++) await delay(10);
      expect(events.filter((event) => event.project === mirror).flatMap((event) => event.files)).toContain("src/main.js");
      expect(events.filter((event) => event.project === mirror).flatMap((event) => event.files)).toContain("stale-artifact.js");

      events.length = 0;
      const second = (await client(mirror).run("preview", {})).data as { url: string };
      expect(countBuilds(mirror)).toBe(2);
      expect(await (await fetch(second.url)).text()).toContain("version = 'v2-updated'");
      await delay(750);
      expect(events.filter((event) => event.project === mirror)).toEqual([]);

      // Deleting a real source file inside the post-build transient window must still fire preview.changed.
      events.length = 0;
      rmSync(path.join(mirror, "src", "removable.js"));
      for (let tries = 0; tries < 300 && !events.some((event) => event.project === mirror && event.files.includes("src/removable.js")); tries++) await delay(10);
      expect(events.filter((event) => event.project === mirror).flatMap((event) => event.files)).toContain("src/removable.js");

      // Replacing root index.html with an identical-size, preserved-mtime file (e.g. `mv`) still fires preview.changed.
      events.length = 0;
      const origIndex = path.join(mirror, "index.html");
      const origStat = statSync(origIndex);
      const replacement = path.join(mirror, ".tmp-replace.html");
      writeFileSync(replacement, "X".repeat(origStat.size));
      utimesSync(replacement, origStat.atime, origStat.mtime);
      renameSync(replacement, origIndex);
      for (let tries = 0; tries < 300 && !events.some((event) => event.project === mirror && event.files.includes("index.html")); tries++) await delay(10);
      expect(events.filter((event) => event.project === mirror).flatMap((event) => event.files)).toContain("index.html");
      expect(await webBuildFresh(mirror, { folder: path.join(mirror, "dist") })).toBe(false);

      // A failing build that wrote a partial dist/index.html and a source-level file before exiting must neither
      // self-trigger preview.changed nor allow the partial output to pass webBuildFresh.
      events.length = 0;
      writeFileSync(path.join(mirror, "src", "main.js"), "export const version = 'BROKEN';\n");
      for (let tries = 0; tries < 300 && !events.some((event) => event.project === mirror && event.files.includes("src/main.js")); tries++) await delay(10);
      events.length = 0;
      await expect(client(mirror).run("preview", {})).rejects.toThrow();
      expect(countBuilds(mirror)).toBe(3);
      expect(await webBuildFresh(mirror, { folder: path.join(mirror, "dist") })).toBe(false);
      await delay(750);
      expect(events.filter((event) => event.project === mirror)).toEqual([]);

      // 2. An idempotent build that skips rewriting dist/index.html when bytes are unchanged must not stay stale.
      const idempotent = path.join(home, "idempotent-build-game");
      mkdirSync(path.join(idempotent, "tests"), { recursive: true });
      writeFileSync(path.join(idempotent, "ohmygame.json"), "{}");
      writeFileSync(path.join(idempotent, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
      writeFileSync(path.join(idempotent, "tests", "check.js"), "export const ok = 1;\n");
      writeFileSync(
        path.join(idempotent, "build.mjs"),
        `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync("builds.log", "1\\n");
mkdirSync("dist", { recursive: true });
const html = "<h1>stable-output</h1>";
if (!existsSync("dist/index.html") || readFileSync("dist/index.html", "utf8") !== html) {
  writeFileSync("dist/index.html", html);
}
if (!existsSync("index.html") || readFileSync("index.html", "utf8") !== html) {
  await new Promise((resolve) => setTimeout(resolve, 30));
  writeFileSync("index.html", html);
}
`,
      );
      await client(idempotent).run("preview", {});
      expect(countBuilds(idempotent)).toBe(1);
      // Edit a non-bundled file so dist/index.html stays untouched on the next build.
      await delay(30);
      writeFileSync(path.join(idempotent, "tests", "check.js"), "export const ok = 222;\n");
      expect(await webBuildFresh(idempotent, { folder: path.join(idempotent, "dist") })).toBe(false);
      await client(idempotent).run("preview", {});
      expect(countBuilds(idempotent)).toBe(2);
      // Even though dist/index.html kept its original older mtime, the project is now fresh until another file changes.
      expect(await webBuildFresh(idempotent, { folder: path.join(idempotent, "dist") })).toBe(true);
      await client(idempotent).run("preview", {});
      expect(countBuilds(idempotent)).toBe(2);

      // 3. A custom plugin web buildFolder outside dist/build/out is excluded from Previews.#watch while real source edits still fire.
      const customRoot = path.join(home, "custom-build-folder-game");
      const customOut = path.join(customRoot, "web-export");
      mkdirSync(customOut, { recursive: true });
      mkdirSync(path.join(customRoot, "src"), { recursive: true });
      writeFileSync(path.join(customOut, "index.html"), "<h1>plugin-out</h1>");
      const customEvents: { root: string; files: string[] }[] = [];
      const customPreviews = new Previews(() => {}, undefined, (root, files) => customEvents.push({ root, files }));
      try {
        await customPreviews.open(customRoot, customOut, { bridge: false, buildFolder: customOut });
        await delay(600);
        customEvents.length = 0;
        writeFileSync(path.join(customOut, "bundle.js"), "console.log(1);\n");
        await delay(650);
        expect(customEvents).toEqual([]);
        // Positive control: a real source write outside customOut still emits through the same watcher.
        writeFileSync(path.join(customRoot, "src", "main.js"), "console.log(2);\n");
        for (let tries = 0; tries < 300 && !customEvents.some((event) => event.files.includes("src/main.js")); tries++) await delay(10);
        expect(customEvents.flatMap((event) => event.files)).toContain("src/main.js");
      } finally {
        await customPreviews.closeAll();
      }
    } finally {
      controller.abort();
      await listening;
    }
  }, 30_000);

  test("preview bridge reports record-failed on captureStream error and records late AudioContexts and HTMLAudioElement", async () => {
    writeFileSync(path.join(game, "tone.wav"), makeSineWav(520, 2.0));
    writeFileSync(
      path.join(game, "index.html"),
      `<!doctype html><canvas id="c" width="160" height="120"></canvas>
<script>
  const c = document.getElementById("c");
  const ctx = c.getContext("2d");
  let tick = 0;
  setInterval(() => { ctx.fillStyle = tick++ % 2 ? "#4af" : "#f84"; ctx.fillRect(0, 0, 160, 120); }, 30);
  window.startLateAudio = () => {
    const a1 = new AudioContext();
    const osc1 = a1.createOscillator();
    const g1 = a1.createGain();
    g1.gain.value = 0.35;
    osc1.connect(g1);
    g1.connect(a1.destination);
    osc1.start();
    const a2 = new AudioContext();
    const osc2 = a2.createOscillator();
    const g2 = a2.createGain();
    g2.gain.value = 0.2;
    osc2.connect(g2);
    g2.connect(a2.destination);
    osc2.start();
    return () => { osc1.stop(); osc2.stop(); a1.close(); a2.close(); };
  };
  window.startHtmlAudio = () => {
    const el = new Audio("/tone.wav");
    el.loop = true;
    window.__bgm = el;
    return el.play();
  };
</script>`,
    );
    const preview = (await client().run("preview", {})).data as { url: string };
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.addInitScript(`
        window.__messages = [];
        window.__chunks = [];
        window.__nextAudioContextMode = null;
        // Keeps the recorder the bridge makes, so the test can ask it for the data it has so far.
        window.MediaRecorder = class extends window.MediaRecorder {
          constructor(...args) {
            super(...args);
            window.__recorder = this;
          }
        };
        const NativeAudioContext = window.AudioContext;
        if (NativeAudioContext) {
          window.AudioContext = class extends NativeAudioContext {
            constructor(...args) {
              super(...args);
              const mode = window.__nextAudioContextMode;
              if (mode) {
                window.__nextAudioContextMode = null;
                let ready = false;
                Object.defineProperty(this, "state", {
                  configurable: true,
                  get: () => (ready ? "running" : "suspended"),
                });
                const rawResume = super.resume.bind(this);
                this.resume =
                  mode === "blocked"
                    ? () => new Promise(() => {})
                    : async () => {
                        await new Promise((resolve) => setTimeout(resolve, 25));
                        await rawResume();
                        ready = true;
                      };
              }
            }
          };
        }
        window.__omgHost = {
          post(msg) {
            if (msg.ohmygame === "record-data" && msg.data instanceof Blob) window.__chunks.push(msg.data);
            window.__messages.push({ type: msg.ohmygame, reason: msg.reason, size: msg.data?.size ?? 0 });
          },
        };
      `);
      const decodeRecordedPeak = () =>
        page.evaluate<number>(`(async () => {
          const blob = new Blob(window.__chunks);
          const ab = await blob.arrayBuffer();
          const ac = new AudioContext();
          try {
            const decoded = await ac.decodeAudioData(ab.slice(0));
            const ch = decoded.getChannelData(0);
            let peak = 0;
            for (let i = 0; i < ch.length; i++) {
              const abs = Math.abs(ch[i]);
              if (abs > peak) peak = abs;
            }
            return peak;
          } finally {
            await ac.close();
          }
        })()`);
      await page.goto(preview.url, { waitUntil: "load" });
      // Video-only recording when autoplay keeps the mixer AudioContext permanently suspended: records cleanly without stalling.
      await page.evaluate(`window.__nextAudioContextMode = "blocked"`);
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
      // A browser's first recorder can take over a second to give data: ask it until it does, or the recording is empty.
      await page.waitForFunction(`(window.__recorder.requestData(), window.__messages.some((m) => m.type === "record-data" && m.size > 0))`);
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-stopped")`);
      const videoOnly = await page.evaluate<{ type: string; size: number }[]>(`window.__messages`);
      expect(videoOnly.some((m) => m.type === "record-data" && m.size > 0)).toBe(true);
      expect(videoOnly.some((m) => m.type === "record-failed")).toBe(false);

      // Zero AudioContexts before start, with a fresh mixer AudioContext starting momentarily "suspended" (as on Windows)
      // until resume() resolves asynchronously, then late AudioContexts created AFTER recording starts (0 -> 2): audio is still captured.
      await page.evaluate(`(() => { window.__messages.length = 0; window.__chunks.length = 0; window.__nextAudioContextMode = "delayed"; })()`);
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
      await page.evaluate(`window.__stopLate = window.startLateAudio()`);
      // A machine's first recording with sound can take over 450 ms before encoded audio reaches the muxer: wait until
      // the recorded chunks decode with audible signal (container-agnostic across MP4 and WebM fallbacks).
      await vi.waitFor(
        async () => {
          expect(await page.evaluate<number>("window.__chunks.length")).toBeGreaterThan(0);
          expect(await decodeRecordedPeak()).toBeGreaterThan(0.1);
        },
        { timeout: 15_000, interval: 100 },
      );
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-stopped")`);
      await page.evaluate(`window.__stopLate && window.__stopLate()`);
      const lateMessages = await page.evaluate<{ type: string; size: number }[]>(`window.__messages`);
      expect(lateMessages.some((m) => m.type === "record-data" && m.size > 0)).toBe(true);
      expect(lateMessages.some((m) => m.type === "record-failed")).toBe(false);
      expect(await decodeRecordedPeak()).toBeGreaterThan(0.1);

      // Detached HTMLAudioElement (`new Audio("/tone.wav")`) already playing before start is captured and keeps playing after stop.
      await page.evaluate(`(() => { window.__messages.length = 0; window.__chunks.length = 0; return window.startHtmlAudio(); })()`);
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
      await page.waitForTimeout(450);
      await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`);
      await page.waitForFunction(`window.__messages.some((m) => m.type === "record-stopped")`);
      expect(await decodeRecordedPeak()).toBeGreaterThan(0.1);
      expect(await page.evaluate(`!window.__bgm.paused`)).toBe(true);
      await page.evaluate(`window.__bgm.pause()`);

      // A captureStream failure emits record-failed cleanly instead of throwing uncaught.
      await page.evaluate(`(() => {
        window.__messages.length = 0;
        const canvas = document.getElementById("c");
        canvas.captureStream = () => {
          throw new DOMException("tainted", "SecurityError");
        };
        dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }));
      })()`);
      const failed = await page.evaluate<{ type: string; reason?: string }[]>(`window.__messages`);
      expect(failed).toContainEqual(expect.objectContaining({ type: "record-failed", reason: "tainted" }));
    } finally {
      await closeBrowser(browser);
    }
  }, 60_000);

  test("omg play verifies expect assertions and rejects external preview URLs", async () => {
    const qaGame = path.join(home, "qa-assert-game");
    await client(home).run("project_new", { folder: "qa-assert-game" });
    writeFileSync(
      path.join(qaGame, "index.html"),
      '<!doctype html><title>QA</title><button id="start" onclick="document.getElementById(\'status\').textContent=\'Playing\'">Start</button><div id="status">Idle</div>',
    );
    const passed = await client(qaGame).run("play", {
      step: ["expect visible #start", "press Tab", "expect focused #start", "click #start", "expect text #status Playing"],
      settle: 200,
    });
    expect(passed.text).toContain("with 5 steps");
    expect((passed.data as { stoppedAt?: string }).stoppedAt).toBeUndefined();
    const failed = await client(qaGame).run("play", {
      step: ["expect text #status Wrong"],
      settle: 200,
    });
    expect((failed.data as { stoppedAt?: string }).stoppedAt).toContain('expected #status to contain "Wrong"');
    await expect(client(qaGame).run("play", { path: "https://example.com/" })).rejects.toThrow(/relative to the project preview/);
  }, 60_000);

  test("serveFile preserves custom response headers on injected HTML and rewritten manifest responses", async () => {
    const dir = path.join(home, "serve-headers");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><head><title>H</title></head><body>ok</body>");
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: "demo" }));

    const server = createServer((req, res) => {
      void serveFile(dir, req.url ?? "/", res, {
        inject: "<script>/*bridge*/</script>",
        manifest: async (text) => JSON.stringify({ ...JSON.parse(text), rewritten: true }),
        headers: { "Content-Length": "7", "x-custom-policy": "enforced", "Referrer-Policy": "no-referrer" },
        request: req,
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("x-custom-policy")).toBe("enforced");
      expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
      const htmlBody = await htmlRes.text();
      expect(htmlBody).toContain("<script>/*bridge*/</script>");
      expect(htmlRes.headers.get("content-length")).toBe(String(Buffer.byteLength(htmlBody)));

      const manifestRes = await fetch(`http://127.0.0.1:${port}/manifest.json`);
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("x-custom-policy")).toBe("enforced");
      expect(manifestRes.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await manifestRes.json()).toEqual({ name: "demo", rewritten: true });
    } finally {
      server.close();
    }
  });

  test("play detects multiplayer console errors, allows portrait 4K within pixel budget, validates path before building, and spills oversized state", async () => {
    expect(isConsoleError("error: boom")).toBe(true);
    expect(isConsoleError("player 2: error: boom")).toBe(true);
    expect(isConsoleError("player 2: warning: slow")).toBe(false);

    // 1. Invalid external path fails BEFORE running package.json build.
    const buildGuardGame = path.join(home, "build-guard-game");
    mkdirSync(buildGuardGame, { recursive: true });
    const marker = path.join(buildGuardGame, "built.marker");
    writeFileSync(path.join(buildGuardGame, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(buildGuardGame, "package.json"),
      JSON.stringify({
        name: "build-guard",
        scripts: { build: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"` },
      }),
    );
    await expect(client(buildGuardGame).run("play", { path: "https://example.com/" })).rejects.toThrow(/relative to the project preview/);
    expect(existsSync(marker)).toBe(false);

    // 2. Viewport pixel budget: 3840x3840 exceeds 4K pixel budget; tall portrait height > 2160 within budget succeeds.
    await expect(client(game).run("play", { width: 3840, height: 3840 })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("exceeds the 4K pixel budget") },
    });
    const portrait = await client(game).run("play", { width: 1080, height: 2200, settle: 50 });
    expect(portrait.text).toContain("No errors.");

    // 3. Oversized state spills to state.json while playtest_list loads it back, warning floods cannot hide console errors,
    //    and a symlinked `.ohmygame/playtest` directory escaping the project is refused.
    const bigGame = path.join(home, "big-state-game");
    mkdirSync(bigGame, { recursive: true });
    writeFileSync(path.join(bigGame, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(bigGame, "index.html"),
      `<!doctype html><title>Big</title><script>
        const params = new URLSearchParams(location.search);
        if (params.get("flood") === "1") {
          for (let i = 0; i < 55; i++) console.warn("noisy warning " + i);
          console.error("real error after flood");
        }
        if (params.get("p") === "2") console.error("p2 failed to join");
        window.__OHMYGAME_PLAYTEST__ = () => ({ blob: "x".repeat(600000) });
      </script>`,
    );
    const single = await client(bigGame).run("play", { settle: 100 });
    const singleData = single.data as { state?: { truncated?: boolean; bytes?: number; file?: string } };
    expect(singleData.state).toMatchObject({ truncated: true, file: expect.stringMatching(/state\.json$/) });
    expect(existsSync(singleData.state!.file!)).toBe(true);
    expect((JSON.parse(readFileSync(singleData.state!.file!, "utf8")) as { blob?: string }).blob?.length).toBe(600_000);
    const listed = await listPlaytests(bigGame, 1);
    expect(listed[0]?.state).toEqual(singleData.state);

    // 55 warnings followed by 1 error must evict a warning rather than dropping the error.
    const flooded = await client(bigGame).run("play", { path: "/?flood=1", settle: 100 });
    expect(flooded.text).not.toContain("No errors.");
    expect(flooded.text).toContain("error: real error after flood");

    // Multiplayer: player 2 emits console.error -> must NOT say "No errors."
    const multi = await client(bigGame).run("play", { players: 2, path: "/?p=2", settle: 100 });
    expect(multi.text).not.toContain("No errors.");
    expect(multi.text).toContain("player 2: error: p2 failed to join");

    // Symlinked `.ohmygame/playtest` escaping the project is rejected before writing or pruning.
    const escapedGame = path.join(home, "escaped-playtest-game");
    const outsidePlaytest = path.join(home, "outside-playtest");
    mkdirSync(path.join(escapedGame, ".ohmygame"), { recursive: true });
    mkdirSync(outsidePlaytest, { recursive: true });
    writeFileSync(path.join(escapedGame, "ohmygame.json"), "{}");
    writeFileSync(path.join(escapedGame, "index.html"), "<h1>hi</h1>");
    if (linkIfAllowed(outsidePlaytest, path.join(escapedGame, ".ohmygame", "playtest"))) {
      await expect(client(escapedGame).run("play", { settle: 50 })).rejects.toMatchObject({
        body: { code: "invalid_input", message: expect.stringContaining(".ohmygame/playtest") },
      });
      expect(readdirSync(outsidePlaytest)).toEqual([]);
    }
  }, 60_000);

  test("preview bridge transfers focus from a parent textarea into the game iframe even when mousedown calls preventDefault (#2079)", async () => {
    const focusGame = path.join(home, "focus-game");
    mkdirSync(focusGame, { recursive: true });
    writeFileSync(path.join(focusGame, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(focusGame, "index.html"),
      `<!doctype html><html><head><title>Focus</title></head><body style="margin:0">
        <canvas id="c" width="300" height="200" style="display:block;background:#222"></canvas>
        <input id="in" type="text" />
        <script>
          window.__keys = [];
          window.addEventListener("keydown", (e) => window.__keys.push(e.key));
          document.addEventListener("mousedown", (e) => {
            if (e.target instanceof Element && e.target.closest("input, textarea, button")) return;
            e.preventDefault();
            e.stopImmediatePropagation();
          }, true);
        </script>
      </body></html>`,
    );
    const previewUrl = (await client(focusGame).run("preview", {})).text;
    const hostServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <textarea id="chat"></textarea>
        <iframe id="game" src="${previewUrl}" width="320" height="260" sandbox="${GAME_IFRAME_SANDBOX}" referrerPolicy="origin"></iframe>
        <script>
          window.__picked = [];
          window.__webgl = [];
          window.addEventListener("message", (e) => {
            if (e.data && e.data.ohmygame === "picked") window.__picked.push(e.data.pick);
            if (e.data && (e.data.ohmygame === "webgl-lost" || e.data.ohmygame === "webgl-restored")) window.__webgl.push(e.data.ohmygame);
          });
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", () => resolve()));
    const hostPort = (hostServer.address() as { port: number }).port;
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${hostPort}/`);
      const frame = page.frameLocator("#game");
      await frame.locator("#c").waitFor();

      // Typing in the host chat textarea works; clicking the game canvas transfers focus despite mousedown.preventDefault().
      await page.locator("#chat").click();
      await page.keyboard.type("a");
      await frame.locator("#c").click();
      await page.keyboard.type("wasd ");
      expect(await page.locator("#chat").inputValue()).toBe("a");
      expect(await page.frames()[1]!.evaluate("window.__keys")).toEqual(["w", "a", "s", "d", " "]);
      expect(await page.frames()[1]!.evaluate("document.hasFocus()")).toBe(true);

      // Clicking back to chat and clicking an in-game <input> both work normally.
      await page.locator("#chat").click();
      await page.keyboard.type("b");
      expect(await page.locator("#chat").inputValue()).toBe("ab");
      await frame.locator("#in").click();
      await page.keyboard.type("hi");
      expect(await frame.locator("#in").inputValue()).toBe("hi");

      // Element picking mode must not steal focus away from the host page.
      await page.locator("#chat").click();
      await page.evaluate(`document.getElementById("game").contentWindow.postMessage({ ohmygame: "pick", active: true }, ${JSON.stringify(new URL(previewUrl).origin)})`);
      await frame.locator("#c").click();
      await page.waitForFunction("window.__picked.length === 1");
      expect(await page.evaluate("document.activeElement?.id")).toBe("chat");

      // Capture-phase WebGL context loss/restoration events forward to the host without calling preventDefault().
      const lostPrevented = await page.frames()[1]!.evaluate(`(() => {
        const event = new Event("webglcontextlost", { bubbles: false, cancelable: true });
        document.getElementById("c").dispatchEvent(event);
        return event.defaultPrevented;
      })()`);
      expect(lostPrevented).toBe(false);
      await page.waitForFunction("window.__webgl.length === 1");
      await page.frames()[1]!.evaluate(`document.getElementById("c").dispatchEvent(new Event("webglcontextrestored", { bubbles: false }))`);
      await page.waitForFunction("window.__webgl.length === 2");
      expect(await page.evaluate("window.__webgl")).toEqual(["webgl-lost", "webgl-restored"]);
    } finally {
      await closeBrowser(browser);
      await new Promise<void>((resolve) => hostServer.close(() => resolve()));
    }
  }, 60_000);

  test("live playtest session streams MJPEG frames, emits submit/prepare/thought events, releases held keys on pause/takeover, forwards human input and nudges, and archives timeline", async () => {
    const liveGame = path.join(home, "live-play");
    mkdirSync(liveGame, { recursive: true });
    writeFileSync(path.join(liveGame, "ohmygame.json"), "{}\n");
    writeFileSync(
      path.join(liveGame, "index.html"),
      `<!doctype html><html><head><title>Live Play</title><style>body{margin:0;background:#111;color:#fff;font-family:sans-serif}#go{position:fixed;left:40px;top:40px;width:120px;height:40px}</style></head>
      <body>
        <button id="go">Start</button>
        <div id="status">idle</div>
        <script>
          const state = { clicks: 0, down: [], up: [], frames: 0 };
          window.__OHMYGAME_PLAYTEST__ = () => ({ ...state });
          document.getElementById("go").addEventListener("click", () => { state.clicks++; document.getElementById("status").textContent = "clicks:" + state.clicks; });
          addEventListener("keydown", (e) => state.down.push(e.code || e.key));
          addEventListener("keyup", (e) => state.up.push(e.code || e.key));
          const tick = () => { state.frames++; requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
        </script>
      </body></html>`,
    );

    const seenEvents: EngineEvent[] = [];
    const controller = new AbortController();
    const listening = (async () => {
      try {
        for await (const event of client(liveGame).events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) {
          if (event.type === "playtest.session" || event.type === "playtest.op" || event.type === "playtest.thought") {
            seenEvents.push(event);
          }
        }
      } catch {}
    })();
    await delay(80);

    // 1. Start live session (thinkPause defaults to false).
    const started = await client(liveGame).run("playtest_start", { goal: "Verify start button and controls", settle: 150 });
    const startData = started.data as { sessionId: string; status: string; thinkPause: boolean; screenshot?: string };
    expect(startData.sessionId).toMatch(/^ps_/);
    expect(startData.status).toBe("thinking");
    expect(startData.thinkPause).toBe(false);
    expect(startData.screenshot && existsSync(startData.screenshot)).toBe(true);

    // playtest_list surfaces the active session so the Playtest panel can reattach on reload.
    const listedDuring = (await client(liveGame).run("playtest_list", {})).data as { active?: { sessionId: string; status: string } };
    expect(listedDuring.active?.sessionId).toBe(startData.sessionId);

    // 2. MJPEG stream endpoint serves real multipart JPEG frames behind engine auth.
    const streamAbort = new AbortController();
    const streamRes = await fetch(`${engine.url}/v1/play-stream?session=${encodeURIComponent(startData.sessionId)}`, {
      headers: { authorization: `Bearer ${engine.token}` },
      signal: streamAbort.signal,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("multipart/x-mixed-replace");
    const reader = streamRes.body!.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (totalBytes < 200) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalBytes += value.length;
    }
    streamAbort.abort();
    await reader.cancel().catch(() => {});
    const streamHead = Buffer.concat(chunks);
    expect(streamHead.toString("latin1")).toContain("--omgframe");
    expect(streamHead.includes(Buffer.from([0xff, 0xd8]))).toBe(true);

    // 3. Act with a live thought, clicking #go and holding KeyA (leaving KeyA held so pause must release it).
    const acted = await client(liveGame).run("playtest_act", {
      thought: "I see the Start button; clicking it and testing movement.",
      step: ["click #go", "key_down KeyA"],
    });
    const actData = acted.data as { state?: { clicks: number; down: string[]; up: string[] }; screenshot?: string };
    expect(actData.state?.clicks).toBe(1);
    expect(actData.state?.down).toContain("KeyA");
    expect(actData.screenshot && existsSync(actData.screenshot)).toBe(true);

    // 4. Pause releases KeyA via Held-Input Ledger and prevents AI acts while paused.
    await client(liveGame).run("playtest_control", { action: "pause", text: "Checking edge case" });
    const pausedObs = (await client(liveGame).run("playtest_observe", {})).data as { status: string; state?: { up: string[] } };
    expect(pausedObs.status).toBe("paused");
    expect(pausedObs.state?.up).toContain("KeyA");
    const blockedAct = (await client(liveGame).run("playtest_act", { step: ["click #go"] })).data as { stoppedAt?: string; state?: { clicks: number } };
    expect(blockedAct.stoppedAt).toContain("paused");
    expect(blockedAct.state?.clicks).toBe(1);

    // 5. Player takeover forwards direct click into the game page; handback notifies AI via nudge.
    await client(liveGame).run("playtest_control", { action: "takeover" });
    await client(liveGame).run("playtest_control", { action: "input", event: { kind: "click", x: 100 / 960, y: 60 / 640 } });
    await client(liveGame).run("playtest_control", { action: "handback", text: "Now test the right side" });
    await client(liveGame).run("playtest_control", { action: "nudge", text: "Try pressing Space next" });
    const marked = (await client(liveGame).run("playtest_control", { action: "mark", text: "Good frame" })).data as { screenshot: string };
    expect(existsSync(marked.screenshot)).toBe(true);

    // 6. Next observe drains both handback + nudge messages and sees player's manual click.
    const afterHandback = (await client(liveGame).run("playtest_observe", {})).data as { status: string; nudges: string[]; state?: { clicks: number } };
    expect(afterHandback.status).toBe("thinking");
    expect(afterHandback.state?.clicks).toBe(2);
    expect(afterHandback.nudges.join(" | ")).toContain("Now test the right side");
    expect(afterHandback.nudges.join(" | ")).toContain("Try pressing Space next");

    // 7. Toggle think-pause on and verify rAF pauses while thinking, then resumes cleanly.
    const tpOn = (await client(liveGame).run("playtest_control", { action: "think_pause", enabled: true })).data as { session: { thinkPause: boolean } };
    expect(tpOn.session.thinkPause).toBe(true);
    const f1 = ((await client(liveGame).run("playtest_observe", {})).data as { state?: { frames: number } }).state?.frames ?? 0;
    await delay(120);
    const f2 = ((await client(liveGame).run("playtest_observe", {})).data as { state?: { frames: number } }).state?.frames ?? 0;
    expect(f2 - f1).toBeLessThanOrEqual(2);
    await client(liveGame).run("playtest_control", { action: "think_pause", enabled: false });

    // 8. Stop archives report.json with timeline and clears active session.
    const stopped = (await client(liveGame).run("playtest_stop", { note: "All verified" })).data as { screenshots: string[]; timeline?: { kind: string; text: string }[] };
    expect(stopped.screenshots.length).toBeGreaterThanOrEqual(3);
    expect(stopped.timeline?.some((e) => e.kind === "thought" && e.text.includes("Start button"))).toBe(true);
    expect(stopped.timeline?.some((e) => e.kind === "mark" && e.text === "Good frame")).toBe(true);

    const listedAfter = (await client(liveGame).run("playtest_list", {})).data as { active?: unknown; playtests: { timeline?: unknown[] }[] };
    expect(listedAfter.active).toBeUndefined();
    expect(listedAfter.playtests[0]?.timeline?.length).toBeGreaterThan(0);

    // Verify SSE emitted session, op (prepare + submit), and thought events.
    for (let tries = 0; tries < 40 && !seenEvents.some((e) => e.type === "playtest.op" && (e.data as { phase?: string }).phase === "prepare"); tries++) await delay(15);
    expect(seenEvents.some((e) => e.type === "playtest.session")).toBe(true);
    expect(seenEvents.some((e) => e.type === "playtest.op" && (e.data as { phase?: string }).phase === "prepare")).toBe(true);
    expect(seenEvents.some((e) => e.type === "playtest.thought")).toBe(true);

    controller.abort();
    await listening;
  }, 60_000);

  test("live playtest dsh parity: numbered element diff, click @id, TARGET_DRIFTED guard, move_rel Pointer Lock, and until micro-loop", async () => {
    const dshGame = path.join(home, "dsh-parity");
    mkdirSync(dshGame, { recursive: true });
    writeFileSync(path.join(dshGame, "ohmygame.json"), "{}\n");
    writeFileSync(
      path.join(dshGame, "index.html"),
      `<!doctype html><html><head><title>DSH Parity</title><style>
        body{margin:0;background:#111;color:#fff;font-family:sans-serif}
        #btn{position:fixed;left:40px;top:40px;width:120px;height:40px}
        #runner{position:fixed;left:40px;top:120px;width:120px;height:40px}
        #box{position:fixed;left:220px;top:40px;width:240px;height:180px;background:#222}
      </style></head>
      <body>
        <button id="btn">Attack</button>
        <button id="runner">Dodge</button>
        <canvas id="box" width="240" height="180"></canvas>
        <script>
          const state = { attacks: 0, dodges: 0, steps: 0, relX: 0, relY: 0 };
          window.__OHMYGAME_PLAYTEST__ = () => ({ ...state });
          const btn = document.getElementById("btn");
          const runner = document.getElementById("runner");
          const box = document.getElementById("box");
          // Simulate Pointer Lock element so move_rel exercises movementX/movementY dispatch.
          Object.defineProperty(document, "pointerLockElement", { configurable: true, get: () => box });
          box.addEventListener("mousemove", (e) => { state.relX += e.movementX || 0; state.relY += e.movementY || 0; });
          btn.addEventListener("click", () => {
            state.attacks++;
            btn.textContent = "Attack " + state.attacks;
            if (state.attacks === 1) {
              const extra = document.createElement("button");
              extra.id = "loot";
              extra.textContent = "Collect";
              extra.style.cssText = "position:fixed;left:40px;top:200px;width:120px;height:40px";
              document.body.appendChild(extra);
            }
          });
          runner.addEventListener("click", () => { state.dodges++; });
          addEventListener("keydown", (e) => {
            if (e.code === "KeyD") state.steps++;
            if (e.code === "KeyM") runner.style.left = "460px";
          });
        </script>
      </body></html>`,
    );

    const started = (await client(dshGame).run("playtest_start", { settle: 120 })).data as {
      sessionId: string;
      elements: { id: number; selector: string; text: string }[];
      elementsDiff: string[];
      elementsIsDiff: boolean;
    };
    expect(started.elementsIsDiff).toBe(false);
    const attackEl = started.elements.find((e) => e.selector === "#btn");
    const runnerEl = started.elements.find((e) => e.selector === "#runner");
    expect(attackEl).toBeDefined();
    expect(runnerEl).toBeDefined();

    // 1. click @id hits #btn, triggers DOM mutation, and returns incremental element diff (+@loot, ~@#btn).
    const afterClick = (
      await client(dshGame).run("playtest_act", {
        thought: "Clicking numbered element @id.",
        step: [`click @${attackEl!.id}`],
      })
    ).data as { elementsIsDiff: boolean; elementsDiff: string[]; state?: { attacks: number } };
    expect(afterClick.state?.attacks).toBe(1);
    expect(afterClick.elementsIsDiff).toBe(true);
    expect(afterClick.elementsDiff.some((line) => line.startsWith("+@") && line.includes("#loot"))).toBe(true);
    expect(afterClick.elementsDiff.some((line) => line.startsWith(`~@${attackEl!.id}`))).toBe(true);

    // 2. move_rel dispatches Pointer Lock movementX/movementY deltas.
    const afterRel = (
      await client(dshGame).run("playtest_act", {
        thought: "Turning 3D camera with relative mouse movement.",
        step: ["move_rel 120 -60 4"],
      })
    ).data as { state?: { relX: number; relY: number } };
    expect(afterRel.state?.relX).toBe(120);
    expect(afterRel.state?.relY).toBe(-60);

    // 3. Conditional micro-loop (`until: { stateChanged: true }`) stops immediately on first state change.
    const afterUntil = (
      await client(dshGame).run("playtest_act", {
        thought: "Walking until state changes.",
        step: ["press KeyD"],
        until: { stateChanged: true, maxMs: 2500, intervalMs: 40 },
      })
    ).data as { untilMatched?: boolean; iterations?: number; state?: { steps: number } };
    expect(afterUntil.untilMatched).toBe(true);
    expect(afterUntil.iterations).toBe(1);
    expect(afterUntil.state?.steps).toBe(1);

    // 4. TARGET_DRIFTED guard catches a button that moved far from its last observed position before clicking.
    const drifted = (
      await client(dshGame).run("playtest_act", {
        thought: "Trying to click a target that drifts mid-batch.",
        step: ["press KeyM", `click @${runnerEl!.id}`],
      })
    ).data as { stoppedAt?: string; state?: { dodges: number } };
    expect(drifted.stoppedAt).toContain("TARGET_DRIFTED");
    expect(drifted.state?.dodges).toBe(0);

    // 5. STALE_SNAPSHOT catches clicking an unknown @id.
    const stale = (await client(dshGame).run("playtest_act", { step: ["click @999"] })).data as { stoppedAt?: string };
    expect(stale.stoppedAt).toContain("STALE_SNAPSHOT");

    await client(dshGame).run("playtest_stop", { note: "dsh parity verified" });
  }, 60_000);

  test("native window live playtest: windows discovery, per-app consent & instant revocation, MJPEG stream, and archival", async () => {
    const prevFake = process.env.OMG_PLAYTEST_NATIVE_FAKE;
    process.env.OMG_PLAYTEST_NATIVE_FAKE = "1";
    const nativeGame = path.join(home, "native-play");
    mkdirSync(nativeGame, { recursive: true });
    writeFileSync(path.join(nativeGame, "ohmygame.json"), "{}\n");
    try {
      // 1. Discover open native windows & OS permissions.
      const listed = (await client(nativeGame).run("playtest_windows", {})).data as {
        permissions: { available: boolean; screenRecording: boolean; accessibility: boolean };
        windows: { windowId: string; appId: string; appName: string; consent: string }[];
      };
      expect(listed.permissions).toMatchObject({ available: true, screenRecording: true, accessibility: true });
      expect(listed.windows).toContainEqual(
        expect.objectContaining({ windowId: "win-fake-godot", appId: "bundle:org.godotengine.godot", appName: "Godot", consent: "ask" }),
      );

      // 2. Starting without consent fails cleanly.
      await expect(client(nativeGame).run("playtest_start", { window: "win-fake-godot" })).rejects.toMatchObject({
        body: { code: "failed", message: expect.stringContaining("not been granted") },
      });

      // 3. Grant per-app consent and start live native window session.
      const granted = (
        await client(nativeGame).run("playtest_consent", {
          action: "allow",
          appId: "bundle:org.godotengine.godot",
          appName: "Godot",
          scope: "project",
        })
      ).data as { rule: { decision: string; scope: string } };
      expect(granted.rule).toMatchObject({ decision: "allow", scope: "project" });

      const started = (await client(nativeGame).run("playtest_start", { window: "win-fake-godot", goal: "Test Godot native window" })).data as {
        sessionId: string;
        screenshot?: string;
        session: { target: string; windowId: string; appId: string; bounds?: { width: number; height: number } };
      };
      expect(started.session).toMatchObject({ target: "window", windowId: "win-fake-godot", appId: "bundle:org.godotengine.godot" });
      expect(started.screenshot && existsSync(started.screenshot)).toBe(true);

      // 4. Native window MJPEG stream serves real JPEG frames.
      const abort = new AbortController();
      const streamRes = await fetch(`${engine.url}/v1/play-stream?session=${encodeURIComponent(started.sessionId)}`, {
        headers: { authorization: `Bearer ${engine.token}` },
        signal: abort.signal,
      });
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const { value } = await reader.read();
      abort.abort();
      await reader.cancel().catch(() => {});
      expect(Buffer.from(value ?? []).toString("latin1")).toContain("--omgframe");

      // 5. Act with click, move_rel, and leave KeyW held; revoking consent immediately terminates session & releases keys.
      const acted = (
        await client(nativeGame).run("playtest_act", {
          thought: "Testing native window click and 3D relative look.",
          step: ["click 200 180", "move_rel 80 -20 4", "key_down KeyW"],
        })
      ).data as { stoppedAt?: string; stepsExecuted: number };
      expect(acted.stoppedAt).toBeUndefined();
      expect(acted.stepsExecuted).toBe(3);

      const revoked = (
        await client(nativeGame).run("playtest_consent", {
          action: "revoke",
          appId: "bundle:org.godotengine.godot",
          scope: "always",
        })
      ).data as { removed: boolean; stopped: number };
      expect(revoked).toMatchObject({ removed: true, stopped: 1 });

      // Session is archived into playtest history and no longer active.
      const history = (await client(nativeGame).run("playtest_list", {})).data as { active?: unknown; playtests: { screenshots: string[] }[] };
      expect(history.active).toBeUndefined();
      expect(history.playtests.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevFake === undefined) delete process.env.OMG_PLAYTEST_NATIVE_FAKE;
      else process.env.OMG_PLAYTEST_NATIVE_FAKE = prevFake;
    }
  }, 30_000);
});
