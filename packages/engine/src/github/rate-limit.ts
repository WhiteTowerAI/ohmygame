// Shared GitHub public-read fetch (same-origin token, 401 invalidation/fallback, 429 fail-fast) and 403/429 rate-limit errors.
import { EngineError } from "../core/errors.ts";
import { netFetch, readResponseText, retryBackoffMs, waitAbortable } from "../core/network.ts";

export const GITHUB_RATE_LIMIT_REASON = "github_rate_limit";
export interface GitHubTokenRef { token?: string; onInvalid?: (token: string) => void }

const TRANSIENT = new Set([408, 500, 502, 503, 504]);
const RATE_LIMIT_TEXT = /\b(?:secondary\s+)?rate\s+limit\b|\babuse\s+detection\b/i;
const sameOrigin = (a: string, b: string) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
const plausibleMs = (ms: number, now: number) => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 && ms >= now - 60_000 && ms <= now + 366 * 86_400_000;
const utcText = (ms: number) => { const d = new Date(ms); return Number.isNaN(d.getTime()) ? undefined : d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC"); };

function waitText(diffMs: number): string | undefined {
  if (!Number.isFinite(diffMs) || diffMs <= 0) return undefined;
  const s = Math.ceil(diffMs / 1_000);
  if (s < 60) return `in ${s}s`;
  const m = Math.ceil(s / 60);
  return m < 60 ? `in ${m} min` : m % 60 ? `in ${Math.floor(m / 60)}h ${m % 60}m` : `in ${Math.floor(m / 60)}h`;
}

function formatReset(primary: boolean, resetHeader: string | undefined, retryAfter: string | undefined, now: number): string | undefined {
  const epochMs = resetHeader && /^\d+$/.test(resetHeader) && plausibleMs(Number(resetHeader) * 1_000, now) ? Number(resetHeader) * 1_000 : undefined;
  const retry = !retryAfter ? undefined
    : /^\d+$/.test(retryAfter) ? (Number(retryAfter) > 0 && plausibleMs(now + Number(retryAfter) * 1_000, now) ? { at: now + Number(retryAfter) * 1_000, date: false } : undefined)
    : plausibleMs(Date.parse(retryAfter), now) ? { at: Date.parse(retryAfter), date: true } : undefined;
  const fmtAt = (prefix: string, ms: number) => { const u = utcText(ms); const w = waitText(ms - now); return u ? `${prefix} ${u}${w ? ` (${w})` : ""}` : undefined; };
  const fromRetry = retry ? (retry.date ? fmtAt("retry after", retry.at) : waitText(retry.at - now) ? `retry ${waitText(retry.at - now)}` : undefined) : undefined;
  return (primary && epochMs !== undefined ? fmtAt("resets at", epochMs) : undefined) ?? fromRetry ?? (epochMs !== undefined ? fmtAt("resets at", epochMs) : undefined);
}

/** Returns a structured `EngineError` for GitHub 403/429 rate-limit responses, or `undefined` otherwise. */
export async function githubRateLimitError(response: Response, options: { authenticated: boolean; canAuth?: boolean; target?: string; now?: number }): Promise<EngineError | undefined> {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const primary = response.headers.get("x-ratelimit-remaining")?.trim() === "0";
  const retryAfter = response.headers.get("retry-after")?.trim() || undefined;
  const reset = response.headers.get("x-ratelimit-reset")?.trim() || undefined;
  if (response.status !== 429 && !primary && !retryAfter) {
    let text = "";
    try { text = await readResponseText(response, 16 * 1024, "GitHub error response"); } catch { return undefined; }
    try { const parsed = JSON.parse(text) as { message?: unknown }; if (typeof parsed?.message === "string") text = parsed.message; } catch {}
    if (!RATE_LIMIT_TEXT.test(text)) return undefined;
  } else await response.body?.cancel().catch(() => {});
  const scope = options.target ? ` for ${options.target}` : "";
  if (!options.authenticated && (options.canAuth ?? true)) {
    return new EngineError("unavailable", `GitHub API rate limit exceeded${scope} (unauthenticated limit: 60 requests/hour). Sign in to GitHub to raise the limit to 5,000 requests/hour.`, { reason: GITHUB_RATE_LIMIT_REASON, next: "omg github login", retryable: true });
  }
  const note = formatReset(primary, reset, retryAfter, options.now ?? Date.now());
  const msg = options.authenticated
    ? `GitHub API rate limit exceeded${scope} on your signed-in GitHub account${note ? `; ${note}` : ""}. Try again later.`
    : `GitHub rate limit exceeded${scope}${note ? `; ${note}` : ""}. Try again later.`;
  return new EngineError("unavailable", msg, { reason: GITHUB_RATE_LIMIT_REASON, retryable: true });
}

/** Fetches a public GitHub URL with same-origin Bearer auth, 401 invalidation/fallback, 429 fail-fast, and rate-limit errors. */
export async function fetchGitHubPublic(url: string, options: { apiBase?: string; auth?: GitHubTokenRef; headers?: Record<string, string>; timeoutMs: number; retries?: number; target?: string }): Promise<Response> {
  const apiBase = options.apiBase ?? (process.env.OMG_GITHUB_API || "https://api.github.com");
  const canAuthInitial = sameOrigin(url, apiBase);
  const maxRetries = Math.max(0, options.retries ?? 0);
  const send = async (token: string | undefined): Promise<Response> => {
    const headers: Record<string, string> = { ...options.headers, ...(token && canAuthInitial ? { authorization: `Bearer ${token}` } : {}) };
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await netFetch(url, { ...(Object.keys(headers).length ? { headers } : {}), signal: AbortSignal.timeout(options.timeoutMs) });
        if (attempt >= maxRetries || !TRANSIENT.has(res.status)) return res;
        const after = res.headers.get("retry-after");
        await res.body?.cancel().catch(() => {});
        await waitAbortable(retryBackoffMs(attempt, after, 200, 2_000));
      } catch (cause) { if (attempt >= maxRetries) throw cause; await waitAbortable(retryBackoffMs(attempt, null, 200, 2_000)); }
    }
  };
  const initialToken = canAuthInitial ? options.auth?.token : undefined;
  let sentToken = Boolean(initialToken);
  let response = await send(initialToken);
  if (response.status === 401 && initialToken) {
    await response.body?.cancel().catch(() => {});
    options.auth?.onInvalid?.(initialToken);
    if (options.auth?.token === initialToken) options.auth.token = undefined;
    sentToken = false;
    response = await send(undefined);
  }
  if (!response.ok && response.status !== 304 && response.status !== 404) {
    const canAuth = canAuthInitial && (!response.url || sameOrigin(response.url, apiBase));
    const rateLimit = await githubRateLimitError(response, { authenticated: canAuth && sentToken, canAuth, target: options.target });
    if (rateLimit) throw rateLimit;
  }
  return response;
}
