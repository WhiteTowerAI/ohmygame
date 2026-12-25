// The Skills market OhMyGame reads (WhiteTowerAI/ohmygame-skills): a pointer at
// `skills.url` names index v2 by its digest; the index lists categories, publishers, collections and Skills. Each
// Skill is one zip (`<name>/…`), signed with the market's own key over `ohmygame-skill-release:2\n<id>\n<version>\n
// <sha256>`. The index itself isn't signed, so only Skills whose signature checks are listed, and archives come only
// from the index's own host, without following redirects. The last index is kept for when the network is down.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { fetchErrorReason, fetchWithRetry, readResponseBytes, ResponseTooLargeError, RETRYABLE_HTTP_STATUS } from "../core/network.ts";
import { cachedFile, writeStoredAsync } from "../core/stored.ts";
import { LOCALE_TAG, MAX_DISPLAY_NAME, MAX_SUMMARY, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";

export const SKILLS_INDEX = "https://skills.ohmygame.ai/skills/v2/index.json";
export const MAX_SKILL_BYTES = 50 * 1024 * 1024;
const MAX_INDEX_BYTES = 20 * 1024 * 1024;
const MAX_README_BYTES = 256 * 1024;
const MAX_README_URL = 512;
const MAX_README_CACHE = 200;
/** Read again after this long; until then the kept one serves (revalidated via ETag/digest). */
const FRESH_MS = 5 * 60_000;
const TIMEOUT_MS = 15_000;
const ARCHIVE_TIMEOUT_MS = 120_000;

/** The market's key (public, Ed25519). `OMG_SKILLS_KEYS` (`{"<id>": "<base64 SPKI>"}`) replaces it, for tests. */
const KEYS: Record<string, string> = { "ohmygame-skills-1": "MCowBQYDK2VwAyEAUpEcRV7qtO5SMuLibqxMY/c/qpEzswqXmmk75EJhKDs=" };
const keys = (): Record<string, string> => (process.env.OMG_SKILLS_KEYS ? (JSON.parse(process.env.OMG_SKILLS_KEYS) as Record<string, string>) : KEYS);

export interface MarketRelease {
  id: string;
  version: string;
  url: string;
  size: number;
  sha256: string;
  key: string;
  signature: string;
}

export interface MarketSkill {
  /** `publisher/name`. */
  id: string;
  name: string;
  /** Optional localized title for UI (`name` stays the slug for installs and commands). */
  displayName?: Record<string, string>;
  publisher: string;
  repository?: string;
  description: string;
  /** Optional localized short summary for UI (`description` stays the canonical Skill description). */
  summary?: Record<string, string>;
  categories: string[];
  /** The collection it comes in, by id. */
  collection?: string;
  /** Skills it links to, installed with it. */
  links?: string[];
  /** Pictures and optional human-facing README, relative to the index's folder. */
  cover?: string;
  motion?: string;
  readme?: string;
  /** Optional localized README paths by locale tag (e.g. `zh-CN`), relative to the index's folder. */
  readmes?: Record<string, string>;
  scripts: boolean;
  size: number;
  release: MarketRelease;
}

export interface MarketIndex {
  categories: { id: string; name: Record<string, string> }[];
  publishers: Record<string, { avatar?: string }>;
  collections: {
    id: string;
    publisher: string;
    repository?: string;
    title: string;
    displayName?: Record<string, string>;
    description: string;
    summary?: Record<string, string>;
    cover?: string;
    readme?: string;
    readmes?: Record<string, string>;
    skills: string[];
  }[];
  skills: MarketSkill[];
}

/** The market's address; undefined when it is turned off (`skills.url` set to `off`). */
export function marketUrl(setting: string | undefined): string | undefined {
  const url = setting ?? SKILLS_INDEX;
  return url === "off" ? undefined : url;
}

async function read(url: string, maxBytes: number, redirect: "follow" | "error" = "follow", timeoutMs = TIMEOUT_MS): Promise<Buffer> {
  const response = await fetchWithRetry(url, { redirect }, { timeoutMs });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${response.status} from ${url}`);
  }
  const bytes = await readResponseBytes(response, maxBytes, url);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A release whose signature checks with the market's key. */
export function signed(release: MarketRelease): boolean {
  const key = keys()[release.key];
  if (!key) return false;
  try {
    return verify(null, Buffer.from(`ohmygame-skill-release:2\n${release.id}\n${release.version}\n${release.sha256}`), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(release.signature, "base64"));
  } catch {
    return false;
  }
}

/** Keeps only bounded locale → text entries from an untrusted market index object. */
function localeMap(raw: unknown, maxLength: number): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [locale, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!LOCALE_TAG.test(locale) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    out[locale] = trimmed.slice(0, maxLength);
    if (Object.keys(out).length >= 20) break;
  }
  return Object.keys(out).length ? out : undefined;
}

function withLocalized<T extends { displayName?: Record<string, string>; summary?: Record<string, string>; readme?: unknown; readmes?: Record<string, string> }>(item: T): T {
  const displayName = localeMap(item.displayName, MAX_DISPLAY_NAME);
  const summary = localeMap(item.summary, MAX_SUMMARY);
  const readme = typeof item.readme === "string" && item.readme.trim() ? item.readme.trim().slice(0, MAX_README_URL) : undefined;
  const readmes = localeMap(item.readmes, MAX_README_URL);
  const { displayName: _dn, summary: _sum, readme: _r, readmes: _rm, ...base } = item;
  return {
    ...base,
    ...(displayName ? { displayName } : {}),
    ...(summary ? { summary } : {}),
    ...(readme ? { readme } : {}),
    ...(readmes ? { readmes } : {}),
  } as T;
}

/** Resolves an index asset path strictly within the index's own HTTP(S) origin and directory prefix. */
export function resolveMarketAsset(file: unknown, indexFrom: string, allowedOrigin: string): string | undefined {
  if (typeof file !== "string") return undefined;
  const trimmed = file.trim();
  if (!trimmed || trimmed.length > MAX_README_URL) return undefined;
  try {
    const baseDir = new URL(".", indexFrom).pathname;
    const address = new URL(trimmed, indexFrom);
    if (address.protocol !== "https:" && address.protocol !== "http:") return undefined;
    if (address.origin !== allowedOrigin) return undefined;
    if (!address.pathname.startsWith(baseDir)) return undefined;
    return address.href;
  } catch {
    return undefined;
  }
}

/** Resolves a locale → asset-path map strictly within the index's own HTTP(S) origin and directory prefix. */
export function resolveMarketAssetMap(raw: unknown, indexFrom: string, allowedOrigin: string): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).flatMap(([locale, file]) => {
    const href = resolveMarketAsset(file, indexFrom, allowedOrigin);
    return href ? [[locale, href] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** The index without what can't be trusted: Skills whose signature, id or archive address doesn't check. */
function trusted(raw: unknown, url: string): MarketIndex {
  const index = raw as Partial<MarketIndex> & { schemaVersion?: number };
  if (!index || index.schemaVersion !== 2 || !Array.isArray(index.skills)) throw new Error("the market's index isn't one OhMyGame reads");
  const origin = new URL(url).origin;
  const skills = index.skills.filter((skill) => {
    const release = skill?.release;
    if (!release || typeof skill.name !== "string" || !SKILL_NAME.test(skill.name) || skill.name.length > SKILL_NAME_MAX) return false;
    if (skill.id !== `${skill.publisher}/${skill.name}` || release.id !== skill.id || typeof release.url !== "string") return false;
    if (!(release.size > 0 && release.size <= MAX_SKILL_BYTES) || !/^[0-9a-f]{64}$/.test(release.sha256)) return false;
    try {
      if (new URL(release.url).origin !== origin) return false;
    } catch {
      return false;
    }
    return signed(release);
  });
  const ids = new Set(skills.map((skill) => skill.id));
  return {
    categories: Array.isArray(index.categories) ? index.categories : [],
    publishers: index.publishers && typeof index.publishers === "object" ? index.publishers : {},
    collections: (Array.isArray(index.collections) ? index.collections : [])
      .map((collection) => ({ ...withLocalized(collection), skills: (collection.skills ?? []).filter((id) => ids.has(id)) }))
      .filter((collection) => collection.skills.length),
    skills: skills.map((skill) => ({
      ...withLocalized(skill),
      categories: Array.isArray(skill.categories) ? skill.categories : [],
      links: (skill.links ?? []).filter((id) => ids.has(id)),
    })),
  };
}

interface Kept {
  url: string;
  at: number;
  /** The index's own address, against which its pictures are read. */
  from: string;
  etag?: string;
  sha256?: string;
  index: MarketIndex;
}

const readKeptMarketFile = cachedFile((file): { kept: Kept; versions: Map<string, string> } | undefined => {
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as Kept;
    const versions = new Map((kept.index?.skills ?? []).map((each) => [each.id, each.release.version]));
    return { kept, versions };
  } catch {
    return undefined;
  }
});

/** The last cached market index for `url` without network I/O; undefined when absent or for another URL. */
export function cachedMarket(home: string, url: string | undefined): MarketIndex | undefined {
  if (!url) return undefined;
  const entry = readKeptMarketFile(path.join(home, "skills-market.json"));
  return entry?.kept.url === url ? entry.kept.index : undefined;
}

/** Map of market Skill id -> latest cached release version without re-parsing `skills-market.json`. */
export function cachedMarketVersions(home: string, url: string | undefined): Map<string, string> {
  if (!url) return new Map();
  const entry = readKeptMarketFile(path.join(home, "skills-market.json"));
  return entry?.kept.url === url ? entry.versions : new Map();
}

/**
 * The market's index: the kept one while it is fresh, else read again; when that fails, the kept one with `saved`
 * set (`refresh` reads again regardless).
 */
export async function readMarket(home: string, url: string, refresh = false): Promise<{ index: MarketIndex; from: string; saved?: boolean; problem?: string }> {
  const file = path.join(home, "skills-market.json");
  const entry = readKeptMarketFile(file);
  const kept = entry?.kept.url === url ? entry.kept : undefined;
  if (kept && !refresh && Date.now() - kept.at < FRESH_MS) return { index: kept.index, from: kept.from };
  try {
    const pointerResponse = await fetchWithRetry(url, kept?.etag ? { headers: { "if-none-match": kept.etag } } : undefined, { timeoutMs: TIMEOUT_MS });
    if (pointerResponse.status === 304) {
      await pointerResponse.body?.cancel().catch(() => {});
      if (kept) {
        await writeStoredAsync(file, { ...kept, at: Date.now() } satisfies Kept);
        return { index: kept.index, from: kept.from };
      }
      throw new Error("the market's index answered 304 without a cached copy");
    }
    if (!pointerResponse.ok) {
      await pointerResponse.body?.cancel().catch(() => {});
      throw new Error(`${pointerResponse.status} from ${url}`);
    }
    const rawPointer = await readResponseBytes(pointerResponse, 64 * 1024, url);
    const pointerBytes = Buffer.from(rawPointer.buffer, rawPointer.byteOffset, rawPointer.byteLength);
    const nextEtag = pointerResponse.headers.get("etag") ?? undefined;
    const pointer = JSON.parse(pointerBytes.toString("utf8")) as { latest?: unknown; sha256?: unknown };
    if (typeof pointer.latest !== "string" || !pointer.latest.trim() || typeof pointer.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(pointer.sha256))
      throw new Error("the market's address doesn't name an index");
    const resolved = new URL(pointer.latest, url);
    if (resolved.origin !== new URL(url).origin) throw new Error("the market's address points to another host");
    const from = resolved.href;
    if (kept && kept.sha256 === pointer.sha256 && kept.from === from) {
      await writeStoredAsync(file, { ...kept, at: Date.now(), ...(nextEtag ? { etag: nextEtag } : {}) } satisfies Kept);
      return { index: kept.index, from: kept.from };
    }
    const bytes = await read(from, MAX_INDEX_BYTES);
    if (sha256(bytes) !== pointer.sha256) throw new Error("the market's index isn't the one its address names");
    const index = trusted(JSON.parse(bytes.toString("utf8")), url);
    await writeStoredAsync(file, { url, at: Date.now(), from, ...(nextEtag ? { etag: nextEtag } : {}), sha256: pointer.sha256, index } satisfies Kept);
    return { index, from };
  } catch (cause) {
    const problem = cause instanceof Error ? cause.message : String(cause);
    if (kept) return { index: kept.index, from: kept.from, saved: true, problem };
    throw new EngineError("unavailable", `The Skills market can't be reached: ${problem}`, { retryable: true });
  }
}

/** A market Skill's archive, as its release signed it. */
export async function downloadSkill(skill: MarketSkill): Promise<Buffer> {
  let bytes: Buffer;
  try {
    bytes = await read(skill.release.url, MAX_SKILL_BYTES, "error", ARCHIVE_TIMEOUT_MS);
  } catch (cause) {
    throw new EngineError("unavailable", `${skill.id} couldn't be downloaded: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: true });
  }
  if (bytes.length !== skill.release.size || sha256(bytes) !== skill.release.sha256) throw new EngineError("invalid_input", `${skill.id} didn't download as the market signed it`);
  return bytes;
}

/** A Skill and every Skill it links to, and those they link to, from the index. */
export function withLinks(index: MarketIndex, ids: string[]): MarketSkill[] {
  const byId = new Map(index.skills.map((skill) => [skill.id, skill]));
  const wanted: MarketSkill[] = [];
  const queue = [...ids];
  const seen = new Set<string>();
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const skill = byId.get(next);
    if (!skill) throw new EngineError("not_found", `The Skills market has no ${next}`, { next: "omg skill market" });
    wanted.push(skill);
    queue.push(...(skill.links ?? []));
  }
  return wanted;
}

const readmeCache = new Map<string, string | null>();

function cacheReadme(address: string, text: string | null): void {
  if (readmeCache.has(address)) readmeCache.delete(address);
  readmeCache.set(address, text);
  if (readmeCache.size > MAX_README_CACHE) {
    const oldest = readmeCache.keys().next().value;
    if (oldest !== undefined) readmeCache.delete(oldest);
  }
}

/** Selects the best matching README path for `locale`, falling back to the default `readme` or `en`. */
export function pickMarketReadme(
  entry: { readme?: string; readmes?: Record<string, string> },
  locale?: string,
): { file: string; locale?: string } | undefined {
  const map = entry.readmes;
  if (map && locale) {
    const wanted = locale.trim();
    if (wanted) {
      const lower = wanted.toLowerCase();
      const entries = Object.entries(map);
      const exact = entries.find(([key]) => key.toLowerCase() === lower);
      if (exact) return { file: exact[1], locale: exact[0] };
      const base = lower.split("-")[0];
      if (base) {
        const neutral = entries.find(([key]) => key.toLowerCase() === base);
        if (neutral) return { file: neutral[1], locale: neutral[0] };
        const regional = entries.find(([key]) => key.toLowerCase().startsWith(`${base}-`));
        if (regional) return { file: regional[1], locale: regional[0] };
      }
    }
  }
  if (entry.readme) return { file: entry.readme };
  if (map) {
    const english = Object.entries(map).find(([key]) => key.toLowerCase() === "en");
    if (english) return { file: english[1], locale: english[0] };
    const first = Object.entries(map)[0];
    if (first) return { file: first[1], locale: first[0] };
  }
  return undefined;
}

/** Reads a same-origin market README through the engine (using its proxy and retries), caching immutable results. */
export async function readMarketReadme(address: string, allowedOrigin: string): Promise<string | undefined> {
  try {
    const parsed = new URL(address);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== allowedOrigin) return undefined;
  } catch {
    return undefined;
  }
  if (readmeCache.has(address)) return readmeCache.get(address) ?? undefined;
  let response: Response;
  try {
    response = await fetchWithRetry(address, { redirect: "error" }, { timeoutMs: TIMEOUT_MS });
  } catch (cause) {
    throw new EngineError("unavailable", `Couldn't read Skill README: ${fetchErrorReason(cause)}`, { retryable: true });
  }
  if (response.status >= 400 && response.status < 500 && !RETRYABLE_HTTP_STATUS.has(response.status)) {
    await response.body?.cancel().catch(() => {});
    cacheReadme(address, null);
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new EngineError("unavailable", `Couldn't read Skill README: ${response.status} from ${address}`, { retryable: true });
  }
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && mime !== "text/markdown" && mime !== "text/x-markdown" && mime !== "text/plain") {
    await response.body?.cancel().catch(() => {});
    cacheReadme(address, null);
    return undefined;
  }
  let raw: Uint8Array;
  try {
    raw = await readResponseBytes(response, MAX_README_BYTES, address);
  } catch (cause) {
    if (cause instanceof ResponseTooLargeError) {
      cacheReadme(address, null);
      return undefined;
    }
    throw new EngineError("unavailable", `Couldn't read Skill README: ${fetchErrorReason(cause)}`, { retryable: true });
  }
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes.includes(0)) {
    cacheReadme(address, null);
    return undefined;
  }
  const text = bytes.toString("utf8").trim();
  cacheReadme(address, text || null);
  return text || undefined;
}
