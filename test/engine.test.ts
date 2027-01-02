import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { claudePath, codexPath, defineEntry, EngineRunningError, EntryCatalog, flagName, previewModule, projectModule, startEngine, Type, type RunningEngine } from "../packages/engine/src/index.ts";
import { cleanUserPath, userHome } from "../packages/engine/src/core/relative.ts";
import { re2PatternProblem, schemaPatternProblem } from "../packages/engine/src/core/catalog.ts";
import { isValidRepositoryName, REPOSITORY_NAME_PATTERN } from "../packages/engine/src/github/commit.ts";
import { ConfirmRequired, EngineClient } from "../packages/client/src/index.ts";
import { connectLocal } from "../packages/client/src/node.ts";
import { compareVersion, type CallResponse, type Catalog, type Endpoint, type EngineEvent } from "../packages/protocol/src/index.ts";
import { packageName } from "../packages/engine/src/update/module.ts";
import { createEngineServer } from "../packages/engine/src/core/server.ts";
import { listenHttp } from "../packages/engine/src/core/listen.ts";
import { EventLog } from "../packages/engine/src/core/events.ts";
import { redact } from "../packages/engine/src/core/doctor.ts";
import { Jobs, KEEP_FINISHED } from "../packages/engine/src/core/jobs.ts";
import { mergeLines } from "../packages/engine/src/core/line-diff.ts";
import { fetchWithRetry, netFetch, normalizeProxyUrl, proxyProblem, readResponseBytes, readResponseText, ResponseTooLargeError } from "../packages/engine/src/core/network.ts";
import { Account } from "../packages/engine/src/account/module.ts";
import { removeFileWithRetry } from "../packages/engine/src/engine.ts";
import { download as downloadPluginArchive, fetchReleaseMeta } from "../packages/engine/src/plugins/archive.ts";
import { readIndex as readPluginIndex } from "../packages/engine/src/plugins/market.ts";
import { expandWindowsDrives, findPrograms as findPluginPrograms } from "../packages/engine/src/plugins/programs.ts";
import {
  captureDescendantGroups,
  execProgram,
  isGroupAlive,
  isZombieOrExitingStat,
  killProcessTree,
  mergePath,
  onPath,
  parseProcessList,
  parseRegSubkeys,
  parseRegValue,
  parseShellPath,
  parseWindowsDiscovery,
  parseWindowsPath,
  refreshUserPath,
  shimTarget,
  signalProcessGroup,
  spawnProgram,
  survivingCapturedGroups,
  windowsAppPath,
} from "../packages/engine/src/core/process.ts";
import { isInsidePath, isWithinPath, samePath } from "../packages/engine/src/core/relative.ts";
import { Secret } from "../packages/engine/src/core/secrets.ts";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import { editedSince } from "../packages/engine/src/core/watch.ts";
import { unzip, unzipFile } from "../packages/engine/src/core/zip.ts";
import { archiveCacheDir, clearStaleArchives, sanitizeExportName } from "../packages/engine/src/project/archive.ts";
import { ensurePlayable } from "../packages/engine/src/project/web.ts";
import { findProgram, versionedSubdirs } from "../packages/engine/src/chat/driver.ts";
import { runProgram } from "../packages/engine/src/plugins/programs.ts";
import { authKeyProblem, Config, normalizeServiceUrl, serviceUrlProblem } from "../packages/engine/src/core/config.ts";
import { Cloud } from "../packages/engine/src/share/cloud.ts";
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
    const body = (await response.json()) as { ok: boolean; error: { code: string; retryable: boolean; message: string } };
    expect(body).toMatchObject({ ok: false, error: { code: "unauthorized", retryable: true } });
    expect(body.error.message).toContain("run/endpoint.json");
    expect(body.error.message).not.toContain(engine.token);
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

  test("a throwing progress listener never aborts a running job", async () => {
    const isolated = new Jobs(new EventLog());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = isolated.start("test_prompt", async (_signal, progress) => {
      progress("step 1", { prompt: true });
      await gate;
      progress("step 2", { prompt: true });
      return { text: "still succeeded" };
    });
    const waiting = isolated.wait(started.id, 5_000, {
      onProgress: () => {
        throw new Error("socket write after end");
      },
    });
    release();
    const final = await waiting;
    expect(final.status).toBe("succeeded");
    expect(final.result).toEqual({ text: "still succeeded" });
  });

  test("GET /v1/jobs strips results, byte budget evicts oldest non-generation jobs, and get() enforces expiration", async () => {
    await call("test_echo", { message: "payload-should-not-leak" });
    const { jobs: listed } = (await request("/v1/jobs")).body as unknown as { jobs: { entry: string; result?: unknown }[] };
    expect(listed.some((job) => job.entry === "test_echo")).toBe(true);
    expect(listed.every((job) => job.result === undefined)).toBe(true);

    let now = 1_000_000;
    const bounded = new Jobs(new EventLog(), () => now, 8 * 1024);
    const oldRead = bounded.start("chat_show", async () => ({ text: "a".repeat(3_000) }));
    now += 100;
    const gen = bounded.start("gen_image", async () => ({ text: "g".repeat(2_000) }), {}, { generation: { linked: false }, owner: { chat: "c1", project: "/work/a" } });
    now += 100;
    const newerRead = bounded.start("canvas_board", async () => ({ text: "b".repeat(2_500) }));
    await Promise.all([bounded.wait(oldRead.id, 1_000), bounded.wait(gen.id, 1_000), bounded.wait(newerRead.id, 1_000)]);
    // Same chat ID in another project (or missing project) cannot list, read, cancel, or link another project's job.
    expect(bounded.forChat({ chat: "c1", project: "/work/a" }, gen.id)?.state.id).toBe(gen.id);
    expect(bounded.forChat({ chat: "c1", project: "/work/b" }, gen.id)).toBeUndefined();
    expect(bounded.forChat({ chat: "c1", project: "/work/a/nested" }, gen.id)).toBeUndefined();
    expect(bounded.forChat({ chat: "c1" }, gen.id)).toBeUndefined();
    expect(bounded.list({ chat: "c1", project: "/work/b" })).toEqual([]);
    expect(bounded.list({ chat: "c1" })).toEqual([]);
    expect(() => bounded.get(gen.id, { chat: "c1", project: "/work/b" })).toThrow(/another chat/);
    expect(() => bounded.get(gen.id, { chat: "c1" })).toThrow(/another chat/);
    // Oldest non-generation result is evicted first when aggregate retained bytes exceed the cap.
    expect(() => bounded.get(oldRead.id)).toThrow(/No job/);
    expect(bounded.get(gen.id).status).toBe("succeeded");
    expect(bounded.retainedResultBytes).toBeLessThanOrEqual(8 * 1024);
    // Expiration is enforced on direct get() without needing a subsequent list() or start().
    now += 7 * 60 * 60_000;
    expect(() => bounded.get(gen.id)).toThrow(/No job/);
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

  test("config.changed emits only the changed key name, never its value", async () => {
    const controller = new AbortController();
    const response = await fetch(`${engine.url}/v1/events?since=0`, { headers: { authorization: `Bearer ${engine.token}` }, signal: controller.signal });
    const reader = response.body!.getReader();
    await call("config_set", { key: "telemetry.enabled", value: "off" });
    let text = "";
    while (!text.includes("event: config.changed")) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    const event = text.split("\n\n").find((chunk) => chunk.includes("event: config.changed")) ?? "";
    expect(event).toContain('"data":{"key":"telemetry.enabled"}');
    expect(event).not.toContain('"off"');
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
    // Reconnecting after a restart with a higher `since` still flushes headers immediately instead of waiting for the 15 s heartbeat.
    for await (const _ of again.events({ since: 999, stallMs: 100, onOpen: (info) => opened.push(info) }));
    expect(opened[1]!.boot).not.toBe(opened[0]!.boot);
  });

  test("aborts the underlying fetch on stall, early break, and pre-aborted signals so connections close cleanly", async () => {
    const responses = new Set<ServerResponse>();
    const srv = createServer((req, res) => {
      responses.add(res);
      res.on("close", () => responses.delete(res));
      if (req.url?.includes("since=999")) return;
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

      // A server that never sends response headers also aborts cleanly at stallMs instead of hanging forever.
      const started = Date.now();
      for await (const _ of client.events({ since: 999, stallMs: 120 }));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(true);
      await expect.poll(() => responses.size, { timeout: 2_000 }).toBe(0);

      // Breaking out of the async iterator early also aborts fetch and closes the server connection.
      for await (const _ of client.events()) break;
      expect(signals).toHaveLength(3);
      expect(signals[2]?.aborted).toBe(true);
      await expect.poll(() => responses.size, { timeout: 2_000 }).toBe(0);

      // A pre-aborted caller signal returns cleanly without opening a request.
      const already = new AbortController();
      already.abort();
      const seen: EngineEvent[] = [];
      for await (const event of client.events({ signal: already.signal })) seen.push(event);
      expect(seen).toEqual([]);
      expect(signals).toHaveLength(3);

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
      expect(signals[3]?.aborted).toBe(true);
    } finally {
      for (const res of responses) res.destroy();
      srv.close();
    }
  });

  test("EventLog enforces byte budgets and SSE replay never leaks subscribers on disconnect or backpressure", async () => {
    const bounded = new EventLog({ maxCount: 100, maxBytes: 4 * 1024 });
    for (let i = 0; i < 20; i++) bounded.publish("chat.item", { text: "x".repeat(400) });
    expect(bounded.recentBytes).toBeLessThanOrEqual(4 * 1024);
    expect(bounded.oldest).toBeGreaterThan(1);
    expect(bounded.since(0).at(-1)?.id).toBe(20);

    // Real engine server replay across a >4 MiB backlog: healthy readers receive every event in order, and early
    // disconnects or slow sockets leave zero leaked subscribers.
    const events = new EventLog();
    const catalog = new EntryCatalog("test");
    const jobs = new Jobs(events);
    const server = createEngineServer({ catalog, jobs, events, token: "sse-token", home });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const payload = "a".repeat(4096);
    for (let i = 0; i < 1_050; i++) events.publish("chat.item", { payload });
    try {
      // Early disconnect mid-replay must not leave any subscriber behind.
      const abort = new AbortController();
      const first = await fetch(`http://127.0.0.1:${port}/v1/events?since=0`, {
        headers: { authorization: "Bearer sse-token" },
        signal: abort.signal,
      });
      await first.body!.getReader().read();
      abort.abort();
      await expect.poll(() => events.subscriberCount, { timeout: 2_000 }).toBe(0);

      // Healthy consumer drains the entire >4 MiB backlog via backpressure-aware replay in strict order.
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/v1/events?since=0`, {
        headers: { authorization: "Bearer sse-token" },
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let count = 0;
      let lastId = 0;
      let buf = "";
      while (count < 1_050) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let cut = buf.indexOf("\n\n");
        while (cut !== -1) {
          const frame = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const idLine = frame.split("\n").find((line) => line.startsWith("id: "));
          if (idLine) {
            const id = Number(idLine.slice(4));
            expect(id).toBeGreaterThan(lastId);
            lastId = id;
            count++;
          }
          cut = buf.indexOf("\n\n");
        }
      }
      controller.abort();
      expect(count).toBe(1_050);
      expect(lastId).toBe(1_050);
      await expect.poll(() => events.subscriberCount, { timeout: 2_000 }).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("empty SSE replay flushes an immediate comment frame with x-accel-buffering: no without advancing cursor", async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      await call("test_echo", { message: "seed" });
      const headProbe = await fetch(`${engine.url}/v1/catalog`, { headers: { authorization: `Bearer ${engine.token}` } });
      const latest = Number(headProbe.headers.get("x-omg-latest"));
      expect(Number.isInteger(latest) && latest > 0).toBe(true);

      const response = await fetch(`${engine.url}/v1/events?since=${latest}`, {
        headers: { authorization: `Bearer ${engine.token}` },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-accel-buffering")).toBe("no");
      expect(Number(response.headers.get("x-omg-latest"))).toBe(latest);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const nextFrame = async (): Promise<string> => {
        for (;;) {
          const cut = buf.indexOf("\n\n");
          if (cut !== -1) {
            const frame = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            return frame;
          }
          const { done, value } = await reader.read();
          if (done) throw new Error("SSE stream closed before next frame");
          buf += decoder.decode(value, { stream: true });
        }
      };

      const firstFrame = await nextFrame();
      expect(firstFrame.startsWith(":")).toBe(true);
      expect(firstFrame).not.toContain("id:");
      expect(firstFrame).not.toContain("event:");
      expect(firstFrame).not.toContain("data:");

      // Emitting a live event must start cleanly at `latest + 1` (the comment frame did not move the cursor).
      await call("config_set", { key: "telemetry.enabled", value: "off" });
      const frames: string[] = [];
      for (;;) {
        const frame = await nextFrame();
        if (frame.startsWith(":")) continue;
        frames.push(frame);
        if (frame.includes("event: config.changed")) break;
      }
      expect(frames[0]).toContain(`id: ${latest + 1}\n`);
      expect(frames.some((frame) => frame.includes("event: config.changed"))).toBe(true);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }

    // Disconnecting immediately after an empty-replay comment frame leaves zero leaked EventLog subscribers.
    const isolatedEvents = new EventLog();
    const isolatedServer = createEngineServer({ catalog: new EntryCatalog("test"), jobs: new Jobs(isolatedEvents), events: isolatedEvents, token: "empty-sse", home });
    await new Promise<void>((resolve) => isolatedServer.listen(0, "127.0.0.1", resolve));
    const isolatedPort = (isolatedServer.address() as AddressInfo).port;
    const isolatedAbort = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${isolatedPort}/v1/events?since=0`, {
        headers: { authorization: "Bearer empty-sse" },
        signal: isolatedAbort.signal,
      });
      const firstChunk = new TextDecoder().decode((await res.body!.getReader().read()).value);
      expect(firstChunk).toContain(": connected\n\n");
      isolatedAbort.abort();
      await expect.poll(() => isolatedEvents.subscriberCount, { timeout: 2_000 }).toBe(0);
    } finally {
      isolatedAbort.abort();
      await new Promise<void>((resolve) => isolatedServer.close(() => resolve()));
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

  test("rejects RE2-incompatible JSON Schema regex patterns and validates repository names", () => {
    const catalog = () => new EntryCatalog("x");
    for (const bad of ["^(?!\\.\\.?$)[a-z]+$", "^(?=a)a$", "(?<=a)b", "(?<!a)b", "(?<name>a)", "(?>a)", "(a)\\1", "\\k<name>", "[unclosed", "[]", "[^]", "[^](?!foo)"]) {
      expect(re2PatternProblem(bad)).toBeTruthy();
      expect(() => catalog().register(entry("bad", ["bad"], Type.Object({ value: Type.String({ pattern: bad }) })))).toThrow(/schema \/properties\/value pattern/);
    }
    // Nested schema constructs (allOf / items / tuple items / patternProperties) are checked too; data defaults are ignored.
    expect(schemaPatternProblem({ type: "object", properties: { list: { type: "array", items: { type: "string", pattern: "(?!x)y" } } } })).toMatch(/\/properties\/list\/items/);
    expect(schemaPatternProblem({ type: "object", properties: { pair: { type: "array", items: [{ type: "string" }, { type: "string", pattern: "(?!x)y" }] } } })).toMatch(/\/properties\/pair\/items\/1/);
    expect(schemaPatternProblem({ type: "object", patternProperties: { "^(?!foo)": { type: "string" } } })).toMatch(/\/patternProperties/);
    expect(schemaPatternProblem({ type: "object", properties: { text: { type: "string", default: "(?!not-a-regex)" } } })).toBeUndefined();
    for (const good of [REPOSITORY_NAME_PATTERN, "^(?:a|b)+$", "^[(?!]+$", "^\\(?!literal\\)$", "^[A-Za-z0-9_-]{1,64}$"]) {
      expect(re2PatternProblem(good)).toBeUndefined();
    }
    expect(() => catalog().register(entry("ok", ["ok"], Type.Object({ repo: Type.String({ pattern: REPOSITORY_NAME_PATTERN }) })))).not.toThrow();

    for (const valid of ["a", "my-repo_1.2", ".github", "..dots", "...", "a".repeat(100)]) expect(isValidRepositoryName(valid)).toBe(true);
    for (const invalid of ["", ".", "..", "a/b", "bad space", "a".repeat(101)]) expect(isValidRepositoryName(invalid)).toBe(false);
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

  test("normalizeProxyUrl prepends http:// to bare host:port values while still rejecting unsupported schemes", async () => {
    expect(normalizeProxyUrl("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl("  localhost:7890  ")).toBe("http://localhost:7890");
    expect(normalizeProxyUrl("user:pass@127.0.0.1:7890")).toBe("http://user:pass@127.0.0.1:7890");
    expect(normalizeProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl("https://proxy.example.com:8443")).toBe("https://proxy.example.com:8443");
    expect(normalizeProxyUrl("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(proxyProblem("127.0.0.1:7890")).toBeUndefined();
    expect(proxyProblem("localhost:7890")).toBeUndefined();
    expect(proxyProblem("http://127.0.0.1:7890")).toBeUndefined();
    expect(proxyProblem("https://proxy.example.com:8443")).toBeUndefined();
    expect(proxyProblem("socks5://127.0.0.1:1080")).toContain("SOCKS isn't supported");
    expect(proxyProblem("   ")).toContain("isn't an address");

    const before = process.env.HTTPS_PROXY;
    try {
      const set = await call("config_set", { key: "network.proxy", value: "  localhost:7890 " });
      expect(set.body).toMatchObject({ ok: true, result: { text: "network.proxy = http://localhost:7890", data: { value: "http://localhost:7890" } } });
      expect(process.env.HTTPS_PROXY).toBe("http://localhost:7890");
    } finally {
      await call("config_unset", { key: "network.proxy" });
      expect(process.env.HTTPS_PROXY).toBe(before);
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

  test("netFetch strips auth headers on cross-origin redirects and preserves Request semantics without a proxy", async () => {
    const targetReqs: { method?: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    const target = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      targetReqs.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/dest`;
    const sameOriginReqs: { method?: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    const pendingResponses: import("node:http").ServerResponse[] = [];
    const source = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/hang") {
        pendingResponses.push(res);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (reqUrl.pathname === "/echo") {
        res.writeHead(200).end(Buffer.concat(chunks).toString("utf8"));
        return;
      }
      if (reqUrl.pathname === "/rel-start") {
        res.writeHead(307, { location: "/rel-dest" }).end();
        return;
      }
      if (reqUrl.pathname === "/rel-dest") {
        sameOriginReqs.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200).end("same-origin-ok");
        return;
      }
      if (reqUrl.pathname === "/temp-307") {
        res.writeHead(307, { location: targetUrl }).end();
        return;
      }
      if (reqUrl.pathname === "/perm-308") {
        res.writeHead(308, { location: targetUrl }).end();
        return;
      }
      if (reqUrl.pathname === "/see-other") {
        res.writeHead(303, { location: targetUrl }).end();
        return;
      }
      res.writeHead(302, { location: targetUrl }).end();
    });
    await new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve));
    const sourceOrigin = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
    try {
      // 1. Cross-origin 302 strips authorization, x-api-key, x-goog-api-key, and POST body headers on GET rewrite.
      const response = await netFetch(`${sourceOrigin}/start`, {
        method: "POST",
        body: "payload",
        headers: {
          authorization: "Bearer top-secret",
          "x-api-key": "anthropic-secret",
          "x-goog-api-key": "google-secret",
          "content-type": "text/plain",
          "content-encoding": "identity",
          "content-language": "en",
          "content-location": "/orig",
        },
      });
      expect(response.status).toBe(200);
      expect(targetReqs[0]?.method).toBe("GET");
      expect(targetReqs[0]?.headers.authorization).toBeUndefined();
      expect(targetReqs[0]?.headers["x-api-key"]).toBeUndefined();
      expect(targetReqs[0]?.headers["x-goog-api-key"]).toBeUndefined();
      expect(targetReqs[0]?.headers["content-type"]).toBeUndefined();
      expect(targetReqs[0]?.headers["content-encoding"]).toBeUndefined();
      expect(targetReqs[0]?.headers["content-language"]).toBeUndefined();
      expect(targetReqs[0]?.headers["content-location"]).toBeUndefined();

      // 2. Cross-origin 303 on HEAD preserves HEAD method and strips auth headers.
      const headRes = await netFetch(`${sourceOrigin}/see-other`, {
        method: "HEAD",
        headers: { "x-api-key": "anthropic-secret" },
      });
      expect(headRes.status).toBe(200);
      expect(targetReqs[1]?.method).toBe("HEAD");
      expect(targetReqs[1]?.headers["x-api-key"]).toBeUndefined();

      // 3. Authenticated Request input consumes `bodyUsed` synchronously and preserves body across 200, cross-origin 307/308 (stripping auth), and same-origin relative 307 (keeping auth).
      const echoReq = new Request(`${sourceOrigin}/echo`, {
        method: "POST",
        body: "stream-body",
        headers: { "x-api-key": "anthropic-secret" },
      });
      const echoedPromise = netFetch(echoReq);
      expect(echoReq.bodyUsed).toBe(true);
      const echoed = await echoedPromise;
      expect(echoed.status).toBe(200);
      expect(await echoed.text()).toBe("stream-body");

      const redir307 = await netFetch(
        new Request(`${sourceOrigin}/temp-307`, {
          method: "POST",
          body: "replay-307",
          headers: { "x-api-key": "anthropic-secret" },
        }),
      );
      expect(redir307.status).toBe(200);
      expect(targetReqs[2]?.method).toBe("POST");
      expect(targetReqs[2]?.body).toBe("replay-307");
      expect(targetReqs[2]?.headers["x-api-key"]).toBeUndefined();

      const redir308 = await netFetch(
        new Request(`${sourceOrigin}/perm-308`, {
          method: "POST",
          body: "replay-308",
          headers: { "x-goog-api-key": "google-secret" },
        }),
      );
      expect(redir308.status).toBe(200);
      expect(targetReqs[3]?.method).toBe("POST");
      expect(targetReqs[3]?.body).toBe("replay-308");
      expect(targetReqs[3]?.headers["x-goog-api-key"]).toBeUndefined();

      const relRes = await netFetch(
        new Request(`${sourceOrigin}/rel-start`, {
          method: "POST",
          body: "same-origin-body",
          headers: { "x-api-key": "anthropic-secret" },
        }),
      );
      expect(relRes.status).toBe(200);
      expect(sameOriginReqs[0]?.method).toBe("POST");
      expect(sameOriginReqs[0]?.body).toBe("same-origin-body");
      expect(sameOriginReqs[0]?.headers["x-api-key"]).toBe("anthropic-secret");

      // 4. redirect: "manual", redirect: "error", and inherited AbortSignal are honored on authenticated Requests.
      const manual = await netFetch(
        new Request(`${sourceOrigin}/start`, {
          redirect: "manual",
          headers: { "x-goog-api-key": "google-secret" },
        }),
      );
      expect(manual.status).toBe(302);

      await expect(
        netFetch(
          new Request(`${sourceOrigin}/start`, {
            redirect: "error",
            headers: { "x-api-key": "anthropic-secret" },
          }),
        ),
      ).rejects.toThrow();

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        netFetch(
          new Request(`${sourceOrigin}/echo`, {
            signal: aborted.signal,
            headers: { "x-api-key": "anthropic-secret" },
          }),
        ),
      ).rejects.toThrow();
      await expect(
        netFetch(
          new Request(`${sourceOrigin}/echo`, {
            method: "POST",
            body: "never-sent",
            signal: aborted.signal,
            headers: { "x-api-key": "anthropic-secret" },
          }),
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      await expect(
        netFetch(
          new Request(`${sourceOrigin}/echo`, {
            method: "POST",
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("never-sent-stream"));
                controller.close();
              },
            }),
            duplex: "half",
            signal: aborted.signal,
            headers: { "x-api-key": "anthropic-secret" },
          } as RequestInit),
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      const inFlight = new AbortController();
      const abortTimer = setTimeout(() => inFlight.abort(), 30);
      try {
        await expect(
          netFetch(
            new Request(`${sourceOrigin}/hang`, {
              method: "POST",
              body: "in-flight-body",
              signal: inFlight.signal,
              headers: { "x-api-key": "anthropic-secret" },
            }),
          ),
        ).rejects.toMatchObject({ name: "AbortError" });
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      for (const res of pendingResponses) res.destroy();
      await new Promise<void>((resolve) => source.close(() => resolve()));
      await new Promise<void>((resolve) => target.close(() => resolve()));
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
          { k: "unc.exe", v: "\\\\attacker\\share\\unc.exe" },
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
    expect(windowsAppPath("unc", discovered!.appPaths)).toBeUndefined();
    expect(parseWindowsDiscovery("not-json")).toBeUndefined();

    // Manifest paths anchored at C:/ expand across fixed drives; non-C: and POSIX paths stay literal.
    expect(expandWindowsDrives("C:/Program Files/Blender Foundation/Blender */blender.exe", ["C:", "E:", "c:"])).toEqual([
      "C:/Program Files/Blender Foundation/Blender */blender.exe",
      "E:/Program Files/Blender Foundation/Blender */blender.exe",
    ]);
    expect(expandWindowsDrives("E:/Custom/blender.exe", ["C:", "E:"])).toEqual(["E:/Custom/blender.exe"]);
    expect(expandWindowsDrives("/usr/bin/blender", ["C:", "E:"])).toEqual(["/usr/bin/blender"]);

    // Plugin program lookup falls back to Windows App Paths when not on PATH, skips POSIX /... paths on Windows, and lets pointed overrides win.
    const appPathDir = path.join(home, "reg-app");
    mkdirSync(appPathDir, { recursive: true });
    const regExe = path.join(appPathDir, "blender.exe");
    writeFileSync(regExe, "");
    const regMap = new Map([["blender.exe", regExe]]);
    const findList = process.platform === "win32" ? [regExe.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/"), "blender"] : ["blender"];
    expect(findPluginPrograms({ about: "Blender", find: findList }, undefined, { Path: "" }, "win32", { drives: ["C:"], appPaths: regMap })).toEqual([regExe]);
    const pointedExe = path.join(quotedBin, "tool.exe");
    expect(
      findPluginPrograms({ about: "Blender", find: ["blender"], pointed: pointedExe }, undefined, { Path: "" }, "win32", { drives: ["C:"], appPaths: regMap }),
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

      // A degraded `-lc` fallback after an interactive `-ilc` failure must keep the good interactive PATH intact and retry quickly (not lock out for 5 min).
      const degradedZsh = path.join(shellDir, "bash");
      writeFileSync(
        degradedZsh,
        `#!/bin/sh\ncase "$1" in\n  -ilc) exit 1 ;;\n  -lc) PATH="/usr/bin:/bin"; export PATH; shift; /bin/sh -c "$1" ;;\nesac\n`,
        { mode: 0o755 },
      );
      process.env.SHELL = degradedZsh;
      await refreshUserPath({ force: true });
      expect(onPath("omg-probe-tool")).toBe(tool);
      const baseNow = performance.now();
      const nowSpy = vi.spyOn(performance, "now").mockReturnValue(baseNow + 20_000);
      try {
        const retried = refreshUserPath();
        expect(retried).toBeDefined();
        await retried;
      } finally {
        nowSpy.mockRestore();
      }
      expect(onPath("omg-probe-tool")).toBe(tool);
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

  test("listenHttp keeps a persistent error listener after binding so post-bind server errors never crash the process", async () => {
    const seen: string[] = [];
    const srv = createServer((_req, res) => res.end("ok"));
    try {
      const port = await listenHttp(srv, "127.0.0.1", 0, (cause) => seen.push(cause.message));
      expect(port).toBeGreaterThan(0);
      expect(() => srv.emit("error", new Error("transient socket drop"))).not.toThrow();
      expect(seen).toEqual(["transient socket drop"]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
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
      "query-secret https://api.example.com/v1?api_key=secret123&model=gpt-5#top",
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
    expect(clean).toContain("query-secret https://api.example.com/v1?api_key=[removed]&model=gpt-5#top");
    expect(clean).toContain("ssh://git@github.com/org/repo.git");
    for (const leaked of ["s3cr3tPass", ":secret@", "secret123", "AIzaSyD", "ghp_", "gho_", "github_pat_", "gsk_", "xai-", "r8_", "msy_", "tsk_"]) {
      expect(clean).not.toContain(leaked);
    }

    // Doctor bundle also redacts a standalone occurrence of the configured network.proxy password (including schemeless host:port values).
    await call("config_set", { key: "network.proxy", value: "pat:hunter2@127.0.0.1:8888" });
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

  test("main.ts ignores EPIPE on closed stdout/stderr pipes instead of crashing", async () => {
    const epipeHome = mkdtempSync(path.join(os.tmpdir(), "omg-epipe-"));
    const entry = path.resolve(import.meta.dirname, "../packages/engine/src/main.ts");
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [entry, "serve", "--home", epipeHome, "--port", "0"], {
      env: { ...process.env, OMG_NO_UPDATE_CHECK: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Close our read ends immediately so the engine's startup write to stdout hits a broken pipe (EPIPE).
    child.stdout?.destroy();
    child.stderr?.destroy();
    const endpointFile = path.join(epipeHome, "run/endpoint.json");
    try {
      for (let i = 0; i < 100 && !existsSync(endpointFile) && child.exitCode === null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(existsSync(endpointFile)).toBe(true);
      // Let the post-listen stdout write and its EPIPE error event settle on the child's event loop.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(child.exitCode).toBeNull();
      const client = await connectLocal({ home: epipeHome });
      expect((await client.run("status", {})).text).toContain("Engine");
      await client.run("engine_stop", {});
      const exitCode = await new Promise<number | null>((resolve) =>
        child.exitCode !== null || child.signalCode !== null ? resolve(child.exitCode) : child.once("exit", (code) => resolve(code)),
      );
      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", () => resolve())));
      rmSync(epipeHome, { recursive: true, force: true, maxRetries: 20 });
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

  test("parseProcessList, isGroupAlive, captureDescendantGroups, survivingCapturedGroups, and macOS zombie EPERM handling", async () => {
    const sample = [
      "  100     1    90 Ss   Thu Dec  4 17:00:00 2026",
      "  200   100   200 Ss   Thu Dec  4 17:00:01 2026",
      "  201   200   200 S    Thu Dec  4 17:00:02 2026",
      "  202   201   202 Ss+  Thu Dec  4 17:00:03 2026",
      "  203   202   202 S    Thu Dec  4 17:00:04 2026",
      "  204   100    90 S    Thu Dec  4 17:00:05 2026",
      "  300     1   300 Z    Thu Dec  4 17:00:06 2026",
      "  301     1   301 Z+   Thu Dec  4 17:00:07 2026",
      "  302     1   302 RE   Thu Dec  4 17:00:08 2026",
      "  303     1   303 E    Thu Dec  4 17:00:09 2026",
      "  304     1   304 Z    Thu Dec  4 17:00:10 2026",
      "  305   304   304 S    Thu Dec  4 17:00:11 2026",
      "bad line",
      "",
    ].join("\n");
    const rows = parseProcessList(sample);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toEqual({ pid: 100, ppid: 1, pgid: 90, stat: "Ss", start: "Thu Dec  4 17:00:00 2026" });

    // Zombie / exiting stat detection covers Z, Z+, E, and macOS RE/SE exiting flags.
    for (const stat of ["Z", "Z+", "Zs", "E", "RE", "SE", "UE"]) expect(isZombieOrExitingStat(stat)).toBe(true);
    for (const stat of ["S", "Ss", "R", "R+", "I", "T"]) expect(isZombieOrExitingStat(stat)).toBe(false);

    expect(isGroupAlive(rows, 200)).toBe(true);
    expect(isGroupAlive(rows, 300)).toBe(false);
    expect(isGroupAlive(rows, 301)).toBe(false);
    expect(isGroupAlive(rows, 302)).toBe(false);
    expect(isGroupAlive(rows, 303)).toBe(false);
    // Group 304 has a zombie leader PLUS a live child 305 -> still alive!
    expect(isGroupAlive(rows, 304)).toBe(true);
    expect(isGroupAlive(rows, 9999)).toBe(false);

    // Captures detached descendant group 202 while excluding root group 200 and engine's own pgid 90 (selfPid 100).
    const captured = captureDescendantGroups(rows, 200, { useGroup: true, selfPid: 100 });
    expect([...captured.keys()]).toEqual([202]);
    expect(captured.get(202)).toEqual([
      { pid: 202, start: "Thu Dec  4 17:00:03 2026" },
      { pid: 203, start: "Thu Dec  4 17:00:04 2026" },
    ]);

    // Refuses to walk descendants if rootPid does not lead its own group (PID reuse guard).
    expect(captureDescendantGroups(rows, 201, { useGroup: true, selfPid: 100 }).size).toBe(0);

    // When the detached group leader has already exited/reaped, still seeds from same-group survivors (pgid === rootPid).
    const leaderGone = rows.filter((row) => row.pid !== 200);
    expect([...captureDescendantGroups(leaderGone, 200, { useGroup: true, selfPid: 100 }).keys()]).toEqual([202]);
    expect(captureDescendantGroups(leaderGone, 200, { useGroup: false, selfPid: 100 }).size).toBe(0);
    expect(captureDescendantGroups(leaderGone, 90, { useGroup: true, selfPid: 100 }).size).toBe(0);

    // survivingCapturedGroups matches (pid, pgid, start) and rejects PID reuse with a different lstart.
    expect(survivingCapturedGroups(rows, captured, 100)).toEqual([202]);
    const reusedRows = rows.map((row) => (row.pgid === 202 ? { ...row, start: "Fri Dec  5 09:00:00 2026" } : row));
    expect(survivingCapturedGroups(reusedRows, captured, 100)).toEqual([]);
    const zombieRows = rows.map((row) => (row.pgid === 202 ? { ...row, stat: "Z+" } : row));
    expect(survivingCapturedGroups(zombieRows, captured, 100)).toEqual([]);

    // signalProcessGroup treats macOS EPERM as "gone" when ps shows only zombie/exiting members, and "refused" otherwise.
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      expect(await signalProcessGroup(300, "SIGKILL", { list: async () => rows })).toBe("gone");
      expect(await signalProcessGroup(301, "SIGKILL", { list: async () => rows })).toBe("gone");
      expect(await signalProcessGroup(302, "SIGKILL", { list: async () => rows })).toBe("gone");
      expect(await signalProcessGroup(303, "SIGKILL", { list: async () => rows })).toBe("gone");
      expect(await signalProcessGroup(9999, "SIGKILL", { list: async () => rows })).toBe("gone");
      expect(await signalProcessGroup(200, "SIGKILL", { list: async () => rows })).toBe("refused");
      expect(await signalProcessGroup(304, "SIGKILL", { list: async () => rows })).toBe("refused");
      expect(await signalProcessGroup(300, "SIGKILL", { list: async () => undefined })).toBe("refused");
    } finally {
      killSpy.mockRestore();
    }
  });

  test.runIf(process.platform !== "win32")("killProcessTree terminates detached grandchildren and escalates to SIGKILL when leader exits early", async () => {
    const pidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    const cleanupPids: number[] = [];
    try {
      // 1. Detached child spawns a grandchild in its own process group (`detached: true` / setsid).
      const parent1 = spawnProgram(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
           console.log(grand.pid);
           setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      cleanupPids.push(parent1.pid!);
      const [line1] = await once(parent1.stdout!, "data");
      const grand1 = Number(String(line1).trim());
      cleanupPids.push(grand1);
      expect(grand1).toBeGreaterThan(0);
      expect(pidAlive(grand1)).toBe(true);

      await killProcessTree(parent1, { graceMs: 300 });
      expect(pidAlive(parent1.pid!)).toBe(false);
      expect(pidAlive(grand1)).toBe(false);

      // 2. Leader exits immediately on SIGTERM while a same-group child AND a detached grandchild ignore SIGTERM -> escalates to SIGKILL.
      const parent2 = spawnProgram(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const stubborn = "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);";
           const sameGroup = spawn(process.execPath, ["-e", stubborn], { stdio: ["ignore", "pipe", "ignore"] });
           const detachedGrand = spawn(process.execPath, ["-e", stubborn], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
           process.on("SIGTERM", () => process.exit(0));
           let ready = 0;
           const onReady = () => { if (++ready === 2) console.log(sameGroup.pid + " " + detachedGrand.pid); };
           sameGroup.stdout.once("data", onReady);
           detachedGrand.stdout.once("data", onReady);
           setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      cleanupPids.push(parent2.pid!);
      const [line2] = await once(parent2.stdout!, "data");
      const [sameGroupPid, detachedGrandPid] = String(line2).trim().split(/\s+/).map(Number);
      cleanupPids.push(sameGroupPid!, detachedGrandPid!);
      expect(pidAlive(sameGroupPid!)).toBe(true);
      expect(pidAlive(detachedGrandPid!)).toBe(true);

      const startedEscalation = performance.now();
      await killProcessTree(parent2, { graceMs: 200 });
      expect(parent2.exitCode).toBe(0);
      expect(performance.now() - startedEscalation).toBeGreaterThanOrEqual(180);
      expect(pidAlive(sameGroupPid!)).toBe(false);
      expect(pidAlive(detachedGrandPid!)).toBe(false);

      // 3. Plugin `runProgram` runs detached on POSIX and tears down its descendant tree on abort.
      const runPidFile = path.join(home, "plugin-grand.pid");
      const controller = new AbortController();
      const running = runProgram(
        process.execPath,
        {
          program: "node",
          args: [
            "-e",
            `const { spawn } = require("node:child_process");
             const fs = require("node:fs");
             const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
             fs.writeFileSync(${JSON.stringify(runPidFile)}, String(grand.pid));
             console.log("ready");
             setInterval(() => {}, 1000);`,
          ],
          options: {},
        },
        home,
        controller.signal,
        (line) => {
          if (line === "ready") controller.abort();
        },
      );
      await expect(running).rejects.toThrow("Cancelled.");
      const pluginGrandPid = Number(readFileSync(runPidFile, "utf8").trim());
      cleanupPids.push(pluginGrandPid);
      expect(pluginGrandPid).toBeGreaterThan(0);
      expect(pidAlive(pluginGrandPid)).toBe(false);

      // 4. On macOS, a zombie group leader that hasn't been reaped yet causes kill(-pgid) to throw EPERM;
      // signalProcessGroup checks `ps` stat (`Z`) and treats the group as "gone".
      if (process.platform === "darwin") {
        const perl = spawnProgram("perl", ["-e", '$| = 1; my $p = fork(); if (!$p) { setpgrp(0, 0); exit 0 } print "$p\\n"; sleep 30'], {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        cleanupPids.push(perl.pid!);
        const [zombieLine] = await once(perl.stdout!, "data");
        const zombiePid = Number(String(zombieLine).trim());
        expect(zombiePid).toBeGreaterThan(0);
        // Wait until the forked child enters zombie state (Z).
        for (let i = 0; i < 40; i++) {
          const check = await execProgram("/bin/ps", ["-o", "stat=", "-p", String(zombiePid)]);
          if (/^\s*Z/.test(check.stdout)) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(await signalProcessGroup(zombiePid, "SIGKILL")).toBe("gone");
        await killProcessTree(perl, { graceMs: 200 });
      }
    } finally {
      for (const pid of cleanupPids) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }, 15_000);

  test("runProgram sanitizes ANSI escapes and credentials in live progress and flushes EOF once", async () => {
    const progress: string[] = [];
    const script = [
      `process.stdout.write("Step \\x1b[31m1\\x1b[0m https://user:live_secret@proxy.local Bearer live_bearer_123456\\n");`,
      `process.stdout.write("Done sk-ant-\\x00hidden_live_999");`,
    ].join("\n");
    const answer = await runProgram(process.execPath, { program: "node", args: ["-e", script], options: {} }, home, new AbortController().signal, (line) => {
      progress.push(line);
    });
    expect(answer).toMatchObject({ exitCode: 0 });
    expect(progress.every((line) => !line.includes("\u001b"))).toBe(true);
    expect(progress.every((line) => !line.includes("live_secret") && !line.includes("live_bearer_123456") && !line.includes("hidden_live_999"))).toBe(true);
    expect(progress).toEqual([
      "Step 1 https://user:[redacted]@proxy.local Bearer [redacted]",
      "Done [redacted]",
    ]);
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
      // Setting a custom key before configuring search.customUrl preserves the key on initial URL assignment.
      search.setKey("custom", "initial-secret");
      config.set("search.customUrl", `${base}/custom-stateful`);
      expect(search.keys().custom).toBe("initial-secret");
      const customResult = await search.search("shaders", "omg", 5, new AbortController().signal);
      expect(customResult).toMatchObject({ provider: "custom", content: "Custom: shaders" });
      expect(customMethods).toEqual(["tools/list", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
      expect(customSessions).toEqual([undefined, undefined, "sess-42", "sess-42", "sess-42"]);

      // Changing path on the same origin keeps the custom key; moving to another origin or unsetting clears it so the token never leaks.
      config.set("search.customUrl", `${base}/custom-v2`);
      expect(search.keys().custom).toBe("initial-secret");
      config.set("search.customUrl", "https://other.example.test/mcp");
      expect(search.keys().custom).toBeUndefined();
      search.setKey("custom", "second-secret");
      config.set("search.customUrl", undefined);
      expect(search.keys().custom).toBeUndefined();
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

  test("mergeLines performs 3-way line merges, preserves line endings/newlines, and rejects conflicts or limit overruns", () => {
    // Fast paths.
    expect(mergeLines("a\n", "a\n", "b\n")).toBe("b\n");
    expect(mergeLines("a\n", "b\n", "a\n")).toBe("b\n");
    expect(mergeLines("a\n", "b\n", "b\n")).toBe("b\n");
    expect(mergeLines("", "", "")).toBe("");

    // Non-overlapping edits merge cleanly.
    const base = "# Game\n\n## Story\nOld story\n\n## Mechanics\nOld jump\n";
    const current = "# Game\n\n## Story\nNew story\n\n## Mechanics\nOld jump\n";
    const incoming = "# Game\n\n## Story\nOld story\n\n## Mechanics\nDouble jump\n";
    expect(mergeLines(base, current, incoming)).toBe("# Game\n\n## Story\nNew story\n\n## Mechanics\nDouble jump\n");

    // Identical overlapping edits converge alongside additional disjoint edits.
    const bothEditedTop = "# Title\n\n## Story\nSame story\n\n## Mechanics\nOld jump\n";
    const bothPlusBottom = "# Title\n\n## Story\nSame story\n\n## Mechanics\nWall jump\n";
    expect(mergeLines(base, bothEditedTop, bothPlusBottom)).toBe("# Title\n\n## Story\nSame story\n\n## Mechanics\nWall jump\n");

    // Identical insertions at the same position converge; different ones conflict.
    expect(mergeLines("a\nb\n", "a\nx\nb\n", "a\nx\nb\n")).toBe("a\nx\nb\n");
    expect(mergeLines("a\nb\n", "a\nx\nb\n", "a\ny\nb\n")).toBeUndefined();
    expect(mergeLines("", "first\n", "second\n")).toBeUndefined();

    // Overlapping or adjacent conflicting edits return undefined.
    expect(mergeLines("a\nb\nc\n", "a\nB1\nc\n", "a\nB2\nc\n")).toBeUndefined();
    expect(mergeLines("a\nb\n", "A\nb\n", "a\nB\n")).toBeUndefined();
    expect(mergeLines("a\nb\nc\n", "", "a\nb\nC\n")).toBeUndefined();

    // Non-overlapping deletions leave empty string when everything is removed cleanly, or keep untouched lines.
    expect(mergeLines("a\nmid\nb\n", "mid\nb\n", "a\nmid\n")).toBe("mid\n");

    // CRLF and trailing newline preservation (including LF incoming from browser textarea against CRLF disk).
    expect(mergeLines("a\r\nb\r\nc\r\n", "A\r\nb\r\nc\r\n", "a\r\nb\r\nC\r\n")).toBe("A\r\nb\r\nC\r\n");
    expect(mergeLines("a\r\nb\r\nc\r\n", "A\r\nb\r\nc\r\n", "a\nb\nC\n")).toBe("A\r\nb\r\nC\r\n");
    expect(mergeLines("a\nb\nc", "A\nb\nc", "a\nb\nC")).toBe("A\nb\nC");
    expect(mergeLines("a\nb\nc", "A\nb\nc", "a\nb\nc\n")).toBe("A\nb\nc\n");

    // Diff limits exceeded (> MAX_EDITS edits) refuses to guess and returns undefined.
    const bigBase = Array.from({ length: 2_200 }, (_, i) => `base-${i}`).join("\n") + "\n";
    const bigCurrent = Array.from({ length: 2_200 }, (_, i) => `cur-${i}`).join("\n") + "\n";
    const bigIncoming = "inc-0\n" + Array.from({ length: 2_199 }, (_, i) => `base-${i + 1}`).join("\n") + "\n";
    expect(mergeLines(bigBase, bigCurrent, bigIncoming)).toBeUndefined();
  });

  test("shimTarget unwraps both native .exe and Node .js npm/pnpm .cmd shims while ignoring non-node wrappers", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omg-shim-"));
    try {
      const exePath = path.join(dir, "node_modules", "opencode-ai", "bin", "opencode.exe");
      const jsPath = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      mkdirSync(path.dirname(exePath), { recursive: true });
      mkdirSync(path.dirname(jsPath), { recursive: true });
      writeFileSync(exePath, "MZ");
      writeFileSync(jsPath, "console.log('hi');\n");

      const exeCmd = path.join(dir, "opencode.cmd");
      writeFileSync(exeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n');
      expect(shimTarget(exeCmd)).toEqual({ file: exePath, args: [] });
      // Absolute path without extension resolves through programAt on Windows.
      expect(shimTarget(path.join(dir, "opencode"), { PATHEXT: ".CMD;.EXE" }, "win32")).toEqual({ file: exePath, args: [] });

      // %~dp0 already ends with a backslash, so no extra `\\` is required; `title ... &` stays in command position.
      const noSlashExeCmd = path.join(dir, "opencode-noslash.cmd");
      writeFileSync(noSlashExeCmd, '@ECHO off\r\ntitle OpenCode & "%~dp0node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n');
      expect(shimTarget(noSlashExeCmd)).toEqual({ file: exePath, args: [] });

      // Empty `_prog` clears the variable and still allows direct .exe unwrapping.
      const clearedProgExeCmd = path.join(dir, "opencode-clear.cmd");
      writeFileSync(clearedProgExeCmd, '@ECHO off\r\nSET "_prog="\r\n"%~dp0\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n');
      expect(shimTarget(clearedProgExeCmd)).toEqual({ file: exePath, args: [] });

      // Non-command-position .exe or .exe shim setting a non-empty `_prog` must not be unwrapped.
      const argExeCmd = path.join(dir, "arg-exe.cmd");
      writeFileSync(argExeCmd, '@ECHO off\r\nwrapper.exe "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n');
      expect(shimTarget(argExeCmd)).toBeUndefined();
      const progExeCmd = path.join(dir, "prog-exe.cmd");
      writeFileSync(progExeCmd, '@ECHO off\r\nSET "_prog=wine"\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n');
      expect(shimTarget(progExeCmd)).toBeUndefined();

      const jsCmd = path.join(dir, "claude.cmd");
      writeFileSync(
        jsCmd,
        '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
      );
      expect(shimTarget(jsCmd)).toEqual({ file: process.execPath, args: [jsPath] });

      // Bundled node.exe next to the shim takes precedence over process.execPath.
      const bundledNode = path.join(dir, "node.exe");
      writeFileSync(bundledNode, "MZ");
      expect(shimTarget(jsCmd)).toEqual({ file: bundledNode, args: [jsPath] });

      // Non-node wrapper (`SET "_prog=sh"`) is left alone.
      const shCmd = path.join(dir, "shell.cmd");
      writeFileSync(shCmd, '@ECHO off\r\nSET "_prog=sh"\r\n"%_prog%" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
      expect(shimTarget(shCmd)).toBeUndefined();

      // Missing target returns undefined.
      const brokenCmd = path.join(dir, "broken.cmd");
      writeFileSync(brokenCmd, '@ECHO off\r\n"%dp0%\\node_modules\\missing\\bin\\app.exe" %*\r\n');
      expect(shimTarget(brokenCmd)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("archive cache and project export", () => {
  test("clearStaleArchives and engine startup sweep leftover files in <home>/cache/archives/", async () => {
    const staleHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-archive-sweep-")));
    try {
      const cache = archiveCacheDir(staleHome);
      mkdirSync(path.join(cache, "export-crashed"), { recursive: true });
      mkdirSync(path.join(cache, "share-crashed"), { recursive: true });
      writeFileSync(path.join(cache, "export-crashed/project.zip"), "partial");
      writeFileSync(path.join(cache, "stray.zip"), "leftover");

      const started = await startEngine({ home: staleHome });
      try {
        for (let tries = 0; tries < 50 && readdirSync(cache).length > 0; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(readdirSync(cache)).toEqual([]);
      } finally {
        await started.close();
      }

      // Direct clearStaleArchives removes new leftovers as well.
      mkdirSync(path.join(cache, "import-leftover"), { recursive: true });
      writeFileSync(path.join(cache, "import-leftover/a.txt"), "x");
      await clearStaleArchives(staleHome);
      expect(readdirSync(cache)).toEqual([]);
    } finally {
      rmSync(staleHome, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("/v1/project-export locks concurrent web builds, cleans up on client abort, and streams ticketed batch exports", async () => {
    await engine.close();
    const realHome = realpathSync(home);
    engine = await startEngine({ home: realHome, modules: [projectModule(), previewModule()] });
    const client = new EngineClient({ url: engine.url, token: engine.token, cwd: realHome });

    // 1. Two projects sharing the same display title + one missing path: catalog project_export --ticket -> one-time GET ?ticket=
    const workspace = path.join(realHome, "games");
    mkdirSync(workspace, { recursive: true });
    const projA = path.join(workspace, "alpha");
    const projB = path.join(workspace, "beta");
    await client.run("project_new", { folder: projA });
    await client.run("project_new", { folder: projB });
    writeFileSync(path.join(projA, "ohmygame.json"), JSON.stringify({ title: "Shared Name" }));
    writeFileSync(path.join(projB, "ohmygame.json"), JSON.stringify({ title: "Shared Name" }));
    writeFileSync(path.join(projA, "alpha.txt"), "from-alpha");
    writeFileSync(path.join(projB, "beta.txt"), "from-beta");

    const missingRoot = path.join(workspace, "does-not-exist");
    const prepared = await client.run("project_export", { roots: [projA, projB, missingRoot], ticket: true });
    const ticketBody = prepared.data as { ticket: string; name: string; bytes: number; exported: string[]; failed: string[] };
    expect(ticketBody.ticket).toBeTruthy();
    expect(ticketBody.name).toBe("ohmygame-projects-2.zip");
    expect(ticketBody.exported).toEqual([projA, projB]);
    expect(ticketBody.failed).toEqual([missingRoot]);
    expect(ticketBody.bytes).toBeGreaterThan(0);

    const redeemed = await fetch(`${engine.url}/v1/project-export?${new URLSearchParams({ ticket: ticketBody.ticket })}`, {
      headers: { authorization: `Bearer ${engine.token}` },
    });
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers.get("content-disposition")).toContain("ohmygame-projects-2.zip");
    const batchZip = path.join(realHome, "batch.zip");
    writeFileSync(batchZip, Buffer.from(await redeemed.arrayBuffer()));
    const batchOut = path.join(realHome, "batch-out");
    const unpacked = await unzipFile(batchZip, batchOut, { maxFiles: 100, maxBytes: 10_000_000 });
    expect(unpacked).toContain("Shared Name/alpha.txt");
    expect(unpacked).toContain("Shared Name-2/beta.txt");
    expect(readFileSync(path.join(batchOut, "Shared Name/alpha.txt"), "utf8")).toBe("from-alpha");
    expect(readFileSync(path.join(batchOut, "Shared Name-2/beta.txt"), "utf8")).toBe("from-beta");

    // Ticket is strictly one-time.
    expect((await fetch(`${engine.url}/v1/project-export?${new URLSearchParams({ ticket: ticketBody.ticket })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);
    // All-unknown roots rejects with not_found.
    await expect(client.run("project_export", { roots: [missingRoot], ticket: true })).rejects.toMatchObject({ body: { code: "not_found" } });
    // Private POST /v1/project-export is not exposed (route() is strictly GET-only).
    expect(
      (await fetch(`${engine.url}/v1/project-export`, {
        method: "POST",
        headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" },
        body: JSON.stringify({ roots: [projA] }),
      })).status,
    ).toBe(404);
    // Multi-project export directly to an output file via the catalog entry.
    const directOut = path.join(realHome, "catalog-batch.zip");
    const directResult = await client.run("project_export", { roots: [projA, projB], file: directOut });
    expect(directResult.data).toMatchObject({ file: directOut, exported: [projA, projB], failed: [] });
    expect(await unzipFile(directOut, path.join(realHome, "catalog-batch-out"), { maxFiles: 100, maxBytes: 10_000_000 })).toEqual(unpacked);

    // Direct GET with repeated root= params also streams the multi-project archive.
    const directBatch = await fetch(`${engine.url}/v1/project-export?${new URLSearchParams([["root", projA], ["root", projB]])}`, {
      headers: { authorization: `Bearer ${engine.token}` },
    });
    expect(directBatch.status).toBe(200);
    const directZip = path.join(realHome, "direct-batch.zip");
    writeFileSync(directZip, Buffer.from(await directBatch.arrayBuffer()));
    expect(await unzipFile(directZip, path.join(realHome, "direct-batch-out"), { maxFiles: 100, maxBytes: 10_000_000 })).toEqual(unpacked);

    // file_write --base must conflict instead of resurrecting a deleted file; base "" still creates a new file.
    const projAClient = new EngineClient({ url: engine.url, token: engine.token, cwd: projA });
    rmSync(path.join(projA, "alpha.txt"));
    await expect(projAClient.run("file_write", { path: "alpha.txt", content: "from-alpha\nmore\n", base: "from-alpha" })).rejects.toMatchObject({ body: { code: "conflict" } });
    expect(existsSync(path.join(projA, "alpha.txt"))).toBe(false);
    await projAClient.run("file_write", { path: "created.txt", content: "brand new", base: "" });
    expect(readFileSync(path.join(projA, "created.txt"), "utf8")).toBe("brand new");

    // sanitizeExportName normalizes Windows reserved names, control chars, and trailing dots/spaces.
    expect(sanitizeExportName("CON.v2")).toBe("_CON.v2");
    expect(sanitizeExportName("  nul  ")).toBe("_nul");
    expect(sanitizeExportName("game\x01:name?. ")).toBe("game__name_");
    expect(sanitizeExportName("...")).toBe("project");

    // compareVersion strips +build metadata and splits on the first hyphen for pre-release tags.
    expect(compareVersion("0.1.0-beta-2", "0.1.0-beta-1")).toBe(1);
    expect(compareVersion("0.1.0-beta-1", "0.1.0-beta-2")).toBe(-1);
    expect(compareVersion("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(compareVersion("1.0.0-alpha-1+meta", "1.0.0")).toBe(-1);

    // 2. Concurrent web export + preview shares ensurePlayable's per-project build lock.
    const built = path.join(workspace, "built-lock");
    mkdirSync(built, { recursive: true });
    writeFileSync(path.join(built, "ohmygame.json"), "{}");
    writeFileSync(path.join(built, "package.json"), JSON.stringify({ scripts: { build: "node build.mjs" } }));
    writeFileSync(
      path.join(built, "build.mjs"),
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
await new Promise((resolve) => setTimeout(resolve, 250));
appendFileSync("builds.log", "1\\n");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<h1>locked</h1>");
`,
    );
    const builtClient = new EngineClient({ url: engine.url, token: engine.token, cwd: built });
    await builtClient.run("project_init", {});
    const [previewResult, webExportRes] = await Promise.all([
      builtClient.run("preview", {}),
      fetch(`${engine.url}/v1/project-export?${new URLSearchParams({ root: built, web: "1" })}`, {
        headers: { authorization: `Bearer ${engine.token}` },
      }),
    ]);
    expect((previewResult.data as { url: string }).url).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):/);
    expect(webExportRes.status).toBe(200);
    const webZip = path.join(realHome, "web-export.zip");
    writeFileSync(webZip, Buffer.from(await webExportRes.arrayBuffer()));
    const webOut = path.join(realHome, "web-out");
    expect(await unzipFile(webZip, webOut, { maxFiles: 20, maxBytes: 1_000_000 })).toEqual(["index.html"]);
    expect(readFileSync(path.join(webOut, "index.html"), "utf8")).toBe("<h1>locked</h1>");
    expect(readFileSync(path.join(built, "builds.log"), "utf8").trim().split("\n")).toHaveLength(1);

    // 2b. When dist/ is already fresh, a concurrent rebuild: true call still rebuilds instead of returning the non-rebuild fast path.
    const freshCtx = { home: realHome, signal: new AbortController().signal, progress: () => {} };
    await Promise.all([
      ensurePlayable(realHome, engine.catalog, built, freshCtx),
      ensurePlayable(realHome, engine.catalog, built, freshCtx, { rebuild: true }),
    ]);
    expect(readFileSync(path.join(built, "builds.log"), "utf8").trim().split("\n")).toHaveLength(2);

    // 3. Aborting /v1/project-export?web=1 mid-build cancels the build and cleans up <home>/cache/archives/.
    const slow = path.join(workspace, "slow-abort");
    mkdirSync(slow, { recursive: true });
    writeFileSync(path.join(slow, "ohmygame.json"), "{}");
    writeFileSync(path.join(slow, "package.json"), JSON.stringify({ scripts: { build: "node slow.mjs" } }));
    writeFileSync(
      path.join(slow, "slow.mjs"),
      `import { mkdirSync, writeFileSync } from "node:fs";
writeFileSync("started.txt", "1");
setTimeout(() => {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/index.html", "<h1>late</h1>");
}, 2000);
`,
    );
    await new EngineClient({ url: engine.url, token: engine.token, cwd: slow }).run("project_init", {});
    const abort = new AbortController();
    const slowFetch = fetch(`${engine.url}/v1/project-export?${new URLSearchParams({ root: slow, web: "1" })}`, {
      headers: { authorization: `Bearer ${engine.token}` },
      signal: abort.signal,
    }).catch(() => undefined);
    for (let tries = 0; tries < 100 && !existsSync(path.join(slow, "started.txt")); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(path.join(slow, "started.txt"))).toBe(true);
    abort.abort();
    await slowFetch;
    const cache = archiveCacheDir(realHome);
    for (let tries = 0; tries < 100 && existsSync(cache) && readdirSync(cache).length > 0; tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(existsSync(cache) ? readdirSync(cache) : []).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(existsSync(path.join(slow, "dist/index.html"))).toBe(false);
  }, 30_000);

  test("readResponseBytes, fetchWithRetry, market/archive retries, and streaming byte caps enforce limits and fail fast on 4xx", async () => {
    const hits = new Map<string, number>();
    let chunkedCount = 0;
    const srv = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0]!;
      const count = (hits.get(pathname) ?? 0) + 1;
      hits.set(pathname, count);
      if (pathname === "/flaky-503") {
        if (count <= 2) return void res.writeHead(503).end("busy");
        return void res.writeHead(200).end("recovered");
      }
      if (pathname === "/flaky-429") {
        if (count === 1) return void res.writeHead(429, { "retry-after": "0" }).end("slow down");
        return void res.writeHead(200).end("ok-after-429");
      }
      if (pathname === "/perm-400") return void res.writeHead(400).end("bad");
      if (pathname === "/perm-401") return void res.writeHead(401).end("unauth");
      if (pathname === "/perm-403") return void res.writeHead(403).end("forbidden");
      if (pathname === "/perm-404") return void res.writeHead(404).end("missing");
      if (pathname === "/chunked-huge") {
        res.writeHead(200, { "transfer-encoding": "chunked" });
        const chunk = Buffer.alloc(1024, 0x78);
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) return clearInterval(timer);
          chunkedCount++;
          res.write(chunk);
          if (chunkedCount >= 64) {
            clearInterval(timer);
            res.end();
          }
        }, 5);
        req.on("close", () => clearInterval(timer));
        return;
      }
      if (pathname === "/plugins/index.json") {
        if (count === 1) return void res.writeHead(503).end("retry");
        const indexBody = Buffer.from(JSON.stringify({ schemaVersion: 3, versions: [], repositories: {}, featured: [] }));
        const digest = createHash("sha256").update(indexBody).digest("hex");
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ latest: "index.v3.json", sha256: digest }));
      }
      if (pathname === "/plugins/index.v3.json") {
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ schemaVersion: 3, versions: [], repositories: {}, featured: [] }));
      }
      if (pathname === "/plugins/huge-pointer.json") {
        res.writeHead(200, { "transfer-encoding": "chunked" });
        const chunk = Buffer.alloc(16 * 1024, 0x61);
        for (let i = 0; i < 8; i++) res.write(chunk);
        return void res.end();
      }
      if (pathname === "/repos/acme/demo/releases/latest") {
        if (count === 1) return void res.writeHead(502).end("bad gateway");
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tag_name: "v1.2.3", tarball_url: `${base}/archive.tar.gz` }));
      }
      if (pathname === "/repos/acme/missing/releases/latest") {
        return void res.writeHead(404).end("{}");
      }
      if (pathname === "/huge-archive.tar.gz") {
        return void res.writeHead(200, { "content-length": String(60 * 1024 * 1024) }).end();
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const prevGh = process.env.OMG_GITHUB_API;
    process.env.OMG_GITHUB_API = base;
    try {
      // 1. Streaming byte cap cancels chunked transfer early without Content-Length and handles null body safely.
      const chunkedRes = await fetch(`${base}/chunked-huge`);
      await expect(readResponseBytes(chunkedRes, 4096, "chunked")).rejects.toThrow(ResponseTooLargeError);
      expect(chunkedCount).toBeLessThan(20);
      expect((await readResponseBytes(new Response(null, { status: 204 }), 1024)).byteLength).toBe(0);
      expect(await readResponseText(new Response("hello"), 1024)).toBe("hello");
      await expect(readResponseText(new Response("too long"), 4, "body")).rejects.toThrow("body is larger than 4 bytes");

      // 2. fetchWithRetry retries 503/429 and fails fast on permanent 4xx (400/401/403/404).
      const recovered = await fetchWithRetry(`${base}/flaky-503`, undefined, { retries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      expect(await recovered.text()).toBe("recovered");
      expect(hits.get("/flaky-503")).toBe(3);

      const after429 = await fetchWithRetry(`${base}/flaky-429`, undefined, { retries: 2, baseDelayMs: 10, maxDelayMs: 50 });
      expect(await after429.text()).toBe("ok-after-429");
      expect(hits.get("/flaky-429")).toBe(2);

      for (const status of [400, 401, 403, 404]) {
        const res = await fetchWithRetry(`${base}/perm-${status}`, undefined, { retries: 2, baseDelayMs: 10, maxDelayMs: 50 });
        expect(res.status).toBe(status);
        await res.body?.cancel();
        expect(hits.get(`/perm-${status}`)).toBe(1);
      }

      // 3. Plugin market index retries transient 503 and rejects oversized chunked pointers.
      const marketHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-market-cap-")));
      try {
        const loaded = await readPluginIndex(marketHome, `${base}/plugins/index.json`, undefined, true);
        expect(loaded.index.plugins).toEqual([]);
        expect(hits.get("/plugins/index.json")).toBe(2);
        await expect(readPluginIndex(marketHome, `${base}/plugins/huge-pointer.json`, undefined, true)).rejects.toThrow(/larger than/);
      } finally {
        rmSync(marketHome, { recursive: true, force: true, maxRetries: 20 });
      }

      // 4. Plugin archive fetchReleaseMeta retries 502, fails fast on 404, and download rejects >50 MB via header/streaming cap.
      const meta = await fetchReleaseMeta("acme", "demo");
      expect(meta).toMatchObject({ status: 200, tag: "v1.2.3", version: "1.2.3" });
      expect(hits.get("/repos/acme/demo/releases/latest")).toBe(2);
      await expect(fetchReleaseMeta("acme", "missing")).rejects.toMatchObject({ code: "not_found" });
      expect(hits.get("/repos/acme/missing/releases/latest")).toBe(1);
      await expect(downloadPluginArchive("acme", "demo", undefined, home, { url: `${base}/huge-archive.tar.gz` })).rejects.toMatchObject({
        code: "invalid_input",
        message: "The plugin's archive is larger than 50 MB",
      });
    } finally {
      if (prevGh === undefined) delete process.env.OMG_GITHUB_API;
      else process.env.OMG_GITHUB_API = prevGh;
      srv.closeAllConnections();
      srv.close();
    }
  });

  test("Account unwraps network failures via fetchErrorReason with a network.proxy hint and never leaks secrets", async () => {
    const acctHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-acct-net-")));
    try {
      const config = new Config(acctHome);
      config.set("auth.url", "https://auth.example.test");
      config.set("auth.key", "sb_publishable_test");
      config.set("cloud.url", "https://cloud.example.test");

      // 1. Nested undici-style fetch error with proxy password + auth secret echoed in cause.
      const failingFetch: typeof fetch = async () => {
        const cause = Object.assign(new Error("connect ECONNREFUSED https://pat:superSecretPass@127.0.0.1:7890 with tok-secret-999"), {
          code: "ECONNREFUSED",
        });
        throw Object.assign(new TypeError("fetch failed"), { cause });
      };
      const account = new Account(acctHome, config, failingFetch);
      await expect(account.sendCode("pat@example.com")).rejects.toMatchObject({
        code: "unavailable",
        retryable: true,
        message: expect.stringMatching(/ECONNREFUSED[\s\S]*network\.proxy/),
      });
      try {
        await account.sendCode("pat@example.com");
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain("superSecretPass");
        expect(msg).toContain("https://pat:***@127.0.0.1:7890");
      }

      // 2. TimeoutError surfaces "timed out" + network.proxy hint.
      const timingOutFetch: typeof fetch = async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      };
      const timedAccount = new Account(acctHome, config, timingOutFetch);
      await expect(timedAccount.sendCode("pat@example.com")).rejects.toMatchObject({
        code: "unavailable",
        retryable: true,
        message: expect.stringMatching(/timed out[\s\S]*network\.proxy/),
      });

      // 3. Cloud rename network error unwraps cause, hints network.proxy, and never leaks the bearer access token.
      const prevKeychain = process.env.OMG_KEYCHAIN;
      process.env.OMG_KEYCHAIN = "file";
      try {
        writeFileSync(
          path.join(acctHome, "account.json"),
          JSON.stringify({
            version: 1,
            service: "https://auth.example.test",
            accessToken: "secret-access-token-xyz",
            refreshToken: "secret-refresh-token-xyz",
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            user: { id: "u1", name: "Pat" },
          }),
          { mode: 0o600 },
        );
        const cloudFailFetch: typeof fetch = async () => {
          const cause = Object.assign(new Error("getaddrinfo ENOTFOUND cloud.example.test (Bearer secret-access-token-xyz)"), {
            code: "ENOTFOUND",
          });
          throw Object.assign(new TypeError("fetch failed"), { cause });
        };
        const cloudAccount = new Account(acctHome, config, cloudFailFetch);
        let caught: Error | undefined;
        try {
          await cloudAccount.rename("Captain Pat");
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeDefined();
        expect(caught!.message).toContain("ENOTFOUND");
        expect(caught!.message).toContain("network.proxy");
        expect(caught!.message).not.toContain("secret-access-token-xyz");
      } finally {
        if (prevKeychain === undefined) delete process.env.OMG_KEYCHAIN;
        else process.env.OMG_KEYCHAIN = prevKeychain;
      }
    } finally {
      rmSync(acctHome, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("engine lock retries transient Windows EPERM/EBUSY removals and reclaims stale locks from recycled live PIDs via /v1/health", async () => {
    // 1. removeFileWithRetry retries transient EPERM and EBUSY failures before succeeding, and fails fast on non-transient errors.
    let tries = 0;
    removeFileWithRetry("ignored.lock", {
      retries: 5,
      delayMs: 1,
      remove: () => {
        tries++;
        if (tries === 1) throw Object.assign(new Error("locked"), { code: "EPERM" });
        if (tries === 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    expect(tries).toBe(3);

    let fatalTries = 0;
    expect(() =>
      removeFileWithRetry("ignored.lock", {
        retries: 5,
        delayMs: 1,
        remove: () => {
          fatalTries++;
          throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
        },
      }),
    ).toThrow("is a directory");
    expect(fatalTries).toBe(1);

    // 2. Spawn an unrelated live dummy process to simulate a recycled OS PID.
    const { spawn } = await import("node:child_process");
    const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((resolve) => dummy.once("spawn", resolve));
    const pidReuseHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-pid-reuse-")));
    mkdirSync(path.join(pidReuseHome, "run"), { recursive: true });
    const dummyServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, pid: dummy.pid! + 9999 }));
    });
    await new Promise<void>((resolve) => dummyServer.listen(0, "127.0.0.1", resolve));
    const wrongServerUrl = `http://127.0.0.1:${(dummyServer.address() as AddressInfo).port}`;
    try {
      // 2a. Recycled live PID + endpoint.json pointing to a dead port -> /v1/health fails immediately -> reclaims lock and starts!
      writeFileSync(path.join(pidReuseHome, "run/engine.lock"), `${dummy.pid}\n`);
      writeFileSync(
        path.join(pidReuseHome, "run/endpoint.json"),
        JSON.stringify({ protocolVersion: 1, url: "http://127.0.0.1:1", token: "stale", pid: dummy.pid, startedAt: new Date().toISOString() }),
      );
      const started1 = await startEngine({ home: pidReuseHome });
      await started1.close();

      // 2b. Recycled live PID + endpoint.json pointing to a server answering a different PID -> reclaims lock and starts!
      writeFileSync(path.join(pidReuseHome, "run/engine.lock"), `${dummy.pid}\n`);
      writeFileSync(
        path.join(pidReuseHome, "run/endpoint.json"),
        JSON.stringify({ protocolVersion: 1, url: wrongServerUrl, token: "stale", pid: dummy.pid, startedAt: new Date().toISOString() }),
      );
      const started2 = await startEngine({ home: pidReuseHome });
      await started2.close();

      // 2c. Recycled live PID + no endpoint.json + aged lock file -> reclaims lock immediately and starts!
      const lockPath = path.join(pidReuseHome, "run/engine.lock");
      writeFileSync(lockPath, `${dummy.pid}\n`);
      const past = new Date(Date.now() - 10_000);
      utimesSync(lockPath, past, past);
      const started3 = await startEngine({ home: pidReuseHome });
      // While started3 is genuinely running and answering /v1/health, a second engine is still refused!
      await expect(startEngine({ home: pidReuseHome })).rejects.toBeInstanceOf(EngineRunningError);
      await started3.close();
    } finally {
      dummyServer.closeAllConnections();
      dummyServer.close();
      dummy.kill();
      await new Promise<void>((resolve) => (dummy.exitCode !== null || dummy.signalCode !== null ? resolve() : dummy.once("exit", () => resolve())));
      rmSync(pidReuseHome, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("service URL settings normalize bare domains, reject malformed inputs/secret auth keys, and redact sb_secret_ keys", async () => {
    expect(normalizeServiceUrl("cloud.example.test")).toBe("https://cloud.example.test");
    expect(normalizeServiceUrl("  cloud.example.test/  ")).toBe("https://cloud.example.test");
    expect(normalizeServiceUrl("localhost:8787/")).toBe("http://localhost:8787");
    expect(normalizeServiceUrl("127.0.0.1:4399")).toBe("http://127.0.0.1:4399");
    expect(serviceUrlProblem("cloud.url", "cloud.example.test")).toBeUndefined();
    expect(serviceUrlProblem("cloud.url", "not a valid host")).toContain("http(s) URL");
    expect(serviceUrlProblem("games.url", "localhost:8787", { httpsOnly: true })).toContain("https://");

    const setCloud = await call("config_set", { key: "cloud.url", value: "cloud.example.test/" });
    expect(setCloud.body).toMatchObject({ ok: true, result: { data: { value: "https://cloud.example.test" } } });
    expect((await call("config_set", { key: "cloud.url", value: "not a url" })).body).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect((await call("config_set", { key: "games.url", value: "localhost:8787" })).body).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect((await call("config_set", { key: "auth.key", value: "sb_secret_fake1234567890abcdef" })).body).toMatchObject({
      ok: false,
      error: { code: "invalid_input", message: expect.stringContaining("sb_secret_") },
    });
    const serviceRoleJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url"),
      "sig",
    ].join(".");
    expect(authKeyProblem(serviceRoleJwt)).toContain("service_role");
    expect(authKeyProblem("sb_publishable_test")).toBeUndefined();
    await call("config_unset", { key: "cloud.url" });

    const legacyHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cfg-url-")));
    try {
      writeFileSync(
        path.join(legacyHome, "config.json"),
        JSON.stringify({
          version: 1,
          "cloud.url": "cloud.example.test",
          "auth.url": "auth.example.test/",
          "auth.key": "sb_secret_legacy1234567890abcdef",
        }),
      );
      const legacyCfg = new Config(legacyHome);
      expect(legacyCfg.get("cloud.url")).toEqual({ value: "https://cloud.example.test", from: "file" });
      expect(legacyCfg.get("auth.url")).toEqual({ value: "https://auth.example.test", from: "file" });
      expect(redact("leaked sb_secret_legacy1234567890abcdef in log")).toBe("leaked [removed] in log");

      const legacyAccount = new Account(legacyHome, legacyCfg);
      await expect(legacyAccount.sendCode("pat@example.com")).rejects.toMatchObject({
        code: "invalid_input",
        retryable: false,
      });

      writeFileSync(path.join(legacyHome, "config.json"), JSON.stringify({ version: 1, "cloud.url": "bad host name" }));
      const brokenCloud = new Cloud(new Config(legacyHome), legacyAccount);
      await expect(brokenCloud.community(10)).rejects.toMatchObject({
        code: "invalid_input",
        retryable: false,
      });
    } finally {
      rmSync(legacyHome, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("EntryCatalog caches serialized documents across mutations and findPrograms short-circuits with firstOnly", () => {
    const cat = new EntryCatalog("0.0.0-test");
    const makeEntry = (name: string, cmd: string[]) =>
      defineEntry({ name, command: cmd, summary: name, risk: "read", scope: "global", input: Type.Object({}), async run() { return { text: name }; } });
    cat.replaceGroups([
      { group: "a", entries: [makeEntry("a_one", ["a", "one"])] },
      { group: "b", entries: [makeEntry("b_two", ["b", "two"])] },
    ]);
    expect(cat.size).toBe(2);
    const first = cat.serialized();
    expect(cat.serialized()).toBe(first);
    expect(first.bytes).toBe(Buffer.byteLength(first.json));
    cat.replaceGroup("b", []);
    expect(cat.serialized()).not.toBe(first);
    expect(cat.size).toBe(1);
    const second = cat.serialized();
    cat.register(makeEntry("c_three", ["c", "three"]));
    expect(cat.serialized()).not.toBe(second);
    expect(cat.size).toBe(2);

    const shortDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-prog-first-")));
    try {
      const binA = path.join(shortDir, process.platform === "win32" ? "a.cmd" : "a");
      const binB = path.join(shortDir, process.platform === "win32" ? "b.cmd" : "b");
      writeFileSync(binA, process.platform === "win32" ? "@echo a\r\n" : "#!/bin/sh\necho a\n", { mode: 0o755 });
      writeFileSync(binB, process.platform === "win32" ? "@echo b\r\n" : "#!/bin/sh\necho b\n", { mode: 0o755 });
      const spec = { about: "test", find: [binA, binB] };
      expect(findPluginPrograms(spec, undefined, process.env, process.platform)).toEqual([binA, binB]);
      expect(findPluginPrograms(spec, undefined, process.env, process.platform, { firstOnly: true })).toEqual([binA]);
    } finally {
      rmSync(shortDir, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("project_init and project_new validate paths, strip quotes, preserve case-variant metadata, and roll back cleanly", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-import-hardening-")));
    const engineHome = path.join(dir, "home");
    const running = await startEngine({ home: engineHome, modules: [projectModule()] });
    const client = (cwd?: string) => new EngineClient({ url: running.url, token: running.token, ...(cwd ? { cwd } : {}) });
    try {
      // Quoted folder path works for project_init.
      const game = path.join(dir, "my-game");
      mkdirSync(game);
      const initResult = await client(`"${game}"`).run("project_init", {});
      expect((initResult.data as { root: string; created: boolean }).root).toBe(game);

      // Regular file is rejected with invalid_input instead of ENOTDIR 500.
      const plainFile = path.join(dir, "not-a-folder.txt");
      writeFileSync(plainFile, "hi");
      await expect(client(plainFile).run("project_init", {})).rejects.toMatchObject({ body: { code: "invalid_input" } });

      // Filesystem root is rejected for both project_init and project_new.
      const fsRoot = path.parse(dir).root;
      await expect(client(fsRoot).run("project_init", {})).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client(dir).run("project_new", { folder: fsRoot })).rejects.toMatchObject({ body: { code: "invalid_input" } });

      // Skill Studio internal sandbox cannot be initialized/opened or copied as a standalone project.
      const sandbox = path.join(dir, "studio", "sandbox");
      mkdirSync(sandbox, { recursive: true });
      writeFileSync(path.join(sandbox, "ohmygame.json"), JSON.stringify({ sandbox: true }));
      await expect(client(sandbox).run("project_init", {})).rejects.toMatchObject({ body: { code: "invalid_input" } });
      const sandboxCopy = path.join(dir, "sandbox-copy");
      await expect(client(dir).run("project_new", { folder: sandboxCopy, from: sandbox })).rejects.toMatchObject({
        body: { code: "invalid_input" },
      });
      expect(existsSync(sandboxCopy)).toBe(false);

      // POSIX directories with trailing spaces are preserved verbatim by cleanUserPath instead of redirecting.
      if (process.platform !== "win32") {
        const trimmedDir = path.join(dir, "Game");
        const trailingDir = path.join(dir, "Game ");
        mkdirSync(trimmedDir);
        mkdirSync(trailingDir);
        expect(cleanUserPath(trailingDir)).toBe(trailingDir);
        expect(cleanUserPath("Game ", dir)).toBe("Game ");
      }

      // Windows userHome prefers USERPROFILE over POSIX-style Git Bash HOME while keeping Windows HOME overrides.
      const prevHome = process.env.HOME;
      const prevProfile = process.env.USERPROFILE;
      try {
        process.env.HOME = "/c/Users/Alice";
        process.env.USERPROFILE = "C:\\Users\\Alice";
        expect(userHome("win32")).toBe("C:\\Users\\Alice");
        process.env.HOME = "C:\\Temp\\TestHome";
        expect(userHome("win32")).toBe("C:\\Temp\\TestHome");
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevProfile;
      }

      // project_new --from strips quotes, skips case-variant .ENV, preserves OhMyGame.json, registers non-missing project, and rolls back cleanly.
      const src = path.join(dir, "src-game");
      mkdirSync(src);
      writeFileSync(path.join(src, "index.html"), "<title>OK</title>");
      writeFileSync(path.join(src, ".ENV"), "SECRET=1");
      writeFileSync(path.join(src, "OhMyGame.json"), JSON.stringify({ title: "Preserved" }));
      const dst = path.join(dir, "dst-game");
      await client(dir).run("project_new", { folder: `"${dst}"`, from: `"${src}"` });
      expect(existsSync(path.join(dst, ".ENV"))).toBe(false);
      expect(existsSync(path.join(dst, "ohmygame.json"))).toBe(true);
      expect(JSON.parse(readFileSync(path.join(dst, "OhMyGame.json"), "utf8"))).toEqual({ title: "Preserved" });
      const listed = (await client(dir).run("project_list", {})).data as { projects: { root: string; missing?: boolean }[] };
      const imported = listed.projects.find((each) => each.root === dst);
      expect(imported).toBeDefined();
      expect(imported?.missing).toBeFalsy();

      // Share-state deduplication honors cloud origin + publisherId and handles UTF-8 BOM via core/stored.
      const published = path.join(dir, "published-game");
      mkdirSync(path.join(published, ".ohmygame"), { recursive: true });
      writeFileSync(path.join(published, "index.html"), "<title>Pub</title>");
      writeFileSync(path.join(published, "ohmygame.json"), "{}\n");
      const shareRecord = { version: 1, cloud: "https://ohmygame.ai", publisherId: "u1", gameId: "g-shared", title: "Pub", url: "https://ohmygame.ai/g/pub", sharedAt: "2027-01-01T00:00:00Z" };
      writeFileSync(path.join(published, ".ohmygame", "share.json"), `\uFEFF${JSON.stringify(shareRecord)}`);
      await client(published).run("project_init", {});

      const sameCloudSrc = path.join(dir, "external-same-cloud");
      mkdirSync(path.join(sameCloudSrc, ".ohmygame"), { recursive: true });
      writeFileSync(path.join(sameCloudSrc, "index.html"), "<title>Same</title>");
      writeFileSync(path.join(sameCloudSrc, ".ohmygame", "share.json"), `\uFEFF${JSON.stringify({ ...shareRecord, cloud: "https://www.ohmygame.ai/" })}`);
      const sameCloudDst = path.join(dir, "imported-same-cloud");
      await client(dir).run("project_new", { folder: sameCloudDst, from: sameCloudSrc });
      expect(existsSync(path.join(sameCloudDst, ".ohmygame", "share.json"))).toBe(false);

      const otherCloudSrc = path.join(dir, "external-other-cloud");
      mkdirSync(path.join(otherCloudSrc, ".ohmygame"), { recursive: true });
      writeFileSync(path.join(otherCloudSrc, "index.html"), "<title>Other</title>");
      writeFileSync(path.join(otherCloudSrc, ".ohmygame", "share.json"), JSON.stringify({ ...shareRecord, cloud: "https://staging.example.com" }));
      const otherCloudDst = path.join(dir, "imported-other-cloud");
      await client(dir).run("project_new", { folder: otherCloudDst, from: otherCloudSrc });
      expect(existsSync(path.join(otherCloudDst, ".ohmygame", "share.json"))).toBe(true);

      // Concurrent imports to the same destination serialize so the losing call never deletes the winner's files.
      const raceDst = path.join(dir, "race-dst");
      const raceResults = await Promise.allSettled([
        client(dir).run("project_new", { folder: raceDst, from: src }),
        client(dir).run("project_new", { folder: raceDst, from: src }),
      ]);
      expect(raceResults.filter((r) => r.status === "fulfilled").length).toBe(1);
      expect(raceResults.filter((r) => r.status === "rejected").length).toBe(1);
      expect(existsSync(path.join(raceDst, "index.html"))).toBe(true);

      // Failed import removes a newly created destination folder rather than leaving an empty orphan.
      const brokenDst = path.join(dir, "broken-dst");
      await expect(client(dir).run("project_new", { folder: brokenDst, from: path.join(dir, "missing.zip") })).rejects.toThrow();
      expect(existsSync(brokenDst)).toBe(false);

      // Symlink pointing inside source is still caught by canonical containment check.
      const alias = path.join(dir, "src-link");
      symlinkSync(src, alias, "junction");
      await expect(client(dir).run("project_new", { folder: path.join(alias, "nested"), from: src })).rejects.toMatchObject({
        body: { code: "invalid_input" },
      });
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
    }
  });
});
