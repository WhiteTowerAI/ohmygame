// Dynamic bridge to the bundled Pi `ModelRuntime` (`dist/bundle/index.js`) without statically bundling Pi into
// `engine/main.mjs`. Supplies Pi's built-in provider catalog, reads `<home>/pi/auth.json` synchronously for fast
// status checks, and creates short-lived home runtimes for interactive login/logout.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ProviderAuthMethod, ProviderAuthMethodType } from "@omg/protocol";

/** Pi built-in providers intentionally omitted from OhMyGame's provider catalog. */
export const PI_EXCLUDED_PROVIDERS: ReadonlySet<string> = new Set([
  // 0-model internal classifier placeholder.
  "typesafe",
  // Pi's own paid relay gateway; OhMyGame offers its own account gateway.
  "radius",
]);

export interface PiBuiltinProviderInfo {
  id: string;
  name: string;
  apis: string[];
  urls: string[];
  defaultUrl?: string;
  modelsCount: number;
  authMethods: ProviderAuthMethod[];
  hasOAuth: boolean;
  hasApiKey: boolean;
}

export type PiPromptInput =
  | { type: "select"; message: string; options: { id: string; label: string }[]; signal?: AbortSignal }
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string; signal?: AbortSignal };

export type PiNotificationInput =
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; verificationUriComplete?: string; instructions?: string }
  | { type: "progress"; message: string }
  | { type: "info"; message: string; links?: { label: string; url: string }[] }
  | { type: string; [key: string]: unknown };

export interface PiInteraction {
  signal: AbortSignal;
  notify: (notification: PiNotificationInput) => void;
  prompt: (prompt: PiPromptInput) => Promise<string>;
}

export interface PiStoredCredential {
  type: "oauth" | "api_key";
  key?: string;
  access?: string;
  refresh?: string;
  env?: Record<string, string>;
}

/** Pi's thinking levels, least to greatest. */
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];
export type PiThinkingLevelMap = Partial<Record<PiThinkingLevel, string | null>>;

/** Narrowly allowlisted model/wire-intrinsic Pi compatibility fields safe for account-gateway projection. */
export interface PiBuiltinModelCompat {
  forceAdaptiveThinking?: boolean;
  thinkingFormat?: string;
  supportsReasoningEffort?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  maxTokensField?: string;
}

/** Intrinsic model metadata extracted from Pi's bundled built-in model catalog. */
export interface PiBuiltinModelMeta {
  provider: string;
  id: string;
  api: string;
  name?: string;
  reasoning: boolean;
  thinkingLevelMap?: PiThinkingLevelMap;
  vision: boolean;
  contextWindow?: number;
  maxTokens?: number;
  compat?: PiBuiltinModelCompat;
}

/**
 * Computes Pi's selectable thinking levels from a model's `reasoning` flag and optional `thinkingLevelMap`,
 * matching pi-ai's `getSupportedThinkingLevels`.
 */
export function thinkingLevelsFromMap(reasoning: boolean, thinkingLevelMap?: Record<string, unknown> | null): PiThinkingLevel[] {
  if (!reasoning) return [];
  const map: Record<string, unknown> = thinkingLevelMap && typeof thinkingLevelMap === "object" ? thinkingLevelMap : {};
  return PI_THINKING_LEVELS.filter(
    (level) => map[level] !== null && (level === "xhigh" || level === "max" ? map[level] !== undefined : true),
  );
}

/** Direct first-party Pi providers preferred over multi-vendor gateways/aggregators when resolving bare model metadata. */
const CANONICAL_PI_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "moonshotai",
  "minimax",
  "zai",
  "xiaomi",
  "meta",
  "groq",
  "fireworks",
  "together",
  "cerebras",
] as const;

const DIRECT_PI_PROVIDER_SET = new Set<string>(CANONICAL_PI_PROVIDERS);
const CANONICAL_RANK = new Map<string, number>(CANONICAL_PI_PROVIDERS.map((id, idx) => [id, idx]));

/** Recognizes vendor names or ID prefixes and maps them to canonical Pi provider IDs. */
function canonicalVendorProvider(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes("anthropic") || lower === "claude") return "anthropic";
  if (lower.includes("openai")) return "openai";
  if (lower.includes("google") || lower === "gemini") return "google";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower === "xai" || lower === "x-ai" || lower.includes("x.ai")) return "xai";
  if (lower.includes("mistral")) return "mistral";
  if (lower.includes("moonshot") || lower === "kimi") return "moonshotai";
  if (lower.includes("minimax")) return "minimax";
  if (lower === "zai" || lower === "z-ai" || lower.includes("zhipu") || lower.includes("bigmodel")) return "zai";
  if (lower.includes("xiaomi")) return "xiaomi";
  if (lower === "meta" || lower === "meta-llama") return "meta";
  return undefined;
}

/** Strips an explicit trailing YYYYMMDD date tag (e.g. `claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`). */
export function stripTrailingDate(id: string): string | undefined {
  const match = /^(.+)-20\d{6}$/.exec(id);
  return match ? match[1] : undefined;
}

function wireDialectCompatible(entryApi: string, targetWireApi: string | undefined): boolean {
  if (!targetWireApi) return true;
  if (entryApi === targetWireApi) return true;
  if (targetWireApi === "openai-responses" && (entryApi === "azure-openai-responses" || entryApi === "openai-codex-responses")) return true;
  if (targetWireApi === "google-generative-ai" && entryApi === "google-vertex") return true;
  return false;
}

function sanitizeThinkingLevelMap(raw: unknown): PiThinkingLevelMap | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: PiThinkingLevelMap = {};
  let hasAny = false;
  for (const level of PI_THINKING_LEVELS) {
    if (!Object.hasOwn(record, level)) continue;
    const value = record[level];
    if (value === null || (typeof value === "string" && value.trim().length > 0)) {
      out[level] = value === null ? null : value.trim();
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function extractSafeCompat(rawCompat: unknown, api: string, provider: string): PiBuiltinModelCompat | undefined {
  if (!rawCompat || typeof rawCompat !== "object" || Array.isArray(rawCompat)) return undefined;
  // Never copy provider-specific wire compat from multi-vendor aggregators/gateways onto OhMyGame's direct relay.
  if (!DIRECT_PI_PROVIDER_SET.has(provider)) return undefined;
  const compat = rawCompat as Record<string, unknown>;
  const out: PiBuiltinModelCompat = {};
  if (api === "anthropic-messages") {
    if (compat.forceAdaptiveThinking === true) out.forceAdaptiveThinking = true;
  } else if (api === "openai-completions") {
    if (typeof compat.thinkingFormat === "string" && compat.thinkingFormat.trim()) out.thinkingFormat = compat.thinkingFormat.trim();
    if (typeof compat.supportsReasoningEffort === "boolean") out.supportsReasoningEffort = compat.supportsReasoningEffort;
    if (typeof compat.requiresReasoningContentOnAssistantMessages === "boolean") {
      out.requiresReasoningContentOnAssistantMessages = compat.requiresReasoningContentOnAssistantMessages;
    }
    if (typeof compat.maxTokensField === "string" && compat.maxTokensField.trim()) out.maxTokensField = compat.maxTokensField.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/** Local, zero-network index over Pi's bundled built-in model definitions. */
export class PiBuiltinModelIndex {
  readonly #byProviderAndId = new Map<string, PiBuiltinModelMeta[]>();
  readonly #byId = new Map<string, PiBuiltinModelMeta[]>();
  readonly #byUndated = new Map<string, PiBuiltinModelMeta[]>();

  constructor(entries: readonly PiBuiltinModelMeta[]) {
    for (const entry of entries) {
      const lowerId = entry.id.toLowerCase();
      const key = `${entry.provider}\0${lowerId}`;
      const perProvider = this.#byProviderAndId.get(key) ?? [];
      perProvider.push(entry);
      this.#byProviderAndId.set(key, perProvider);

      const perId = this.#byId.get(lowerId) ?? [];
      perId.push(entry);
      this.#byId.set(lowerId, perId);

      const undated = stripTrailingDate(lowerId);
      if (undated) {
        const list = this.#byUndated.get(undated) ?? [];
        list.push(entry);
        this.#byUndated.set(undated, list);
      }
    }
  }

  /**
   * Resolves a model ID against Pi's built-in catalog deterministically:
   * 1. Exact ID (or vendor-stripped bare ID) on the identified canonical vendor provider.
   * 2. Unambiguous exact ID across direct canonical providers.
   * 3. Unambiguous dated alias (e.g. `claude-sonnet-4-5` ↔ `claude-sonnet-4-5-20250929`).
   * Wire-specific `thinkingLevelMap` and `compat` are kept only when the matched entry is on a direct
   * canonical provider speaking a compatible wire dialect for `wireApi`.
   */
  resolve(id: string, options: { wireApi?: string; vendor?: string } = {}): PiBuiltinModelMeta | undefined {
    const rawLower = id.trim().toLowerCase();
    if (!rawLower) return undefined;
    const slash = rawLower.indexOf("/");
    const prefix = slash > 0 ? rawLower.slice(0, slash) : undefined;
    const prefixProvider = canonicalVendorProvider(prefix);
    const bare = prefixProvider ? rawLower.slice(slash + 1) : rawLower;
    const vendorProvider = prefixProvider ?? canonicalVendorProvider(options.vendor);
    const wireApi = options.wireApi;

    const project = (picked: PiBuiltinModelMeta): PiBuiltinModelMeta => {
      const keepWire = DIRECT_PI_PROVIDER_SET.has(picked.provider) && wireDialectCompatible(picked.api, wireApi);
      return {
        provider: picked.provider,
        id: picked.id,
        api: picked.api,
        ...(picked.name ? { name: picked.name } : {}),
        reasoning: picked.reasoning,
        vision: picked.vision,
        ...(picked.contextWindow !== undefined ? { contextWindow: picked.contextWindow } : {}),
        ...(picked.maxTokens !== undefined ? { maxTokens: picked.maxTokens } : {}),
        ...(keepWire && picked.thinkingLevelMap ? { thinkingLevelMap: picked.thinkingLevelMap } : {}),
        ...(keepWire && picked.compat ? { compat: picked.compat } : {}),
      };
    };

    const pickBest = (candidates: readonly PiBuiltinModelMeta[], requireUnambiguous: boolean): PiBuiltinModelMeta | undefined => {
      if (!candidates.length) return undefined;
      const direct = candidates.filter((c) => DIRECT_PI_PROVIDER_SET.has(c.provider));
      const pool = direct.length ? direct : candidates;
      const wireMatched = wireApi ? pool.filter((c) => wireDialectCompatible(c.api, wireApi)) : [];
      const ranked = [...(wireMatched.length ? wireMatched : pool)].sort((a, b) => {
        const ra = CANONICAL_RANK.get(a.provider) ?? 999;
        const rb = CANONICAL_RANK.get(b.provider) ?? 999;
        if (ra !== rb) return ra - rb;
        if (wireApi) {
          const ea = a.api === wireApi ? 0 : 1;
          const eb = b.api === wireApi ? 0 : 1;
          if (ea !== eb) return ea - eb;
        }
        return b.id.localeCompare(a.id);
      });
      if (requireUnambiguous && ranked.length > 1) {
        const providers = new Set(ranked.map((c) => c.provider));
        const reasonings = new Set(ranked.map((c) => c.reasoning));
        if (providers.size > 1 && reasonings.size > 1) return undefined;
      }
      return ranked[0];
    };

    // 1. Exact ID / recognized vendor-prefixed bare ID on the canonical vendor provider.
    if (vendorProvider) {
      const directHits = [
        ...(this.#byProviderAndId.get(`${vendorProvider}\0${rawLower}`) ?? []),
        ...(bare !== rawLower ? (this.#byProviderAndId.get(`${vendorProvider}\0${bare}`) ?? []) : []),
      ];
      const picked = pickBest(directHits, false);
      if (picked) return project(picked);
    }

    // 2. Exact ID across canonical providers (preferring direct providers over aggregators).
    const exactHits = [
      ...(this.#byId.get(rawLower) ?? []),
      ...(bare !== rawLower ? (this.#byId.get(bare) ?? []) : []),
    ];
    const exactPicked = pickBest(exactHits, !vendorProvider);
    if (exactPicked) return project(exactPicked);

    // 3. Dated alias match (e.g. `claude-sonnet-4-5` -> `claude-sonnet-4-5-20250929`, or dated -> undated).
    const undatedBare = stripTrailingDate(bare);
    const datedCandidates = [
      ...(this.#byUndated.get(bare) ?? []),
      ...(undatedBare ? (this.#byId.get(undatedBare) ?? []) : []),
      ...(undatedBare ? (this.#byUndated.get(undatedBare) ?? []) : []),
    ].filter((c) => !vendorProvider || c.provider === vendorProvider);
    const datedPicked = pickBest(datedCandidates, true);
    return datedPicked ? project(datedPicked) : undefined;
  }
}

export interface PiRuntimeLike {
  getProviders(): readonly {
    id: string;
    name: string;
    auth: {
      oauth?: { name: string; loginLabel?: string; signedInLabel?: string };
      apiKey?: { name: string; login?: unknown };
    };
  }[];
  getProvider(providerId: string): {
    id: string;
    name: string;
    auth: {
      oauth?: { name: string; loginLabel?: string; signedInLabel?: string };
      apiKey?: { name: string; login?: unknown };
    };
  } | undefined;
  getModels(providerId?: string): readonly {
    id: string;
    provider?: string;
    name?: string;
    api: string;
    baseUrl?: string;
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, string | null>;
    input?: readonly string[];
    contextWindow?: number;
    maxTokens?: number;
    compat?: Record<string, unknown>;
  }[];
  login(providerId: string, method: ProviderAuthMethodType, interaction: PiInteraction, options?: { getDeviceId?: () => string }): Promise<unknown>;
  logout(providerId: string): Promise<void>;
  settleCredentialWrites?(): Promise<void>;
}

interface PiBundleModule {
  ModelRuntime: {
    create(options?: {
      credentials?: {
        read(providerId: string): Promise<unknown>;
        write(providerId: string, entry: unknown): Promise<void>;
        delete(providerId: string): Promise<void>;
        list(): Promise<readonly unknown[]>;
      };
      authPath?: string;
      modelsPath?: string | null;
      modelsStore?: {
        read(providerId: string): Promise<unknown>;
        write(providerId: string, entry: unknown): Promise<void>;
        delete(providerId: string): Promise<void>;
      };
      modelsStorePath?: string;
      refreshOnCreate?: boolean;
    }): Promise<PiRuntimeLike>;
  };
}

let bundlePromise: Promise<PiBundleModule | undefined> | undefined;
let builtinRuntimePromise: Promise<PiRuntimeLike | undefined> | undefined;
let builtinCache: Promise<readonly PiBuiltinProviderInfo[]> | undefined;
let builtinModelIndexPromise: Promise<PiBuiltinModelIndex | undefined> | undefined;
let cachedModelIndex: PiBuiltinModelIndex | undefined;

/** Resolves the bundled Pi library entrypoint next to `rpc-entry` without static bundling. */
function bundledPiIndex(): string | undefined {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))), "index.js");
    return existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

async function loadPiBundle(): Promise<PiBundleModule | undefined> {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const file = bundledPiIndex();
      if (!file) return undefined;
      try {
        return (await import(pathToFileURL(file).href)) as PiBundleModule;
      } catch {
        return undefined;
      }
    })();
  }
  return bundlePromise;
}

const EMPTY_CREDENTIALS = {
  read: async () => undefined,
  write: async () => {},
  delete: async () => {},
  list: async () => [] as const,
};

const EMPTY_MODELS_STORE = {
  read: async () => undefined,
  write: async () => {},
  delete: async () => {},
};

function staticDefaultUrl(urls: readonly string[]): string | undefined {
  for (const url of urls) {
    if (!url || url.includes("{") || !/^https?:\/\//.test(url)) continue;
    return url.replace(/\/+$/, "");
  }
  return undefined;
}

async function getBuiltinRuntime(): Promise<PiRuntimeLike | undefined> {
  if (!builtinRuntimePromise) {
    builtinRuntimePromise = (async () => {
      const mod = await loadPiBundle();
      if (!mod) return undefined;
      return mod.ModelRuntime.create({
        credentials: EMPTY_CREDENTIALS,
        modelsPath: null,
        modelsStore: EMPTY_MODELS_STORE,
        refreshOnCreate: false,
      });
    })();
  }
  return builtinRuntimePromise;
}

/**
 * Pi's built-in language providers (cached in memory, zero disk touches).
 * Excludes non-chat/internal providers listed in `PI_EXCLUDED_PROVIDERS`.
 */
export async function getPiBuiltinProviders(): Promise<readonly PiBuiltinProviderInfo[]> {
  if (!builtinCache) {
    builtinCache = (async () => {
      const runtime = await getBuiltinRuntime();
      if (!runtime) return [];
      return runtime
        .getProviders()
        .filter((provider) => !PI_EXCLUDED_PROVIDERS.has(provider.id))
        .flatMap((provider): PiBuiltinProviderInfo[] => {
          const models = runtime.getModels(provider.id);
          if (!models.length) return [];
          const authMethods: ProviderAuthMethod[] = [];
          if (provider.auth.oauth) {
            authMethods.push({
              type: "oauth",
              label: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name,
              ...(provider.auth.oauth.signedInLabel ? { signedInLabel: provider.auth.oauth.signedInLabel } : {}),
            });
          }
          if (provider.auth.apiKey?.login) {
            authMethods.push({ type: "api_key", label: provider.auth.apiKey.name });
          }
          if (!authMethods.length) return [];
          const apis = [...new Set(models.map((model) => model.api).filter(Boolean))];
          const urls = [...new Set(models.map((model) => model.baseUrl ?? "").filter(Boolean))];
          return [
            {
              id: provider.id,
              name: provider.name,
              apis,
              urls,
              ...(staticDefaultUrl(urls) ? { defaultUrl: staticDefaultUrl(urls) } : {}),
              modelsCount: models.length,
              authMethods,
              hasOAuth: Boolean(provider.auth.oauth),
              hasApiKey: Boolean(provider.auth.apiKey?.login),
            },
          ];
        });
    })();
  }
  return builtinCache;
}

/** Synchronous accessor for the cached built-in Pi model index once initialized (undefined before first load). */
export function getCachedPiBuiltinModelIndex(): PiBuiltinModelIndex | undefined {
  return cachedModelIndex;
}

/**
 * Loads (once per process) a local, zero-network metadata index over Pi's bundled built-in model catalog,
 * sharing the same offline `ModelRuntime` instance as `getPiBuiltinProviders()`.
 */
export async function getPiBuiltinModelIndex(): Promise<PiBuiltinModelIndex | undefined> {
  if (cachedModelIndex) return cachedModelIndex;
  if (!builtinModelIndexPromise) {
    builtinModelIndexPromise = (async () => {
      const runtime = await getBuiltinRuntime();
      if (!runtime) return undefined;
      const entries: PiBuiltinModelMeta[] = [];
      for (const model of runtime.getModels()) {
        const provider = typeof model.provider === "string" ? model.provider : "";
        if (!provider || PI_EXCLUDED_PROVIDERS.has(provider) || typeof model.id !== "string" || !model.id) continue;
        const reasoning = model.reasoning === true;
        const thinkingLevelMap = reasoning ? sanitizeThinkingLevelMap(model.thinkingLevelMap) : undefined;
        const vision = Array.isArray(model.input) && model.input.includes("image");
        const contextWindow = typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? Math.round(model.contextWindow) : undefined;
        const maxTokens = typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? Math.round(model.maxTokens) : undefined;
        const compat = extractSafeCompat(model.compat, model.api, provider);
        entries.push({
          provider,
          id: model.id,
          api: model.api,
          ...(typeof model.name === "string" && model.name.trim() ? { name: model.name.trim() } : {}),
          reasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          vision,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(compat ? { compat } : {}),
        });
      }
      cachedModelIndex = new PiBuiltinModelIndex(entries);
      return cachedModelIndex;
    })();
  }
  return builtinModelIndexPromise;
}

/** Creates a fresh home-scoped Pi `ModelRuntime` backed by `<home>/pi/auth.json` for login/logout operations. */
export async function createPiRuntimeForHome(home: string): Promise<PiRuntimeLike> {
  const mod = await loadPiBundle();
  if (!mod) throw new Error("Pi isn't available in this OhMyGame installation.");
  const piDir = path.join(home, "pi");
  return mod.ModelRuntime.create({
    authPath: path.join(piDir, "auth.json"),
    modelsPath: path.join(piDir, "models.json"),
    modelsStorePath: path.join(piDir, "models-store.json"),
    refreshOnCreate: false,
  });
}

/** Whether a single `<home>/pi/auth.json` entry holds usable auth material (OAuth, API key, or env-backed cloud config). */
export function isStoredCredentialActive(entry: unknown): entry is PiStoredCredential {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (record.type === "oauth") {
    return (typeof record.access === "string" && record.access.length > 0) || (typeof record.refresh === "string" && record.refresh.length > 0);
  }
  if (record.type === "api_key") {
    // Bare `{ type: "api_key" }` marks ambient credential-chain auth (e.g. Amazon Bedrock's existing AWS chain).
    if (record.key === undefined && record.env === undefined) return true;
    if (typeof record.key === "string" && record.key.trim().length > 0) return true;
    if (record.env && typeof record.env === "object" && !Array.isArray(record.env)) {
      return Object.values(record.env as Record<string, unknown>).some((value) => typeof value === "string" && value.trim().length > 0);
    }
  }
  return false;
}

/** Reads `<home>/pi/auth.json` synchronously for fast status/readiness checks; returns `{}` when absent or invalid. */
export function readPiAuth(home: string): Record<string, PiStoredCredential> {
  const file = path.join(home, "pi", "auth.json");
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PiStoredCredential> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (isStoredCredentialActive(entry)) out[id] = entry;
    }
    return out;
  } catch {
    return {};
  }
}
