// Pure validation for `{ omg: "open-url", id, url }` requests from sandboxed plugin pages.
// Kept free of DOM/React imports so engine and web unit tests can verify every edge case directly.

export const MAX_PLUGIN_OPEN_URL_CHARS = 4096;

export interface ValidatePluginOpenUrlOptions {
  /** True when the browser is on the same computer as the OhMyGame engine (allows local loopback http://). */
  allowLoopback: boolean;
  /** Current OhMyGame web app origin (e.g. `location.origin`), blocked so plugin pages cannot open authenticated app URLs. */
  appOrigin?: string;
}

export type PluginOpenUrlResult =
  | { ok: true; url: string; origin: string }
  | { ok: false; error: string };

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
}

/** Validates an external URL requested by a plugin page for browser sign-in or external documentation. */
export function validatePluginOpenUrl(raw: unknown, options: ValidatePluginOpenUrlOptions): PluginOpenUrlResult {
  if (typeof raw !== "string") {
    return { ok: false, error: "URL must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "URL must not be empty" };
  }
  if (trimmed.length > MAX_PLUGIN_OPEN_URL_CHARS) {
    return { ok: false, error: `URL exceeds ${MAX_PLUGIN_OPEN_URL_CHARS} characters` };
  }
  if (hasControlOrSpace(trimmed)) {
    return { ok: false, error: "URL contains invalid control or whitespace characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL is not a valid address" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "URLs with embedded credentials are not allowed" };
  }
  if (parsed.protocol === "https:") {
    // Allowed unless targeting the OhMyGame app origin itself.
  } else if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.hostname)) {
      return { ok: false, error: "Only https:// URLs or local http://127.0.0.1 / http://localhost URLs can be opened" };
    }
    if (!options.allowLoopback) {
      return { ok: false, error: "Local loopback URLs can only be opened on the computer running OhMyGame" };
    }
  } else {
    return { ok: false, error: "Only https:// URLs or local http://127.0.0.1 / http://localhost URLs can be opened" };
  }
  if (options.appOrigin) {
    try {
      const app = new URL(options.appOrigin);
      if (parsed.origin === app.origin) {
        return { ok: false, error: "Plugin pages cannot open OhMyGame's own address" };
      }
      if (isLoopbackHost(parsed.hostname) && isLoopbackHost(app.hostname) && effectivePort(parsed) === effectivePort(app)) {
        return { ok: false, error: "Plugin pages cannot open OhMyGame's own address" };
      }
    } catch {
      // Ignore malformed appOrigin in tests.
    }
  }
  return { ok: true, url: parsed.href, origin: parsed.origin };
}
