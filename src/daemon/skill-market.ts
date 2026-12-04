import { createHash, createPublicKey, verify } from "node:crypto";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { MEDIA_FILE_TYPES, mediaFileInfo } from "../shared/media-files.js";
import { isMarketId, isSkillName, MARKET_ID_MAX_LENGTH, MARKET_ID_PATTERN, SKILL_ARCHIVE_MAX_BYTES, type MarketSkill, type SkillMarketListing } from "../shared/skills.js";
import { sniffImageType } from "./image-format.js";
import { indexImage, isIndexUrl, MarketSource, readLimited } from "./plugin-market.js";
import type { PluginReleaseKeys } from "./plugin-releases.js";

// The Skills market: index v2, built by WhiteTowerAI/ohmygame-skills from its
// own Skills and from the releases of other repositories with the
// `ohmygame-skill` topic. Skills there are known by `publisher/name`. Each is
// one archive, signed with the Skills market's own key over a message of its
// own, so a Skill's signature can't pass for a plugin's. The index lists, the
// signature vouches: an archive is installed only when the signature checks
// and the download matches its digest. See docs/skills.md.

/** The index the ohmygame-skills job publishes; `OHMYGAME_SKILL_INDEX_URL` replaces it, and an empty one turns the market off. */
export const SKILL_INDEX_URL = "https://skills.ohmygame.ai/skills/v2/index.json";

const REQUEST_TIMEOUT_MS = 15_000;
/** A Skill download is larger than an index, and may come over a slow line. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** Covers and moving previews: a cover may be as large as its Skill. */
const ASSET_MAX_BYTES = 20 * 1024 * 1024;
const ASSET_CACHE_LIMIT = 128;
/** Larger pictures are read again rather than kept. */
const ASSET_CACHE_MAX_BYTES = 1024 * 1024;

const NAME = "^[a-z0-9]+(?:-[a-z0-9]+)*$";
const ID = Type.String({ pattern: MARKET_ID_PATTERN, maxLength: MARKET_ID_MAX_LENGTH });
const REPOSITORY = Type.String({ pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$", maxLength: 200 });
const ASSET = Type.String({ maxLength: 500 });
export const SkillRelease = Type.Object({
  id: ID,
  version: Type.String({ pattern: "^[0-9a-f]{16}$" }),
  url: Type.String({ pattern: "^https://", maxLength: 2048 }),
  size: Type.Integer({ minimum: 1 }),
  sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  key: Type.String({ minLength: 1, maxLength: 64 }),
  signature: Type.String({ minLength: 1, maxLength: 200 }),
});
export type SkillRelease = Static<typeof SkillRelease>;
const IndexedSkill = Type.Object({
  id: ID,
  name: Type.String({ pattern: NAME, maxLength: 64 }),
  publisher: Type.String({ maxLength: 39 }),
  repository: Type.Optional(REPOSITORY),
  description: Type.String({ maxLength: 1024 }),
  categories: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 10 }),
  collection: Type.Optional(ID),
  projectTypes: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 20 })),
  links: Type.Optional(Type.Array(ID, { maxItems: 100 })),
  cover: Type.Optional(ASSET),
  motion: Type.Optional(ASSET),
  scripts: Type.Boolean(),
  size: Type.Integer({ minimum: 0 }),
  release: SkillRelease,
});
type IndexedSkill = Static<typeof IndexedSkill>;
const SkillIndex = Type.Object({
  schemaVersion: Type.Literal(2),
  categories: Type.Array(Type.Object({ id: Type.String({ maxLength: 64 }), name: Type.Record(Type.String(), Type.String({ maxLength: 200 })) }), { maxItems: 100 }),
  publishers: Type.Record(Type.String({ maxLength: 39 }), Type.Object({ avatar: Type.Optional(Type.String({ maxLength: 300 })) })),
  collections: Type.Array(Type.Object({
    id: ID,
    publisher: Type.String({ maxLength: 39 }),
    repository: Type.Optional(REPOSITORY),
    title: Type.String({ maxLength: 200 }),
    description: Type.String({ maxLength: 2000 }),
    cover: Type.Optional(ASSET),
    skills: Type.Array(ID, { maxItems: 500 }),
  }), { maxItems: 5000 }),
  skills: Type.Array(IndexedSkill, { maxItems: 20000 }),
});
type SkillIndex = Static<typeof SkillIndex>;

/** A GitHub avatar, at the one address GitHub serves them from, and the account's id in it. */
const GITHUB_AVATAR = /^https:\/\/avatars\.githubusercontent\.com\/u\/([0-9]{1,12})(?:\?v=[0-9]{1,4})?$/;
/** GitHub serves an avatar at 96 pixels in a few kilobytes. */
const AVATAR_MAX_BYTES = 256 * 1024;

export class SkillMarketError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
  }
}

/**
 * The Skills market's key (WhiteTowerAI/ohmygame-skills), kept apart from the
 * plugin market's so neither repository's key can sign for the other.
 */
export const SKILL_RELEASE_KEYS: PluginReleaseKeys = {
  "ohmygame-skills-1": { publicKey: "MCowBQYDK2VwAyEAUpEcRV7qtO5SMuLibqxMY/c/qpEzswqXmmk75EJhKDs=", publishers: "*" },
};

/** The bytes a Skill release's signature covers. */
export function skillReleaseMessage(release: Pick<SkillRelease, "id" | "version" | "sha256">): Buffer {
  return Buffer.from(`ohmygame-skill-release:2\n${release.id}\n${release.version}\n${release.sha256}`);
}

/** Checks a Skill's record with the market's key: one that signs for every publisher. */
export function verifySkillRelease(release: SkillRelease, keys: PluginReleaseKeys): boolean {
  const key = keys[release.key];
  if (!key || key.publishers !== "*") return false;
  try {
    return verify(null, skillReleaseMessage(release), createPublicKey({ key: Buffer.from(key.publicKey, "base64"), format: "der", type: "spki" }), Buffer.from(release.signature, "base64"));
  } catch {
    return false;
  }
}

/** A Skill downloaded from the market and checked, to install. */
export interface MarketDownload {
  id: string;
  /** Its folder. */
  name: string;
  version: string;
  archive: Buffer;
}

export interface SkillMarketOptions {
  /** `index.json`; without one there is no market. */
  url?: string | undefined;
  /** Keeps the last index, for when the network is down. */
  directory: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Replaces the market's key, for tests. */
  keys?: PluginReleaseKeys;
}

export class SkillMarket {
  readonly #source: MarketSource<SkillIndex> | undefined;
  readonly #fetch: typeof fetch;
  readonly #keys: PluginReleaseKeys;
  readonly #assets = new Map<string, Promise<{ bytes: Buffer; contentType: string }>>();

  constructor(options: SkillMarketOptions) {
    this.#fetch = options.fetch ?? ((...request) => fetch(...request));
    this.#keys = options.keys ?? SKILL_RELEASE_KEYS;
    const now = options.now ?? Date.now;
    this.#source = options.url && isIndexUrl(options.url)
      // Saved by address, so a different market never shows or installs this one's Skills.
      ? new MarketSource<SkillIndex>(options.url, path.join(options.directory, `market-index-${sha256(options.url).slice(0, 16)}.json`),
        { read: (url, maxBytes) => this.#read(url, maxBytes, REQUEST_TIMEOUT_MS), now }, undefined, (value): value is SkillIndex => Check(SkillIndex, value))
      : undefined;
  }

  /** What Discover shows, in `locale`: the Skills whose signature checks. */
  async listing(locale: string | undefined): Promise<SkillMarketListing> {
    if (!this.#source) return { status: "off", categories: [], collections: [], skills: [] };
    const index = await this.#source.current();
    if (!index) return { status: "unavailable", categories: [], collections: [], skills: [] };
    const language = locale === "zh-CN" ? "zh-CN" : "en";
    const avatar = (publisher: string) => {
      const id = avatarId(index, publisher);
      return id ? { avatar: id } : {};
    };
    // A collection's Skill without a cover of its own shows the collection's.
    const covers = new Map(index.collections.flatMap((collection) => collection.cover ? [[collection.id, collection.cover] as const] : []));
    const cover = (file: string | undefined) => (file && this.#assetUrl(file) ? { cover: file } : {});
    const skills = this.#installable(index).map((skill): MarketSkill => ({
      id: skill.id,
      name: skill.name,
      publisher: skill.publisher,
      ...(skill.repository ? { repository: skill.repository } : {}),
      ...avatar(skill.publisher),
      description: skill.description,
      categories: skill.categories,
      ...(skill.collection ? { collection: skill.collection } : {}),
      ...(skill.projectTypes ? { projectTypes: skill.projectTypes } : {}),
      ...(skill.links?.length ? { links: skill.links } : {}),
      ...(cover(skill.cover ?? (skill.collection ? covers.get(skill.collection) : undefined))),
      ...(skill.motion && this.#assetUrl(skill.motion) ? { motion: skill.motion } : {}),
      scripts: skill.scripts,
      size: skill.size,
      version: skill.release.version,
    }));
    const listed = new Set(skills.map(({ id }) => id));
    return {
      status: "ok",
      ...(this.#source.stale ? { stale: true as const } : {}),
      categories: index.categories.map(({ id, name }) => ({ id, name: name[language] ?? name.en ?? id })),
      collections: index.collections.flatMap((collection) => {
        const inside = collection.skills.filter((id) => listed.has(id));
        return inside.length && isMarketId(collection.id) && collection.id.startsWith(`${collection.publisher}/`) ? [{
          id: collection.id,
          publisher: collection.publisher,
          ...(collection.repository ? { repository: collection.repository } : {}),
          ...avatar(collection.publisher),
          title: collection.title,
          description: collection.description,
          ...(collection.cover && this.#assetUrl(collection.cover) ? { cover: collection.cover } : {}),
          skills: inside,
        }] : [];
      }),
      skills,
    };
  }

  /** The newest version of each Skill the market lists, by id. */
  async versions(): Promise<Map<string, string>> {
    const index = await this.#source?.current();
    return new Map(index ? this.#installable(index).map((skill) => [skill.id, skill.release.version]) : []);
  }

  /**
   * A cover or moving preview the index lists, from the index's own host: its
   * name is its digest, which the download must match.
   */
  async asset(file: string): Promise<{ bytes: Buffer; contentType: string } | undefined> {
    const index = await this.#source?.current();
    const url = index && this.#assetUrl(file);
    if (!url) return undefined;
    // Only for what Discover shows: a Skill whose signature checks, and a collection of them.
    const installable = this.#installable(index);
    const ids = new Set(installable.map(({ id }) => id));
    const listed = installable.some((skill) => skill.cover === file || skill.motion === file)
      || index.collections.some((collection) => collection.cover === file && collection.skills.some((id) => ids.has(id)));
    const digest = /(?:^|\/)([0-9a-f]{64})\.[a-z0-9]+$/.exec(file)?.[1];
    const type = mediaFileInfo(file);
    if (!listed || !digest || !type || (type.mediaType !== "image" && type.mediaType !== "video")) return undefined;
    let read = this.#assets.get(file);
    if (!read) {
      read = this.#read(url, ASSET_MAX_BYTES, REQUEST_TIMEOUT_MS, "error").then((bytes) => {
        if (sha256(bytes) !== digest) throw new Error("The picture doesn't match its name");
        if (bytes.length > ASSET_CACHE_MAX_BYTES) this.#assets.delete(file);
        return { bytes, contentType: type.contentType };
      });
      this.#assets.set(file, read);
      // A failed read is tried again next time.
      read.catch(() => this.#assets.delete(file));
      if (this.#assets.size > ASSET_CACHE_LIMIT) this.#assets.delete(this.#assets.keys().next().value!);
    }
    return read;
  }

  /**
   * A publisher's GitHub avatar, by GitHub's id for them: only one the index
   * lists, from GitHub's avatar host and nowhere it redirects to.
   */
  async avatar(id: string): Promise<{ bytes: Buffer; contentType: string } | undefined> {
    const index = await this.#source?.current();
    if (!index || !Object.keys(index.publishers).some((publisher) => avatarId(index, publisher) === id)) return undefined;
    const key = `avatar:${id}`;
    let read = this.#assets.get(key);
    if (!read) {
      read = this.#read(`https://avatars.githubusercontent.com/u/${id}?s=96`, AVATAR_MAX_BYTES, REQUEST_TIMEOUT_MS, "error").then((bytes) => {
        const contentType = sniffImageType(bytes);
        if (!contentType) throw new Error("The avatar isn't a PNG, JPEG or WebP");
        return { bytes, contentType };
      });
      this.#assets.set(key, read);
      // A failed read is tried again next time.
      read.catch(() => this.#assets.delete(key));
      if (this.#assets.size > ASSET_CACHE_LIMIT) this.#assets.delete(this.#assets.keys().next().value!);
    }
    return read;
  }

  /**
   * Downloads Skills and the Skills they link to, but for linked ones whose
   * ids `skip` holds, each checked against its signed digest. Fails
   * as a whole.
   */
  async download(ids: readonly string[], options: { skip?: ReadonlySet<string>; alone?: boolean } = {}): Promise<MarketDownload[]> {
    if (!this.#source) throw new SkillMarketError("The Skills market is off.", 409);
    const index = await this.#source.current();
    if (!index) throw new SkillMarketError("The Skills market can't be reached right now.", 503);
    const installable = new Map(this.#installable(index).map((skill) => [skill.id, skill]));
    const missing = ids.find((id) => !installable.has(id));
    if (missing) throw new SkillMarketError(`The Skills market has no Skill ${missing}.`, 404);
    // The Skill, then every Skill it links to, and those they link to; through one
    // that's there already too, as what it links to may not be.
    const wanted: IndexedSkill[] = [];
    const seen = new Set<string>();
    const queue = [...ids];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.has(next)) continue;
      seen.add(next);
      const skill = installable.get(next);
      if (!skill) throw new SkillMarketError(`${ids.join(", ")} needs ${next}, which the Skills market doesn't offer right now.`, 502);
      if (ids.includes(next) || !options.skip?.has(skill.id)) wanted.push(skill);
      if (!options.alone) queue.push(...(skill.links ?? []));
    }
    return Promise.all(wanted.map(async (skill) => {
      const { release } = skill;
      let archive: Buffer;
      try {
        // From the market's own host only, without following it elsewhere.
        archive = await this.#read(release.url, release.size, DOWNLOAD_TIMEOUT_MS, "error");
      } catch (cause) {
        throw new SkillMarketError(`${skill.name} couldn't be downloaded (${(cause as Error).message}).`, 502);
      }
      if (archive.length !== release.size || sha256(archive) !== release.sha256)
        throw new SkillMarketError(`${skill.name} didn't download as the market signed it.`, 502);
      return { id: skill.id, name: skill.name, version: release.version, archive };
    }));
  }

  /** The Skills whose signature checks, which are all that's shown or installed. */
  #installable(index: SkillIndex): IndexedSkill[] {
    return index.skills.filter((skill) => isSkillName(skill.name) && isMarketId(skill.id) && skill.id === `${skill.publisher}/${skill.name}`
      && skill.release.id === skill.id && skill.release.size <= SKILL_ARCHIVE_MAX_BYTES && this.#onMarket(skill.release.url)
      && verifySkillRelease(skill.release, this.#keys));
  }

  /** An address on the index's own host: the index isn't signed, so it can't send downloads elsewhere. */
  #onMarket(url: string): boolean {
    try {
      return Boolean(this.#source) && new URL(url).origin === new URL(this.#source!.url).origin;
    } catch {
      return false;
    }
  }

  #assetUrl(file: string): string | undefined {
    if (!this.#source || !file.startsWith("assets/")) return undefined;
    const extension = file.slice(file.lastIndexOf(".")).toLowerCase();
    return extension in MEDIA_FILE_TYPES ? indexImage(this.#source.url, file) : undefined;
  }

  async #read(url: string, maxBytes: number, timeout: number, redirect: RequestRedirect = "follow"): Promise<Buffer> {
    const response = await this.#fetch(url, { redirect, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return readLimited(response, maxBytes);
  }
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The GitHub id in the avatar the index gives a publisher, if it is GitHub's. */
function avatarId(index: SkillIndex, publisher: string): string | undefined {
  const url = Object.hasOwn(index.publishers, publisher) ? index.publishers[publisher]!.avatar : undefined;
  return url ? GITHUB_AVATAR.exec(url)?.[1] : undefined;
}
