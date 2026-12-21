// Zero-dependency release notes parser, validator, and bundler shared by the engine and release scripts
// (`scripts/release.ts` runs in CI without `bun install`, so imports stay relative to zero-dep repo files).
import { compareVersion, isReleaseVersion, type LocalizedText } from "../../../protocol/src/index.ts";

export { isReleaseVersion, type LocalizedText };

export const BUNDLED_RELEASES = 6;
export const MAX_HIGHLIGHTS = 4;
export const MAX_BUNDLE_BYTES = 64 * 1024;
export const RELEASES_URL = "https://github.com/WhiteTowerAI/ohmygame/releases";

export interface ChangelogSection {
  version: string;
  date: string;
  notes: string;
}

export interface HighlightRelease {
  highlights: LocalizedText[];
}

export interface HighlightsFile {
  version: 1;
  releases: Record<string, HighlightRelease>;
}

export interface BundledReleaseEntry {
  version: string;
  date: string;
  highlights: LocalizedText[];
  notes?: string;
}

export interface ReleaseNotesBundle {
  version: 1;
  appVersion: string;
  releases: BundledReleaseEntry[];
  /** Version immediately older than the bundled window, used to detect truncated history. */
  coverageAfter?: string;
}

const pullRequestLink = /\[[^\]\n]*\]\(https:\/\/github\.com\/WhiteTowerAI\/ohmygame\/pull\/(\d+)\)/g;
const pullRequestAuthor = /^\s+by @[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?![A-Za-z0-9_-])/;

function isDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function checkPullRequestAuthors(version: string, text: string): void {
  const stripped = text.replace(/\\[\s\S]|<!--[\s\S]*?-->|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, (match) => {
    if (match.startsWith("\\")) return match;
    return match.startsWith("<!--") ? "" : "\0";
  });
  for (const link of stripped.matchAll(pullRequestLink)) {
    if (!pullRequestAuthor.test(stripped.slice(link.index + link[0].length))) {
      throw new Error(`Changelog section for ${version} links PR #${link[1]} without its author. Add "by @login" after the link.`);
    }
  }
}

/** Parses and validates root `CHANGELOG.md` sections (`## [version] - YYYY-MM-DD`). */
export function parseChangelog(markdown: string): ChangelogSection[] {
  const sections = new Map<string, { date: string; lines: string[]; prose: string[] }>();
  let current: string[] | undefined;
  let prose: string[] | undefined;
  let fence: string | undefined;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      current?.push(line);
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      current?.push(line);
      continue;
    }
    if (!line.startsWith("## ")) {
      current?.push(line);
      prose?.push(line);
      continue;
    }
    const heading = /^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/.exec(line);
    if (!heading) throw new Error(`Invalid changelog heading: ${line}. Use ## [version] - YYYY-MM-DD.`);
    const [, version, date] = heading;
    if (version!.toLowerCase() === "unreleased") {
      current = undefined;
      prose = undefined;
      continue;
    }
    if (!isReleaseVersion(version)) throw new Error(`Invalid changelog version: ${version}.`);
    if (!date || !isDate(date)) throw new Error(`Release ${version} needs a valid YYYY-MM-DD date.`);
    if (sections.has(version)) throw new Error(`Duplicate changelog section for ${version}.`);
    current = [];
    prose = [];
    sections.set(version, { date, lines: current, prose });
  }
  if (fence) throw new Error("Unclosed code fence in CHANGELOG.md.");
  return Array.from(sections, ([version, { date, lines, prose }]) => {
    const notes = lines.join("\n").trim();
    const content = notes
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/^#{1,6} .*$|^\[[^\]\n]+\]:.*$/gm, "")
      .trim();
    if (!content) throw new Error(`Changelog section for ${version} is empty.`);
    checkPullRequestAuthors(version, prose.join("\n"));
    return { version, date, notes };
  });
}

function parseLocalizedText(raw: unknown, label: string): LocalizedText {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} must be an object mapping locale codes to text.`);
  const out: Record<string, string> = {};
  for (const [locale, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(locale)) throw new Error(`${label} has invalid locale key "${locale}".`);
    if (typeof value !== "string" || !value.trim()) throw new Error(`${label}.${locale} must be a non-empty string.`);
    out[locale] = value.trim();
  }
  if (!out.en) throw new Error(`${label} is missing required "en" text.`);
  return out as LocalizedText;
}

/** Validates `packages/engine/src/update/highlights.json`. */
export function parseHighlights(raw: unknown): HighlightsFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("highlights.json must be an object.");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error(`Unsupported highlights.json version: ${String(obj.version)}.`);
  if (!obj.releases || typeof obj.releases !== "object" || Array.isArray(obj.releases)) {
    throw new Error("highlights.json must have a releases map.");
  }
  const releases: Record<string, HighlightRelease> = {};
  for (const [version, entry] of Object.entries(obj.releases as Record<string, unknown>)) {
    if (!isReleaseVersion(version)) throw new Error(`Invalid highlights.json version key: ${version}.`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`highlights.json entry for ${version} must be an object.`);
    }
    const record = entry as Record<string, unknown>;
    if (!Array.isArray(record.highlights)) throw new Error(`highlights.json entry for ${version} must have a highlights array.`);
    if (record.highlights.length > MAX_HIGHLIGHTS) {
      throw new Error(`highlights.json entry for ${version} has ${record.highlights.length} highlights (maximum is ${MAX_HIGHLIGHTS}).`);
    }
    const highlights = record.highlights.map((item, idx) => parseLocalizedText(item, `highlights[${version}][${idx}]`));
    releases[version] = { highlights };
  }
  return { version: 1, releases };
}

/** Builds a bounded, deterministic bundled release-notes payload from `CHANGELOG.md` and `highlights.json`. */
export function buildReleaseNotesBundle(options: {
  appVersion: string;
  changelog: string;
  highlights: unknown;
  maxReleases?: number;
  maxBytes?: number;
  strict?: boolean;
}): ReleaseNotesBundle {
  const { appVersion, changelog, highlights, maxReleases = BUNDLED_RELEASES, maxBytes = MAX_BUNDLE_BYTES, strict = false } = options;
  if (!isReleaseVersion(appVersion)) throw new Error(`Invalid appVersion: ${appVersion}`);
  const sections = parseChangelog(changelog);
  const parsedHighlights = parseHighlights(highlights);

  const sorted = [...sections].sort((a, b) => compareVersion(b.version, a.version));
  const eligible = sorted.filter((section) => compareVersion(section.version, appVersion) <= 0);

  if (strict) {
    const currentSection = eligible.find((section) => section.version === appVersion);
    if (!currentSection) throw new Error(`CHANGELOG.md is missing a section for ${appVersion}.`);
    const currentHighlights = parsedHighlights.releases[appVersion];
    if (!currentHighlights) throw new Error(`highlights.json is missing an entry for ${appVersion}.`);
    for (let i = 0; i < currentHighlights.highlights.length; i++) {
      if (!currentHighlights.highlights[i]!["zh-CN"]) {
        throw new Error(`highlights.json[${appVersion}][${i}] is missing required "zh-CN" text for release.`);
      }
    }
  }

  const kept = eligible.slice(0, maxReleases);
  let coverageAfter = eligible[kept.length]?.version;

  const releases: BundledReleaseEntry[] = kept.map((section) => ({
    version: section.version,
    date: section.date,
    highlights: parsedHighlights.releases[section.version]?.highlights ?? [],
    notes: section.notes,
  }));

  const makeBundle = (): ReleaseNotesBundle => ({
    version: 1,
    appVersion,
    releases,
    ...(coverageAfter ? { coverageAfter } : {}),
  });

  const byteSize = () => Buffer.byteLength(JSON.stringify(makeBundle()), "utf8");

  // Enforce the UTF-8 size budget without slicing Markdown mid-text:
  // 1) Strip full Markdown `notes` from oldest entries first (keeping highlights).
  for (let i = releases.length - 1; i >= 1 && byteSize() > maxBytes; i--) {
    if (releases[i]!.notes !== undefined) delete releases[i]!.notes;
  }
  // 2) If still over budget, drop oldest entries while keeping the newest release intact.
  while (releases.length > 1 && byteSize() > maxBytes) {
    const dropped = releases.pop();
    if (dropped) coverageAfter = dropped.version;
  }

  return makeBundle();
}

/** Validates a parsed `release-notes.json` file loaded at runtime. */
export function parseReleaseNotesBundle(raw: unknown): ReleaseNotesBundle | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.appVersion !== "string" || !isReleaseVersion(obj.appVersion) || !Array.isArray(obj.releases)) {
    return undefined;
  }
  if (obj.coverageAfter !== undefined && (typeof obj.coverageAfter !== "string" || !isReleaseVersion(obj.coverageAfter))) {
    return undefined;
  }
  const releases: BundledReleaseEntry[] = [];
  for (const item of obj.releases) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const entry = item as Record<string, unknown>;
    if (typeof entry.version !== "string" || !isReleaseVersion(entry.version)) return undefined;
    if (typeof entry.date !== "string" || !isDate(entry.date)) return undefined;
    if (!Array.isArray(entry.highlights)) return undefined;
    if (entry.notes !== undefined && typeof entry.notes !== "string") return undefined;
    const highlights: LocalizedText[] = [];
    for (const h of entry.highlights) {
      try {
        highlights.push(parseLocalizedText(h, `release-notes[${entry.version}]`));
      } catch {
        return undefined;
      }
    }
    releases.push({
      version: entry.version,
      date: entry.date,
      highlights,
      ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
    });
  }
  return {
    version: 1,
    appVersion: obj.appVersion,
    releases,
    ...(obj.coverageAfter ? { coverageAfter: obj.coverageAfter as string } : {}),
  };
}

/** Renders a single release's GitHub Release body from highlights + CHANGELOG section. */
export function renderGithubReleaseBody(entry: BundledReleaseEntry): string {
  const parts: string[] = [];
  if (entry.highlights.length) {
    parts.push("## Highlights\n");
    parts.push(entry.highlights.map((item) => `- ${item.en}`).join("\n"));
  }
  if (entry.notes) {
    parts.push(entry.notes);
  }
  return `${parts.join("\n\n").trim()}\n`;
}

/** Filters bundled releases for `omg release notes` (`since` exclusive, `appVersion` inclusive). */
export function queryReleaseNotes(
  bundle: ReleaseNotesBundle,
  options: { since?: string; limit: number; details: boolean },
): { releases: BundledReleaseEntry[]; truncated: boolean } {
  const { since, limit, details } = options;
  const matching = bundle.releases.filter((release) => {
    if (compareVersion(release.version, bundle.appVersion) > 0) return false;
    if (since && compareVersion(release.version, since) <= 0) return false;
    return true;
  });
  const sliced = matching.slice(0, limit).map((release) => ({
    version: release.version,
    date: release.date,
    highlights: release.highlights,
    ...(details && release.notes !== undefined ? { notes: release.notes } : {}),
  }));
  const outsideCoverage = Boolean(
    bundle.coverageAfter && (!since || compareVersion(since, bundle.coverageAfter) <= 0),
  );
  const truncated = matching.length > limit || outsideCoverage;
  return { releases: sliced, truncated };
}
