import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { claudePath, codexPath, defineEntry, EngineRunningError, EntryCatalog, flagName, projectModule, startEngine, Type, type RunningEngine } from "../packages/engine/src/index.ts";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { connectLocal } from "../packages/client/src/node.ts";
import type { CallResponse, Catalog, Endpoint, EngineEvent } from "../packages/protocol/src/index.ts";
import { packageName } from "../packages/engine/src/update/module.ts";
import { EventLog } from "../packages/engine/src/core/events.ts";
import { redact } from "../packages/engine/src/core/doctor.ts";
import { Jobs, KEEP_FINISHED } from "../packages/engine/src/core/jobs.ts";
import { netFetch } from "../packages/engine/src/core/network.ts";
import { execProgram, mergePath, onPath, parseRegSubkeys, parseRegValue, parseShellPath, parseWindowsDiscovery, parseWindowsPath, refreshUserPath, windowsAppPath } from "../packages/engine/src/core/process.ts";
import { expandWindowsDrives, findPrograms as findPluginPrograms } from "../packages/engine/src/plugins/programs.ts";
import { isInsidePath, isWithinPath, samePath } from "../packages/engine/src/core/relative.ts";
import { Secret } from "../packages/engine/src/core/secrets.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { editedSince } from "../packages/engine/src/core/watch.ts";
import { unzip } from "../packages/engine/src/core/zip.ts";
import { findProgram, versionedSubdirs } from "../packages/engine/src/chat/driver.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { cliStatus, isTransientMacApp } from "../packages/engine/src/mcp/clients.ts";
import { McpOAuth, probeMcpServer } from "../packages/engine/src/mcp/probe.ts";
import { WebSearch } from "../packages/engine/src/search/module.ts";
import { fakeProxy } from "./fakes.ts";

let home: string;
let engine: RunningEngine;

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "omg-engine-"));
  engine = await startEngine({ home, testEntries: true });
});

afterEach(async () => {
  await engine.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
});

async function request(pathname: string, init: RequestInit & { cwd?: string } = {}) {
  const response = await fetch(`${engine.url}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${engine.token}`,
      "content-type": "application/json",
      ...(init.cwd ? { "x-omg-cwd": encodeURIComponent(init.cwd) } : {}),
    },
  });
  return { status: response.status, body: (await response.json()) as CallResponse };
}

const call = (name: string, input: unknown, query = "", cwd?: string) =>
  request(`/v1/call/${name}${query}`, { method: "POST", body: JSON.stringify(input), ...(cwd ? { cwd } : {}) });

describe("endpoint and catalog files", () => {
  test("announces the endpoint and catalog, readable only by the user", () => {
    const endpoint = JSON.parse(readFileSync(path.join(home, "run/endpoint.json"), "utf8")) as Endpoint;
    expect(endpoint).toMatchObject({ protocolVersion: 1, url: engine.url, token: engine.token, pid: process.pid });
    if (process.platform !== "win32") expect(statSync(path.join(home, "run/endpoint.json")).mode & 0o777).toBe(0o600);
    const catalog = JSON.parse(readFileSync(path.join(home, "catalog.json"), "utf8")) as Catalog;
    expect(catalog.entries.map((entry) => entry.name)).toContain("status");
  });

  test("a second engine on the same home is refused", async () => {
    await expect(startEngine({ home })).rejects.toBeInstanceOf(EngineRunningError);
  });

  test("closing removes the endpoint", async () => {
    await engine.close();
    expect(() => readFileSync(path.join(home, "run/endpoint.json"))).toThrow();
    engine = await startEngine({ home, testEntries: true });
  });
});

describe("protocol", () => {
  test("health needs no token; everything else does", async () => {
    expect((await fetch(`${engine.url}/v1/health`)).status).toBe(200);
    const response = await fetch(`${engine.url}/v1/catalog`);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "unauthorized", retryable: true } });
  });

  test("the catalog lists descriptors sorted by command, with JSON schemas", async () => {
    const { body } = await request("/v1/catalog");
    const catalog = body as unknown as Catalog;
    const echo = catalog.entries.find((entry) => entry.name === "test_echo")!;
    expect(echo).toMatchObject({ command: ["test", "echo"], risk: "read", positional: ["message"] });
    expect((echo.input as { properties: Record<string, unknown> }).properties).toHaveProperty("tags");
    const commands = catalog.entries.map((entry) => entry.command.join(" "));
    expect(commands).toEqual([...commands].sort());
  });

  test("a call returns its result, with defaults applied and the caller's folder", async () => {
    const { status, body } = await call("test_echo", { message: "hi" }, "", "/tmp/项目 one");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, result: { text: "hi", data: { input: { message: "hi", times: 1 }, cwd: "/tmp/项目 one" } } });
  });

  test("invalid input reports every problem at once", async () => {
    const { status, body } = await call("test_echo", { message: "", times: 9, extra: 1 });
    expect(status).toBe(400);
    if (body.ok || !("error" in body)) throw new Error("expected an error");
    expect(body.error.code).toBe("invalid_input");
    expect(body.error.next).toBe("omg test echo --help");
    expect(body.error.issues!.length).toBeGreaterThanOrEqual(2);
  });

  test("an unknown entry points to help", async () => {
    const { status, body } = await call("nope", {});
    expect(status).toBe(404);
    expect(body).toMatchObject({ ok: false, error: { code: "not_found", next: "omg help" } });
  });

  test("errors keep their code and next step", async () => {
    const { status, body } = await call("test_fail", { code: "auth_required" });
    expect(status).toBe(401);
    expect(body).toMatchObject({ ok: false, error: { code: "auth_required", next: "omg account login", retryable: false } });
  });
});

describe("jobs", () => {
  test("a call slower than its wait returns a running job, which can be waited on", async () => {
    const started = await call("test_slow", { ms: 400 }, "?wait=50");
    expect(started.status).toBe(202);
    if (!started.body.ok || !("job" in started.body)) throw new Error("expected a job");
    const { id } = started.body.job;
    const finished = await request(`/v1/jobs/${id}?wait=5000`);
    expect(finished).toMatchObject({ status: 200, body: { ok: true, result: { text: "Done after 400 ms" } } });
  });

  test("cancelling stops a job and reports it", async () => {
    const started = await call("test_slow", { ms: 5_000 }, "?wait=0");
    if (!started.body.ok || !("job" in started.body)) throw new Error("expected a job");
    const cancelled = await request(`/v1/jobs/${started.body.job.id}/cancel`, { method: "POST" });
    expect(cancelled).toMatchObject({ status: 409, body: { ok: false, error: { code: "cancelled" } } });
  });

  test("only the last finished jobs are kept, running ones always", async () => {
    const slow = await call("test_slow", { ms: 5_000 }, "?wait=0");
    if (!slow.body.ok || !("job" in slow.body)) throw new Error("expected a job");
    const running = slow.body.job.id;
    for (let index = 0; index <= KEEP_FINISHED; index++) await call("test_echo", { message: `m${index}` });
    await call("test_echo", { message: "last" });
    const { jobs } = (await request("/v1/jobs")).body as unknown as { jobs: { id: string; subject?: string }[] };
    expect(jobs.some((job) => job.id === running)).toBe(true);
    expect(jobs.some((job) => job.subject === "m0")).toBe(false);
    expect(jobs.length).toBeLessThanOrEqual(KEEP_FINISHED + 2);
    await request(`/v1/jobs/${running}/cancel`, { method: "POST" });
  });

  test("jobs list through the catalog", async () => {
    await call("test_echo", { message: "x" });
    const { body } = await call("jobs_list", {});
    expect(body).toMatchObject({ ok: true, result: { data: { jobs: expect.arrayContaining([expect.objectContaining({ entry: "test_echo", status: "succeeded", subject: "x" })]) } } });
  });
});

describe("confirmation", () => {
  test("a public entry previews until called with yes", async () => {
    const preview = await call("test_publish", { title: "Tower" });
    expect(preview).toMatchObject({ status: 428, body: { ok: false, confirm: { text: "Would publish “Tower” publicly." } } });
    const done = await call("test_publish", { title: "Tower" }, "?yes=1");
    expect(done).toMatchObject({ status: 200, body: { ok: true, result: { text: "Published “Tower”." } } });
  });

  test("a preview stops when its caller goes away", async () => {
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => (stopped = resolve));
    const slow = defineEntry({
      name: "slow_publish",
      command: ["slow-publish"],
      summary: "Previews until it is stopped",
      risk: "public",
      scope: "global",
      input: Type.Object({}),
      preview: (_input, context) => new Promise((resolve) => context.signal.addEventListener("abort", () => (stopped(), resolve({ text: "Stopped." })))),
      run: async () => ({ text: "Published." }),
    });
    await engine.close();
    engine = await startEngine({ home, entries: [slow] });
    const caller = new AbortController();
    const asked = fetch(`${engine.url}/v1/call/slow_publish`, { method: "POST", headers: { authorization: `Bearer ${engine.token}` }, body: "{}", signal: caller.signal }).catch(() => "gone");
    await new Promise((resolve) => setTimeout(resolve, 100));
    caller.abort();
    expect(await asked).toBe("gone");
    await stop;
  });
});

describe("events", () => {
  test("streams job events and resumes from an id", async () => {
    await call("test_slow", { ms: 40 });
    const controller = new AbortController();
    const response = await fetch(`${engine.url}/v1/events?since=0`, { headers: { authorization: `Bearer ${engine.token}` }, signal: controller.signal });
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("job.finished")) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    const events = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as EngineEvent);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["engine.ready", "job.started", "job.progress", "job.finished"]));
    expect(events.map((event) => event.id)).toEqual(events.map((event) => event.id).toSorted((a, b) => a - b));
  });

  test("a stream says which run of the engine it is and the oldest event kept; a stalled one ends", async () => {
    const client = new EngineClient({ url: engine.url, token: engine.token });
    const opened: { boot: string; oldest: number; latest: number }[] = [];
    const received: EngineEvent[] = [];
    // Nothing comes within 200 ms after the engine's first events (its keep-alive is every 15 s): the stream ends.
    for await (const event of client.events({ stallMs: 200, onOpen: (info) => opened.push(info) })) received.push(event);
    expect(opened).toEqual([{ boot: expect.stringMatching(/^[0-9a-f]{12}$/), oldest: 1, latest: received.at(-1)!.id }]);
    expect(received[0]).toMatchObject({ id: 1, type: "engine.ready" });
    await engine.close();
    engine = await startEngine({ home, testEntries: true });
    const again = new EngineClient({ url: engine.url, token: engine.token });
    for await (const _ of again.events({ stallMs: 100, onOpen: (info) => opened.push(info) }));
    expect(opened[1]!.boot).not.toBe(opened[0]!.boot);
  });

  test("aborts the underlying fetch on stall, early break, and pre-aborted signals so connections close cleanly", async () => {
    const responses = new Set<ServerResponse>();
    const srv = createServer((_req, res) => {
      responses.add(res);
      res.on("close", () => responses.delete(res));
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`id: 1\nevent: engine.ready\ndata: ${JSON.stringify({ id: 1, type: "engine.ready", at: "2026-01-01T00:00:00Z", data: {} })}\n\n`);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const signals: (AbortSignal | null | undefined)[] = [];
    const trackedFetch: typeof fetch = (input, init) => {
      signals.push(init?.signal);
      return fetch(input, init);
    };
    const client = new EngineClient({ url, token: "test", fetch: trackedFetch });
    try {
      // Stall timeout aborts fetch (required so WebKit closes the HTTP/1.1 socket) and releases the server stream.
      for await (const _ of client.events({ stallMs: 120 }));
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      await expect.poll(() => responses.size, { timeout: 2_000 }).toBe(0);

      // Breaking out of the async iterator early also aborts fetch and closes the server connection.
      for await (const _ of client.events()) break;
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(true);
      await expect.poll(() => responses.size, { timeout: 2_000 }).toBe(0);

      // A pre-aborted caller signal returns cleanly without opening a request.
      const already = new AbortController();
      already.abort();
      const seen: EngineEvent[] = [];
      for await (const event of client.events({ signal: already.signal })) seen.push(event);
      expect(seen).toEqual([]);
      expect(signals).toHaveLength(2);

      // Multi-byte UTF-8 split across chunks decodes cleanly via TextDecoder without pipeThrough.
      const utf8 = new TextEncoder().encode(`data: ${JSON.stringify({ id: 1, type: "engine.ready", at: "2026-01-01T00:00:00Z", data: { note: "你好🎮" } })}\n\n`);
      const splitAt = utf8.indexOf(0xe4) + 1;
      const chunkedClient = new EngineClient({
        url: "http://127.0.0.1:1",
        fetch: async (_input, init) => {
          signals.push(init?.signal);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(utf8.subarray(0, splitAt));
                controller.enqueue(utf8.subarray(splitAt));
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      const decoded: EngineEvent[] = [];
      for await (const event of chunkedClient.events()) decoded.push(event);
      expect(decoded).toEqual([{ id: 1, type: "engine.ready", at: "2026-01-01T00:00:00Z", data: { note: "你好🎮" } }]);
      expect(signals[2]?.aborted).toBe(true);
    } finally {
      for (const res of responses) res.destroy();
      srv.close();
    }
  });
});

describe("catalog registration", () => {
  const entry = (name: string, command: string[], input = Type.Object({})) =>
    defineEntry({ name, command, summary: "", scope: "global", risk: "read", input, run: async () => ({ text: "" }) });

  test("refuses commands and flags the CLI keeps for itself", () => {
    const catalog = () => new EntryCatalog("x");
    expect(() => catalog().register(entry("a", ["help"]))).toThrow(/reserved command/);
    expect(() => catalog().register(entry("a", ["a"], Type.Object({ wait: Type.Number() })))).toThrow(/--wait/);
    expect(() => catalog().register(entry("a", ["a"], Type.Object({ start: Type.Boolean() })))).toThrow(/--start/);
    expect(() => catalog().register(entry("a", ["a"], Type.Object({ aspectRatio: Type.String(), aspect_ratio: Type.String() })))).toThrow(/share the flag --aspect-ratio/);
    expect(() => catalog().register(entry("a", ["a", "b"]), entry("b", ["a"]))).toThrow(/overlaps/);
  });

  test("derives flags the way the CLI does", () => {
    expect([flagName("aspectRatio"), flagName("aspect_ratio"), flagName("times")]).toEqual(["aspect-ratio", "aspect-ratio", "times"]);
  });
});

describe("client", () => {
  const client = () => new EngineClient({ url: engine.url, token: engine.token, cwd: "/tmp/项目" });

  test("run waits through jobs and reports progress", async () => {
    const seen: string[] = [];
    const result = await client().run("test_slow", { ms: 300 }, { wait: 20, onProgress: (job) => seen.push(job.status) });
    expect(result.text).toBe("Done after 300 ms");
    expect(seen[0]).toBe("running");
  });

  test("run turns errors and previews into exceptions", async () => {
    await expect(client().run("test_fail", { code: "conflict" })).rejects.toMatchObject({ name: "EngineCallError", body: { code: "conflict" } });
    await expect(client().run("test_publish", { title: "Moon" })).rejects.toBeInstanceOf(ConfirmRequired);
    expect((await client().run("test_publish", { title: "Moon" }, { yes: true })).text).toContain("Published");
  });

  test("sends the working folder", async () => {
    const result = await client().run("test_echo", { message: "x" });
    expect(result.data).toMatchObject({ cwd: "/tmp/项目" });
  });

  test("streams events", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    const reading = (async () => {
      for await (const event of client().events({ signal: controller.signal })) {
        seen.push(event.type);
        if (event.type === "job.finished") controller.abort();
      }
    })();
    await client().run("test_echo", { message: "x" });
    await reading;
    expect(seen).toEqual(expect.arrayContaining(["engine.ready", "job.started", "job.finished"]));
  });

  test("connectLocal finds the engine from its home", async () => {
    const local = await connectLocal({ home, cwd: "/x" });
    expect(local.url).toBe(engine.url);
    const none = mkdtempSync(path.join(os.tmpdir(), "omg-none-"));
    await expect(connectLocal({ home: none })).rejects.toThrow(/omg status/);
    rmSync(none, { recursive: true });
  });
});

describe("ui.sidebar", () => {
  test("keeps the sidebar's order and hidden entries, each named once", async () => {
    expect((await call("config_set", { key: "ui.sidebar", value: "projects,-community,plugin:notes:board,home" })).body).toMatchObject({ ok: true });
    expect((await call("config_get", { key: "ui.sidebar" })).body).toMatchObject({ ok: true, result: { data: { value: "projects,-community,plugin:notes:board,home" } } });
    expect((await call("config_set", { key: "ui.sidebar", value: "home,-home" })).body).toMatchObject({ ok: false, error: { code: "invalid_input", message: expect.stringContaining("once") } });
    expect((await call("config_set", { key: "ui.sidebar", value: "home,settings" })).body).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    await call("config_unset", { key: "ui.sidebar" });
    expect((await call("config_get", { key: "ui.sidebar" })).body).toMatchObject({ ok: true, result: { text: "ui.sidebar is not set (omg config set ui.sidebar <value>)", data: { key: "ui.sidebar" } } });
  });
});

describe("network.proxy", () => {
  test("the engine's requests out go through it, and what it starts gets it; this computer's addresses don't", async () => {
    const proxy = await fakeProxy({ [`/omg/${packageName()}.version`]: "99.0.0\n" });
    const before = process.env.HTTPS_PROXY;
    try {
      expect((await call("config_set", { key: "network.proxy", value: "socks5://127.0.0.1:1080" })).body).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      const address = new URL(proxy.url);
      const set = await call("config_set", { key: "network.proxy", value: `http://pat:hunter2@${address.host}` });
      expect(set.body).toMatchObject({ ok: true, result: { text: `network.proxy = http://pat:***@${address.host}` } });
      expect(JSON.stringify((await call("config_list", {})).body)).not.toContain("hunter2");
      expect([process.env.HTTPS_PROXY, process.env.NO_PROXY]).toEqual([`http://pat:hunter2@${address.host}`, expect.stringContaining("127.0.0.1")]);

      // Plain http to a nearby address (the update source allows it): answered by the proxy, so it went through it.
      await call("config_set", { key: "update.url", value: "http://10.255.255.1/omg" });
      const checked = await call("update", { check: true });
      expect(checked.body).toMatchObject({ ok: true, result: { data: { latest: "99.0.0" } } });
      // https asks the proxy for a tunnel.
      await call("config_set", { key: "update.url", value: "https://updates.example.test" });
      // Not reached: the proxy is named, its password hidden, with where to change it.
      expect((await call("update", { check: true })).body).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining(`Requests go through the proxy http://pat:***@${address.host}; check it in Settings › Network.`) } });
      expect(proxy.seen).toEqual([`GET http://10.255.255.1/omg/${packageName()}.version`, "CONNECT updates.example.test:443"]);

      // network.bypass adds hosts to NO_PROXY and skips the proxy for matching requests.
      await call("config_set", { key: "network.bypass", value: "updates.example.test, .internal" });
      expect(process.env.NO_PROXY).toContain("updates.example.test");
      expect(process.env.NO_PROXY).toContain(".internal");
      const seenBeforeBypass = proxy.seen.length;
      await call("update", { check: true });
      expect(proxy.seen).toHaveLength(seenBeforeBypass);
      await call("config_unset", { key: "network.bypass" });

      await call("config_unset", { key: "network.proxy" });
      expect(process.env.HTTPS_PROXY).toBe(before);
    } finally {
      await proxy.close();
    }
  });

  test("netFetch sends a versioned User-Agent by default and preserves an explicit caller header", async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers["user-agent"]);
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await netFetch(url);
      await netFetch(url, { headers: { "User-Agent": "custom-agent/1.0" } });
      await netFetch(new Request(url, { headers: { "user-agent": "req-agent/2.0" } }));
      expect(seen).toEqual([`ohmygame-engine/${ENGINE_VERSION}`, "custom-agent/1.0", "req-agent/2.0"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("file watching", () => {
  test("a notification for a file read but not edited (NTFS last access) isn't an edit; edits, new files and removals are", async () => {
    const file = path.join(home, "index.html");
    writeFileSync(file, "<p>1</p>");
    mkdirSync(path.join(home, "src"));
    await new Promise((settled) => setTimeout(settled, 200));
    const edited = editedSince(home, { filterAccess: true });
    readFileSync(file);
    expect(edited("change", "index.html")).toBe(false);
    expect(edited("change", "src")).toBe(false);
    expect(edited("rename", "src")).toBe(true);
    expect(editedSince(home, { filesOnly: true })("rename", "src")).toBe(false);
    expect(editedSince(home, { filterAccess: false })("change", "index.html")).toBe(true);

    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);
    expect(edited("change", "index.html")).toBe(true);
    expect(edited("change", "index.html")).toBe(false);
    writeFileSync(file, "<p>2</p>");
    expect(edited("change", "index.html")).toBe(true);
    expect(edited("change", "index.html")).toBe(false);
    expect(edited("rename", "index.html")).toBe(true);
    writeFileSync(path.join(home, "src", "main.js"), "");
    expect(edited("rename", path.join("src", "main.js"))).toBe(true);
    rmSync(file);
    expect(edited("rename", "index.html")).toBe(true);
  });
});

describe("program lookup", () => {
  test("paths compare by Windows' rules there, and a Node .cmd shim gets arguments with line breaks", async () => {
    expect(isWithinPath("C:\\Users\\Pat\\Game", "c:/users/pat/game/assets/hero.png", "win32")).toBe(true);
    expect(isWithinPath("C:\\Users\\Pat\\Game", "C:\\Users\\Pat\\Game-2\\hero.png", "win32")).toBe(false);
    expect(isInsidePath("C:\\Users\\Pat\\Game\\", "c:\\users\\pat\\game", "win32")).toBe(false);
    expect(samePath("/games/ship/", "/games/ship", "darwin")).toBe(true);
    expect(isWithinPath("/games/ship", "/games/SHIP/hero.png", "linux")).toBe(false);
    if (process.platform !== "win32") return;
    // As npm and pnpm write them: cmd.exe would refuse the argument (#1806's chats with the person's instructions).
    const script = path.join(home, "shim", "node_modules", "tool", "cli.js");
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const shim = path.join(home, "shim", "tool.cmd");
    writeFileSync(shim, '@ECHO off\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\tool\\cli.js" %*\r\n) ELSE (\r\n  node "%~dp0\\node_modules\\tool\\cli.js" %*\r\n)\r\n');
    expect(JSON.parse((await execProgram(shim, ["one\ntwo", "three"])).stdout)).toEqual(["one\ntwo", "three"]);
  });

  test("Windows lookup strips quotes, matches Path/Pathext case-insensitively, checks user install folders, and deduplicates registry PATH", () => {
    const quotedBin = path.join(home, "with space");
    const localAppData = path.join(home, "local");
    const agyBin = path.join(localAppData, "agy", "bin");
    const npmBin = path.join(home, "roaming", "npm");
    mkdirSync(quotedBin, { recursive: true });
    mkdirSync(agyBin, { recursive: true });
    mkdirSync(npmBin, { recursive: true });
    writeFileSync(path.join(quotedBin, "tool.exe"), "");
    writeFileSync(path.join(agyBin, "agy.exe"), "");
    writeFileSync(path.join(npmBin, "fake-cli.cmd"), "");

    expect(onPath("tool", { Path: `"${quotedBin}";`, Pathext: ".EXE;.CMD" }, { platform: "win32" })).toBe(path.join(quotedBin, "tool.exe"));
    expect(findProgram("agy", undefined, [], { Path: "", LocalAppData: localAppData }, "win32")).toBe(path.join(agyBin, "agy.exe"));
    expect(findProgram("fake-cli", undefined, [], { Path: "", AppData: path.join(home, "roaming") }, "win32")).toBe(path.join(npmBin, "fake-cli.cmd"));
    expect(parseWindowsPath(` "C:\\Users\\Alice\\AppData\\Local\\agy\\bin" ; C:\\Windows\\System32\r\nc:\\windows\\system32;C:\\Tools `)).toEqual([
      "C:\\Users\\Alice\\AppData\\Local\\agy\\bin",
      "C:\\Windows\\System32",
      "C:\\Tools",
    ]);
    expect(parseWindowsPath("")).toEqual([]);

    // Windows discovery probe parses PATH, local fixed drives (system drive first), and App Paths (HKCU over HKLM).
    const discovered = parseWindowsDiscovery(
      JSON.stringify({
        path: ['"C:\\Tools";E:\\Bin', "C:\\Windows\\System32"],
        drives: ["e:", "C:", "d:", "E:"],
        appPaths: [
          { k: "Blender.exe", v: ' "E:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe" ' },
          { k: "blender.exe", v: "C:\\Ignored\\blender.exe" },
          { k: "tiled.exe", v: "D:\\Apps\\Tiled\\tiled.exe" },
          { k: "bad.exe", v: "relative\\bad.exe" },
        ],
      }),
      "C:",
    );
    expect(discovered).toBeDefined();
    expect(discovered!.path).toEqual(["C:\\Tools", "E:\\Bin", "C:\\Windows\\System32"]);
    expect(discovered!.drives).toEqual(["C:", "D:", "E:"]);
    expect(windowsAppPath("blender", discovered!.appPaths)).toBe("E:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe");
    expect(windowsAppPath("TILED.EXE", discovered!.appPaths)).toBe("D:\\Apps\\Tiled\\tiled.exe");
    expect(windowsAppPath("bad", discovered!.appPaths)).toBeUndefined();
    expect(parseWindowsDiscovery("not-json")).toBeUndefined();

    // Manifest paths anchored at C:/ expand across fixed drives; non-C: and POSIX paths stay literal.
    expect(expandWindowsDrives("C:/Program Files/Blender Foundation/Blender */blender.exe", ["C:", "E:", "c:"])).toEqual([
      "C:/Program Files/Blender Foundation/Blender */blender.exe",
      "E:/Program Files/Blender Foundation/Blender */blender.exe",
    ]);
    expect(expandWindowsDrives("E:/Custom/blender.exe", ["C:", "E:"])).toEqual(["E:/Custom/blender.exe"]);
    expect(expandWindowsDrives("/usr/bin/blender", ["C:", "E:"])).toEqual(["/usr/bin/blender"]);

    // Plugin program lookup falls back to Windows App Paths when not on PATH, skips POSIX /... paths on win32, and lets pointed overrides win.
    const appPathDir = path.join(home, "reg-app");
    mkdirSync(appPathDir, { recursive: true });
    const regExe = path.join(appPathDir, "blender.exe");
    writeFileSync(regExe, "");
    const regMap = new Map([["blender.exe", regExe]]);
    const posixLike = regExe.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/");
    expect(findPluginPrograms({ about: "Blender", find: [posixLike, "blender"] }, undefined, { Path: "" }, { platform: "win32", drives: ["C:"], appPaths: regMap })).toEqual([regExe]);
    const pointedExe = path.join(quotedBin, "tool.exe");
    expect(
      findPluginPrograms({ about: "Blender", find: ["blender"], pointed: pointedExe }, undefined, { Path: "" }, { platform: "win32", drives: ["C:"], appPaths: regMap }),
    ).toEqual([pointedExe, regExe]);

    const userProfile = path.join(home, "win-home");
    const pnpmBin = path.join(localAppData, "pnpm");
    const scoopBin = path.join(userProfile, "scoop", "shims");
    const wingetBin = path.join(localAppData, "Microsoft", "WinGet", "Links");
    const bunBin = path.join(userProfile, ".bun", "bin");
    for (const dir of [pnpmBin, scoopBin, wingetBin, bunBin]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(pnpmBin, "pnpm-cli.cmd"), "");
    writeFileSync(path.join(scoopBin, "scoop-cli.exe"), "");
    writeFileSync(path.join(wingetBin, "winget-cli.exe"), "");
    writeFileSync(path.join(bunBin, "bun-cli.exe"), "");
    const winEnv = { Path: "", UserProfile: userProfile, LocalAppData: localAppData, AppData: path.join(home, "roaming") };
    expect(findProgram("pnpm-cli", undefined, [], winEnv, "win32")).toBe(path.join(pnpmBin, "pnpm-cli.cmd"));
    expect(findProgram("scoop-cli", undefined, [], winEnv, "win32")).toBe(path.join(scoopBin, "scoop-cli.exe"));
    expect(findProgram("winget-cli", undefined, [], winEnv, "win32")).toBe(path.join(wingetBin, "winget-cli.exe"));
    expect(findProgram("bun-cli", undefined, [], winEnv, "win32")).toBe(path.join(bunBin, "bun-cli.exe"));
    let lazyCalls = 0;
    expect(findProgram("bun-cli", undefined, () => (lazyCalls++, []), winEnv, "win32")).toBe(path.join(bunBin, "bun-cli.exe"));
    expect(lazyCalls).toBe(0);

    // Windows Store MSIX registry parsing: newest package first, localized footer ignored, spaces preserved.
    const regKeys = [
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\openai.codex_26.1209.2770.0_x64__2p2nqsd0c76g0",
      "",
      "搜索结束: 找到 3 匹配。",
    ].join("\r\n");
    expect(parseRegSubkeys(regKeys, "OpenAI.Codex_")).toEqual([
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0",
    ]);
    expect(
      parseRegValue(
        "HKEY_CURRENT_USER\\...\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0\r\n    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0\r\n",
        "PackageRootFolder",
      ),
    ).toBe("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0");

    // Claude Desktop bundled fallback picks newest runnable version directory, while PATH still takes precedence.
    const claudeVersions = path.join(home, "roaming", "Claude", "claude-code");
    mkdirSync(path.join(claudeVersions, "2.1.2"), { recursive: true });
    mkdirSync(path.join(claudeVersions, "2.1.10"), { recursive: true });
    mkdirSync(path.join(claudeVersions, "2.1.11"), { recursive: true }); // incomplete download: no executable
    writeFileSync(path.join(claudeVersions, "2.1.2", "claude.exe"), "");
    writeFileSync(path.join(claudeVersions, "2.1.10", "claude.exe"), "");
    expect(versionedSubdirs(claudeVersions).map((dir) => path.basename(dir))).toEqual(["2.1.11", "2.1.10", "2.1.2"]);
    expect(claudePath(winEnv, "win32")).toBe(path.join(claudeVersions, "2.1.10", "claude.exe"));
    const pathClaudeDir = path.join(home, "path-claude");
    mkdirSync(pathClaudeDir, { recursive: true });
    writeFileSync(path.join(pathClaudeDir, "claude.cmd"), "");
    expect(claudePath({ ...winEnv, Path: pathClaudeDir }, "win32")).toBe(path.join(pathClaudeDir, "claude.cmd"));

    // Explicit PATH beats bundled Codex.app on macOS; without PATH/system copies, ~/Applications/Codex.app is found.
    const macHome = path.join(home, "mac-home");
    const macCodexDir = path.join(macHome, "Applications", "Codex.app", "Contents", "Resources");
    mkdirSync(macCodexDir, { recursive: true });
    const macCodex = path.join(macCodexDir, "codex");
    writeFileSync(macCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const pathCodexDir = path.join(home, "path-codex");
    mkdirSync(pathCodexDir, { recursive: true });
    const pathCodex = path.join(pathCodexDir, "codex");
    writeFileSync(pathCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (process.platform !== "win32") {
      expect(codexPath({ PATH: pathCodexDir, HOME: macHome }, "darwin")).toBe(pathCodex);
      const hasSystemCodex = ["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Applications/Codex.app/Contents/Resources/codex"].some((file) => existsSync(file));
      if (!hasSystemCodex) expect(codexPath({ PATH: "", HOME: macHome }, "darwin")).toBe(macCodex);
    }
  });

  test("parseShellPath strips noisy shell output and mergePath orders GUI vs terminal PATHs cleanly", () => {
    const marker = "__OMG_PATH_TEST__";
    expect(parseShellPath(`Welcome to zsh!\n${marker}/opt/homebrew/bin:/Users/a/.bun/bin:/opt/homebrew/bin:${marker}\nbye\n`, marker)).toEqual([
      "/opt/homebrew/bin",
      "/Users/a/.bun/bin",
    ]);
    expect(parseShellPath("no markers here", marker)).toEqual([]);
    expect(parseShellPath(`${marker}/only/one/marker`, marker)).toEqual([]);

    // macOS/Linux GUI launch (bare system PATH, including /usr/local/bin): discovered user PATH goes first so Homebrew/fnm/nvm win.
    expect(mergePath("/usr/bin:/bin:/usr/sbin:/sbin", ["/opt/homebrew/bin", "/Users/a/.fnm/bin", "/usr/bin"], "darwin")).toBe(
      "/opt/homebrew/bin:/Users/a/.fnm/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
    expect(mergePath("/usr/local/bin:/usr/local/sbin:/usr/bin:/bin", ["/opt/homebrew/bin", "/usr/bin"], "darwin")).toBe(
      "/opt/homebrew/bin:/usr/bin:/usr/local/bin:/usr/local/sbin:/bin",
    );
    // Terminal launch: active process PATH stays first so e.g. `nvm use` wins.
    expect(mergePath("/Users/a/.nvm/v20/bin:/usr/bin", ["/opt/homebrew/bin", "/Users/a/.nvm/v22/bin", "/usr/bin"], "darwin")).toBe(
      "/Users/a/.nvm/v20/bin:/usr/bin:/opt/homebrew/bin:/Users/a/.nvm/v22/bin",
    );
    // Empty POSIX PATH segment (`:/usr/bin`) means CWD and must be preserved with its precedence.
    expect(mergePath(":/usr/bin:/bin", ["/opt/homebrew/bin", "/usr/bin"], "darwin")).toBe(":/usr/bin:/bin:/opt/homebrew/bin");
    // Windows: current PATH stays first, discovered entries deduplicated case-insensitively.
    expect(mergePath("C:\\Tools;C:\\Windows\\System32", ["c:\\tools", "C:\\Users\\a\\AppData\\Roaming\\npm"], "win32")).toBe(
      "C:\\Tools;C:\\Windows\\System32;C:\\Users\\a\\AppData\\Roaming\\npm",
    );
  });

  test.runIf(process.platform !== "win32")("POSIX PATH lookups preserve spaces at the end of a directory name and skip non-executable shadow files", () => {
    const dir = path.join(home, "tools ");
    const executable = path.join(dir, "omg-space-test");
    mkdirSync(dir);
    writeFileSync(executable, "", { mode: 0o755 });
    expect(onPath("omg-space-test", { PATH: dir })).toBe(executable);

    const shadowDir = path.join(home, "shadow");
    const realDir = path.join(home, "real-bin");
    mkdirSync(shadowDir);
    mkdirSync(realDir);
    writeFileSync(path.join(shadowDir, "fake-agent"), "", { mode: 0o644 });
    const realAgent = path.join(realDir, "fake-agent");
    writeFileSync(realAgent, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(findProgram("fake-agent", undefined, [], { PATH: `${shadowDir}:${realDir}` })).toBe(realAgent);
  });

  test.runIf(process.platform !== "win32")("POSIX refreshUserPath probes the user's login shell and exposes discovered PATH to lookups and child processes", async () => {
    const savedPath = process.env.PATH;
    const savedShell = process.env.SHELL;
    const shellDir = path.join(home, "fake-shell");
    const userBin = path.join(home, "user-bin");
    mkdirSync(shellDir);
    mkdirSync(userBin);
    const tool = path.join(userBin, "omg-probe-tool");
    writeFileSync(tool, "#!/bin/sh\necho from-user-shell\n", { mode: 0o755 });
    const fakeZsh = path.join(shellDir, "zsh");
    // Simulates a noisy interactive login shell that also spawns a background job holding stdout open.
    writeFileSync(fakeZsh, `#!/bin/sh\necho "noisy motd"\nsleep 12 &\nPATH="${userBin}:$PATH"\nexport PATH\nshift\n/bin/sh -c "$1"\n`, { mode: 0o755 });
    const wrapper = path.join(home, "calls-probe-tool");
    writeFileSync(wrapper, "#!/bin/sh\nomg-probe-tool\n", { mode: 0o755 });
    try {
      await refreshUserPath();
      process.env.SHELL = fakeZsh;
      process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
      const started = performance.now();
      const refreshing = refreshUserPath({ force: true });
      expect(refreshing).toBeDefined();
      expect(refreshUserPath()).toBe(refreshing);
      await refreshing;
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(onPath("omg-probe-tool")).toBe(tool);

      const found = await execProgram(wrapper, [], { cwd: home, env: { ...process.env } });
      expect(found.code).toBe(0);
      expect(found.stdout.trim()).toBe("from-user-shell");

      const customPath = path.join(home, "empty-custom");
      mkdirSync(customPath);
      const custom = await execProgram(wrapper, [], { cwd: home, env: { ...process.env, PATH: customPath } });
      expect(custom.code).not.toBe(0);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      // Clear the temporary userBin out of cachedUserPath quickly without running the host's interactive rc files.
      process.env.SHELL = "/bin/sh";
      await refreshUserPath({ force: true });
      if (savedShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = savedShell;
    }
  });

  test.runIf(process.platform === "win32")("Windows looks up new registry entries and exposes them to a wrapper's child process", async () => {
    const saved = process.env.PATH;
    process.env.PATH = home;
    try {
      const refreshing = refreshUserPath({ force: true });
      if (refreshing) expect(refreshUserPath()).toBe(refreshing);
      await refreshing;
      expect(onPath("where")?.toLowerCase()).toMatch(/\\system32\\where\.exe$/);

      const wrapper = path.join(home, "requires-registry-path.cmd");
      writeFileSync(wrapper, "@echo off\r\nwhere.exe where.exe\r\nexit /b %ERRORLEVEL%\r\n");
      const found = await execProgram(wrapper, [], { cwd: home, env: { ...process.env } });
      expect(found.code).toBe(0);
      expect(found.stdout.toLowerCase()).toContain("\\system32\\where.exe");

      const customPath = path.join(home, "custom");
      mkdirSync(customPath);
      const customEnv = { ...process.env, PATH: customPath };
      const custom = await execProgram(wrapper, [], { cwd: home, env: customEnv });
      expect(custom.code).not.toBe(0);
      expect(process.env.PATH).toBe(home);
    } finally {
      if (saved === undefined) delete process.env.PATH;
      else process.env.PATH = saved;
    }
  });
});

describe("reliability and boundary hardening", () => {
  test("EventLog.publish isolates throwing subscribers", () => {
    const events = new EventLog();
    const received: number[] = [];
    events.subscribe(() => {
      throw new Error("broken subscriber");
    });
    events.subscribe((event) => received.push(event.id));
    expect(() => events.publish("engine.ready", { ok: true })).not.toThrow();
    expect(received).toEqual([1]);
  });

  test("Jobs.wait wakes up immediately when a slow job is cancelled", async () => {
    const jobs = new Jobs(new EventLog());
    let finish!: () => void;
    const state = jobs.start("slow", () => new Promise((resolve) => {
      finish = () => resolve({ text: "done" });
    }));
    const waiting = jobs.wait(state.id, 30_000);
    const started = Date.now();
    jobs.cancel(state.id, "stopped");
    const result = await waiting;
    expect(result.status).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(1_000);
    finish();
  });

  test("EntryCatalog reserves claude and codex command prefixes", () => {
    const catalog = new EntryCatalog("0.0.0-test");
    for (const word of ["claude", "codex"]) {
      expect(() =>
        catalog.register(
          defineEntry({
            name: `${word}_custom`,
            command: [word, "custom"],
            summary: "test",
            risk: "read",
            scope: "global",
            input: Type.Object({}),
            async run() {
              return { text: "ok" };
            },
          }),
        ),
      ).toThrow(/reserved command word/);
    }
  });

  test("x-omg-chat blocks mutating agents:false and secret entries while allowing reads", async () => {
    const blocked = await fetch(`${engine.url}/v1/call/config_set`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-chat": "chat1" },
      body: JSON.stringify({ key: "chat.auto", value: "on" }),
    });
    expect(blocked.status).toBe(401);
    expect(await blocked.json()).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    const allowed = await fetch(`${engine.url}/v1/call/config_list`, {
      method: "POST",
      headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", "x-omg-chat": "chat1" },
      body: JSON.stringify({}),
    });
    expect(allowed.status).toBe(200);
  });

  test("startEngine releases the lock when a module throws during startup", async () => {
    const badHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-engine-fail-")));
    try {
      await expect(
        startEngine({
          home: badHome,
          modules: [
            () => {
              throw new Error("module boom");
            },
          ],
        }),
      ).rejects.toThrow("module boom");
      expect(existsSync(path.join(badHome, "run/engine.lock"))).toBe(false);
      expect(existsSync(path.join(badHome, "run/endpoint.json"))).toBe(false);
      const recovered = await startEngine({ home: badHome });
      await recovered.close();
    } finally {
      rmSync(badHome, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("doctor redact strips URL userinfo, provider/GitHub tokens, and configured proxy passwords in bundles", async () => {
    const sample = [
      "proxy http://pat:s3cr3tPass@proxy.example:8080/ok",
      "empty-user http://:secret@proxy:8080",
      "query-at http://127.0.0.1:4399?email=alice@example.com",
      "ssh://git@github.com/org/repo.git",
      "google AIzaSyD1234567890abcdefghij1234567890",
      "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      "gho_1234567890abcdefghijklmnopqrstuvwxyz",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "gsk_1234567890abcdef1234567890",
      "xai-1234567890abcdef1234567890",
      "r8_1234567890abcdef1234567890",
      "msy_1234567890abcdef1234567890",
      "tsk_1234567890abcdef1234567890",
    ].join("\n");
    const clean = redact(sample);
    expect(clean).toContain("proxy http://pat:[removed]@proxy.example:8080/ok");
    expect(clean).toContain("empty-user http://:[removed]@proxy:8080");
    expect(clean).toContain("query-at http://127.0.0.1:4399?email=alice@example.com");
    expect(clean).toContain("ssh://git@github.com/org/repo.git");
    for (const leaked of ["s3cr3tPass", ":secret@", "AIzaSyD", "ghp_", "gho_", "github_pat_", "gsk_", "xai-", "r8_", "msy_", "tsk_"]) {
      expect(clean).not.toContain(leaked);
    }

    // Doctor bundle also redacts a standalone occurrence of the configured network.proxy password.
    await call("config_set", { key: "network.proxy", value: "http://pat:hunter2@127.0.0.1:8888" });
    writeFileSync(path.join(home, "run/engine.log"), "proxy auth failed for hunter2\n", { flag: "a" });
    try {
      const bundle = path.join(home, "diag.zip");
      expect((await call("doctor", { bundle })).status).toBe(200);
      const out = path.join(home, "diag-out");
      await unzip(readFileSync(bundle), out, { maxFiles: 10, maxBytes: 10_000_000 });
      const log = readFileSync(path.join(out, "engine.log"), "utf8");
      expect(log).toContain("proxy auth failed for [removed]");
      expect(log).not.toContain("hunter2");
    } finally {
      await call("config_unset", { key: "network.proxy" });
    }
  });

  test("Secret file store creates missing parent directories safely", () => {
    const previous = process.env.OMG_KEYCHAIN;
    process.env.OMG_KEYCHAIN = "file";
    try {
      const nestedHome = path.join(home, "nested", "secret-home");
      const secret = new Secret(nestedHome, "token.txt");
      secret.write("top-secret-value");
      expect(secret.read()).toBe("top-secret-value");
      secret.delete();
      expect(secret.read()).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.OMG_KEYCHAIN;
      else process.env.OMG_KEYCHAIN = previous;
    }
  });

  test("stale lock reclamation handles invalid PIDs and concurrent starters safely", async () => {
    const raceHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-lock-race-")));
    mkdirSync(path.join(raceHome, "run"), { recursive: true });
    try {
      // Negative or garbage PIDs in the lock file must be treated as stale, never passed to process.kill(-1, 0).
      writeFileSync(path.join(raceHome, "run/engine.lock"), "-1\n");
      const recovered = await startEngine({ home: raceHome });
      await recovered.close();

      // Two concurrent processes racing on a stale lock must never both start an engine.
      writeFileSync(path.join(raceHome, "run/engine.lock"), "999999\n");
      const entry = path.resolve(import.meta.dirname, "../packages/engine/src/main.ts");
      const { spawn } = await import("node:child_process");
      const spawnEngine = () =>
        spawn(process.execPath, [entry, "serve", "--home", raceHome, "--port", "0"], {
          env: { ...process.env, OMG_NO_UPDATE_CHECK: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        });
      const a = spawnEngine();
      const b = spawnEngine();
      const waitOutcome = (child: ReturnType<typeof spawnEngine>) =>
        new Promise<{ started: boolean; code: number | null }>((resolve) => {
          let stdout = "";
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += String(chunk);
            if (stdout.includes("omg engine listening")) resolve({ started: true, code: null });
          });
          child.once("exit", (code) => resolve({ started: false, code }));
        });
      try {
        const results = await Promise.all([waitOutcome(a), waitOutcome(b)]);
        expect(results.filter((r) => r.started)).toHaveLength(1);
        expect(results.filter((r) => !r.started && r.code === 3)).toHaveLength(1);
        // Stop the winning engine cleanly via the catalog (Windows kill("SIGTERM") is TerminateProcess and skips shutdown).
        await (await connectLocal({ home: raceHome })).run("engine_stop", {});
        await Promise.all([
          new Promise<void>((resolve) => (a.exitCode !== null || a.signalCode !== null ? resolve() : a.once("exit", () => resolve()))),
          new Promise<void>((resolve) => (b.exitCode !== null || b.signalCode !== null ? resolve() : b.once("exit", () => resolve()))),
        ]);
      } finally {
        if (a.exitCode === null && a.signalCode === null) a.kill();
        if (b.exitCode === null && b.signalCode === null) b.kill();
        await Promise.all([
          new Promise<void>((resolve) => (a.exitCode !== null || a.signalCode !== null ? resolve() : a.once("exit", () => resolve()))),
          new Promise<void>((resolve) => (b.exitCode !== null || b.signalCode !== null ? resolve() : b.once("exit", () => resolve()))),
        ]);
      }
      expect(existsSync(path.join(raceHome, "run/engine.lock"))).toBe(false);
    } finally {
      rmSync(raceHome, { recursive: true, force: true, maxRetries: 20 });
    }
  }, 15_000);

  test.runIf(process.platform !== "win32")("execProgram cleans up POSIX process-group grandchildren on timeout and abort", async () => {
    const pidFile = path.join(home, "grandchild.pid");
    const started = performance.now();
    const timedOut = await execProgram("/bin/sh", ["-c", `sleep 30 & echo $! > "${pidFile}"; wait`], { timeout: 250 });
    expect(timedOut.code).toBeNull();
    expect(performance.now() - started).toBeLessThan(3_000);
    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(0);
    // Wait briefly for OS reaping, then confirm the grandchild is gone.
    let aliveAfter = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        aliveAfter = false;
        break;
      }
    }
    expect(aliveAfter).toBe(false);

    const pidFile2 = path.join(home, "grandchild2.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await expect(execProgram("/bin/sh", ["-c", `sleep 30 & echo $! > "${pidFile2}"; wait`], { signal: controller.signal })).rejects.toThrow();
    const grandchildPid2 = Number(readFileSync(pidFile2, "utf8").trim());
    let aliveAfterAbort = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(grandchildPid2, 0);
        await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        aliveAfterAbort = false;
        break;
      }
    }
    expect(aliveAfterAbort).toBe(false);
  });
});

describe("MCP probe, OAuth, and WebSearch hardening", () => {
  test("probeMcpServer fails immediately on early stdio exit and terminates POSIX grandchildren", async () => {
    // 1. Child that answers initialize and immediately exits before tools/list must reject immediately (not hang 15s).
    const earlyScript = path.join(home, "early-exit-mcp.mjs");
    writeFileSync(
      earlyScript,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "early", version: "1" } } }) + "\\n");
    process.exit(2);
  }
});
`,
    );
    const startedAt = Date.now();
    const early = await probeMcpServer({ name: "early", command: process.execPath, args: [earlyScript], env: {}, headers: {} }, new AbortController().signal);
    expect(early.status).toBe("failed");
    expect(early.error).toMatch(/exited|closed/i);
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    // 2. Child that spawns a long-lived grandchild must not leak it after probe finishes on POSIX.
    if (process.platform !== "win32") {
      const pidFile = path.join(home, "probe-grandchild.pid");
      const gcScript = path.join(home, "probe-grandchild-mcp.mjs");
      writeFileSync(
        gcScript,
        `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "gc", version: "1" } } }) + "\\n");
  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok" }] } }) + "\\n");
});
`,
      );
      const probed = await probeMcpServer({ name: "gc", command: process.execPath, args: [gcScript], env: {}, headers: {} }, new AbortController().signal);
      expect(probed).toMatchObject({ status: "connected", toolCount: 1, tools: ["ok"] });
      const gcPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(gcPid).toBeGreaterThan(0);
      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const deadline = Date.now() + 3_000;
      while (isAlive(gcPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(isAlive(gcPid)).toBe(false);
    }
  });

  test("McpOAuth prevents concurrent discovery overwrite and serializes callback vs complete token exchange", async () => {
    let tokenCalls = 0;
    let releaseSlowDiscovery!: () => void;
    const slowDiscoveryGate = new Promise<void>((resolve) => {
      releaseSlowDiscovery = resolve;
    });
    let discoveryCount = 0;
    let releaseTokenExchange!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenExchange = resolve;
    });

    const srv = createServer((req, res) => {
      if (req.url === "/mcp") {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        const myCall = ++discoveryCount;
        const send = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token` }));
        };
        if (myCall === 1) void slowDiscoveryGate.then(send);
        else send();
        return;
      }
      if (req.url === "/token") {
        tokenCalls++;
        void tokenGate.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: `tok-${tokenCalls}` }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const oauth = new McpOAuth();
    const receivedTokens: string[] = [];
    try {
      // 1. Concurrent start(): slow first attempt must not overwrite fast second attempt.
      const first = oauth.start("docs", `${origin}/mcp`, (tok) => receivedTokens.push(`first:${tok}`), new AbortController().signal);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const second = await oauth.start("docs", `${origin}/mcp`, (tok) => receivedTokens.push(`second:${tok}`), new AbortController().signal);
      releaseSlowDiscovery();
      await expect(first).rejects.toMatchObject({ code: "cancelled" });

      // 2. Rogue callback with wrong state must not poison the active attempt.
      const badState = await fetch(`${second.redirectUri}?code=evil&state=wrong-state`);
      expect(badState.status).toBe(400);

      // 3. Browser callback + concurrent complete() must only exchange the code once.
      const state = new URL(second.authorizationUrl).searchParams.get("state")!;
      const cbFetch = fetch(`${second.redirectUri}?code=good-code&state=${state}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const completing = oauth.complete("docs", undefined, new AbortController().signal);
      releaseTokenExchange();
      const cbRes = await cbFetch;
      expect(cbRes.status).toBe(200);
      await completing;
      expect(tokenCalls).toBe(1);
      expect(receivedTokens).toEqual(["second:tok-1"]);
    } finally {
      oauth.stop();
      srv.close();
    }
  });

  test("WebSearch stops SSE streams once JSON-RPC arrives, fails over in auto mode on MCP errors, and initializes stateful custom Streamable HTTP servers", async () => {
    const customMethods: string[] = [];
    const customSessions: (string | undefined)[] = [];
    const openStreams: import("node:http").ServerResponse[] = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw) as { id?: number; method: string; params?: { arguments?: { query?: string } } };
        if (req.url === "/parallel-err") {
          // HTTP 200 with MCP isError: true should trigger auto failover to Exa.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "Rate limit exceeded" }] } }));
          return;
        }
        if (req.url === "/exa-sse") {
          // Open SSE stream that sends the JSON-RPC result and NEVER closes on its own.
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "SSE answer" }] } })}\n\n`);
          openStreams.push(res);
          return;
        }
        if (req.url === "/custom-stateful") {
          const sid = req.headers["mcp-session-id"] as string | undefined;
          customMethods.push(body.method);
          customSessions.push(sid);
          if (body.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-42" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "custom", version: "1" } } }));
            return;
          }
          if (body.method === "notifications/initialized") {
            res.writeHead(202).end();
            return;
          }
          if (sid !== "sess-42") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32600, message: "Server not initialized" } }));
            return;
          }
          if (body.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "web_search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `Custom: ${body.params?.arguments?.query}` }] } }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const prevExa = process.env.OMG_SEARCH_EXA_URL;
    const prevParallel = process.env.OMG_SEARCH_PARALLEL_URL;
    process.env.OMG_SEARCH_EXA_URL = `${base}/exa-sse`;
    process.env.OMG_SEARCH_PARALLEL_URL = `${base}/parallel-err`;
    try {
      const config = new Config(home);
      const search = new WebSearch(home, config);
      // Session "omg" picks parallel first -> receives MCP isError: true -> fails over to Exa SSE -> finishes immediately without hanging 25s!
      const t0 = Date.now();
      const autoResult = await search.search("test query", "omg", 5, new AbortController().signal);
      expect(autoResult).toMatchObject({ provider: "exa", fallbackFrom: "parallel", content: "SSE answer" });
      expect(Date.now() - t0).toBeLessThan(5_000);

      // Stateful custom Streamable HTTP server: automatically runs initialize + notifications/initialized when rejected with 400 and reuses Mcp-Session-Id.
      config.set("search.provider", "custom");
      config.set("search.customUrl", `${base}/custom-stateful`);
      const customResult = await search.search("shaders", "omg", 5, new AbortController().signal);
      expect(customResult).toMatchObject({ provider: "custom", content: "Custom: shaders" });
      expect(customMethods).toEqual(["tools/list", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
      expect(customSessions).toEqual([undefined, undefined, "sess-42", "sess-42", "sess-42"]);
    } finally {
      for (const stream of openStreams) stream.end();
      if (prevExa === undefined) delete process.env.OMG_SEARCH_EXA_URL;
      else process.env.OMG_SEARCH_EXA_URL = prevExa;
      if (prevParallel === undefined) delete process.env.OMG_SEARCH_PARALLEL_URL;
      else process.env.OMG_SEARCH_PARALLEL_URL = prevParallel;
      srv.close();
    }
  });

  test("project_forget --trash moves valid project folders via trash handler, enforces guardrails, and keeps registry on trash failure", async () => {
    await engine.close();
    const trashed: string[] = [];
    let failTrash = false;
    const workspaceDir = path.join(home, "games");
    mkdirSync(workspaceDir, { recursive: true });
    const workspace = realpathSync(workspaceDir);
    engine = await startEngine({
      home,
      modules: [
        projectModule({
          trash: async (folder) => {
            if (failTrash) throw new Error("trash unavailable");
            trashed.push(folder);
            rmSync(folder, { recursive: true, force: true });
          },
        }),
      ],
    });
    const client = new EngineClient({ url: engine.url, token: engine.token, cwd: workspace });
    await client.run("config_set", { key: "projects.folder", value: workspace });

    // 1. Default forget leaves folder intact.
    await client.run("project_new", { folder: "keep-me" });
    const keepRoot = path.join(workspace, "keep-me");
    const kept = await client.run("project_forget", { folder: keepRoot });
    expect(kept.data).toEqual({ root: keepRoot, trashed: false });
    expect(existsSync(keepRoot)).toBe(true);
    expect(trashed).toEqual([]);

    // 2. --trash moves valid project folder and removes it from registry.
    await client.run("project_new", { folder: "trash-me" });
    const trashRoot = path.join(workspace, "trash-me");
    const moved = await client.run("project_forget", { folder: trashRoot, trash: true });
    expect(moved.data).toEqual({ root: trashRoot, trashed: true });
    expect(trashed).toEqual([trashRoot]);
    expect(existsSync(trashRoot)).toBe(false);
    const listedAfterTrash = (await client.run("project_list", {})).data as { projects: { root: string }[] };
    expect(listedAfterTrash.projects.some((project) => project.root === trashRoot)).toBe(false);

    // 3. When trash fails, the project stays in the registry and the folder is untouched.
    await client.run("project_new", { folder: "fail-trash" });
    const failRoot = path.join(workspace, "fail-trash");
    failTrash = true;
    await expect(client.run("project_forget", { folder: failRoot, trash: true })).rejects.toThrow(/trash unavailable/);
    failTrash = false;
    expect(existsSync(failRoot)).toBe(true);
    const listedAfterFail = (await client.run("project_list", {})).data as { projects: { root: string }[] };
    expect(listedAfterFail.projects.some((project) => project.root === failRoot)).toBe(true);

    // 4. Guardrails refuse trashing a folder without ohmygame.json, projects.folder itself, or a parent containing another project.
    rmSync(path.join(failRoot, "ohmygame.json"));
    await expect(client.run("project_forget", { folder: failRoot, trash: true })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("ohmygame.json") },
    });
    expect(existsSync(failRoot)).toBe(true);

    // Register projects.folder itself (via init) and verify --trash refuses it.
    await client.run("project_init", { folder: workspace });
    await expect(client.run("project_forget", { folder: workspace, trash: true })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("protected folder") },
    });
    await client.run("project_forget", { folder: workspace });

    // Nested project parent is also refused.
    await client.run("project_new", { folder: "outer" });
    const outerRoot = path.join(workspace, "outer");
    await client.run("project_new", { folder: path.join(outerRoot, "inner") });
    await expect(client.run("project_forget", { folder: outerRoot, trash: true })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("contains another project") },
    });

    // 5. Missing folder with --trash skips trash handler and forgets cleanly.
    await client.run("project_new", { folder: "already-gone" });
    const goneRoot = path.join(workspace, "already-gone");
    rmSync(goneRoot, { recursive: true, force: true });
    const goneResult = await client.run("project_forget", { folder: goneRoot, trash: true });
    expect(goneResult.data).toEqual({ root: goneRoot, trashed: false });
    expect(goneResult.text).toContain("already gone");
    expect(trashed).toEqual([trashRoot]);
  });

  test("cliStatus detects PATH presence, shadowing, and macOS transient mounts", async () => {
    const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-status-")));
    try {
      const ext = process.platform === "win32" ? ".cmd" : "";
      const ownDir = path.join(temp, "own");
      const otherDir = path.join(temp, "other");
      const emptyDir = path.join(temp, "empty");
      mkdirSync(ownDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });
      mkdirSync(emptyDir, { recursive: true });
      const ownCli = path.join(ownDir, `omg${ext}`);
      const otherCli = path.join(otherDir, `omg${ext}`);
      writeFileSync(ownCli, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(otherCli, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });

      const missing = await cliStatus({ env: { OMG_CLI: ownCli, PATH: emptyDir } });
      expect(missing).toEqual({ command: ownCli, onPath: false });

      const ready = await cliStatus({ env: { OMG_CLI: ownCli, PATH: ownDir } });
      expect(ready).toEqual({ command: ownCli, onPath: true, found: ownCli });

      const shadowed = await cliStatus({ env: { OMG_CLI: ownCli, PATH: `${otherDir}${path.delimiter}${ownDir}` } });
      expect(shadowed).toEqual({ command: ownCli, onPath: false, found: otherCli, shadowed: true });

      if (process.platform !== "win32") {
        const volumes = path.join(temp, "Volumes");
        const dmg = path.join(volumes, "OhMyGame");
        const dmgCli = path.join(dmg, "OhMyGame.app/Contents/MacOS/omg");
        mkdirSync(path.dirname(dmgCli), { recursive: true });
        writeFileSync(dmgCli, "#!/bin/sh\n", { mode: 0o755 });
        symlinkSync("/Applications", path.join(dmg, "Applications"));

        const ssdCli = path.join(volumes, "MySSD/OhMyGame.app/Contents/MacOS/omg");
        mkdirSync(path.dirname(ssdCli), { recursive: true });
        writeFileSync(ssdCli, "#!/bin/sh\n", { mode: 0o755 });

        const linkedDir = path.join(temp, "usr-local-bin");
        mkdirSync(linkedDir, { recursive: true });
        symlinkSync(ssdCli, path.join(linkedDir, "omg"));

        expect(isTransientMacApp(dmgCli, volumes)).toBe(true);
        expect(isTransientMacApp(ssdCli, volumes)).toBe(false);
        expect(isTransientMacApp("/private/var/folders/x/AppTranslocation/id/d/OhMyGame.app/Contents/MacOS/omg", volumes)).toBe(true);

        const macTransient = await cliStatus({ env: { OMG_CLI: dmgCli, PATH: emptyDir }, platform: "darwin", volumesRoot: volumes });
        expect(macTransient).toEqual({ command: dmgCli, onPath: false, macApp: true, transient: true });

        const macLinked = await cliStatus({ env: { OMG_CLI: ssdCli, PATH: linkedDir }, platform: "darwin", volumesRoot: volumes });
        expect(macLinked).toEqual({ command: ssdCli, onPath: true, found: path.join(linkedDir, "omg"), macApp: true });

        const movedCli = path.join(temp, "Applications/OhMyGame.app/Contents/MacOS/omg");
        mkdirSync(path.dirname(movedCli), { recursive: true });
        writeFileSync(movedCli, "#!/bin/sh\n", { mode: 0o755 });
        const macStale = await cliStatus({ env: { OMG_CLI: movedCli, PATH: linkedDir }, platform: "darwin", volumesRoot: volumes });
        expect(macStale).toEqual({ command: movedCli, onPath: false, found: path.join(linkedDir, "omg"), shadowed: true, stale: true, macApp: true });
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
