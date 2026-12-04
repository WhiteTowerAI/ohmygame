import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { previewModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";

let home: string;
let game: string;
let engine: RunningEngine;
const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });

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
  symlinkSync(path.join(home, "secret.txt"), path.join(game, "leak.txt"));
  engine = await startEngine({ home, modules: [previewModule()] });
});

afterEach(async () => {
  await engine.close();
});

describe("preview", () => {
  test("serves the project folder found from a subfolder, and only that folder", async () => {
    const { data } = await client(path.join(game, "src")).run("preview", {});
    const { url, root } = data as { url: string; root: string };
    expect(root).toBe(game);
    expect(await get(url, "/")).toMatchObject({ status: 200, type: "text/html; charset=utf-8", body: "<h1>hi</h1>" });
    expect(await get(url, "/src/main.js")).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8" });
    expect((await get(url, "/../secret.txt")).status).toBe(404);
    expect((await get(url, "/%2e%2e/secret.txt")).status).toBe(404);
    expect((await get(url, "/leak.txt")).status).toBe(404);
    expect((await get(url, "/missing.png")).status).toBe(404);
  });

  test("files are read fresh, the address stays the same, and --stop closes it", async () => {
    const first = (await client().run("preview", {})).text;
    writeFileSync(path.join(game, "index.html"), "<h1>changed</h1>");
    expect((await get(first, "/")).body).toBe("<h1>changed</h1>");
    expect((await client(path.join(game, "src")).run("preview", {})).text).toBe(first);
    expect((await client().run("preview", { stop: true })).text).toContain("Stopped");
    await expect(get(first, "/")).rejects.toThrow();
  });

  test("previews stop with the engine", async () => {
    const url = (await client().run("preview", {})).text;
    await engine.close();
    await expect(get(url, "/")).rejects.toThrow();
  });
});
