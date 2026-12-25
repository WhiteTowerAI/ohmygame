// Offline seed resolution and lockfile verification for OhMyGame's bundled plugins:
// - Packaged builds ship curated seeds in `lib/omg/engine/plugins/` with a `seeds.json` runtime whitelist and ignore
//   development overrides (`OMG_PLUGINS_DIR`).
// - Pre-cutover source checkouts resolve seeds from `plugins/` (excluding `market.json` entries outside
//   `SEEDED_PROVIDER_PLUGINS`) or from `plugins/seeds.lock.json` + `plugins/seeds/<sha256>.tar.gz` once official
//   plugin sources live in `WhiteTowerAI/ohmygame-plugins`.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PROVIDERS, SEEDED_PROVIDER_PLUGINS } from "../providers/specs.ts";
import { APP_VERSION, type Manifest, MANIFEST, MEDIA, type MediaKind, PACKAGED_BUNDLE, PLUGIN_NAME, readManifestSync, tooNew } from "./manifest.ts";
import { MAX_ARCHIVE_BYTES, signed, type SignedRelease } from "./market.ts";

/** A bundled seed's name: a word, never a path or owner/repo. */
export const BUNDLED_NAME = /^[a-z][a-z0-9-]*$/;

/** plugins/market.json: official plugins published to the v3 plugin index during pre-cutover transition. */
export const MARKET_LIST = "market.json";
/** plugins/seeds.lock.json: locked signed release archives committed alongside the app for reproducible offline packaging. */
export const SEEDS_LOCK = "seeds.lock.json";
/** Runtime whitelist written inside packaged `lib/omg/engine/plugins/seeds.json`. */
export const SEEDS_MANIFEST = "seeds.json";

/** Media kinds declared for an official provider plugin in `PROVIDERS`, when any. */
export function providerMediaKinds(name: string): MediaKind[] | undefined {
  const spec = PROVIDERS.find((provider) => provider.plugin?.name === name);
  const kinds = spec?.plugin?.kinds.filter((kind): kind is MediaKind => (MEDIA as readonly string[]).includes(kind));
  return kinds?.length ? kinds : undefined;
}

/** One locked signed official plugin release in `plugins/seeds.lock.json`. */
export interface LockedSeed {
  id: string;
  name: string;
  version: string;
  provides?: MediaKind[];
  url: string;
  github?: string;
  size: number;
  sha256: string;
  key: string;
  signature: string;
  minAppVersion?: string;
}

export interface SeedsLockFile {
  version: 1;
  seeds: LockedSeed[];
}

/** Lightweight runtime metadata written into packaged `<engine>/plugins/seeds.json`. */
export interface SeedRuntimeEntry {
  id: string;
  name: string;
  version: string;
  archiveSha256?: string;
  provides?: MediaKind[];
}

export interface SeedRuntimeManifest {
  version: 1;
  seeds: SeedRuntimeEntry[];
}

export interface BundledSeed {
  folder: string;
  manifest: Manifest;
  provides?: MediaKind[];
  archiveSha256?: string;
}

/**
 * Resolves the bundled seeds folder. Packaged bundles (`PACKAGED_BUNDLE === true`) strictly ignore `OMG_PLUGINS_DIR`
 * overrides so untrusted local directories cannot inject executables or claim official shared vendor keys.
 */
export function bundledFolder(_release?: string, allowOverride = !PACKAGED_BUNDLE): string | undefined {
  const folders =
    allowOverride && process.env.OMG_PLUGINS_DIR !== undefined
      ? [process.env.OMG_PLUGINS_DIR]
      : [path.join(import.meta.dirname, "plugins"), path.resolve(import.meta.dirname, "../../../../plugins")];
  return folders.find((folder) => folder && existsSync(folder));
}

/** The names in `root`'s market.json; none when it has none. */
export function marketPlugins(root: string): string[] {
  try {
    const names: unknown = JSON.parse(readFileSync(path.join(root, MARKET_LIST), "utf8"));
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Plugins in `root`'s market.json that are excluded from the bundled app package. Official media provider plugins stay
 * bundled as offline seeds even when listed in market.json for independent updates.
 */
export function excludedFromBundle(root: string): Set<string> {
  return new Set(marketPlugins(root).filter((name) => !SEEDED_PROVIDER_PLUGINS.has(name)));
}

const VALID_SHA256 = /^[0-9a-f]{64}$/;
const validProvides = (value: unknown): MediaKind[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const clean = value.filter((item): item is MediaKind => typeof item === "string" && (MEDIA as readonly string[]).includes(item));
  return clean.length ? [...new Set(clean)] : undefined;
};

/** Parses and validates `plugins/seeds.lock.json` if present in `root`. Returns undefined when the lockfile does not exist. */
export function readSeedsLock(root: string): SeedsLockFile | undefined {
  const file = path.join(root, SEEDS_LOCK);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (cause) {
    throw new Error(`${file} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const obj = raw as { version?: unknown; seeds?: unknown };
  if (!obj || obj.version !== 1 || !Array.isArray(obj.seeds)) {
    throw new Error(`${file} must be { "version": 1, "seeds": [...] }`);
  }
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const seeds: LockedSeed[] = [];
  for (const item of obj.seeds as Partial<LockedSeed>[]) {
    if (!item || typeof item !== "object") throw new Error(`${file}: each seed must be an object`);
    if (typeof item.name !== "string" || !PLUGIN_NAME.test(item.name)) throw new Error(`${file}: invalid seed name ${String(item.name)}`);
    if (item.id !== `ohmygame/${item.name}`) throw new Error(`${file}: seed ${item.name} must use official id ohmygame/${item.name} (got ${String(item.id)})`);
    if (seenNames.has(item.name) || seenIds.has(item.id)) throw new Error(`${file}: duplicate seed ${item.name}`);
    if (typeof item.version !== "string" || !item.version.trim()) throw new Error(`${file}: seed ${item.name} needs version`);
    if (typeof item.url !== "string" || !item.url.startsWith("https://")) throw new Error(`${file}: seed ${item.name} needs an https url`);
    if (item.github !== undefined && (typeof item.github !== "string" || !item.github.startsWith("https://"))) {
      throw new Error(`${file}: seed ${item.name} github url must be https`);
    }
    if (typeof item.size !== "number" || !(item.size > 0 && item.size <= MAX_ARCHIVE_BYTES)) throw new Error(`${file}: seed ${item.name} has invalid size`);
    if (typeof item.sha256 !== "string" || !VALID_SHA256.test(item.sha256)) throw new Error(`${file}: seed ${item.name} has invalid sha256`);
    if (typeof item.key !== "string" || !item.key || typeof item.signature !== "string" || !item.signature) {
      throw new Error(`${file}: seed ${item.name} needs key and signature`);
    }
    if (item.minAppVersion !== undefined && (typeof item.minAppVersion !== "string" || !APP_VERSION.test(item.minAppVersion))) {
      throw new Error(`${file}: seed ${item.name} has invalid minAppVersion`);
    }
    seenNames.add(item.name);
    seenIds.add(item.id);
    const provides = validProvides(item.provides);
    seeds.push({
      id: item.id,
      name: item.name,
      version: item.version,
      ...(provides ? { provides } : {}),
      url: item.url,
      ...(item.github ? { github: item.github } : {}),
      size: item.size,
      sha256: item.sha256,
      key: item.key,
      signature: item.signature,
      ...(item.minAppVersion ? { minAppVersion: item.minAppVersion } : {}),
    });
  }
  return { version: 1, seeds };
}

/** Verifies an immutable archive buffer against its `LockedSeed` entry (size, SHA-256, Ed25519 signature, and target app version). */
export function verifyLockedSeedArchive(seed: LockedSeed, bytes: Buffer, targetAppVersion?: string): void {
  if (bytes.length !== seed.size) {
    throw new Error(`Locked seed ${seed.id}@${seed.version}: expected ${seed.size} bytes, got ${bytes.length}`);
  }
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== seed.sha256) {
    throw new Error(`Locked seed ${seed.id}@${seed.version}: SHA-256 mismatch (expected ${seed.sha256}, got ${actualSha})`);
  }
  const release: SignedRelease = {
    id: seed.id,
    version: seed.version,
    url: seed.url,
    size: seed.size,
    sha256: seed.sha256,
    key: seed.key,
    signature: seed.signature,
  };
  if (!signed(release, targetAppVersion)) {
    throw new Error(`Locked seed ${seed.id}@${seed.version}: Ed25519 signature verification failed for key ${seed.key}`);
  }
  const incompatible = tooNew({ name: seed.name, minAppVersion: seed.minAppVersion }, targetAppVersion);
  if (incompatible) {
    throw new Error(`Locked seed ${seed.id}@${seed.version} is incompatible with target build: ${incompatible}`);
  }
}

/** Reads `<root>/seeds.json` runtime seed whitelist when present (packaged builds). */
export function readRuntimeSeedsManifest(root: string): SeedRuntimeManifest | undefined {
  const file = path.join(root, SEEDS_MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; seeds?: unknown };
    if (raw?.version !== 1 || !Array.isArray(raw.seeds)) return undefined;
    const seeds: SeedRuntimeEntry[] = [];
    for (const item of raw.seeds as Partial<SeedRuntimeEntry>[]) {
      if (!item || typeof item !== "object" || typeof item.name !== "string" || !BUNDLED_NAME.test(item.name) || typeof item.version !== "string") continue;
      const provides = validProvides(item.provides);
      seeds.push({
        id: typeof item.id === "string" ? item.id : `ohmygame/${item.name}`,
        name: item.name,
        version: item.version,
        ...(typeof item.archiveSha256 === "string" && VALID_SHA256.test(item.archiveSha256) ? { archiveSha256: item.archiveSha256 } : {}),
        ...(provides ? { provides } : {}),
      });
    }
    return { version: 1, seeds };
  } catch {
    return undefined;
  }
}

/** Default `provides` projection for a bundled seed from runtime manifest or built-in provider specs. */
function seedProvides(name: string, runtime?: SeedRuntimeEntry): MediaKind[] | undefined {
  return runtime?.provides?.length ? runtime.provides : providerMediaKinds(name);
}

/** Synchronously enumerates readable bundled seed plugins (respecting `seeds.json` whitelist when present). */
export function bundledPluginsSync(release?: string): BundledSeed[] {
  const root = bundledFolder(release);
  if (!root) return [];
  const runtimeManifest = readRuntimeSeedsManifest(root);
  if (runtimeManifest) {
    const found: BundledSeed[] = [];
    for (const entry of runtimeManifest.seeds.slice().sort((a, b) => a.name.localeCompare(b.name))) {
      const folder = path.join(root, entry.name);
      if (!existsSync(path.join(folder, MANIFEST))) continue;
      try {
        const manifest = readManifestSync(folder);
        if (manifest.name !== entry.name) continue;
        const provides = seedProvides(entry.name, entry);
        found.push({
          folder,
          manifest,
          ...(provides ? { provides } : {}),
          ...(entry.archiveSha256 ? { archiveSha256: entry.archiveSha256 } : {}),
        });
      } catch {
        // Skip unreadable seed directory.
      }
    }
    return found;
  }
  // Packaged builds must fail closed when `seeds.json` is missing or unreadable rather than scanning arbitrary folders.
  if (PACKAGED_BUNDLE) return [];
  const excluded = excludedFromBundle(root);
  const found: BundledSeed[] = [];
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  for (const name of names) {
    if (excluded.has(name) || !BUNDLED_NAME.test(name)) continue;
    const folder = path.join(root, name);
    if (!existsSync(path.join(folder, MANIFEST))) continue;
    try {
      const manifest = readManifestSync(folder);
      if (manifest.name !== name) continue;
      const provides = seedProvides(name);
      found.push({ folder, manifest, ...(provides ? { provides } : {}) });
    } catch {
      // Skip unreadable plugin directory.
    }
  }
  return found;
}
