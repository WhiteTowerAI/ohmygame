// The plugin index (index v3, built by WhiteTowerAI/ohmygame-plugins): a pointer at `plugins.url` names the index by
// its digest; the index lists every release of every public repository with the topic `ohmygame-plugin` that has an
// omg-plugin.json and passes the checks in check.ts, kept on its mirror and signed with the market's key over
// `ohmygame-plugin-release:1\n<id>\n<version>\n<sha256>`. Only signed releases are listed, and an archive, from the mirror
// or GitHub, installs only when its size and digest are the ones signed. The last index is kept for when the network
// is down. The old app's index (v2) shares the topic, mirror and key; each lists only the plugins its app reads.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { fetchWithRetry, readResponseBytes } from "../core/network.ts";
import { writeStoredAsync } from "../core/stored.ts";
import { newer } from "../update/module.ts";
import { MAX_PLUGIN_CATEGORIES } from "@omg/protocol";
import { AGENT_ID, APP_VERSION, CATEGORIES, httpsUrl, ICON_TYPES, MAX_ABOUT, MAX_AGENTS, MAX_ICON_BYTES, MAX_PAGES, MAX_TRIES, PACKAGED_BUNDLE, PAGE_PLACES, PLUGIN_NAME, type Secret, tooNew, type Words, words } from "./manifest.ts";

export const TOPIC = "ohmygame-plugin";
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_REFRESH_MINUTES = 5;
const MAX_INDEX_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const ARCHIVE_TIMEOUT_MS = 120_000;
const PLUGIN_ID = /^[A-Za-z0-9-]{1,39}\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Parses `plugins.refresh` minutes into milliseconds (`0` = manual only → `Infinity`). */
export function refreshIntervalMs(setting: string | undefined): number {
  if (setting === "0") return Number.POSITIVE_INFINITY;
  const parsed = setting !== undefined && /^\d+$/.test(setting) ? Number(setting) : DEFAULT_REFRESH_MINUTES;
  const minutes = parsed >= 1 && parsed <= 1440 ? parsed : DEFAULT_REFRESH_MINUTES;
  return minutes * 60_000;
}

/**
 * The market's keys (public, Ed25519): the OhMyGame plugin market's own, which signs the index
 * WhiteTowerAI/ohmygame-plugins builds (docs/plugins.md, Plugin index). `OMG_PLUGINS_KEYS`
 * (`{"<id>": "<base64 SPKI>"}`) replaces them, for tests.
 */
const KEYS: Record<string, string> = { "ohmygame-market-1": "MCowBQYDK2VwAyEA8sWKJq/mIHK7kKptXzPMAvUfM8sbx3pqo7s7zrCXU7s=" };
/**
 * Trusted market signing keys. Packaged bundles (`PACKAGED_BUNDLE === true`) ignore `OMG_PLUGINS_KEYS` so an
 * environment variable cannot replace OhMyGame's trust root in production.
 */
export const trustedMarketKeys = (_appRelease?: string, allowOverride = !PACKAGED_BUNDLE): Record<string, string> =>
  allowOverride && process.env.OMG_PLUGINS_KEYS ? (JSON.parse(process.env.OMG_PLUGINS_KEYS) as Record<string, string>) : KEYS;
const keys = trustedMarketKeys;

export interface SignedRelease {
  id: string;
  version: string;
  /** The mirror's copy. */
  url: string;
  size: number;
  sha256: string;
  key: string;
  signature: string;
}

/** What the index job read from a release's omg-plugin.json, for Discover and the install preview. */
export interface IndexedPlugin {
  /** `<owner>/<name>`. */
  id: string;
  name: string;
  displayName?: Words;
  description: Words;
  about?: Words;
  homepage?: string;
  categories?: string[];
  /** Its icon, beside the index: `assets/<sha256>.<ext>`; once read, a data: URL of it. */
  icon?: string;
  secrets?: Record<string, Secret>;
  uses?: string[];
  programs?: string[];
  pages?: { id: string; place: (typeof PAGE_PLACES)[number]; title?: Words }[];
  templates?: { name: string; title: Words }[];
  skills?: string[];
  agents?: string[];
  try?: Words[];
  code?: boolean;
  /** The oldest OhMyGame it runs on, from its manifest. */
  minAppVersion?: string;
}

export interface IndexedVersion {
  repository: string;
  tag: string;
  version: string;
  publishedAt?: string;
  plugin?: IndexedPlugin;
  release?: SignedRelease;
  /** The same archive on GitHub, a release asset. */
  github?: string;
  rejected?: string[];
}

/** One plugin as Discover lists it: its newest installable version. */
export interface MarketPlugin extends IndexedPlugin {
  /** Where its icon was read from. */
  iconFrom?: string;
  /** Content-addressed icon file under `<home>/cache/plugin-icons/` (keeps `plugins-index.json` free of inline base64). */
  iconCache?: string;
  version: string;
  repository: string;
  stars?: number;
  release: SignedRelease;
  github?: string;
}

export interface SignedPointerMeta {
  latest: string;
  sha256: string;
  snapshotVersion?: number;
  generatedAt?: string;
  expiresAt?: string;
  key?: string;
  signature?: string;
}

export interface PluginIndex {
  plugins: MarketPlugin[];
  featured: string[];
}

export const PLUGINS_INDEX = "https://plugins.ohmygame.ai/plugins/v3/index.json";

/** The index's address (`plugins.url`, OhMyGame's by default); undefined when it is `off`. */
export function indexUrl(setting: string | undefined): string | undefined {
  const url = setting ?? PLUGINS_INDEX;
  return url === "off" ? undefined : url;
}

async function read(url: string, maxBytes: number, timeoutMs = TIMEOUT_MS, retries = 2): Promise<Buffer> {
  const response = await fetchWithRetry(url, undefined, { timeoutMs, retries });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${response.status} from ${url}`);
  }
  const bytes = await readResponseBytes(response, maxBytes, url);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function readPointer(url: string, etag: string | undefined): Promise<{ status: 304 } | { status: 200; bytes: Buffer; etag?: string }> {
  const response = await fetchWithRetry(url, etag ? { headers: { "if-none-match": etag } } : undefined, { timeoutMs: TIMEOUT_MS });
  if (response.status === 304) {
    await response.body?.cancel().catch(() => {});
    return { status: 304 };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${response.status} from ${url}`);
  }
  const bytes = await readResponseBytes(response, 64 * 1024, url);
  const nextEtag = response.headers.get("etag") ?? undefined;
  return { status: 200, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...(nextEtag ? { etag: nextEtag } : {}) };
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A release whose signature checks with the market's key. */
export function signed(release: SignedRelease, appRelease?: string): boolean {
  const key = keys(appRelease)[release.key];
  if (!key) return false;
  try {
    return verify(null, Buffer.from(`ohmygame-plugin-release:1\n${release.id}\n${release.version}\n${release.sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(release.signature, "base64"));
  } catch {
    return false;
  }
}

/** Verifies an additive signed v3 index pointer (`ohmygame-plugin-index:1\n...`). */
export function verifyPointerSignature(pointer: SignedPointerMeta, appRelease?: string): boolean {
  if (!pointer.key || !pointer.signature || typeof pointer.snapshotVersion !== "number" || !pointer.generatedAt || !pointer.expiresAt) return false;
  const key = keys(appRelease)[pointer.key];
  if (!key) return false;
  try {
    const payload = `ohmygame-plugin-index:1\n${pointer.latest}\n${pointer.sha256}\n${pointer.snapshotVersion}\n${pointer.generatedAt}\n${pointer.expiresAt}`;
    return verify(null, Buffer.from(payload), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(pointer.signature, "base64"));
  } catch {
    return false;
  }
}

function isSnapshotExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return !Number.isFinite(parsed) || parsed <= now;
}

/** An https address, or one on this computer (a test's index). */
const https = (value: unknown) => {
  try {
    const url = new URL(String(value));
    return typeof value === "string" && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)));
  } catch {
    return false;
  }
};

/** The GitHub owner that publishes a publisher's plugins: OhMyGame's own (`ohmygame/…`) come from WhiteTowerAI. */
const publisherOwner = (publisher: string) => (publisher.toLowerCase() === "ohmygame" ? "whitetowerai" : publisher.toLowerCase());

/** The newest signed version of each plugin this OhMyGame (`release`, as in tooNew) runs, with what can't be trusted left out. */
function trusted(raw: unknown, appRelease: string | undefined): PluginIndex {
  const index = raw as { schemaVersion?: number; versions?: IndexedVersion[]; repositories?: Record<string, { stars?: number }>; featured?: unknown };
  if (!index || index.schemaVersion !== 3 || !Array.isArray(index.versions)) throw new Error("the plugin index isn't one OhMyGame reads");
  const newest = new Map<string, MarketPlugin>();
  // A repository's stars belong to a plugin only when no other signed plugin shares that repository.
  const repoPlugins = new Map<string, Set<string>>();
  for (const version of index.versions) {
    const { plugin, release } = version ?? {};
    if (!plugin || !release || version.rejected?.length || typeof plugin.id !== "string" || !PLUGIN_ID.test(plugin.id) || typeof version.version !== "string" || !version.version) continue;
    if (plugin.minAppVersion !== undefined && (typeof plugin.minAppVersion !== "string" || !APP_VERSION.test(plugin.minAppVersion))) continue;
    const [owner, name] = plugin.id.split("/") as [string, string];
    if (plugin.name !== name || typeof version.repository !== "string" || version.repository.split("/")[0]?.toLowerCase() !== publisherOwner(owner)) continue;
    if (release.id !== plugin.id || release.version !== version.version || !words(plugin.description, 500) || (plugin.displayName !== undefined && !words(plugin.displayName, 60))) continue;
    if (!(release.size > 0 && release.size <= MAX_ARCHIVE_BYTES) || !/^[0-9a-f]{64}$/.test(release.sha256) || !https(release.url)) continue;
    if (!signed(release, appRelease)) continue;
    const repoKey = version.repository.toLowerCase();
    let owners = repoPlugins.get(repoKey);
    if (!owners) repoPlugins.set(repoKey, (owners = new Set()));
    owners.add(plugin.id.toLowerCase());
    if (tooNew(plugin, appRelease)) continue;
    const kept = newest.get(plugin.id);
    if (kept && !newer(version.version, kept.version)) continue;
    const { about: rawAbout, homepage: rawHomepage, categories: rawCategories, try: rawTry, pages: rawPages, templates: rawTemplates, skills: rawSkills, agents: rawAgents, ...base } = plugin;
    const about = words(rawAbout, MAX_ABOUT);
    const homepage = httpsUrl(rawHomepage);
    const categories = Array.isArray(rawCategories)
      ? [...new Set(rawCategories.filter((each): each is string => typeof each === "string" && CATEGORIES.includes(each)))].slice(0, MAX_PLUGIN_CATEGORIES)
      : [];
    const tries = Array.isArray(rawTry) ? rawTry.slice(0, MAX_TRIES).map((each) => words(each, 200)).filter((each): each is Words => Boolean(each)) : [];
    const seenPages = new Set<string>();
    const pages = Array.isArray(rawPages)
      ? rawPages
          .flatMap((page) => {
            if (!page || typeof page !== "object" || typeof page.id !== "string" || !PLUGIN_NAME.test(page.id) || page.id.length > 40 || seenPages.has(page.id) || !PAGE_PLACES.includes(page.place)) return [];
            seenPages.add(page.id);
            const title = page.title === undefined ? undefined : words(page.title, 40);
            return [{ id: page.id, place: page.place, ...(title ? { title } : {}) }];
          })
          .slice(0, MAX_PAGES)
      : [];
    const templates = Array.isArray(rawTemplates)
      ? rawTemplates
          .flatMap((template) => {
            if (!template || typeof template !== "object" || typeof template.name !== "string" || !template.name.trim()) return [];
            const title = words(template.title, 60);
            return title ? [{ name: template.name.trim(), title }] : [];
          })
          .slice(0, 20)
      : [];
    const skills = Array.isArray(rawSkills)
      ? [...new Set(rawSkills.filter((skill): skill is string => typeof skill === "string").map((skill) => skill.trim()).filter((skill) => Boolean(skill) && skill.length <= 64))].slice(0, 20)
      : [];
    const agents = Array.isArray(rawAgents)
      ? [...new Set(rawAgents.filter((agent): agent is string => typeof agent === "string").map((agent) => agent.trim()).filter((agent) => AGENT_ID.test(agent)))].slice(0, MAX_AGENTS)
      : [];
    newest.set(plugin.id, {
      ...base,
      ...(about ? { about } : {}),
      ...(homepage ? { homepage } : {}),
      ...(categories.length ? { categories } : {}),
      ...(tries.length ? { try: tries } : {}),
      ...(pages.length ? { pages } : {}),
      ...(templates.length ? { templates } : {}),
      ...(skills.length ? { skills } : {}),
      ...(agents.length ? { agents } : {}),
      version: version.version,
      repository: version.repository,
      release,
      ...(https(version.github) ? { github: version.github } : {}),
    });
  }
  const featured = Array.isArray(index.featured) ? index.featured.filter((id): id is string => typeof id === "string" && newest.has(id)) : [];
  const plugins = [...newest.values()]
    .map((plugin) => {
      const stars = index.repositories?.[plugin.repository]?.stars;
      return typeof stars === "number" && Number.isFinite(stars) && stars >= 0 && repoPlugins.get(plugin.repository.toLowerCase())?.size === 1
        ? { ...plugin, stars }
        : plugin;
    })
    .sort((a, b) => (b.stars ?? 0) - (a.stars ?? 0) || a.id.localeCompare(b.id));
  return { plugins, featured };
}

interface Kept {
  url: string;
  /** The OhMyGame it was read for: another one reads it again, as it lists what that one runs. */
  release?: string;
  at: number;
  from: string;
  etag?: string;
  sha256?: string;
  /** Highest accepted signed pointer `snapshotVersion` (monotonic anti-rollback watermark). */
  snapshotVersion?: number;
  /** Expiry timestamp of the accepted signed pointer snapshot. */
  expiresAt?: string;
  index: PluginIndex;
}

const keptFile = (home: string) => path.join(home, "plugins-index.json");
const iconCacheDir = (home: string) => path.join(home, "cache", "plugin-icons");
const keptMemory = new Map<string, { stamp: string; kept: Kept }>();
const ICON_CONCURRENCY = 8;
/** Serializes cache-mutating index refreshes per `plugins-index.json` path so delayed 304/older responses never regress newer snapshots. */
const refreshLocks = new Map<string, Promise<unknown>>();
function withRefreshLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = refreshLocks.get(key) ?? Promise.resolve();
  const next = prev.then(work);
  const tracked = next.then(
    () => {},
    () => {},
  ).finally(() => {
    if (refreshLocks.get(key) === tracked) refreshLocks.delete(key);
  });
  refreshLocks.set(key, tracked);
  return next;
}

function readKeptRaw(home: string): Kept | undefined {
  const file = keptFile(home);
  let stamp = "";
  try {
    const info = statSync(file);
    stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
  } catch {
    keptMemory.delete(file);
    return undefined;
  }
  const cached = keptMemory.get(file);
  if (cached?.stamp === stamp) return cached.kept;
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as Kept;
    keptMemory.set(file, { stamp, kept });
    return kept;
  } catch {
    keptMemory.delete(file);
    return undefined;
  }
}

/** The index as last read, without the network (mtime-cached in memory); undefined when none was read from `url` for this OhMyGame. */
export function keptIndex(home: string, url: string, release: string | undefined): { index: PluginIndex; from: string; expired?: boolean } | undefined {
  const kept = readKeptRaw(home);
  if (!kept || kept.url !== url || kept.release !== release) return undefined;
  return { index: kept.index, from: kept.from, ...(isSnapshotExpired(kept.expiresAt) ? { expired: true } : {}) };
}

/** Hydrates cached icon files from `<home>/cache/plugin-icons/` into `data:` URLs for `plugin_market` responses. */
export async function hydrateIndexIcons(home: string, index: PluginIndex): Promise<PluginIndex> {
  const dir = iconCacheDir(home);
  const plugins = await Promise.all(
    index.plugins.map(async (plugin) => {
      if (plugin.icon) return plugin;
      if (!plugin.iconCache || !/^[0-9a-f]{64}\.(?:svg|png|webp)$/i.test(plugin.iconCache)) return plugin;
      const ext = path.extname(plugin.iconCache).toLowerCase();
      const mime = ICON_TYPES[ext];
      if (!mime) return plugin;
      const bytes = await readFile(path.join(dir, plugin.iconCache)).catch(() => undefined);
      if (!bytes || bytes.length > MAX_ICON_BYTES) return plugin;
      return { ...plugin, icon: `data:${mime};base64,${bytes.toString("base64")}` };
    }),
  );
  return { ...index, plugins };
}

/**
 * The index for this OhMyGame (`release`, as in tooNew): the kept one while it is fresh (and unexpired), else read
 * again using ETag and pointer digest short-circuits; verifies additive signed pointer snapshots against rollback and
 * expiration; when offline or expired, falls back to the kept copy with `saved` set (`refresh` re-checks regardless).
 */
export async function readIndex(
  home: string,
  url: string,
  release: string | undefined,
  refresh = false,
  freshMs = DEFAULT_REFRESH_MINUTES * 60_000,
): Promise<{ index: PluginIndex; from: string; saved?: boolean; problem?: string }> {
  const file = keptFile(home);
  const currentKept = () => {
    const raw = readKeptRaw(home);
    return raw && raw.url === url && raw.release === release ? raw : undefined;
  };
  /** Monotonic snapshot watermark bound to `url` across app version changes so upgrades/downgrades never permit rollback. */
  const currentWatermark = () => {
    const raw = readKeptRaw(home);
    return raw && raw.url === url ? raw.snapshotVersion : undefined;
  };
  const initial = currentKept();
  if (initial && !refresh && !isSnapshotExpired(initial.expiresAt) && Date.now() - initial.at < freshMs) {
    return { index: initial.index, from: initial.from };
  }
  return withRefreshLock(file, async () => {
    const kept = currentKept();
    const expiredCache = isSnapshotExpired(kept?.expiresAt);
    if (kept && !refresh && !expiredCache && Date.now() - kept.at < freshMs) {
      return { index: kept.index, from: kept.from };
    }
    try {
      const pointerResult = await readPointer(url, kept?.etag);
      const latestKept = currentKept() ?? kept;
      const watermark = currentWatermark() ?? latestKept?.snapshotVersion;
      if (pointerResult.status === 304 && latestKept) {
        if (isSnapshotExpired(latestKept.expiresAt)) throw new Error("the plugin index snapshot has expired");
        await retryMissingIcons(home, latestKept.index);
        const updated: Kept = { ...latestKept, at: Date.now() };
        await writeStoredAsync(file, updated);
        keptMemory.delete(file);
        return { index: latestKept.index, from: latestKept.from };
      }
      if (pointerResult.status === 304) throw new Error("the plugin index answered 304 without a cached copy");
      const pointer = JSON.parse(pointerResult.bytes.toString("utf8")) as {
        latest?: unknown;
        sha256?: unknown;
        snapshotVersion?: unknown;
        generatedAt?: unknown;
        expiresAt?: unknown;
        key?: unknown;
        signature?: unknown;
      };
      if (typeof pointer.latest !== "string" || !pointer.latest.trim() || typeof pointer.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pointer.sha256))
        throw new Error("the plugin index's address doesn't name an index");
      const hasSignedSnapshot =
        pointer.signature !== undefined ||
        pointer.key !== undefined ||
        pointer.snapshotVersion !== undefined ||
        pointer.expiresAt !== undefined;
      let snapshotVersion: number | undefined;
      let expiresAt: string | undefined;
      if (hasSignedSnapshot) {
        if (
          typeof pointer.snapshotVersion !== "number" ||
          !Number.isInteger(pointer.snapshotVersion) ||
          pointer.snapshotVersion < 1 ||
          typeof pointer.generatedAt !== "string" ||
          typeof pointer.expiresAt !== "string" ||
          typeof pointer.key !== "string" ||
          typeof pointer.signature !== "string"
        ) {
          throw new Error("the plugin index snapshot metadata is malformed");
        }
        const meta: SignedPointerMeta = {
          latest: pointer.latest,
          sha256: pointer.sha256,
          snapshotVersion: pointer.snapshotVersion,
          generatedAt: pointer.generatedAt,
          expiresAt: pointer.expiresAt,
          key: pointer.key,
          signature: pointer.signature,
        };
        if (!verifyPointerSignature(meta, release)) throw new Error("the plugin index snapshot signature is invalid");
        if (isSnapshotExpired(pointer.expiresAt)) throw new Error("the plugin index snapshot has expired");
        if (watermark !== undefined && pointer.snapshotVersion < watermark) {
          throw new Error(`the plugin index snapshot rolled back (${pointer.snapshotVersion} < ${watermark})`);
        }
        snapshotVersion = pointer.snapshotVersion;
        expiresAt = pointer.expiresAt;
      } else if (watermark !== undefined) {
        throw new Error("the plugin index dropped its signed snapshot metadata");
      }
      const resolved = new URL(pointer.latest, url);
      if (resolved.origin !== new URL(url).origin) throw new Error("the plugin index's address points to another host");
      const from = resolved.href;
      if (latestKept && latestKept.sha256 === pointer.sha256 && latestKept.from === from) {
        await retryMissingIcons(home, latestKept.index);
        const updated: Kept = {
          ...latestKept,
          at: Date.now(),
          ...(pointerResult.etag ? { etag: pointerResult.etag } : {}),
          ...(snapshotVersion !== undefined ? { snapshotVersion } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
        await writeStoredAsync(file, updated);
        keptMemory.delete(file);
        return { index: latestKept.index, from: latestKept.from };
      }
      const bytes = await read(from, MAX_INDEX_BYTES);
      if (sha256(bytes) !== pointer.sha256) throw new Error("the plugin index isn't the one its address names");
      const index = trusted(JSON.parse(bytes.toString("utf8")), release);
      await withIcons(home, index, from, latestKept?.index);
      const nextKept: Kept = {
        url,
        ...(release ? { release } : {}),
        at: Date.now(),
        from,
        ...(pointerResult.etag ? { etag: pointerResult.etag } : {}),
        sha256: pointer.sha256,
        ...(snapshotVersion !== undefined ? { snapshotVersion } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        index,
      };
      await writeStoredAsync(file, nextKept);
      keptMemory.delete(file);
      return { index, from };
    } catch (cause) {
      const problem = cause instanceof Error ? cause.message : String(cause);
      const fallback = currentKept() ?? kept;
      if (fallback) return { index: fallback.index, from: fallback.from, saved: true, problem };
      throw new EngineError("unavailable", `The plugin index can't be reached: ${problem}`, { retryable: true });
    }
  });
}

/** Retries fetching icons whose previous download failed or whose cached file disappeared on disk. */
async function retryMissingIcons(home: string, index: PluginIndex): Promise<boolean> {
  const dir = iconCacheDir(home);
  const missing = index.plugins.filter((plugin) => plugin.iconFrom && (!plugin.iconCache || !existsSync(path.join(dir, plugin.iconCache))));
  if (!missing.length) return false;
  let updated = false;
  const queue = missing.slice();
  const worker = async () => {
    while (queue.length) {
      const plugin = queue.shift();
      if (!plugin?.iconFrom) return;
      let address: URL;
      try {
        address = new URL(plugin.iconFrom);
      } catch {
        continue;
      }
      const ext = path.extname(address.pathname).toLowerCase();
      if (!ICON_TYPES[ext]) continue;
      const bytes = await read(address.href, MAX_ICON_BYTES).catch(() => undefined);
      if (!bytes) continue;
      const cacheName = `${sha256(bytes)}${ext}`;
      try {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        const target = path.join(dir, cacheName);
        if (!existsSync(target)) {
          await mkdir(dir, { recursive: true });
          await writeFile(target, bytes);
        }
        plugin.iconCache = cacheName;
        updated = true;
      } catch {
        // Ignore transient cache write failure.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ICON_CONCURRENCY, missing.length) }, () => worker()));
  return updated;
}

/**
 * Fetches Discover icons from the index's own origin with bounded concurrency and stores them as content-addressed
 * files under `<home>/cache/plugin-icons/<sha256>.<ext>`, keeping `plugins-index.json` small and fast to parse.
 */
async function withIcons(home: string, index: PluginIndex, from: string, kept: PluginIndex | undefined): Promise<void> {
  const dir = iconCacheDir(home);
  const knownCache = new Map(
    (kept?.plugins ?? []).flatMap((plugin) => (plugin.iconCache && plugin.iconFrom ? [[plugin.iconFrom, plugin.iconCache] as const] : [])),
  );
  const queue = index.plugins.slice();
  const worker = async () => {
    while (queue.length) {
      const plugin = queue.shift();
      if (!plugin) return;
      const file = plugin.icon;
      delete plugin.icon;
      delete plugin.iconCache;
      if (!file) continue;
      let address: URL;
      try {
        address = new URL(file, from);
      } catch {
        continue;
      }
      const ext = path.extname(address.pathname).toLowerCase();
      const type = ICON_TYPES[ext];
      if (address.origin !== new URL(from).origin || !type) continue;
      // Preserve iconFrom even if this fetch fails so subsequent refreshes can retry missing icons.
      plugin.iconFrom = address.href;
      const existingName = knownCache.get(address.href);
      if (existingName && existsSync(path.join(dir, existingName))) {
        plugin.iconCache = existingName;
        continue;
      }
      const bytes = await read(address.href, MAX_ICON_BYTES).catch(() => undefined);
      if (!bytes) continue;
      const cacheName = `${sha256(bytes)}${ext}`;
      try {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        const target = path.join(dir, cacheName);
        if (!existsSync(target)) {
          await mkdir(dir, { recursive: true });
          await writeFile(target, bytes);
        }
        plugin.iconCache = cacheName;
      } catch {
        // Skip icon caching failure rather than aborting index load.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ICON_CONCURRENCY, queue.length) }, () => worker()));
}

/** Time zones of mainland China, where the mirror comes first, as OhMyGame's `auto` does. */
const CHINA = new Set(["Asia/Shanghai", "Asia/Urumqi", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Kashgar", "PRC"]);

/** Where to download from first: `plugins.download` is auto (by time zone), mirror or github. */
export function downloadOrder(plugin: MarketPlugin, setting: string | undefined, zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string[] {
  const mirrorFirst = setting === "mirror" || (setting !== "github" && CHINA.has(zone));
  const both = mirrorFirst ? [plugin.release.url, plugin.github] : [plugin.github, plugin.release.url];
  return both.filter((url): url is string => Boolean(url));
}

/** A plugin's archive as the market signed it, from the first place that has it. */
export async function downloadPlugin(plugin: MarketPlugin, setting: string | undefined): Promise<Buffer> {
  const problems: string[] = [];
  const urls = downloadOrder(plugin, setting);
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]!;
    // When another mirror/source is available, fail over immediately; retry transient errors on the final source.
    const retries = i === urls.length - 1 ? 2 : 0;
    try {
      const bytes = await read(url, MAX_ARCHIVE_BYTES, ARCHIVE_TIMEOUT_MS, retries);
      if (bytes.length !== plugin.release.size || sha256(bytes) !== plugin.release.sha256) throw new Error("it isn't the archive the market signed");
      return bytes;
    } catch (cause) {
      problems.push(`${new URL(url).host}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  throw new EngineError("unavailable", `${plugin.id} ${plugin.version} couldn't be downloaded (${problems.join("; ")})`, { retryable: true });
}
