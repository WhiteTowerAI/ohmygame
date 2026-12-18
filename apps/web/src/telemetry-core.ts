// Pure web telemetry controller + route allowlist/scrubber (PostHog with autocapture off + `@sentry/browser`).
// DOM/engine bindings live in `telemetry.ts` so this module stays pure ES2023 and directly testable.
import type { TelemetryStatus } from "@omg/protocol";
import type { PostHog } from "posthog-js/dist/module.no-external.js";
import type * as SentryBrowser from "@sentry/browser";

export const APP_ORIGIN = "app://ohmygame";

const KNOWN_SETTINGS_SECTIONS = new Set([
  "general",
  "appearance",
  "agents",
  "providers",
  "search",
  "mcp",
  "mcpServer",
  "network",
  "account",
  "usage",
  "about",
]);

const FILE_URL = /file:\/\/[^\s"'<>]*/g;
const LOCAL_HTTP_URL = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?[^\s"'<>]*/gi;
const PATHNAME_URL_KEYS: Record<string, string> = {
  $pathname: "$current_url",
  $initial_pathname: "$initial_current_url",
  $session_entry_pathname: "$session_entry_url",
};
const DIRECT_URL_KEYS = new Set(["$current_url", "$initial_current_url", "$session_entry_url", "$referrer"]);

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    /^10\.\d+\.\d+\.\d+$/.test(lower) ||
    /^192\.168\.\d+\.\d+$/.test(lower) ||
    /^172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(lower)
  );
}

/** Normalizes an app pathname to an allowlisted route template; returns `null` for `/login`, `/pair`, and `/shot/*`. */
export function normalizeTelemetryPath(input: string): string | null {
  let pathname = input;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    try {
      pathname = new URL(input).pathname;
    } catch {
      return null;
    }
  } else {
    pathname = input.split(/[?#]/, 1)[0] ?? "";
  }
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname || "/";
  if (clean === "/login" || clean === "/pair" || clean.startsWith("/shot/")) return null;
  if (clean === "/" || clean === "/projects" || clean === "/community" || clean === "/skills" || clean === "/plugins" || clean === "/welcome" || clean === "/settings") return clean;
  if (/^\/p\/[^/]+$/.test(clean)) return "/p/:project";
  if (/^\/community\/creators\/[^/]+$/.test(clean)) return "/community/creators/:id";
  if (/^\/community\/[^/]+$/.test(clean)) return "/community/:id";
  if (/^\/plugins\/[^/]+$/.test(clean)) return "/plugins/:id";
  if (/^\/plugin\/[^/]+\/[^/]+$/.test(clean)) return "/plugin/:plugin/:page";
  const settings = /^\/settings\/([^/]+)(?:\/([^/]+))?$/.exec(clean);
  if (settings) {
    let section: string;
    try {
      section = decodeURIComponent(settings[1]!);
    } catch {
      section = settings[1]!;
    }
    if (KNOWN_SETTINGS_SECTIONS.has(section)) return settings[2] ? `/settings/${section}/:detail` : `/settings/${section}`;
    return section.startsWith("plugin:") ? "/settings/plugin" : "/settings/other";
  }
  return "/other";
}

/** Rewrites a URL so local origins, ports, file paths, query strings, hashes, and credentials are never sent. */
export function scrubTelemetryUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "file:") return APP_ORIGIN;
    if ((parsed.protocol === "app:" && parsed.hostname === "ohmygame") || ((parsed.protocol === "http:" || parsed.protocol === "https:") && isPrivateOrLocalHost(parsed.hostname))) {
      return APP_ORIGIN + (normalizeTelemetryPath(parsed.pathname) ?? "/");
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return APP_ORIGIN;
  }
}

/** Removes credentials, tokens, local file URLs, and loopback/LAN URLs (with query/hash) from arbitrary text. */
export function scrubTelemetryText(text: string): string {
  return text
    .replace(FILE_URL, APP_ORIGIN)
    .replace(LOCAL_HTTP_URL, (match) => scrubTelemetryUrl(match))
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[removed]")
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "$1 [removed]")
    .replace(/\b(sk|pk|rk|key|fal|xi|gsk|r8|xai|msy|tsk)[-_][\w-]{16,}/g, "[removed]")
    .replace(/\b(AIza[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,})/g, "[removed]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s?#@:]*:)[^/\s?#@]+@/gi, "$1[removed]@")
    .replace(/([?&;\s"']?(?:access_token|refresh_token|token|api[_-]?key|apikey|key|secret|password|signature|sig|code)["']?\s*[=:]\s*["']?)[^\s&"',;}]{6,}/gi, "$1[removed]");
}

export type AnalyticsEvent = {
  event: string;
  properties: Record<string, unknown>;
  $set?: Record<string, unknown>;
  $set_once?: Record<string, unknown>;
};

export class TelemetryUrlScrubber {
  #previousPageviewPath: string | undefined;

  scrub(event: AnalyticsEvent, currentPathname: string): void {
    const normalizedCurrent = normalizeTelemetryPath(currentPathname) ?? "/";
    for (const record of [event.properties, event.$set, event.$set_once]) {
      if (record) this.#scrubRecord(record, normalizedCurrent);
    }
    if (event.properties.$host !== undefined) event.properties.$host = "ohmygame";
    if (event.properties.$referring_domain !== undefined) event.properties.$referring_domain = "$direct";
    if (event.event === "$pageview") {
      if (this.#previousPageviewPath) event.properties.$prev_pageview_pathname = this.#previousPageviewPath;
      else delete event.properties.$prev_pageview_pathname;
      this.#previousPageviewPath = typeof event.properties.$pathname === "string" ? event.properties.$pathname : normalizedCurrent;
    }
  }

  #scrubRecord(record: Record<string, unknown>, currentPath: string): void {
    const original = { ...record };
    for (const [key, value] of Object.entries(original)) {
      if (typeof value === "string") {
        if (key in PATHNAME_URL_KEYS) {
          const sourceUrl = original[PATHNAME_URL_KEYS[key]!];
          const fromUrl = typeof sourceUrl === "string" ? normalizeTelemetryPath(sourceUrl) : null;
          record[key] = fromUrl ?? normalizeTelemetryPath(value) ?? currentPath;
        } else if (DIRECT_URL_KEYS.has(key)) {
          record[key] = value === "$direct" ? "$direct" : scrubTelemetryUrl(value);
        } else {
          record[key] = scrubTelemetryText(value);
        }
      } else if (Array.isArray(value)) {
        record[key] = value.map((item) => (typeof item === "string" ? scrubTelemetryText(item) : item));
      } else if (value && typeof value === "object") {
        this.#scrubRecord(value as Record<string, unknown>, currentPath);
      }
    }
  }
}

/** Scrubs URLs, headers, cookies, breadcrumbs, and tokens from a Sentry browser event before transmission. */
export function scrubSentryEvent<T extends SentryBrowser.ErrorEvent>(event: T): T {
  if (event.request) {
    if (typeof event.request.url === "string") event.request.url = scrubTelemetryUrl(event.request.url);
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.query_string;
    delete event.request.data;
  }
  if (typeof event.message === "string") event.message = scrubTelemetryText(event.message);
  for (const item of event.exception?.values ?? []) {
    if (typeof item.type === "string") item.type = scrubTelemetryText(item.type);
    if (typeof item.value === "string") item.value = scrubTelemetryText(item.value);
    for (const frame of item.stacktrace?.frames ?? []) {
      if (typeof frame.filename === "string") frame.filename = scrubTelemetryText(frame.filename);
      if (typeof frame.abs_path === "string") frame.abs_path = scrubTelemetryText(frame.abs_path);
      if (typeof frame.function === "string") frame.function = scrubTelemetryText(frame.function);
    }
  }
  for (const crumb of event.breadcrumbs ?? []) {
    if (typeof crumb.message === "string") crumb.message = scrubTelemetryText(crumb.message);
    if (crumb.data) {
      for (const [key, value] of Object.entries(crumb.data)) {
        if (typeof value === "string") {
          crumb.data[key] = key === "url" || key === "from" || key === "to" ? scrubTelemetryUrl(value) : scrubTelemetryText(value);
        }
      }
    }
  }
  return event;
}

export interface WebTelemetryHost {
  surface: () => "desktop" | "web";
  activePath: () => string;
  defaultVersion?: string;
  loadPosthog?: () => Promise<PostHog>;
  loadSentry?: () => Promise<typeof SentryBrowser>;
}

export interface WebTelemetry {
  sync(status: TelemetryStatus, version?: string): void;
  setAccount(id: string | null): void;
  capturePageview(pathname?: string): void;
  captureEvent(event: string, properties?: Record<string, string | number | boolean | undefined>): void;
  captureException(cause: unknown, extra?: { componentStack?: string }): void;
}

export function createWebTelemetry(host: WebTelemetryHost): WebTelemetry {
  const importPosthog = host.loadPosthog ?? (() => import("posthog-js/dist/module.no-external.js").then((mod) => mod.posthog));
  const importSentry = host.loadSentry ?? (() => import("@sentry/browser"));

  let enabled = false;
  let currentStatus: TelemetryStatus | undefined;
  let appVersion = host.defaultVersion;
  // Undefined until sign-in state is known; null while signed out.
  let accountId: string | null | undefined;
  let posthogClient: PostHog | undefined;
  let posthogLoading: Promise<void> | undefined;
  let sentryModule: typeof SentryBrowser | undefined;
  let sentryLoading: Promise<void> | undefined;
  let lastCapturedPath: string | undefined;
  const scrubber = new TelemetryUrlScrubber();

  function synchronizePosthogAccount(): void {
    if (!enabled || !posthogClient) return;
    if (posthogClient.has_opted_out_capturing()) posthogClient.opt_in_capturing({ captureEventName: false });
    if (accountId) {
      if (posthogClient.get_distinct_id() !== accountId) posthogClient.identify(accountId);
    } else if (accountId === null && posthogClient.get_property("$user_state") === "identified") {
      // A new anonymous id keeps the next person's use apart from the signed-out account.
      posthogClient.reset();
    }
  }

  function synchronizeSentryUser(): void {
    if (!enabled || !sentryModule) return;
    const id = accountId ?? currentStatus?.deviceId;
    sentryModule.setUser(id ? { id } : null);
  }

  function capturePageview(pathname = host.activePath()): void {
    const normalized = normalizeTelemetryPath(pathname);
    if (!normalized || !enabled || !posthogClient || lastCapturedPath === normalized) return;
    lastCapturedPath = normalized;
    posthogClient.capture("$pageview", { $current_url: APP_ORIGIN + normalized, $pathname: normalized });
  }

  function loadPosthog(key: string, apiHost: string, deviceId: string | undefined): Promise<void> {
    if (posthogClient) {
      synchronizePosthogAccount();
      capturePageview(host.activePath());
      return Promise.resolve();
    }
    if (posthogLoading) return posthogLoading;
    // Never load external PostHog scripts, DOM autocapture, remote flags, or session replay.
    posthogLoading = importPosthog()
      .then((posthog) => {
        if (!enabled) return;
        posthog.init(key, {
          api_host: apiHost,
          autocapture: false,
          capture_pageview: false,
          capture_pageleave: false,
          disable_session_recording: true,
          disable_surveys: true,
          advanced_disable_feature_flags: true,
          person_profiles: "identified_only",
          capture_exceptions: false,
          ...(deviceId ? { bootstrap: { distinctID: deviceId } } : {}),
          before_send: (event) => {
            if (!event || !enabled) return null;
            scrubber.scrub(event, host.activePath());
            if (appVersion) event.properties.app_version = appVersion;
            event.properties.surface = host.surface();
            return event;
          },
        });
        posthogClient = posthog;
        synchronizePosthogAccount();
        capturePageview(host.activePath());
      })
      .catch(() => {})
      .finally(() => {
        posthogLoading = undefined;
      });
    return posthogLoading;
  }

  function loadSentry(dsn: string): Promise<void> {
    if (sentryModule) {
      const client = sentryModule.getClient();
      if (client) client.getOptions().enabled = true;
      synchronizeSentryUser();
      return Promise.resolve();
    }
    if (sentryLoading) return sentryLoading;
    sentryLoading = importSentry()
      .then((Sentry) => {
        if (!enabled) return;
        Sentry.init({
          dsn,
          ...(appVersion ? { release: `ohmygame@${appVersion}` } : {}),
          sendDefaultPii: false,
          beforeSend: (event) => (enabled ? scrubSentryEvent(event) : null),
        });
        Sentry.setTag("runtime", "web");
        Sentry.setTag("surface", host.surface());
        sentryModule = Sentry;
        synchronizeSentryUser();
      })
      .catch(() => {})
      .finally(() => {
        sentryLoading = undefined;
      });
    return sentryLoading;
  }

  return {
    sync(status, version) {
      currentStatus = status;
      if (version) appVersion = version;
      enabled = status.enabled;
      if (!enabled) {
        posthogClient?.opt_out_capturing();
        const sentryClient = sentryModule?.getClient();
        if (sentryClient) sentryClient.getOptions().enabled = false;
        return;
      }
      if (status.configured.analytics && status.posthogKey && status.posthogHost) void loadPosthog(status.posthogKey, status.posthogHost, status.deviceId);
      if (status.configured.crashes && status.sentryDsn) void loadSentry(status.sentryDsn);
    },
    setAccount(id) {
      accountId = id;
      synchronizePosthogAccount();
      synchronizeSentryUser();
    },
    capturePageview,
    captureEvent(event, properties = {}) {
      if (!enabled || !posthogClient) return;
      posthogClient.capture(event, properties);
    },
    captureException(cause, extra) {
      if (!enabled || !sentryModule) return;
      sentryModule.captureException(cause, extra?.componentStack ? { extra: { componentStack: extra.componentStack } } : undefined);
    },
  };
}
