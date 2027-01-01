// The network proxy (`omg config set network.proxy http://host:port`), for people whose network reaches the
// internet only through one. The engine's own requests out (generation plugins, the cloud, sign-in, updates,
// example downloads, plugin downloads) go through `netFetch`; what it starts (agents, plugins' programs, a game's
// build) gets HTTP(S)_PROXY in its environment, with NO_PROXY keeping this computer's addresses direct.
// Requests to this computer never go through it: the web page, a game's preview.
// undici's ProxyAgent, given to Node's own fetch (undici 7 as well). Taken from its files rather than its index, which
// captures its own path (a path of the build machine in the package's bundle), so its index's one piece of setup is
// done here: dispatchers get `connect` (the CONNECT a tunnel to an https host starts with) and the rest of its API.
import { Type } from "typebox";
import type { ProxyAgent as Agent } from "undici";
// @ts-expect-error undici has no types for its lib/ files
import api from "undici/lib/api/index.js";
// @ts-expect-error
import Dispatcher from "undici/lib/dispatcher/dispatcher.js";
// @ts-expect-error
import proxyAgent from "undici/lib/dispatcher/proxy-agent.js";

import { defineEntry, type Entry } from "./entry.ts";
import { execProgram } from "./process.ts";
import { ENGINE_VERSION } from "./version.ts";

Object.assign((Dispatcher as { prototype: object }).prototype, api);
const ProxyAgent = proxyAgent as typeof Agent;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const NO_PROXY = "localhost,127.0.0.1,::1";
const VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;

/** Parses a strict dotted-quad IPv4 address (`0..255`, no leading zeros); returns `undefined` for domains or malformed strings. */
export function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return undefined;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3])];
}

let proxy: string | undefined;
let bypass: string[] = [];
let agent: Agent | undefined;
// What the engine was started with, put back when the setting is cleared.
const started: Partial<Record<(typeof VARIABLES)[number], string>> = Object.fromEntries(VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]!]));

/** Trims whitespace and prepends `http://` when no `scheme://` is present (handling `localhost:7890` without letting `new URL` treat `localhost:` as a URL scheme). */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Why `value` can't be a proxy, or undefined when it can: [http(s)://][user:password@]host[:port]. */
export function proxyProblem(value: string): string | undefined {
  const normalized = normalizeProxyUrl(value);
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return `${value} isn't an address; a proxy looks like http://127.0.0.1:7890`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `A proxy starts with http:// or https:// (SOCKS isn't supported); got ${url.protocol}`;
  if (!url.hostname) return `${value} isn't an address; a proxy looks like http://127.0.0.1:7890`;
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return "A proxy is only an address and a port, with no path";
  return undefined;
}

/** The proxy the engine's requests go through now, if any. */
export const proxyInUse = (): string | undefined => proxy;

/** The hosts and suffixes that skip the proxy (in addition to loopback). */
export const bypassInUse = (): readonly string[] => bypass;

/** The address with its password hidden, for output. */
export function shownProxy(value: string): string {
  try {
    const url = new URL(normalizeProxyUrl(value));
    if (url.password) url.password = "***";
    return url.href.replace(/\/$/, "");
  } catch {
    return value;
  }
}

/** Why `value` can't be a bypass list, or undefined when it can: comma-separated hosts or suffixes. */
export function bypassProblem(value: string): string | undefined {
  if (value.length > 2000) return "network.bypass is at most 2,000 characters";
  const entries = parseBypass(value);
  if (!entries.length) return "network.bypass lists comma-separated hosts, e.g. *.local, internal.example.com";
  if (entries.some((entry) => /[\s/\\?#]/.test(entry))) return "Each bypass entry is a host or suffix like *.local or internal.example.com";
  return undefined;
}

function parseBypass(value: string | undefined): string[] {
  return (value ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

function parseHostPort(raw: string): { host: string; port?: string } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close !== -1) {
      const host = trimmed.slice(1, close);
      const rest = trimmed.slice(close + 1);
      const port = /^:\d+$/.test(rest) ? rest.slice(1) : undefined;
      return { host, ...(port ? { port } : {}) };
    }
  }
  // Only split `:port` when there is a single colon (otherwise it's an unbracketed IPv6 literal).
  const first = trimmed.indexOf(":");
  const last = trimmed.lastIndexOf(":");
  if (first !== -1 && first === last && /^\d+$/.test(trimmed.slice(last + 1))) {
    return { host: trimmed.slice(0, last), port: trimmed.slice(last + 1) };
  }
  return { host: trimmed.replace(/^\[|\]$/g, "") };
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
}

/** Whether `url` matches a bypass entry: exact host, `.suffix`, `*.suffix`, or `*`, honoring optional `:port`. */
function shouldBypass(url: URL, entries: readonly string[]): boolean {
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.replace(/^\[|\]$/g, "");
  const port = url.port || defaultPort(url.protocol);
  if (LOOPBACK.has(rawHost) || LOOPBACK.has(host)) return true;
  for (const raw of entries) {
    const parsed = parseHostPort(raw);
    if (!parsed.host) continue;
    if (parsed.port && parsed.port !== port) continue;
    if (parsed.host === "*" || host === parsed.host) return true;
    const suffix = parsed.host.startsWith("*.") ? parsed.host.slice(1) : parsed.host.startsWith(".") ? parsed.host : `.${parsed.host}`;
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

/** Uses `value` from now on (undefined: none), for the engine's requests and the programs it starts. */
export function useProxy(value: string | undefined, bypassValue?: string): void {
  const nextProxy = value ? normalizeProxyUrl(value) || undefined : undefined;
  const nextBypass = parseBypass(bypassValue);
  if (nextProxy === proxy && nextBypass.join(",") === bypass.join(",")) return;
  void agent?.close().catch(() => {});
  agent = undefined;
  proxy = nextProxy;
  bypass = nextBypass;
  for (const name of VARIABLES) {
    const earlier = started[name];
    if (earlier === undefined) delete process.env[name];
    else process.env[name] = earlier;
  }
  if (!proxy) return;
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const) process.env[name] = proxy;
  const others = (started.NO_PROXY ?? started.no_proxy ?? "").split(",").map((host) => host.trim()).filter(Boolean);
  process.env.NO_PROXY = process.env.no_proxy = [...new Set([...NO_PROXY.split(","), ...bypass, ...others])].join(",");
}

function sendWithProxy(url: URL, init: RequestInit | undefined, bypassList: readonly string[], activeProxy: string): Promise<Response> {
  if (shouldBypass(url, bypassList)) return fetch(url, init);
  // Bun's fetch takes the proxy itself (the engine runs on Bun in development); Node's is undici, given an agent.
  if (process.versions.bun) return fetch(url, { ...init, proxy: activeProxy } as RequestInit);
  // Plain http is forwarded as most proxies expect; https goes through a tunnel (CONNECT).
  agent ??= new ProxyAgent({ uri: activeProxy, proxyTunnel: false });
  return fetch(url, { ...init, dispatcher: agent } as RequestInit);
}

/** Whether `cause` (or its immediate `Error.cause`) is a `TimeoutError`. */
export function isTimeoutError(cause: unknown): boolean {
  if (cause instanceof Error && cause.name === "TimeoutError") return true;
  const inner = (cause as { cause?: unknown } | undefined)?.cause;
  return inner instanceof Error && inner.name === "TimeoutError";
}

/** Unwraps Node/undici `fetch failed` errors to their underlying cause and hides any proxy password. */
export function fetchErrorReason(cause: unknown, timeoutText = "timed out"): string {
  if (isTimeoutError(cause)) return timeoutText;
  const inner = (cause as { cause?: { message?: string; code?: string; errors?: { message?: string; code?: string }[] } } | undefined)?.cause;
  const nested = inner?.errors?.find((item) => item?.message || item?.code);
  const raw = nested?.message || nested?.code || inner?.message || inner?.code || (cause instanceof Error ? cause.message : String(cause));
  const code = nested?.code ?? inner?.code;
  const reason = code && !raw.includes(code) ? `${raw} (${code})` : raw;
  const password = proxy && new URL(proxy).password;
  if (!password) return reason;
  let decoded = password;
  try {
    decoded = decodeURIComponent(password);
  } catch {}
  return reason.replaceAll(password, "***").replaceAll(decoded, "***");
}

/** Human-readable explanation when a `netFetch` call fails before completing. */
export function describeFetchError(target: URL, cause: unknown): string {
  const reason = fetchErrorReason(cause);
  const activeProxy = proxy && !shouldBypass(target, bypass) ? proxy : undefined;
  const how = activeProxy ? `through ${shownProxy(activeProxy)}` : "directly";
  return `Couldn't reach ${target.host} (${how}): ${reason}`;
}

const USER_AGENT = `ohmygame-engine/${ENGINE_VERSION}`;

function withUserAgent(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
  return headers;
}

/** `fetch`, through the proxy when one is set and the address isn't bypassed, re-evaluating bypass and stripping auth headers on cross-origin redirects. */
export const netFetch: typeof fetch = async (input, init) => {
  const headers = withUserAgent(input, init);
  const activeProxy = proxy;
  const hasCustomAuth = headers.has("x-api-key") || headers.has("x-goog-api-key");
  const mode = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
  if (!activeProxy && (!hasCustomAuth || mode !== "follow")) return fetch(input, { ...init, headers });
  const bypassList = bypass;
  const baseInit: RequestInit =
    input instanceof Request
      ? {
          cache: input.cache,
          credentials: input.credentials,
          integrity: input.integrity,
          mode: input.mode,
          referrer: input.referrer,
          referrerPolicy: input.referrerPolicy,
          signal: input.signal,
          ...init,
        }
      : { ...init };
  baseInit.signal?.throwIfAborted();
  let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const hasRequestBody = input instanceof Request && init?.body === undefined && input.body !== null && method !== "GET" && method !== "HEAD";
  let requestBackup: Request | undefined = mode === "follow" && hasRequestBody ? input.clone() : undefined;
  // Wrapping `input` in `new Request` marks `input.bodyUsed = true` synchronously before the first `await`, matching native `fetch`.
  const hop0Request = hasRequestBody
    ? new Request(input, { ...baseInit, method, headers, redirect: mode === "follow" ? "manual" : mode })
    : undefined;
  let body: RequestInit["body"] = init?.body !== undefined ? init.body : hop0Request?.body;
  let currentUrl = new URL(input instanceof Request ? input.url : String(input));
  const buildInit = (redirect: RequestInit["redirect"], hopBody: RequestInit["body"]): RequestInit => {
    const next: RequestInit & { duplex?: "half" } = { ...baseInit, method, headers, body: hopBody, redirect };
    if (hopBody instanceof ReadableStream) next.duplex = "half";
    return next;
  };
  const send = (target: URL, hopInit: RequestInit) =>
    activeProxy ? sendWithProxy(target, hopInit, bypassList, activeProxy) : fetch(target, hopInit);
  if (mode !== "follow") return send(currentUrl, buildInit(mode, body));

  let activeHopBody: RequestInit["body"];
  try {
    for (let hops = 0; hops < 10; hops++) {
      // Hop 0 consumes the caller's Request body so `input.bodyUsed` matches native `fetch`; later hops clone `requestBackup`.
      activeHopBody = hops === 0 ? body : requestBackup ? requestBackup.clone().body : body;
      const response = await send(currentUrl, buildInit("manual", activeHopBody));
      activeHopBody = undefined;
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("proxy-authorization");
        headers.delete("x-api-key");
        headers.delete("x-goog-api-key");
      }
      const rewriteToGet = (response.status === 303 && method !== "GET" && method !== "HEAD") || ((response.status === 301 || response.status === 302) && method === "POST");
      if (rewriteToGet) {
        method = "GET";
        body = undefined;
        if (requestBackup) {
          void requestBackup.body?.cancel().catch(() => {});
          requestBackup = undefined;
        }
        headers.delete("content-length");
        headers.delete("content-type");
        headers.delete("content-encoding");
        headers.delete("content-language");
        headers.delete("content-location");
      } else if (!requestBackup && body instanceof ReadableStream) {
        await response.body?.cancel().catch(() => {});
        throw new TypeError("Cannot follow redirect with a non-replayable ReadableStream body");
      }
      await response.body?.cancel().catch(() => {});
      currentUrl = nextUrl;
    }
    throw new TypeError("Too many redirects");
  } finally {
    // Cancel without awaiting: awaiting one branch of a tee'd ReadableStream blocks if the other branch was aborted before drain.
    if (activeHopBody instanceof ReadableStream && !activeHopBody.locked) void activeHopBody.cancel().catch(() => {});
    if (requestBackup) void requestBackup.body?.cancel().catch(() => {});
  }
};

const formatByteCap = (maxBytes: number) =>
  maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;

/** Thrown by `readResponseBytes` / `readResponseText` when a response exceeds its configured byte cap. */
export class ResponseTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number, label = "The response") {
    super(`${label} is larger than ${formatByteCap(maxBytes)}`);
    this.name = "ResponseTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/**
 * Reads a fetch response body via streaming while enforcing a hard `maxBytes` cap, including on chunked transfers
 * without `Content-Length`. Cancels the stream immediately when exceeded and falls back safely when `body` is null.
 */
export async function readResponseBytes(response: Response, maxBytes: number, label?: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(maxBytes, label);
  }
  if (!response.body) {
    const raw = typeof response.arrayBuffer === "function" ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array();
    if (raw.byteLength > maxBytes) throw new ResponseTooLargeError(maxBytes, label);
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(maxBytes, label);
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (!(cause instanceof ResponseTooLargeError)) await reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array();
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads a UTF-8 response body via streaming while enforcing a hard `maxBytes` cap. */
export async function readResponseText(response: Response, maxBytes: number, label?: string): Promise<string> {
  return new TextDecoder().decode(await readResponseBytes(response, maxBytes, label));
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * Reads and parses a bounded JSON error body, returning `undefined` on malformed or oversized payloads while
 * propagating aborted or timed-out reads so callers never mask cancellation or timeout as an HTTP status error.
 */
export async function readErrorJson<T = unknown>(
  response: Response,
  signal?: AbortSignal,
  maxBytes = MAX_ERROR_BODY_BYTES,
): Promise<T | undefined> {
  try {
    return JSON.parse(await readResponseText(response, maxBytes, "The error response")) as T;
  } catch (cause) {
    if (signal?.aborted || isTimeoutError(cause)) throw cause;
    return undefined;
  }
}

export const RETRYABLE_HTTP_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export function retryBackoffMs(attempt: number, retryAfter: string | null, baseDelayMs: number, maxDelayMs: number): number {
  const backoff = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  if (!retryAfter) return backoff;
  const trimmed = retryAfter.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Math.max(Number(trimmed) * 1_000, 0), maxDelayMs);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), maxDelayMs);
  return backoff;
}

export function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Cancelled"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface NetFetchRetryOptions {
  /** Number of retries after the first attempt (default 2). */
  retries?: number;
  /** Per-attempt timeout in ms. */
  timeoutMs?: number;
  /** Initial backoff delay in ms (default 200). */
  baseDelayMs?: number;
  /** Maximum backoff or Retry-After delay in ms (default 2_000). */
  maxDelayMs?: number;
  /** HTTP statuses eligible for retry (defaults to `RETRYABLE_HTTP_STATUS`). */
  retryStatuses?: ReadonlySet<number>;
  /** Underlying fetch implementation (defaults to `netFetch`). */
  fetcher?: typeof fetch;
}

/**
 * `netFetch` with short-backoff retries for transient failures (network errors, per-attempt timeouts, HTTP
 * 408/429/5xx). Fails fast on permanent 4xx responses (400/401/403/404) and caller aborts.
 */
export async function fetchWithRetry(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  options: NetFetchRetryOptions = {},
): Promise<Response> {
  const maxRetries = Math.max(0, options.retries ?? 2);
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 2_000;
  const retryStatuses = options.retryStatuses ?? RETRYABLE_HTTP_STATUS;
  const runFetch = options.fetcher ?? netFetch;
  const callerSignal = init?.signal ?? undefined;
  for (let attempt = 0; ; attempt++) {
    if (callerSignal?.aborted) throw callerSignal.reason ?? new Error("Cancelled");
    const canRetry = attempt < maxRetries;
    const attemptSignal =
      options.timeoutMs !== undefined
        ? callerSignal
          ? AbortSignal.any([callerSignal, AbortSignal.timeout(options.timeoutMs)])
          : AbortSignal.timeout(options.timeoutMs)
        : callerSignal;
    let response: Response;
    try {
      response = await runFetch(input, { ...init, ...(attemptSignal ? { signal: attemptSignal } : {}) });
    } catch (cause) {
      if (callerSignal?.aborted) throw callerSignal.reason ?? cause;
      if (!canRetry) throw cause;
      if (init?.redirect === "error" && /redirect/i.test(fetchErrorReason(cause))) throw cause;
      await waitAbortable(retryBackoffMs(attempt, null, baseDelayMs, maxDelayMs), callerSignal);
      continue;
    }
    if (canRetry && retryStatuses.has(response.status)) {
      const retryAfter = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => {});
      await waitAbortable(retryBackoffMs(attempt, retryAfter, baseDelayMs, maxDelayMs), callerSignal);
      continue;
    }
    return response;
  }
}

/** Where `omg network check` knocks: a model provider's API, which answers anyone (401 without a key). */
const CHECK_URL = "https://api.openai.com/v1/models";

/**
 * The proxy this computer's own settings name, as an address the setting takes: macOS's network settings (`scutil
 * --proxy`), Windows' Internet settings, else what the engine was started with (HTTPS_PROXY). Undefined when none,
 * or one with a password, which isn't shown.
 */
async function systemProxy(): Promise<string | undefined> {
  let found: string | undefined;
  if (process.platform === "darwin") {
    const text = (await execProgram("scutil", ["--proxy"], { timeout: 3000 }).catch(() => undefined))?.stdout ?? "";
    const field = (name: string) => text.match(new RegExp(`\\b${name} : (\\S+)`))?.[1];
    const kind = ["HTTPS", "HTTP"].find((each) => field(`${each}Enable`) === "1" && field(`${each}Proxy`));
    if (kind) found = `http://${field(`${kind}Proxy`)}:${field(`${kind}Port`) ?? 80}`;
  } else if (process.platform === "win32") {
    const text = (await execProgram("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"], { timeout: 3000 }).catch(() => undefined))?.stdout ?? "";
    const server = /ProxyEnable\s+REG_DWORD\s+0x1\b/.test(text) ? text.match(/ProxyServer\s+REG_SZ\s+(\S+)/)?.[1] : undefined;
    // One address for all, or one per protocol: "http=host:port;https=host:port".
    const parts = new Map(server?.split(";").map((part): [string, string] => (part.includes("=") ? (part.split("=", 2) as [string, string]) : ["", part])));
    const address = parts.get("https") ?? parts.get("http") ?? parts.get("");
    if (address) found = normalizeProxyUrl(address);
  }
  found ??= started.HTTPS_PROXY ?? started.https_proxy ?? started.HTTP_PROXY ?? started.http_proxy;
  const normalized = found ? normalizeProxyUrl(found) : undefined;
  return normalized && !proxyProblem(normalized) && !new URL(normalized).password ? normalized.replace(/\/$/, "") : undefined;
}

/** `omg network check`: whether the engine reaches the internet as it is set, and the system's proxy to try. */
export function networkEntries(): Entry[] {
  return [
    defineEntry({
      name: "network_check",
      command: ["network", "check"],
      summary: "Check that OhMyGame reaches the internet, through the proxy when one is set",
      description: "Asks an address (api.openai.com unless given) for an answer, any answer, through the network.proxy setting and says how long it took; also says this computer's own proxy (its network settings) when the setting doesn't use it.",
      risk: "read",
      scope: "global",
      positional: ["url"],
      // No account in the address: the input is recorded with the job and the answer printed. A backslash is a slash
      // to the URL parser, and it drops tabs and line breaks, so neither may hide one.
      input: Type.Object({ url: Type.Optional(Type.String({ pattern: "^https?://[^/?#@\\\\\\s]+(?:[/?#]\\S*)?$", description: "The address to try, such as a custom provider's, without an account in it; default https://api.openai.com/v1/models" })) }),
      async run(input) {
        const url = new URL(input.url ?? CHECK_URL);
        const start = Date.now();
        let error: string | undefined;
        try {
          const response = await netFetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
          await response.body?.cancel();
        } catch (cause) {
          error = fetchErrorReason(cause, "no answer in 10 s");
        }
        const ms = Date.now() - start;
        const system = await systemProxy();
        const offered = system && system !== proxy ? system : undefined;
        const how = proxy ? `through ${shownProxy(proxy)}` : "directly";
        const lines = [error ? `Couldn't reach ${url.host} ${how}: ${error}.` : `Reached ${url.host} ${how} in ${ms} ms.`, ...(offered ? [`This computer's proxy is ${offered}: omg config set network.proxy ${offered}`] : [])];
        return { text: lines.join("\n"), data: { host: url.host, reachable: !error, ms, ...(error ? { error } : {}), ...(proxy ? { proxy: shownProxy(proxy) } : {}), ...(offered ? { system: offered } : {}) } };
      },
    }),
  ];
}
