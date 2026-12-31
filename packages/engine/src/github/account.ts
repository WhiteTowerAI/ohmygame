// The person's GitHub account, for publishing their own Skills (`omg skill publish`). They sign in with GitHub's
// device flow, as OhMyGame's Plugin Builder does and with its OAuth App: GitHub shows a code page, the engine asks
// until they have entered the code. The token, with the login, is a secret of the engine home (secrets.ts); only
// public repositories (`public_repo`).
//
// OMG_GITHUB_API replaces https://api.github.com and OMG_GITHUB_LOGIN https://github.com, for tests' fake GitHub.
import { setTimeout as delay } from "node:timers/promises";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { Secret } from "../core/secrets.ts";

/** WhiteTowerAI's OAuth App "OhMyGame Plugin Publisher". The device flow needs no secret. */
const CLIENT_ID = "Ov23liAF11z3jirdi7hJ";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_EXPIRES_IN_SECONDS = 1_800;
const MAX_POLL_INTERVAL_MS = 60_000;
const MAX_POLL_ATTEMPTS = 600;

const api = () => process.env.OMG_GITHUB_API || "https://api.github.com";
const site = () => process.env.OMG_GITHUB_LOGIN || "https://github.com";

export interface SignIn {
  /** What the person enters on GitHub. */
  code: string;
  /** Where they enter it. */
  url: string;
  expiresAt: string;
}

export interface GitHubAccountView {
  /** Signed in as. */
  login?: string;
  /** Waiting for the person to enter this code. */
  signIn?: SignIn;
  /** Why the last sign-in didn't finish. */
  problem?: string;
}

/** GitHub's REST API as the person. */
export interface GitHubApi {
  request(method: string, url: string, body?: unknown): Promise<{ status: number; data: any }>;
  /** Throws unless `answer` is a success; returns its data. */
  check(method: string, url: string, answer: { status: number; data: any }): any;
  ok(method: string, url: string, body?: unknown): Promise<any>;
  /** Uploads a release's asset: `url` is the release's `upload_url` with `{?name,label}` filled in. */
  upload(url: string, bytes: Buffer, type: string): Promise<any>;
}

/** A token GitHub no longer takes. */
class SignedOut extends EngineError {}

const accounts = new Map<string, GitHubAccount>();

export class GitHubAccount {
  /** One per engine home, so a sign-in started by one call is the one the next call sees. */
  static for(home: string): GitHubAccount {
    let account = accounts.get(home);
    if (!account) accounts.set(home, (account = new GitHubAccount(home)));
    return account;
  }

  readonly #secret: Secret;
  #signIn?: { view: SignIn; controller: AbortController; done: Promise<void> };
  #problem?: string;

  private constructor(home: string) {
    this.#secret = new Secret(home, "github.json", "GitHub");
  }

  #saved(): { token: string; login: string } | undefined {
    try {
      const saved = JSON.parse(this.#secret.read() ?? "");
      return typeof saved?.token === "string" && typeof saved.login === "string" ? saved : undefined;
    } catch {
      return undefined;
    }
  }

  view(): GitHubAccountView {
    const login = this.#saved()?.login;
    return { ...(login ? { login } : {}), ...(this.#signIn ? { signIn: this.#signIn.view } : {}), ...(this.#problem ? { problem: this.#problem } : {}) };
  }

  /** Saved OAuth token for optional authenticated GitHub reads (never returned in views or output). */
  token(): string | undefined {
    return this.#saved()?.token;
  }

  /** Clears the saved token only if it still matches `token` (avoids wiping a freshly signed-in token). */
  invalidateToken(token: string): boolean {
    if (this.#saved()?.token !== token) return false;
    this.#secret.delete();
    return true;
  }

  /** Mutable token carrier for public reads; clears the stored token if GitHub rejects it with 401. */
  publicAuth(): { token?: string; onInvalid?: (token: string) => void } {
    const token = this.token();
    return token ? { token, onInvalid: (bad) => this.invalidateToken(bad) } : {};
  }

  /** Where the token is kept, for people. */
  get keptIn(): string {
    return this.#secret.keptIn;
  }

  /** Asks GitHub for a code the person enters there, then waits for them in the background. */
  async signIn(): Promise<SignIn> {
    this.#signIn?.controller.abort();
    this.#signIn = undefined;
    this.#problem = undefined;
    const controller = new AbortController();
    const answer = await post(`${site()}/login/device/code`, { client_id: CLIENT_ID, scope: "public_repo" });
    if (typeof answer.device_code !== "string" || typeof answer.user_code !== "string" || typeof answer.verification_uri !== "string")
      throw new EngineError("unavailable", `GitHub didn't start the sign-in: ${answer.error_description ?? answer.error ?? "no code"}`, { retryable: true });
    const rawExpires = Number(answer.expires_in);
    const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? Math.min(rawExpires, MAX_EXPIRES_IN_SECONDS) : 900;
    const view = { code: answer.user_code, url: answer.verification_uri, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
    const rawInterval = Number(answer.interval);
    const interval = Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.min(rawInterval * 1000, MAX_POLL_INTERVAL_MS) : 5000;
    const signIn = {
      view,
      controller,
      done: poll(answer.device_code, interval, Date.now() + expiresIn * 1000, controller.signal)
        .then(async (token) => {
          const login = String((await client(token).ok("GET", "/user")).login);
          if (!controller.signal.aborted) this.#secret.write(JSON.stringify({ token, login }));
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) this.#problem = cause instanceof Error ? cause.message : String(cause);
        })
        .finally(() => {
          if (this.#signIn === signIn) this.#signIn = undefined;
        }),
    };
    this.#signIn = signIn;
    return view;
  }

  /** Waits for the sign-in under way, if any, to finish or stop. */
  async settled(signal?: AbortSignal): Promise<void> {
    const waiting = this.#signIn?.done;
    if (!waiting) return;
    await new Promise<void>((resolve, reject) => {
      const stop = () => reject(new EngineError("cancelled", "Stopped waiting for the GitHub sign-in"));
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      void waiting.then(() => {
        signal?.removeEventListener("abort", stop);
        resolve();
      });
    });
  }

  /** Forgets the token. GitHub keeps it until it expires or the person revokes the app there. */
  signOut(): void {
    this.#signIn?.controller.abort();
    this.#signIn = undefined;
    this.#problem = undefined;
    this.#secret.delete();
  }

  /** Stops a sign-in under way (the engine is stopping). */
  stop(): void {
    this.#signIn?.controller.abort();
    this.#signIn = undefined;
  }

  /** True when a GitHub credential record is present or locked/unreadable in the secret store. */
  hasStoredAccount(): boolean {
    try {
      return this.#secret.read({ strict: true }) !== undefined;
    } catch {
      return true;
    }
  }

  /** Runs `task` with GitHub's API as the person. A token GitHub no longer takes signs them out. */
  async session<T>(task: (github: GitHubApi) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const saved = this.#saved();
    if (!saved) throw new EngineError("auth_required", "Sign in to GitHub first", { next: "omg github login" });
    try {
      return await task(client(saved.token, signal));
    } catch (cause) {
      if (cause instanceof SignedOut) this.invalidateToken(saved.token);
      throw cause;
    }
  }
}

async function poll(deviceCode: string, interval: number, expiresAt: number, signal: AbortSignal): Promise<string> {
  const expired = () => new Error("The code expired before it was entered on GitHub. Sign in again.");
  for (let attempts = 0; attempts < MAX_POLL_ATTEMPTS; attempts++) {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw expired();
    await delay(Math.min(interval, remaining), undefined, { signal });
    if (Date.now() >= expiresAt) throw expired();
    let answer: Record<string, any>;
    try {
      answer = await post(
        `${site()}/login/oauth/access_token`,
        { client_id: CLIENT_ID, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
        signal,
      );
    } catch (cause) {
      if (signal.aborted) throw cause;
      // The code still works after a failed request, until it expires.
      if (Date.now() < expiresAt) continue;
      throw cause;
    }
    if (typeof answer.access_token === "string") return answer.access_token;
    if (answer.error === "authorization_pending") continue;
    // GitHub says how long to wait from now on.
    if (answer.error === "slow_down") {
      const nextSeconds = Number(answer.interval);
      const nextMs = Number.isFinite(nextSeconds) && nextSeconds > 0 ? nextSeconds * 1000 : interval + 5_000;
      interval = Math.min(Math.max(nextMs, 1_000), MAX_POLL_INTERVAL_MS);
    } else if (answer.error === "expired_token") throw expired();
    else if (answer.error === "access_denied") throw new Error("The sign-in was cancelled on GitHub.");
    else throw new Error(`GitHub didn't sign you in: ${answer.error_description ?? answer.error ?? "no token"}`);
  }
  throw expired();
}

async function post(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, any>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await netFetch(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(unreachable);
  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok && !body.error) throw new EngineError("unavailable", `GitHub answered the sign-in with HTTP ${response.status}`, { retryable: true });
  return body;
}

function client(token: string, signal?: AbortSignal): GitHubApi {
  const timeoutSignal = (ms: number) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));
  const request = async (method: string, url: string, body?: unknown) => {
    const response = await netFetch(`${api()}${url}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: timeoutSignal(REQUEST_TIMEOUT_MS),
    }).catch((cause) => {
      if (signal?.aborted) throw cause;
      unreachable(cause);
    });
    if (response.status === 401) throw new SignedOut("auth_required", "Your GitHub sign-in has expired or was revoked. Sign in to GitHub again.", { next: "omg github login" });
    return { status: response.status, data: await response.json().catch(() => undefined) };
  };
  const check = (method: string, url: string, { status, data }: { status: number; data: any }) => {
    if (status >= 300) throw new EngineError(status === 403 || status === 422 ? "conflict" : "unavailable", `GitHub refused ${method} ${url.replace(/\?.*$/, "")}: ${data?.message ?? `HTTP ${status}`}`);
    return data;
  };
  const upload = async (url: string, bytes: Buffer, type: string) => {
    const response = await netFetch(url, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${token}`, "content-type": type },
      body: new Uint8Array(bytes),
      signal: timeoutSignal(5 * 60_000),
    }).catch((cause) => {
      if (signal?.aborted) throw cause;
      unreachable(cause);
    });
    if (response.status === 401) throw new SignedOut("auth_required", "Your GitHub sign-in has expired or was revoked. Sign in to GitHub again.", { next: "omg github login" });
    return check("POST", new URL(url).pathname, { status: response.status, data: await response.json().catch(() => undefined) });
  };
  return { request, check, ok: async (method, url, body) => check(method, url, await request(method, url, body)), upload };
}

function unreachable(cause: unknown): never {
  throw new EngineError("unavailable", `GitHub can't be reached: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: true });
}
