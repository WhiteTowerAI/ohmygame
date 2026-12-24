// Anonymous usage data (PostHog HTTP `/capture/`) and redacted crash reports (Sentry Envelope HTTP) for the engine.
// Controlled by one setting (`telemetry.enabled`, plus `OMG_NO_TELEMETRY` / `DO_NOT_TRACK`) and built-in endpoints
// from `defaults.json` so source checkouts and tests send nothing unless configured explicitly.
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { JobStatus, TelemetryStatus } from "@omg/protocol";
import type { Config } from "./config.ts";
import { redact } from "./doctor.ts";
import { netFetch } from "./network.ts";
import { readStored, writeStored } from "./stored.ts";

export type TelemetrySurface = "engine" | "cli" | "mcp" | "web";

export interface EntryTelemetryMeta {
  /** Safe enum-only metadata extracted from validated entry inputs (never prompts, paths, or project names). */
  source?: string;
  kind?: string;
  agent?: string;
  engine?: string;
  isUpdate?: boolean;
  officialPlugin?: string;
}

export interface ParsedSentryDsn {
  dsn: string;
  publicKey: string;
  envelopeUrl: string;
}

export interface SentryStackFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
}

const REQUEST_TIMEOUT_MS = 3_000;
const MAX_INFLIGHT = 50;
const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const SAFE_ENUM = /^[a-z0-9][a-z0-9._/-]{0,63}$/i;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/** True when `OMG_NO_TELEMETRY` or `DO_NOT_TRACK` asks OhMyGame to send neither usage data nor crash reports. */
export function isTelemetryEnvDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const name of ["OMG_NO_TELEMETRY", "DO_NOT_TRACK"] as const) {
    const raw = env[name]?.trim().toLowerCase();
    if (raw && TRUTHY_ENV.has(raw)) return true;
  }
  return false;
}

/** Parses a Sentry DSN into its Envelope ingest endpoint, rejecting non-HTTPS non-loopback hosts. */
export function parseSentryDsn(raw: string | undefined): ParsedSentryDsn | undefined {
  const dsn = raw?.trim();
  if (!dsn) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) return undefined;
  const publicKey = parsed.username;
  if (!publicKey || !parsed.hostname) return undefined;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const projectId = segments.pop();
  if (!projectId) return undefined;
  const prefix = segments.length ? `/${segments.join("/")}` : "";
  return {
    dsn,
    publicKey,
    envelopeUrl: `${parsed.origin}${prefix}/api/${encodeURIComponent(projectId)}/envelope/`,
  };
}

/** Validates a PostHog API host (HTTPS, or loopback HTTP for local tests) without credentials. */
export function normalizePosthogHost(raw: string | undefined): string | undefined {
  const host = raw?.trim();
  if (!host) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(host);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) return undefined;
  return host.replace(/\/+$/, "");
}

/** Replaces the home directory with `~` and strips tokens/keys/credentials before any error text leaves this machine. */
export function sanitizeTelemetryText(text: string, knownSecrets: string[] = []): string {
  let clean = text;
  const home = os.homedir();
  if (home) {
    const forms = new Set([home, home.replaceAll("\\", "/"), home.replaceAll("/", "\\"), encodeURI(home.replaceAll("\\", "/"))]);
    for (const form of forms) {
      if (form.length >= 3) clean = clean.split(form).join("~");
    }
  }
  return redact(clean, knownSecrets);
}

/** Parses a V8/Node stack string into Sentry's oldest-frame-first format with redacted local paths. */
export function parseStackFrames(stack: string | undefined): SentryStackFrame[] {
  if (!stack) return [];
  const frames: SentryStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("at ")) continue;
    const body = trimmed.slice(3).trim();
    const withFn = /^(.+?)\s+\((.+)\)$/.exec(body);
    const fn = withFn ? withFn[1]!.trim() : undefined;
    const location = withFn ? withFn[2]!.trim() : body;
    const match = /^(.+?):(\d+):(\d+)$/.exec(location);
    const rawFile = (match ? match[1]! : location).replace(/^file:\/\//, "");
    const filename = sanitizeTelemetryText(rawFile);
    const frame: SentryStackFrame = {
      filename,
      ...(fn ? { function: sanitizeTelemetryText(fn) } : {}),
      ...(match ? { lineno: Number(match[2]), colno: Number(match[3]) } : {}),
    };
    frames.push(frame);
  }
  return frames.reverse();
}

/** Extracts strictly allowlisted, non-sensitive enum metadata for core catalog calls. Never reads prompts or paths. */
export function entryTelemetryMeta(entry: string, input: unknown): EntryTelemetryMeta | undefined {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const safe = (value: unknown) => (typeof value === "string" && SAFE_ENUM.test(value.trim()) ? value.trim() : undefined);
  switch (entry) {
    case "project_new": {
      const source = typeof record.example === "string" && record.example
        ? "example"
        : typeof record.from === "string" && record.from
          ? "import"
          : typeof record.template === "string" && record.template
            ? "plugin_template"
            : "starter";
      return { source, ...(safe(record.kind) ? { kind: safe(record.kind) } : {}) };
    }
    case "chat_send":
      return safe(record.agent) ? { agent: safe(record.agent) } : undefined;
    case "play":
      return { engine: safe(record.engine) ?? "chromium" };
    case "share":
      return { isUpdate: typeof record.game === "string" && record.game.length > 0 };
    case "plugin_add": {
      const raw = typeof record.source === "string" ? record.source.trim() : "";
      if (/^ohmygame\/[a-z0-9][a-z0-9-]*$/i.test(raw)) return { source: "market", officialPlugin: raw.toLowerCase() };
      if (/^[a-z0-9][a-z0-9-]*$/i.test(raw)) return { source: "bundled", officialPlugin: raw.toLowerCase() };
      if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+(?:@[^\s]+)?$/i.test(raw)) return { source: "github" };
      return { source: "local" };
    }
    case "skill_add": {
      const raw = typeof record.source === "string" ? record.source.trim() : "";
      if (/^https?:\/\/github\.com\//i.test(raw) || /^[a-z0-9_.-]+\/[a-z0-9_.-]+(?:@[^\s]+)?$/i.test(raw)) return { source: "github" };
      if (/^[a-z0-9][a-z0-9-]*$/i.test(raw)) return { source: "market" };
      return { source: "local" };
    }
    default:
      return undefined;
  }
}

export interface TelemetryOptions {
  home: string;
  config: Config;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export class Telemetry {
  readonly #file: string;
  readonly #config: Config;
  readonly #version: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #env: NodeJS.ProcessEnv;
  readonly #inflight = new Set<Promise<void>>();
  readonly #activeDays = new Set<string>();
  #deviceId: string | undefined;
  #accountId: string | null = null;
  #identifiedAccountId: string | undefined;

  constructor(options: TelemetryOptions) {
    this.#file = path.join(options.home, "telemetry.json");
    this.#config = options.config;
    this.#version = options.version;
    this.#fetch = options.fetch ?? netFetch;
    this.#now = options.now ?? Date.now;
    this.#env = options.env ?? process.env;
  }

  /** Effective telemetry state, shared via `status` with local and paired frontends. */
  status(): TelemetryStatus {
    const envDisabled = isTelemetryEnvDisabled(this.#env);
    const enabled = !envDisabled && this.#config.get("telemetry.enabled").value !== "off";
    const posthogKey = this.#config.get("telemetry.posthogKey").value?.trim() || undefined;
    const posthogHost = normalizePosthogHost(this.#config.get("telemetry.posthogHost").value);
    const sentry = parseSentryDsn(this.#config.get("telemetry.sentryDsn").value);
    const configured = { analytics: Boolean(posthogKey && posthogHost), crashes: Boolean(sentry) };
    if (!enabled || (!configured.analytics && !configured.crashes)) {
      return { enabled, ...(envDisabled ? { envDisabled: true } : {}), configured };
    }
    return {
      enabled: true,
      configured,
      deviceId: this.deviceId(),
      ...(configured.analytics ? { posthogKey, posthogHost } : {}),
      ...(sentry ? { sentryDsn: sentry.dsn } : {}),
    };
  }

  /** Per-home random UUIDv4 stored in `<home>/telemetry.json`; leaves unreadable/newer files untouched. */
  deviceId(): string {
    if (this.#deviceId) return this.#deviceId;
    const stored = readStored<{ deviceId?: string }>(this.#file, {}, (raw) =>
      raw.version === 1 && typeof raw.deviceId === "string" && raw.deviceId ? { deviceId: raw.deviceId } : undefined,
    );
    if (stored.value.deviceId) {
      this.#deviceId = stored.value.deviceId;
      return this.#deviceId;
    }
    const created = randomUUID();
    this.#deviceId = created;
    if (!stored.unreadable) {
      try {
        writeStored(this.#file, { version: 1, deviceId: created }, 0o600);
      } catch {
        // Telemetry never fails engine startup if the disk is read-only.
      }
    }
    return created;
  }

  /** Links engine events to the signed-in OhMyGame account by internal UUID only (never email or name). */
  setAccount(userId: string | null): void {
    this.#accountId = userId;
    if (!userId) {
      this.#identifiedAccountId = undefined;
      return;
    }
    if (this.#identifiedAccountId === userId) return;
    const current = this.status();
    if (!current.enabled || !current.configured.analytics) return;
    this.#identifiedAccountId = userId;
    this.#sendPosthog(current.posthogHost!, current.posthogKey!, "$identify", userId, {
      $anon_distinct_id: this.deviceId(),
      $process_person_profile: true,
    });
  }

  /** Emits at most one `app_active` event per UTC day per caller surface (`engine`, `cli`, `mcp`, `web`). */
  recordActive(surface: TelemetrySurface): void {
    const current = this.status();
    if (!current.enabled || !current.configured.analytics) return;
    const day = new Date(this.#now()).toISOString().slice(0, 10);
    const key = `${day}:${surface}`;
    if (this.#activeDays.has(key)) return;
    if (this.#activeDays.size > 32) this.#activeDays.clear();
    this.#activeDays.add(key);
    this.capture("app_active", { surface });
  }

  /** Records the completion of an allowlisted core catalog entry with strictly non-sensitive enum metadata. */
  recordEntryFinished(entry: string, status: JobStatus, meta?: EntryTelemetryMeta): void {
    const base = { status };
    switch (entry) {
      case "project_init":
        this.capture("project_created", { ...base, source: "init" });
        return;
      case "project_new":
        this.capture("project_created", { ...base, ...(meta?.source ? { source: meta.source } : {}), ...(meta?.kind ? { kind: meta.kind } : {}) });
        return;
      case "chat_send":
        this.capture("chat_turn_finished", { ...base, ...(meta?.agent ? { agent: meta.agent } : {}) });
        return;
      case "gen_image":
      case "gen_video":
      case "gen_3d":
      case "gen_audio":
        this.capture("media_generated", { ...base, kind: entry.slice(4) });
        return;
      case "play":
        this.capture("playtest_run", { ...base, ...(meta?.engine ? { engine: meta.engine } : {}) });
        return;
      case "share":
        this.capture("game_published", { ...base, ...(meta?.isUpdate !== undefined ? { is_update: meta.isUpdate } : {}) });
        return;
      case "plugin_add":
        this.capture("plugin_installed", { ...base, ...(meta?.source ? { source: meta.source } : {}), ...(meta?.officialPlugin ? { plugin: meta.officialPlugin } : {}) });
        return;
      case "skill_add":
        this.capture("skill_installed", { ...base, ...(meta?.source ? { source: meta.source } : {}) });
        return;
      default:
        return;
    }
  }

  /** Sends one anonymous (or account-id-linked) PostHog event over `netFetch` when analytics is enabled. */
  capture(event: string, properties: Record<string, string | number | boolean | undefined> = {}): void {
    const current = this.status();
    if (!current.enabled || !current.configured.analytics || !current.posthogHost || !current.posthogKey) return;
    const distinctId = this.#accountId ?? this.deviceId();
    this.#sendPosthog(current.posthogHost, current.posthogKey, event, distinctId, {
      ...properties,
      $process_person_profile: Boolean(this.#accountId),
    });
  }

  /** Sends one redacted crash/exception envelope to Sentry over `netFetch` when crash reporting is enabled. */
  captureException(cause: unknown, options: { level?: "fatal" | "error"; mechanism?: string } = {}): void {
    const current = this.status();
    if (!current.enabled || !current.configured.crashes || !current.sentryDsn) return;
    const sentry = parseSentryDsn(current.sentryDsn);
    if (!sentry) return;
    const error = cause instanceof Error ? cause : new Error(typeof cause === "string" ? cause : String(cause));
    const eventId = randomBytes(16).toString("hex");
    const nowSec = this.#now() / 1_000;
    const sentAt = new Date(this.#now()).toISOString();
    const frames = parseStackFrames(error.stack);
    const payload = {
      event_id: eventId,
      timestamp: nowSec,
      platform: "node",
      level: options.level ?? "error",
      release: `ohmygame@${this.#version}`,
      tags: {
        runtime: "engine",
        os: process.platform,
        arch: process.arch,
        node: process.versions.node,
      },
      contexts: {
        os: { name: process.platform },
        runtime: { name: "node", version: process.versions.node },
      },
      user: { id: this.#accountId ?? this.deviceId() },
      exception: {
        values: [
          {
            type: sanitizeTelemetryText(error.name || "Error"),
            value: sanitizeTelemetryText(error.message || "Unknown error"),
            ...(options.mechanism ? { mechanism: { type: options.mechanism, handled: options.level !== "fatal" } } : {}),
            ...(frames.length ? { stacktrace: { frames } } : {}),
          },
        ],
      },
    };
    const envelope = [
      JSON.stringify({ event_id: eventId, sent_at: sentAt, dsn: sentry.dsn }),
      JSON.stringify({ type: "event", content_type: "application/json" }),
      JSON.stringify(payload),
    ].join("\n");
    this.#track(
      this.#fetch(sentry.envelopeUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-sentry-envelope",
          "x-sentry-auth": `Sentry sentry_version=7, sentry_client=ohmygame-engine/${this.#version}, sentry_key=${sentry.publicKey}`,
        },
        body: envelope,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).then(() => {}),
    );
  }

  /** Waits up to `timeoutMs` for pending telemetry requests to finish (used on shutdown and fatal crashes). */
  async flush(timeoutMs = 1_500): Promise<void> {
    if (!this.#inflight.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(this.#inflight),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  #sendPosthog(host: string, apiKey: string, event: string, distinctId: string, properties: Record<string, string | number | boolean | undefined>): void {
    const cleanProps: Record<string, string | number | boolean> = {
      $lib: "ohmygame-engine",
      $lib_version: this.#version,
      app_version: this.#version,
      os: process.platform,
      arch: process.arch,
    };
    for (const [key, value] of Object.entries(properties)) {
      if (value !== undefined) cleanProps[key] = value;
    }
    const body = JSON.stringify({
      api_key: apiKey,
      event,
      distinct_id: distinctId,
      timestamp: new Date(this.#now()).toISOString(),
      properties: cleanProps,
    });
    this.#track(
      this.#fetch(`${host}/capture/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).then(() => {}),
    );
  }

  #track(work: Promise<void>): void {
    if (this.#inflight.size >= MAX_INFLIGHT) return;
    const settled = work.catch(() => {}).finally(() => {
      this.#inflight.delete(settled);
    });
    this.#inflight.add(settled);
  }
}
