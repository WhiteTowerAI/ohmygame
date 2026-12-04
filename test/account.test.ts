// The engine's sign-in against a fake sign-in service (Supabase Auth's HTTP API): emailed codes, the browser
// callback, refreshing, signing out, and tokens never showing.
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { startEngine, type AccountAccess, type RunningEngine } from "../packages/engine/src/index.ts";

const KEY = "sb_publishable_fake";
let home: string;
let engine: RunningEngine;
let account: AccountAccess;
let service: Server;
let serviceUrl: string;
/** What the fake service saw, and how it behaves. */
let seen: { path: string; body: Record<string, unknown>; apikey?: string; authorization?: string }[];
let issued: number;
let expiresIn: number;
let refuseRefresh: boolean;
const previous = { url: process.env.OMG_AUTH_URL, key: process.env.OMG_AUTH_KEY, browser: process.env.OMG_NO_BROWSER };

const USER = { id: "user-1", email: "pat@example.com", user_metadata: { full_name: "Pat Example" } };
const session = () => {
  issued++;
  return { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: expiresIn, token_type: "bearer", user: USER };
};

function fakeService(): Promise<void> {
  service = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://service");
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      seen.push({ path: `${url.pathname}${url.search}`, body, apikey: request.headers.apikey as string, authorization: request.headers.authorization });
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url.pathname === "/auth/v1/authorize") {
        // Signing in at the provider is skipped: straight back with a code.
        response.writeHead(302, { location: `${url.searchParams.get("redirect_to")}?code=auth-code` });
        return response.end();
      }
      if (url.pathname === "/auth/v1/otp") return json(200, {});
      if (url.pathname === "/auth/v1/verify") return body.token === "123456" ? json(200, session()) : json(403, { code: 403, error_code: "otp_expired", msg: "Token has expired or is invalid" });
      if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "pkce") return body.auth_code === "auth-code" && typeof body.code_verifier === "string" ? json(200, session()) : json(400, { msg: "bad code" });
      if (url.pathname === "/auth/v1/token") return refuseRefresh ? json(400, { error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }) : json(200, session());
      if (url.pathname === "/auth/v1/logout") return json(204, {});
      json(404, { msg: "no route" });
    });
  });
  return new Promise((resolve) =>
    service.listen(0, "127.0.0.1", () => {
      serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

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
  seen = [];
  issued = 0;
  expiresIn = 3600;
  refuseRefresh = false;
  await fakeService();
  process.env.OMG_AUTH_URL = serviceUrl;
  process.env.OMG_AUTH_KEY = KEY;
  process.env.OMG_NO_BROWSER = "1";
  engine = await start();
});

afterEach(async () => {
  await engine.close();
  await new Promise((resolve) => service.close(resolve));
  rmSync(home, { recursive: true, force: true });
  for (const [name, value] of [["OMG_AUTH_URL", previous.url], ["OMG_AUTH_KEY", previous.key], ["OMG_NO_BROWSER", previous.browser]] as const)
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
    expect((await client().run("account_whoami", {})).text).toBe("Not signed in. `omg login` signs in.");
    expect((await client().run("account_login", { with: "pat@example.com" })).text).toBe("Sent a sign-in code to pat@example.com. Then: omg login pat@example.com --code <code>");
    expect(seen.at(-1)).toMatchObject({ path: "/auth/v1/otp", body: { email: "pat@example.com", create_user: true }, apikey: KEY });
    await expect(client().run("account_login", { with: "pat@example.com", code: "000000" })).rejects.toMatchObject({ body: { code: "unauthorized", message: "That code is wrong or has expired." } });
    const signedIn = await client().run("account_login", { with: "pat@example.com", code: "123 456" });
    expect(signedIn.text).toBe("Signed in as Pat Example (pat@example.com).");
    expect(signedIn.data).toEqual({ signedIn: true, user: { id: "user-1", email: "pat@example.com", name: "Pat Example" } });

    const file = path.join(home, "account.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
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
    expect(authorize.origin + authorize.pathname).toBe(`${serviceUrl}/auth/v1/authorize`);
    expect(authorize.searchParams.get("provider")).toBe("github");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("s256");
    const back = authorize.searchParams.get("redirect_to")!;
    expect(back).toMatch(new RegExp(`^${engine.url}/auth/callback/[\\w-]{32}$`));

    const page = await fetch(authorize);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Signed in to OhMyGame as Pat Example. You can close this tab.");
    expect((await client().job(job.id, 5000)) as unknown).toMatchObject({ ok: true, result: { text: "Signed in as Pat Example (pat@example.com)." } });
    // The verifier went to the service, which checks it against the challenge it was given.
    const exchange = seen.find((request) => request.path === "/auth/v1/token?grant_type=pkce")!;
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
    expiresIn = 60;
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    const tokens = await Promise.all([account.accessToken(), account.accessToken(), account.accessToken()]);
    expect(tokens).toEqual(["access-2", "access-2", "access-2"]);
    expect(seen.filter((request) => request.path === "/auth/v1/token?grant_type=refresh_token").map((request) => request.body)).toEqual([{ refresh_token: "refresh-1" }]);
    expect(JSON.parse(readFileSync(path.join(home, "account.json"), "utf8"))).toMatchObject({ refreshToken: "refresh-2" });

    refuseRefresh = true;
    await expect(account.accessToken()).rejects.toMatchObject({ code: "auth_required", message: "Your sign-in has ended. Sign in again." });
    expect((await client().run("account_whoami", {})).data).toEqual({ signedIn: false });
  });

  test("signing out ends only this engine's session there and forgets it here", async () => {
    await client().run("account_login", { with: "pat@example.com", code: "123456" });
    expect((await client().run("account_logout", {})).text).toBe("Signed out.");
    expect(seen.at(-1)).toMatchObject({ path: "/auth/v1/logout?scope=local", authorization: "Bearer access-1" });
    expect(() => statSync(path.join(home, "account.json"))).toThrow();
    expect((await client().run("account_logout", {})).text).toBe("Not signed in.");
    await expect(account.accessToken()).rejects.toMatchObject({ code: "auth_required" });
  });

  test("without a sign-in service set up, login says what's missing", async () => {
    delete process.env.OMG_AUTH_URL;
    await expect(client().run("account_login", { with: "github" })).rejects.toMatchObject({ body: { code: "unavailable", next: "omg config set auth.url <url> && omg config set auth.key <key>" } });
    await expect(client().run("account_login", { with: "someone" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    expect((await client().run("account_login", {})).text).toContain("omg login you@example.com");
  });
});
