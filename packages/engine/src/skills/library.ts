// Skills: standard Agent Skills folders (agentskills.io), as OhMyGame's. OhMyGame's
// own comes with OhMyGame; an installed plugin brings its own (its manifest's `skills`); one for every project is in the
// engine's `skills/`; a project's own is in its `.agents/skills/`. A project turns one of the others off in its
// ohmygame.json (`"skills": { "name": false }`). Of the same name, the project's wins, then the one for every project,
// then a plugin's. Each chat hands the ones in effect to its agent (`sessionSkills`, then the drivers).
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SKILL_LOCALE_TAG } from "@omg/protocol";
import { openProjectPlugins } from "../plugins/pages.ts";
import { chosenSkillSync, projectPlugins, projectPluginsFrom, readProjectSettingsSync } from "../project/paths.ts";
import { type PluginSnapshot, readPluginSnapshot } from "../plugins/inventory.ts";
import { isInsidePath, isWithinPath } from "../core/relative.ts";

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const PROJECT_SKILLS = path.join(".agents", "skills");
export const SKILL_COVER_MAX_BYTES = 5 * 1024 * 1024;
export const SKILL_COVER_FILE = /^cover\.(?:webp|png|jpe?g)$/i;
const COVER_EXTENSION_PRIORITY = [".webp", ".png", ".jpg", ".jpeg"];

export interface LocalCover {
  /** Top-level filename inside the Skill folder (e.g. `cover.webp`). */
  file: string;
  /** Revision token (`<mtimeMs>-<bytes>`) matching `/v1/files` and `/v1/skill-cover`'s `?v=` immutable check. */
  version: string;
}

/** Finds a top-level regular non-symlink `cover.{webp,png,jpg,jpeg}` file (≤ 5 MB) inside a Skill folder with its cache revision token. */
export function findLocalCover(folder: string): LocalCover | undefined {
  let root: string;
  try {
    root = realpathSync(folder);
  } catch {
    return undefined;
  }
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return undefined;
  }
  const matches = entries
    .filter((name) => SKILL_COVER_FILE.test(name))
    .sort((a, b) => {
      const rank = (file: string) => {
        const idx = COVER_EXTENSION_PRIORITY.indexOf(path.extname(file).toLowerCase());
        return idx < 0 ? 99 : idx;
      };
      return rank(a) - rank(b) || a.localeCompare(b);
    });
  for (const name of matches) {
    const full = path.join(root, name);
    try {
      const info = lstatSync(full);
      if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > SKILL_COVER_MAX_BYTES) continue;
      return { file: name, version: `${Math.trunc(info.mtimeMs)}-${info.size}` };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Where a Skill comes from: with OhMyGame, with a plugin, for every project, this project's own. */
export type SkillScope = "builtin" | "plugin" | "global" | "project";

export interface Skill {
  name: string;
  description: string;
  /** Localized display title for UI (from SKILL.md `metadata.ohmygame-title*`); `name` stays the slug for agents. */
  displayName?: Record<string, string>;
  /** Localized short summary for UI (from SKILL.md `metadata.ohmygame-description*`); `description` stays for agents. */
  summary?: Record<string, string>;
  /** Category ids declared in SKILL.md `metadata.ohmygame-categories`. */
  categories?: string[];
  /** Optional author-declared version from SKILL.md `metadata.version` (display only; market updates compare content hashes). */
  displayVersion?: string;
  scope: SkillScope;
  /** The plugin it comes with, for a plugin's. */
  plugin?: string;
  /** Its folder, holding SKILL.md. */
  folder: string;
  /** Loaded in this project: not turned off there, and not hidden by another of that name. */
  on: boolean;
  /** Why it isn't, when it isn't. */
  off?: "disabled" | "turned-off" | "shadowed" | "unstarred" | "on-demand";
  /** For global Skills: "always" (active in every project unless turned off) or "on-demand" (active when enabled in ohmygame.json or @-mentioned). */
  mode?: "always" | "on-demand";
  /** Linked live from a local folder (`omg skill dev`) rather than copied into `<home>/skills`. */
  dev?: true;
  /** The agents that get it: every one for those OhMyGame hands over, only Claude Code for a project's `.claude/skills`. */
  agents: AgentName[];
}

export type AgentName = "claude" | "codex" | "pi";
const EVERY_AGENT: AgentName[] = ["claude", "codex", "pi"];

export interface SkillMeta {
  name: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
  displayVersion?: string;
}

export const MAX_DISPLAY_NAME = 120;
export const MAX_SUMMARY = 500;
export const MAX_VERSION = 64;

/** The `name`, `description`, and optional UI metadata of a SKILL.md's front matter; undefined when it has none, no name, or SKILL.md is an unsupported interior symlink. */
export function readSkill(folder: string): SkillMeta | undefined {
  let text: string;
  try {
    const root = realpathSync(folder);
    const skillPath = path.join(root, "SKILL.md");
    const info = lstatSync(skillPath);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    text = readFileSync(skillPath, "utf8");
  } catch {
    return undefined;
  }
  return readSkillText(text);
}

/** Recursively collects regular non-symlink files inside `root`, returning undefined if any interior symlink or unreadable entry is encountered. */
function collectSkillFiles(root: string): { rel: string; size: number; full: string }[] | undefined {
  const files: { rel: string; size: number; full: string }[] = [];
  const walk = (dir: string, prefix: string): boolean => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return false;
    }
    for (const name of entries) {
      if (name === ".DS_Store") continue;
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let info;
      try {
        info = lstatSync(full);
      } catch {
        return false;
      }
      if (info.isSymbolicLink()) return false;
      if (info.isDirectory()) {
        if (!walk(full, rel)) return false;
      } else if (info.isFile()) {
        files.push({ rel, size: info.size, full });
      }
    }
    return true;
  };
  return walk(root, "") ? files : undefined;
}

/** True when both Skill folders have identical non-symlink regular file trees and byte-identical contents (including scripts and references). */
export function sameSkillFolder(folderA: string, folderB: string): boolean {
  try {
    const rootA = realpathSync(folderA);
    const rootB = realpathSync(folderB);
    const skillA = path.join(rootA, "SKILL.md");
    const skillB = path.join(rootB, "SKILL.md");
    const aInfo = lstatSync(skillA);
    const bInfo = lstatSync(skillB);
    if (aInfo.isSymbolicLink() || !aInfo.isFile() || bInfo.isSymbolicLink() || !bInfo.isFile()) return false;
    if (aInfo.size !== bInfo.size || !readFileSync(skillA).equals(readFileSync(skillB))) return false;
    const filesA = collectSkillFiles(rootA);
    const filesB = collectSkillFiles(rootB);
    if (!filesA || !filesB || filesA.length !== filesB.length) return false;
    for (let i = 0; i < filesA.length; i++) {
      const a = filesA[i]!;
      const b = filesB[i]!;
      if (a.rel !== b.rel || a.size !== b.size) return false;
      if (a.rel === "SKILL.md") continue;
      if (!readFileSync(a.full).equals(readFileSync(b.full))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Parses leading YAML front matter (`--- ... ---`) into top-level fields, `metadata`, and the remaining Markdown body. */
export function parseFrontMatter(text: string): { fields: Record<string, string>; metadata: Record<string, string>; body: string; hasFrontMatter: boolean } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { fields: {}, metadata: {}, body: text, hasFrontMatter: false };
  const { fields, metadata } = frontMatter(match[1]!);
  return { fields, metadata, body: text.slice(match[0].length), hasFrontMatter: true };
}

/** `readSkill` of a SKILL.md's text. */
export function readSkillText(text: string): SkillMeta | undefined {
  const { fields, metadata, hasFrontMatter } = parseFrontMatter(text);
  if (!hasFrontMatter) return undefined;
  const name = fields.name?.trim();
  if (!name) return undefined;
  const displayName = localizedMetadata(metadata, "ohmygame-title", MAX_DISPLAY_NAME);
  const summary = localizedMetadata(metadata, "ohmygame-description", MAX_SUMMARY);
  const categories = parseCategoryList(metadata["ohmygame-categories"]);
  const displayVersion = parseDisplayVersion(metadata.version);
  return {
    name,
    description: (fields.description ?? "").trim(),
    ...(displayName ? { displayName } : {}),
    ...(summary ? { summary } : {}),
    ...(categories?.length ? { categories } : {}),
    ...(displayVersion ? { displayVersion } : {}),
  };
}

/** True when `value` contains any ASCII control character (`< 0x20` or `0x7f`). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Sanitizes an optional author-declared display version string (`metadata.version`, per agentskills.io). */
export function parseDisplayVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return undefined;
  return trimmed.slice(0, MAX_VERSION);
}

function localizedMetadata(metadata: Record<string, string>, prefix: string, maxLength: number): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const plain = metadata[prefix]?.trim();
  if (plain) out.en = plain.slice(0, maxLength);
  for (const [key, raw] of Object.entries(metadata)) {
    if (!key.startsWith(`${prefix}-`)) continue;
    const locale = key.slice(prefix.length + 1);
    const value = raw.trim();
    if (!value || !SKILL_LOCALE_TAG.test(locale)) continue;
    out[locale] = value.slice(0, maxLength);
  }
  return Object.keys(out).length ? out : undefined;
}

function parseCategoryList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const seen = new Set<string>();
  for (const token of raw.split(/\s+/)) {
    if (SKILL_NAME.test(token) && token.length <= SKILL_NAME_MAX) seen.add(token);
    if (seen.size >= 5) break;
  }
  return seen.size ? [...seen] : undefined;
}

function unquoteScalar(raw: string): string {
  const value = raw.trim();
  if (/^"(.*)"$/.test(value)) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (/^'(.*)'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function readYamlValue(lines: readonly string[], startAt: number, raw: string, minIndent: number): { value: string; endAt: number } {
  const value = raw.trim();
  if (!/^[>|][+-]?$/.test(value)) return { value: unquoteScalar(value), endAt: startAt };
  const block: string[] = [];
  let at = startAt;
  while (at + 1 < lines.length) {
    const sub = lines[at + 1]!;
    if (sub.trim() === "") {
      block.push("");
      at++;
      continue;
    }
    const leading = /^([ \t]+)/.exec(sub)?.[1]?.length ?? 0;
    if (leading <= minIndent) break;
    block.push(sub.trim());
    at++;
  }
  return { value: (value.startsWith(">") ? block.join(" ").replace(/\s+/g, " ") : block.join("\n")).trim(), endAt: at };
}

/** Splits a simple single-line YAML flow mapping body (`a: 1, b: "x, y"`) into raw key/value pairs; undefined if unsupported syntax is present. */
export function parseFlowMetadataEntries(body: string): [string, string][] | undefined {
  const entries: [string, string][] = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i]!)) i++;
    if (i >= body.length) break;
    const colon = body.indexOf(":", i);
    if (colon < 0) return undefined;
    const rawKey = body.slice(i, colon).trim();
    const key = rawKey.replace(/^["']|["']$/g, "");
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) return undefined;
    i = colon + 1;
    while (i < body.length && /[ \t]/.test(body[i]!)) i++;
    if (i >= body.length || body[i] === "{" || body[i] === "[") return undefined;
    let value = "";
    if (body[i] === '"' || body[i] === "'") {
      const quote = body[i]!;
      let end = i + 1;
      let closed = false;
      while (end < body.length) {
        if (quote === '"' && body[end] === "\\") {
          end += 2;
          continue;
        }
        if (quote === "'" && body[end] === "'" && body[end + 1] === "'") {
          end += 2;
          continue;
        }
        if (body[end] === quote) {
          end++;
          closed = true;
          break;
        }
        end++;
      }
      if (!closed) return undefined;
      value = body.slice(i, end).trim();
      i = end;
      while (i < body.length && /[ \t]/.test(body[i]!)) i++;
      if (i < body.length && body[i] !== ",") return undefined;
    } else {
      const comma = body.indexOf(",", i);
      const end = comma < 0 ? body.length : comma;
      value = body.slice(i, end).trim();
      if (!value || /[{}[\]]/.test(value)) return undefined;
      i = end;
    }
    entries.push([key, value]);
  }
  return entries;
}

/**
 * The top-level text fields and flat `metadata` map of YAML front matter: `key: value`, quoted or not, and `>` or `|`
 * blocks. Enough for a Skill's name, description, and Agent Skills `metadata` string entries (block or simple inline flow).
 */
function frontMatter(yaml: string): { fields: Record<string, string>; metadata: Record<string, string> } {
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const lines = yaml.split(/\r?\n/);
  for (let at = 0; at < lines.length; at++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[at]!);
    if (!match) continue;
    const [, key, raw] = match as unknown as [string, string, string];
    if (key === "metadata") {
      const flow = /^\{([\s\S]*)\}\s*(?:#.*)?$/.exec(raw.trim());
      if (flow) {
        for (const [entryKey, entryRaw] of parseFlowMetadataEntries(flow[1]!.trim()) ?? []) {
          metadata[entryKey] = unquoteScalar(entryRaw);
        }
        continue;
      }
      if (/^\s*(?:#.*)?$/.test(raw)) {
        let entryIndent: number | undefined;
        while (at + 1 < lines.length) {
          const next = lines[at + 1]!;
          const trimmed = next.trim();
          if (trimmed === "" || trimmed.startsWith("#")) {
            at++;
            continue;
          }
          const leading = /^([ \t]+)/.exec(next)?.[1]?.length ?? 0;
          if (leading === 0) break;
          if (entryIndent !== undefined && leading > entryIndent) {
            at++;
            continue;
          }
          const entry = /^([ \t]+)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(next);
          if (!entry) break;
          entryIndent ??= entry[1]!.length;
          const parsed = readYamlValue(lines, at + 1, entry[3]!, entry[1]!.length);
          metadata[entry[2]!] = parsed.value;
          at = parsed.endAt;
        }
        continue;
      }
    }
    const parsed = readYamlValue(lines, at, raw, 0);
    fields[key] = parsed.value;
    at = parsed.endAt;
  }
  return { fields, metadata };
}

/** OhMyGame's own Skill (how to use `omg`): in a source checkout the repository's, in the package a copy beside the bundle. */
export function builtinSkill(): string | undefined {
  for (const candidate of ["../../../../skills/ohmygame/", "./skills/ohmygame/"]) {
    const folder = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path.join(folder, "SKILL.md"))) return path.resolve(folder);
  }
  return undefined;
}

export const globalSkills = (home: string) => path.join(home, "skills");

/** The Skill folders in `root`, by name, each with a SKILL.md naming it. */
function skillsIn(root: string): Found[] {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const folder = path.join(root, name);
    if (name.startsWith(".") || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
    const skill = readSkill(folder);
    return skill ? [{ ...skill, name, folder }] : [];
  });
}

/** Explicit per-Skill overrides from a parsed ohmygame.json object's `skills` field. */
function skillOverridesFrom(settings: Record<string, unknown>): { on: Set<string>; off: Set<string> } {
  const on = new Set<string>();
  const off = new Set<string>();
  const { skills } = settings;
  if (!skills || typeof skills !== "object") return { on, off };
  for (const [name, value] of Object.entries(skills)) {
    if (value === false) off.add(name);
    else if (value === true) on.add(name);
  }
  return { on, off };
}

/** The Skills a project turns off, from its ohmygame.json's `skills`. */
export function turnedOff(project: string): Set<string> {
  return skillOverridesFrom(readProjectSettingsSync(project)).off;
}

/** Plugins active on `project`'s workbench: starred in ohmygame.json or currently open as a project panel. */
export function activeProjectPlugins(home: string, project: string): Set<string> {
  return new Set([...projectPlugins(project), ...openProjectPlugins(home, project)]);
}

/** The names of the Skills the plugin in `root` brings, from the folder its manifest's `skills` names. */
export function skillsOf(root: string, folder: unknown): string[] {
  return pluginFolder(root, folder).map((skill) => skill.name);
}

/** The Skills in a plugin's `skills` folder, which must be inside the plugin. */
function pluginFolder(root: string, folder: unknown): Found[] {
  if (typeof folder !== "string" || !isInsidePath(root, path.resolve(root, folder))) return [];
  return skillsIn(path.resolve(root, folder));
}

/** Reads global disabled, on-demand, and dev Skill flags from `<home>/skills.json` in a single parse. */
function readGlobalSkillPrefs(home: string): { disabled: Set<string>; onDemand: Set<string>; dev: Set<string> } {
  const disabled = new Set<string>();
  const onDemand = new Set<string>();
  const dev = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(path.join(home, "skills.json"), "utf8")) as {
      disabled?: unknown;
      places?: Record<string, Record<string, { mode?: unknown; dev?: unknown }>>;
    };
    if (Array.isArray(parsed.disabled)) {
      for (const name of parsed.disabled) if (typeof name === "string") disabled.add(name);
    }
    const global = parsed.places?.global;
    if (global && typeof global === "object") {
      for (const [name, rec] of Object.entries(global)) {
        if (rec?.mode === "on-demand") onDemand.add(name);
        if (rec?.dev === true) dev.add(name);
      }
    }
  } catch {
    // Missing or unreadable skills.json defaults to all enabled, always-on, non-dev.
  }
  return { disabled, onDemand, dev };
}

/** Global Skill names turned off across all projects in `<home>/skills.json`. */
export function disabledGlobalSkills(home: string): Set<string> {
  return readGlobalSkillPrefs(home).disabled;
}

/** Skill folders inside a Skill Studio project's `"skill"` directory (e.g. `skills/<name>/`). */
export function studioSkillFolders(project: string): string[] {
  const root = chosenSkillSync(project);
  if (!root) return [];
  if (existsSync(path.join(root, "SKILL.md"))) return readSkill(root) ? [root] : [];
  return skillsIn(root).map((each) => each.folder);
}

/** The Skills of the active, version-compatible plugins, each plugin's from the folder its manifest's `skills` names. */
function pluginSkills(home: string, snapshot?: PluginSnapshot): (Found & { plugin: string })[] {
  return (snapshot ?? readPluginSnapshot(home)).active.flatMap(({ name: plugin, folder: root, manifest }) =>
    pluginFolder(root, manifest.skills).map((skill) => ({ ...skill, plugin })),
  );
}

type Found = SkillMeta & { folder: string };

/** Every Skill there is for `project` (or outside one), the ones that don't apply included. */
export function listSkills(home: string, project?: string, snapshot?: PluginSnapshot): Skill[] {
  const projectSettings = project ? readProjectSettingsSync(project) : undefined;
  const overrides = projectSettings ? skillOverridesFrom(projectSettings) : { on: new Set<string>(), off: new Set<string>() };
  const activePlugins = project ? new Set([...projectPluginsFrom(projectSettings!), ...openProjectPlugins(home, project)]) : undefined;
  const { disabled: disabledGlobals, onDemand: onDemandGlobals, dev: devGlobals } = readGlobalSkillPrefs(home);
  const builtin = builtinSkill();
  const builtins: Found[] = builtin ? [{ ...(readSkill(builtin) ?? { name: "ohmygame", description: "" }), name: "ohmygame", folder: builtin }] : [];
  const plugins = pluginSkills(home, snapshot).filter((skill) => skill.name !== "ohmygame");
  const globals = skillsIn(globalSkills(home)).filter((skill) => skill.name !== "ohmygame");
  const own = project ? skillsIn(path.join(project, PROJECT_SKILLS)) : [];
  const globalActive = (skill: Found) => !disabledGlobals.has(skill.name) && (!project || !onDemandGlobals.has(skill.name) || overrides.on.has(skill.name));
  const pluginActive = (skill: Found & { plugin: string }) => !activePlugins || activePlugins.has(skill.plugin) || overrides.on.has(skill.name);
  // Of the same name the first here wins: the project's, then active global, then active plugins', then built-in, then inactive global and unstarred plugins'.
  const winners = new Map<string, Found>();
  for (const skill of [
    ...own,
    ...globals.filter(globalActive),
    ...plugins.filter(pluginActive),
    ...builtins,
    ...globals.filter((each) => !globalActive(each)),
    ...plugins.filter((each) => !pluginActive(each)),
  ]) {
    if (!winners.has(skill.name)) winners.set(skill.name, skill);
  }
  const shared = (scope: "builtin" | "plugin" | "global") => (skill: Found & { plugin?: string }): Skill => {
    const isOnDemand = scope === "global" && onDemandGlobals.has(skill.name);
    const why =
      scope === "global" && disabledGlobals.has(skill.name)
        ? ("disabled" as const)
        : winners.get(skill.name) !== skill
          ? ("shadowed" as const)
          : overrides.off.has(skill.name)
            ? ("turned-off" as const)
            : isOnDemand && project && !overrides.on.has(skill.name)
              ? ("on-demand" as const)
              : scope === "plugin" && activePlugins && !activePlugins.has(skill.plugin!) && !overrides.on.has(skill.name)
                ? ("unstarred" as const)
                : undefined;
    return {
      ...skill,
      scope,
      on: !why,
      ...(why ? { off: why } : {}),
      ...(scope === "global" ? { mode: isOnDemand ? ("on-demand" as const) : ("always" as const) } : {}),
      ...(scope === "global" && devGlobals.has(skill.name) ? { dev: true as const } : {}),
      agents: EVERY_AGENT,
    };
  };
  // Claude Code reads a project's .claude/skills itself (`omg setup claude` puts OhMyGame's there): listed, not handed over.
  const claudes = project ? skillsIn(path.join(project, ".claude", "skills")).filter((skill) => !winners.has(skill.name)) : [];
  return [
    ...builtins.map(shared("builtin")),
    ...plugins.map(shared("plugin")),
    ...globals.map(shared("global")),
    ...own.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: EVERY_AGENT })),
    ...claudes.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: ["claude" as const] })),
  ];
}

/**
 * Only `project`'s own Skills (`.agents/skills` plus `.claude/skills` not shadowed by `sharedNames` or `.agents/skills`).
 * Avoids re-scanning built-in, plugin, and global Skills for every project during `skill_list({ everywhere: true })`.
 */
export function listProjectOwnSkills(project: string, sharedNames: ReadonlySet<string>): Skill[] {
  const own = skillsIn(path.join(project, PROJECT_SKILLS));
  const ownNames = new Set(own.map((skill) => skill.name));
  const claudes = skillsIn(path.join(project, ".claude", "skills")).filter((skill) => !ownNames.has(skill.name) && !sharedNames.has(skill.name));
  return [
    ...own.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: EVERY_AGENT })),
    ...claudes.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: ["claude" as const] })),
  ];
}

/** True when `name` is a single non-hidden directory segment safe to join under a Skill root. */
const isSafeSkillFolderName = (name: string) => Boolean(name) && !name.startsWith(".") && !/[/\\\0]/.test(name);

/** Resolves a single Skill folder directly under `baseDir` without scanning sibling Skills. */
function directSkillFolder(baseDir: string, name: string): string | undefined {
  if (!isSafeSkillFolderName(name)) return undefined;
  const folder = path.join(baseDir, name);
  if (!isInsidePath(baseDir, folder)) return undefined;
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return readSkill(folder) ? folder : undefined;
}

/**
 * Resolves a single Skill's folder in O(1) when `scope` is known (avoiding full-library `SKILL.md` scans on
 * concurrent `GET /v1/skill-cover` requests), falling back to `listSkills` only when `scope` is omitted.
 */
export function resolveSkillFolder(
  home: string,
  target: { name: string; scope?: SkillScope; plugin?: string; root?: string },
  snapshot?: PluginSnapshot,
): string | undefined {
  const { name, scope, plugin, root } = target;
  if (!isSafeSkillFolderName(name)) return undefined;
  if (scope === "builtin") return name === "ohmygame" ? builtinSkill() : undefined;
  if (scope === "global") return name === "ohmygame" ? undefined : directSkillFolder(globalSkills(home), name);
  if (scope === "project") {
    if (!root) return undefined;
    return directSkillFolder(path.join(root, PROJECT_SKILLS), name) ?? directSkillFolder(path.join(root, ".claude", "skills"), name);
  }
  if (scope === "plugin" && plugin) {
    if (name === "ohmygame") return undefined;
    const owner = (snapshot ?? readPluginSnapshot(home)).active.find((entry) => entry.name === plugin);
    if (!owner || typeof owner.manifest.skills !== "string") return undefined;
    const base = path.resolve(owner.folder, owner.manifest.skills);
    if (!isInsidePath(owner.folder, base)) return undefined;
    return directSkillFolder(base, name);
  }
  const matching = listSkills(home, root, snapshot).filter(
    (skill) => skill.name === name && (!scope || skill.scope === scope) && (!plugin || skill.plugin === plugin),
  );
  return (matching.find((each) => each.on) ?? matching[0])?.folder;
}

/** The folders of the Skills a chat in `project` hands to its agent. */
export function sessionSkills(home: string, project: string, snapshot?: PluginSnapshot): string[] {
  // In a Skill Studio's authoring chat, exclude the studio's own dev-linked Skills so the authoring agent edits them
  // rather than trying to execute them; Sandbox Lab chats explicitly stage `studioSkillFolders(project)` instead.
  const studioRoot = chosenSkillSync(project);
  let studioReal: string | undefined;
  if (studioRoot) {
    try {
      studioReal = realpathSync(studioRoot);
    } catch {
      studioReal = path.resolve(studioRoot);
    }
  }
  return listSkills(home, project, snapshot)
    .filter((skill) => {
      if (!skill.on || skill.agents.length !== EVERY_AGENT.length) return false;
      if (studioReal && skill.scope === "global") {
        try {
          if (isWithinPath(studioReal, realpathSync(skill.folder))) return false;
        } catch {
          // Ignore broken links.
        }
      }
      return true;
    })
    .map((skill) => skill.folder);
}

/**
 * True for top-level human-facing relative paths (`cover.*`, `preview/`, and `README.md` / single-suffix
 * `README.<tag>.md`) stripped from agent sessions. Intentionally broader than `isSkillReadmeFile` (stripping
 * single-suffix drafts like `README.draft.md` too so human notes never leak into agent workspaces, while UI/reader
 * surfaces only expose recognized locale READMEs).
 */
export function isShowcaseRelativePath(relative: string, isDirectory = false): boolean {
  const normalized = relative.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!normalized) return false;
  const parts = normalized.split("/");
  const top = parts[0]!.toLowerCase();
  if (top === "preview" && (parts.length > 1 || isDirectory)) return true;
  if (parts.length === 1 && !isDirectory && (top.startsWith("cover.") || /^readme(?:\.[a-z0-9-]+)?\.md$/.test(top))) return true;
  return false;
}

/** True for top-level human-facing files (`cover.*`, `preview/` directory, and `README*.md`) that agents don't need copied into every session. */
function isShowcaseMedia(root: string, source: string, info: NonNullable<ReturnType<typeof lstatSync>>): boolean {
  const rel = path.relative(root, source);
  if (!rel) return false;
  return isShowcaseRelativePath(rel, info.isDirectory());
}

/**
 * Copies Skill folders into `target`, one per name (the first wins), for an agent told to look there: without
 * symbolic links (so staging can't copy files from outside a Skill) and without top-level showcase/human-facing files
 * (`cover.*`, `preview/`, and `README*.md`). Returns the names staged.
 */
export function stageSkills(folders: readonly string[], target: string): string[] {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const staged: string[] = [];
  for (const folder of folders) {
    const name = path.basename(folder);
    if (staged.includes(name)) continue;
    // The folder itself may be a link (a Skill linked in by hand); what's inside may not.
    let root: string;
    try {
      root = realpathSync(folder);
      const skillInfo = lstatSync(path.join(root, "SKILL.md"));
      if (skillInfo.isSymbolicLink() || !skillInfo.isFile()) continue;
    } catch {
      continue;
    }
    cpSync(root, path.join(target, name), {
      recursive: true,
      filter: (source) => {
        const info = lstatSync(source, { throwIfNoEntry: false });
        if (!info || info.isSymbolicLink()) return false;
        return !isShowcaseMedia(root, source, info);
      },
    });
    staged.push(name);
  }
  return staged;
}

