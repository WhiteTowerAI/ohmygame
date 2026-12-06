// `omg import`: brings the OhMyGame app's projects over. The app's folder is only read.
// compat: since the first release, remove from two series later and 90 days after it shipped (the old app's last
// update brings people here). Reads the app's data layout as of beta.9 (data/projects/<id>/project.json version 1
// or 2, a project's name in <workspace>/.ohmygame/settings.json). This file is the only place Next reads it (plan §7).
//
// A project the app kept inside its own folder (data/projects/<id>/workspace) is copied out into an ordinary
// folder; one in the person's own folder (`workspacePath`) stays where it is and is only listed. Both apps can then
// open it. <home>/imported.json remembers what came from where, so importing again only takes what is new.
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROJECT_FILE } from "../project/paths.ts";
import { findChats, importChat, type OldChat } from "./import-chats.ts";

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What a project nobody has worked on holds. */
const EMPTY = new Set([".ohmygame", ".DS_Store", PROJECT_FILE, ".gitignore"]);
/** Left behind when copying: reinstalled from package.json. */
const NOT_COPIED = new Set(["node_modules"]);

export interface OldProject {
  id: string;
  name: string;
  /** The folder with the game's files. */
  folder: string;
  /** In the app's own data folder, so it is copied; else it stays where it is. */
  inApp: boolean;
  /** What ohmygame.json names, as the app writes it. */
  fileType: string;
  bytes: number;
  /** It has an ohmygame.json already; else importing writes one, as the app would. */
  named: boolean;
  /** Its conversations not brought over yet (import-chats.ts). */
  chats: OldChat[];
}

export interface ImportPlan {
  from: string;
  into: string;
  copy: (OldProject & { to: string })[];
  add: OldProject[];
  /** Projects imported before whose conversations in the app are newer than that: only those come. */
  more: (OldProject & { to: string })[];
  skipped: { name: string; why: string }[];
}

interface Imported {
  version: 1;
  /** The app's project id → the folder Next knows it by. */
  projects: Record<string, string>;
  /** The app's conversation (Pi's session id) → the chat it became. */
  chats?: Record<string, string>;
}

const importedFile = (home: string) => path.join(home, "imported.json");

async function readImported(home: string): Promise<Imported> {
  try {
    const value = JSON.parse(await readFile(importedFile(home), "utf8")) as Imported;
    if (value.version === 1 && value.projects && typeof value.projects === "object") return value;
  } catch {
    // Nothing imported yet.
  }
  return { version: 1, projects: {} };
}

const isFolder = async (folder: string) => (await lstat(folder).catch(() => undefined))?.isDirectory() === true;

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Bytes of a folder's files, without what isn't copied. */
async function folderBytes(folder: string): Promise<number> {
  let total = 0;
  for (const item of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (NOT_COPIED.has(item.name)) continue;
    const full = path.join(folder, item.name);
    if (item.isDirectory()) total += await folderBytes(full);
    else if (item.isFile()) total += (await lstat(full)).size;
  }
  return total;
}

/** A folder name from a project's name, free in `parent` and among `taken`. */
function freeFolder(parent: string, name: string, taken: Set<string>): string {
  // oxlint-disable-next-line no-control-regex -- control characters can't be in a folder's name
  const base = name.replace(/[\\/<>:"|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").replace(/^\.+/, "").trim().slice(0, 80) || "Untitled project";
  for (let number = 1; ; number++) {
    const candidate = path.join(parent, number === 1 ? base : `${base} ${number}`);
    if (!existsSync(candidate) && !taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** What importing from `appFolder` would do; reads only. */
export async function planImport(appFolder: string, into: string, home: string): Promise<ImportPlan> {
  const projectsFolder = path.join(appFolder, "data", "projects");
  const done = await readImported(home);
  const plan: ImportPlan = { from: appFolder, into, copy: [], add: [], more: [], skipped: [] };
  const chatsDone = new Set(Object.keys(done.chats ?? {}));
  const taken = new Set<string>();
  const ids = (await readdir(projectsFolder).catch(() => [] as string[])).filter((id) => PROJECT_ID.test(id)).sort();
  for (const id of ids) {
    const record = await readJson(path.join(projectsFolder, id, "project.json"));
    if (!record) {
      plan.skipped.push({ name: id, why: "its project.json can't be read" });
      continue;
    }
    const external = typeof record.workspacePath === "string" && path.isAbsolute(record.workspacePath) ? record.workspacePath : undefined;
    const folder = external ?? path.join(projectsFolder, id, "workspace");
    const settings = await readJson(path.join(folder, ".ohmygame", "settings.json"));
    // Version 1 records held the name themselves.
    const name = [settings?.name, record.name, external && path.basename(external)].find((value): value is string => typeof value === "string" && !!value.trim())?.trim() ?? "Untitled project";
    const pluginType = (record.pluginType as { id?: unknown } | undefined)?.id;
    if (record.type === "plugin") {
      plan.skipped.push({ name, why: "a plugin draft, not a game" });
      continue;
    }
    if (!(await isFolder(folder))) {
      plan.skipped.push({ name, why: `its folder is gone (${folder})` });
      continue;
    }
    const contents = (await readdir(folder)).filter((item) => !EMPTY.has(item));
    if (!contents.length) {
      plan.skipped.push({ name, why: "it has no files yet" });
      continue;
    }
    const chats = await findChats(path.join(projectsFolder, id), chatsDone);
    const earlier = done.projects[id];
    if (earlier && existsSync(path.join(earlier, PROJECT_FILE))) {
      if (chats.length) plan.more.push({ id, name, folder, inApp: !external, fileType: "", bytes: 0, named: true, chats, to: earlier });
      else plan.skipped.push({ name, why: `imported before, as ${earlier}` });
      continue;
    }
    const project: OldProject = { id, name, folder, inApp: !external, fileType: typeof pluginType === "string" ? pluginType : "general", bytes: external ? 0 : await folderBytes(folder), named: existsSync(path.join(folder, PROJECT_FILE)), chats };
    if (external) plan.add.push(project);
    else plan.copy.push({ ...project, to: freeFolder(into, name, taken) });
  }
  return plan;
}

const chatCount = (chats: readonly unknown[]) => (chats.length ? `, ${chats.length} chat${chats.length === 1 ? "" : "s"}` : "");

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export function describePlan(plan: ImportPlan): string {
  const lines = [`From ${plan.from}:`];
  if (plan.copy.length) {
    lines.push(`Copy ${plan.copy.length} project${plan.copy.length === 1 ? "" : "s"} the app kept in its own folder into ${plan.into} (${size(plan.copy.reduce((sum, project) => sum + project.bytes, 0))}, without node_modules):`);
    for (const project of plan.copy) lines.push(`  ${project.name} → ${path.basename(project.to)}${project.chats.length ? ` (${chatCount(project.chats).slice(2)})` : ""}`);
  }
  if (plan.add.length) {
    lines.push(`List ${plan.add.length} project${plan.add.length === 1 ? "" : "s"} where ${plan.add.length === 1 ? "it is" : "they are"}:`);
    for (const project of plan.add) lines.push(`  ${project.name}  ${project.folder}${project.named ? "" : ` (adds ${PROJECT_FILE}, as the app would)`}${chatCount(project.chats)}`);
  }
  if (plan.more.length) {
    lines.push(`Bring newer chats into ${plan.more.length} project${plan.more.length === 1 ? "" : "s"} imported before:`);
    for (const project of plan.more) lines.push(`  ${project.name}  ${project.to}${chatCount(project.chats)}`);
  }
  if (!plan.copy.length && !plan.add.length && !plan.more.length) lines.push("No projects to bring over.");
  if (plan.skipped.length) {
    lines.push(`Leave out ${plan.skipped.length}:`);
    for (const skipped of plan.skipped) lines.push(`  ${skipped.name}: ${skipped.why}`);
  }
  lines.push("Also copy the app's model, provider and plugin settings, as omg dev import-settings does.");
  if ([...plan.copy, ...plan.add, ...plan.more].some((project) => project.chats.length))
    lines.push("The app's chats come as chats in each project: what was said, steps and pictures, not the file history; the agent gets each one's conversation with your next message.");
  lines.push("Not brought over: the sign-in (omg login again). The app's folder is only read.");
  return lines.join("\n");
}

/** Copies and lists what the plan says, and brings their chats; returns the project folders Next now knows and the chats made. */
export async function runImport(plan: ImportPlan, home: string, remember: (root: string) => Promise<void>): Promise<{ roots: string[]; chats: number; failed: string[] }> {
  const done = await readImported(home);
  const roots: string[] = [];
  const failed: string[] = [];
  let chats = 0;
  const save = async () => {
    const file = importedFile(home);
    await mkdir(home, { recursive: true });
    await writeFile(`${file}.tmp`, `${JSON.stringify(done, null, 2)}\n`);
    await rename(`${file}.tmp`, file);
  };
  const work = [...plan.copy.map((project) => ({ project, root: project.to, copy: true })), ...plan.add.map((project) => ({ project, root: project.folder, copy: false }))];
  for (const { project, root, copy } of work) {
    if (copy) {
      // Copied beside, then moved into place, so a stopped import leaves no half project.
      const partial = `${root}.importing`;
      await mkdir(path.dirname(root), { recursive: true });
      await cp(project.folder, partial, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: (source) => !NOT_COPIED.has(path.basename(source)) });
      await rename(partial, root);
    }
    // As the app does for a folder that names no type.
    if (!existsSync(path.join(root, PROJECT_FILE))) await writeFile(path.join(root, PROJECT_FILE), `${JSON.stringify({ type: project.fileType }, null, 2)}\n`);
    await remember(root);
    done.projects[project.id] = root;
    await save();
    roots.push(root);
  }
  for (const { project, root } of [...work, ...plan.more.map((project) => ({ project, root: project.to }))]) {
    for (const chat of project.chats) {
      try {
        (done.chats ??= {})[chat.session] = await importChat(chat, root);
        chats++;
      } catch (cause) {
        failed.push(`${project.name}: ${path.basename(chat.file)} (${cause instanceof Error ? cause.message : String(cause)})`);
        continue;
      }
      await save();
    }
  }
  return { roots, chats, failed };
}
