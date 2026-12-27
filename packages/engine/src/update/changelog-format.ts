// Zero-dependency release notes parser, validator, and bundler shared by the engine and release scripts
// (`scripts/release.ts` runs in CI without `bun install`, so imports stay relative to zero-dep repo files).
import {
  compareVersion,
  isReleaseVersion,
  type LocalizedText,
  type ReleaseHighlight,
  type ReleaseNoteEntry,
} from "../../../protocol/src/index.ts";

export { isReleaseVersion, type LocalizedText, type ReleaseHighlight, type ReleaseNoteEntry };

export const BUNDLED_RELEASES = 6;
export const MAX_HIGHLIGHTS = 5;
export const MAX_BUNDLE_BYTES = 64 * 1024;
export const BILINGUAL_SINCE = "0.0.0-beta.6";
export const REPO_URL = "https://github.com/WhiteTowerAI/ohmygame";
export const RELEASES_URL = `${REPO_URL}/releases`;

export type ChangelogLocale = "en" | "zh-CN";

export interface ParsedHighlight {
  title: string;
  body: string;
}

export interface PullRequestCredit {
  pr: string;
  author: string;
}

export interface ChangelogSection {
  version: string;
  date: string;
  highlights: ParsedHighlight[];
  notes: string;
  credits: PullRequestCredit[];
}

export interface BundledReleaseEntry {
  version: string;
  date: string;
  highlightItems: ReleaseHighlight[];
  notes?: string;
  notesZhCN?: string;
}

export interface ReleaseNotesBundle {
  version: 2;
  appVersion: string;
  releases: BundledReleaseEntry[];
  /** Version immediately older than the bundled window, used to detect truncated history. */
  coverageAfter?: string;
}

const pullRequestLink = /\[([^\]\n]*)\]\(https:\/\/github\.com\/WhiteTowerAI\/ohmygame\/pull\/(\d+)\)/g;
const pullRequestUrl = /https:\/\/github\.com\/WhiteTowerAI\/ohmygame\/pull\/\d+/;
const pullRequestAuthor = /^\s+by @([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})(?![A-Za-z0-9_-])/;
const pullRequestContinuation = /^[ \t]*[,;][ \t]*(?:\n[ \t]*)?(?=\[[^\]\n]*\]\(https:\/\/github\.com\/WhiteTowerAI\/ohmygame\/pull\/\d+\))/;
const highlightHeadingByLocale: Record<ChangelogLocale, string> = {
  en: "Highlights",
  "zh-CN": "重点更新",
};
const cjkBoundary = /[\u3400-\u9fff\uf900-\ufaff]/;

function isDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function stripNonProse(text: string): string {
  return text.replace(/\\[\s\S]|<!--[\s\S]*?-->|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, (match) => {
    if (match.startsWith("\\")) return match;
    return match.startsWith("<!--") ? "" : "\0";
  });
}

function checkPullRequestAuthors(version: string, text: string): PullRequestCredit[] {
  const stripped = stripNonProse(text);
  const credits: PullRequestCredit[] = [];
  const seen = new Map<string, string>();
  let pending: string[] = [];

  for (const link of stripped.matchAll(pullRequestLink)) {
    const label = link[1]!;
    const pr = link[2]!;
    const labelPr = /#(\d+)/.exec(label)?.[1];
    if (labelPr && labelPr !== pr) {
      throw new Error(`Changelog section for ${version} labels PR #${labelPr} with URL for #${pr}.`);
    }
    const rest = stripped.slice(link.index + link[0].length);
    const authorMatch = pullRequestAuthor.exec(rest);
    if (authorMatch) {
      const author = authorMatch[1]!;
      for (const id of [...pending, pr]) {
        const previous = seen.get(id);
        if (previous && previous !== author) {
          throw new Error(`Changelog section for ${version} attributes PR #${id} to both @${previous} and @${author}.`);
        }
        seen.set(id, author);
        credits.push({ pr: id, author });
      }
      pending = [];
      continue;
    }
    if (pullRequestContinuation.test(rest)) {
      pending.push(pr);
      continue;
    }
    throw new Error(
      `Changelog section for ${version} links PR #${pr} without its author. Add "by @login" after the link (or after a comma-separated group by the same author).`,
    );
  }
  if (pending.length) {
    throw new Error(`Changelog section for ${version} links PR #${pending[0]} without its author.`);
  }
  return credits;
}

function joinWrappedLine(prev: string, next: string): string {
  const left = prev.trimEnd();
  const right = next.trim();
  if (!left) return right;
  if (!right) return left;
  if (cjkBoundary.test(left.at(-1)!) && cjkBoundary.test(right[0]!)) return `${left}${right}`;
  return `${left} ${right}`;
}

function parseHighlightBullets(version: string, locale: ChangelogLocale, rawLines: string[]): ParsedHighlight[] {
  const bullets: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) continue;
    const bullet = /^- (.+)$/.exec(line);
    if (bullet) {
      bullets.push(bullet[1]!.trim());
      continue;
    }
    if (/^ {2,}\S/.test(line) && bullets.length > 0) {
      bullets[bullets.length - 1] = joinWrappedLine(bullets[bullets.length - 1]!, trimmed);
      continue;
    }
    throw new Error(`Highlight subsection for ${version} (${locale}) must contain only "- **Title**: Body" bullet items.`);
  }
  if (bullets.length === 0) {
    throw new Error(`Highlight subsection for ${version} (${locale}) is empty. Omit the heading for micro-hotfix releases.`);
  }
  if (bullets.length > MAX_HIGHLIGHTS) {
    throw new Error(`Release ${version} (${locale}) has ${bullets.length} highlights (maximum is ${MAX_HIGHLIGHTS}).`);
  }
  return bullets.map((item, idx) => {
    if (pullRequestUrl.test(stripNonProse(item))) {
      throw new Error(`Highlight ${idx + 1} for ${version} (${locale}) must not contain pull request links.`);
    }
    const match = /^\*\*([^*\n]+)\*\*(?::\s+|：\s*)(.+)$/.exec(item);
    if (!match) {
      const example = locale === "zh-CN" ? "- **标题**：正文" : "- **Title**: Body";
      throw new Error(`Highlight ${idx + 1} for ${version} (${locale}) must use "${example}" format.`);
    }
    const title = match[1]!.trim();
    const body = match[2]!.trim();
    if (!title || !body) {
      throw new Error(`Highlight ${idx + 1} for ${version} (${locale}) needs both a non-empty title and body.`);
    }
    return { title, body };
  });
}

interface MutableChangelogSection {
  version: string;
  date: string;
  sawHighlights: boolean;
  inHighlights: boolean;
  sawDetailContent: boolean;
  highlightLines: string[];
  detailLines: string[];
  detailProse: string[];
}

/** Parses and validates `CHANGELOG.md` or `CHANGELOG.zh-CN.md` sections (`## [version] - YYYY-MM-DD`). */
export function parseChangelog(markdown: string, options: { locale?: ChangelogLocale } = {}): ChangelogSection[] {
  const locale = options.locale ?? "en";
  const expectedHeading = highlightHeadingByLocale[locale];
  const wrongHeading = locale === "en" ? highlightHeadingByLocale["zh-CN"] : highlightHeadingByLocale.en;
  const filename = locale === "zh-CN" ? "CHANGELOG.zh-CN.md" : "CHANGELOG.md";

  const sections = new Map<string, MutableChangelogSection>();
  let current: MutableChangelogSection | undefined;
  let fence: string | undefined;

  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      current?.detailLines.push(line);
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      if (current?.inHighlights) {
        throw new Error(`Highlight subsection for ${current.version} (${locale}) cannot contain code fences.`);
      }
      fence = marker[1];
      current?.detailLines.push(line);
      continue;
    }
    if (line.startsWith("## ")) {
      const heading = /^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/.exec(line);
      if (!heading) throw new Error(`Invalid changelog heading: ${line}. Use ## [version] - YYYY-MM-DD.`);
      const [, version, date] = heading;
      if (version!.toLowerCase() === "unreleased") {
        current = undefined;
        continue;
      }
      if (!isReleaseVersion(version)) throw new Error(`Invalid changelog version: ${version}.`);
      if (!date || !isDate(date)) throw new Error(`Release ${version} needs a valid YYYY-MM-DD date.`);
      if (sections.has(version)) throw new Error(`Duplicate changelog section for ${version}.`);
      const entry = {
        version,
        date,
        sawHighlights: false,
        inHighlights: false,
        sawDetailContent: false,
        highlightLines: [],
        detailLines: [],
        detailProse: [],
      };
      current = entry;
      sections.set(version, entry);
      continue;
    }
    if (!current) continue;

    const subheading = /^###\s+(.+?)\s*$/.exec(line);
    if (subheading) {
      const title = subheading[1]!;
      if (title === wrongHeading) {
        throw new Error(`Release ${current.version} in ${filename} must use "### ${expectedHeading}" instead of "### ${wrongHeading}".`);
      }
      if (title === expectedHeading) {
        if (current.sawHighlights) {
          throw new Error(`Duplicate "### ${expectedHeading}" subsection for ${current.version} in ${filename}.`);
        }
        if (current.sawDetailContent) {
          throw new Error(`"### ${expectedHeading}" for ${current.version} in ${filename} must be the first subsection.`);
        }
        current.sawHighlights = true;
        current.inHighlights = true;
        continue;
      }
      current.inHighlights = false;
      current.sawDetailContent = true;
      current.detailLines.push(line);
      current.detailProse.push(line);
      continue;
    }

    if (current.inHighlights) {
      current.highlightLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed && !/^<!--[\s\S]*-->$/.test(trimmed)) {
      current.sawDetailContent = true;
    }
    current.detailLines.push(line);
    current.detailProse.push(line);
  }

  if (fence) throw new Error(`Unclosed code fence in ${filename}.`);

  return Array.from(sections, ([version, section]) => {
    const highlights = section.sawHighlights ? parseHighlightBullets(version, locale, section.highlightLines) : [];
    const notes = section.detailLines.join("\n").trim();
    const content = notes
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/^#{1,6} .*$|^\[[^\]\n]+\]:.*$/gm, "")
      .trim();
    if (!content) throw new Error(`Changelog section for ${version} in ${filename} is empty.`);
    const credits = checkPullRequestAuthors(version, section.detailProse.join("\n"));
    return { version, date: section.date, highlights, notes, credits };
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

function parseReleaseHighlight(raw: unknown, label: string): ReleaseHighlight {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} must be an object with title and body.`);
  const record = raw as Record<string, unknown>;
  return {
    title: parseLocalizedText(record.title, `${label}.title`),
    body: parseLocalizedText(record.body, `${label}.body`),
  };
}

function flattenHighlight(item: ReleaseHighlight): LocalizedText {
  const out: LocalizedText = { en: `${item.title.en}: ${item.body.en}` };
  for (const locale of Object.keys(item.title)) {
    if (locale === "en") continue;
    const title = item.title[locale];
    const body = item.body[locale];
    if (title && body) {
      const separator = locale.startsWith("zh") || locale.startsWith("ja") ? "：" : ": ";
      out[locale] = `${title}${separator}${body}`;
    }
  }
  return out;
}

function creditMap(credits: PullRequestCredit[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const { pr, author } of credits) map.set(pr, author);
  return map;
}

function verifyBilingualParity(en: ChangelogSection, zh: ChangelogSection): void {
  if (en.date !== zh.date) {
    throw new Error(`Release ${en.version} date mismatch between CHANGELOG.md (${en.date}) and CHANGELOG.zh-CN.md (${zh.date}).`);
  }
  if (en.highlights.length !== zh.highlights.length) {
    throw new Error(
      `Release ${en.version} has ${en.highlights.length} highlight(s) in CHANGELOG.md but ${zh.highlights.length} in CHANGELOG.zh-CN.md.`,
    );
  }
  const enCredits = creditMap(en.credits);
  const zhCredits = creditMap(zh.credits);
  for (const [pr, author] of enCredits) {
    const zhAuthor = zhCredits.get(pr);
    if (!zhAuthor) {
      throw new Error(`Release ${en.version} in CHANGELOG.zh-CN.md is missing PR #${pr} (by @${author}) from CHANGELOG.md.`);
    }
    if (zhAuthor !== author) {
      throw new Error(
        `Release ${en.version} attributes PR #${pr} to @${author} in CHANGELOG.md but @${zhAuthor} in CHANGELOG.zh-CN.md.`,
      );
    }
  }
  for (const [pr, author] of zhCredits) {
    if (!enCredits.has(pr)) {
      throw new Error(`Release ${en.version} in CHANGELOG.zh-CN.md links PR #${pr} (by @${author}) missing from CHANGELOG.md.`);
    }
  }
}

/** Compact, deterministic UTF-8 JSON serialization used for both size-budget checks and writing `release-notes.json`. */
export function serializeReleaseNotesBundle(bundle: ReleaseNotesBundle): string {
  return `${JSON.stringify(bundle)}\n`;
}

/** Builds a bounded, deterministic bundled release-notes payload from `CHANGELOG.md` and optional `CHANGELOG.zh-CN.md`. */
export function buildReleaseNotesBundle(options: {
  appVersion: string;
  changelog: string;
  changelogZhCN?: string;
  maxReleases?: number;
  maxBytes?: number;
  strict?: boolean;
}): ReleaseNotesBundle {
  const {
    appVersion,
    changelog,
    changelogZhCN,
    maxReleases = BUNDLED_RELEASES,
    maxBytes = MAX_BUNDLE_BYTES,
    strict = false,
  } = options;
  if (!isReleaseVersion(appVersion)) throw new Error(`Invalid appVersion: ${appVersion}`);

  const enSections = parseChangelog(changelog, { locale: "en" });
  const zhSections = changelogZhCN !== undefined ? parseChangelog(changelogZhCN, { locale: "zh-CN" }) : [];
  const enByVersion = new Map(enSections.map((section) => [section.version, section]));
  const zhByVersion = new Map(zhSections.map((section) => [section.version, section]));

  const sorted = [...enSections].sort((a, b) => compareVersion(b.version, a.version));
  const eligible = sorted.filter((section) => compareVersion(section.version, appVersion) <= 0);

  if (strict) {
    if (changelogZhCN === undefined) {
      throw new Error("CHANGELOG.zh-CN.md is required for strict release-notes validation.");
    }
    if (!enByVersion.has(appVersion)) {
      throw new Error(`CHANGELOG.md is missing a section for ${appVersion}.`);
    }
    if (compareVersion(appVersion, BILINGUAL_SINCE) >= 0 && !zhByVersion.has(appVersion)) {
      throw new Error(`CHANGELOG.zh-CN.md is missing a section for ${appVersion}.`);
    }
    for (const zh of zhSections) {
      if (!enByVersion.has(zh.version)) {
        throw new Error(`CHANGELOG.zh-CN.md contains release ${zh.version} which is missing from CHANGELOG.md.`);
      }
    }
    for (const en of enSections) {
      const zh = zhByVersion.get(en.version);
      if (compareVersion(en.version, BILINGUAL_SINCE) >= 0) {
        if (!zh) {
          throw new Error(`CHANGELOG.zh-CN.md is missing a section for ${en.version}.`);
        }
        verifyBilingualParity(en, zh);
      } else if (zh) {
        verifyBilingualParity(en, zh);
      }
    }
  }

  const kept = eligible.slice(0, maxReleases);
  let coverageAfter = eligible[kept.length]?.version;

  const releases: BundledReleaseEntry[] = kept.map((section) => {
    const zh = zhByVersion.get(section.version);
    const matchedZhHighlights = zh && zh.highlights.length === section.highlights.length ? zh.highlights : undefined;
    const highlightItems: ReleaseHighlight[] = section.highlights.map((item, idx) => {
      const zhItem = matchedZhHighlights?.[idx];
      const title: LocalizedText = zhItem ? { en: item.title, "zh-CN": zhItem.title } : { en: item.title };
      const body: LocalizedText = zhItem ? { en: item.body, "zh-CN": zhItem.body } : { en: item.body };
      return { title, body };
    });
    return {
      version: section.version,
      date: section.date,
      highlightItems,
      notes: section.notes,
      ...(zh ? { notesZhCN: zh.notes } : {}),
    };
  });

  const makeBundle = (): ReleaseNotesBundle => ({
    version: 2,
    appVersion,
    releases,
    ...(coverageAfter ? { coverageAfter } : {}),
  });

  const byteSize = () => Buffer.byteLength(serializeReleaseNotesBundle(makeBundle()), "utf8");

  // Enforce the UTF-8 size budget without slicing Markdown mid-text:
  // 1) Strip detailed Markdown notes (EN + zh-CN together) from oldest entries first, keeping highlights.
  for (let i = releases.length - 1; i >= 1 && byteSize() > maxBytes; i--) {
    delete releases[i]!.notes;
    delete releases[i]!.notesZhCN;
  }
  // 2) If still over budget, drop oldest entries while keeping the newest release intact.
  while (releases.length > 1 && byteSize() > maxBytes) {
    const dropped = releases.pop();
    if (dropped) coverageAfter = dropped.version;
  }

  const finalBundle = makeBundle();
  const finalBytes = Buffer.byteLength(serializeReleaseNotesBundle(finalBundle), "utf8");
  if (finalBytes > maxBytes) {
    throw new Error(
      `Release notes bundle for ${appVersion} exceeds the ${maxBytes}-byte budget (${finalBytes} bytes) even with only the current release.`,
    );
  }
  return finalBundle;
}

/** Validates a parsed `release-notes.json` file loaded at runtime. */
export function parseReleaseNotesBundle(raw: unknown): ReleaseNotesBundle | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 2 || typeof obj.appVersion !== "string" || !isReleaseVersion(obj.appVersion) || !Array.isArray(obj.releases)) {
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
    if (!Array.isArray(entry.highlightItems)) return undefined;
    if (entry.notes !== undefined && typeof entry.notes !== "string") return undefined;
    if (entry.notesZhCN !== undefined && typeof entry.notesZhCN !== "string") return undefined;
    const highlightItems: ReleaseHighlight[] = [];
    for (let i = 0; i < entry.highlightItems.length; i++) {
      try {
        highlightItems.push(parseReleaseHighlight(entry.highlightItems[i], `release-notes[${entry.version}][${i}]`));
      } catch {
        return undefined;
      }
    }
    releases.push({
      version: entry.version,
      date: entry.date,
      highlightItems,
      ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
      ...(entry.notesZhCN !== undefined ? { notesZhCN: entry.notesZhCN } : {}),
    });
  }
  return {
    version: 2,
    appVersion: obj.appVersion,
    releases,
    ...(obj.coverageAfter ? { coverageAfter: obj.coverageAfter as string } : {}),
  };
}

/** Renders a single release's GitHub Release body from highlights + CHANGELOG section. */
export function renderGithubReleaseBody(
  entry: Pick<BundledReleaseEntry, "version" | "highlightItems" | "notes" | "notesZhCN">,
): string {
  const parts: string[] = [];
  if (entry.highlightItems.length) {
    parts.push(`## Highlights\n\n${entry.highlightItems.map((item) => `- **${item.title.en}**: ${item.body.en}`).join("\n")}`);
  }
  if (entry.notes) {
    parts.push(entry.notes);
  }
  if (entry.notesZhCN) {
    parts.push(`中文更新日志：[CHANGELOG.zh-CN.md](${REPO_URL}/blob/v${entry.version}/CHANGELOG.zh-CN.md)`);
  }
  return `${parts.join("\n\n").trim()}\n`;
}

/** Filters bundled releases for `omg release notes` (`since` exclusive, `appVersion` inclusive). */
export function queryReleaseNotes(
  bundle: ReleaseNotesBundle,
  options: { since?: string; limit: number; details: boolean },
): { releases: ReleaseNoteEntry[]; truncated: boolean } {
  const { since, limit, details } = options;
  const matching = bundle.releases.filter((release) => {
    if (compareVersion(release.version, bundle.appVersion) > 0) return false;
    if (since && compareVersion(release.version, since) <= 0) return false;
    return true;
  });
  const sliced: ReleaseNoteEntry[] = matching.slice(0, limit).map((release) => ({
    version: release.version,
    date: release.date,
    highlights: release.highlightItems.map(flattenHighlight),
    highlightItems: release.highlightItems,
    ...(details && release.notes !== undefined ? { notes: release.notes } : {}),
    ...(details && release.notesZhCN !== undefined ? { notesZhCN: release.notesZhCN } : {}),
  }));
  const outsideCoverage = Boolean(
    bundle.coverageAfter && (!since || compareVersion(since, bundle.coverageAfter) < 0),
  );
  const detailsOmitted = details && sliced.some((release) => release.notes === undefined);
  const truncated = matching.length > limit || outsideCoverage || detailsOmitted;
  return { releases: sliced, truncated };
}
