// Persistent plugin metadata stores (plugins.json, plugins-spec-cache.json, plugins-github.json) and ephemeral
// in-memory review token binding so reviewed previews match exact executed candidates.
// Secrets stay exclusively in core/secrets.ts (never cached mutably here).
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { keyedLock, parseStored, readText, refuseUnreadable, type Stored, writeStoredAsync } from "../core/stored.ts";
import { type DynamicModelOverlay, validateCachedOverlay } from "./dynamic-models.ts";
import { checkEntry, ENDPOINT_ID, type EntrySpec, type MediaKind } from "./manifest.ts";

export interface Installed {
  source: string;
  version: string;
  sha256: string;
  installedAt: string;
  /** Linked from `source` by `omg plugin dev`: its files are used where they are and load again when they change. */
  dev?: boolean;
  /** Studio-only dev link: active only inside this Plugin Studio root (hidden from global Installed, sidebar, game projects, and boot autoload). */
  studio?: string;
  /** Temporarily turned off (`omg plugin enable <name> --no-enabled`), keeping its files, data, and keys. */
  disabled?: boolean;
  /** Cached media capabilities declared by the plugin's entries so disabled media providers remain visible in Settings › Providers. */
  provides?: MediaKind[];
}

export interface PluginState {
  version: 1;
  plugins: Record<string, Installed>;
  /** The plugins the person let use their AI (`plugin_ai`): they call entries marked `ai` without asking. */
  ai?: string[];
  /** Previous source of a plugin removed with `--keep-data`: another source installing the same name won't inherit its keys, data, programs, or AI consent. */
  retained?: Record<string, string>;
}

export interface CachedPluginSpecs {
  version: string;
  sha256: string;
  release: string;
  specs: EntrySpec[];
}

export interface CachedPluginModels {
  version: string;
  sha256: string;
  entries: Record<string, DynamicModelOverlay>;
}

export interface StoredPluginEndpoint {
  url: string;
  label?: string;
}

export interface GitHubCachedRelease {
  at: number;
  etag?: string;
  tag?: string;
  version?: string;
}

interface PendingReview {
  id: string;
  kind: "add" | "update" | "dev";
  fingerprint: string;
  createdAt: number;
}

const SPEC_CACHE_VERSION = 1;
const MODELS_CACHE_VERSION = 1;
const ENDPOINTS_VERSION = 1;
const REVIEW_TTL_MS = 15 * 60_000;
const MAX_REVIEWS = 64;

/** Parses `<home>/plugin-endpoints.json` into validated `plugin -> id -> { url, label? }` maps. */
export function parsePluginEndpoints(raw: string | undefined): Stored<Record<string, Record<string, StoredPluginEndpoint>>> {
  return parseStored(raw, {} as Record<string, Record<string, StoredPluginEndpoint>>, (value) => {
    if (value.version !== ENDPOINTS_VERSION || !value.plugins || typeof value.plugins !== "object" || Array.isArray(value.plugins)) return undefined;
    const out: Record<string, Record<string, StoredPluginEndpoint>> = {};
    for (const [plugin, map] of Object.entries(value.plugins as Record<string, unknown>)) {
      if (!map || typeof map !== "object" || Array.isArray(map)) return undefined;
      const clean: Record<string, StoredPluginEndpoint> = {};
      for (const [id, entry] of Object.entries(map as Record<string, unknown>)) {
        if (!ENDPOINT_ID.test(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
        const record = entry as { url?: unknown; label?: unknown };
        if (typeof record.url !== "string" || !record.url.trim()) return undefined;
        if (record.label !== undefined && typeof record.label !== "string") return undefined;
        const label = typeof record.label === "string" ? record.label.trim() : undefined;
        clean[id] = { url: record.url.trim(), ...(label ? { label } : {}) };
      }
      if (Object.keys(clean).length) out[plugin] = clean;
    }
    return out;
  });
}

/** Reads `<home>/plugin-endpoints.json` non-strictly for cross-module readiness checks (e.g. Providers). */
export function readPluginEndpoints(home: string): Record<string, Record<string, StoredPluginEndpoint>> {
  return parsePluginEndpoints(readText(path.join(home, "plugin-endpoints.json"))).value;
}

/** Bounded in-memory store binding previewed install/update approvals to exact staged candidates. */
export class ReviewStore {
  readonly #items = new Map<string, PendingReview>();
  readonly #noun: string;

  constructor(noun = "plugin") {
    this.#noun = noun;
  }

  issue(kind: "add" | "update" | "dev", fingerprint: string): string {
    this.#prune();
    const id = randomBytes(12).toString("hex");
    this.#items.set(id, { id, kind, fingerprint, createdAt: Date.now() });
    while (this.#items.size > MAX_REVIEWS) {
      const oldest = this.#items.keys().next().value;
      if (!oldest) break;
      this.#items.delete(oldest);
    }
    return id;
  }

  /** Verifies and consumes a review token if present; returns error message on mismatch or expiration. */
  verify(id: string, kind: "add" | "update" | "dev", fingerprint: string): string | undefined {
    this.#prune();
    const record = this.#items.get(id);
    if (!record || record.kind !== kind) return `This approval expired or was already used; review the ${this.#noun} changes again.`;
    if (record.fingerprint !== fingerprint) {
      this.#items.delete(id);
      return `The ${this.#noun} changed since you reviewed it; review the updated preview before confirming.`;
    }
    this.#items.delete(id);
    return undefined;
  }

  #prune(): void {
    const cutoff = Date.now() - REVIEW_TTL_MS;
    for (const [id, item] of this.#items) {
      if (item.createdAt < cutoff) this.#items.delete(id);
    }
  }
}

/** Shared parser for `<home>/plugins.json` (accepts `version: 1` and legacy versionless test/pre-v1 state). */
export function parsePluginState(raw: string | undefined): Stored<PluginState> {
  return parseStored(raw, { version: 1, plugins: {} } as PluginState, (value) =>
    (value.version === undefined || value.version === 1) && value.plugins && typeof value.plugins === "object"
      ? ({ ...value, version: 1, plugins: value.plugins } as unknown as PluginState)
      : undefined,
  );
}

export class PluginStore {
  readonly home: string;
  readonly pluginsDir: string;
  readonly stateFile: string;
  readonly endpointsFile: string;
  readonly specCacheFile: string;
  readonly modelsCacheFile: string;
  readonly githubCacheFile: string;
  readonly #cacheRelease: string;
  readonly #log: (message: string) => void;
  readonly #withSpecCache = keyedLock();
  readonly #withModelsCache = keyedLock();
  #githubCache?: { stamp: string; repos: Record<string, GitHubCachedRelease> };

  constructor(home: string, cacheRelease: string, log: (message: string) => void = () => {}) {
    this.home = home;
    this.pluginsDir = path.join(home, "plugins");
    this.stateFile = path.join(home, "plugins.json");
    this.endpointsFile = path.join(home, "plugin-endpoints.json");
    this.specCacheFile = path.join(home, "plugins-spec-cache.json");
    this.modelsCacheFile = path.join(home, "plugins-models-cache.json");
    this.githubCacheFile = path.join(home, "plugins-github.json");
    this.#cacheRelease = cacheRelease;
    this.#log = log;
  }

  loadState(): Stored<PluginState> {
    return parsePluginState(readText(this.stateFile));
  }

  async readState(): Promise<PluginState> {
    return this.loadState().value;
  }

  async writeState(state: PluginState): Promise<void> {
    refuseUnreadable(this.loadState(), this.stateFile);
    await writeStoredAsync(this.stateFile, state);
  }

  readEndpoints(): Stored<Record<string, Record<string, StoredPluginEndpoint>>> {
    return parsePluginEndpoints(readText(this.endpointsFile));
  }

  async writeEndpoints(plugins: Record<string, Record<string, StoredPluginEndpoint>>): Promise<void> {
    const clean: Record<string, Record<string, StoredPluginEndpoint>> = {};
    for (const [name, map] of Object.entries(plugins)) {
      if (Object.keys(map).length) clean[name] = map;
    }
    if (Object.keys(clean).length) await writeStoredAsync(this.endpointsFile, { version: ENDPOINTS_VERSION, plugins: clean });
    else await rm(this.endpointsFile, { force: true });
  }

  readSpecCache(): Stored<Record<string, CachedPluginSpecs>> {
    let text: string | undefined;
    try {
      text = readText(this.specCacheFile);
    } catch {
      return { value: {}, unreadable: true };
    }
    return parseStored(text, {} as Record<string, CachedPluginSpecs>, (value) =>
      value.version === SPEC_CACHE_VERSION && value.plugins && typeof value.plugins === "object" && !Array.isArray(value.plugins)
        ? (value.plugins as Record<string, CachedPluginSpecs>)
        : undefined,
    );
  }

  readValidCachedSpecs(name: string, version: string, sha256: string, snapshot?: Record<string, CachedPluginSpecs>): EntrySpec[] | undefined {
    const entry = (snapshot ?? this.readSpecCache().value)[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    if (entry.version !== version || entry.sha256 !== sha256 || entry.release !== this.#cacheRelease || !Array.isArray(entry.specs)) return undefined;
    const validated: EntrySpec[] = [];
    for (const raw of entry.specs) {
      if (!raw || typeof raw !== "object" || (raw as { run?: unknown }).run === "missing") return undefined;
      const spec = checkEntry(raw);
      if (typeof spec === "string") return undefined;
      validated.push(spec);
    }
    return validated;
  }

  mutateSpecCache(mutate: (plugins: Record<string, CachedPluginSpecs>) => boolean, isClosing?: () => boolean): Promise<void> {
    return this.#withSpecCache("spec-cache", async () => {
      if (isClosing?.()) return;
      const stored = this.readSpecCache();
      if (stored.unreadable) return;
      const plugins = { ...stored.value };
      if (!mutate(plugins)) return;
      try {
        if (Object.keys(plugins).length) await writeStoredAsync(this.specCacheFile, { version: SPEC_CACHE_VERSION, plugins });
        else await rm(this.specCacheFile, { force: true });
      } catch (cause) {
        this.#log(`plugin spec cache: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    });
  }

  setSpecCache(name: string, entry: CachedPluginSpecs, isClosing?: () => boolean): Promise<void> {
    return this.mutateSpecCache((plugins) => {
      const existing = plugins[name];
      if (existing && JSON.stringify(existing) === JSON.stringify(entry)) return false;
      plugins[name] = entry;
      return true;
    }, isClosing);
  }

  setSpecCacheBatch(entries: ReadonlyMap<string, CachedPluginSpecs | null>, isClosing?: () => boolean): Promise<void> {
    if (!entries.size) return Promise.resolve();
    return this.mutateSpecCache((plugins) => {
      let changed = false;
      for (const [name, entry] of entries) {
        if (entry === null) {
          if (name in plugins) {
            delete plugins[name];
            changed = true;
          }
        } else {
          const existing = plugins[name];
          if (!existing || JSON.stringify(existing) !== JSON.stringify(entry)) {
            plugins[name] = entry;
            changed = true;
          }
        }
      }
      return changed;
    }, isClosing);
  }

  deleteSpecCache(name: string, isClosing?: () => boolean): Promise<void> {
    return this.mutateSpecCache((plugins) => {
      if (!(name in plugins)) return false;
      delete plugins[name];
      return true;
    }, isClosing);
  }

  drainSpecCache(): Promise<void> {
    return this.#withSpecCache("spec-cache", async () => {});
  }

  readModelsCache(): Stored<Record<string, CachedPluginModels>> {
    let text: string | undefined;
    try {
      text = readText(this.modelsCacheFile);
    } catch {
      return { value: {}, unreadable: true };
    }
    return parseStored(text, {} as Record<string, CachedPluginModels>, (value) =>
      value.version === MODELS_CACHE_VERSION && value.plugins && typeof value.plugins === "object" && !Array.isArray(value.plugins)
        ? (value.plugins as Record<string, CachedPluginModels>)
        : undefined,
    );
  }

  readValidCachedModels(
    name: string,
    version: string,
    sha256: string,
    baseSpecs: readonly EntrySpec[],
    snapshot?: Record<string, CachedPluginModels>,
  ): Record<string, DynamicModelOverlay> | undefined {
    const entry = (snapshot ?? this.readModelsCache().value)[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    if (entry.version !== version || entry.sha256 !== sha256 || !entry.entries || typeof entry.entries !== "object" || Array.isArray(entry.entries)) {
      return undefined;
    }
    const byName = new Map(baseSpecs.filter((spec) => spec.provides && spec.modelSource).map((spec) => [spec.name, spec]));
    if (!byName.size) return undefined;
    const valid: Record<string, DynamicModelOverlay> = {};
    for (const [entryName, rawOverlay] of Object.entries(entry.entries)) {
      const base = byName.get(entryName);
      if (!base) continue;
      const overlay = validateCachedOverlay(rawOverlay, base.input);
      if (overlay) valid[entryName] = overlay;
    }
    return Object.keys(valid).length ? valid : undefined;
  }

  mutateModelsCache(mutate: (plugins: Record<string, CachedPluginModels>) => boolean, isClosing?: () => boolean): Promise<void> {
    return this.#withModelsCache("models-cache", async () => {
      if (isClosing?.()) return;
      const stored = this.readModelsCache();
      if (stored.unreadable) return;
      const plugins = { ...stored.value };
      if (!mutate(plugins)) return;
      try {
        if (Object.keys(plugins).length) await writeStoredAsync(this.modelsCacheFile, { version: MODELS_CACHE_VERSION, plugins });
        else await rm(this.modelsCacheFile, { force: true });
      } catch (cause) {
        this.#log(`plugin models cache: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    });
  }

  setModelsCache(name: string, entry: CachedPluginModels, isClosing?: () => boolean): Promise<void> {
    return this.mutateModelsCache((plugins) => {
      const existing = plugins[name];
      if (existing && JSON.stringify(existing) === JSON.stringify(entry)) return false;
      plugins[name] = entry;
      return true;
    }, isClosing);
  }

  deleteModelsCache(name: string, isClosing?: () => boolean): Promise<void> {
    return this.mutateModelsCache((plugins) => {
      if (!(name in plugins)) return false;
      delete plugins[name];
      return true;
    }, isClosing);
  }

  drainModelsCache(): Promise<void> {
    return this.#withModelsCache("models-cache", async () => {});
  }

  readGitHubCache(): Record<string, GitHubCachedRelease> {
    let stamp = "";
    try {
      const info = statSync(this.githubCacheFile);
      stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
    } catch {
      this.#githubCache = undefined;
      return {};
    }
    if (this.#githubCache?.stamp === stamp) return { ...this.#githubCache.repos };
    const repos = parseStored(readText(this.githubCacheFile), { version: 1, repos: {} as Record<string, GitHubCachedRelease> }, (value) =>
      value.version === 1 && value.repos && typeof value.repos === "object" && !Array.isArray(value.repos)
        ? (value as unknown as { version: 1; repos: Record<string, GitHubCachedRelease> })
        : undefined,
    ).value.repos;
    this.#githubCache = { stamp, repos };
    return { ...repos };
  }

  async writeGitHubCache(repos: Record<string, GitHubCachedRelease>): Promise<void> {
    this.#githubCache = undefined;
    if (Object.keys(repos).length) await writeStoredAsync(this.githubCacheFile, { version: 1, repos });
    else await rm(this.githubCacheFile, { force: true });
  }
}
