// Pure document helpers shared across Skill Studio (`skill-builder.tsx`), Installed (`skills.tsx`),
// Discover (`skill-discover.tsx`), and plugin Skill previews (`plugin-dialogs.tsx`). Kept free of React
// and page UI imports so lazy chunks stay cleanly separated.
import { rankLocalSkillReadmes, rankMarketSkillReadmes } from "@omg/protocol";

const COMMON_LOCALE_NAMES: Record<string, { "zh-CN": string; en: string }> = {
  "zh-cn": { "zh-CN": "简体中文", en: "Simplified Chinese" },
  "zh-hans": { "zh-CN": "简体中文", en: "Simplified Chinese" },
  "zh-tw": { "zh-CN": "繁体中文", en: "Traditional Chinese" },
  "zh-hant": { "zh-CN": "繁体中文", en: "Traditional Chinese" },
  "zh-hk": { "zh-CN": "繁体中文（香港）", en: "Traditional Chinese (HK)" },
  zh: { "zh-CN": "中文", en: "Chinese" },
  en: { "zh-CN": "英文", en: "English" },
  "en-us": { "zh-CN": "英文（美国）", en: "English (US)" },
  "en-gb": { "zh-CN": "英文（英国）", en: "English (UK)" },
  ja: { "zh-CN": "日语", en: "Japanese" },
  ko: { "zh-CN": "韩语", en: "Korean" },
};

/** Human-readable name for a Skill README locale tag (`zh-CN` → `"简体中文"` / `"Simplified Chinese"`). */
export function skillLocaleDisplayName(locale: string, uiLocale: "en" | "zh-CN"): string {
  const known = COMMON_LOCALE_NAMES[locale.toLowerCase()];
  if (known) return known[uiLocale];
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      const display = new Intl.DisplayNames([uiLocale], { type: "language" }).of(locale);
      if (display && display.toLowerCase() !== locale.toLowerCase()) return display;
    }
  } catch {
    // Fall back to the raw locale tag when the runtime cannot resolve it.
  }
  return locale;
}

/** Strips leading YAML front matter (`--- ... ---`, tolerating UTF-8 BOM) from `SKILL.md` for human reading. */
export function stripSkillFrontmatter(text: string): string {
  return text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
}

/**
 * Strips unresolved relative images and degrades relative links so market/global/plugin Skill READMEs render cleanly
 * without a project root. Studio previews have a real project root and should render raw Markdown instead.
 */
export function cleanSkillReadme(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length && /^\s*$/.test(line.slice(fenceMatch[0].length))) fence = undefined;
      out.push(line);
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    // Drop standalone relative image lines (e.g. `![Title](cover.webp)` already shown in the cover stage/rail).
    if (/^\s*!\[[^\]]*\]\(\s*<?(?!(?:https?:|mailto:|data:))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)\s*$/i.test(line)) continue;
    // Strip inline relative images and degrade relative Markdown links (`[label](path/SKILL.md)`) to their label.
    const cleaned = line
      .replace(/!\[[^\]]*\]\(\s*<?(?!(?:https?:|mailto:|data:))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)/gi, "")
      .replace(/\[([^\]]+)\]\(\s*<?(?!(?:https?:|mailto:|#))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)/gi, "$1");
    out.push(cleaned);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Primary authorable documents for a Skill in Skill Studio: top-level `README*.md` files ranked for `locale` first
 * (followed by any other localized READMEs deterministically), then `SKILL.md` last so human guides stay grouped above
 * agent instructions. Optional `dirtyDocs` keeps externally deleted READMEs reachable until discarded or saved.
 */
export function skillStudioDocuments(
  filesList: readonly string[],
  locale?: string,
  dirtyDocs: readonly string[] = [],
): string[] {
  return [...rankLocalSkillReadmes([...filesList, ...dirtyDocs], locale, { includeOtherLocales: true }), "SKILL.md"];
}

/**
 * Automatic default document in Skill Studio for `locale`: prefers the best available non-empty localized README
 * (using the same locale priority as Installed / `skill_show`), falling back to `SKILL.md` when absent or empty.
 */
export function defaultSkillStudioDocument(
  filesList: readonly string[],
  locale?: string,
  readableReadmes?: readonly string[],
): string {
  const eligible =
    readableReadmes !== undefined
      ? readableReadmes.filter((file) => filesList.includes(file))
      : filesList;
  return rankLocalSkillReadmes(eligible, locale)[0] ?? "SKILL.md";
}

export interface SkillDocDraft {
  /** Author's current unsaved text buffer for this document. */
  content: string;
  /** Disk snapshot when editing began (or after the previous save), passed as `file_write --base` for 3-way merge. */
  base: string;
}

/** Removes any unsaved draft for `key`. */
export function clearDocDraft(drafts: Record<string, SkillDocDraft>, key: string): Record<string, SkillDocDraft> {
  if (!(key in drafts)) return drafts;
  const copy = { ...drafts };
  delete copy[key];
  return copy;
}

/**
 * Updates an author's unsaved draft for `key`, clearing the entry once it matches current `diskContent` unless a save
 * for `key` is currently in flight (so undoing back to the original text during a save is preserved and reconciled
 * once the write finishes).
 */
export function updateDocDraft(
  drafts: Record<string, SkillDocDraft>,
  key: string,
  next: string,
  diskContent: string,
  saving = false,
): Record<string, SkillDocDraft> {
  const existing = drafts[key];
  const base = existing?.base ?? diskContent;
  if (!saving && next === diskContent) return clearDocDraft(drafts, key);
  return { ...drafts, [key]: { content: next, base } };
}

/**
 * Reconciles an existing draft against freshly loaded `diskContent`: if an external edit converged disk with the
 * author's draft while no save is in flight, clear the draft so later disk edits are never overridden by stale state.
 */
export function reconcileDocDraft(
  drafts: Record<string, SkillDocDraft>,
  key: string,
  diskContent: string,
  saving = false,
): Record<string, SkillDocDraft> {
  if (saving) return drafts;
  const existing = drafts[key];
  if (!existing || existing.content !== diskContent) return drafts;
  return clearDocDraft(drafts, key);
}

/**
 * Reconciles draft state after `file_write` completes for `key` (requested `savedContent`, written `writtenContent`):
 * clears the draft if untouched since the save started (or already equal to `writtenContent`), or advances its merge
 * `base` to `savedContent`—the exact snapshot subsequent keystrokes branched from—so any AI edits merged into
 * `writtenContent` are 3-way-merged or surfaced as a conflict on the next save instead of silently overwritten.
 */
export function finishDocSave(
  drafts: Record<string, SkillDocDraft>,
  key: string,
  savedContent: string,
  writtenContent: string = savedContent,
): Record<string, SkillDocDraft> {
  const current = drafts[key];
  if (!current) return drafts;
  if (current.content === savedContent || current.content === writtenContent) return clearDocDraft(drafts, key);
  return { ...drafts, [key]: { ...current, base: savedContent } };
}

/** Builds a collision-free cache key for a market README selection across entry, locale, and ranked candidate URLs. */
export function marketReadmeCacheKey(
  target: { kind: "skill" | "collection"; id: string; readme?: string; readmes?: Record<string, string> } | undefined,
  locale: string,
): string | undefined {
  if (!target) return undefined;
  const candidates = rankMarketSkillReadmes(target, locale);
  if (!candidates.length) return undefined;
  return `${target.kind}:${target.id}:${locale}:${candidates.map((each) => each.file).join("\0")}`;
}

/** Whether `draft` currently differs from `diskContent` (or is an unverified draft for an inactive document). */
export function isDocDraftDirty(draft: SkillDocDraft | undefined, diskContent: string | undefined): boolean {
  if (!draft) return false;
  return diskContent === undefined ? true : draft.content !== diskContent;
}
