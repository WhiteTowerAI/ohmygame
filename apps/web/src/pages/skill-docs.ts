// Pure document helpers shared across Skill Studio (`skill-builder.tsx`), Installed (`skills.tsx`),
// Discover (`skill-discover.tsx`), and plugin Skill previews (`plugin-dialogs.tsx`). Kept free of React
// and page UI imports so lazy chunks stay cleanly separated.

const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const README_FILE = /^readme(?:\.([^/]+))?\.md$/i;

/** Strips leading YAML front matter (`--- ... ---`) from a `SKILL.md` document for human reading. */
export function stripSkillFrontmatter(text: string): string {
  return text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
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

/** Returns the locale tag of a top-level localized README (`README.zh-CN.md` → `"zh-CN"`), or undefined otherwise. */
export function skillReadmeLocale(file: string): string | undefined {
  if (file.includes("/")) return undefined;
  const match = README_FILE.exec(file);
  if (!match?.[1] || !LOCALE_TAG.test(match[1])) return undefined;
  return match[1];
}

/** True for top-level `README.md` or `README.<locale>.md` files inside a Skill folder. */
export function isSkillReadmeFile(file: string): boolean {
  return !file.includes("/") && (file.toLowerCase() === "readme.md" || skillReadmeLocale(file) !== undefined);
}

/**
 * Primary authorable documents for a Skill in Skill Studio: `SKILL.md` first, followed by top-level `README.md`
 * (if present) and any localized `README.<locale>.md` files in deterministic alphabetical order. Optional `dirtyDocs`
 * keeps externally deleted READMEs reachable until the author explicitly discards or saves their unsaved draft.
 */
export function skillStudioDocuments(filesList: readonly string[], dirtyDocs: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const readmes: string[] = [];
  for (const file of [...filesList, ...dirtyDocs]) {
    if (!isSkillReadmeFile(file) || seen.has(file)) continue;
    seen.add(file);
    readmes.push(file);
  }
  readmes.sort((left, right) => {
    const leftDefault = left.toLowerCase() === "readme.md" ? 0 : 1;
    const rightDefault = right.toLowerCase() === "readme.md" ? 0 : 1;
    if (leftDefault !== rightDefault) return leftDefault - rightDefault;
    return left.toLowerCase().localeCompare(right.toLowerCase()) || left.localeCompare(right);
  });
  return ["SKILL.md", ...readmes];
}

export interface SkillDocDraft {
  /** Author's current unsaved text buffer for this document. */
  content: string;
  /** Disk snapshot when editing began (or after the previous save), passed as `file_write --base` for 3-way merge. */
  base: string;
}

/**
 * Updates an author's unsaved draft for `key`, clearing the entry once it matches both current disk and merge base
 * unless a save for `key` is currently in flight (so undoing back to the original text during a save is preserved
 * and reconciled once the write finishes).
 */
export function updateDocDraft(
  drafts: Readonly<Record<string, SkillDocDraft>>,
  key: string,
  next: string,
  diskContent: string,
  saving = false,
): Record<string, SkillDocDraft> {
  const existing = drafts[key];
  const base = existing?.base ?? diskContent;
  if (!saving && next === diskContent && next === base) {
    if (!existing) return drafts as Record<string, SkillDocDraft>;
    const copy = { ...drafts };
    delete copy[key];
    return copy;
  }
  return { ...drafts, [key]: { content: next, base } };
}

/** Removes any unsaved draft for `key`. */
export function clearDocDraft(drafts: Readonly<Record<string, SkillDocDraft>>, key: string): Record<string, SkillDocDraft> {
  if (!(key in drafts)) return drafts as Record<string, SkillDocDraft>;
  const copy = { ...drafts };
  delete copy[key];
  return copy;
}

/**
 * Reconciles draft state after `file_write` completes for `key` with `savedContent`:
 * clears the draft if untouched since the save started, or advances its merge `base` if the author kept typing.
 */
export function finishDocSave(
  drafts: Readonly<Record<string, SkillDocDraft>>,
  key: string,
  savedContent: string,
): Record<string, SkillDocDraft> {
  const current = drafts[key];
  if (!current) return drafts as Record<string, SkillDocDraft>;
  if (current.content === savedContent) return clearDocDraft(drafts, key);
  return { ...drafts, [key]: { ...current, base: savedContent } };
}

/** Whether `draft` currently differs from `diskContent` (or is an unverified draft for an inactive document). */
export function isDocDraftDirty(draft: SkillDocDraft | undefined, diskContent: string | undefined): boolean {
  if (!draft) return false;
  return diskContent === undefined ? true : draft.content !== diskContent;
}
