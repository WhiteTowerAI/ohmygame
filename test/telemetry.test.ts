import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Config } from "../packages/engine/src/core/config.ts";
import { entryTelemetryMeta, Telemetry } from "../packages/engine/src/core/telemetry.ts";
import { APP_ORIGIN, createWebTelemetry, normalizeTelemetryPath, scrubSentryEvent, scrubTelemetryText, scrubTelemetryUrl } from "../apps/web/src/telemetry-core.ts";

describe("telemetry", () => {
  let home: string;
  let server: Server | undefined;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-telemetry-")));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  });

  test("engine telemetry respects opt-out, deduplicates daily activity, links account id only, and redacts Sentry envelopes", async () => {
    const requests: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":1}');
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as { port: number };
    const sinkUrl = `http://127.0.0.1:${port}`;
    const dsn = `http://pub123@127.0.0.1:${port}/777`;

    // Unconfigured source builds and opted-out homes send nothing and never create telemetry.json.
    const unconfigured = new Telemetry({ home, config: new Config(home), version: "0.0.0-test", fetch: vi.fn() as unknown as typeof fetch });
    unconfigured.recordActive("engine");
    unconfigured.captureException(new Error("boom"));
    await unconfigured.flush();
    expect(existsSync(path.join(home, "telemetry.json"))).toBe(false);

    const config = new Config(home, { "telemetry.posthogKey": "phc_live", "telemetry.posthogHost": sinkUrl, "telemetry.sentryDsn": dsn });
    const dnt = new Telemetry({ home, config, version: "0.0.0-test", env: { DO_NOT_TRACK: "1" } });
    expect(dnt.status()).toEqual({ enabled: false, envDisabled: true, configured: { analytics: true, crashes: true } });
    dnt.recordActive("cli");
    dnt.captureException(new Error("blocked"));
    await dnt.flush();
    expect(requests).toEqual([]);
    expect(existsSync(path.join(home, "telemetry.json"))).toBe(false);

    // Enabled: daily surface dedup, account UUID linking, safe allowlist, and redacted Sentry envelope.
    let now = Date.parse("2026-12-18T10:00:00Z");
    const telemetry = new Telemetry({ home, config, version: "0.0.0-beta.6", now: () => now });
    const status = telemetry.status();
    expect(status.deviceId).toMatch(/^[0-9a-f-]{36}$/);

    telemetry.recordActive("cli");
    telemetry.recordActive("cli");
    telemetry.recordActive("mcp");
    now = Date.parse("2026-12-19T00:05:00Z");
    telemetry.recordActive("cli");

    telemetry.setAccount("user-uuid-1");
    telemetry.setAccount("user-uuid-1");
    telemetry.recordEntryFinished("gen_image", "succeeded");
    telemetry.recordEntryFinished("unknown_entry", "succeeded");
    expect(entryTelemetryMeta("plugin_add", { source: "ohmygame/godot" })).toEqual({ source: "market", officialPlugin: "ohmygame/godot" });
    expect(entryTelemetryMeta("plugin_add", { source: "/Users/alice/private-plugin" })).toEqual({ source: "local" });
    expect(entryTelemetryMeta("chat_send", { text: "secret prompt", agent: "claude" })).toEqual({ agent: "claude" });

    const secretPath = path.join(os.homedir(), "secret-game", "main.ts");
    const error = new Error(`Failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and sk-secret1234567890123456 at ${secretPath}`);
    error.stack = `Error: ${error.message}\n    at runTurn (${secretPath}:42:7)\n    at main (/opt/omg/main.mjs:10:2)`;
    telemetry.captureException(error, { level: "fatal", mechanism: "uncaughtException" });
    await telemetry.flush();

    const posthogReqs = requests.filter((req) => req.url === "/capture/").map((req) => JSON.parse(req.body) as { event: string; distinct_id: string; properties: Record<string, unknown> });
    expect(posthogReqs.filter((req) => req.event === "app_active").map((req) => req.properties.surface)).toEqual(["cli", "mcp", "cli"]);
    expect(posthogReqs.filter((req) => req.event === "$identify")).toHaveLength(1);
    expect(posthogReqs.find((req) => req.event === "media_generated")).toMatchObject({
      distinct_id: "user-uuid-1",
      properties: { kind: "image", status: "succeeded", $process_person_profile: true },
    });
    expect(posthogReqs.some((req) => req.event === "unknown_entry")).toBe(false);

    const sentryReq = requests.find((req) => req.url === "/api/777/envelope/");
    expect(sentryReq?.headers["x-sentry-auth"]).toContain("sentry_key=pub123");
    const payloadText = sentryReq!.body.split("\n")[2]!;
    const payload = JSON.parse(payloadText) as { exception: { values: { stacktrace: { frames: { filename: string }[] } }[] }; server_name?: string };
    expect(payload).toMatchObject({ release: "ohmygame@0.0.0-beta.6", level: "fatal", user: { id: "user-uuid-1" } });
    expect(payload.server_name).toBeUndefined();
    expect(payloadText).not.toContain(os.homedir());
    expect(payloadText).not.toContain("sk-secret1234567890123456");
    expect(payloadText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(payload.exception.values[0]!.stacktrace.frames[1]!.filename).toBe(path.join("~", "secret-game", "main.ts"));
  });

  test("web telemetry scrubs routes and secrets, disables autocapture, and honors live opt-out", async () => {
    expect(normalizeTelemetryPath("/p/my-secret-rpg")).toBe("/p/:project");
    expect(normalizeTelemetryPath("/settings/plugin:private-tool:main")).toBe("/settings/plugin");
    expect(normalizeTelemetryPath("/login#one-time-secret-code")).toBeNull();
    expect(normalizeTelemetryPath("/pair")).toBeNull();
    expect(normalizeTelemetryPath("/shot/plugin/foo/bar?root=/Users/alice/game")).toBeNull();
    expect(scrubTelemetryUrl("http://127.0.0.1:4399/login#secret-token")).toBe(`${APP_ORIGIN}/`);
    expect(scrubTelemetryText("fetch http://192.168.1.22:4399/p/secret?token=abc123456 failed with sk-abcdef123456789012")).toBe(
      `fetch ${APP_ORIGIN}/p/:project failed with [removed]`,
    );

    const sentryEv = scrubSentryEvent({
      type: undefined,
      message: "Error at http://127.0.0.1:4399/login#topsecret123",
      request: { url: "http://127.0.0.1:4399/p/secret?code=abc123456", headers: { cookie: "omg_session=secret" }, cookies: { omg_session: "secret" } },
      breadcrumbs: [{ message: "Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb", data: { url: "http://127.0.0.1:4399/p/secret" } }],
    });
    expect(sentryEv.message).toBe(`Error at ${APP_ORIGIN}/`);
    expect(sentryEv.request).toEqual({ url: `${APP_ORIGIN}/p/:project` });
    expect(sentryEv.breadcrumbs).toEqual([{ message: "Bearer [removed]", data: { url: `${APP_ORIGIN}/p/:project` } }]);

    const posthogMock = {
      init: vi.fn(),
      capture: vi.fn(),
      identify: vi.fn(),
      reset: vi.fn(),
      get_distinct_id: vi.fn(() => "device-1"),
      get_property: vi.fn((): unknown => "anonymous"),
      has_opted_out_capturing: vi.fn(() => false),
      opt_in_capturing: vi.fn(),
      opt_out_capturing: vi.fn(),
    };
    const sentryOptions = { enabled: true };
    const sentryMock = {
      init: vi.fn(),
      setTag: vi.fn(),
      setUser: vi.fn(),
      captureException: vi.fn(),
      getClient: vi.fn(() => ({ getOptions: () => sentryOptions })),
    };
    const loadPosthog = vi.fn(async () => posthogMock as never);
    const loadSentry = vi.fn(async () => sentryMock as never);
    let currentPath = "/";
    const telemetry = createWebTelemetry({ surface: () => "desktop", activePath: () => currentPath, defaultVersion: "0.0.0-test", loadPosthog, loadSentry });

    telemetry.sync({ enabled: false, configured: { analytics: true, crashes: true } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadPosthog).not.toHaveBeenCalled();
    expect(loadSentry).not.toHaveBeenCalled();

    telemetry.setAccount("acct-1");
    telemetry.sync(
      { enabled: true, configured: { analytics: true, crashes: true }, deviceId: "device-1", posthogKey: "phc_web", posthogHost: "https://us.i.posthog.com", sentryDsn: "https://pub@o1.ingest.sentry.io/42" },
      "0.0.0-beta.6",
    );
    await vi.waitFor(() => expect(posthogMock.init).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sentryMock.init).toHaveBeenCalledOnce());
    expect(posthogMock.init).toHaveBeenCalledWith(
      "phc_web",
      expect.objectContaining({ autocapture: false, capture_pageview: false, capture_pageleave: false, disable_session_recording: true, advanced_disable_feature_flags: true, person_profiles: "identified_only", bootstrap: { distinctID: "device-1" } }),
    );
    expect(posthogMock.identify).toHaveBeenCalledWith("acct-1");
    expect(sentryMock.setUser).toHaveBeenCalledWith({ id: "acct-1" });

    posthogMock.capture.mockClear();
    currentPath = "/login#secret-code";
    telemetry.capturePageview(currentPath);
    expect(posthogMock.capture).not.toHaveBeenCalled();
    currentPath = "/p/my-secret-game";
    telemetry.capturePageview(currentPath);
    expect(posthogMock.capture).toHaveBeenCalledWith("$pageview", { $current_url: `${APP_ORIGIN}/p/:project`, $pathname: "/p/:project" });

    posthogMock.get_property.mockReturnValue("identified");
    telemetry.setAccount(null);
    expect(posthogMock.reset).toHaveBeenCalledOnce();

    telemetry.sync({ enabled: false, configured: { analytics: true, crashes: true } });
    expect(posthogMock.opt_out_capturing).toHaveBeenCalledOnce();
    expect(sentryOptions.enabled).toBe(false);
  });
});
