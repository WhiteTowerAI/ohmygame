// The engine's sign-in against a fake sign-in service (Supabase Auth's HTTP API): emailed codes, the browser
// callback, refreshing, signing out, and tokens never showing.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { CloudClient } from "../packages/engine/src/account/cloud-client.ts";
import { AccountState } from "../packages/engine/src/account/state.ts";
import { Config } from "../packages/engine/src/core/config.ts";
import { EngineError } from "../packages/engine/src/core/errors.ts";
import { accountEntries, fetchWithTokenRetry, type Account } from "../packages/engine/src/account/module.ts";
import { startEngine, type AccountAccess, type RunningEngine } from "../packages/engine/src/index.ts";
import { fakeAuth, fakeCloud, type FakeAuth } from "./fakes.ts";

const windows = process.platform === "win32";

const KEY = "sb_publishable_fake";
let home: string;
let engine: RunningEngine;
let account: AccountAccess;
let auth: FakeAuth;
const previous = { url: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY, keychain: process.env.OMG_KEYCHAIN, path: process.env.PATH };

const start = (fetcher?: typeof fetch) =>
  startEngine({
    home,
    ...(fetcher ? { fetch: fetcher } : {}),
    modules: [
      (context) => {
        account = context.account;
        return { stop: async () => {} };
      },
    ],
  });

beforeEach(async () => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-account-")));
  auth = await fakeAuth();
  process.env.OMG_AUTH_URL = auth.url;
  process.env.OMG_AUTH_KEY = KEY;
  engine = await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await engine.close();
  await auth.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  for (const [name, value] of [["OMG_AUTH_URL", previous.url], ["OMG_AUTH_KEY", previous.key], ["OMG_KEYCHAIN", previous.keychain], ["PATH", previous.path]] as const)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const client = () => new EngineClient({ url: engine.url, token: engine.token });

/** Everything the engine says about itself that a person, agent or log could see. */
async function everythingShown(): Promise<string> {
  const jobs = await client().run("jobs_list", {});
  const events: unknown[] = [];
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  try {
    for await (const event of client().events({ signal: controller.signal })) events.push(event);
  } catch {
    // Aborted.
  }
  return JSON.stringify({ jobs, events, whoami: await client().run("account_whoami", {}) });
}

describe("account", () => {
  test("an emailed code signs in; the session is private, survives a restart, and no token shows", async () => {
    expect((await client().run("account_whoami", {})).text).toBe("Not signed in. `omg account login` signs in.");
    expect((await client().run("account_login", { with: "pat@example.com" })).text).toBe("Sent a sign-in code to pat@example.com. Then: omg account login pat@example.com --code <code>");
    expect(auth.seen.at(-1)).toMatchObject({ path: "/auth/v1/otp", body: { email: "pat@example.com", create_user: true }, apikey: KEY });
    await expect(client().run("account_login", { with: "pat@example.com", code: "000000" })).rejects.toMatchObject({ body: { code: "unauthorized", message: "That code is wrong or has expired." } });
    const signedIn = await client().run("account_login", { with: "pat@example.com", code: "123 456" });
    expect(signedIn.text).toBe("Signed in as Pat Example (pat@example.com).");
    expect(signedIn.data).toEqual({ signedIn: true, user: { id: "user-1", email: "pat@example.com", name: "Pat Example" } });

    const file = path.join(home, "account.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" });
    const shown = await everythingShown();
    expect(shown).toContain("Pat Example");
    expect(shown).not.toMatch(/access-\d|refresh-\d|123456/);

    await engine.close();
    engine = await start();
    expect((await client().run("account_whoami", {})).text).toBe("Signed in as Pat Example (pat@example.com).");
    expect(await account.accessToken()).toBe("access-1");
  });

  test("the browser comes back to this engine with a code, traded once for a session", async () => {
    const response = await client().call("account_login", { with: "github" }, { wait: 0 });
    if (!("job" in response)) throw new Error("expected a running job");
    let job = response.job;
    for (let tries = 0; !job.progress?.message && tries < 50; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      job = ((await client().job(job.id)) as { job: typeof job }).job;
    }
    const authorize = new URL(/https?:\/\/\S+/.exec(job.progress!.message!)![0]);
    expect(authorize.origin + authorize.pathname).toBe(`${auth.url}/auth/v1/authorize`);
    expect(authorize.searchParams.get("provider")).toBe("github");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("s256");
    const back = authorize.searchParams.get("redirect_to")!;
    expect(back).toMatch(new RegExp(`^${engine.url}/auth/callback/[\\w-]{32}$`));

    const page = await fetch(authorize);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Signed in to OhMyGame as Pat Example. You can close this tab.");
    expect((await client().job(job.id, 5000)) as unknown).toMatchObject({ ok: true, result: { text: "Signed in as Pat Example (pat@example.com)." } });
    // The verifier went to the service, which checks it against the challenge it was given.
    const exchange = auth.seen.find((request) => request.path === "/auth/v1/token?grant_type=pkce")!;
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(String(exchange.body.code_verifier)).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));
    // The address works once, and not without an engine flow waiting for it.
    expect((await fetch(`${back}?code=auth-code`)).status).toBe(404);
    expect((await fetch(`${engine.url}/auth/callback/made-up?code=auth-code`)).status).toBe(404);
    expect(await everythingShown()).not.toMatch(/access-\d|refresh-\d|auth-code/);
  });

  test("a refused browser sign-in fails the job, and cancelling stops the wait", async () => {
    const refused = await client().call("account_login", { with: "google" }, { wait: 0 });
    if (!("job" in refused)) throw new Error("expected a running job");
    let job = refused.job;
    for (let tries = 0; !job.progress?.message && tries < 50; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      job = ((await client().job(job.id)) as { job: typeof job }).job;
    }
    const back = new URL(/https?:\/\/\S+/.exec(job.progress!.message!)![0]).searchParams.get("redirect_to")!;
    const page = await fetch(`${back}?error=access_denied&error_description=${encodeURIComponent("The user said <no>")}`);
    expect(page.status).toBe(401);
    expect(await page.text()).toContain("The sign-in was refused: The user said &#60;no&#62;");
    expect(await client().job(job.id, 5000)).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    const waiting = await client().call("account_login", { with: "github" }, { wait: 0 });
    if (!("job" in waiting)) throw new Error("expected a running job");
    await client().cancel(waiting.job.id);
    expect(await client().job(waiting.job.id, 5000)).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });

    // Sibling parity: account_login honors --no-browser, lan: true, and caller noBrowser: true.
    const previousNoBrowser = process.env.OMG_NO_BROWSER;
    delete process.env.OMG_NO_BROWSER;
    try {
      const opened: string[] = [];
      const login = accountEntries(account as unknown as Account, () => engine.url, (target) => (opened.push(target), true)).find((entry) => entry.descriptor.name === "account_login")!;
      for (const [input, ctx] of [
        [{ with: "github", browser: false }, {}],
        [{ with: "github", browser: true }, { lan: true }],
        [{ with: "github", browser: true }, { noBrowser: true }],
      ] as const) {
        const abort = new AbortController();
        const run = login.run(input, { home, signal: abort.signal, progress: () => {}, ...ctx });
        abort.abort();
        await expect(run).rejects.toMatchObject({ code: "cancelled" });
      }
      expect(opened).toEqual([]);
      const allowedAbort = new AbortController();
      const allowedRun = login.run({ with: "github", browser: true }, { home, signal: allowedAbort.signal, progress: () => {} });
      allowedAbort.abort();
      await expect(allowedRun).rejects.toMatchObject({ code: "cancelled" });
      expect(opened).toHaveLength(1);
    } finally {
      if (previousNoBrowser === undefined) delete process.env.OMG_NO_BROWSER;
      else process.env.OMG_NO_BROWSER = previousNoBrowser;
    }
  });

  test("tokens refresh before they lapse, once for many callers; a refused refresh signs out", async () => {
    auth.expiresIn = 60;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    const tokens = await Promise.all([account.accessToken(), account.accessToken(), account.accessToken()]);
    expect(tokens).toEqual(["access-2", "access-2", "access-2"]);
    expect(auth.seen.filter((request) => request.path === "/auth/v1/token?grant_type=refresh_token").map((request) => request.body)).toEqual([{ refresh_token: "refresh-1" }]);
    expect(JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"))).toMatchObject({ refreshToken: "refresh-2" });

    auth.refuseRefresh = true;
    await expect(account.accessToken()).rejects.toMatchObject({ code: "auth_required", message: "Your sign-in has ended. Sign in again." });
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });
  });

  test("cancelling one caller does not abort a shared token refresh, and account.changed events stream on login, rename, and logout", async () => {
    const cloud = await fakeCloud();
    const prevCloud = process.env.OMG_CLOUD_URL;
    process.env.OMG_CLOUD_URL = cloud.url;
    try {
      auth.expiresIn = 60;
      const seen: { type: string; data: unknown }[] = [];
      const streamAbort = new AbortController();
      const reading = (async () => {
        try {
          for await (const event of client().events({ signal: streamAbort.signal })) {
            if (event.type.startsWith("account.")) seen.push({ type: event.type, data: event.data });
          }
        } catch {}
      })();
      await new Promise((resolve) => setTimeout(resolve, 40));

      await client().run("account_login", { with: "pat@example.com", code: "123456" });
      const callerA = new AbortController();
      const first = account.accessToken(callerA.signal);
      const second = account.accessToken();
      callerA.abort();
      await expect(first).rejects.toMatchObject({ code: "cancelled" });
      expect(await second).toMatch(/^access-\d+$/);

      await client().run("account_rename", { name: "Captain Pat" });
      await client().run("account_subscription", {});
      await client().run("account_logout", {});
      await new Promise((resolve) => setTimeout(resolve, 40));
      streamAbort.abort();
      await reading;
      expect(seen.slice(-3)).toEqual([
        { type: "account.billing.changed", data: { billing: null } },
        { type: "account.quotas.changed", data: { quotas: null } },
        { type: "account.changed", data: { signedIn: false } },
      ]);
      expect(seen.map((event) => event.data)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ signedIn: true, user: expect.objectContaining({ id: "user-1" }) }),
          expect.objectContaining({ signedIn: true, user: expect.objectContaining({ name: "Captain Pat" }) }),
          { signedIn: false },
        ]),
      );
    } finally {
      if (prevCloud === undefined) delete process.env.OMG_CLOUD_URL;
      else process.env.OMG_CLOUD_URL = prevCloud;
      await cloud.close();
    }
  });

  test("signing out ends only this engine's session there and forgets it here", async () => {
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    expect((await client().run("account_logout", {})).text).toBe("Signed out.");
    expect(auth.seen.at(-1)).toMatchObject({ path: "/auth/v1/logout?scope=local", authorization: "Bearer access-1" });
    expect(() => statSync(path.join(home, "account.json"))).toThrow();
    expect((await client().run("account_logout", {})).text).toBe("Not signed in.");
    await expect(account.accessToken()).rejects.toMatchObject({ code: "auth_required" });
  });

  test("without a sign-in service set up, login says what's missing", async () => {
    delete process.env.OMG_AUTH_URL;
    await expect(client().run("account_login", { with: "github" })).rejects.toMatchObject({ body: { code: "unavailable", next: "omg config set auth.url <url>, then omg config set auth.key <key>" } });
    await expect(client().run("account_login", { with: "someone" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    expect((await client().run("account_login", {})).text).toContain("omg account login you@example.com");
  });

  test("the session goes in the keychain, never also in a file", async () => {
    // A keychain of this test's own: never the person's login keychain.
    if (process.platform !== "darwin") return;
    const keychain = path.join(home, "test.keychain-db");
    spawnSync("security", ["create-keychain", "-p", "test", keychain]);
    spawnSync("security", ["unlock-keychain", "-p", "test", keychain]);
    try {
      process.env.OMG_KEYCHAIN = keychain;
      await engine.close();
      engine = await start();
      await client().run("account_login", { with: "pat@example.com", code: "123456" });
      expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, keptIn: "macOS Keychain" });
      expect(existsSync(path.join(home, "account.json"))).toBe(false);
      const item = spawnSync("security", ["find-generic-password", "-s", "OhMyGame", "-a", home, "-w", keychain], { encoding: "utf8" });
      expect(JSON.parse(Buffer.from(item.stdout.trim(), "base64").toString())).toMatchObject({ accessToken: "access-1", user: { id: "user-1" } });

      await engine.close();
      engine = await start();
      expect(await account.accessToken()).toBe("access-1");
      await client().run("account_logout", {});
      expect(spawnSync("security", ["find-generic-password", "-s", "OhMyGame", "-a", home, keychain]).status).toBe(44);
    } finally {
      spawnSync("security", ["delete-keychain", keychain]);
    }
  });

  // Windows keeps the session in the file for now (M40 task 3), and its files have no Unix modes.
  test.skipIf(windows)("with no keychain that works, the session falls back to the private file", async () => {
    process.env.OMG_KEYCHAIN = process.platform === "darwin" ? path.join(home, "missing", "none.keychain-db") : "secret-tool";
    // A secret-tool that can't reach a keyring, as without a desktop session.
    const bin = path.join(home, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "secret-tool"), '#!/bin/sh\necho "Cannot autolaunch D-Bus without X11 $DISPLAY" >&2\nexit 1\n');
    chmodSync(path.join(bin, "secret-tool"), 0o755);
    process.env.PATH = `${bin}:${previous.path}`;
    await engine.close();
    engine = await start();
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, keptIn: "a file only you can read" });
    if (process.platform !== "win32") expect(statSync(path.join(home, "account.json")).mode & 0o777).toBe(0o600);
    // `security` sent to a missing keychain used to write to the login keychain instead.
    if (process.platform === "darwin") expect(spawnSync("security", ["find-generic-password", "-s", "OhMyGame", "-a", home]).status).toBe(44);
  });

  test.skipIf(windows)("on Linux the session goes to the Secret Service through secret-tool, by stdin", async () => {
    // A stand-in secret-tool that keeps one value in a file and writes down its arguments.
    const bin = path.join(home, "bin");
    mkdirSync(bin);
    const kept = path.join(home, "keyring");
    writeFileSync(
      path.join(bin, "secret-tool"),
      `#!/bin/sh\necho "$*" >> "${kept}.args"\ncase $1 in\n  store) cat > "${kept}" ;;\n  lookup) [ -f "${kept}" ] && cat "${kept}" || exit 1 ;;\n  clear) rm -f "${kept}" ;;\nesac\n`,
    );
    chmodSync(path.join(bin, "secret-tool"), 0o755);
    process.env.PATH = `${bin}:${previous.path}`;
    process.env.OMG_KEYCHAIN = "secret-tool";
    await engine.close();
    engine = await start();
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, keptIn: "the system keyring" });
    expect(JSON.parse(readFileSync(kept, "utf8"))).toMatchObject({ refreshToken: "refresh-1" });
    expect(existsSync(path.join(home, "account.json"))).toBe(false);
    const args = readFileSync(`${kept}.args`, "utf8");
    expect(args).toContain(`store --label=OhMyGame sign-in service OhMyGame account ${home}`);
    expect(args).not.toMatch(/access-\d|refresh-\d/);
    await client().run("account_logout", {});
    expect(existsSync(kept)).toBe(false);
  });

  test("cloud profile syncs on sign-in, rename survives token refresh, and validation matches cloud contract", async () => {
    const cloud = await fakeCloud();
    const prevCloud = process.env.OMG_CLOUD_URL;
    process.env.OMG_CLOUD_URL = cloud.url;
    try {
      auth.expiresIn = 60;
      await client().run("account_login", { with: "pat@example.com", code: "123456" });
      await client().run("account_rename", { name: "Captain Pat" });
      const beforeRefresh = auth.seen.filter((request) => request.path === "/auth/v1/token?grant_type=refresh_token").length;
      // Refresh returns unchanged Supabase user_metadata ("Pat Example"), but the renamed Cloud display name stays.
      expect(await account.accessToken()).toMatch(/^access-\d+$/);
      expect(auth.seen.filter((request) => request.path === "/auth/v1/token?grant_type=refresh_token").length).toBeGreaterThan(beforeRefresh);
      expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, user: { id: "user-1", name: "Captain Pat" } });
      // Fresh sign-in reads the Cloud profile (`GET /api/profile`) and sees the renamed name immediately.
      await client().run("account_logout", {});
      await client().run("account_login", { with: "pat@example.com", code: "123456" });
      expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, user: { id: "user-1", name: "Captain Pat" } });
      await expect(client().run("account_rename", { name: "x".repeat(25) })).rejects.toMatchObject({ body: { code: "invalid_input", message: "Use at most 24 characters for your display name." } });
    } finally {
      if (prevCloud === undefined) delete process.env.OMG_CLOUD_URL;
      else process.env.OMG_CLOUD_URL = prevCloud;
      await cloud.close();
    }
  });

  test("staggered 401 retries reuse the freshly rotated token instead of rotating twice", async () => {
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => (releaseSecond = resolve));
    let secondStarted!: () => void;
    const waitSecondStarted = new Promise<void>((resolve) => (secondStarted = resolve));

    const first = fetchWithTokenRetry(account, async (token) => {
      if (token === "access-1") {
        await waitSecondStarted;
        return new Response("expired", { status: 401 });
      }
      return new Response(token, { status: 200 });
    });
    const second = fetchWithTokenRetry(account, async (token) => {
      if (token === "access-1") {
        secondStarted();
        await secondReady;
        return new Response("expired", { status: 401 });
      }
      return new Response(token, { status: 200 });
    });

    expect(await (await first).text()).toBe("access-2");
    // Now release the second staggered 401 after access-2 is already stored.
    releaseSecond();
    expect(await (await second).text()).toBe("access-2");
    expect(auth.seen.filter((request) => request.path === "/auth/v1/token?grant_type=refresh_token")).toHaveLength(1);
  });

  test("refresh enforces Retry-After and exponential cooldown on 429/5xx before retrying", async () => {
    let mode: "429" | "503" | "ok" = "429";
    let refreshHits = 0;
    await engine.close();
    engine = await start(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/auth/v1/token?grant_type=refresh_token")) {
        refreshHits++;
        if (mode === "429") return new Response(JSON.stringify({ msg: "rate limit" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "3" } });
        if (mode === "503") return new Response(JSON.stringify({ msg: "overloaded" }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return fetch(input, init);
    });

    auth.expiresIn = 60;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // 429 with Retry-After: 3 sets a 3s cooldown.
    await expect(account.accessToken()).rejects.toMatchObject({ code: "unavailable", retryable: true, message: expect.stringContaining("3s") });
    expect(refreshHits).toBe(1);
    // Calling again during cooldown fails fast without touching auth.
    await expect(account.accessToken()).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(refreshHits).toBe(1);

    // Advance past 3s -> hits auth again; 503 without Retry-After uses exponential backoff (2nd failure = 4s).
    now += 3_100;
    mode = "503";
    await expect(account.accessToken()).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(refreshHits).toBe(2);
    now += 2_500;
    await expect(account.accessToken()).rejects.toMatchObject({ code: "unavailable", retryable: true });
    expect(refreshHits).toBe(2);

    // Advance past 4s backoff -> succeeds and clears cooldown.
    now += 2_000;
    mode = "ok";
    expect(await account.accessToken()).toBe("access-2");
    expect(refreshHits).toBe(3);
  });

  test("in-flight refresh 4xx or stale success never clobbers a newer login", async () => {
    let releaseRefresh!: (response: Response) => void;
    let interceptRefresh = false;
    let refreshArrived!: () => void;
    let waitRefreshArrived = new Promise<void>((resolve) => (refreshArrived = resolve));

    await engine.close();
    engine = await start(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (interceptRefresh && url.includes("/auth/v1/token?grant_type=refresh_token")) {
        interceptRefresh = false;
        refreshArrived();
        return new Promise<Response>((resolve) => (releaseRefresh = resolve));
      }
      return fetch(input, init);
    });

    // 1) 4xx race: refresh-1 fails with 400 after a fresh login wrote refresh-2.
    auth.expiresIn = 60;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    interceptRefresh = true;
    const staleRefresh = account.accessToken();
    await waitRefreshArrived;

    auth.expiresIn = 3600;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    releaseRefresh(new Response(JSON.stringify({ msg: "Invalid Refresh Token" }), { status: 400, headers: { "content-type": "application/json" } }));
    await expect(staleRefresh).rejects.toMatchObject({ code: "auth_required" });
    expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, user: { id: "user-1" } });
    expect(await account.accessToken()).toBe("access-2");

    // 2) Success race: stale refresh returns an older session after a fresh login wrote refresh-3.
    waitRefreshArrived = new Promise<void>((resolve) => (refreshArrived = resolve));
    interceptRefresh = true;
    const slowSuccess = account.accessToken(undefined, { refresh: true });
    await waitRefreshArrived;

    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    releaseRefresh(
      new Response(JSON.stringify({ access_token: "stale-access", refresh_token: "stale-refresh", expires_in: 3600, user: { id: "user-1", email: "pat@example.com" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await slowSuccess).toBe("access-3");
    expect(JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"))).toMatchObject({ accessToken: "access-3", refreshToken: "refresh-3" });
  });

  test("signOut clears the local session before awaiting slow remote logout so a concurrent re-login survives", async () => {
    let releaseLogout!: () => void;
    let logoutStarted!: () => void;
    const waitLogoutStarted = new Promise<void>((resolve) => (logoutStarted = resolve));

    await engine.close();
    engine = await start(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/auth/v1/logout")) {
        logoutStarted();
        await new Promise<void>((resolve) => (releaseLogout = resolve));
      }
      return fetch(input, init);
    });

    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    const signingOut = client().run("account_logout", {});
    await waitLogoutStarted;

    // Local session is already cleared while remote logout is still in flight.
    expect(existsSync(path.join(home, "account.json"))).toBe(false);
    expect(account.user()).toBeUndefined();

    // Re-signing in while remote logout is still pending must not be clobbered when logout finishes.
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    releaseLogout();
    await signingOut;
    expect(await account.accessToken()).toBe("access-2");
    expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, user: { id: "user-1" } });
  });

  test("syncProfile respects persisted TTL across restarts and returns signed-out after a 4xx refresh revocation", async () => {
    const cloud = await fakeCloud();
    const prevCloud = process.env.OMG_CLOUD_URL;
    process.env.OMG_CLOUD_URL = cloud.url;
    let rejectProfileWith401 = false;
    let profileHits = 0;
    const startWithCloud = () =>
      start(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).pathname === "/api/v1/me") {
          profileHits++;
          if (rejectProfileWith401) return new Response(JSON.stringify({ error: { code: "unauthorized", message: "unauthorized" } }), { status: 401 });
        }
        return fetch(input, init);
      });
    try {
      await engine.close();
      engine = await startWithCloud();
      await client().run("account_login", { with: "pat@example.com", code: "123456" });
      expect(profileHits).toBe(1);
      expect(typeof JSON.parse(readFileSync(path.join(home, "account.json"), "utf8")).profileSyncedAt).toBe("number");

      // Restarting within TTL skips the background startup /api/profile call.
      await engine.close();
      engine = await startWithCloud();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(profileHits).toBe(1);

      // Explicit `account_whoami --refresh` forces a profile sync.
      expect((await client().run("account_whoami", { refresh: true })).data).toMatchObject({ signedIn: true, user: { id: "user-1" } });
      expect(profileHits).toBe(2);

      // When /api/profile gets 401 and refresh is refused with 4xx, syncProfile returns undefined instead of stale user.
      rejectProfileWith401 = true;
      auth.refuseRefresh = true;
      expect((await client().run("account_whoami", { refresh: true })).data).toEqual({ signedIn: false });
      expect(account.user()).toBeUndefined();
    } finally {
      if (prevCloud === undefined) delete process.env.OMG_CLOUD_URL;
      else process.env.OMG_CLOUD_URL = prevCloud;
      await cloud.close();
    }
  });

  test("browser callback maps 429 and 5xx token exchange errors to unavailable (HTTP 503) instead of unauthorized", async () => {
    let pkceStatus = 429;
    await engine.close();
    engine = await start(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/auth/v1/token?grant_type=pkce")) {
        return new Response(JSON.stringify({ msg: "try later" }), {
          status: pkceStatus,
          headers: { "content-type": "application/json", ...(pkceStatus === 429 ? { "retry-after": "15" } : {}) },
        });
      }
      return fetch(input, init);
    });

    for (const status of [429, 503]) {
      pkceStatus = status;
      const response = await client().call("account_login", { with: "github" }, { wait: 0 });
      if (!("job" in response)) throw new Error("expected a running job");
      let job = response.job;
      for (let tries = 0; !job.progress?.message && tries < 50; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        job = ((await client().job(job.id)) as { job: typeof job }).job;
      }
      const authorize = new URL(/https?:\/\/\S+/.exec(job.progress!.message!)![0]);
      const page = await fetch(authorize);
      expect(page.status).toBe(503);
      expect(await client().job(job.id, 5000)).toMatchObject({ ok: false, error: { code: "unavailable", retryable: true } });
    }
  });

  test("an initially unavailable session store recovers after cooldown, while explicit sign-out stays latched", async () => {
    process.env.OMG_KEYCHAIN = "file";
    await engine.close();
    engine = await start();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // Cold start sees no session (simulating a locked keychain).
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });

    // Session becomes readable (keychain unlocked): still cooled down within 2s, recovers after 2s.
    const stored = {
      version: 1,
      service: auth.url,
      accessToken: "access-recovered",
      refreshToken: "refresh-recovered",
      expiresAt: Math.floor(now / 1000) + 3600,
      user: { id: "user-1", email: "pat@example.com", name: "Pat Example" },
    };
    writeFileSync(path.join(home, "account.json"), JSON.stringify(stored), { mode: 0o600 });
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });

    now += 2_500;
    expect((await client().run("account_whoami", {})).data).toMatchObject({ signedIn: true, user: { id: "user-1", name: "Pat Example" } });
    expect(await account.accessToken()).toBe("access-recovered");

    // Explicit sign-out latches signed-out immediately and does not re-read after cooldown.
    await client().run("account_logout", {});
    writeFileSync(path.join(home, "account.json"), JSON.stringify(stored), { mode: 0o600 });
    now += 5_000;
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });
  });

  test("Account.close aborts a stalled refresh within its budget and rejects further refreshes", async () => {
    await engine.close();
    let refreshAborted = false;
    engine = await start(async (input, init) => {
      const address = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (address.includes("grant_type=refresh_token")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            refreshAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return fetch(input, init);
    });
    auth.expiresIn = 60;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    const pending = account.accessToken();
    const started = Date.now();
    await (account as Account).close(80);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(refreshAborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await expect(account.accessToken()).rejects.toMatchObject({ code: "cancelled" });
  });

  test("aborting a browser sign-in caller after the session is kept still finishes profile sync", async () => {
    const prevCloud = process.env.OMG_CLOUD_URL;
    process.env.OMG_CLOUD_URL = "https://cloud.example.test";
    let profileAborted = false;
    try {
      await engine.close();
      engine = await start(async (input, init) => {
        const address = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (address.endsWith("/api/v1/me")) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 60);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                profileAborted = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          });
          return new Response(JSON.stringify({ data: { display_name: "Cloud Pat", avatar_url: "https://example.com/pat.png" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return fetch(input, init);
      });

      const login = accountEntries(account as unknown as Account, () => engine.url, () => false).find((entry) => entry.descriptor.name === "account_login")!;
      const caller = new AbortController();
      let authorizeUrl: string | undefined;
      // Mirror a sign-in dialog unmounting and aborting its caller as soon as account.changed fires from #keep().
      (account as unknown as Account).onChange.push(() => caller.abort());
      const run = login.run(
        { with: "github", browser: false },
        {
          home,
          signal: caller.signal,
          progress: (message) => {
            const match = /https?:\/\/\S+/.exec(message);
            if (match) authorizeUrl = match[0];
          },
        },
      );
      expect(authorizeUrl).toBeDefined();
      const page = await fetch(authorizeUrl!);
      expect(page.status).toBe(200);
      const result = await run;
      expect(profileAborted).toBe(false);
      expect(result.data).toEqual({
        signedIn: true,
        user: { id: "user-1", email: "pat@example.com", name: "Cloud Pat", avatarUrl: "https://example.com/pat.png" },
      });
      expect((await client().run("account_whoami", {})).data).toMatchObject({
        signedIn: true,
        user: { id: "user-1", name: "Cloud Pat", avatarUrl: "https://example.com/pat.png" },
      });
    } finally {
      if (prevCloud === undefined) delete process.env.OMG_CLOUD_URL;
      else process.env.OMG_CLOUD_URL = prevCloud;
    }
  });
});

test("checkout refreshes quotas and the catalog on first activation, and pending polls keep their original deadline", async () => {
  const fake = await fakeCloud();
  vi.stubEnv("OMG_CLOUD_URL", fake.url);
  vi.useFakeTimers();
  const cloud = new CloudClient({ config: new Config(home), account: {
    user: () => ({ id: "user-1", name: "Pat" }),
    accessToken: async () => "access-1",
  } });
  const stale = vi.fn();
  const state = new AccountState({ cloud, onCatalogStale: stale });
  try {
    vi.spyOn(cloud, "checkout").mockResolvedValue({
      checkout_id: "",
      session_id: "",
      url: "https://checkout.stripe.com/",
      action: { type: "redirect", url: "https://checkout.stripe.com/" },
    });
    const billing = vi.spyOn(cloud, "billing").mockResolvedValue(fake.billing);
    const quotas = vi.spyOn(cloud, "quotas").mockResolvedValue(fake.quotas);
    await state.checkout({ plan_key: "plus" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stale).toHaveBeenCalledTimes(1);
    expect(quotas).toHaveBeenCalledExactlyOnceWith({ refresh: true });
    expect(state.cachedQuotas()).toEqual(fake.quotas);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(billing).toHaveBeenCalledTimes(1);

    billing.mockClear().mockResolvedValue({ ...fake.billing, state: "activating", fulfillment: { ...fake.billing.fulfillment!, state: "pending" } });
    await state.checkout({ plan_key: "plus" });
    await vi.advanceTimersByTimeAsync(180_000);
    // 2, 6, 14, 29, 44, 59, 74, 89 seconds.
    expect(billing).toHaveBeenCalledTimes(8);
    billing.mockClear().mockResolvedValue({ ...fake.billing, state: "activating", fulfillment: { ...fake.billing.fulfillment!, state: "failed" } });
    await state.checkout({ plan_key: "plus" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(billing).toHaveBeenCalledTimes(1);
    expect(quotas).toHaveBeenCalledTimes(1);
  } finally {
    state.forget();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await fake.close();
  }
});

test("Cloud distinguishes declined payments and exhausted daily credits from transient rate limits", async () => {
  const cloud = new CloudClient({
    config: new Config(home, { "cloud.url": "https://cloud.invalid" }),
    account: { user: () => ({ id: "pat", name: "Pat" }), accessToken: async () => "access" },
    fetch: async () => Response.json({ error: { code: reason, message: "Declined" } }, { status }),
  });
  let status = 402;
  let reason = "subscription_payment_issue";
  await expect(cloud.applyChange("pro", { quoteToken: "quote" })).rejects.toMatchObject({ code: "failed", reason, retryable: false });
  status = 429;
  reason = "personal_exhausted";
  await expect(cloud.getCloudJob("job")).rejects.toMatchObject({ reason, retryable: false, message: expect.stringMatching(/daily 3D/i) });
  reason = "rate_limited";
  await expect(cloud.getCloudJob("job")).rejects.toMatchObject({ code: "unavailable", reason, retryable: true });
});

test("CloudClient.getCloudJobResult classifies header/stream timeouts, caller cancels, oversize caps, empty bodies, error-body cancels, network resets, and post-read session switches", async () => {
  const hangingStream = (
    signal: AbortSignal | null | undefined,
    onAbortError: () => unknown,
    firstChunk?: Uint8Array,
    onPullAfterFirst?: () => void,
  ) => {
    let sentFirst = false;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(onAbortError()), { once: true });
      },
      pull(controller) {
        if (!sentFirst && firstChunk) {
          sentFirst = true;
          controller.enqueue(firstChunk);
          return;
        }
        onPullAfterFirst?.();
      },
    });
  };

  let handler: typeof fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  const cloud = new CloudClient({
    config: new Config(home, { "cloud.url": "https://cloud.invalid" }),
    account: { user: () => ({ id: "pat", name: "Pat" }), accessToken: async () => "access" },
    fetch: (input, init) => handler(input, init),
  });

  // Happy path returns streamed bytes.
  expect(await cloud.getCloudJobResult("job-ok", { maxBytes: 16, timeoutMs: 500 })).toEqual(new Uint8Array([1, 2, 3]));

  // (a) Timeout before headers -> unavailable + retryable + resume hint.
  handler = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  await expect(cloud.getCloudJobResult("job-hdr-to", { maxBytes: 16, timeoutMs: 40 })).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/timed out.*resume the existing job/i),
  });

  // (b) Timeout mid-body stream when stream throws TypeError("terminated") after timeout aborts -> same timeout error.
  handler = async (_input, init) =>
    new Response(hangingStream(init?.signal, () => new TypeError("terminated"), new Uint8Array([1, 2])), { status: 200 });
  await expect(cloud.getCloudJobResult("job-stream-to", { maxBytes: 16, timeoutMs: 40 })).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/timed out.*resume the existing job/i),
  });

  // (c1) Caller cancel before headers (deterministic barrier) -> cancelled.
  const cancelBeforeHeaders = new AbortController();
  handler = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new TypeError("terminated")), { once: true });
      cancelBeforeHeaders.abort();
    });
  await expect(
    cloud.getCloudJobResult("job-cancel-hdr", { signal: cancelBeforeHeaders.signal, maxBytes: 16, timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: "cancelled", message: "Cancelled." });

  // (c2) Caller cancel mid-body stream (deterministic pull barrier) -> cancelled.
  const cancelMidStream = new AbortController();
  handler = async (_input, init) =>
    new Response(
      hangingStream(init?.signal, () => new TypeError("terminated"), new Uint8Array([1, 2]), () => cancelMidStream.abort()),
      { status: 200 },
    );
  await expect(
    cloud.getCloudJobResult("job-cancel-stream", { signal: cancelMidStream.signal, maxBytes: 16, timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: "cancelled", message: "Cancelled." });

  // (c3) Caller cancel while streaming a non-2xx error body -> cancelled (not masked as HTTP failed).
  const cancelErrBody = new AbortController();
  handler = async (_input, init) =>
    new Response(
      hangingStream(init?.signal, () => new TypeError("terminated"), new Uint8Array([0x7b]), () => cancelErrBody.abort()),
      { status: 403 },
    );
  await expect(
    cloud.getCloudJobResult("job-cancel-err", { signal: cancelErrBody.signal, maxBytes: 16, timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: "cancelled", message: "Cancelled." });

  // (c4) Non-2xx error body throwing TimeoutError directly -> unavailable + retryable (not masked as HTTP failed).
  handler = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new DOMException("Timed out", "TimeoutError"));
        },
      }),
      { status: 403 },
    );
  await expect(cloud.getCloudJobResult("job-err-timeout", { maxBytes: 16, timeoutMs: 5_000 })).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/timed out.*resume the existing job/i),
  });

  // (d1) Oversized Content-Length -> failed, non-retryable.
  handler = async () => new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-length": "1024" } });
  await expect(cloud.getCloudJobResult("job-big-cl", { maxBytes: 16, timeoutMs: 500 })).rejects.toMatchObject({
    code: "failed",
    retryable: false,
    message: expect.stringContaining("larger than 16 bytes"),
  });

  // (d2) Oversized chunked stream without Content-Length -> failed, non-retryable.
  handler = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10));
          controller.enqueue(new Uint8Array(10));
          controller.close();
        },
      }),
      { status: 200 },
    );
  await expect(cloud.getCloudJobResult("job-big-chunked", { maxBytes: 16, timeoutMs: 500 })).rejects.toMatchObject({
    code: "failed",
    retryable: false,
    message: expect.stringContaining("larger than 16 bytes"),
  });

  // (d3) Empty 204 / zero-byte body -> unavailable + retryable + resume hint (never saves empty file).
  handler = async () => new Response(null, { status: 204 });
  await expect(cloud.getCloudJobResult("job-empty", { maxBytes: 16, timeoutMs: 500 })).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/empty 3D model.*resume the existing job/i),
  });

  // (e) Mid-stream network reset (ECONNRESET) -> unavailable, retryable, resume hint.
  handler = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        },
      }),
      { status: 200 },
    );
  await expect(cloud.getCloudJobResult("job-reset", { maxBytes: 16, timeoutMs: 500 })).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/ECONNRESET.*resume the existing job/i),
  });

  // Account switch AFTER headers pass (highWaterMark: 0 defers pull until readResponseBytes calls reader.read()).
  let switchedAfterHeaders = false;
  handler = async () => {
    let pulled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!pulled) {
              pulled = true;
              switchedAfterHeaders = true;
              cloud.bumpGeneration();
              controller.enqueue(new Uint8Array([1, 2]));
              return;
            }
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      { status: 200 },
    );
    expect(switchedAfterHeaders).toBe(false);
    return response;
  };
  await expect(cloud.getCloudJobResult("job-switch", { maxBytes: 16, timeoutMs: 500 })).rejects.toMatchObject({
    code: "auth_required",
  });
  expect(switchedAfterHeaders).toBe(true);

  // requestAuthed preserves timeout classification when a caller-supplied AbortSignal.timeout fires during token acquisition.
  const slowAuthCloud = new CloudClient({
    config: new Config(home, { "cloud.url": "https://cloud.invalid" }),
    account: {
      user: () => ({ id: "pat", name: "Pat" }),
      accessToken: (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new EngineError("cancelled", "Cancelled.")), { once: true });
        }),
    },
    fetch: () => Promise.reject(new Error("unreachable")),
  });
  await expect(slowAuthCloud.requestAuthed("/api/v1/me", {}, AbortSignal.timeout(30), 5_000)).rejects.toMatchObject({
    code: "unavailable",
    retryable: true,
    message: expect.stringMatching(/took too long/i),
  });

  // Unconfigured cloud.url (non-retryable actionable error) is preserved even when caller passes an already-timed-out signal.
  const unconfigured = new CloudClient({
    config: new Config(home, { "cloud.url": "" }),
    account: { user: () => ({ id: "pat", name: "Pat" }), accessToken: async () => "access" },
  });
  await expect(
    unconfigured.getCloudJobResult("job-unconfigured", {
      signal: AbortSignal.abort(new DOMException("deadline", "TimeoutError")),
      maxBytes: 16,
    }),
  ).rejects.toMatchObject({
    code: "unavailable",
    retryable: false,
    next: "omg config set cloud.url <url>",
  });
});
