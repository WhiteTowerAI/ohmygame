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
  getModels(providerId?: string): readonly { id: string; api: string; baseUrl?: string }[];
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
let builtinCache: Promise<readonly PiBuiltinProviderInfo[]> | undefined;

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

/**
 * Pi's built-in language providers (cached in memory, zero disk touches).
 * Excludes non-chat/internal providers listed in `PI_EXCLUDED_PROVIDERS`.
 */
export async function getPiBuiltinProviders(): Promise<readonly PiBuiltinProviderInfo[]> {
  if (!builtinCache) {
    builtinCache = (async () => {
      const mod = await loadPiBundle();
      if (!mod) return [];
      const runtime = await mod.ModelRuntime.create({
        credentials: EMPTY_CREDENTIALS,
        modelsPath: null,
        modelsStore: EMPTY_MODELS_STORE,
        refreshOnCreate: false,
      });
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
