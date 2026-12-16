// What `omg new` starts a project from: a folder in templates/ with a template.json (title and description, each text
// or language → text with "en", and `vendor`: library files to copy into the project, from the engine's own
// packages). Libraries travel with the project so a game runs and ships without the network or a build step. The
// package (scripts/package.ts) puts the library files into the template folders, so there they are already in place.
// Installed plugins add theirs, named `<plugin>/<template>`.
import { access, cp, copyFile, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseJson } from "../core/stored.ts";
import { EngineError } from "../core/errors.ts";
import { iconOf, type Manifest, readManifest, type Words, words } from "../plugins/manifest.ts";

export const TEMPLATES = path.join(import.meta.dirname, "templates");
export const DEFAULT_TEMPLATE = "canvas";

/**
 * Default `.gitignore` written for new projects (templates without their own `.gitignore`, plus blank/plugin projects).
 * Uses an allowlist under `.ohmygame/*` so canvas boards and generated/imported media travel with Git while local
 * checkpoints, chats, playtests, browser shots, jobs, trash, share state, and any future internal folders stay ignored.
 */
export const DEFAULT_GITIGNORE = [
  ".ohmygame/*",
  "!.ohmygame/canvas/",
  "!.ohmygame/media/",
  "!.ohmygame/assets.json",
  ".tmp/",
  "node_modules/",
  "dist/",
  ".DS_Store",
  ".env",
  ".env.*",
  "!.env.example",
  "",
].join("\n");

export interface Template {
  name: string;
  /** The plugin it comes from. */
  plugin?: string;
  /** The plugin's icon as a data: URL, when it has one. */
  icon?: string;
  title: Words;
  description: Words;
  folder: string;
  /** Project path → package path (`<package>/<file>`). */
  vendor: Record<string, string>;
}

export async function readTemplate(folder: string, name: string): Promise<Template | undefined> {
  try {
    const manifest = parseJson(await readFile(path.join(folder, "template.json"), "utf8")) as Partial<Record<keyof Template, unknown>>;
    const title = words(manifest.title, 60);
    const description = manifest.description === undefined ? "" : words(manifest.description, 500);
    if (!title || description === undefined) return undefined;
    return { name, title, description, folder, vendor: manifest.vendor && typeof manifest.vendor === "object" ? (manifest.vendor as Record<string, string>) : {} };
  } catch {
    return undefined;
  }
}

/** The engine's templates, the default first. */
export async function builtInTemplates(): Promise<Template[]> {
  const names = await readdir(TEMPLATES).catch(() => [] as string[]);
  const found = (await Promise.all(names.map((name) => readTemplate(path.join(TEMPLATES, name), name)))).filter((template) => template !== undefined);
  return found.sort((one, other) => Number(other.name === DEFAULT_TEMPLATE) - Number(one.name === DEFAULT_TEMPLATE) || one.name.localeCompare(other.name));
}

const TEMPLATE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Templates of the plugins installed in `home`, plugin by plugin; a plugin that can't be read adds none. */
export async function pluginTemplates(home: string): Promise<Template[]> {
  let installed: string[];
  try {
    const map = (JSON.parse(await readFile(path.join(home, "plugins.json"), "utf8")) as { plugins?: Record<string, { disabled?: boolean }> }).plugins ?? {};
    installed = Object.entries(map).filter(([, value]) => !value?.disabled).map(([name]) => name);
  } catch {
    return [];
  }
  const found: Template[] = [];
  for (const plugin of installed.sort()) {
    const root = path.join(home, "plugins", plugin);
    const manifest = await readManifest(root).catch(() => undefined);
    if (manifest) found.push(...(await templatesOf(root, manifest)));
  }
  return found;
}

/** The templates of the plugin in `root`: each folder in its `templates` with a template.json. */
export async function templatesOf(root: string, manifest: Manifest): Promise<Template[]> {
  if (!manifest.templates) return [];
  const folder = path.join(root, manifest.templates);
  const icon = await iconOf(root, manifest);
  const found: Template[] = [];
  for (const name of (await readdir(folder).catch(() => [] as string[])).filter((name) => TEMPLATE_NAME.test(name)).sort()) {
    const template = await readTemplate(path.join(folder, name), `${manifest.name}/${name}`);
    if (template) found.push({ ...template, plugin: manifest.name, ...(icon ? { icon } : {}) });
  }
  return found;
}

/** The engine's templates, then the plugins'. */
export async function allTemplates(home: string): Promise<Template[]> {
  return [...(await builtInTemplates()), ...(await pluginTemplates(home))];
}

const exists = (file: string) => access(file).then(() => true, () => false);

/** The installed package file `spec` (`<package>/<file>`), looked up as Node finds packages. */
async function packageFile(spec: string): Promise<string | undefined> {
  for (let folder = import.meta.dirname; ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, "node_modules", spec);
    if (await exists(candidate)) return candidate;
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** The library file `spec` where a built-in template already has it (a packaged engine). */
async function vendoredCopy(spec: string): Promise<string | undefined> {
  for (const template of await builtInTemplates())
    for (const [target, candidate] of Object.entries(template.vendor)) if (candidate === spec && (await exists(path.join(template.folder, target)))) return path.join(template.folder, target);
  return undefined;
}

/** Copies the template into `root` (which exists and is empty), libraries included. */
export async function copyTemplate(template: Template, root: string): Promise<void> {
  // Links are left out: one in a plugin's template could point anywhere on this computer.
  await cp(template.folder, root, { recursive: true, filter: async (source) => source !== path.join(template.folder, "template.json") && !(await lstat(source)).isSymbolicLink() });
  for (const [target, spec] of Object.entries(template.vendor)) {
    const destination = path.join(root, target);
    if (await exists(destination)) continue;
    // A packaged engine has no node_modules: its own templates carry the libraries, which a plugin's template can share.
    const source = (await packageFile(spec)) ?? (await vendoredCopy(spec));
    if (!source) throw new EngineError("unavailable", `The ${template.name} template needs ${spec}, which this installation doesn't have.`);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
  const gitignore = path.join(root, ".gitignore");
  if (!(await exists(gitignore))) await writeFile(gitignore, DEFAULT_GITIGNORE);
}
