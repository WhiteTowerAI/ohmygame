// The engine's settings: a few known keys in `<home>/config.json`, over the defaults a package was built with.
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry, requireLocal, type Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";
import { bypassProblem, normalizeProxyUrl, proxyProblem, shownProxy } from "./network.ts";
import { expandTilde } from "./relative.ts";
import { readStored, refuseUnreadable, stringsOf, type Stored, writeStored } from "./stored.ts";
import { normalizePosthogHost, parseSentryDsn } from "./telemetry.ts";

interface KeySpec {
  description: string;
  /** Overrides the stored value when set. */
  env?: string;
  /** A path: relative values are resolved against the caller's folder. */
  path?: boolean;
  /** A package may ship a default for it (`defaults.json`). */
  builtIn?: boolean;
  /** What is used while it is unset, worked out on this computer; output shows it beside the missing value. */
  fallback?: () => string;
  /** Optional canonicalizer applied before validation and persistence. */
  normalize?: (value: string) => string;
  /** Why a value can't be used, or undefined. */
  check?: (value: string) => string | undefined;
  /** The value as output shows it (a proxy's password hidden). */
  show?: (value: string) => string;
  /** Only changeable on this computer, not from a paired LAN device. */
  localOnly?: true;
}

export const CONFIG_KEYS = {
  "gen.image": { description: "The model `omg gen image` uses when --model is left out, as `omg models image` names it, or `off` to turn default generation off" },
  "gen.video": { description: "The model `omg gen video` uses when --model is left out, or `off` to turn default generation off" },
  "gen.3d": { description: "The model `omg gen 3d` uses when --model is left out, or `off` to turn default generation off" },
  "gen.audio": { description: "The model `omg gen audio` uses when --model is left out, or `off` to turn default generation off" },
  "gen.codex-image": {
    description: "on (the default): Codex Image is one of the image models while Codex is installed; off: it isn't",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "gen.codex-image is on or off"),
  },
  "gen.antigravity-image": {
    description: "on (the default): Antigravity Image (Nano Banana) is one of the image models while Antigravity CLI is installed; off: it isn't",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "gen.antigravity-image is on or off"),
  },
  "chat.permission": {
    description: "Default permission mode for new chats: ask, accept-edits, auto (default; approves commands & spending, still asks on publishing), or bypass (skips all confirmations including publishing)",
    check: (value: string) => (["ask", "accept-edits", "auto", "bypass"].includes(value) ? undefined : "chat.permission is ask, accept-edits, auto or bypass"),
  },
  "chat.auto": {
    description: "on (the default): new chats start in auto, answering their agents' questions and OhMyGame's spending yes by themselves (publishing still asks); off: they start in accept-edits and ask",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "chat.auto is on or off"),
  },
  "chat.claude.identifyAsOhMyGame": {
    description: "on (the default): Claude Code chats report OhMyGame as their client; off: Claude Code uses its default",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "chat.claude.identifyAsOhMyGame is on or off"),
  },
  "chat.hidden": {
    description: "Agents left out of the agent and model pickers, comma-separated as `omg chat agents` names them; new chats don't start with one",
    check: (value: string) => (/^[a-z0-9-]+(,[a-z0-9-]+)*$/.test(value) ? undefined : "chat.hidden lists agents comma-separated, e.g. opencode,antigravity"),
  },
  "chat.answerAfter": {
    description: "Seconds (60, 180 or 300, default 300) after which an agent's questions take their recommended answers when no one has answered; off waits",
    check: (value: string) => (["off", "60", "180", "300"].includes(value) ? undefined : "chat.answerAfter is off, 60, 180 or 300"),
  },
  "chat.autoContinue": {
    description: "on (the default): a turn that ends at the agent's usage limit continues by itself once the limit resets (as `omg chat later limit`); off: it waits",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "chat.autoContinue is on or off"),
  },
  "chat.instructions": {
    description: "Your own instructions for every chat's agent, added after OhMyGame's (at most 4,000 characters); agents get changes when they next start",
    check: (value: string) => (value.length > 4000 ? "chat.instructions is at most 4,000 characters" : undefined),
  },
  "cloud.url": {
    description: "OhMyGame's cloud (publish API) address, where `omg share publish` uploads",
    env: "OMG_CLOUD_URL",
    builtIn: true,
    normalize: normalizeServiceUrl,
    check: (value: string) => serviceUrlProblem("cloud.url", value),
    localOnly: true,
  },
  "auth.url": {
    description: "The sign-in service (Supabase Auth) address, e.g. https://<project>.supabase.co",
    env: "OMG_AUTH_URL",
    builtIn: true,
    normalize: normalizeServiceUrl,
    check: (value: string) => serviceUrlProblem("auth.url", value),
    localOnly: true,
  },
  "auth.key": {
    description: "The sign-in service's public (publishable) key",
    env: "OMG_AUTH_KEY",
    builtIn: true,
    normalize: (value: string) => value.trim(),
    check: authKeyProblem,
    show: shownAuthKey,
    localOnly: true,
  },
  "games.url": {
    description: "The game service shared games keep cloud saves and leaderboards on (the game SDK's `cloud`); https://games.ohmygame.ai/ when cloud.url is OhMyGame's own",
    env: "OMG_GAMES_URL",
    builtIn: true,
    normalize: normalizeServiceUrl,
    check: (value: string) => serviceUrlProblem("games.url", value, { httpsOnly: true }),
    localOnly: true,
  },
  "examples.url": {
    description: "Where `omg new --example` and `omg example play` get example games: a URL with a manifest per catalog commit and archives named by their SHA-256, or a local ohmygame-examples folder",
    env: "OMG_EXAMPLES_URL",
    path: true,
    localOnly: true,
  },
  "update.url": {
    description: "Where `omg update` downloads new versions, as install.sh does: a URL or a folder with omg-<os>-<arch>.tar.gz, its .sha256 and .version",
    env: "OMG_DOWNLOAD_URL",
    builtIn: true,
    localOnly: true,
  },
  "update.auto": {
    description: "on (the default): download new versions in the background and install them when OhMyGame exits cleanly; off: wait until you ask",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "update.auto is on or off"),
    localOnly: true,
  },
  "network.proxy": {
    description: "A proxy for reaching the internet, http://host:port (or host:port, with optional user:password@): generation, the cloud, updates and downloads go through it, and agents and plugins' programs get it as HTTPS_PROXY",
    normalize: normalizeProxyUrl,
    check: proxyProblem,
    show: shownProxy,
    localOnly: true,
  },
  "network.bypass": {
    description: "Addresses that skip network.proxy, comma-separated (e.g. *.local, internal.example.com); localhost and 127.0.0.1 always skip it",
    check: bypassProblem,
    localOnly: true,
  },
  "skills.url": {
    description: "The Skills market's address (a pointer to its index); `off` turns the market off",
    env: "OMG_SKILLS_URL",
    localOnly: true,
  },
  "plugins.url": {
    description: "The plugin index's address (a pointer to its index), for Discover and `omg plugin add <owner/name>`; `off` turns it off",
    env: "OMG_PLUGINS_URL",
    localOnly: true,
  },
  "plugins.download": {
    description: "Where plugins from the index download from first: auto (the mirror in mainland China's time zones, else GitHub), mirror or github; the other is tried next",
    check: (value: string) => (["auto", "mirror", "github"].includes(value) ? undefined : "plugins.download is auto, mirror or github"),
    localOnly: true,
  },
  "plugins.refresh": {
    description: "How often (in minutes) to re-check the plugin index and GitHub plugin releases: 5 by default, 0 for manual refresh only (up to 1440)",
    check: (value: string) => (/^\d+$/.test(value) && Number(value) <= 1440 ? undefined : "plugins.refresh is whole minutes from 0 to 1440 (0 = manual only)"),
    localOnly: true,
  },
  "projects.folder": {
    description: "Where new projects go when no folder is given: Home and Projects in the web UI; when unset, Games in the home folder",
    path: true,
    fallback: () => path.join(os.homedir(), "Games"),
    localOnly: true,
  },
  "mcp.server": {
    description: "on (the default) lets outside agents use OhMyGame through `omg mcp`; off refuses their calls (a chat's own agents aren't affected)",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "mcp.server is on or off"),
    localOnly: true,
  },
  "search.enabled": {
    description: "on (the default) lets `omg search` look things up on the web; off turns it off",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "search.enabled is on or off"),
  },
  "search.provider": {
    description: "Who `omg search` asks: auto (the default: Exa or Parallel, chosen for each chat), exa, parallel or custom (search.customUrl's MCP server)",
    check: (value: string) => (["auto", "exa", "parallel", "custom"].includes(value) ? undefined : "search.provider is auto, exa, parallel or custom"),
  },
  "search.fallback": {
    description: "on (the default): with search.provider auto, a search that fails asks the other one; off doesn't",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "search.fallback is on or off"),
  },
  "search.customName": { description: "What to call search.customUrl's server; Custom MCP when unset", localOnly: true },
  "search.customUrl": {
    description: "A web search MCP server's address (streamable HTTP), for search.provider custom; its key is `omg search-key custom` (cleared automatically if changed to another origin or unset)",
    check: (value: string) => (/^https?:\/\/\S+$/.test(value) ? undefined : "search.customUrl is an http(s) address"),
    localOnly: true,
  },
  "search.customTool": {
    description: "The search tool of search.customUrl's server; web_search when unset. It must take a string query",
    check: (value: string) => (/^[A-Za-z0-9_.-]{1,64}$/.test(value) ? undefined : "search.customTool is a tool's name"),
    localOnly: true,
  },
  "files.historyDays": {
    description: "Clear each project's file history older than this many days (7, 30, 90 or 365), at most once a day, when its agents are done; unset keeps it all. Those turns can no longer be undone",
    check: (value: string) => (["7", "30", "90", "365"].includes(value) ? undefined : "files.historyDays is 7, 30, 90 or 365"),
  },
  "power.keepAwake": {
    description: "on (the default) keeps macOS and Windows from sleeping while an agent works (the display may still sleep); off lets it sleep",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "power.keepAwake is on or off"),
    localOnly: true,
  },
  "ui.sidebar": {
    description: "The web UI's sidebar entries in order, comma-separated, a leading - hiding one: home, projects, community, skills, plugins and plugin:<name>:<page>; ones left out show after, in their usual order",
    check: sidebarProblem,
    localOnly: true,
  },
  "telemetry.enabled": {
    description: "on (the default): send anonymous usage data and redacted crash reports when this build is configured for them; off: send neither (OMG_NO_TELEMETRY=1 or DO_NOT_TRACK=1 also turns both off)",
    check: (value: string) => (["on", "off"].includes(value) ? undefined : "telemetry.enabled is on or off"),
    localOnly: true,
  },
  "telemetry.posthogKey": {
    description: "PostHog project token for anonymous usage data, set by release builds",
    env: "OMG_POSTHOG_KEY",
    builtIn: true,
    localOnly: true,
  },
  "telemetry.posthogHost": {
    description: "PostHog API address for anonymous usage data, set by release builds",
    env: "OMG_POSTHOG_HOST",
    builtIn: true,
    check: (value: string) => (normalizePosthogHost(value) ? undefined : "telemetry.posthogHost must be an HTTPS URL without credentials"),
    localOnly: true,
  },
  "telemetry.sentryDsn": {
    description: "Sentry DSN for redacted crash reports, set by release builds",
    env: "OMG_SENTRY_DSN",
    builtIn: true,
    check: (value: string) => (parseSentryDsn(value) ? undefined : "telemetry.sentryDsn must be a valid HTTPS Sentry DSN"),
    localOnly: true,
  },
} satisfies Record<string, KeySpec>;

/**
 * Trims whitespace, prepends `http://` for bare loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) or `https://` for
 * bare remote domains (e.g. `ohmygame-cloud-staging.up.railway.app`), and strips trailing slashes on valid base URLs.
 */
export function normalizeServiceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `${/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(trimmed) ? "http" : "https"}://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname && !parsed.search && !parsed.hash) {
      return withScheme.replace(/\/+$/, "");
    }
  } catch {
    // Fall through so validation reports the malformed input.
  }
  return withScheme;
}

/** Why `value` cannot be used as a service base URL (`cloud.url`, `auth.url`, `games.url`), or undefined when valid. */
export function serviceUrlProblem(key: string, value: string, options?: { httpsOnly?: boolean }): string | undefined {
  const normalized = normalizeServiceUrl(value);
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return `${key} must be a valid ${options?.httpsOnly ? "https" : "http(s)"} URL`;
  }
  if (options?.httpsOnly ? url.protocol !== "https:" : url.protocol !== "http:" && url.protocol !== "https:") {
    return `${key} must start with ${options?.httpsOnly ? "https://" : "http:// or https://"}`;
  }
  if (!url.hostname || /\s/.test(normalized)) {
    return `${key} must be a valid ${options?.httpsOnly ? "https" : "http(s)"} URL`;
  }
  if (url.username || url.password) {
    return `${key} must not include credentials`;
  }
  if (url.search || url.hash) {
    return `${key} must not include query parameters or a #hash`;
  }
  return undefined;
}

function isSecretAuthKey(value: string): boolean {
  if (/^sb_secret_/i.test(value)) return true;
  const parts = value.split(".");
  if (parts.length === 3 && parts[0]?.startsWith("eyJ")) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { role?: unknown };
      if (payload?.role === "service_role") return true;
    } catch {
      // Ignore opaque non-JSON segments.
    }
  }
  return false;
}

/** Rejects empty/whitespace values and Supabase secret/service-role keys accidentally configured as `auth.key`. */
export function authKeyProblem(value: string): string | undefined {
  if (!value || /\s/.test(value)) return "auth.key must not be empty or contain whitespace";
  if (/^sb_secret_/i.test(value)) return "auth.key must be a public (publishable) key, not an sb_secret_ server key";
  if (isSecretAuthKey(value)) return "auth.key must be a public (publishable/anon) key, not a service_role key";
  return undefined;
}

function shownAuthKey(value: string): string {
  return isSecretAuthKey(value) ? "[removed]" : value;
}

/** Why a sidebar order can't be used: each entry once, as words the web UI names its entries with. */
function sidebarProblem(value: string): string | undefined {
  const ids = value.split(",").map((each) => each.trim().replace(/^-/, ""));
  if (ids.length > 64 || ids.some((id) => !/^(home|projects|community|skills|plugins|plugin:[a-z0-9-]+:[a-z0-9-]+)$/.test(id))) return "ui.sidebar lists home, projects, community, skills, plugins or plugin:<name>:<page>, comma-separated, each maybe after a -";
  if (new Set(ids).size !== ids.length) return "ui.sidebar names each entry once";
  return undefined;
}

export type ConfigKey = keyof typeof CONFIG_KEYS;
const KEYS = Object.keys(CONFIG_KEYS) as ConfigKey[];
export type ConfigDefaults = Partial<Record<ConfigKey, string>>;

/** The file `bun run package` writes next to the bundled engine; none when running from source. */
export const DEFAULTS_FILE = "defaults.json";

/** Defaults the package was built with: `defaults.json` beside the engine, only for keys that allow one. */
export function builtInDefaults(folder = import.meta.dirname): ConfigDefaults {
  let values: Record<string, unknown>;
  try {
    values = JSON.parse(readFileSync(path.join(folder, DEFAULTS_FILE), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
  return Object.fromEntries(KEYS.filter((key) => (CONFIG_KEYS[key] as KeySpec).builtIn && typeof values[key] === "string" && values[key]).map((key) => [key, values[key] as string]));
}

export class Config {
  readonly #file: string;
  readonly #defaults: ConfigDefaults;
  readonly #listeners = new Set<(key: ConfigKey) => void>();
  #cached: { mtimeMs: number; size: number; stored: Stored<Partial<Record<ConfigKey, string>>> } | undefined;

  constructor(home: string, defaults: ConfigDefaults = {}) {
    this.#file = path.join(home, "config.json");
    this.#defaults = defaults;
  }

  /** The settings as `{ version: 1, [key]: value }`, cached by mtime/size so repeated reads skip JSON.parse. */
  #read(): Stored<Partial<Record<ConfigKey, string>>> {
    try {
      const info = statSync(this.#file);
      if (this.#cached && this.#cached.mtimeMs === info.mtimeMs && this.#cached.size === info.size) return this.#cached.stored;
      const stored = readStored(this.#file, {}, ({ version, ...values }) => (version === 1 ? stringsOf(values) : undefined));
      this.#cached = { mtimeMs: info.mtimeMs, size: info.size, stored };
      return stored;
    } catch (cause) {
      this.#cached = undefined;
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return { value: {} };
      return readStored(this.#file, {}, ({ version, ...values }) => (version === 1 ? stringsOf(values) : undefined));
    }
  }

  /** The value in effect, and where it comes from. */
  get(key: ConfigKey): { value: string | undefined; from: "env" | "file" | "default" | "unset" } {
    const spec = CONFIG_KEYS[key] as KeySpec;
    const normalize = (raw: string) => (spec.normalize ? spec.normalize(raw) : raw);
    const env = spec.env;
    if (env && process.env[env]) {
      const normalized = normalize(process.env[env]!);
      if (normalized) return { value: normalized, from: "env" };
    }
    const value = this.#read().value[key];
    if (value !== undefined) {
      const normalized = normalize(value);
      if (normalized) return { value: normalized, from: "file" };
    }
    const fallback = this.#defaults[key];
    if (fallback !== undefined) {
      const normalized = normalize(fallback);
      if (normalized) return { value: normalized, from: "default" };
    }
    return { value: undefined, from: "unset" };
  }

  set(key: ConfigKey, value: string | undefined): void {
    const stored = this.#read();
    refuseUnreadable(stored, this.#file);
    const values = { ...stored.value };
    if (value === undefined) delete values[key];
    else values[key] = value;
    writeStored(this.#file, { version: 1, ...values }, 0o600);
    this.#cached = undefined;
    for (const listener of this.#listeners) listener(key);
  }

  onChange(listener: (key: ConfigKey) => void): void {
    this.#listeners.add(listener);
  }
}

/** A value as output (and the diagnostics) may show it. */
export const shown = (key: ConfigKey, value: string | undefined) => (value === undefined ? value : ((CONFIG_KEYS[key] as KeySpec).show?.(value) ?? value));

/** What an unset setting falls back to, as `fallback`. */
export const fallbackOf = (key: ConfigKey, value: string | undefined): { fallback?: string } => {
  const fallback = value === undefined ? (CONFIG_KEYS[key] as KeySpec).fallback?.() : undefined;
  return fallback === undefined ? {} : { fallback };
};

export function configEntries(config: Config): Entry[] {
  const key = Type.Union(KEYS.map((name) => Type.Literal(name)), { description: "The setting" });
  return [
    defineEntry({
      name: "config_list",
      command: ["config", "list"],
      agents: false,
      summary: "Show every setting and where its value comes from",
      risk: "read",
      scope: "global",
      input: Type.Object({}),
      async run() {
        const settings = KEYS.map((name) => {
          const { value, from } = config.get(name);
          return { key: name, value: shown(name, value), from, ...fallbackOf(name, value), description: CONFIG_KEYS[name].description };
        });
        const text = settings
          .map((setting) => `${setting.key} = ${setting.value ?? (setting.fallback ? `(unset: ${setting.fallback})` : "(unset)")}${setting.from === "env" ? `  (from ${(CONFIG_KEYS[setting.key] as KeySpec).env})` : setting.from === "default" ? "  (default)" : ""}`)
          .join("\n");
        return { text, data: { settings } };
      },
    }),
    defineEntry({
      name: "config_get",
      command: ["config", "get"],
      agents: false,
      summary: "Print one setting",
      risk: "read",
      scope: "global",
      positional: ["key"],
      input: Type.Object({ key }),
      async run(input) {
        const { value, from } = config.get(input.key);
        // A setting not set is an answer, not an error: pages read their settings this way on every load.
        // An unset one has no `value`, even with a fallback: beta.5.15's move-over reads that to bring its folder over.
        if (value === undefined) {
          const unset = fallbackOf(input.key, value);
          return { text: `${input.key} is not set${unset.fallback ? `, so it is ${unset.fallback}` : ""} (omg config set ${input.key} <value>)`, data: { key: input.key, from, ...unset } };
        }
        return { text: shown(input.key, value)!, data: { key: input.key, value: shown(input.key, value), from } };
      },
    }),
    defineEntry({
      name: "config_set",
      command: ["config", "set"],
      agents: false,
      summary: "Change a setting",
      risk: "write",
      scope: "global",
      positional: ["key", "value"],
      input: Type.Object({ key, value: Type.String({ minLength: 1, description: "The new value" }) }),
      async run(input, context) {
        const spec = CONFIG_KEYS[input.key] as KeySpec;
        if (spec.localOnly) requireLocal(context);
        // A folder typed with ~, as people do (the web page has no shell to expand it).
        const isPath = spec.path && !/^https?:\/\//.test(input.value);
        const typed = isPath ? expandTilde(input.value) : input.value;
        const resolved = isPath ? path.resolve(context.cwd ?? process.cwd(), typed) : typed;
        const value = spec.normalize ? spec.normalize(resolved) : resolved;
        const problem = spec.check?.(value);
        if (problem) throw new EngineError("invalid_input", problem);
        config.set(input.key, value);
        const shadowed = config.get(input.key).from === "env";
        return {
          text: `${input.key} = ${shown(input.key, value)}${shadowed ? ` (but ${spec.env} overrides it)` : ""}`,
          data: { key: input.key, value: shown(input.key, value) },
        };
      },
    }),
    defineEntry({
      name: "config_unset",
      command: ["config", "unset"],
      agents: false,
      summary: "Remove a setting",
      risk: "write",
      scope: "global",
      positional: ["key"],
      input: Type.Object({ key }),
      async run(input, context) {
        if ((CONFIG_KEYS[input.key] as KeySpec).localOnly) requireLocal(context);
        config.set(input.key, undefined);
        const { value, from } = config.get(input.key);
        return { text: from === "default" ? `${input.key} back to its default, ${value}` : `${input.key} removed`, data: { key: input.key } };
      },
    }),
  ];
}
