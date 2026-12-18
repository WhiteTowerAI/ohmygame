// Scaffolding, authoring meta-skill, and static validation for Agent Skills (`omg skill new`, `omg skill check`, and
// Skill Studio workspaces `omg new --kind skill`). Follows agentskills.io and OhMyGame's Skills guide (docs/skills.md).
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isInsidePath, isWithinPath, relativePath } from "../core/relative.ts";
import { readSkillText, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";

const SCRIPT_FILE = /\.(sh|py|js|mjs|cjs|ts|rb|ps1|bat)$/i;
const LEFT_OUT = new Set(["__MACOSX", "node_modules"]);
const SKILL_MAX_BYTES = 20 * 1024 * 1024;
const SKILL_MAX_FILES = 5_000;
export const DESCRIPTION_RECOMMENDED = 300;
export const DESCRIPTION_MAX = 1024;

const ABSOLUTE_PATH = /(?:^|[\s`"'(=])(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/;
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;
const PLACEHOLDER_DESCRIPTION = /^What .+ does, and when agents should use it\.$/i;

const titleCase = (name: string) =>
  name
    .split("-")
    .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1) : ""))
    .join(" ");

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
description: ${description}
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

/**
 * The meta-skill placed in `.agents/skills/ohmygame-skill/SKILL.md` inside a Skill Studio workspace, teaching agents
 * how to craft, check, test in a clean sandbox, and publish high-quality Agent Skills.
 */
export function skillAuthoringSkill(): string {
  return `---
name: ohmygame-skill
description: Author, check, refine, and publish Agent Skills for OhMyGame (skills/<name>/SKILL.md, references, scripts, and collections). Use when working inside a Skill Studio workspace or creating/polishing a Skill.
---

# Authoring an OhMyGame Skill

This workspace builds one or more standard Agent Skills inside \`skills/<name>/\` (each folder contains \`SKILL.md\` and any supporting files).

## Structure

- \`skills/<name>/SKILL.md\`: required entry file with YAML frontmatter (\`name\` must exactly match the folder name \`<name>\`: lowercase letters, digits, hyphens, up to 64 chars).
- Keep \`description\` concise (1–2 sentences, **under 300 characters**, max 1,024). Agents pay the token cost of every active Skill's \`name\` and \`description\` on every turn, while reading the full body only when triggered.
- Write \`description\` so an agent knows **both what it does and when to trigger it** without being prompted by name.
- Put long examples, style guides, reference images, templates, or helper scripts beside \`SKILL.md\` (e.g., \`references/\`, \`assets/\`, \`scripts/\`) and link them by relative path (\`references/palette.md\`).
- To author a **Skill Collection**, add sibling folders under \`skills/<other-name>/SKILL.md\`. Sibling Skills may link to each other via \`../<other-name>/...\`.
- Keep all experimental outputs, test games, and generated scratch media outside \`skills/\` (in \`sandbox/\` or \`.ohmygame/\`)—only \`skills/\` is linked or published.

## Quality rules

1. **No secrets or local paths**: Never embed API keys, tokens, or machine-specific absolute paths (\`/Users/...\`, \`C:\\Users\\...\`).
2. **No symlinks inside a Skill folder**: Every file inside \`skills/<name>/\` must be a regular file.
3. **Actionable over vague**: Prefer concrete steps, exact parameters, checklists, and explicit anti-patterns over generic prose.
4. **Verify after every change**: Run \`omg skill check skills\` and fix all errors and relevant warnings.
5. **Iterate from clean experiments**: When the user shares feedback from the Sandbox Lab (natural trigger miss, wrong output, or baseline comparison), tighten the \`description\` trigger phrasing or add concrete guardrails in \`SKILL.md\` rather than bloating it.
6. **Enable & publish only when asked**: \`omg skill dev skills --yes\` links the Skill(s) globally with hot reload; \`omg skill publish\` publishes to GitHub Discover.
`;
}

export interface CheckedSkill {
  name: string;
  folder: string;
  relative: string;
  description: string;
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
  const siblingNames = new Set(dirs.map((dir) => path.basename(dir)));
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
    const name = parsed?.name || folderName;
    const description = parsed?.description ?? "";

    if (!parsed) {
      errors.push("SKILL.md is missing valid YAML frontmatter with a `name` field.");
    } else {
      if (!SKILL_NAME.test(parsed.name) || parsed.name.length > SKILL_NAME_MAX) {
        errors.push(`Skill name "${parsed.name}" must use lowercase letters, digits, and hyphens (max ${SKILL_NAME_MAX} chars).`);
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
    }

    const bodyText = raw.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();
    if (raw && bodyText.length < 30) {
      warnings.push("SKILL.md body is very short; add concrete steps or rules.");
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
          if (SCRIPT_FILE.test(entry.name) || info.mode & 0o111) scripts = true;
          if (/\.(?:md|markdown|txt|json)$/i.test(entry.name) && info.size <= 512 * 1024) {
            const text = readFileSync(full, "utf8");
            if (/\.(?:md|markdown)$/i.test(entry.name)) mdFiles.push({ relative: rel, text });
            if (SECRET_PATTERN.test(text)) warnings.push(`${rel} may contain a hardcoded API key or token.`);
            if (ABSOLUTE_PATH.test(text)) warnings.push(`${rel} contains a machine-specific absolute path.`);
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
      const cleaned = md.text.replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]*`/g, "");
      for (const match of cleaned.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g)) {
        const href = match[1]!.split("#")[0]!.split("?")[0]!;
        if (!href || /^(?:https?:|mailto:|data:|#)/i.test(href) || href.startsWith("/")) continue;
        const resolved = path.resolve(path.dirname(path.join(dir, md.relative)), href);
        if (isWithinPath(dir, resolved)) {
          if (!existsSync(resolved)) warnings.push(`${md.relative} links to missing file "${href}".`);
        } else {
          const siblingMatch = /^\.\.\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/|$)/.exec(href);
          if (siblingMatch) {
            const other = siblingMatch[1]!;
            if (other !== folderName && !siblingNames.has(other)) {
              errors.push(`${md.relative} references sibling Skill "${other}" which is not in this folder.`);
            }
          } else {
            warnings.push(`${md.relative} links outside the Skill folder ("${href}").`);
          }
        }
      }
    }

    const estimatedTokens = estimateTokens(`${name}: ${description}`);
    const bodyTokens = estimateTokens(bodyText);
    const relative = relativePath(root, dir) || ".";
    skills.push({
      name,
      folder: dir,
      relative,
      description,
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
