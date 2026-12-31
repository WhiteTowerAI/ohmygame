// Scaffolding and static validation for Agent Skills (`omg skill new`, `omg skill check`, and
// Skill Studio workspaces `omg new --kind skill`). Follows agentskills.io and OhMyGame's Skills guide (docs/skills.md).
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { SKILL_CATEGORY_IDS, SKILL_LOCALE_TAG } from "@omg/protocol";
import { isInsidePath, isWithinPath, relativePath } from "../core/relative.ts";
import {
  findLocalCover,
  isShowcaseRelativePath,
  MAX_DISPLAY_NAME,
  MAX_SUMMARY,
  MAX_VERSION,
  parseFrontMatter,
  readSkillText,
  SKILL_COVER_FILE,
  SKILL_COVER_MAX_BYTES,
  SKILL_NAME,
  SKILL_NAME_MAX,
} from "./library.ts";

const SCRIPT_FILE = /\.(sh|py|js|mjs|cjs|ts|rb|ps1|bat)$/i;
const SCANNABLE_TEXT_FILE = /\.(?:md|markdown|txt|json|ya?ml|toml|sh|py|js|mjs|cjs|ts|rb|ps1|bat)$/i;
const LEFT_OUT = new Set(["__MACOSX", "node_modules"]);
const SKILL_MAX_BYTES = 20 * 1024 * 1024;
const SKILL_MAX_FILES = 5_000;
const SCAN_MAX_BYTES = 512 * 1024;
export const DESCRIPTION_RECOMMENDED = 300;
export const DESCRIPTION_MAX = 1024;
export const BODY_TOKENS_RECOMMENDED = 4_000;

const ABSOLUTE_PATH = /(?:^|[\s`"'(=])(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/;
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;
const PLACEHOLDER_DESCRIPTION = /^What .+ does, and when agents should use it\.$/i;
const STARTER_BOILERPLATE = /Describe the concrete situation or user request where an agent should apply this Skill\./;
const YAML_PLAIN_UNSAFE = /(?:^[\s&*!|>'"%@`?,-]|[\s]$|:\s|:\s*$|\s#|\t|\r|\n|[{}[\]])|^(?:true|false|yes|no|on|off|null|~)$/i;

const titleCase = (name: string) =>
  name
    .split("-")
    .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1) : ""))
    .join(" ");

/** Formats a single-line YAML scalar safely so colons, hashes, quotes, or indicator chars stay valid in strict YAML parsers. */
export function yamlScalar(value: string): string {
  const cleaned = value.replace(/\r?\n/g, " ").trim();
  if (!cleaned) return '""';
  return YAML_PLAIN_UNSAFE.test(cleaned) ? JSON.stringify(cleaned) : cleaned;
}

/** Rough token estimate for a Skill description or body (accounts for CJK and ASCII text). */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

/** Starter files for a single Skill folder (`SKILL.md`). */
export function scaffoldSkillFiles(name: string, options: { description?: string } = {}): Record<string, string> {
  const title = titleCase(name);
  const description = options.description?.trim() || `What ${title} does, and when agents should use it.`;
  return {
    "SKILL.md": `---
name: ${name}
description: ${yamlScalar(description)}
---

# ${title}

## When to use

- Describe the concrete situation or user request where an agent should apply this Skill.

## Workflow

1. Step-by-step procedure written directly for a coding agent.
2. Include concrete numbers, checks, or output formats that make the result reliable.

## Rules

- State what to avoid and how to verify the output before finishing.
`,
  };
}

export interface CheckedSkill {
  name: string;
  folder: string;
  relative: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
  displayVersion?: string;
  cover?: string;
  coverVersion?: string;
  descriptionChars: number;
  estimatedTokens: number;
  bodyTokens: number;
  files: number;
  bytes: number;
  scripts: boolean;
  errors: string[];
  warnings: string[];
}

export interface SkillCheckResult {
  ok: boolean;
  folder: string;
  skills: CheckedSkill[];
  errors: string[];
  warnings: string[];
}

/** Reads up to `maxBytes` of UTF-8 text from a file so oversized text files are still scanned instead of skipped. */
function readHeadText(file: string, size: number, maxBytes = SCAN_MAX_BYTES): string | undefined {
  if (size <= maxBytes) {
    const raw = readFileSync(file);
    return raw.includes(0) ? undefined : raw.toString("utf8");
  }
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const read = readSync(fd, buf, 0, maxBytes, 0);
    const slice = buf.subarray(0, read);
    return slice.includes(0) ? undefined : slice.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Detects unquoted single-line YAML scalars containing `: ` or ` #` which break strict YAML parsers. */
function checkFrontMatterYamlHazards(raw: string, warnings: string[]): void {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return;
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([ \t]*)([A-Za-z0-9_.-]+):[ \t]+(.+)$/.exec(line);
    if (!field) continue;
    const key = field[2]!;
    const value = field[3]!.trim();
    if (!value || /^[>|][+-]?$/.test(value) || /^["']/.test(value) || value.startsWith("#")) continue;
    if (/(?::\s|\s#)/.test(value)) {
      warnings.push(`SKILL.md frontmatter "${key}" contains unquoted ": " or " #"; wrap the value in double quotes for strict YAML parsers.`);
    }
  }
}

const KNOWN_SKILL_CATEGORIES = new Set(SKILL_CATEGORY_IDS);

/** Validates optional OhMyGame UI metadata entries in SKILL.md frontmatter. */
function checkOhMyGameMetadata(metadata: Record<string, string>, warnings: string[]): void {
  const rawCats = metadata["ohmygame-categories"]?.trim();
  if (!rawCats) {
    warnings.push(`metadata.ohmygame-categories is missing; set 1–3 space-separated Discover categories (${SKILL_CATEGORY_IDS.join(", ")}) so this Skill isn't listed under "More".`);
  } else {
    const tokens = rawCats.split(/\s+/);
    const invalid = tokens.filter((token) => !SKILL_NAME.test(token) || token.length > SKILL_NAME_MAX);
    if (invalid.length) {
      warnings.push(`metadata.ohmygame-categories has invalid category slug(s): ${invalid.join(", ")} (use space-separated lowercase slugs).`);
    }
    const unknown = tokens.filter((token) => SKILL_NAME.test(token) && token.length <= SKILL_NAME_MAX && !KNOWN_SKILL_CATEGORIES.has(token));
    if (unknown.length) {
      warnings.push(`metadata.ohmygame-categories uses unrecognized category slug(s): ${unknown.join(", ")} (known Discover categories: ${SKILL_CATEGORY_IDS.join(", ")}).`);
    }
    if (tokens.length > 3) {
      warnings.push(`metadata.ohmygame-categories lists ${tokens.length} categories (recommended 1–3 for Discover; at most 5 are read).`);
    }
  }
  for (const [key, rawValue] of Object.entries(metadata)) {
    const value = rawValue.trim();
    if (key === "ohmygame-title" || key.startsWith("ohmygame-title-")) {
      if (key !== "ohmygame-title") {
        const locale = key.slice("ohmygame-title-".length);
        if (!SKILL_LOCALE_TAG.test(locale)) warnings.push(`metadata.${key} uses an invalid locale tag "${locale}".`);
      }
      if (value.length > MAX_DISPLAY_NAME) warnings.push(`metadata.${key} is ${value.length} characters (truncated at ${MAX_DISPLAY_NAME}).`);
    } else if (key === "ohmygame-description" || key.startsWith("ohmygame-description-")) {
      if (key !== "ohmygame-description") {
        const locale = key.slice("ohmygame-description-".length);
        if (!SKILL_LOCALE_TAG.test(locale)) warnings.push(`metadata.${key} uses an invalid locale tag "${locale}".`);
      }
      if (value.length > MAX_SUMMARY) warnings.push(`metadata.${key} is ${value.length} characters (truncated at ${MAX_SUMMARY}).`);
    } else if (key === "version") {
      if (/[\r\n]/.test(value)) warnings.push("metadata.version must be a single-line string.");
      else if (value.length > MAX_VERSION) warnings.push(`metadata.version is ${value.length} characters (truncated at ${MAX_VERSION}).`);
    } else if (key === "ohmygame-icon") {
      warnings.push('Skills do not use metadata.ohmygame-icon; use an optional root cover.webp/cover.png and metadata.ohmygame-categories instead.');
    }
  }
}

/** Finds Skill directories inside `folder`: either `folder` itself (if it has SKILL.md) or direct/nested children. */
export function discoverSkillDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  if (existsSync(path.join(root, "SKILL.md"))) return [root];
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || LEFT_OUT.has(entry.name)) continue;
    const child = path.join(root, entry.name);
    if (!entry.isDirectory()) continue;
    if (existsSync(path.join(child, "SKILL.md"))) found.push(child);
    else if (entry.name === "skills") {
      // Support checking a workspace root containing `skills/<name>/SKILL.md`.
      for (const nested of discoverSkillDirs(child)) found.push(nested);
    }
  }
  return found;
}

/** Static validation for one Skill folder or a folder of Skills (`omg skill check` and `omg project skill`). */
export function checkSkillFolder(root: string): SkillCheckResult {
  const dirs = discoverSkillDirs(root);
  if (!dirs.length) {
    return {
      ok: false,
      folder: root,
      skills: [],
      errors: ["No Skill found: add a SKILL.md inside skills/<name>/SKILL.md."],
      warnings: [],
    };
  }
  const siblingDirs = new Map(dirs.map((dir) => [path.basename(dir), dir]));
  const skills: CheckedSkill[] = [];
  const topErrors: string[] = [];
  const topWarnings: string[] = [];

  for (const dir of dirs) {
    const folderName = path.basename(dir);
    const errors: string[] = [];
    const warnings: string[] = [];
    const skillMdPath = path.join(dir, "SKILL.md");
    let raw = "";
    try {
      raw = readFileSync(skillMdPath, "utf8");
    } catch {
      errors.push("Could not read SKILL.md.");
    }
    const parsed = raw ? readSkillText(raw) : undefined;
    const fm = raw ? parseFrontMatter(raw) : undefined;
    const name = parsed?.name || folderName;
    const description = parsed?.description ?? "";

    if (!parsed) {
      errors.push("SKILL.md is missing valid YAML frontmatter with a `name` field.");
    } else {
      if (!SKILL_NAME.test(parsed.name) || parsed.name.length > SKILL_NAME_MAX) {
        errors.push(`Skill name "${parsed.name}" must use lowercase letters, digits, and hyphens (max ${SKILL_NAME_MAX} chars).`);
      }
      if (parsed.name === "ohmygame") {
        errors.push('Skill name "ohmygame" is reserved for OhMyGame\'s built-in Skill.');
      }
      if (parsed.name !== folderName) {
        errors.push(`Frontmatter name "${parsed.name}" must match its folder name "${folderName}".`);
      }
      if (!description) {
        errors.push("SKILL.md frontmatter is missing a `description` (required for agents and Discover).");
      } else {
        if (description.length > DESCRIPTION_MAX) {
          errors.push(`Description is ${description.length} characters (max ${DESCRIPTION_MAX}).`);
        } else if (description.length > DESCRIPTION_RECOMMENDED) {
          warnings.push(`Description is ${description.length} characters (recommended under ${DESCRIPTION_RECOMMENDED} to save per-turn tokens).`);
        }
        if (PLACEHOLDER_DESCRIPTION.test(description)) {
          warnings.push("Description still uses the starter placeholder text.");
        }
      }
      if (fm?.hasFrontMatter) {
        checkFrontMatterYamlHazards(raw, warnings);
        checkOhMyGameMetadata(fm.metadata, warnings);
      }
    }

    const bodyText = raw.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
    if (raw && bodyText.length < 30) {
      warnings.push("SKILL.md body is very short; add concrete steps or rules.");
    } else if (raw && STARTER_BOILERPLATE.test(bodyText)) {
      warnings.push("SKILL.md body still contains the starter template placeholder.");
    }

    let fileCount = 0;
    let totalBytes = 0;
    let scripts = false;
    const mdFiles: { relative: string; text: string }[] = [];
    const realDir = realpathSync(dir);

    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(".") || LEFT_OUT.has(entry.name)) continue;
        const full = path.join(current, entry.name);
        const info = lstatSync(full);
        const rel = relativePath(dir, full);
        if (info.isSymbolicLink()) {
          errors.push(`Symlinks are not allowed inside a Skill (${rel}).`);
          continue;
        }
        const realFull = realpathSync(full);
        if (!isInsidePath(realDir, realFull)) {
          errors.push(`Path escapes the Skill folder (${rel}).`);
          continue;
        }
        if (info.isDirectory()) {
          walk(full);
        } else if (info.isFile()) {
          fileCount++;
          totalBytes += info.size;
          if (!rel.includes("/") && /^cover\./i.test(entry.name)) {
            if (!SKILL_COVER_FILE.test(entry.name)) {
              warnings.push(`${rel} uses an unsupported cover format (use cover.webp, cover.png, or cover.jpg).`);
            } else if (info.size > SKILL_COVER_MAX_BYTES) {
              errors.push(`${rel} is ${(info.size / 1024 / 1024).toFixed(1)} MB (cover images must be at most 5 MB).`);
            }
          }
          if (SCRIPT_FILE.test(entry.name) || info.mode & 0o111) scripts = true;
          if (SCANNABLE_TEXT_FILE.test(entry.name)) {
            const text = readHeadText(full, info.size);
            if (text !== undefined) {
              if (/\.(?:md|markdown)$/i.test(entry.name) && info.size <= SCAN_MAX_BYTES) mdFiles.push({ relative: rel, text });
              if (SECRET_PATTERN.test(text)) warnings.push(`${rel} may contain a hardcoded API key or token.`);
              if (ABSOLUTE_PATH.test(text)) warnings.push(`${rel} contains a machine-specific absolute path.`);
            }
          }
        }
      }
    };
    walk(dir);

    if (fileCount > SKILL_MAX_FILES || totalBytes > SKILL_MAX_BYTES) {
      errors.push(`Skill exceeds marketplace limits (${fileCount} files / ${(totalBytes / 1024 / 1024).toFixed(1)} MB; max ${SKILL_MAX_FILES} files and 20 MB).`);
    }

    // Check relative Markdown links inside the Skill and sibling cross-links (`../other-skill/...`).
    for (const md of mdFiles) {
      const sourceIsShowcase = isShowcaseRelativePath(md.relative);
      const cleaned = md.text.replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]*`/g, "");
      for (const match of cleaned.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g)) {
        const href = match[1]!.split("#")[0]!.split("?")[0]!;
        if (!href || /^(?:https?:|mailto:|data:|#)/i.test(href) || href.startsWith("/")) continue;
        const resolved = path.resolve(path.dirname(path.join(dir, md.relative)), href);
        if (isWithinPath(dir, resolved)) {
          if (!existsSync(resolved)) {
            warnings.push(`${md.relative} links to missing file "${href}".`);
          } else if (!sourceIsShowcase) {
            const targetRel = relativePath(dir, resolved);
            const targetIsDir = lstatSync(resolved).isDirectory();
            if (isShowcaseRelativePath(targetRel, targetIsDir)) {
              warnings.push(`${md.relative} links to "${href}", which is stripped from agent sessions (keep agent references out of README*.md, cover.*, and preview/).`);
            }
          }
        } else {
          const siblingMatch = /^\.\.\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/(.*))?$/.exec(href);
          if (siblingMatch) {
            const other = siblingMatch[1]!;
            const rest = siblingMatch[2];
            if (other !== folderName) {
              const siblingDir = siblingDirs.get(other);
              if (!siblingDir) {
                errors.push(`${md.relative} references sibling Skill "${other}" which is not in this folder.`);
              } else if (rest) {
                const siblingTarget = path.resolve(siblingDir, rest);
                if (!isWithinPath(siblingDir, siblingTarget) || !existsSync(siblingTarget)) {
                  warnings.push(`${md.relative} links to missing file "${href}" in sibling Skill "${other}".`);
                }
              }
            }
          } else {
            warnings.push(`${md.relative} links outside the Skill folder ("${href}").`);
          }
        }
      }
    }

    const estimatedTokens = estimateTokens(`${name}: ${description}`);
    const bodyTokens = estimateTokens(bodyText);
    if (bodyTokens > BODY_TOKENS_RECOMMENDED) {
      warnings.push(`SKILL.md body is ~${bodyTokens} tokens (recommended under ${BODY_TOKENS_RECOMMENDED}; move detailed tables or examples into references/).`);
    }
    const cover = findLocalCover(dir);
    const relative = relativePath(root, dir) || ".";
    skills.push({
      name,
      folder: dir,
      relative,
      description,
      ...(parsed?.displayName ? { displayName: parsed.displayName } : {}),
      ...(parsed?.summary ? { summary: parsed.summary } : {}),
      ...(parsed?.categories?.length ? { categories: parsed.categories } : {}),
      ...(parsed?.displayVersion ? { displayVersion: parsed.displayVersion } : {}),
      ...(cover ? { cover: cover.file, coverVersion: cover.version } : {}),
      descriptionChars: description.length,
      estimatedTokens,
      bodyTokens,
      files: fileCount,
      bytes: totalBytes,
      scripts,
      errors,
      warnings,
    });
    for (const err of errors) topErrors.push(`${name}: ${err}`);
    for (const warn of warnings) topWarnings.push(`${name}: ${warn}`);
  }

  // Catch duplicate names across subfolders.
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) {
      const message = `Duplicate Skill name "${skill.name}".`;
      skill.errors.push(message);
      topErrors.push(`${skill.name}: ${message}`);
    }
    seen.add(skill.name);
  }

  return {
    ok: topErrors.length === 0,
    folder: root,
    skills,
    errors: topErrors,
    warnings: topWarnings,
  };
}
