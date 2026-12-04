// Skills the person installs themselves, outside any plugin: for every
// project, kept in the app's data folder, or for one project, in its
// `.agents/skills/` folder. A Skill is an Agent Skills folder with a
// `SKILL.md`; a `README.md`, a `cover.*` image and a `preview/` folder are
// for people and optional. See docs/skills.md.

/** A Skill's name and its folder's: lower-case words joined by single hyphens, as Agent Skills require. */
export const SKILL_NAME_PATTERN = "^[a-z0-9]+(?:-[a-z0-9]+)*$";
export const SKILL_NAME_MAX_LENGTH = 64;

export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && value.length <= SKILL_NAME_MAX_LENGTH && new RegExp(SKILL_NAME_PATTERN).test(value);
}

/**
 * A market Skill's or collection's id: `publisher/name`, where the publisher
 * is the GitHub owner it's published from, in lower case. Two publishers'
 * Skills may share a name; their ids differ.
 */
export const MARKET_ID_PATTERN = "^[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9]+(?:-[a-z0-9]+)*$";
/** A GitHub name, then a Skill's. */
export const MARKET_ID_MAX_LENGTH = 39 + 1 + SKILL_NAME_MAX_LENGTH;

export function isMarketId(value: unknown): value is string {
  if (typeof value !== "string" || !new RegExp(MARKET_ID_PATTERN).test(value)) return false;
  const [publisher, name] = value.split("/") as [string, string];
  return publisher.length <= 39 && name.length <= SKILL_NAME_MAX_LENGTH;
}

/** OhMyGame's own publisher on the Skills market: WhiteTowerAI/ohmygame-skills. */
export const OFFICIAL_SKILL_PUBLISHER = "ohmygame";

/** Image formats the Skill page displays as a cover. */
export const SKILL_COVER_FILE = /^cover\.(?:png|jpe?g|gif|webp|avif|svg)$/i;

/** Where a project keeps the Skills installed for it alone. Pi, Codex and OpenCode read it by themselves. */
export const PROJECT_SKILLS_FOLDER = ".agents/skills";
/** Temporary installation and rollback folders beside the installed Skills. */
export const SKILL_STAGING_PREFIX = ".ohmygame-staging-";

/** The largest download or upload a Skill is installed from, and the most files in it. */
export const SKILL_ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;
export const SKILL_ARCHIVE_MAX_ENTRIES = 5_000;

/** Every project, or the one project it is installed in. */
export type SkillScope = "global" | "project";

/** Where an installed Skill came from, so it can be shown, and later updated. */
export type SkillSource =
  | { type: "github"; repository: string; commit: string; ref?: string; path?: string }
  | { type: "directory"; path: string }
  | { type: "archive"; name?: string }
  /** The Skills market, as its `publisher/name` id, at a version that is a hash of its files. */
  | { type: "market"; id: string; version: string };

/** What to install from. A GitHub address may name a branch or tag and a folder: `…/tree/main/skills/pixel`. */
export type SkillInstallSource =
  | { type: "github"; url: string }
  | { type: "directory"; path: string };

export interface InstallSkillsRequest {
  source: SkillInstallSource;
  scope: SkillScope;
  /** The project, for `scope: "project"`. */
  project?: string;
  /** Only these of the Skills the source holds; all of them without it. */
  names?: string[];
  /** Replace an installed Skill of the same name instead of refusing. */
  replace?: boolean;
}

export interface InstalledSkill {
  name: string;
  description: string;
  scope: SkillScope;
  /** Absent for a Skill that was already in the project's folder. */
  source?: SkillSource;
  /**
   * The repository or folder it came in with others from, when it held more
   * than one; for a market Skill, its collection's `publisher/name` id.
   */
  collection?: string;
  installedAt?: string;
  /** Bytes of its files. */
  size: number;
  /** It has a `scripts/` folder, which its agent may run. */
  scripts: boolean;
  /** Its `README.md`, for people. */
  readme: boolean;
  /** Its cover image's path inside the folder: `cover.*`, else the README's first local image. */
  cover?: string;
  /** For an all-projects Skill seen from a project: whether it is on there. */
  on?: boolean;
  /** From its `metadata.ohmygame-project-types`: the only kinds of project it loads in. */
  projectTypes?: string[];
}

export interface SkillsView {
  global: InstalledSkill[];
  /** The project's own Skills, when the request named a project. */
  project?: InstalledSkill[];
  /** With `projects=all`: every project that has Skills of its own, by id. */
  projects?: { project: string; skills: InstalledSkill[] }[];
}

/** A Skill the person made or added from their own files, which they may publish: not one from the market or someone's repository. */
export function isOwnSkill(skill: Pick<InstalledSkill, "source">): boolean {
  return skill.source?.type !== "market" && skill.source?.type !== "github";
}

/** `POST /skills/publish-github`: the person's own Skills, published from their GitHub account to Discover. */
export interface PublishSkillsRequest {
  scope: SkillScope;
  project?: string;
  /** One Skill, published as `<login>/<name>`, or several, as a collection in `repository`. */
  names: string[];
  /** For several: the repository's name, its README's title and paragraph, and a cover. */
  repository?: string;
  title?: string;
  description?: string;
  /** A PNG, JPEG or WebP picture, in base64. */
  cover?: string;
}

export interface PublishSkillsResult {
  /** The Skill's or collection's id on Discover. */
  id: string;
  /** The repository's page, and the release's, unless nothing had changed since the last one. */
  repository: string;
  release?: string;
  unchanged?: true;
}

export interface InstallSkillsResult {
  installed: InstalledSkill[];
  /** What changed on the way, such as a renamed Skill, for the person. */
  notes: string[];
}

/** What a source holds, before installing it. */
export interface InspectSkillsResult {
  skills: InstalledSkill[];
  /** Those of them already installed where they would go; installing them needs `replace`. */
  taken: string[];
  notes: string[];
}

export interface SkillFileEntry {
  /** Relative to the Skill's folder, with `/`. */
  path: string;
  kind: "file" | "folder";
  size?: number;
  /** For a media file the app previews. */
  mediaType?: string;
}

/** A Skill the market lists, as the Discover page shows it. */
export interface MarketSkill {
  /** `publisher/name`. */
  id: string;
  /** The folder it installs as, and how it's called. */
  name: string;
  publisher: string;
  /** The GitHub repository it's published from, `owner/repo`. */
  repository?: string;
  /** The publisher's GitHub id, for their avatar from `/skills/market/avatars/:id`. */
  avatar?: string;
  description: string;
  categories: string[];
  /** The id of the collection it belongs to. */
  collection?: string;
  /** The project types it is for; every type when absent. */
  projectTypes?: string[];
  /** The ids of the Skills in its collection it links to, installed with it. */
  links?: string[];
  /** For `GET /skills/market/asset?path=`. */
  cover?: string;
  /** A GIF or video, played when its card is hovered. */
  motion?: string;
  scripts: boolean;
  /** Bytes of its files. */
  size: number;
  version: string;
}

export interface MarketSkillCollection {
  /** `publisher/name`; the Skill of the same id, if there is one, is its main Skill. */
  id: string;
  publisher: string;
  repository?: string;
  avatar?: string;
  title: string;
  description: string;
  cover?: string;
  /** Its Skills' ids. */
  skills: string[];
}

export interface SkillMarketListing {
  /** `off` without a market; `unavailable` when its index can't be read and none was read before. */
  status: "ok" | "off" | "unavailable";
  /** The last read failed, so this is from before it. */
  stale?: true;
  /** In the request's language. */
  categories: { id: string; name: string }[];
  collections: MarketSkillCollection[];
  skills: MarketSkill[];
}

/** An installed market Skill the market has a newer version of. */
export interface SkillUpdate {
  /** The market's id for it. */
  id: string;
  /** Its folder where it's installed. */
  name: string;
  scope: SkillScope;
  /** The project's id, for a project's own. */
  project?: string;
  version: string;
  latest: string;
  /** Its files changed since it was installed; updating replaces those changes. */
  modified: boolean;
}
