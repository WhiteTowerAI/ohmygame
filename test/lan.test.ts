// Phones on the local network: pairing, device cookies, previews, unpairing.
// 127.0.0.1 stands in for the network address.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { chatModule, pluginsModule, previewModule, projectModule, providersModule, searchModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { Devices, formatHost, Lan, pickLanAddress } from "../packages/engine/src/lan/module.ts";
import { createServer } from "node:http";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
let home: string;
let engine: RunningEngine;
const previousWebDir = process.env.OMG_WEB_DIR;

const start = () => startEngine({ home, modules: [projectModule(), previewModule(), providersModule(), searchModule(), pluginsModule(), chatModule({ drivers: {} })], lanAddress: () => "127.0.0.1" });

const local = (cwd?: string) => new EngineClient({ url: engine.url, token: engine.token, ...(cwd ? { cwd } : {}) });

/** An HTTP request with any Host header, which fetch won't send. */
function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; cookie?: string; access?: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { agent: false, method: options.method ?? "GET", headers: { "user-agent": IPHONE, ...options.headers } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => {
        const cookie = response.headers["set-cookie"]?.[0];
        const access = typeof response.headers["x-omg-access"] === "string" ? response.headers["x-omg-access"] : undefined;
        resolve({ status: response.statusCode ?? 0, body, ...(cookie ? { cookie } : {}), ...(access ? { access } : {}) });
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
  const paired = await send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code }) });
  expect(paired.status).toBe(200);
  expect(paired.cookie).toMatch(/^omg_device_[0-9a-f]{8}=[\w-]+; HttpOnly; SameSite=Strict; Path=\/$/);
  return { lan, cookie: paired.cookie!.split(";")[0]! };
}

test("LAN address prefers Wi-Fi or Ethernet, then unknown adapters, then virtual networks", () => {
  const ipv4 = (address: string) => [{ address, family: "IPv4" as const, internal: false }];
  const virtual = {
    "VMware Network Adapter VMnet1": ipv4("192.168.72.1"),
    "VMware Network Adapter VMnet8": ipv4("192.168.93.1"),
    "vEthernet (Default Switch)": ipv4("172.29.80.1"),
  };
  const adapters = { ...virtual, Office: ipv4("10.0.0.8") };
  expect(pickLanAddress({ ...adapters, WLAN: ipv4("192.168.0.23") })).toBe("192.168.0.23");
  expect(pickLanAddress({ ...adapters, 以太网: ipv4("10.0.0.9") })).toBe("10.0.0.9");
  expect(pickLanAddress({ ...adapters, "Wi-Fi": [...ipv4("169.254.1.1"), ...ipv4("192.168.0.24")] })).toBe("192.168.0.24");
  expect(pickLanAddress({ utun4: ipv4("10.8.0.2"), en0: ipv4("192.168.1.5") })).toBe("192.168.1.5");
  expect(pickLanAddress(adapters)).toBe("10.0.0.8");
  expect(pickLanAddress(virtual)).toBe("192.168.72.1");
  expect(pickLanAddress({ "Wi-Fi": ipv4("169.254.1.1") })).toBeUndefined();
});

describe("pairing", () => {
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
    expect(await send(`${engine.url}/v1/health`)).toMatchObject({ status: 200, access: "local" });
    expect(await send(`${lan}/v1/health`)).toMatchObject({ status: 200, access: "lan" });
    expect(await send(`${engine.url}/v1/catalog`)).toMatchObject({ status: 401, access: "local" });
    expect(await send(`${engine.url}/v1/catalog`, { headers: { authorization: `Bearer ${engine.token}` } })).toMatchObject({ status: 200, access: "local" });
    expect(await send(`${lan}/v1/catalog`)).toMatchObject({ status: 401, access: "lan" });
    expect((await send(`${lan}/v1/catalog`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(401);
    // Cross-origin pairing and requests missing X-OMG-Web are refused without burning the code.
    expect((await send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1", origin: "https://evil.example" }, body: JSON.stringify({ code }) })).status).toBe(401);
    expect((await send(`${lan}/v1/pair`, { method: "POST", headers: { origin: lan }, body: JSON.stringify({ code }) })).status).toBe(401);
    // Typed in lower case without the dash still counts; used once only.
    const paired = await send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1", origin: lan }, body: JSON.stringify({ code: code.replace("-", "").toLowerCase() }) });
    expect(paired.status).toBe(200);
    expect(JSON.parse(paired.body).device).toMatchObject({ name: "iPhone" });
    expect((await send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code }) })).status).toBe(401);
    const cookie = paired.cookie!.split(";")[0]!;
    expect(await send(`${lan}/v1/catalog`, { headers: { cookie } })).toMatchObject({ status: 200, access: "lan" });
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

  test("wrong codes in a row drop the open codes and stop the listener when no devices are paired", async () => {
    const { data } = await local().run("pair", {});
    const { url, code } = data as { url: string; code: string };
    const lan = new URL(url).origin;
    for (let attempt = 0; attempt < 5; attempt++) await send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code: "2222-2222" }) });
    // Dropping the last open code with 0 paired devices stops the LAN listener (once the devices are written: a while on Windows).
    await vi.waitFor(() => expect(send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code: "2222-2222" }) })).rejects.toThrow(/ECONNREFUSED/));
    await expect(send(`${lan}/v1/pair`, { method: "POST", headers: { "x-omg-web": "1" }, body: JSON.stringify({ code }) })).rejects.toThrow(/ECONNREFUSED/);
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

  test("localOnly entries, sensitive mutations, and doctor-bundle are refused over LAN while reads work", async () => {
    const { lan, cookie } = await pair();
    const lanCall = (entry: string, body: Record<string, unknown> = {}) =>
      send(`${lan}/v1/call/${entry}`, { method: "POST", headers: { cookie, "x-omg-web": "1" }, body: JSON.stringify(body) });

    const bundlePath = path.join(home, "diag.zip");
    for (const [entry, body] of [
      ["pair", {}],
      ["web_open", {}],
      ["project_reveal", {}],
      ["engine_stop", {}],
      ["update", { check: true }],
      ["device_unpair", { device: "iPhone" }],
      ["chat_program", { agent: "claude", path: "/bin/true" }],
      ["provider_key", { provider: "openai", value: "sk-test" }],
      ["provider_login", { provider: "openai", method: "oauth", background: true }],
      ["provider_auth_respond", { operation: "op-1", prompt: "p-1", value: "x" }],
      ["provider_auth_cancel", { operation: "op-1" }],
      ["provider_logout", { provider: "openai" }],
      ["provider_enable", { provider: "openai", enabled: false }],
      ["plugin_add", { source: "openai" }],
      ["plugin_remove", { name: "openai" }],
      ["plugin_enable", { name: "openai", enabled: false }],
      ["search_key", { service: "exa", value: "secret-key" }],
      ["doctor", { bundle: bundlePath }],
      ["config_set", { key: "network.proxy", value: "http://127.0.0.1:8080" }],
      ["config_set", { key: "mcp.server", value: "off" }],
      ["config_set", { key: "update.url", value: "https://evil.example" }],
      ["config_set", { key: "search.customUrl", value: "https://evil.example/mcp" }],
      ["config_unset", { key: "network.proxy" }],
    ] as [string, Record<string, unknown>][]) {
      const response = await lanCall(entry, body);
      expect(response.status, entry).toBe(400);
      expect(JSON.parse(response.body), entry).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
    expect(existsSync(bundlePath)).toBe(false);

    // Read-only queries and safe user preferences still work over LAN.
    expect((await lanCall("search_key", {})).status).toBe(200);
    const doctorRead = await lanCall("doctor", {});
    expect(doctorRead.status).toBe(200);
    expect(JSON.parse(doctorRead.body)).toMatchObject({ ok: true, result: { data: { checks: expect.any(Array) } } });
    expect((await lanCall("providers", {})).status).toBe(200);
    expect((await lanCall("config_set", { key: "search.enabled", value: "off" })).status).toBe(200);
    expect((await lanCall("config_unset", { key: "search.enabled" })).status).toBe(200);

    // Diagnostic bundle download is local-only (404 over LAN, 200 locally).
    expect((await send(`${lan}/v1/doctor-bundle`, { headers: { cookie } })).status).toBe(404);
    expect((await send(`${engine.url}/v1/doctor-bundle`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(200);
  });

  test("revoking a paired device immediately drops its open SSE stream and returns 401 EngineCallError on reconnect", async () => {
    const first = await pair();
    const second = await pair();
    const streamClient = new EngineClient({
      url: first.lan,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", first.cookie);
        return fetch(input, { ...init, headers });
      },
    });
    let opened!: () => void;
    const ready = new Promise<void>((resolve) => (opened = resolve));
    const ended = (async () => {
      for await (const _ of streamClient.events({ onOpen: () => opened() })) {
        // Wait for stream close on revoke.
      }
    })();
    await ready;
    // Unpair first while second stays paired so the LAN server stays up.
    await local().run("device_unpair", { device: "iPhone" });
    await expect(Promise.race([ended.then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("timeout"), 1500))])).resolves.toBe("closed");
    // Reconnecting now rejects with a structured unauthorized EngineCallError.
    await expect(
      (async () => {
        for await (const _ of streamClient.events()) {
          // Never yields.
        }
      })(),
    ).rejects.toSatisfy((cause: unknown) => cause instanceof EngineCallError && cause.body.code === "unauthorized");
    // Second device remains connected.
    expect((await send(`${second.lan}/v1/catalog`, { headers: { cookie: second.cookie } })).status).toBe(200);
  });

  test("revoking a paired device also drops open custom streaming routes", async () => {
    let closedRoute!: () => void;
    const routeClosed = new Promise<void>((resolve) => (closedRoute = resolve));
    const routeEngine = await startEngine({
      home: path.join(home, "lan-route-home"),
      lanAddress: () => "127.0.0.1",
      modules: [
        ({ route }) => {
          route("hold-stream", async (_url, response) => {
            response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
            response.write("ok");
            response.on("close", () => closedRoute());
          });
          return { stop: async () => {} };
        },
      ],
    });
    try {
      const routeLocal = new EngineClient({ url: routeEngine.url, token: routeEngine.token });
      const pairDevice = async (agent: string) => {
        const { data } = await routeLocal.run("pair", {});
        const { url, code } = data as { url: string; code: string };
        const lan = new URL(url).origin;
        const paired = await send(`${lan}/v1/pair`, {
          method: "POST",
          headers: { "x-omg-web": "1", "user-agent": agent },
          body: JSON.stringify({ code }),
        });
        expect(paired.status).toBe(200);
        return { lan, cookie: paired.cookie!.split(";")[0]! };
      };
      const first = await pairDevice(IPHONE);
      await pairDevice("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15");
      const streamRes = await fetch(`${first.lan}/v1/hold-stream`, { headers: { cookie: first.cookie } });
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      await reader.read();
      await routeLocal.run("device_unpair", { device: "iPhone" });
      await expect(Promise.race([routeClosed.then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("timeout"), 1500))])).resolves.toBe("closed");
      const tail = await reader.read();
      expect(tail.done).toBe(true);
    } finally {
      await routeEngine.close();
    }
  });

  test("LAN listener auto-stops when codes expire with 0 devices, refreshes changed host IP, and formats IPv6 hosts", async () => {
    expect(formatHost("192.168.1.5", 4399)).toBe("192.168.1.5:4399");
    expect(formatHost("::1", 4399)).toBe("[::1]:4399");
    expect(formatHost("[::1]", 4399)).toBe("[::1]:4399");

    let currentAddress: string | undefined = "127.0.0.1";
    const lan = new Lan({
      devices: new Devices(home),
      makeServer: () => createServer((_req, res) => res.end("ok")),
      address: () => currentAddress,
      codeTtlMs: 40,
    });
    try {
      const firstUrl = await lan.start();
      expect(firstUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      lan.codes.create();
      lan.reconcileIdle();
      expect(lan.listening).toBe(true);
      await vi.waitFor(() => expect(lan.listening).toBe(false));

      // Re-start and switch address (simulating Wi-Fi change): start() rebinds instead of returning stale IP.
      await lan.start();
      expect(lan.address()).toBe("127.0.0.1");
      currentAddress = "::1";
      try {
        const ipv6Url = await lan.start();
        expect(ipv6Url).toMatch(/^http:\/\/\[::1\]:\d+$/);
        expect(lan.host).toMatch(/^\[::1\]:\d+$/);
      } catch (cause) {
        // Environments without IPv6 loopback still verified formatHost above.
        expect((cause as NodeJS.ErrnoException).code).toMatch(/EADDRNOTAVAIL|EAFNOSUPPORT/);
      }
    } finally {
      await lan.stop();
    }
  });

  test("device cookies scope by OMG_HOME and keep omg_device with 400-day Max-Age for ~/.ohmygame", () => {
    const previousHome = process.env.HOME;
    const fakeProfile = mkdtempSync(path.join(os.tmpdir(), "omg-lan-profile-"));
    try {
      process.env.HOME = fakeProfile;
      const usual = path.join(fakeProfile, ".ohmygame");
      mkdirSync(usual, { recursive: true });
      expect(new Devices(usual).cookie("tok")).toBe("omg_device=tok; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000");

      const persistentNonDefault = path.resolve(path.parse(os.tmpdir()).root, "omg-persistent-lan-check");
      expect(new Devices(persistentNonDefault).cookie("tok")).toMatch(
        /^omg_device_[0-9a-f]{8}=tok; HttpOnly; SameSite=Strict; Path=\/; Max-Age=34560000$/,
      );
      expect(new Devices(home).cookieName).not.toBe(new Devices(persistentNonDefault).cookieName);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(fakeProfile, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("devices.changed streams on LAN start, pairing, partial removal, and last-device stop", async () => {
    const seen: { count: number; listening: boolean }[] = [];
    const controller = new AbortController();
    const response = await fetch(`${engine.url}/v1/events?since=0`, {
      headers: { authorization: `Bearer ${engine.token}` },
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let split = buffer.indexOf("\n\n"); split >= 0; split = buffer.indexOf("\n\n")) {
            const chunk = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            if (!chunk.includes("event: devices.changed")) continue;
            const line = chunk.split("\n").find((each) => each.startsWith("data: "));
            if (line) seen.push((JSON.parse(line.slice(6)) as { data: { count: number; listening: boolean } }).data);
          }
        }
      } catch {
        // Stream aborted on cleanup.
      }
    })();

    try {
      await pair();
      await pair();
      await local().run("device_unpair", { device: "iPhone" });
      await local().run("device_unpair", { device: "iPhone 2" });
      await vi.waitFor(() =>
        expect(seen).toEqual([
          { count: 0, listening: true },
          { count: 1, listening: true },
          { count: 2, listening: true },
          { count: 1, listening: true },
          { count: 0, listening: false },
        ]),
      );
    } finally {
      controller.abort();
      await pump;
    }
  });
});
