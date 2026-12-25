// The person's OhMyGame account, held by the engine (H7): signed in by a
// browser callback to this engine (PKCE) or by an emailed code, kept in the
// system's keychain (else <home>/account.json, readable only by this user;
// see secrets.ts) and refreshed before it expires. Tokens never leave there:
// no entry, event or log line shows them. Frontends and paired phones use
// this one session.
import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Type } from "typebox";
import { authKeyProblem, serviceUrlProblem, type Config } from "../core/config.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { Secret } from "../core/secrets.ts";
import { fetchErrorReason, netFetch } from "../core/network.ts";
import { redactSecrets } from "../core/redact.ts";
import { mayOpenBrowser } from "../core/web.ts";
import { parseRetryAfterMs } from "../gateway/errors.ts";

export const CALLBACK_PATH = "/auth/callback/";
/** Refreshed when less than this is left, so a call never starts with a token about to lapse. */
const REFRESH_BEFORE_S = 120;
const BROWSER_WAIT_MS = 5 * 60_000;
const AUTH_TIMEOUT_MS = 20_000;
const PROFILE_SYNC_TTL_MS = 6 * 60 * 60_000;
const REFRESH_BACKOFF_BASE_MS = 2_000;
const REFRESH_BACKOFF_MAX_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const KEYCHAIN_MISS_COOLDOWN_MS = 2_000;
const PROVIDERS = ["github", "google"] as const;
type Provider = (typeof PROVIDERS)[number];

/** In code points, mirroring ohmygame-cloud's account-names contract. */
const ACCOUNT_NAME_MAX_LENGTH = 24;
const RESERVED_NAME_PARTS = ["ohmygame", "official", "官方", "管理员", "客服"];

function normalizeAccountName(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function accountNameProblem(name: string): "empty" | "long" | "characters" | "reserved" | undefined {
  if (!name) return "empty";
  if (Array.from(name).length > ACCOUNT_NAME_MAX_LENGTH) return "long";
  // Allow ZWJ (\u200d) for emoji sequences; reject control, format, and private-use characters.
  if (/[\p{Cc}\p{Cf}\p{Co}]/u.test(name.replace(/\u200d/gu, ""))) return "characters";
  const compact = name.toLowerCase().replace(/[\s\p{P}\p{S}\p{M}\u200d]/gu, "");
  if (RESERVED_NAME_PARTS.some((part) => compact.includes(part))) return "reserved";
  return undefined;
}

/** Races a shared promise against a caller's own AbortSignal so cancelling one caller doesn't abort the shared work. */
export function withAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new EngineError("cancelled", "Cancelled."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new EngineError("cancelled", "Cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

export interface AccountUser {
  id: string;
  email?: string;
  name?: string;
  avatarUrl?: string;
}

interface Stored {
  version: 1;
  /** The sign-in service it came from: a session from another one doesn't count. */
  service: string;
  accessToken: string;
  refreshToken: string;
  /** Unix seconds. */
  expiresAt: number;
  user: AccountUser;
  /** Unix milliseconds when `GET /api/v1/me` last succeeded. */
  profileSyncedAt?: number;
}

/** What Supabase Auth answers with a session. */
interface AuthSession {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  user?: { id?: string; email?: string; user_metadata?: Record<string, unknown> };
}

/** What other parts of the engine may ask of the account. */
export interface AccountAccess {
  user(): AccountUser | undefined;
  /** A current access token for the cloud, refreshed if needed (or when `refresh` is set); never to be shown. */
  accessToken(signal?: AbortSignal, options?: { refresh?: boolean; failedToken?: string }): Promise<string>;
}

/**
 * Runs an authenticated HTTP request, retrying once with a freshly rotated access token if the upstream returns 401.
 * If the refresh itself fails for a non-auth reason (e.g. sign-in service unreachable or unconfigured), keeps the
 * original 401 response so callers report `auth_required` rather than masking it with a refresh transport error.
 */
export async function fetchWithTokenRetry(
  account: AccountAccess,
  send: (token: string) => Promise<Response>,
  options?: { signal?: AbortSignal | undefined; retry?: boolean },
): Promise<Response> {
  const expectedUserId = account.user()?.id;
  if (!expectedUserId) {
    throw new EngineError("auth_required", "Not signed in.", { next: "omg account login" });
  }
  const token = await account.accessToken(options?.signal);
  if (account.user()?.id !== expectedUserId) {
    throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", { next: "omg account login" });
  }
  const response = await send(token);
  if (response.status !== 401 || options?.retry === false) return response;
  if (account.user()?.id !== expectedUserId) {
    await response.body?.cancel().catch(() => {});
    throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", { next: "omg account login" });
  }
  let refreshed: string;
  try {
    refreshed = await account.accessToken(options?.signal, { refresh: true, failedToken: token });
  } catch (cause) {
    if (cause instanceof EngineError && (cause.code === "auth_required" || cause.code === "cancelled")) throw cause;
    return response;
  }
  if (account.user()?.id !== expectedUserId) {
    await response.body?.cancel().catch(() => {});
    throw new EngineError("auth_required", "Your OhMyGame account session changed. Sign in again.", { next: "omg account login" });
  }
  await response.body?.cancel().catch(() => {});
  return send(refreshed);
}

export interface AccountChange {
  user: AccountUser | undefined;
  previous: AccountUser | undefined;
  /** True when the signed-in account ID changed (sign-in, sign-out, or account switch), false for profile-only updates. */
  switched: boolean;
}

export class Account implements AccountAccess {
  readonly #secret: Secret;
  readonly #config: Config;
  readonly #fetch: typeof fetch;
  /** Read from the keychain when first needed: asking it takes a few milliseconds the engine's start shouldn't wait for. */
  #loaded = false;
  #lastMissAt = 0;
  #session: Stored | undefined;
  #refreshing: Promise<string> | undefined;
  #closed = false;
  #abandoned = false;
  readonly #shutdown = new AbortController();
  #refreshBlockedUntil = 0;
  #refreshFailures = 0;
  readonly #callbacks = new Map<string, (query: URLSearchParams) => Promise<AccountUser>>();

  constructor(home: string, config: Config, fetcher: typeof fetch = netFetch) {
    this.#secret = new Secret(home, "account.json");
    this.#config = config;
    this.#fetch = fetcher;
  }

  get #stored(): Stored | undefined {
    if (!this.#loaded) {
      const now = Date.now();
      if (this.#lastMissAt && now - this.#lastMissAt < KEYCHAIN_MISS_COOLDOWN_MS) return undefined;
      const found = this.#read();
      if (found) {
        this.#session = found;
        this.#loaded = true;
        this.#lastMissAt = 0;
      } else {
        this.#lastMissAt = now;
      }
    }
    return this.#session;
  }

  /** Where the session is kept, for people. */
  get keptIn(): string {
    return this.#secret.keptIn;
  }

  #read(): Stored | undefined {
    try {
      const value = JSON.parse(this.#secret.read() ?? "") as Partial<Stored>;
      const ok =
        value.version === 1 &&
        typeof value.service === "string" &&
        typeof value.accessToken === "string" &&
        typeof value.refreshToken === "string" &&
        typeof value.expiresAt === "number" &&
        typeof value.user?.id === "string" &&
        (value.profileSyncedAt === undefined || typeof value.profileSyncedAt === "number");
      return ok ? (value as Stored) : undefined;
    } catch {
      return undefined;
    }
  }

  #write(stored: Stored | undefined): void {
    const previous = this.#loaded ? this.#session : this.#read();
    const before = previous?.user;
    const sessionChanged = !stored || !previous || stored.user.id !== previous.user.id || stored.refreshToken !== previous.refreshToken;
    this.#session = stored;
    this.#loaded = true;
    this.#lastMissAt = 0;
    if (sessionChanged) {
      this.#refreshing = undefined;
      this.#refreshBlockedUntil = 0;
      this.#refreshFailures = 0;
    }
    if (!stored) this.#secret.delete();
    // Refresh tokens are used once: the new one must be kept before anything else happens.
    else this.#secret.write(JSON.stringify(stored));
    const after = stored?.user;
    const switched = before?.id !== after?.id;
    const changed = switched || before?.name !== after?.name || before?.avatarUrl !== after?.avatarUrl || before?.email !== after?.email;
    if (changed) for (const listener of this.onChange) listener({ user: after, previous: before, switched });
  }

  /** The sign-in service, from `auth.url` and `auth.key`. */
  #service(): { url: string; key: string } {
    const url = this.#config.get("auth.url").value?.replace(/\/+$/, "");
    const key = this.#config.get("auth.key").value;
    if (!url || !key)
      throw new EngineError("unavailable", "Sign-in isn't set up on this engine: it needs the sign-in service's address and public key.", {
        next: "omg config set auth.url <url>, then omg config set auth.key <key>",
        retryable: false,
      });
    const urlProblem = serviceUrlProblem("auth.url", url);
    if (urlProblem) throw new EngineError("invalid_input", `Invalid auth.url (${urlProblem}).`, { next: "omg config set auth.url <url>", retryable: false });
    const keyProblem = authKeyProblem(key);
    if (keyProblem) throw new EngineError("invalid_input", `Invalid auth.key (${keyProblem}).`, { next: "omg config set auth.key <key>", retryable: false });
    return { url, key };
  }

  /** Signed in, to the service set now. */
  user(): AccountUser | undefined {
    const stored = this.#stored;
    if (!stored) return undefined;
    try {
      return stored.service === this.#service().url ? stored.user : undefined;
    } catch {
      return undefined;
    }
  }

  async accessToken(signal?: AbortSignal, options?: { refresh?: boolean; failedToken?: string }): Promise<string> {
    if (!this.user()) throw new EngineError("auth_required", "Not signed in.", { next: "omg account login" });
    const stored = this.#stored!;
    const fresh = stored.expiresAt - Date.now() / 1000 > REFRESH_BEFORE_S;
    if ((!options?.refresh || (options.failedToken && options.failedToken !== stored.accessToken)) && fresh) {
      return stored.accessToken;
    }
    // One refresh at a time: the refresh token works once, so don't let one caller's abort cancel a shared rotation.
    if (!this.#refreshing) {
      if (this.#closed) throw new EngineError("cancelled", "OhMyGame is stopping.");
      const pending = this.#refresh(stored).finally(() => {
        if (this.#refreshing === pending) this.#refreshing = undefined;
      });
      this.#refreshing = pending;
    }
    return withAbort(this.#refreshing, signal);
  }

  async #refresh(stored: Stored): Promise<string> {
    const remainingMs = this.#refreshBlockedUntil - Date.now();
    if (remainingMs > 0) {
      const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
      throw new EngineError("unavailable", `The sign-in service is busy; trying again in ${seconds}s.`, { retryable: true });
    }
    try {
      const session = await this.#ask("/auth/v1/token?grant_type=refresh_token", { refresh_token: stored.refreshToken }, this.#shutdown.signal);
      if (this.#abandoned) throw new EngineError("cancelled", "OhMyGame is stopping.");
      const current = this.#stored;
      if (!current || current.user.id !== stored.user.id) {
        throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
      }
      if (current.refreshToken !== stored.refreshToken) {
        return current.accessToken;
      }
      this.#refreshBlockedUntil = 0;
      this.#refreshFailures = 0;
      return this.#keep(session, { user: current.user, profileSyncedAt: current.profileSyncedAt }).accessToken;
    } catch (cause) {
      if (this.#shutdown.signal.aborted || this.#abandoned) throw new EngineError("cancelled", "OhMyGame is stopping.");
      // The service said no (signed out elsewhere, or too old): forget it. A network failure keeps it for next time.
      if (cause instanceof AuthServiceError && cause.status >= 400 && cause.status < 500 && cause.status !== 429) {
        if (this.#stored?.user.id === stored.user.id && this.#stored?.refreshToken === stored.refreshToken) {
          this.#write(undefined);
        }
        throw new EngineError("auth_required", "Your sign-in has ended. Sign in again.", { next: "omg account login" });
      }
      const error = toEngineError(cause);
      if (error.code === "unavailable" && error.retryable && this.#stored?.user.id === stored.user.id && this.#stored?.refreshToken === stored.refreshToken) {
        this.#refreshFailures++;
        const retryAfterMs = cause instanceof AuthServiceError ? cause.retryAfterMs : undefined;
        const delayMs = retryAfterMs ?? Math.min(REFRESH_BACKOFF_MAX_MS, REFRESH_BACKOFF_BASE_MS * 2 ** (this.#refreshFailures - 1));
        this.#refreshBlockedUntil = Date.now() + delayMs;
      }
      throw error;
    }
  }

  #keep(session: AuthSession, previous?: { user: AccountUser; profileSyncedAt?: number }): Stored {
    if (!session.access_token || !session.refresh_token) throw new EngineError("failed", "The sign-in service answered without a session.");
    const fromAuth = session.user?.id ? toUser(session.user as { id: string }) : undefined;
    // Preserve the cloud-synced display name, avatar, and sync timestamp across token refreshes for the same account so stale auth metadata never clobbers a rename.
    const sameUser = Boolean(fromAuth && previous && previous.user.id === fromAuth.id);
    const user = sameUser
      ? { ...fromAuth!, ...(previous!.user.name ? { name: previous!.user.name } : {}), ...(previous!.user.avatarUrl ? { avatarUrl: previous!.user.avatarUrl } : {}) }
      : (fromAuth ?? previous?.user);
    if (!user) throw new EngineError("failed", "The sign-in service answered without a user.");
    const expiresAt = session.expires_at ?? Math.floor(Date.now() / 1000) + (session.expires_in ?? 3600);
    const profileSyncedAt = sameUser || (!fromAuth && previous) ? previous?.profileSyncedAt : undefined;
    const stored: Stored = {
      version: 1,
      service: this.#service().url,
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresAt,
      user,
      ...(profileSyncedAt !== undefined ? { profileSyncedAt } : {}),
    };
    this.#write(stored);
    return stored;
  }

  /** Stops new token refreshes and waits (up to `timeoutMs`) for an in-flight refresh before lock release. */
  async close(timeoutMs = 3_000): Promise<void> {
    this.#closed = true;
    const pending = this.#refreshing;
    if (!pending) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      pending.then(() => false, () => false),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.#abandoned = true;
      this.#shutdown.abort();
    }
  }

  /** Best-effort fetch of the Cloud profile (`GET /api/v1/me`) so Cloud display name and avatar stay in sync. */
  async syncProfile(signal?: AbortSignal, options?: { force?: boolean }): Promise<AccountUser | undefined> {
    const current = this.#stored;
    if (!current || !this.user()) return undefined;
    if (!options?.force && current.profileSyncedAt !== undefined && Date.now() - current.profileSyncedAt < PROFILE_SYNC_TTL_MS) {
      return current.user;
    }
    const cloudUrl = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!cloudUrl || serviceUrlProblem("cloud.url", cloudUrl)) return current.user;
    try {
      const timeout = AbortSignal.timeout(4000);
      const response = await fetchWithTokenRetry(
        this,
        (token) => this.#fetch(`${cloudUrl}/api/v1/me`, { headers: { authorization: `Bearer ${token}` }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }),
        { signal },
      );
      if (!response.ok || signal?.aborted) return this.user();
      const body = (await response.json().catch(() => undefined)) as { data?: { display_name?: unknown; avatar_url?: unknown } } | undefined;
      if (!body?.data || signal?.aborted || this.#closed) return this.user();
      const cloudName = typeof body.data.display_name === "string" && body.data.display_name.trim() ? body.data.display_name.trim() : undefined;
      const cloudAvatar = safeAvatar(body.data.avatar_url);
      const latest = this.#stored;
      if (!latest || latest.user.id !== current.user.id) return this.user();
      const nextUser: AccountUser = { ...latest.user, ...(cloudName ? { name: cloudName } : {}), ...(cloudAvatar ? { avatarUrl: cloudAvatar } : {}) };
      this.#write({ ...latest, user: nextUser, profileSyncedAt: Date.now() });
      return nextUser;
    } catch {
      return this.user();
    }
  }

  /** A POST to the sign-in service; its error message, never a token, when it refuses. */
  async #ask(pathname: string, body: unknown, signal?: AbortSignal, token?: string, timeoutMs = AUTH_TIMEOUT_MS): Promise<AuthSession> {
    const { url, key } = this.#service();
    const timeout = AbortSignal.timeout(timeoutMs);
    const effectiveSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`${url}${pathname}`, {
        method: "POST",
        headers: { apikey: key, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        signal: effectiveSignal,
      });
      text = await response.text();
    } catch (cause) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      const secrets = [token, ...extractSecretStrings(body)];
      throw new EngineError("unavailable", unreachableMessage("the sign-in service", cause, { timedOut: timeout.aborted, secrets }), { retryable: true });
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // Not JSON: only the status says anything.
    }
    if (!response.ok) {
      const said = [parsed.error_description, parsed.msg, parsed.message, parsed.error].find((value) => typeof value === "string") as string | undefined;
      const rawRetryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
      const retryAfterMs = rawRetryAfter !== undefined && rawRetryAfter > 0 ? Math.min(rawRetryAfter, MAX_RETRY_AFTER_MS) : undefined;
      throw new AuthServiceError(response.status, said ?? `HTTP ${response.status}`, retryAfterMs);
    }
    return parsed as AuthSession;
  }

  /** Emails a one-time code; the first sign-in makes the account. */
  async sendCode(email: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.#ask("/auth/v1/otp", { email, create_user: true }, signal);
    } catch (cause) {
      throw toEngineError(cause);
    }
  }

  async verifyCode(email: string, code: string, signal?: AbortSignal): Promise<AccountUser> {
    try {
      const stored = this.#keep(await this.#ask("/auth/v1/verify", { type: "email", email, token: code }, signal));
      return (await this.syncProfile(signal, { force: true })) ?? stored.user;
    } catch (cause) {
      if (cause instanceof AuthServiceError && (cause.status === 401 || cause.status === 403))
        throw new EngineError("unauthorized", "That code is wrong or has expired.", { next: `omg account login ${email}` });
      throw toEngineError(cause);
    }
  }

  /**
   * Signs in through the browser: the service sends it back to this engine's address with a code, traded here
   * for a session with the verifier only this engine knows. Waits for that, up to five minutes.
   */
  async signInWithBrowser(provider: Provider, engineUrl: string, options: { signal: AbortSignal; open(url: string): boolean; progress(message: string): void }): Promise<AccountUser> {
    const { url } = this.#service();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const id = randomBytes(24).toString("base64url");
    const query = new URLSearchParams({ provider, redirect_to: `${engineUrl}${CALLBACK_PATH}${id}`, code_challenge: challenge, code_challenge_method: "s256" });
    const authorize = `${url}/auth/v1/authorize?${query}`;
    return new Promise<AccountUser>((resolve, reject) => {
      const finish = (outcome: AccountUser | Error) => {
        clearTimeout(timer);
        this.#callbacks.delete(id);
        options.signal.removeEventListener("abort", cancelled);
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome);
      };
      const cancelled = () => finish(new EngineError("cancelled", "Sign-in cancelled."));
      const timer = setTimeout(() => finish(new EngineError("failed", "Nobody finished signing in within five minutes.", { next: `omg account login ${provider}` })), BROWSER_WAIT_MS);
      options.signal.addEventListener("abort", cancelled, { once: true });
      this.#callbacks.set(id, async (answer) => {
        // Used once, whatever happens next.
        this.#callbacks.delete(id);
        try {
          const refused = answer.get("error_description") ?? answer.get("error");
          if (refused) throw new EngineError("unauthorized", `The sign-in was refused: ${refused}`);
          const code = answer.get("code");
          if (!code) throw new EngineError("failed", "The browser came back without a sign-in code.");
          const session = await this.#ask("/auth/v1/token?grant_type=pkce", { auth_code: code, code_verifier: verifier }, options.signal);
          // Sign-in is committed once the token exchange succeeds: don't let an onChange listener or closing dialog abort profile sync or fail the job.
          options.signal.removeEventListener("abort", cancelled);
          const stored = this.#keep(session);
          const user = (await this.syncProfile(this.#shutdown.signal, { force: true })) ?? stored.user;
          finish(user);
          return user;
        } catch (cause) {
          const error =
            cause instanceof AuthServiceError && (cause.status === 400 || cause.status === 401 || cause.status === 403)
              ? new EngineError("unauthorized", `The sign-in was refused: ${cause.message}`)
              : toEngineError(cause);
          finish(error);
          throw error;
        }
      });
      const opened = options.open(authorize);
      options.progress(opened ? "Waiting for you to sign in in the browser" : `Open this address on this computer to sign in: ${authorize}`);
    });
  }

  /** GET /auth/callback/<id>: where the browser lands after signing in. Answers with a small page. */
  async callback(url: URL, response: ServerResponse): Promise<void> {
    const handler = this.#callbacks.get(url.pathname.slice(CALLBACK_PATH.length));
    let status = 200;
    let message: string;
    if (!handler) {
      status = 404;
      message = "This sign-in link was used or has expired. Start again from OhMyGame.";
    } else {
      try {
        const user = await handler(url.searchParams);
        message = `Signed in to OhMyGame as ${user.name ?? user.email ?? "you"}. You can close this tab.`;
      } catch (cause) {
        status = cause instanceof EngineError && cause.code === "unavailable" ? 503 : 401;
        message = `${cause instanceof Error ? cause.message : String(cause)} Start again from OhMyGame.`;
      }
    }
    const page = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>OhMyGame</title><body style="font:14px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0"><p>${escapeHtml(message)}</p>`;
    response.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    });
    response.end(page);
  }

  /** Called when the signed-in account or its profile changes (sign-in, sign-out, switch, rename, profile sync). */
  readonly onChange: ((change: AccountChange) => void)[] = [];

  /** Changes the account's display name on OhMyGame's cloud (`PATCH /api/v1/me/profile`) and updates the local session. */
  async rename(rawName: string, signal?: AbortSignal): Promise<AccountUser> {
    const displayName = normalizeAccountName(rawName);
    const problem = accountNameProblem(displayName);
    if (problem === "empty") throw new EngineError("invalid_input", "Give a display name.");
    if (problem === "long") throw new EngineError("invalid_input", `Use at most ${ACCOUNT_NAME_MAX_LENGTH} characters for your display name.`);
    if (problem === "characters") throw new EngineError("invalid_input", "The display name contains unsupported characters.");
    if (problem === "reserved") throw new EngineError("invalid_input", "This display name is reserved.");
    const cloudUrl = this.#config.get("cloud.url").value?.replace(/\/+$/, "");
    if (!cloudUrl) throw new EngineError("unavailable", "OhMyGame's cloud isn't set up on this engine.", { next: "omg config set cloud.url <url>", retryable: false });
    const cloudProblem = serviceUrlProblem("cloud.url", cloudUrl);
    if (cloudProblem) throw new EngineError("invalid_input", `Invalid cloud.url (${cloudProblem}).`, { next: "omg config set cloud.url <url>", retryable: false });
    const initiatingId = this.user()?.id;
    let usedToken: string | undefined;
    const send = (token: string) => {
      usedToken = token;
      return this.#fetch(`${cloudUrl}/api/v1/me/profile`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ display_name: displayName }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      });
    };
    let response: Response;
    try {
      response = await fetchWithTokenRetry(this, send, { signal });
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      throw new EngineError("unavailable", unreachableMessage("OhMyGame's cloud", cause, { secrets: [usedToken] }), { retryable: true });
    }
    const ownerId = initiatingId ?? this.user()?.id;
    const body = (await response.json().catch(() => undefined)) as
      | { data?: { display_name?: unknown; avatar_url?: unknown }; error?: { code?: string; message?: string } | string; message?: unknown }
      | undefined;
    if (!response.ok) {
      const err = typeof body?.error === "string" ? { code: body.error } : body?.error;
      const topMessage = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : undefined;
      const msg = err?.message ?? topMessage ?? `The cloud answered ${response.status}${err?.code ? ` (${err.code})` : ""}.`;
      if (response.status === 401) throw new EngineError("auth_required", `OhMyGame's cloud didn't take the sign-in: ${msg}`, { next: "omg account login" });
      if (response.status === 409) throw new EngineError("conflict", msg);
      if (response.status === 400 || response.status === 422) throw new EngineError("invalid_input", msg);
      if (response.status === 429 || response.status >= 500) throw new EngineError("unavailable", msg, { retryable: true });
      throw new EngineError("failed", msg);
    }
    const current = this.#stored;
    if (!current || !ownerId || current.user.id !== ownerId) {
      throw new EngineError("conflict", "The signed-in account changed before the rename finished.");
    }
    const savedName = typeof body?.data?.display_name === "string" && body.data.display_name.trim() ? body.data.display_name.trim() : displayName;
    const savedAvatar = safeAvatar(body?.data?.avatar_url);
    const nextUser: AccountUser = { ...current.user, name: savedName, ...(savedAvatar ? { avatarUrl: savedAvatar } : {}) };
    this.#write({ ...current, user: nextUser, profileSyncedAt: Date.now() });
    return nextUser;
  }

  /** Signs this engine out; other devices signed in to the account stay signed in. */
  async signOut(): Promise<{ wasSignedIn: boolean; serviceReached: boolean }> {
    const stored = this.#stored;
    if (!stored) return { wasSignedIn: false, serviceReached: true };
    this.#write(undefined);
    let serviceReached = true;
    try {
      await this.#ask("/auth/v1/logout?scope=local", {}, undefined, stored.accessToken, 10_000);
    } catch (cause) {
      // An expired token is already as good as signed out there.
      serviceReached = cause instanceof AuthServiceError;
    }
    return { wasSignedIn: true, serviceReached };
  }
}

const SECRET_BODY_FIELDS = ["refresh_token", "auth_code", "code_verifier", "token", "password"] as const;

function extractSecretStrings(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  const values: string[] = [];
  for (const field of SECRET_BODY_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) values.push(value);
  }
  return values;
}

function unreachableMessage(service: string, cause: unknown, options: { timedOut?: boolean; secrets?: (string | undefined)[] } = {}): string {
  const raw = options.timedOut ? "timed out" : fetchErrorReason(cause);
  // Redact any inline URL userinfo password, credential token, or request secret that a transport error could echo.
  const reason = redactSecrets(raw, { known: options.secrets, replacement: "***", minKnownLength: 1 });
  return `Couldn't reach ${service} (${reason}). Check your network connection or network.proxy setting.`;
}

class AuthServiceError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function toEngineError(cause: unknown): EngineError {
  if (cause instanceof EngineError) return cause;
  if (cause instanceof AuthServiceError) {
    if (cause.status === 429) {
      const wait = cause.retryAfterMs ? ` Try again in ${Math.max(1, Math.ceil(cause.retryAfterMs / 1000))}s.` : "";
      return new EngineError("unavailable", `The sign-in service asks to wait: ${cause.message}${wait}`, { retryable: true });
    }
    if (cause.status >= 500) return new EngineError("unavailable", `The sign-in service failed: ${cause.message}`, { retryable: true });
    return new EngineError("failed", `The sign-in service refused: ${cause.message}`);
  }
  return new EngineError("failed", cause instanceof Error ? cause.message : String(cause));
}

function safeAvatar(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function toUser(user: { id: string; email?: string; user_metadata?: Record<string, unknown> }): AccountUser {
  const metadata = user.user_metadata ?? {};
  const name = [metadata.full_name, metadata.name, metadata.user_name].find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const avatarUrl = safeAvatar(metadata.avatar_url) ?? safeAvatar(metadata.picture);
  return { id: user.id, ...(user.email ? { email: user.email } : {}), ...(name ? { name: name.trim() } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function describe(user: AccountUser): string {
  return user.name && user.email ? `${user.name} (${user.email})` : (user.name ?? user.email ?? user.id);
}

export function accountEntries(account: Account, engineUrl: () => string, openBrowser: (url: string) => boolean): Entry[] {
  return [
    defineEntry({
      name: "account_login",
      command: ["account", "login"],
      agents: false,
      summary: "Sign in to OhMyGame",
      description:
        "`omg account login github` or `omg account login google` signs in in the browser on this computer. `omg account login you@example.com` emails a code; then `omg account login you@example.com --code <code>` signs in, from anywhere, including SSH. The engine keeps the sign-in; paired phones use it too.",
      risk: "write",
      scope: "global",
      positional: ["with"],
      input: Type.Object({
        with: Type.Optional(Type.String({ description: "github, google, or your email address" })),
        code: Type.Optional(Type.String({ minLength: 4, maxLength: 12, description: "The code from the email" })),
        browser: Type.Boolean({ default: true, description: "Open the browser; --no-browser only prints the address" }),
      }),
      async run(input, context) {
        const how = input.with?.trim();
        if (!how) {
          const user = account.user();
          const ways = "  omg account login github\n  omg account login google\n  omg account login you@example.com   (emails a code)";
          return { text: user ? `Signed in as ${describe(user)}. To switch:\n${ways}` : `Sign in with one of:\n${ways}`, data: { signedIn: !!user, ...(user ? { user } : {}) } };
        }
        if ((PROVIDERS as readonly string[]).includes(how.toLowerCase())) {
          if (input.code) throw new EngineError("invalid_input", "--code is for email sign-in.");
          const user = await account.signInWithBrowser(how.toLowerCase() as Provider, engineUrl(), {
            signal: context.signal,
            open: (url) => mayOpenBrowser(context, input.browser) && openBrowser(url),
            progress: (message) => context.progress(message, { prompt: true }),
          });
          return { text: `Signed in as ${describe(user)}.`, data: { signedIn: true, user } };
        }
        if (!EMAIL.test(how)) throw new EngineError("invalid_input", `${how} isn't github, google or an email address.`, { next: "omg account login" });
        if (input.code) {
          const user = await account.verifyCode(how, input.code.replace(/\s+/g, ""), context.signal);
          return { text: `Signed in as ${describe(user)}.`, data: { signedIn: true, user } };
        }
        await account.sendCode(how, context.signal);
        return { text: `Sent a sign-in code to ${how}. Then: omg account login ${how} --code <code>`, data: { sent: true, email: how } };
      },
    }),
    defineEntry({
      name: "account_logout",
      command: ["account", "logout"],
      agents: false,
      summary: "Sign out of OhMyGame on this computer",
      risk: "write",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const { wasSignedIn, serviceReached } = await account.signOut();
        const text = !wasSignedIn ? "Not signed in." : serviceReached ? "Signed out." : "Signed out on this computer. The sign-in service couldn't be reached, so the old sign-in lapses on its own within the hour.";
        return { text, data: { signedIn: false } };
      },
    }),
    defineEntry({
      name: "account_rename",
      command: ["account", "rename"],
      agents: false,
      summary: "Change your OhMyGame display name",
      description: "Updates the display name shown across OhMyGame, your published games, and community comments (up to 24 characters).",
      risk: "write",
      scope: "global",
      positional: ["name"],
      input: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 80, description: "Your new display name (1–24 characters)" }),
      }),
      async run(input, context) {
        const user = await account.rename(input.name, context.signal);
        return { text: `Display name updated to ${user.name}.`, data: { user } };
      },
    }),
    defineEntry({
      name: "account_whoami",
      command: ["account", "status"],
      summary: "Show who is signed in",
      risk: "read",
      scope: "global",
      input: Type.Object({
        refresh: Type.Optional(Type.Boolean({ description: "Refresh display name and avatar from OhMyGame's cloud" })),
      }),
      async run(input, context) {
        const user = input.refresh ? await account.syncProfile(context.signal, { force: true }) : account.user();
        return user ? { text: `Signed in as ${describe(user)}.`, data: { signedIn: true, user, keptIn: account.keptIn } } : { text: "Not signed in. `omg account login` signs in.", data: { signedIn: false } };
      },
    }),
  ];
}
