import { OhMyGameError, type OhMyGameErrorCode } from "./errors.js";
import { isRecord } from "./multiplayer-protocol.js";

/**
 * Who the player is, as a bearer token for the game service. A provider returns
 * undefined when it has no player, for example before sign-in.
 */
export interface IdentityProvider {
  getToken(): Promise<string | undefined>;
}

export interface GuestIdentityOptions {
  serverUrl: string;
  /** Defaults to localStorage, so one browser stays one guest across tabs and visits. */
  storage?: Storage;
  /** @internal Where requests go when a test transport stands in for serverUrl. */
  endpoint?: string;
}

function normalizeServerUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function guestStorageKey(url: string): string {
  return `ohmygame:multiplayer:guest:${url}`;
}

function readStoredGuest(storage: Storage | undefined, key: string): { token: string; expiresAt: number } | undefined {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? "null");
    if (
      isRecord(value) &&
      typeof value.token === "string" &&
      value.token.length > 0 &&
      typeof value.expiresAt === "number" &&
      Number.isFinite(value.expiresAt)
    )
      return { token: value.token, expiresAt: value.expiresAt };
  } catch {
    /* Ignore broken storage records. */
  }
  return undefined;
}

function withCrossTabLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(name, task) as Promise<T>;
  }
  return task();
}

function readFreshGuest(storage: Storage | undefined, key: string, rawServerUrl: string): string | undefined {
  const now = Date.now() + 60_000;
  const primary = readStoredGuest(storage, key);
  if (primary && primary.expiresAt > now) return primary.token;
  const legacyKey = guestStorageKey(rawServerUrl);
  if (legacyKey !== key) {
    const legacy = readStoredGuest(storage, legacyKey);
    if (legacy && legacy.expiresAt > now) {
      // Migrate the legacy trailing-slash key into the canonical key once.
      try {
        storage?.setItem(key, JSON.stringify(legacy));
        storage?.removeItem(legacyKey);
      } catch {
        /* Guests can play without storage. */
      }
      return legacy.token;
    }
  }
  return undefined;
}

/**
 * A guest issued by the game service: no account, kept in browser storage until it
 * expires. The SDK falls back to it when the deployment allows guests.
 */
export class GuestIdentity implements IdentityProvider {
  private readonly storage?: Storage;
  private readonly key: string;
  private issuing?: Promise<string>;

  constructor(private readonly options: GuestIdentityOptions) {
    this.storage = options.storage ?? browserStorage();
    this.key = guestStorageKey(normalizeServerUrl(options.serverUrl));
  }

  async getToken(): Promise<string> {
    const fresh = readFreshGuest(this.storage, this.key, this.options.serverUrl);
    if (fresh) return fresh;
    // A join started while the client's early request is on its way waits for that one.
    this.issuing ??= withCrossTabLock(`${this.key}:issue`, () => this.issue()).finally(() => {
      this.issuing = undefined;
    });
    return this.issuing;
  }

  private async issue(): Promise<string> {
    // Another tab may have issued or renewed the guest while we waited on the cross-tab lock.
    const fresh = readFreshGuest(this.storage, this.key, this.options.serverUrl);
    if (fresh) return fresh;
    // Sending the old token, even an expired one, keeps the same guest and their saves.
    const previous = this.saved();
    const response = await serviceRequest(this.options.endpoint ?? this.options.serverUrl, "/v1/guests", {
      method: "POST",
      ...(previous ? { headers: { Authorization: `Bearer ${previous}` } } : {}),
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (
      !isRecord(value) ||
      typeof value.token !== "string" ||
      !value.token ||
      typeof value.expiresAt !== "number" ||
      !Number.isFinite(value.expiresAt)
    )
      throw new OhMyGameError("invalid_response", "Invalid guest session.");
    try {
      this.storage?.setItem(this.key, JSON.stringify(value));
      const legacyKey = guestStorageKey(this.options.serverUrl);
      if (legacyKey !== this.key) this.storage?.removeItem(legacyKey);
    } catch {
      /* Guests can play without storage. */
    }
    return value.token;
  }

  /** @internal The guest token this browser keeps, expired or not; undefined when it never played as a guest. */
  saved(): string | undefined {
    const primary = readStoredGuest(this.storage, this.key);
    if (primary) return primary.token;
    const legacyKey = guestStorageKey(this.options.serverUrl);
    if (legacyKey !== this.key) return readStoredGuest(this.storage, legacyKey)?.token;
    return undefined;
  }
  /** @internal Forgets the guest, once their data belongs to an account: the next guest is a new one. */
  forget(): void {
    try {
      const hadPrimary = this.storage?.getItem(this.key) !== null;
      this.storage?.removeItem(this.key);
      const legacyKey = guestStorageKey(this.options.serverUrl);
      if (!hadPrimary && legacyKey !== this.key) this.storage?.removeItem(legacyKey);
    } catch {
      /* Nothing kept. */
    }
  }
}

/** Codes the service may send with an error; others become request_failed. */
const SERVICE_CODES = new Set<OhMyGameErrorCode>(["quota_exceeded", "rate_limited", "conflict"]);
const responseStatuses = new WeakMap<Error, number>();

/** @internal Records an HTTP status on an OhMyGameError so callers can tell transient 5xx/429 from permanent rejections. */
export function recordResponseStatus(error: Error, status: number): void {
  responseStatuses.set(error, status);
}

/** @internal HTTP status of a serviceRequest error, when the service answered. */
export function responseStatus(cause: unknown): number | undefined {
  return cause instanceof Error ? responseStatuses.get(cause) : undefined;
}

/** @internal Creates an AbortSignal that times out after ms and also aborts when upstream does. */
export function requestSignal(ms: number, upstream?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const reason = typeof DOMException !== "undefined"
      ? new DOMException("The operation timed out.", "TimeoutError")
      : Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    controller.abort(reason);
  }, ms);
  const onUpstream = () => controller.abort(upstream?.reason);
  if (upstream) {
    if (upstream.aborted) onUpstream();
    else upstream.addEventListener("abort", onUpstream, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      upstream?.removeEventListener("abort", onUpstream);
    },
  };
}

/**
 * @internal A request to the game service with its error body turned into an OhMyGameError.
 * Statuses in accept come back as responses, such as 404 for a save that does not exist.
 */
export async function serviceRequest(serverUrl: string, path: string, options?: RequestInit, accept: readonly number[] = []): Promise<Response> {
  let target: URL;
  try {
    target = new URL(path, serverUrl);
  } catch (cause) {
    throw new OhMyGameError("invalid_option", "The game service address is invalid.", { cause });
  }
  const { signal, cleanup } = requestSignal(10_000, options?.signal);
  let response: Response;
  try {
    // The service knows players by bearer token, never by cookie. Requests without
    // credentials share one connection with the room client's matchmaking.
    response = await fetch(target, { credentials: "omit", ...options, signal });
  } catch (cause) {
    const timedOut = (isRecord(cause) && cause.name === "TimeoutError") ||
      (signal.aborted && isRecord(signal.reason) && signal.reason.name === "TimeoutError");
    throw new OhMyGameError(
      timedOut ? "timeout" : "offline",
      timedOut ? "The game service did not answer in time." : "The game service could not be reached.",
      { cause },
    );
  } finally {
    cleanup();
  }
  if (!response.ok && !accept.includes(response.status)) {
    const value: unknown = await response.json().catch(() => undefined);
    const code =
      isRecord(value) && SERVICE_CODES.has(value.code as OhMyGameErrorCode)
        ? (value.code as OhMyGameErrorCode)
        : response.status === 429
          ? "rate_limited"
          : "request_failed";
    const error = new OhMyGameError(
      code,
      isRecord(value) && typeof value.error === "string"
        ? value.error.slice(0, 300)
        : `The game service request failed (${response.status}).`,
    );
    recordResponseStatus(error, response.status);
    throw error;
  }
  return response;
}

/** @internal */
export function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}
