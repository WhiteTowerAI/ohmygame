// The engine's sign-in against a fake sign-in service (Supabase Auth's HTTP API): emailed codes, the browser
// callback, refreshing, signing out, and tokens never showing.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { startEngine, type AccountAccess, type RunningEngine } from "../packages/engine/src/index.ts";
import { fakeAuth, fakeCloud, type FakeAuth } from "./fakes.ts";

const windows = process.platform === "win32";

const KEY = "sb_publishable_fake";
let home: string;
let engine: RunningEngine;
let account: AccountAccess;
let auth: FakeAuth;
const previous = { url: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY, browser: process.env.OMG_NO_BROWSER, keychain: process.env.OMG_KEYCHAIN, path: process.env.PATH };

const start = () =>
  startEngine({
    home,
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
  process.env.OMG_NO_BROWSER = "1";
  engine = await start();
});

afterEach(async () => {
  await engine.close();
  await auth.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  for (const [name, value] of [["OMG_AUTH_URL", previous.url], ["OMG_AUTH_KEY", previous.key], ["OMG_NO_BROWSER", previous.browser], ["OMG_KEYCHAIN", previous.keychain], ["PATH", previous.path]] as const)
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
            if (event.type === "account.changed") seen.push({ type: event.type, data: event.data });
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
      await client().run("account_logout", {});
      await new Promise((resolve) => setTimeout(resolve, 40));
      streamAbort.abort();
      await reading;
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
    await expect(client().run("account_login", { with: "github" })).rejects.toMatchObject({ body: { code: "unavailable", next: "omg config set auth.url <url> && omg config set auth.key <key>" } });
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
});
