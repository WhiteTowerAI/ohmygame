// The plugin index (index v3, built by WhiteTowerAI/ohmygame-plugins): a pointer at `plugins.url` names the index by
// its digest; the index lists every release of every public repository with the topic `ohmygame-plugin` that has an
// omg-plugin.json and passes the checks in check.ts, kept on its mirror and signed with the market's key over
// `ohmygame-plugin-release:1\n<id>\n<version>\n<sha256>`. Only signed releases are listed, and an archive, from the mirror
// or GitHub, installs only when its size and digest are the ones signed. The last index is kept for when the network
// is down. The old app's index (v2) shares the topic, mirror and key; each lists only the plugins its app reads.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { fetchWithRetry, readResponseBytes } from "../core/network.ts";
import { cachedFile, writeStoredAsync } from "../core/stored.ts";
import { newer } from "../update/module.ts";
import { AGENT_ID, APP_VERSION, httpsUrl, ICON_TYPES, MAX_ABOUT, MAX_AGENTS, MAX_ICON_BYTES, MAX_PAGES, MAX_TRIES, PAGE_PLACES, PLUGIN_NAME, type Secret, tooNew, type Words, words } from "./manifest.ts";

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
const keys = (): Record<string, string> => (process.env.OMG_PLUGINS_KEYS ? (JSON.parse(process.env.OMG_PLUGINS_KEYS) as Record<string, string>) : KEYS);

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
  version: string;
  repository: string;
  stars?: number;
  release: SignedRelease;
  github?: string;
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
export function signed(release: SignedRelease): boolean {
  const key = keys()[release.key];
  if (!key) return false;
  try {
    return verify(null, Buffer.from(`ohmygame-plugin-release:1\n${release.id}\n${release.version}\n${release.sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(release.signature, "base64"));
  } catch {
    return false;
  }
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
    if (!signed(release)) continue;
    const repoKey = version.repository.toLowerCase();
    let owners = repoPlugins.get(repoKey);
    if (!owners) repoPlugins.set(repoKey, (owners = new Set()));
    owners.add(plugin.id.toLowerCase());
    if (tooNew(plugin, appRelease)) continue;
    const kept = newest.get(plugin.id);
    if (kept && !newer(version.version, kept.version)) continue;
    const { about: rawAbout, homepage: rawHomepage, try: rawTry, pages: rawPages, templates: rawTemplates, skills: rawSkills, agents: rawAgents, ...base } = plugin;
    const about = words(rawAbout, MAX_ABOUT);
    const homepage = httpsUrl(rawHomepage);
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
  index: PluginIndex;
}

const keptFile = (home: string) => path.join(home, "plugins-index.json");

const readKeptFile = cachedFile((file): { kept: Kept; byId: Map<string, MarketPlugin> } | undefined => {
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as Kept;
    const byId = new Map((kept.index?.plugins ?? []).map((plugin) => [plugin.id.toLowerCase(), plugin]));
    return { kept, byId };
  } catch {
    return undefined;
  }
});

/** The index as last read, without the network; undefined when none was read from `url` for this OhMyGame. */
export function keptIndex(home: string, url: string, release: string | undefined): { index: PluginIndex; byId: Map<string, MarketPlugin>; from: string } | undefined {
  const entry = readKeptFile(keptFile(home));
  return entry && entry.kept.url === url && entry.kept.release === release ? { index: entry.kept.index, byId: entry.byId, from: entry.kept.from } : undefined;
}

/**
 * The index for this OhMyGame (`release`, as in tooNew): the kept one while it is fresh, else read again using ETag
 * and pointer digest short-circuits; when that fails, the kept one with `saved` set (`refresh` re-checks regardless).
 */
export async function readIndex(
  home: string,
  url: string,
  release: string | undefined,
  refresh = false,
  freshMs = DEFAULT_REFRESH_MINUTES * 60_000,
): Promise<{ index: PluginIndex; from: string; saved?: boolean; problem?: string }> {
  const entry = readKeptFile(keptFile(home));
  // Another OhMyGame's index lists what that one runs: read again, and offline there is none to fall back on.
  const kept = entry && entry.kept.url === url && entry.kept.release === release ? entry.kept : undefined;
  if (kept && !refresh && Date.now() - kept.at < freshMs) return { index: kept.index, from: kept.from };
  try {
    const pointerResult = await readPointer(url, kept?.etag);
    if (pointerResult.status === 304 && kept) {
      await writeStoredAsync(keptFile(home), { ...kept, at: Date.now() } satisfies Kept);
      return { index: kept.index, from: kept.from };
    }
    if (pointerResult.status === 304) throw new Error("the plugin index answered 304 without a cached copy");
    const pointer = JSON.parse(pointerResult.bytes.toString("utf8")) as { latest?: unknown; sha256?: unknown };
    if (typeof pointer.latest !== "string" || !pointer.latest.trim() || typeof pointer.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pointer.sha256))
      throw new Error("the plugin index's address doesn't name an index");
    const resolved = new URL(pointer.latest, url);
    if (resolved.origin !== new URL(url).origin) throw new Error("the plugin index's address points to another host");
    const from = resolved.href;
    if (kept && kept.sha256 === pointer.sha256 && kept.from === from) {
      await writeStoredAsync(keptFile(home), { ...kept, at: Date.now(), ...(pointerResult.etag ? { etag: pointerResult.etag } : {}) } satisfies Kept);
      return { index: kept.index, from: kept.from };
    }
    const bytes = await read(from, MAX_INDEX_BYTES);
    if (sha256(bytes) !== pointer.sha256) throw new Error("the plugin index isn't the one its address names");
    const index = trusted(JSON.parse(bytes.toString("utf8")), release);
    await withIcons(index, from, kept?.index);
    await writeStoredAsync(
      keptFile(home),
      { url, ...(release ? { release } : {}), at: Date.now(), from, ...(pointerResult.etag ? { etag: pointerResult.etag } : {}), sha256: pointer.sha256, index } satisfies Kept,
    );
    return { index, from };
  } catch (cause) {
    const problem = cause instanceof Error ? cause.message : String(cause);
    if (kept) return { index: kept.index, from: kept.from, saved: true, problem };
    throw new EngineError("unavailable", `The plugin index can't be reached: ${problem}`, { retryable: true });
  }
}

/**
 * Icons go into the index as data: URLs, read now, so pages show them without asking another host and offline:
 * only those beside the index, on its host, of a picture type and no larger than a plugin's own. An icon's name is its
 * digest, so one the kept index has isn't read again; one that can't be read is left out.
 */
async function withIcons(index: PluginIndex, from: string, kept: PluginIndex | undefined): Promise<void> {
  const known = new Map((kept?.plugins ?? []).flatMap((plugin) => (plugin.icon && plugin.iconFrom ? [[plugin.iconFrom, plugin.icon] as const] : [])));
  await Promise.all(
    index.plugins.map(async (plugin) => {
      const file = plugin.icon;
      delete plugin.icon;
      if (!file) return;
      const address = new URL(file, from);
      const type = ICON_TYPES[path.extname(address.pathname).toLowerCase()];
      if (address.origin !== new URL(from).origin || !type) return;
      const icon = known.get(address.href) ?? (await read(address.href, MAX_ICON_BYTES).then((bytes) => `data:${type};base64,${bytes.toString("base64")}`, () => undefined));
      if (icon) Object.assign(plugin, { icon, iconFrom: address.href });
    }),
  );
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
