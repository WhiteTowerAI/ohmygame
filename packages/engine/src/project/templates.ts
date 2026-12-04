// What `omg new` starts a project from: a folder in templates/ with a template.json (title, description, and
// `vendor`: library files to copy into the project, from the engine's own packages). Libraries travel with the
// project so a game runs and ships without the network or a build step. The package (scripts/package.ts) puts the
// library files into the template folders, so there they are already in place.
import { access, cp, copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../errors.ts";

export const TEMPLATES = path.join(import.meta.dirname, "templates");
export const DEFAULT_TEMPLATE = "canvas";

export interface Template {
  name: string;
  title: string;
  description: string;
  folder: string;
  /** Project path → package path (`<package>/<file>`). */
  vendor: Record<string, string>;
}

export async function readTemplate(folder: string, name: string): Promise<Template | undefined> {
  try {
    const manifest = JSON.parse(await readFile(path.join(folder, "template.json"), "utf8")) as Partial<Template>;
    if (typeof manifest.title !== "string") return undefined;
    return { name, title: manifest.title, description: typeof manifest.description === "string" ? manifest.description : "", folder, vendor: manifest.vendor && typeof manifest.vendor === "object" ? manifest.vendor : {} };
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

const exists = (file: string) => access(file).then(() => true, () => false);

/** The installed package file `spec` (`<package>/<file>`), looked up as Node finds packages. */
async function packageFile(spec: string): Promise<string | undefined> {
  for (let folder = import.meta.dirname; ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, "node_modules", spec);
    if (await exists(candidate)) return candidate;
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** Copies the template into `root` (which exists and is empty), libraries included. */
export async function copyTemplate(template: Template, root: string): Promise<void> {
  await cp(template.folder, root, { recursive: true, filter: (source) => source !== path.join(template.folder, "template.json") });
  for (const [target, spec] of Object.entries(template.vendor)) {
    const destination = path.join(root, target);
    if (await exists(destination)) continue;
    const source = await packageFile(spec);
    if (!source) throw new EngineError("unavailable", `The ${template.name} template needs ${spec}, which this installation doesn't have.`);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
}
