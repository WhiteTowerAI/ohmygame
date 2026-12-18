// What a plugin's folder must hold, checked without running anything in it: the files its manifest names, and its
// size. `omg plugin check` and installing add what needs this engine (its name, what it "uses", its entries module);
// the plugin index (WhiteTowerAI/ohmygame-plugins) runs this alone on the releases it lists, as it can't run their code.
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { CATEGORIES, type Manifest, MAX_ICON_BYTES } from "./manifest.ts";
import { type IndexedPlugin, MAX_ARCHIVE_BYTES } from "./market.ts";
import { readTemplate, templatesOf } from "../project/templates.ts";
import { readSkill, skillsOf } from "../skills/library.ts";
import { pluginFiles } from "./scaffold.ts";

export async function folderProblems(root: string, manifest: Manifest): Promise<{ problems: string[]; files: string[]; bytes: number; templates: number; skills: number }> {
  const problems: string[] = [];
  let templates = 0;
  let skills = 0;
  const missing = (file: string) => !existsSync(path.join(root, file));
  if (manifest.entries && missing(manifest.entries)) problems.push(`"entries" names ${manifest.entries}, which isn't there`);
  for (const page of manifest.pages ?? []) if (missing(page.file)) problems.push(`Page ${page.id}'s file ${page.file} isn't there`);
  if (manifest.icon) {
    const size = await stat(path.join(root, manifest.icon)).then((info) => info.size, () => undefined);
    if (size === undefined) problems.push(`"icon" names ${manifest.icon}, which isn't there`);
    else if (size > MAX_ICON_BYTES) problems.push(`The icon ${manifest.icon} is larger than ${MAX_ICON_BYTES / 1024} KB`);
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
        if (missing(path.join(named, item.name, marker))) problems.push(`${named}/${item.name} has no ${marker}`);
        else if (field === "templates" && !(await readTemplate(path.join(root, named, item.name), item.name)))
          problems.push(`${named}/${item.name}/template.json needs "title" (up to 60 characters) and may have "description" (up to 500), each text or language → text with "en"`);
        else if (field === "skills" && !readSkill(path.join(root, named, item.name)))
          problems.push(`${named}/${item.name}/SKILL.md needs YAML front matter (--- ... ---) with "name"`);
      }
  }
  const { files, bytes } = await pluginFiles(root);
  if (bytes > MAX_ARCHIVE_BYTES) problems.push(`Its files come to ${Math.round(bytes / 1024 / 1024)} MB; a plugin can be at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`);
  return { problems, files, bytes, templates, skills };
}

/**
 * Projects a validated plugin folder and manifest into the `IndexedPlugin` record written to index v3
 * (`WhiteTowerAI/ohmygame-plugins`), keeping every Discover field in lockstep with `market.ts`.
 */
export async function indexedPlugin(root: string, manifest: Manifest, id: string, icon?: string): Promise<IndexedPlugin> {
  const categories = manifest.categories?.filter((item) => CATEGORIES.includes(item));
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
