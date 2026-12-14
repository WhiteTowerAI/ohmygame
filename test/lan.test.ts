// Phones on the local network: pairing, device cookies, previews, unpairing.
// 127.0.0.1 stands in for the network address.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { previewModule, projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
let home: string;
let engine: RunningEngine;
const previousWebDir = process.env.OMG_WEB_DIR;

const start = () => startEngine({ home, modules: [projectModule(), previewModule()], lanAddress: () => "127.0.0.1" });

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-lan-")));
  mkdirSync(path.join(home, "app"));
  writeFileSync(path.join(home, "app", "index.html"), "<title>app</title>");
  process.env.OMG_WEB_DIR = path.join(home, "app");
  engine = await start();
});

afterEach(async () => {
  await engine.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  if (previousWebDir === undefined) delete process.env.OMG_WEB_DIR;
  else process.env.OMG_WEB_DIR = previousWebDir;
});

const local = (cwd?: string) => new EngineClient({ url: engine.url, token: engine.token, ...(cwd ? { cwd } : {}) });

/** An HTTP request with any Host header, which fetch won't send. */
function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { agent: false, method: options.method ?? "GET", headers: { "user-agent": IPHONE, ...options.headers } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => {
        const cookie = response.headers["set-cookie"]?.[0];
        resolve({ status: response.statusCode ?? 0, body, ...(cookie ? { cookie } : {}) });
      });
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

async function pair(): Promise<{ lan: string; cookie: string }> {
  const { data } = await local().run("pair", {});
  const { url, code } = data as { url: string; code: string };
  const lan = new URL(url).origin;
  const paired = await send(`${lan}/v1/pair`, { method: "POST", body: JSON.stringify({ code }) });
  expect(paired.status).toBe(200);
  expect(paired.cookie).toMatch(/^omg_device=[\w-]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=34560000$/);
  return { lan, cookie: paired.cookie!.split(";")[0]! };
}

describe("pairing", () => {
  test("pair shows a QR code and a code that works once; the device's cookie works, the engine token doesn't", async () => {
    const { text, data } = await local().run("pair", {});
    const { url, code, svg } = data as { url: string; code: string; svg: string };
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/pair#${code}$`));
    expect(text).toContain("█");
    expect(text).toContain(`type ${code}`);
    expect(svg).toContain("<svg");
    const lan = new URL(url).origin;
    // The app is there, the API isn't without pairing, and the local token isn't taken.
    expect((await send(`${lan}/pair`)).body).toBe("<title>app</title>");
    expect((await send(`${lan}/v1/catalog`)).status).toBe(401);
    expect((await send(`${lan}/v1/catalog`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(401);
    // Cross-origin pairing is refused without burning the code.
    expect((await send(`${lan}/v1/pair`, { method: "POST", headers: { origin: "https://evil.example" }, body: JSON.stringify({ code }) })).status).toBe(401);
    // Typed in lower case without the dash still counts; used once only.
    const paired = await send(`${lan}/v1/pair`, { method: "POST", headers: { origin: lan }, body: JSON.stringify({ code: code.replace("-", "").toLowerCase() }) });
    expect(paired.status).toBe(200);
    expect(JSON.parse(paired.body).device).toMatchObject({ name: "iPhone" });
    expect((await send(`${lan}/v1/pair`, { method: "POST", body: JSON.stringify({ code }) })).status).toBe(401);
    const cookie = paired.cookie!.split(";")[0]!;
    expect((await send(`${lan}/v1/catalog`, { headers: { cookie } })).status).toBe(200);
    const call = (headers: Record<string, string>) => send(`${lan}/v1/call/project_list`, { method: "POST", headers: { cookie, ...headers }, body: "{}" });
    expect((await call({ "x-omg-web": "1" })).status).toBe(200);
    expect((await call({})).status).toBe(401);
    expect((await call({ "x-omg-web": "1", origin: "http://127.0.0.1:1" })).status).toBe(401);
    // Another name for this address (DNS rebinding) gets nothing, cookie or not.
    expect((await send(`${lan}/v1/catalog`, { headers: { cookie, host: "evil.example" } })).status).toBe(404);
    // Devices are kept by the hash of their cookie only.
    const stored = readFileSync(path.join(home, "devices.json"), "utf8");
    expect(stored).not.toContain(cookie.split("=")[1]);
  });

  test("wrong codes in a row drop the open codes", async () => {
    const { data } = await local().run("pair", {});
    const { url, code } = data as { url: string; code: string };
    const lan = new URL(url).origin;
    for (let attempt = 0; attempt < 5; attempt++) await send(`${lan}/v1/pair`, { method: "POST", body: JSON.stringify({ code: "2222-2222" }) });
    expect((await send(`${lan}/v1/pair`, { method: "POST", body: JSON.stringify({ code }) })).status).toBe(401);
  });

  test("previews get an address for paired devices", async () => {
    const { cookie } = await pair();
    const game = path.join(home, "game");
    await local(home).run("project_new", { folder: "game" });
    const preview = (await local(game).run("preview", {})).data as { url: string; lanUrl: string };
    expect(preview.lanUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(preview.lanUrl).not.toBe(preview.url);
    expect((await send(preview.lanUrl)).status).toBe(401);
    expect((await send(preview.lanUrl, { headers: { cookie } })).body).toContain("<canvas");
    expect((await send(preview.lanUrl, { headers: { cookie, host: "evil.example" } })).status).toBe(401);
  });

  test("devices stay paired across restarts at the same address, until unpaired", async () => {
    const { lan, cookie } = await pair();
    expect((await local().run("device_list", {})).text).toMatch(/^iPhone {2}paired just now, last used just now {2}\(\w+\)\nListening on http:\/\/127\.0\.0\.1:\d+\.$/);
    await engine.close();
    engine = await start();
    expect((await send(`${lan}/v1/catalog`, { headers: { cookie } })).status).toBe(200);
    const unpaired = await local().run("device_unpair", { device: "iphone" });
    expect(unpaired.text).toBe("Unpaired iPhone. No devices are paired, so the engine stopped listening on the local network.");
    await expect(send(`${lan}/v1/catalog`, { headers: { cookie } })).rejects.toThrow(/ECONNREFUSED/);
    expect((await local().run("device_list", {})).text).toBe("No paired devices. `omg device pair` pairs a phone.");
    await expect(local().run("device_unpair", { device: "iphone" })).rejects.toMatchObject({ body: { code: "not_found" } });
  });

  test("a second device is named apart, and unpairing one leaves the other", async () => {
    const first = await pair();
    const second = await pair();
    expect(((await local().run("device_list", {})).data as { devices: { name: string }[] }).devices.map((device) => device.name)).toEqual(["iPhone", "iPhone 2"]);
    await local().run("device_unpair", { device: "iPhone" });
    expect((await send(`${first.lan}/v1/catalog`, { headers: { cookie: first.cookie } })).status).toBe(401);
    expect((await send(`${second.lan}/v1/catalog`, { headers: { cookie: second.cookie } })).status).toBe(200);
  });

  test("localOnly entries (pair, web_open, project_reveal) are refused over LAN", async () => {
    const { lan, cookie } = await pair();
    for (const entry of ["pair", "web_open", "project_reveal"]) {
      const response = await send(`${lan}/v1/call/${entry}`, { method: "POST", headers: { cookie, "x-omg-web": "1" }, body: "{}" });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
  });

  test("doctor read works over LAN, while doctor --bundle and /v1/doctor-bundle are local-only", async () => {
    const { lan, cookie } = await pair();
    const read = await send(`${lan}/v1/call/doctor`, { method: "POST", headers: { cookie, "x-omg-web": "1" }, body: "{}" });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({ ok: true, result: { data: { checks: expect.any(Array) } } });

    const bundlePath = path.join(home, "lan-diag.zip");
    const bundled = await send(`${lan}/v1/call/doctor`, { method: "POST", headers: { cookie, "x-omg-web": "1" }, body: JSON.stringify({ bundle: bundlePath }) });
    expect(bundled.status).toBe(400);
    expect(JSON.parse(bundled.body)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(existsSync(bundlePath)).toBe(false);

    const lanDownload = await send(`${lan}/v1/doctor-bundle`, { headers: { cookie } });
    expect(lanDownload.status).toBe(404);

    const localDownload = await send(`${engine.url}/v1/doctor-bundle`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect(localDownload.status).toBe(200);
  });
});
