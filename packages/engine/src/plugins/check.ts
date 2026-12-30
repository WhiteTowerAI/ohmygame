// What a plugin's folder must hold, checked without running anything in it: the files its manifest names, and its
// size. `omg plugin check` and installing add what needs this engine (its name, what it "uses", its entries module);
// the plugin index (WhiteTowerAI/ohmygame-plugins) runs this alone on the releases it lists, as it can't run their code.
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { MAX_PLUGIN_CATEGORIES } from "@omg/protocol";
import { parseJson } from "../core/stored.ts";
import { SEMVER_TAG } from "./archive.ts";
import { CATEGORIES, categoryAdvisories, MANIFEST, type Manifest, MAX_ICON_BYTES } from "./manifest.ts";
import { type IndexedPlugin, MAX_ARCHIVE_BYTES } from "./market.ts";
import { readTemplate, templatesOf } from "../project/templates.ts";
import { readSkill, skillsOf } from "../skills/library.ts";
import { pluginFiles } from "./scaffold.ts";

/** Matches the v3 plugin index's entry cap (files + folders, including the wrapper folder). */
const MAX_INDEX_ENTRIES = 5_000;

const normalizeRef = (file: string): string => path.posix.normalize(file.replace(/\\/g, "/"));

export async function folderProblems(root: string, manifest: Manifest): Promise<{ problems: string[]; files: string[]; bytes: number; templates: number; skills: number }> {
  const problems: string[] = [];
  let templates = 0;
  let skills = 0;
  const { files, bytes, dirs, symlinks } = await pluginFiles(root);
  const published = new Set(files);
  const missing = (file: string) => !existsSync(path.join(root, file));
  const checkPublishedRef = (subject: string, file: string, missingSuffix = ", which isn't there") => {
    if (published.has(normalizeRef(file))) return true;
    problems.push(
      missing(file)
        ? `${subject} ${file}${missingSuffix}`
        : `${subject} ${file} isn't a publishable file with that exact path (check filename casing, hidden folders, node_modules, and symlinks)`,
    );
    return false;
  };
  if (!SEMVER_TAG.test(manifest.version)) problems.push(`${MANIFEST} "version" (${manifest.version}) must be a semantic version, such as "0.1.0"`);
  if (symlinks.length) {
    const sample = symlinks.slice(0, 3).join(", ");
    problems.push(`A plugin can't contain symlinks (${sample}${symlinks.length > 3 ? `, and ${symlinks.length - 3} more` : ""})`);
  }
  if (!published.has(MANIFEST)) problems.push(`${MANIFEST} must be a regular file at the top of the plugin folder`);
  if (manifest.entries) checkPublishedRef(`"entries" names`, manifest.entries);
  for (const page of manifest.pages ?? []) checkPublishedRef(`Page ${page.id}'s file`, page.file, " isn't there");
  if (manifest.icon && checkPublishedRef(`"icon" names`, manifest.icon)) {
    const size = await stat(path.join(root, manifest.icon)).then((info) => info.size, () => undefined);
    if (size !== undefined && size > MAX_ICON_BYTES) problems.push(`The icon ${manifest.icon} is larger than ${MAX_ICON_BYTES / 1024} KB`);
  }
  for (const [field, marker] of [["templates", "template.json"], ["skills", "SKILL.md"]] as const) {
    const named = manifest[field];
    if (!named) continue;
    const items = await readdir(path.join(root, named), { withFileTypes: true }).catch(() => undefined);
    if (!items) problems.push(`"${field}" names ${named}, which isn't a folder`);
    else
      for (const item of items) {
        if (!item.isDirectory() || item.name.startsWith(".")) continue;
        if (field === "templates") templates++;
        else skills++;
        const file = path.posix.join(named, item.name, marker);
        if (missing(file)) {
          problems.push(`${named}/${item.name} has no ${marker}`);
          continue;
        }
        if (!checkPublishedRef(field === "templates" ? "Template file" : "Skill file", file)) continue;
        if (field === "templates" && !(await readTemplate(path.join(root, named, item.name), item.name)))
          problems.push(`${named}/${item.name}/template.json needs "title" (up to 60 characters) and may have "description" (up to 500), each text or language → text with "en"`);
        else if (field === "skills" && !readSkill(path.join(root, named, item.name)))
          problems.push(`${named}/${item.name}/SKILL.md needs YAML front matter (--- ... ---) with "name"`);
      }
  }
  const totalEntries = files.length + dirs + 1;
  if (totalEntries > MAX_INDEX_ENTRIES) problems.push(`Its files and folders come to ${totalEntries}; a plugin can hold at most ${MAX_INDEX_ENTRIES}`);
  if (bytes > MAX_ARCHIVE_BYTES) problems.push(`Its files come to ${Math.round(bytes / 1024 / 1024)} MB; a plugin can be at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`);
  return { problems, files, bytes, templates, skills };
}

/** Reads the raw manifest's `categories` field and returns non-blocking Discover taxonomy advisories. */
export async function categoryNotes(root: string): Promise<string[]> {
  try {
    const raw = parseJson(await readFile(path.join(root, MANIFEST), "utf8")) as Record<string, unknown>;
    return categoryAdvisories(raw?.categories);
  } catch {
    return [];
  }
}

/**
 * Projects a validated plugin folder and manifest into the `IndexedPlugin` record written to index v3
 * (`WhiteTowerAI/ohmygame-plugins`), keeping every Discover field in lockstep with `market.ts`.
 */
export async function indexedPlugin(root: string, manifest: Manifest, id: string, icon?: string): Promise<IndexedPlugin> {
  const categories = manifest.categories ? [...new Set(manifest.categories.filter((item) => CATEGORIES.includes(item)))].slice(0, MAX_PLUGIN_CATEGORIES) : undefined;
  const pages = manifest.pages?.map(({ id: pageId, place, title }) => ({ id: pageId, place, ...(title ? { title } : {}) }));
  const templates = (await templatesOf(root, manifest)).map(({ name, title }) => ({ name, title }));
  const skills = skillsOf(root, manifest.skills);
  const agents = manifest.agents?.map((agent) => agent.id);
  return {
    id,
    name: manifest.name,
    ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
    ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
    description: manifest.description,
    ...(manifest.about ? { about: manifest.about } : {}),
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
    ...(categories?.length ? { categories } : {}),
    ...(icon ? { icon } : {}),
    ...(Object.keys(manifest.secrets).length ? { secrets: manifest.secrets } : {}),
    ...(manifest.uses?.length ? { uses: manifest.uses } : {}),
    ...(Object.keys(manifest.programs).length ? { programs: Object.keys(manifest.programs) } : {}),
    ...(pages?.length ? { pages } : {}),
    ...(templates.length ? { templates } : {}),
    ...(skills.length ? { skills } : {}),
    ...(agents?.length ? { agents } : {}),
    ...(manifest.try?.length ? { try: manifest.try } : {}),
    code: Boolean(manifest.entries),
  };
}
