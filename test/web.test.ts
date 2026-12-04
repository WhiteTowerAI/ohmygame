// The engine as a web server: the app, browser sign-in, and GET /v1/files.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";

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
  rmSync(home, { recursive: true, force: true });
  if (previousWebDir === undefined) delete process.env.OMG_WEB_DIR;
  else process.env.OMG_WEB_DIR = previousWebDir;
});

const tokenClient = (cwd?: string) => new EngineClient({ url: engine.url, token: engine.token, ...(cwd ? { cwd } : {}) });

/** Signs in like the page does and returns the cookie. */
async function signIn(): Promise<string> {
  const { data } = await tokenClient().run("web_open", { browser: false });
  const code = new URL((data as { url: string }).url).hash.slice(1);
  const response = await fetch(`${engine.url}/v1/login`, { method: "POST", body: JSON.stringify({ code }) });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!;
  expect(cookie).toMatch(/^omg_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/$/);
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
    expect((await fetch(`${engine.url}/v1/catalog`)).status).toBe(401);
  });

  test("a one-time code becomes a cookie that works once", async () => {
    const { data } = await tokenClient().run("web_open", { browser: false });
    const code = new URL((data as { url: string }).url).hash.slice(1);
    const first = await fetch(`${engine.url}/v1/login`, { method: "POST", body: JSON.stringify({ code }) });
    expect(first.status).toBe(200);
    const again = await fetch(`${engine.url}/v1/login`, { method: "POST", body: JSON.stringify({ code }) });
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: { message: string } }).error.message).toContain("omg open");
  });

  test("the cookie reads freely, changes only with the web header, and never from another origin", async () => {
    const cookie = await signIn();
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie } })).status).toBe(200);
    const call = (headers: Record<string, string>) => fetch(`${engine.url}/v1/call/project_list`, { method: "POST", headers: { cookie, ...headers }, body: "{}" });
    expect((await call({})).status).toBe(401);
    expect((await call({ "x-omg-web": "1" })).status).toBe(200);
    // A game preview on another local port is the same site, but not the same origin.
    expect((await call({ "x-omg-web": "1", origin: "http://127.0.0.1:1234" })).status).toBe(401);
    expect((await fetch(`${engine.url}/v1/catalog`, { headers: { cookie: "omg_session=forged" } })).status).toBe(401);
  });

  test("GET /v1/files serves known projects' files only", async () => {
    const game = path.join(home, "game");
    mkdirSync(path.join(game, "assets"), { recursive: true });
    writeFileSync(path.join(game, "assets", "ship 1.png"), "png");
    writeFileSync(path.join(home, "secret.txt"), "secret");
    const files = (root: string, file: string) => fetch(`${engine.url}/v1/files?${new URLSearchParams({ root, path: file })}`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect((await files(game, "assets/ship 1.png")).status).toBe(404);
    await tokenClient(game).run("project_init", {});
    const image = await files(game, "assets/ship 1.png");
    expect([image.status, image.headers.get("content-type"), await image.text()]).toEqual([200, "image/png", "png"]);
    expect((await files(game, "../secret.txt")).status).toBe(404);
    expect((await files(home, "secret.txt")).status).toBe(404);
  });
});
